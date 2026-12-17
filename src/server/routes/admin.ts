/**
 * Admin routes for manual triggers and inspection
 */
import { FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { scheduler } from '../../services/scheduler.service.js';
import { getQueue, QUEUE_NAMES } from '../../queues/index.js';
import { rateLimiter } from '../../services/rate-limiter.js';
import { itunesSearch } from '../../services/itunes-search.js';
import { logger } from '../../observability/logger.js';
import type { SourceType, DiscoveryJob, DiscoveryProfileInput, DiscoverySweepJob, SourceGraphJob } from '../../queues/schemas.js';
import { verifyAdminAuth, verifyAdminOrCMSAutomation } from '../plugins/admin-auth.js';
import { verifyInternalServiceAuth } from '../plugins/internal-auth.js';
import { feedDiscoveryService } from '../../services/feed-discovery.service.js';
import { fetchFromSource, getSupportedSourceTypes } from '../../fetchers/index.js';
import { resolveYoutubeChannel } from '../../fetchers/youtube.fetcher.js';
import { normalizeBatch } from '../../normalizers/index.js';
import { cmsClient } from '../../cms/client.js';
import {
    syncDiscoverySweeper,
    syncNewsCirculationSweeper,
    syncRepeatableSweepers,
    syncSourceGraphSweeper,
} from '../../workers/index.js';
import { importYouTubeFeed, importYouTubeLinks } from '../../services/discovery/youtube-import.js';
import { runShortFormDiscovery } from '../../services/discovery/short-form-discovery.js';
// quality-sweeper worker removed in Phase 7; re-encoding is now driven by
// the storage sweeper (when archive_action='re_encode').
import { probeContentItem } from '../../services/quality.service.js';
import type { QualityReencodeJob } from '../../queues/schemas.js';
import {
    computeStorageUsage,
    deleteContentObjects,
    deleteObjectsByKeys,
    isColdTierConfigured,
} from '../../storage/client.js';
import { runSweepForTenant, reconcileStorage, listConfiguredTierInventories } from '../../services/storage.service.js';
import type { StorageSweepJob } from '../../queues/schemas.js';
import { safeFailureCode, safeFailureSummary, safeJobMetadata } from '../../observability/job-projection.js';

interface TriggerBody {
    sourceType: SourceType;
    url: string;
    name?: string;
    settings?: Record<string, unknown>;
    /** The CMS source public UUID. When present, the run uses it as sourceId so
     *  fetch/normalize telemetry reports back to source_run_telemetry. */
    sourceId?: string;
	sourceRunRequestId?: string;
	tenantId?: string;
	operatorPlanId?: string;
	operatorStepId?: string;
	idempotencyKey?: string;
}

interface TriggerResponse {
    success: boolean;
    jobId?: string;
    message: string;
}

interface QueueStatsResponse {
    queue: string;
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
}

interface JobResponse {
    id: string;
    name: string;
    metadata: ReturnType<typeof safeJobMetadata>;
    state: string;
    progress?: number;
    attemptsMade: number;
	failedCode?: string;
	failedSummary?: string;
    processedOn?: number;
    finishedOn?: number;
    timestamp: number;
}

interface RetryFailedBody {
    source?: string;
    ids?: string[];
    limit?: number;
}

interface RetryFailedResponse {
    success: boolean;
    message: string;
    requeued: number;
    total: number;
    errors: string[];
}

interface DiscoverFeedsBody {
    url: string;
}

interface DiscoverFeedsResponse {
    success: boolean;
    feeds: Array<{
        url: string;
        title?: string;
        type: 'RSS' | 'ATOM' | 'XML';
    }>;
    message: string;
}

interface PreviewSourceBody {
    sourceType: SourceType;
    url: string;
    name?: string;
    settings?: Record<string, unknown>;
    limit?: number;
}

interface PullTrace {
    origin: 'monid_t1_free' | 'monid_t2_paid' | 'native' | 'official_api' | 'enrichment' | 'unknown';
    origin_label: string;
    adapter_id: string | null;
    tier_used: number | null;
    cached: boolean;
    settled_cost_usd: string | null;
    latency_ms: number;
}

interface PreviewSourceResponse {
    success: boolean;
    message: string;
    fetched: number;
    normalized: number;
    skipped: number;
    errors: number;
    pull_trace?: PullTrace;
    items: Array<{
        idempotencyKey: string;
        type: string;
        title: string;
        excerpt: string | null;
        author: string | null;
        originalUrl: string;
        url?: string;
        publishedAt: string | null;
        thumbnailUrl?: string | null;
        durationSec?: number | null;
    }>;
}

function derivePreviewPullTrace(
    sourceType: SourceType,
    rawItems: Array<{ metadata?: Record<string, unknown> }>,
    latencyMs: number,
): PullTrace {
    const provItem = rawItems.find(
        (item) => item.metadata?.provider_provenance && typeof item.metadata.provider_provenance === 'object',
    );
    const prov = provItem?.metadata?.provider_provenance as Record<string, unknown> | undefined;
    if (prov) {
        const adapterId = typeof prov.adapter_id === 'string' ? prov.adapter_id : null;
        const tierUsed = typeof prov.tier_used === 'number' ? prov.tier_used : null;
        const cached = Boolean(prov.cached);
        const settledCostUsd = typeof prov.settled_cost_usd === 'string' ? prov.settled_cost_usd : null;
        let origin: PullTrace['origin'] = 'unknown';
        let labelPrefix = 'External Provider';
        if (tierUsed === 1) {
            origin = 'monid_t1_free';
            labelPrefix = 'Monid Tier 1 (Free)';
        } else if (tierUsed === 2) {
            origin = 'monid_t2_paid';
            labelPrefix = 'Monid Tier 2 (Paid)';
        } else if (tierUsed === 3) {
            origin = 'official_api';
            labelPrefix = 'Official API';
        } else if (tierUsed === 0) {
            origin = 'native';
            labelPrefix = 'Native';
        }
        return {
            origin,
            origin_label: adapterId ? `${labelPrefix} · ${adapterId}` : labelPrefix,
            adapter_id: adapterId,
            tier_used: tierUsed,
            cached,
            settled_cost_usd: settledCostUsd,
            latency_ms: latencyMs,
        };
    }

    switch (sourceType) {
        case 'RSS':
            return { origin: 'native', origin_label: 'Direct RSS/Atom', adapter_id: 'native:rss', tier_used: 0, cached: false, settled_cost_usd: '0.000000000000', latency_ms: latencyMs };
        case 'PODCAST':
            return { origin: 'native', origin_label: 'Direct Podcast RSS', adapter_id: 'native:podcast', tier_used: 0, cached: false, settled_cost_usd: '0.000000000000', latency_ms: latencyMs };
        case 'YOUTUBE':
            return process.env.YOUTUBE_API_KEY
                ? { origin: 'official_api', origin_label: 'YouTube Data API v3', adapter_id: 'official:youtube', tier_used: 3, cached: false, settled_cost_usd: '0.000000000000', latency_ms: latencyMs }
                : { origin: 'native', origin_label: 'YouTube RSS + yt-dlp', adapter_id: 'native:youtube', tier_used: 0, cached: false, settled_cost_usd: '0.000000000000', latency_ms: latencyMs };
        case 'WEBSITE':
            return { origin: 'enrichment', origin_label: 'Scrapling (Enrichment)', adapter_id: 'enrichment:scrapling', tier_used: 0, cached: false, settled_cost_usd: '0.000000000000', latency_ms: latencyMs };
        case 'TWITTER':
            return { origin: 'enrichment', origin_label: 'Enrichment X Scraper', adapter_id: 'enrichment:twitter', tier_used: 0, cached: false, settled_cost_usd: '0.000000000000', latency_ms: latencyMs };
        case 'TELEGRAM':
            return { origin: 'native', origin_label: 'Telegram MTProto', adapter_id: 'native:telegram', tier_used: 0, cached: false, settled_cost_usd: '0.000000000000', latency_ms: latencyMs };
        case 'REDDIT':
            return process.env.REDDIT_CLIENT_ID
                ? { origin: 'official_api', origin_label: 'Reddit OAuth API', adapter_id: 'official:reddit', tier_used: 3, cached: false, settled_cost_usd: '0.000000000000', latency_ms: latencyMs }
                : { origin: 'unknown', origin_label: 'Unresolved', adapter_id: null, tier_used: null, cached: false, settled_cost_usd: null, latency_ms: latencyMs };
        case 'TIKTOK':
        case 'INSTAGRAM':
            return { origin: 'unknown', origin_label: 'Blocked / No items returned', adapter_id: null, tier_used: null, cached: false, settled_cost_usd: null, latency_ms: latencyMs };
        default:
            return { origin: 'unknown', origin_label: 'Direct', adapter_id: null, tier_used: null, cached: false, settled_cost_usd: null, latency_ms: latencyMs };
    }
}

export async function adminRoutes(fastify: FastifyInstance): Promise<void> {
    /**
     * Discover feed URLs from a website URL
     * POST /admin/discover
     */
    fastify.post<{ Body: DiscoverFeedsBody; Reply: DiscoverFeedsResponse }>(
        '/admin/discover',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { url } = request.body;
            if (!url || !url.trim()) {
                return reply.status(400).send({
                    success: false,
                    feeds: [],
                    message: 'url is required',
                });
            }
            if (url.trim().length > 2048) {
                return reply.status(400).send({
                    success: false,
                    feeds: [],
                    message: 'url is too long',
                });
            }

            const rateCheck = await rateLimiter.consumeRateLimit('RSS', `discover:${request.ip}`);
            if (!rateCheck.allowed) {
                return reply.status(429).send({
                    success: false,
                    feeds: [],
                    message: 'rate limit exceeded for discovery requests',
                });
            }

            try {
                const feeds = await feedDiscoveryService.discoverFeeds(url);
                return reply.send({
                    success: true,
                    feeds,
                    message: feeds.length > 0 ? 'Feed candidates found' : 'No feeds discovered for this URL',
                });
            } catch (error) {
                logger.error('Feed discovery failed', error, { url });
                return reply.status(500).send({
                    success: false,
                    feeds: [],
                    message: error instanceof Error ? error.message : 'Failed to discover feeds',
                });
            }
        }
    );

    /**
     * Preview source ingestion without writing to CMS
     * POST /admin/preview
     */
    fastify.post<{ Body: PreviewSourceBody; Reply: PreviewSourceResponse }>(
        '/admin/preview',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { sourceType, url, name, settings, limit = 10 } = request.body;
            if (!sourceType || !url) {
                return reply.status(400).send({
                    success: false,
                    message: 'sourceType and url are required',
                    fetched: 0,
                    normalized: 0,
                    skipped: 0,
                    errors: 0,
                    items: [],
                });
            }
            if (!getSupportedSourceTypes().includes(sourceType)) {
                return reply.status(400).send({
                    success: false,
                    message: `unsupported sourceType: ${sourceType}`,
                    fetched: 0,
                    normalized: 0,
                    skipped: 0,
                    errors: 1,
                    items: [],
                });
            }
            if (url.trim().length > 2048) {
                return reply.status(400).send({
                    success: false,
                    message: 'url is too long',
                    fetched: 0,
                    normalized: 0,
                    skipped: 0,
                    errors: 1,
                    items: [],
                });
            }

            const rateCheck = await rateLimiter.consumeRateLimit(sourceType, `preview:${request.ip}`);
            if (!rateCheck.allowed) {
                return reply.status(429).send({
                    success: false,
                    message: 'rate limit exceeded for preview requests',
                    fetched: 0,
                    normalized: 0,
                    skipped: 0,
                    errors: 1,
                    items: [],
                });
            }

            const safeLimit = Math.max(1, Math.min(limit, 20));

            try {
                const startedAt = Date.now();
                const result = await fetchFromSource({
                    id: `preview-${Date.now()}`,
                    type: sourceType,
                    name: name || url,
                    url,
                    enabled: true,
                    pollIntervalMs: 0,
                    settings: {
                        ...(settings || {}),
                        preview_only: true,
                        preview_limit: safeLimit,
                    },
                });
                const latencyMs = Date.now() - startedAt;
                const pullTrace = derivePreviewPullTrace(sourceType, result.items, latencyMs);

                const sampleItems = result.items.slice(0, safeLimit);
                const normalization = normalizeBatch(sampleItems);
                const previewItems = normalization.normalized.map((item) => ({
                    idempotencyKey: item.idempotencyKey,
                    type: item.type,
                    title: item.title,
                    excerpt: item.excerpt,
                    author: item.author,
                    originalUrl: item.originalUrl,
                    url: item.originalUrl,
                    publishedAt: item.publishedAt ? item.publishedAt.toISOString() : null,
                    // Rich media metadata for the "Add media source" preview.
                    thumbnailUrl: item.thumbnailUrl ?? null,
                    durationSec: item.durationSec ?? null,
                }));

                return reply.send({
                    success: true,
                    // Surface the fetcher's failure reason (e.g. X 429) when nothing came back.
                    message: result.items.length === 0 && result.metadata.reason
                        ? result.metadata.reason
                        : 'Preview generated successfully',
                    fetched: result.items.length,
                    normalized: previewItems.length,
                    skipped: normalization.skipped,
                    errors: result.metadata.errors + normalization.errors.length,
                    pull_trace: pullTrace,
                    items: previewItems,
                });
            } catch (error) {
                logger.error('Source preview failed', error, { sourceType, url });
                return reply.status(500).send({
                    success: false,
                    message: error instanceof Error ? error.message : 'Preview failed',
                    fetched: 0,
                    normalized: 0,
                    skipped: 0,
                    errors: 1,
                    items: [],
                });
            }
        }
    );

    /**
     * Trigger a manual poll for any source type
     * POST /admin/trigger
     */
    fastify.post<{ Body: TriggerBody; Reply: TriggerResponse }>(
		'/admin/trigger', { preHandler: verifyAdminAuth }, async (_request, reply) =>
			reply.status(410).send({ success: false, message: 'Legacy source admission is disabled; create a CMS durable source-run request.' }),
	);

    /**
     * Re-sync the scheduled discovery sweep from CMS config (proxied by CMS when
     * an admin saves discovery config). POST /admin/discovery/resync-schedule
     */
    fastify.post(
        '/admin/discovery/resync-schedule',
        { preHandler: verifyAdminAuth },
        async (_request, reply) => {
            try {
                await Promise.all([syncDiscoverySweeper(), syncSourceGraphSweeper()]);
                return reply.send({ success: true, message: 'Discovery + graph schedules re-synced' });
            } catch (error) {
                logger.error('Discovery schedule resync failed', error);
                return reply.status(500).send({ success: false, message: error instanceof Error ? error.message : 'Unknown error' });
            }
        }
    );

    /**
     * Re-sync the scheduled News Circulation source-claim worker from CMS policy.
     * POST /admin/circulation/resync-schedule
     */
    fastify.post('/admin/circulation/resync-schedule', { preHandler: verifyAdminAuth }, async (_request, reply) => {
        try {
            await syncNewsCirculationSweeper();
            return reply.send({ success: true, message: 'News circulation schedule re-synced' });
        } catch (error) {
            logger.error('News circulation schedule resync failed', error);
            return reply.status(500).send({ success: false, message: error instanceof Error ? error.message : 'Unknown error' });
        }
    });

    /**
     * Manually claim due news sources now. POST /admin/circulation/sweep-now
     */
    fastify.post('/admin/circulation/sweep-now', { preHandler: verifyAdminAuth }, async (_request, reply) => {
		return reply.status(410).send({ success: false, message: 'Legacy circulation admission is disabled; use CMS durable source-run admission.' });
    });

    /**
     * Manually sweep all enabled interests now (proxied from CMS). Runs even when
     * scheduled automation is off (trigger: 'manual'). POST /admin/discovery/sweep-now
     */
    fastify.post('/admin/discovery/sweep-now', { preHandler: verifyAdminAuth }, async (_request, reply) => {
        const q = getQueue(QUEUE_NAMES.DISCOVERY_SWEEP);
        if (!q) return reply.status(503).send({ success: false, message: 'discovery sweep queue unavailable' });
        const job = await q.add('manual-sweep', { trigger: 'manual' } satisfies DiscoverySweepJob);
        return reply.send({ success: true, jobId: job.id ?? undefined, message: 'Discovery sweep queued' });
    });

    /**
     * Manually rebuild the source-intelligence graph now (proxied from CMS).
     * POST /admin/discovery/build-graph-now
     */
    fastify.post('/admin/discovery/build-graph-now', { preHandler: verifyAdminAuth }, async (_request, reply) => {
        const q = getQueue(QUEUE_NAMES.SOURCE_GRAPH);
        if (!q) return reply.status(503).send({ success: false, message: 'source graph queue unavailable' });
        const job = await q.add('manual-graph', { trigger: 'manual' } satisfies SourceGraphJob);
        return reply.send({ success: true, jobId: job.id ?? undefined, message: 'Source graph build queued' });
    });

    // Legacy sweeps were global and default-tenant scoped. Atomization now
    // receives only an exact CMS-created, fenced parent-work claim.
    fastify.post('/admin/atomization/sweep-now', { preHandler: verifyAdminOrCMSAutomation }, async (_request, reply) =>
        reply.status(410).send({ success: false, message: 'Legacy atomization sweep is disabled; use a CMS-approved exact-parent action.' })
    );

    fastify.post('/admin/atomization/parents/:id/atomize', { preHandler: verifyAdminAuth }, async (_request, reply) =>
        reply.status(410).send({ success: false, message: 'Direct atomization is disabled; use a CMS-approved exact-parent action.' })
    );

    /**
     * Trigger a one-off source-discovery sweep for a profile (proxied from CMS).
     * POST /admin/discovery/run
     */
    fastify.post<{ Body: { profile?: DiscoveryProfileInput }; Reply: TriggerResponse }>(
        '/admin/discovery/run',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const profile = request.body?.profile;
            if (!profile || !profile.id || !profile.name) {
                return reply.status(400).send({ success: false, message: 'profile.id and profile.name are required' });
            }
            try {
                const queue = getQueue(QUEUE_NAMES.DISCOVERY);
                if (!queue) {
                    return reply.status(503).send({ success: false, message: 'discovery queue unavailable' });
                }
                const job = await queue.add(
                    `discovery-${profile.id}-${Date.now()}`,
                    { profile, triggeredBy: 'manual' } satisfies DiscoveryJob,
                    { priority: 2 }
                );
                logger.info('Admin triggered discovery sweep', { profile: profile.name, jobId: job.id });
                return reply.send({ success: true, jobId: job.id ?? undefined, message: `Discovery queued for ${profile.name}` });
            } catch (error) {
                logger.error('Admin discovery trigger failed', error);
                return reply.status(500).send({ success: false, message: error instanceof Error ? error.message : 'Unknown error' });
            }
        }
    );

    /**
     * Import channels from a pasted youtubei/v1 payload (the manual seed path).
     * POST /admin/discovery/import-youtube
     *
     * Synchronous: parses the blob, enriches each channel via guest InnerTube,
     * and posts them as suggestions for review. bodyLimit is raised because a
     * personalized home-feed dump easily exceeds Fastify's 1 MB default.
     */
    fastify.post<{
        Body: { raw?: unknown; profileId?: string; tenantId?: string; keywords?: string[] };
    }>(
        '/admin/discovery/import-youtube',
        { preHandler: verifyAdminAuth, bodyLimit: 16 * 1024 * 1024 },
        async (request, reply) => {
            const { raw, profileId, tenantId, keywords } = request.body ?? {};
            if (!raw || typeof raw !== 'object') {
                return reply.status(400).send({ success: false, message: 'raw youtubei/v1 payload (object) is required' });
            }
            try {
                const result = await importYouTubeFeed({ raw, profileId, tenantId, keywords });
                logger.info('Admin imported YouTube feed', { profileId, ...result });
                return reply.send({ success: true, ...result });
            } catch (error) {
                logger.error('YouTube import failed', error);
                return reply.status(500).send({ success: false, message: error instanceof Error ? error.message : 'Unknown error' });
            }
        }
    );

    /**
     * Import channels from pasted YouTube links/@handles (the low-friction seed
     * path). POST /admin/discovery/import-youtube-links
     *
     * Synchronous: resolves each reference to its channel via guest InnerTube,
     * enriches it, and posts suggestions for review — same path as the JSON paste,
     * minus the 1 MB DevTools blob.
     */
    fastify.post<{
        Body: { inputs?: string[]; profileId?: string; tenantId?: string; keywords?: string[] };
    }>(
        '/admin/discovery/import-youtube-links',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { inputs, profileId, tenantId, keywords } = request.body ?? {};
            if (!Array.isArray(inputs) || inputs.length === 0) {
                return reply.status(400).send({ success: false, message: 'inputs (array of YouTube links/@handles) is required' });
            }
            try {
                const result = await importYouTubeLinks({ inputs, profileId, tenantId, keywords });
                logger.info('Admin imported YouTube links', { profileId, ...result });
                return reply.send({ success: true, ...result });
            } catch (error) {
                logger.error('YouTube link import failed', error);
                return reply.status(500).send({ success: false, message: error instanceof Error ? error.message : 'Unknown error' });
            }
        }
    );

    /**
     * Run Short-Form Creator Radar (TikTok & Instagram) discovery sweep.
     * POST /admin/discovery/short-form/run
     */
    fastify.post<{
        Body: {
            topics?: string[];
            languages?: string[];
            platforms?: string[];
            maxCreators?: number;
            maxAudits?: number;
            tenantId?: string;
            existingKeys?: string[];
        };
    }>(
        '/admin/discovery/short-form/run',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { topics, languages, platforms, maxCreators, maxAudits, tenantId, existingKeys } = request.body ?? {};
            if (!Array.isArray(topics) || topics.length === 0) {
                return reply.status(400).send({ success: false, message: 'topics (non-empty array) is required' });
            }
            try {
                const result = await runShortFormDiscovery({
                    topics,
                    languages,
                    platforms,
                    maxCreators,
                    maxAudits,
                    tenantId,
                    existingKeys,
                });
                logger.info('Short-Form Creator Radar completed', { tenantId, stats: result.stats });
                return reply.send(result);
            } catch (error) {
                logger.error('Short-Form Creator Radar failed', error);
                return reply.status(500).send({
                    success: false,
                    message: error instanceof Error ? error.message : 'Short-form discovery failed',
                });
            }
        }
    );

    /**
     * Trigger RSS poll (convenience endpoint)
     * POST /admin/trigger/rss
     */
    fastify.post<{ Body: { feedUrl: string; name?: string }; Reply: TriggerResponse }>(
		'/admin/trigger/rss', { preHandler: verifyAdminAuth }, async (_request, reply) =>
			reply.status(410).send({ success: false, message: 'Legacy source admission is disabled; create a CMS durable source-run request.' }),
	);

    /**
     * Trigger YouTube poll
     * POST /admin/trigger/youtube
     */
    fastify.post<{ Body: { channelId?: string; playlistId?: string; name?: string }; Reply: TriggerResponse }>(
		'/admin/trigger/youtube', { preHandler: verifyAdminAuth }, async (_request, reply) =>
			reply.status(410).send({ success: false, message: 'Legacy source admission is disabled; create a CMS durable source-run request.' }),
	);

    /**
     * Trigger Reddit poll
     * POST /admin/trigger/reddit
     */
    fastify.post<{ Body: { subreddit: string; sortBy?: string; minScore?: number }; Reply: TriggerResponse }>(
		'/admin/trigger/reddit', { preHandler: verifyAdminAuth }, async (_request, reply) =>
			reply.status(410).send({ success: false, message: 'Legacy source admission is disabled; create a CMS durable source-run request.' }),
	);

    /**
     * Self-restart
     * POST /admin/restart
     *
     * Replies 202 then sends SIGTERM to the process so the existing
     * graceful-shutdown handler in src/index.ts runs (closes workers,
     * queues, Redis). The process must be supervised (Cranl, k8s, systemd,
     * Docker restart:always) for it to actually come back.
     */
    fastify.post(
        '/admin/restart',
        { preHandler: verifyAdminAuth },
        async (_request, reply) => {
            logger.info('Restart requested via /admin/restart');
            reply.code(202).send({
                message:
                    'Restart accepted. Service is shutting down — supervisor must bring it back.',
                service: 'aggregation',
            });

            setTimeout(() => {
                process.kill(process.pid, 'SIGTERM');
            }, 250);
        }
    );

    /**
     * Get all queue statistics
     * GET /admin/queues
     */
    fastify.get<{ Reply: QueueStatsResponse[] }>(
        '/admin/queues',
        { preHandler: verifyAdminAuth },
        async (_request, reply) => {
            const stats: QueueStatsResponse[] = [];

            for (const queueName of Object.values(QUEUE_NAMES)) {
                const queue = getQueue(queueName);
                if (!queue) continue;

                const counts = await queue.getJobCounts();

                stats.push({
                    queue: queueName,
                    waiting: counts.waiting || 0,
                    active: counts.active || 0,
                    completed: counts.completed || 0,
                    failed: counts.failed || 0,
                    delayed: counts.delayed || 0,
                });
            }

            return reply.send(stats);
        }
    );

    /**
     * Get specific queue statistics
     * GET /admin/queues/:name/stats
     */
    fastify.get<{ Params: { name: string }; Reply: QueueStatsResponse | { error: string } }>(
        '/admin/queues/:name/stats',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { name } = request.params;
            const queue = getQueue(name as any);

            if (!queue) {
                return reply.status(404).send({ error: `Queue '${name}' not found` });
            }

            const counts = await queue.getJobCounts();

            return reply.send({
                queue: name,
                waiting: counts.waiting || 0,
                active: counts.active || 0,
                completed: counts.completed || 0,
                failed: counts.failed || 0,
                delayed: counts.delayed || 0,
            });
        }
    );

    // Queue purge is destructive infrastructure control and permanently
    // manual-only. A dashboard/browser must not be able to discard durable
    // source-run evidence or kill a fenced owner.
    fastify.post('/admin/queues/purge', { preHandler: verifyAdminAuth }, async (_request, reply) =>
        reply.status(410).send({ success: false, message: 'Queue purge is manual-only and unavailable through the API.' })
    );

    /**
     * Get job by ID from any queue
     * GET /admin/jobs/:id
     */
    fastify.get<{ Params: { id: string }; Querystring: { queue?: string }; Reply: JobResponse | { error: string } }>(
        '/admin/jobs/:id',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { id } = request.params;
            const { queue: queueName } = request.query;

            // If queue specified, search that queue only
            const queuesToSearch = queueName
                ? [queueName]
                : Object.values(QUEUE_NAMES);

            for (const qName of queuesToSearch) {
                const queue = getQueue(qName as any);
                if (!queue) continue;

                const job = await queue.getJob(id);
                if (job) {
                    const state = await job.getState();
                    return reply.send({
                        id: job.id || id,
                        name: job.name,
						metadata: safeJobMetadata(job.data),
                        state,
						progress: typeof job.progress === 'number' ? job.progress : undefined,
                        attemptsMade: job.attemptsMade,
						failedCode: job.failedReason ? safeFailureCode(job.failedReason) : undefined,
						failedSummary: job.failedReason ? safeFailureSummary(job.failedReason) : undefined,
                        processedOn: job.processedOn,
                        finishedOn: job.finishedOn,
                        timestamp: job.timestamp,
                    });
                }
            }

            return reply.status(404).send({ error: `Job '${id}' not found` });
        }
    );

    /**
     * Get rate limit status
     * GET /admin/ratelimits/:sourceType
     */
    fastify.get<{ Params: { sourceType: string }; Querystring: { sourceId?: string } }>(
        '/admin/ratelimits/:sourceType',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { sourceType } = request.params;
            const { sourceId } = request.query;

            const status = await rateLimiter.getRateLimitStatus(sourceType, sourceId);
            return reply.send({
                sourceType,
                sourceId: sourceId || 'default',
                ...status,
            });
        }
    );

    /**
     * Get all rate limit configurations
     * GET /admin/ratelimits
     */
    fastify.get('/admin/ratelimits', { preHandler: verifyAdminAuth }, async (_request, reply) => {
        const limits = rateLimiter.getRateLimits();
        return reply.send(limits);
    });

    /**
     * Get scheduled jobs
     * GET /admin/scheduled
     */
    fastify.get('/admin/scheduled', { preHandler: verifyAdminAuth }, async (_request, reply) => {
        const jobs = await scheduler.getScheduledJobs();
        return reply.send(jobs);
    });

    /**
     * Search iTunes for podcasts
     * GET /admin/itunes/search
     */
    fastify.get<{ Querystring: { term: string; limit?: number; country?: string } }>(
        '/admin/itunes/search',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { term, limit, country } = request.query;

            if (!term) {
                return reply.status(400).send({ error: 'term query parameter is required' });
            }

            if (!itunesSearch.isEnabled()) {
                return reply.status(503).send({ error: 'iTunes Search is disabled' });
            }

            try {
                const result = await itunesSearch.searchPodcasts(term, limit || 25, country || 'US');
                return reply.send(result);
            } catch (error) {
                logger.error('iTunes search endpoint error', error);
                return reply.status(500).send({ error: 'iTunes search failed' });
            }
        }
    );

    /**
     * Resolve a YouTube channel URL/@handle to channel metadata (name + avatar)
     * GET /admin/youtube/resolve?url=...
     */
    fastify.get<{ Querystring: { url: string } }>(
        '/admin/youtube/resolve',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { url } = request.query;
            if (!url) {
                return reply.status(400).send({ error: 'url query parameter is required' });
            }
            try {
                const channel = await resolveYoutubeChannel(url);
                if (!channel) {
                    return reply.status(404).send({ error: 'Could not resolve a YouTube channel from that URL' });
                }
                return reply.send(channel);
            } catch (error) {
                logger.error('YouTube resolve endpoint error', error);
                return reply.status(500).send({ error: 'YouTube resolve failed' });
            }
        }
    );

    // Retained only as explicit denial endpoints for old Console/bookmark
    // callers. Exact stage recovery is admitted exclusively by CMS.
    fastify.post<{ Body: RetryFailedBody; Reply: RetryFailedResponse }>(
        '/admin/retry-failed',
        { preHandler: verifyAdminAuth },
        async (_request, reply) => reply.status(410).send({ success: false, message: 'Legacy aggregate retry is disabled; use a CMS-approved exact-stage pipeline repair.', requeued: 0, total: 0, errors: [] })
    );

    fastify.post<{ Body: RetryFailedBody; Reply: RetryFailedResponse }>(
        '/admin/retry-pending',
        { preHandler: verifyAdminAuth },
        async (_request, reply) => reply.status(410).send({ success: false, message: 'Legacy aggregate retry is disabled; use a CMS-approved exact-stage pipeline repair.', requeued: 0, total: 0, errors: [] })
    );

    // -----------------------------------------------------------------
    // Storage management
    // -----------------------------------------------------------------

    /**
     * GET /admin/storage/stats
     * Live bucket usage for primary (and cold, if configured), grouped by
     * artifact type. Cached briefly to avoid hammering S3.
     */
    interface StatsPayload {
        used_bytes: number;
        object_count: number;
        by_artifact_type: Record<string, number>;
        cold_enabled: boolean;
        cold?: {
            used_bytes: number;
            object_count: number;
            by_artifact_type: Record<string, number>;
        };
    }
    let cachedStats: { at: number; data: StatsPayload } | null = null;
    let statsInFlight: Promise<StatsPayload> | null = null;
    const STORAGE_STATS_TTL_MS = 60 * 1000;

    async function loadStorageStatsPayload(): Promise<StatsPayload> {
        const primary = await computeStorageUsage('primary');
        const payload: StatsPayload = {
            used_bytes: primary.usedBytes,
            object_count: primary.objectCount,
            by_artifact_type: primary.byArtifactType,
            cold_enabled: isColdTierConfigured(),
        };
        if (payload.cold_enabled) {
            try {
                const cold = await computeStorageUsage('cold');
                payload.cold = {
                    used_bytes: cold.usedBytes,
                    object_count: cold.objectCount,
                    by_artifact_type: cold.byArtifactType,
                };
            } catch (coldErr) {
                logger.warn('storage.stats: cold tier query failed', { error: (coldErr as Error).message });
            }
        }
        cachedStats = { at: Date.now(), data: payload };
        return payload;
    }

    const storageStatsHandler = async (_request: FastifyRequest, reply: FastifyReply) => {
        if (cachedStats && Date.now() - cachedStats.at < STORAGE_STATS_TTL_MS) {
            return reply.send(cachedStats.data);
        }
        try {
            if (!statsInFlight) {
                statsInFlight = loadStorageStatsPayload().finally(() => {
                    statsInFlight = null;
                });
            }
            const payload = await statsInFlight;
            return reply.send(payload);
        } catch (err) {
            logger.error('storage.stats: failed', err);
            return reply.status(502).send({
                error: err instanceof Error ? err.message : 'storage stats failed',
            });
        }
    };
    fastify.get('/admin/storage/stats', { preHandler: verifyAdminAuth }, storageStatsHandler);
    // A read-only owner projection for CMS workers: no admin JWT, queue or
    // storage-mutation capability is granted by this service credential.
    fastify.get('/internal/storage/stats', { preHandler: verifyInternalServiceAuth }, storageStatsHandler);

    /**
     * GET /internal/storage/inventory
     * Read-only complete key inventory across configured tiers for CMS storage
     * reconciliation and missing-object quarantine.
     */
    fastify.get(
        '/internal/storage/inventory',
        { preHandler: verifyInternalServiceAuth },
        async (_request, reply) => {
            try {
                const snapshot = await listConfiguredTierInventories();
                cachedStats = null;
                return reply.send(snapshot);
            } catch (err) {
                logger.error('storage.inventory: failed', err);
                return reply.status(502).send({
                    error: err instanceof Error ? err.message : 'storage inventory failed',
                });
            }
        }
    );

    interface DeleteObjectsBody {
        keys?: string[];
        content_ids?: string[];
        artifacts?: string[];
        tier?: 'primary' | 'cold';
    }

    /**
     * POST /admin/storage/delete-objects
     * Either delete a list of explicit S3 keys, or all artifacts for a list of content IDs.
     * Defaults to primary tier; pass `tier: 'cold'` to delete from cold storage.
     */
    fastify.post<{ Body: DeleteObjectsBody }>(
        '/admin/storage/delete-objects',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { keys, content_ids: contentIds, artifacts, tier = 'primary' } = request.body ?? {};
            try {
                let deletedCount = 0;
                let freedBytes = 0;
                const errors: string[] = [];
                const results: Array<{
                    content_id: string;
                    deleted_count: number;
                    freed_bytes: number;
                    objects_absent: boolean;
                    requested_artifacts_absent: boolean;
                    errors: string[];
                }> = [];

                if (keys && keys.length > 0) {
                    const out = await deleteObjectsByKeys(keys, tier);
                    deletedCount += out.deletedCount;
                    freedBytes += out.freedBytes;
                    errors.push(...out.errors);
                }
                if (contentIds && contentIds.length > 0) {
                    for (const id of contentIds) {
                        try {
                            const out = await deleteContentObjects(id, artifacts, tier);
                            deletedCount += out.deletedCount;
                            freedBytes += out.freedBytes;
                            errors.push(...out.errors.map((error) => `${id}: ${error}`));
                            results.push({
                                content_id: id,
                                deleted_count: out.deletedCount,
                                freed_bytes: out.freedBytes,
                                objects_absent: out.objectsAbsent,
                                requested_artifacts_absent: out.requestedArtifactsAbsent,
                                errors: out.errors,
                            });
                        } catch (err) {
                            const message = err instanceof Error ? err.message : String(err);
                            errors.push(`${id}: ${message}`);
                            results.push({
                                content_id: id,
                                deleted_count: 0,
                                freed_bytes: 0,
                                objects_absent: false,
                                requested_artifacts_absent: false,
                                errors: [message],
                            });
                        }
                    }
                }
                cachedStats = null;
                return reply.send({ deleted_count: deletedCount, freed_bytes: freedBytes, errors, results });
            } catch (err) {
                logger.error('storage.delete-objects: failed', err);
                return reply.status(500).send({ error: err instanceof Error ? err.message : 'delete failed' });
            }
        }
    );

    interface SweepBody {
        tenant_id?: string;
        trigger?: 'auto' | 'manual';
        candidate_ids?: string[];
        max_bytes?: number;
        limit?: number;
        archive_action?: 'move_to_cold' | 're_encode' | string;
    }

    /**
     * POST /admin/storage/sweep
     * Run one sweep cycle inline (no BullMQ) for the given tenant. Used by the
     * "Run sweep now" button in Platform-Console.
     */
    fastify.post<{ Body: SweepBody }>(
        '/admin/storage/sweep',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const tenantId = (request.body?.tenant_id ?? 'default').trim();
            const trigger = request.body?.trigger === 'auto' ? 'auto' : 'manual';

            try {
                const policies = await cmsClient.listStoragePolicies();
                const policy =
                    policies.all.find(p => p.tenant_id === tenantId) ??
                    policies.global ??
                    null;
                if (!policy) {
                    return reply.status(404).send({ error: 'No policy found' });
                }
                const effective = { ...policy, tenant_id: tenantId };
                const archiveAction =
                    request.body?.archive_action === 'move_to_cold' || request.body?.archive_action === 're_encode'
                        ? request.body.archive_action
                        : undefined;
                const candidateIds = Array.isArray(request.body?.candidate_ids)
                    ? request.body.candidate_ids.map(id => id.trim()).filter(Boolean)
                    : undefined;
                const result = await runSweepForTenant(effective, trigger, {
                    archiveAction,
                    candidateIds,
                    maxBytes: request.body?.max_bytes,
                    limit: request.body?.limit,
                });
                cachedStats = null;
                return reply.send({
                    success: true,
                    deleted_count: result.deletedCount,
                    moved_to_cold_count: result.movedToColdCount,
                    re_encoded_count: result.reEncodedCount,
                    freed_bytes: result.freedBytes,
                    skipped: result.skipped,
                    reason: result.reason,
                    error: result.error,
                });
            } catch (err) {
                logger.error('storage.sweep: failed', err);
                return reply.status(500).send({ error: err instanceof Error ? err.message : 'sweep failed' });
            }
        }
    );

    /**
     * POST /admin/storage/policy-changed
     * Tells Aggregation to re-register repeatable BullMQ sweepers based on the
     * current set of CMS policies. Called by CMS after a PUT to the policy.
     */
    fastify.post(
        '/admin/storage/policy-changed',
        { preHandler: verifyAdminAuth },
        async (_request, reply) => {
            try {
                await syncRepeatableSweepers();
                return reply.send({ success: true });
            } catch (err) {
                logger.error('storage.policy-changed: failed', err);
                return reply.status(500).send({ error: err instanceof Error ? err.message : 'sync failed' });
            }
        }
    );

    /**
     * GET /admin/storage/reconcile
     * Walks S3 + CMS to find orphan objects and missing artifacts.
     */
    fastify.get(
        '/admin/storage/reconcile',
        { preHandler: verifyAdminAuth },
        async (_request, reply) => {
            try {
                const out = await reconcileStorage();
                return reply.send({
                    orphan_keys: out.orphanKeys,
                    missing_objects: out.missingObjects,
                    orphan_count: out.orphanCount,
                    missing_count: out.missingCount,
                    missing_item_count: out.missingItemCount,
                    missing_items: out.missingItems,
                    scanned_object_count: out.scannedObjectCount,
                    scanned_cms_item_count: out.scannedCmsItemCount,
                    partial: out.partial,
                    truncated_reason: out.truncatedReason,
                });
            } catch (err) {
                logger.error('storage.reconcile: failed', err);
                return reply.status(500).send({ error: err instanceof Error ? err.message : 'reconcile failed' });
            }
        }
    );

    // Make TypeScript happy about the unused enqueue helper (kept for future
    // policy-changed-driven enqueue path).
    void (async () => {
        const _: StorageSweepJob = { tenantId: '', trigger: 'auto' };
        return _;
    });

    // -------------------------------------------------------------------------
    // Quality Management endpoints
    // -------------------------------------------------------------------------

    interface ProbeBody {
        content_item_id: string;
        tier?: 'primary' | 'cold';
    }

    /**
     * POST /admin/quality/probe
     * Live ffprobe of a content item's primary media artifact. Returns the
     * raw container info (duration, dims, bitrate, codecs) so the Console can
     * compute projected savings against arbitrary profiles client-side.
     */
    fastify.post<{ Body: ProbeBody }>(
        '/admin/quality/probe',
        { preHandler: verifyAdminAuth },
        async (request, reply) => {
            const { content_item_id, tier } = request.body ?? ({} as ProbeBody);
            if (!content_item_id) {
                return reply.status(400).send({ error: 'content_item_id is required' });
            }
            try {
                const out = await probeContentItem(content_item_id, tier ?? 'primary');
                return reply.send(out);
            } catch (err) {
                logger.error('quality.probe: failed', err, { content_item_id });
                return reply.status(500).send({
                    error: err instanceof Error ? err.message : 'probe failed',
                });
            }
        }
    );

    // POST /admin/quality/re-encode removed in Phase 7 — re-encoding is
    // orchestrated entirely from inside Aggregation by the storage sweep
    // worker (when archive_action='re_encode'). The CMS no longer calls a
    // re-encode HTTP endpoint; storage.service enqueues onto QUALITY_REENCODE
    // directly via getQueue(). Manual one-shot re-encodes are surfaced through
    // the storage "Run sweep now" button instead.

    /**
     * GET /admin/quality/queue-depth
     * Live queue stats for the in-flight badge in Console.
     */
    fastify.get(
        '/admin/quality/queue-depth',
        { preHandler: verifyAdminAuth },
        async (_request, reply) => {
            const queue = getQueue(QUEUE_NAMES.QUALITY_REENCODE);
            if (!queue) {
                return reply.send({ active: 0, waiting: 0, delayed: 0, failed: 0 });
            }
            const [active, waiting, delayed, failed] = await Promise.all([
                queue.getActiveCount(),
                queue.getWaitingCount(),
                queue.getDelayedCount(),
                queue.getFailedCount(),
            ]);
            return reply.send({ active, waiting, delayed, failed });
        }
    );
}
