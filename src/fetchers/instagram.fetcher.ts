import { cmsClient } from '../cms/client.js';
import { logger } from '../observability/logger.js';
import {
    executeCapability,
    type InstagramReelsInput,
    type InstagramReelsOutput,
} from '../providers/index.js';
import { processCarouselExplainer } from '../services/short-form-carousel.js';
import {
    isEligibleForLongFormDirectPod,
    processPodcastClipPointer,
} from '../services/short-form-clip-radar.js';
import { synthesizeSpokenDispatch } from '../services/short-form-dispatch.js';
import { ingestCreatorDigestPart, ingestShortFormSeriesPart } from '../services/series-detector.js';
import { harvestSharedAudioPerspectives } from '../services/short-form-perspectives.js';
import { isEphemeralShortFormCdnUrl, rehostShortFormImage } from '../services/short-form-rehost.js';
import {
    detectSeriesPartMarker,
    routeShortFormItem,
    type ShortFormNormalizationMode,
} from '../services/short-form-router.js';
import type { Fetcher, FetchResult, RawFetchedItem, SourceConfig } from './types.js';

function parseInstagramHandle(raw: string): string {
    const trimmed = (raw || '').trim();
    if (!trimmed) return '';
    try {
        const u = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
        const first = u.pathname.split('/').filter(Boolean)[0] ?? '';
        return first.replace(/^@/, '').trim();
    } catch {
        return trimmed.replace(/^@/, '').split(/[/?#]/)[0]?.trim() ?? '';
    }
}

function resolveNormalizationMode(settings: Record<string, unknown>): ShortFormNormalizationMode {
    const mode = settings['normalization_mode'];
    if (
        mode === 'auto_route' ||
        mode === 'news_dispatches_only' ||
        mode === 'news_and_digest_pods' ||
        mode === 'long_pods_only' ||
        mode === 'clip_radar_only'
    ) {
        return mode;
    }
    return 'auto_route';
}

export const instagramFetcher: Fetcher = {
    sourceType: 'INSTAGRAM',

    async fetch(config: SourceConfig, cursor?: string, signal?: AbortSignal): Promise<FetchResult> {
        const settings = (config.settings ?? {}) as Record<string, unknown>;
        const tenantId = typeof settings['tenant_id'] === 'string' && settings['tenant_id']
            ? settings['tenant_id']
            : 'default';

        const policy = await cmsClient.getShortFormPolicy(tenantId).catch(() => ({
            tenant_id: tenantId,
            enabled: false,
            min_transcript_words_news: 35,
            min_speech_wpm_pods: 70,
            max_daily_posts_per_source: 25,
            rehost_cover_images: true,
            enable_dispatch_companion_audio: true,
            max_companion_audio_sec: 180,
            enable_carousel_ocr: true,
            min_carousel_ocr_confidence: 0.55,
            min_carousel_word_count: 25,
            max_carousel_slides: 12,
            enable_series_stitching: false,
            enable_multi_voice_briefings: false,
            series_buffer_window_hours: 48,
            min_series_cohesion: 0.75,
        }));

        if (!policy.enabled) {
            return {
                items: [],
                hasMore: false,
                metadata: {
                    totalFetched: 0,
                    skipped: 0,
                    errors: 0,
                    unavailable: true,
                    reason: 'Short-form intake is disabled by tenant policy.',
                },
            };
        }

        const handle =
            (typeof settings['username'] === 'string' && settings['username'].trim()) ||
            parseInstagramHandle(config.url);
        if (!handle) {
            return {
                items: [],
                hasMore: false,
                metadata: {
                    totalFetched: 0,
                    skipped: 0,
                    errors: 1,
                    reason: 'No Instagram handle could be resolved from this source.',
                },
            };
        }

        const isPreviewOnly = settings['preview_only'] === true;
        const previewLimit =
            typeof settings['preview_limit'] === 'number' && Number.isFinite(settings['preview_limit'])
                ? Math.min(20, Math.max(1, Math.floor(settings['preview_limit'])))
                : 8;
        const limit = isPreviewOnly
            ? previewLimit
            : Math.min(20, Math.max(1, policy.max_daily_posts_per_source || 20));
        const env = await executeCapability<InstagramReelsInput, InstagramReelsOutput>({
            capability: 'instagram.reels',
            tenantId,
            input: { handle, limit },
            triggerSource: isPreviewOnly ? 'instagram_fetcher_preview' : 'instagram_fetcher',
            signal,
        });

        if (env.status !== 'ok' || !env.payload) {
            return {
                items: [],
                hasMore: false,
                metadata: {
                    totalFetched: 0,
                    skipped: 0,
                    errors: env.status === 'empty' ? 0 : 1,
                    unavailable: env.status === 'budget_blocked' || env.status === 'rate_limited',
                    reason: `Instagram provider ${env.status}: ${env.error_code ?? 'no items'}`,
                },
            };
        }

        if (isPreviewOnly) {
            const previewItems: RawFetchedItem[] = env.payload.reels.slice(0, previewLimit).map((reel) => {
                const itemUrl = reel.url || config.url;
                const title = (reel.caption?.trim() || reel.transcript_text?.trim() || `@${handle} Instagram ${reel.id}`).slice(0, 120);
                const contentBody = reel.transcript_text?.trim() || reel.caption?.trim() || itemUrl;
                const excerpt = (reel.caption || reel.transcript_text || '').slice(0, 280);
                return {
                    externalId: reel.id,
                    sourceType: 'INSTAGRAM',
                    url: itemUrl,
                    title,
                    content: contentBody,
                    excerpt,
                    author: reel.author_name || reel.author_handle || handle,
                    publishedAt: reel.published_at ?? undefined,
                    thumbnailUrl: reel.cover_image_url ?? undefined,
                    duration: reel.duration_sec ?? undefined,
                    engagement: {
                        views: reel.views,
                        likes: reel.likes,
                        comments: reel.comments,
                    },
                    metadata: {
                        platform: 'INSTAGRAM',
                        authorHandle: reel.author_handle ?? handle,
                        postKind: reel.post_kind ?? 'reel',
                        previewOnly: true,
                        provider_provenance: {
                            adapter_id: env.adapter_id,
                            tier_used: env.tier_used,
                            cached: env.cached,
                            settled_cost_usd: env.settled_cost_usd,
                        },
                    },
                    fetchedAt: new Date().toISOString(),
                };
            });
            return {
                items: previewItems,
                cursor: env.payload.reels[0]?.id ?? cursor,
                hasMore: false,
                metadata: {
                    totalFetched: previewItems.length,
                    skipped: 0,
                    errors: 0,
                },
            };
        }

        const normalizationMode = resolveNormalizationMode(settings);
        const isVerifiedOfficial = settings['is_verified_official'] === true;
        const maxProviderCalls =
            typeof settings['max_provider_calls'] === 'number' &&
            Number.isFinite(settings['max_provider_calls']) &&
            settings['max_provider_calls'] > 0
                ? settings['max_provider_calls']
                : null;
        let providerCallsUsed = 1;
        const items: RawFetchedItem[] = [];
        const sharedAudioIds = new Set<string>();
        let skipped = 0;
        let hasDeferredDispatch = false;

        for (const reel of env.payload.reels) {
            if (cursor && reel.id === cursor) {
                skipped++;
                continue;
            }

            const itemUrl = reel.url || config.url;
            let transcriptText = reel.transcript_text ?? '';
            let language = reel.language ?? null;
            let transcriptSegments: Array<{ start: number; end: number; text: string }> | undefined;

            const hasSeriesMarker = detectSeriesPartMarker(reel.caption);
            const isDeterministicLongPodsDrop =
                normalizationMode === 'long_pods_only' &&
                (reel.duration_sec === null || reel.duration_sec === undefined || reel.duration_sec < 270) &&
                !hasSeriesMarker;
            const isCarousel = reel.post_kind === 'carousel' || (reel.slide_image_urls?.length ?? 0) >= 2;
            const isShortSilentDuration =
                reel.duration_sec !== null && reel.duration_sec !== undefined && reel.duration_sec < 25;
            const hasBudgetForTranscript =
                maxProviderCalls === null || providerCallsUsed < maxProviderCalls;

            if (
                !transcriptText.trim() &&
                !isDeterministicLongPodsDrop &&
                !isCarousel &&
                !isShortSilentDuration &&
                itemUrl &&
                hasBudgetForTranscript
            ) {
                providerCallsUsed++;
                const trEnv = await executeCapability<
                    { url: string },
                    {
                        text: string;
                        language?: string | null;
                        segments?: Array<{ start: number; end: number; text: string }>;
                    }
                >({
                    capability: 'instagram.reel_transcript',
                    tenantId,
                    input: { url: itemUrl },
                    triggerSource: 'instagram_fetcher_transcript',
                    signal,
                }).catch(() => null);
                if (trEnv?.status === 'ok' && trEnv.payload?.text) {
                    transcriptText = trEnv.payload.text;
                    language = trEnv.payload.language ?? language;
                    if (Array.isArray(trEnv.payload.segments) && trEnv.payload.segments.length > 0) {
                        transcriptSegments = trEnv.payload.segments;
                    }
                }
            }

            const decision = await routeShortFormItem(
                {
                    tenantId,
                    sourceId: config.id,
                    platform: 'INSTAGRAM',
                    externalId: reel.id,
                    url: itemUrl,
                    authorHandle: reel.author_handle ?? handle,
                    authorName: reel.author_name ?? config.name,
                    caption: reel.caption ?? '',
                    postKind: reel.post_kind ?? 'reel',
                    durationSec: reel.duration_sec ?? null,
                    transcriptText,
                    language,
                    coverImageUrl: reel.cover_image_url ?? null,
                    slideImageUrls: reel.slide_image_urls ?? [],
                    publishedAt: reel.published_at ?? null,
                    views: reel.views,
                    likes: reel.likes,
                    comments: reel.comments,
                    normalizationMode,
                },
                policy,
                { signal },
            );

            if (decision.drop) {
                skipped++;
                continue;
            }

            if (decision.routeClass === 'podcast_clip_pointer') {
                await processPodcastClipPointer({
                    tenantId,
                    platform: 'INSTAGRAM',
                    externalId: reel.id,
                    clipUrl: itemUrl,
                    creatorHandle: reel.author_handle ?? handle,
                    caption: reel.caption ?? '',
                    transcriptText,
                    views: reel.views,
                    likes: reel.likes,
                    signal,
                }).catch((err) => {
                    logger.warn('Instagram podcast_clip_pointer radar failed', {
                        sourceId: config.id,
                        reelId: reel.id,
                        error: err instanceof Error ? err.message : String(err),
                    });
                });
                skipped++;
                continue;
            }

            if (decision.routeClass === 'long_spoken_pod') {
                const podGate = isEligibleForLongFormDirectPod({
                    durationSec: reel.duration_sec ?? null,
                    transcriptText,
                    minSpeechWpmPods: policy.min_speech_wpm_pods,
                });
                if (!podGate.eligible) {
                    logger.info('Instagram long_spoken_pod rejected by direct Pods gate', {
                        sourceId: config.id,
                        reelId: reel.id,
                        reason: podGate.reason,
                        durationSec: reel.duration_sec ?? null,
                    });
                    skipped++;
                    continue;
                }
            }

            let title = (reel.caption?.trim() || transcriptText.trim() || `@${handle} Instagram ${reel.id}`).slice(0, 120);
            let contentBody = transcriptText.trim() || reel.caption?.trim() || itemUrl;
            let excerpt = (reel.caption || transcriptText || '').slice(0, 280);
            let dispatchMetadata: Record<string, unknown> = {};

            let effectiveRouteClass = decision.routeClass;
            if (effectiveRouteClass === 'multi_part_series' && policy.enable_series_stitching === true) {
                const seriesResult = await ingestShortFormSeriesPart({
                    tenantId,
                    platform: 'INSTAGRAM',
                    externalId: reel.id,
                    originalUrl: itemUrl,
                    creatorHandle: reel.author_handle ?? handle,
                    creatorDisplayName: reel.author_name ?? config.name,
                    caption: reel.caption ?? '',
                    transcriptText,
                    transcriptSegments,
                    durationSec: reel.duration_sec ?? null,
                    publishedAt: reel.published_at ?? null,
                    windowHours: policy.series_buffer_window_hours ?? 48,
                    signal,
                });
                if (seriesResult.status === 'ingested') {
                    logger.info('Instagram series part buffered for stitching', {
                        sourceId: config.id,
                        reelId: reel.id,
                        bufferId: seriesResult.bufferId,
                        seriesKey: seriesResult.seriesKey,
                        partOrdinal: seriesResult.partOrdinal,
                    });
                    skipped++;
                    continue;
                }
                if (seriesResult.status === 'fallback_dispatch') {
                    effectiveRouteClass = 'spoken_news_dispatch';
                } else {
                    logger.warn('Instagram series part ingestion failed; falling back to spoken_news_dispatch', {
                        sourceId: config.id,
                        reelId: reel.id,
                        reason: seriesResult.reason,
                    });
                    effectiveRouteClass = 'spoken_news_dispatch';
                }
            }

            if (effectiveRouteClass === 'spoken_news_dispatch') {
                const dispatch = await synthesizeSpokenDispatch(
                    {
                        tenantId,
                        platform: 'INSTAGRAM',
                        externalId: reel.id,
                        originalUrl: itemUrl,
                        creatorHandle: reel.author_handle ?? handle,
                        creatorDisplayName: reel.author_name ?? config.name,
                        languageHint: language === 'ar' || language === 'en' ? language : 'auto',
                        caption: reel.caption ?? '',
                        transcriptText,
                        durationSec: reel.duration_sec ?? null,
                        publishedAt: reel.published_at ?? null,
                        isVerifiedOfficial,
                        signal,
                    },
                    policy,
                );
                if (dispatch.status !== 'synthesized') {
                    if (dispatch.status === 'deferred') {
                        hasDeferredDispatch = true;
                    }
                    skipped++;
                    continue;
                }
                title = dispatch.title;
                contentBody = dispatch.bodyText;
                excerpt = dispatch.excerpt;
                language = dispatch.language;
                dispatchMetadata = {
                    shortFormFormat: 'DISPATCH',
                    sourceProvenance: dispatch.sourceProvenance,
                    companionAudioUrl: dispatch.companionAudioUrl,
                    companionAudioDurationSec: dispatch.companionAudioDurationSec,
                    isVerifiedOfficialSource: isVerifiedOfficial,
                    dispatchEntities: dispatch.entities,
                    isBreakingAnnouncement: dispatch.isBreakingAnnouncement,
                };
                if (normalizationMode === 'news_and_digest_pods') {
                    const digestResult = await ingestCreatorDigestPart({
                        tenantId,
                        platform: 'INSTAGRAM',
                        externalId: reel.id,
                        originalUrl: itemUrl,
                        creatorHandle: reel.author_handle ?? handle,
                        creatorDisplayName: reel.author_name ?? config.name,
                        dispatchHeadline: dispatch.title,
                        transcriptText,
                        transcriptSegments,
                        durationSec: reel.duration_sec ?? null,
                        publishedAt: reel.published_at ?? null,
                        windowHours: policy.series_buffer_window_hours ?? 48,
                        signal,
                    }).catch((err) => {
                        logger.warn('Instagram creator digest accumulation failed (non-blocking)', {
                            sourceId: config.id,
                            reelId: reel.id,
                            error: err instanceof Error ? err.message : String(err),
                        });
                        return null;
                    });
                    if (digestResult && digestResult.status === 'ingested') {
                        dispatchMetadata.creatorDigestBufferId = digestResult.bufferId;
                        dispatchMetadata.creatorDigestSeriesKey = digestResult.seriesKey;
                    }
                }
            }

            const rawSlides = reel.slide_image_urls ?? [];
            let safeSlideUrls: string[] = [];
            let carouselCoverFallback: string | undefined;

            if (decision.routeClass === 'carousel_explainer') {
                const carousel = await processCarouselExplainer(
                    {
                        tenantId,
                        sourceId: config.id,
                        platform: 'INSTAGRAM',
                        externalId: reel.id,
                        originalUrl: itemUrl,
                        creatorHandle: reel.author_handle ?? handle,
                        creatorDisplayName: reel.author_name ?? config.name,
                        languageHint: language === 'ar' || language === 'en' ? language : 'auto',
                        caption: reel.caption ?? '',
                        slideImageUrls: rawSlides,
                        publishedAt: reel.published_at ?? null,
                        isVerifiedOfficial,
                        signal,
                    },
                    policy,
                );
                if (carousel.status !== 'synthesized') {
                    if (carousel.status === 'deferred') {
                        hasDeferredDispatch = true;
                    }
                    skipped++;
                    continue;
                }
                title = carousel.title;
                contentBody = carousel.bodyText;
                excerpt = carousel.excerpt;
                language = carousel.language;
                safeSlideUrls = carousel.slideGallery.map((s) => s.image_url);
                carouselCoverFallback = carousel.slideGallery[0]?.image_url;
                dispatchMetadata = {
                    shortFormFormat: 'CAROUSEL',
                    sourceProvenance: carousel.sourceProvenance,
                    slideGallery: carousel.slideGallery,
                    isVerifiedOfficialSource: isVerifiedOfficial,
                    carouselEntities: carousel.entities,
                };
            } else if (rawSlides.length > 0) {
                for (const slideUrl of rawSlides) {
                    if (!isEphemeralShortFormCdnUrl(slideUrl)) {
                        safeSlideUrls.push(slideUrl);
                    }
                }
            }

            let safeCoverUrl: string | undefined = carouselCoverFallback;
            if (!safeCoverUrl) {
                if (policy.rehost_cover_images && reel.cover_image_url) {
                    const rehosted = await rehostShortFormImage({
                        imageUrl: reel.cover_image_url,
                        platform: 'INSTAGRAM',
                        externalId: reel.id,
                        tenantId,
                        role: 'cover',
                        signal,
                    });
                    if (rehosted) safeCoverUrl = rehosted;
                } else if (reel.cover_image_url && !isEphemeralShortFormCdnUrl(reel.cover_image_url)) {
                    safeCoverUrl = reel.cover_image_url;
                }
            }

            items.push({
                externalId: reel.id,
                sourceType: 'INSTAGRAM',
                url: itemUrl,
                title,
                content: contentBody,
                excerpt,
                author: reel.author_name || reel.author_handle || handle,
                publishedAt: reel.published_at ?? undefined,
                thumbnailUrl: safeCoverUrl,
                duration: reel.duration_sec ?? undefined,
                engagement: {
                    views: reel.views,
                    likes: reel.likes,
                    comments: reel.comments,
                },
                metadata: {
                    platform: 'INSTAGRAM',
                    authorHandle: reel.author_handle ?? handle,
                    postKind: reel.post_kind ?? 'reel',
                    shortFormRouteClass: effectiveRouteClass,
                    shortFormConfidence: decision.confidence,
                    shortFormDecidedBy: decision.decidedBy,
                    normalizationMode,
                    transcriptText: transcriptText || undefined,
                    monidTranscriptSegments: transcriptSegments,
                    language: language ?? undefined,
                    slideImageUrls: safeSlideUrls,
                    sharedAudioId: reel.shared_audio_id ?? undefined,
                    provider_provenance: {
                        adapter_id: env.adapter_id,
                        tier_used: env.tier_used,
                        cached: env.cached,
                        settled_cost_usd: env.settled_cost_usd,
                    },
                    ...dispatchMetadata,
                },
                fetchedAt: new Date().toISOString(),
            });
            if (reel.shared_audio_id && reel.shared_audio_id.trim()) {
                sharedAudioIds.add(reel.shared_audio_id.trim());
            }
        }

        for (const audioId of Array.from(sharedAudioIds).slice(0, 2)) {
            try {
                await harvestSharedAudioPerspectives({
                    tenantId,
                    audioId,
                    sourceName: config.name,
                    sourceId: config.id,
                });
            } catch (err) {
                logger.warn('Bounded shared-audio perspectives harvest failed', {
                    sourceId: config.id,
                    audioId,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }

        const newestId = env.payload.reels[0]?.id ?? cursor;
        const nextCursor = hasDeferredDispatch ? cursor : newestId;
        logger.info('Instagram source fetched', {
            sourceId: config.id,
            handle,
            fetched: items.length,
            skipped,
            deferred: hasDeferredDispatch,
        });

        return {
            items,
            cursor: nextCursor,
            hasMore: false,
            metadata: {
                totalFetched: items.length,
                skipped,
                errors: 0,
            },
        };
    },
};
