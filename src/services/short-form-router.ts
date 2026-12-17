import { evaluateDecisionViaEnrichment } from '../ai/enrichment-client.js';
import { cmsClient } from '../cms/client.js';
import { logger } from '../observability/logger.js';
import { parseSeriesPartMarker } from './series-detector.js';

export type ShortFormNormalizationMode =
    | 'auto_route'
    | 'news_dispatches_only'
    | 'news_and_digest_pods'
    | 'long_pods_only'
    | 'clip_radar_only';

export type ShortFormRouteClass =
    | 'spoken_news_dispatch'
    | 'carousel_explainer'
    | 'long_spoken_pod'
    | 'multi_part_series'
    | 'podcast_clip_pointer'
    | 'visual_noise_drop';

export interface ShortFormPolicy {
    tenant_id: string;
    enabled: boolean;
    min_transcript_words_news: number;
    min_speech_wpm_pods: number;
    max_daily_posts_per_source: number;
    rehost_cover_images: boolean;
    enable_dispatch_companion_audio?: boolean;
    max_companion_audio_sec?: number;
    enable_carousel_ocr?: boolean;
    min_carousel_ocr_confidence?: number;
    min_carousel_word_count?: number;
    max_carousel_slides?: number;
    enable_series_stitching?: boolean;
    enable_multi_voice_briefings?: boolean;
    series_buffer_window_hours?: number;
    min_series_cohesion?: number;
}

export interface ShortFormIntakeCandidate {
    tenantId: string;
    sourceId: string;
    platform: 'TIKTOK' | 'INSTAGRAM';
    externalId: string;
    url: string;
    authorHandle?: string | null;
    authorName?: string | null;
    caption?: string | null;
    postKind: 'video' | 'reel' | 'carousel' | 'image';
    durationSec: number | null;
    transcriptText?: string | null;
    language?: string | null;
    coverImageUrl?: string | null;
    slideImageUrls?: string[];
    publishedAt?: string | null;
    views?: number;
    likes?: number;
    comments?: number;
    shares?: number;
    normalizationMode: ShortFormNormalizationMode;
}

export interface ShortFormRouteDecision {
    routeClass: ShortFormRouteClass;
    confidence: number;
    decidedBy: 'deterministic' | 'decision_s1' | 'llm_s2';
    downloadedMedia: boolean;
    drop: boolean;
    reason: string;
}

export function countWords(text: string | null | undefined): number {
    if (!text) return 0;
    const trimmed = text.trim();
    if (!trimmed) return 0;
    return trimmed.split(/\s+/).filter(Boolean).length;
}

export function detectSeriesPartMarker(caption: string | null | undefined): boolean {
    return parseSeriesPartMarker(caption) !== null;
}

export function applyNormalizationModeFilter(
    routeClass: ShortFormRouteClass,
    mode: ShortFormNormalizationMode,
): ShortFormRouteClass {
    if (mode === 'auto_route') return routeClass;
    if (mode === 'news_and_digest_pods') {
        return routeClass === 'spoken_news_dispatch' ||
            routeClass === 'carousel_explainer' ||
            routeClass === 'long_spoken_pod' ||
            routeClass === 'multi_part_series'
            ? routeClass
            : 'visual_noise_drop';
    }
    if (mode === 'clip_radar_only') {
        return routeClass === 'podcast_clip_pointer' ? 'podcast_clip_pointer' : 'visual_noise_drop';
    }
    if (mode === 'long_pods_only') {
        return routeClass === 'long_spoken_pod' || routeClass === 'multi_part_series'
            ? routeClass
            : 'visual_noise_drop';
    }
    if (mode === 'news_dispatches_only') {
        return routeClass === 'spoken_news_dispatch' || routeClass === 'carousel_explainer'
            ? routeClass
            : 'visual_noise_drop';
    }
    return routeClass;
}

function validateRouteClass(raw: string | undefined): ShortFormRouteClass {
    switch (raw) {
        case 'spoken_news_dispatch':
        case 'carousel_explainer':
        case 'long_spoken_pod':
        case 'multi_part_series':
        case 'podcast_clip_pointer':
        case 'visual_noise_drop':
            return raw;
        default:
            return 'visual_noise_drop';
    }
}

export async function routeShortFormItem(
    candidate: ShortFormIntakeCandidate,
    policy: ShortFormPolicy,
    opts: { signal?: AbortSignal; requestId?: string } = {},
): Promise<ShortFormRouteDecision> {
    const transcriptWords = countWords(candidate.transcriptText);
    const captionWords = countWords(candidate.caption);
    const slides = candidate.slideImageUrls ?? [];
    const duration = candidate.durationSec;
    const hasSeriesMarker = detectSeriesPartMarker(candidate.caption);

    let routeClass: ShortFormRouteClass | null = null;
    let confidence = 0.95;
    let decidedBy: 'deterministic' | 'decision_s1' | 'llm_s2' = 'deterministic';
    let reason = 'deterministic_guardrail';

    // Guardrail 4: long_pods_only + duration < 270 + no series marker -> immediate drop
    if (
        candidate.normalizationMode === 'long_pods_only' &&
        (duration === null || duration < 270) &&
        !hasSeriesMarker
    ) {
        routeClass = 'visual_noise_drop';
        reason = 'long_pods_only_below_270s_without_series_marker';
    } else if (candidate.postKind === 'carousel' && slides.length >= 2) {
        // Guardrail 1: carousel with >= 2 slides -> carousel_explainer (subject to mode)
        routeClass = applyNormalizationModeFilter('carousel_explainer', candidate.normalizationMode);
        reason = 'carousel_with_multiple_slides';
    } else if (
        duration !== null &&
        duration >= 270 &&
        duration <= 2400 &&
        transcriptWords >= 150
    ) {
        // Guardrail 2: 270s..2400s + >= 150 transcript words -> long_spoken_pod (subject to mode)
        const speechWpm = duration > 0 ? (transcriptWords / duration) * 60 : 0;
        const candidateClass: ShortFormRouteClass =
            speechWpm >= policy.min_speech_wpm_pods ? 'long_spoken_pod' : 'spoken_news_dispatch';
        routeClass = applyNormalizationModeFilter(candidateClass, candidate.normalizationMode);
        reason = 'long_spoken_pod_duration_and_transcript_guardrail';
    } else if (
        transcriptWords < policy.min_transcript_words_news &&
        captionWords < 6 &&
        slides.length < 2
    ) {
        // Pure visual/music noise with no spoken or caption substance -> zero-download drop
        routeClass = 'visual_noise_drop';
        reason = 'insufficient_speech_and_caption';
    } else {
        // Call Enrichment System-One decision engine (short_form_intake_route_v1)
        try {
            const evalRes = await evaluateDecisionViaEnrichment(
                'short_form_intake_route_v1',
                [
                    {
                        subject_id: candidate.externalId,
                        platform: candidate.platform,
                        post_kind: candidate.postKind,
                        normalization_mode: candidate.normalizationMode,
                        duration_sec: duration,
                        transcript_word_count: transcriptWords,
                        slide_count: slides.length,
                        has_series_marker: hasSeriesMarker,
                        caption: (candidate.caption ?? '').slice(0, 800),
                        transcript_excerpt: (candidate.transcriptText ?? '').slice(0, 1500),
                    },
                ],
                {
                    spendContext: {
                        tenant_id: candidate.tenantId,
                        trigger_source: 'short_form_intake_router',
                    },
                    requestId: opts.requestId,
                    signal: opts.signal,
                },
            );
            const first = evalRes.results[0];
            if (first && evalRes.mode === 'active') {
                const rawClass = validateRouteClass(first.primary_label);
                routeClass = applyNormalizationModeFilter(rawClass, candidate.normalizationMode);
                confidence = typeof first.primary_prob === 'number' ? first.primary_prob : 0.8;
                decidedBy = 'decision_s1';
                reason = `decision_s1:${rawClass}`;
            } else if (first) {
                logger.debug('Enrichment short_form_intake_route_v1 in non-active mode; keeping deterministic fallback', {
                    externalId: candidate.externalId,
                    mode: evalRes.mode,
                    shadowPrediction: first.primary_label,
                    shadowProb: first.primary_prob,
                });
            }
        } catch (error) {
            logger.warn('Enrichment short_form_intake_route_v1 failed; falling back to conservative guardrail', {
                externalId: candidate.externalId,
                error: error instanceof Error ? error.message : String(error),
            });
        }

        if (!routeClass) {
            // Conservative deterministic fallback when Enrichment is shadow/disabled/unreachable
            const fallbackClass: ShortFormRouteClass =
                transcriptWords >= policy.min_transcript_words_news
                    ? 'spoken_news_dispatch'
                    : 'visual_noise_drop';
            routeClass = applyNormalizationModeFilter(fallbackClass, candidate.normalizationMode);
            confidence = 0.6;
            decidedBy = 'deterministic';
            reason = 'deterministic_fallback';
        }
    }

    // V2 opt-in default: when series stitching is disabled, series parts route cleanly as News Dispatches (Plan 02).
    if (routeClass === 'multi_part_series' && !policy.enable_series_stitching) {
        routeClass = applyNormalizationModeFilter('spoken_news_dispatch', candidate.normalizationMode);
        reason = 'series_stitching_disabled_dispatch_fallback';
    }

    const drop = routeClass === 'visual_noise_drop';
    const decision: ShortFormRouteDecision = {
        routeClass,
        confidence,
        decidedBy,
        downloadedMedia: false,
        drop,
        reason,
    };

    // Persist audit decision in CMS (including zero-download noise drops).
    try {
        await cmsClient.postShortFormDecision(
            {
                tenant_id: candidate.tenantId,
                source_id: candidate.sourceId,
                platform: candidate.platform,
                external_id: candidate.externalId,
                route_class: decision.routeClass,
                confidence: decision.confidence,
                decided_by: decision.decidedBy,
                downloaded_media: false,
            },
            opts.requestId,
        );
    } catch (error) {
        logger.warn('Failed to log short-form intake decision to CMS', {
            externalId: candidate.externalId,
            routeClass: decision.routeClass,
            error: error instanceof Error ? error.message : String(error),
        });
    }

    return decision;
}
