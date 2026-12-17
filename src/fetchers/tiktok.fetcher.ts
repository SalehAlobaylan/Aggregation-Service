import { cmsClient } from '../cms/client.js';
import { logger } from '../observability/logger.js';
import {
    executeCapability,
    type TikTokProfileVideosInput,
    type TikTokProfileVideosOutput,
} from '../providers/index.js';
import { processCarouselExplainer } from '../services/short-form-carousel.js';
import {
    isEligibleForLongFormDirectPod,
    processPodcastClipPointer,
} from '../services/short-form-clip-radar.js';
import { synthesizeSpokenDispatch } from '../services/short-form-dispatch.js';
import { ingestCreatorDigestPart, ingestShortFormSeriesPart } from '../services/series-detector.js';
import { harvestTikTokCommentPerspectives } from '../services/short-form-perspectives.js';
import { isEphemeralShortFormCdnUrl, rehostShortFormImage } from '../services/short-form-rehost.js';
import {
    detectSeriesPartMarker,
    routeShortFormItem,
    type ShortFormNormalizationMode,
} from '../services/short-form-router.js';
import type { Fetcher, FetchResult, RawFetchedItem, SourceConfig } from './types.js';

function parseTikTokHandle(raw: string): string {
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

export const tiktokFetcher: Fetcher = {
    sourceType: 'TIKTOK',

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
            parseTikTokHandle(config.url);
        if (!handle) {
            return {
                items: [],
                hasMore: false,
                metadata: {
                    totalFetched: 0,
                    skipped: 0,
                    errors: 1,
                    reason: 'No TikTok handle could be resolved from this source.',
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
        const env = await executeCapability<TikTokProfileVideosInput, TikTokProfileVideosOutput>({
            capability: 'tiktok.profile_videos',
            tenantId,
            input: { handle, limit },
            triggerSource: isPreviewOnly ? 'tiktok_fetcher_preview' : 'tiktok_fetcher',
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
                    reason: `TikTok provider ${env.status}: ${env.error_code ?? 'no items'}`,
                },
            };
        }

        if (isPreviewOnly) {
            const previewItems: RawFetchedItem[] = env.payload.videos.slice(0, previewLimit).map((video) => {
                const itemUrl = video.url || config.url;
                const title = (video.caption?.trim() || video.transcript_text?.trim() || `@${handle} TikTok ${video.id}`).slice(0, 120);
                const contentBody = video.transcript_text?.trim() || video.caption?.trim() || itemUrl;
                const excerpt = (video.caption || video.transcript_text || '').slice(0, 280);
                return {
                    externalId: video.id,
                    sourceType: 'TIKTOK',
                    url: itemUrl,
                    title,
                    content: contentBody,
                    excerpt,
                    author: video.author_name || video.author_handle || handle,
                    publishedAt: video.published_at ?? undefined,
                    thumbnailUrl: video.cover_image_url ?? undefined,
                    duration: video.duration_sec ?? undefined,
                    engagement: {
                        views: video.views,
                        likes: video.likes,
                        comments: video.comments,
                        shares: video.shares,
                    },
                    metadata: {
                        platform: 'TIKTOK',
                        authorHandle: video.author_handle ?? handle,
                        postKind: video.post_kind ?? 'video',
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
                cursor: env.payload.videos[0]?.id ?? cursor,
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
        const dispatchVideosForPerspectives: Array<{ videoUrl: string; videoId: string; sharedAudioId: string | null }> = [];
        let skipped = 0;
        let hasDeferredDispatch = false;

        for (const video of env.payload.videos) {
            if (cursor && video.id === cursor) {
                skipped++;
                continue;
            }

            const itemUrl = video.url || config.url;
            let transcriptText = video.transcript_text ?? '';
            let language = video.language ?? null;
            let transcriptSegments: Array<{ start: number; end: number; text: string }> | undefined;

            const hasSeriesMarker = detectSeriesPartMarker(video.caption);
            const isDeterministicLongPodsDrop =
                normalizationMode === 'long_pods_only' &&
                (video.duration_sec === null || video.duration_sec === undefined || video.duration_sec < 270) &&
                !hasSeriesMarker;
            const isCarousel = video.post_kind === 'carousel' || (video.slide_image_urls?.length ?? 0) >= 2;
            const isShortSilentDuration =
                video.duration_sec !== null && video.duration_sec !== undefined && video.duration_sec < 25;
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
                    capability: 'tiktok.transcript',
                    tenantId,
                    input: { url: itemUrl },
                    triggerSource: 'tiktok_fetcher_transcript',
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
                    platform: 'TIKTOK',
                    externalId: video.id,
                    url: itemUrl,
                    authorHandle: video.author_handle ?? handle,
                    authorName: video.author_name ?? config.name,
                    caption: video.caption ?? '',
                    postKind: video.post_kind ?? 'video',
                    durationSec: video.duration_sec ?? null,
                    transcriptText,
                    language,
                    coverImageUrl: video.cover_image_url ?? null,
                    slideImageUrls: video.slide_image_urls ?? [],
                    publishedAt: video.published_at ?? null,
                    views: video.views,
                    likes: video.likes,
                    comments: video.comments,
                    shares: video.shares,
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
                    platform: 'TIKTOK',
                    externalId: video.id,
                    clipUrl: itemUrl,
                    creatorHandle: video.author_handle ?? handle,
                    caption: video.caption ?? '',
                    transcriptText,
                    views: video.views,
                    likes: video.likes,
                    signal,
                }).catch((err) => {
                    logger.warn('TikTok podcast_clip_pointer radar failed', {
                        sourceId: config.id,
                        videoId: video.id,
                        error: err instanceof Error ? err.message : String(err),
                    });
                });
                skipped++;
                continue;
            }

            if (decision.routeClass === 'long_spoken_pod') {
                const podGate = isEligibleForLongFormDirectPod({
                    durationSec: video.duration_sec ?? null,
                    transcriptText,
                    minSpeechWpmPods: policy.min_speech_wpm_pods,
                });
                if (!podGate.eligible) {
                    logger.info('TikTok long_spoken_pod rejected by direct Pods gate', {
                        sourceId: config.id,
                        videoId: video.id,
                        reason: podGate.reason,
                        durationSec: video.duration_sec ?? null,
                    });
                    skipped++;
                    continue;
                }
            }

            let title = (video.caption?.trim() || transcriptText.trim() || `@${handle} TikTok ${video.id}`).slice(0, 120);
            let contentBody = transcriptText.trim() || video.caption?.trim() || itemUrl;
            let excerpt = (video.caption || transcriptText || '').slice(0, 280);
            let dispatchMetadata: Record<string, unknown> = {};

            let effectiveRouteClass = decision.routeClass;
            if (effectiveRouteClass === 'multi_part_series' && policy.enable_series_stitching === true) {
                const seriesResult = await ingestShortFormSeriesPart({
                    tenantId,
                    platform: 'TIKTOK',
                    externalId: video.id,
                    originalUrl: itemUrl,
                    creatorHandle: video.author_handle ?? handle,
                    creatorDisplayName: video.author_name ?? config.name,
                    caption: video.caption ?? '',
                    transcriptText,
                    transcriptSegments,
                    durationSec: video.duration_sec ?? null,
                    publishedAt: video.published_at ?? null,
                    windowHours: policy.series_buffer_window_hours ?? 48,
                    signal,
                });
                if (seriesResult.status === 'ingested') {
                    logger.info('TikTok series part buffered for stitching', {
                        sourceId: config.id,
                        videoId: video.id,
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
                    logger.warn('TikTok series part ingestion failed; falling back to spoken_news_dispatch', {
                        sourceId: config.id,
                        videoId: video.id,
                        reason: seriesResult.reason,
                    });
                    effectiveRouteClass = 'spoken_news_dispatch';
                }
            }

            if (effectiveRouteClass === 'spoken_news_dispatch') {
                const dispatch = await synthesizeSpokenDispatch(
                    {
                        tenantId,
                        platform: 'TIKTOK',
                        externalId: video.id,
                        originalUrl: itemUrl,
                        creatorHandle: video.author_handle ?? handle,
                        creatorDisplayName: video.author_name ?? config.name,
                        languageHint: language === 'ar' || language === 'en' ? language : 'auto',
                        caption: video.caption ?? '',
                        transcriptText,
                        durationSec: video.duration_sec ?? null,
                        publishedAt: video.published_at ?? null,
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
                        platform: 'TIKTOK',
                        externalId: video.id,
                        originalUrl: itemUrl,
                        creatorHandle: video.author_handle ?? handle,
                        creatorDisplayName: video.author_name ?? config.name,
                        dispatchHeadline: dispatch.title,
                        transcriptText,
                        transcriptSegments,
                        durationSec: video.duration_sec ?? null,
                        publishedAt: video.published_at ?? null,
                        windowHours: policy.series_buffer_window_hours ?? 48,
                        signal,
                    }).catch((err) => {
                        logger.warn('TikTok creator digest accumulation failed (non-blocking)', {
                            sourceId: config.id,
                            videoId: video.id,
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

            const rawSlides = video.slide_image_urls ?? [];
            let safeSlideUrls: string[] = [];
            let carouselCoverFallback: string | undefined;

            if (decision.routeClass === 'carousel_explainer') {
                const carousel = await processCarouselExplainer(
                    {
                        tenantId,
                        sourceId: config.id,
                        platform: 'TIKTOK',
                        externalId: video.id,
                        originalUrl: itemUrl,
                        creatorHandle: video.author_handle ?? handle,
                        creatorDisplayName: video.author_name ?? config.name,
                        languageHint: language === 'ar' || language === 'en' ? language : 'auto',
                        caption: video.caption ?? '',
                        slideImageUrls: rawSlides,
                        publishedAt: video.published_at ?? null,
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
                if (policy.rehost_cover_images && video.cover_image_url) {
                    const rehosted = await rehostShortFormImage({
                        imageUrl: video.cover_image_url,
                        platform: 'TIKTOK',
                        externalId: video.id,
                        tenantId,
                        role: 'cover',
                        signal,
                    });
                    if (rehosted) safeCoverUrl = rehosted;
                } else if (video.cover_image_url && !isEphemeralShortFormCdnUrl(video.cover_image_url)) {
                    safeCoverUrl = video.cover_image_url;
                }
            }

            items.push({
                externalId: video.id,
                sourceType: 'TIKTOK',
                url: itemUrl,
                title,
                content: contentBody,
                excerpt,
                author: video.author_name || video.author_handle || handle,
                publishedAt: video.published_at ?? undefined,
                thumbnailUrl: safeCoverUrl,
                duration: video.duration_sec ?? undefined,
                engagement: {
                    views: video.views,
                    likes: video.likes,
                    comments: video.comments,
                    shares: video.shares,
                },
                metadata: {
                    platform: 'TIKTOK',
                    authorHandle: video.author_handle ?? handle,
                    postKind: video.post_kind ?? 'video',
                    shortFormRouteClass: effectiveRouteClass,
                    shortFormConfidence: decision.confidence,
                    shortFormDecidedBy: decision.decidedBy,
                    normalizationMode,
                    transcriptText: transcriptText || undefined,
                    monidTranscriptSegments: transcriptSegments,
                    language: language ?? undefined,
                    slideImageUrls: safeSlideUrls,
                    sharedAudioId: video.shared_audio_id ?? undefined,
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
            if (effectiveRouteClass === 'spoken_news_dispatch' && itemUrl) {
                dispatchVideosForPerspectives.push({
                    videoUrl: itemUrl,
                    videoId: video.id,
                    sharedAudioId: video.shared_audio_id ?? null,
                });
            }
        }

        for (const target of dispatchVideosForPerspectives.slice(0, 2)) {
            try {
                await harvestTikTokCommentPerspectives({
                    tenantId,
                    videoUrl: target.videoUrl,
                    videoId: target.videoId,
                    sourceName: config.name,
                    sourceId: config.id,
                    sharedAudioId: target.sharedAudioId,
                });
            } catch (err) {
                logger.warn('Bounded TikTok comment perspectives harvest failed', {
                    sourceId: config.id,
                    videoId: target.videoId,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }

        const newestId = env.payload.videos[0]?.id ?? cursor;
        const nextCursor = hasDeferredDispatch ? cursor : newestId;
        logger.info('TikTok source fetched', {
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
