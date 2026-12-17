import {
    synthesizeCarouselArticleViaEnrichment,
    type CarouselArticleRequest,
    type CarouselArticleResponse,
    type CarouselArticleSection,
} from '../ai/enrichment-client.js';
import {
    isRetryableMediaOcrError,
    ocrSlidesViaMedia,
    type OcrSlidesRequest,
    type OcrSlidesResponse,
} from '../ai/media-client.js';
import { cmsClient } from '../cms/client.js';
import type { SlideGalleryItem } from '../cms/types.js';
import { logger } from '../observability/logger.js';
import {
    rehostShortFormImageWithHash,
    type RehostedImageResult,
    type RehostImageInput,
} from './short-form-rehost.js';
import type { ShortFormPolicy } from './short-form-router.js';

export const DEFAULT_MIN_CAROUSEL_OCR_CONFIDENCE = 0.55;
export const DEFAULT_MIN_CAROUSEL_WORD_COUNT = 25;
export const DEFAULT_MAX_CAROUSEL_SLIDES = 12;

export interface CarouselExplainerInput {
    tenantId: string;
    sourceId: string;
    platform: 'TIKTOK' | 'INSTAGRAM';
    externalId: string;
    originalUrl: string;
    creatorHandle: string;
    creatorDisplayName?: string | null;
    languageHint?: 'ar' | 'en' | 'auto';
    caption?: string | null;
    slideImageUrls: string[];
    publishedAt?: string | null;
    isVerifiedOfficial?: boolean;
    signal?: AbortSignal;
    requestId?: string;
}

export interface CarouselSourceProvenance extends Record<string, unknown> {
    platform: 'TIKTOK' | 'INSTAGRAM';
    creator_handle: string;
    creator_display_name: string | null;
    original_url: string;
    published_at: string | null;
    is_verified_official: boolean;
    sections: CarouselArticleSection[];
    entities: string[];
    numeric_fidelity_passed: boolean;
    ocr_engine: string;
    mean_ocr_confidence: number;
    total_word_count: number;
    requested_slide_count: number;
    rehosted_slide_count: number;
    deduped_slide_count: number;
    partial_slide_download: boolean;
    model_provenance: {
        provider: string;
        model: string;
        cached: boolean;
    } | null;
}

export type CarouselExplainerResult =
    | {
          status: 'synthesized';
          title: string;
          bodyText: string;
          excerpt: string;
          language: 'ar' | 'en';
          slideGallery: SlideGalleryItem[];
          sourceProvenance: CarouselSourceProvenance;
          entities: string[];
      }
    | {
          status: 'visual_noise_drop';
          reason: string;
          meanConfidence?: number;
          totalWordCount?: number;
      }
    | {
          status: 'deferred';
          reason: string;
      };

export interface CarouselExplainerDeps {
    rehostSlide?: (input: RehostImageInput) => Promise<RehostedImageResult | null>;
    ocrSlides?: (
        payload: OcrSlidesRequest,
        opts?: { requestId?: string; signal?: AbortSignal },
    ) => Promise<OcrSlidesResponse>;
    synthesizeArticle?: (
        payload: CarouselArticleRequest,
        opts: {
            spendContext: { tenant_id: string; trigger_source: string };
            requestId?: string;
            signal?: AbortSignal;
        },
    ) => Promise<CarouselArticleResponse>;
    recordDecision?: (
        body: {
            tenant_id: string;
            source_id: string;
            platform: 'TIKTOK' | 'INSTAGRAM';
            external_id: string;
            route_class: string;
            confidence?: number | null;
            decided_by: string;
            downloaded_media: boolean;
        },
        requestId?: string,
    ) => Promise<unknown>;
}

function normalizeLanguageHint(raw: string | null | undefined): 'ar' | 'en' | 'auto' {
    const val = (raw ?? '').trim().toLowerCase();
    if (val === 'ar' || val.startsWith('ar-')) return 'ar';
    if (val === 'en' || val.startsWith('en-')) return 'en';
    return 'auto';
}

function resolveLanguageHints(hint: 'ar' | 'en' | 'auto'): string[] {
    if (hint === 'ar') return ['ar', 'en'];
    if (hint === 'en') return ['en', 'ar'];
    return ['ar', 'en'];
}

/**
 * Orchestrates Plan 03 carousel slide re-hosting, perceptual deduplication,
 * Media-Service OCR, visual-only photo dump rejection, and Enrichment-Service
 * numeric-fidelity article synthesis.
 */
export async function processCarouselExplainer(
    input: CarouselExplainerInput,
    policy: ShortFormPolicy,
    deps: CarouselExplainerDeps = {},
): Promise<CarouselExplainerResult> {
    const recordDecision =
        deps.recordDecision ?? ((body, reqId) => cmsClient.postShortFormDecision(body, reqId));

    if (policy.enable_carousel_ocr === false) {
        return {
            status: 'visual_noise_drop',
            reason: 'carousel_ocr_disabled_by_policy',
        };
    }

    const maxSlides = Math.min(
        DEFAULT_MAX_CAROUSEL_SLIDES,
        Math.max(2, policy.max_carousel_slides ?? DEFAULT_MAX_CAROUSEL_SLIDES),
    );
    const boundedRawUrls = input.slideImageUrls
        .map((u) => u.trim())
        .filter(Boolean)
        .slice(0, maxSlides);

    if (boundedRawUrls.length < 2) {
        return {
            status: 'visual_noise_drop',
            reason: 'fewer_than_two_slide_urls',
        };
    }

    const rehostSlide = deps.rehostSlide ?? rehostShortFormImageWithHash;
    const ocrSlides = deps.ocrSlides ?? ocrSlidesViaMedia;
    const synthesizeArticle = deps.synthesizeArticle ?? synthesizeCarouselArticleViaEnrichment;

    // Step 1: Re-host slides into MinIO/S3 & deduplicate identical slides by sha256 / perceptual hash.
    // Partial slide resilience: continue if >= 2 slides succeed even when some individual downloads fail.
    const seenSha256 = new Set<string>();
    const seenPerceptual = new Set<string>();
    const rehostedSlides: Array<{ index: number; imageUrl: string }> = [];
    let rehostedSuccessCount = 0;

    for (let i = 0; i < boundedRawUrls.length; i++) {
        const res = await rehostSlide({
            imageUrl: boundedRawUrls[i],
            platform: input.platform,
            externalId: input.externalId,
            tenantId: input.tenantId,
            role: `slide_${i}`,
            signal: input.signal,
        });
        if (!res) {
            continue;
        }
        rehostedSuccessCount++;
        if (seenSha256.has(res.sha256) || seenPerceptual.has(res.perceptualHash)) {
            continue;
        }
        seenSha256.add(res.sha256);
        seenPerceptual.add(res.perceptualHash);
        rehostedSlides.push({
            index: rehostedSlides.length,
            imageUrl: res.url,
        });
    }

    if (rehostedSlides.length < 2) {
        await recordDecision(
            {
                tenant_id: input.tenantId,
                source_id: input.sourceId,
                platform: input.platform,
                external_id: input.externalId,
                route_class: 'visual_noise_drop',
                confidence: 0,
                decided_by: 'ocr_gate',
                downloaded_media: rehostedSuccessCount > 0,
            },
            input.requestId,
        ).catch((err) => {
            logger.warn('Failed to persist carousel short-form decision', {
                platform: input.platform,
                externalId: input.externalId,
                routeClass: 'visual_noise_drop',
                error: err instanceof Error ? err.message : String(err),
            });
        });
        return {
            status: 'visual_noise_drop',
            reason: 'insufficient_rehosted_slides',
        };
    }

    const languageHint = normalizeLanguageHint(input.languageHint);

    // Step 2: Run OCR exclusively in Media-Service (POST /v1/ocr/slides).
    let ocrResult: OcrSlidesResponse;
    try {
        ocrResult = await ocrSlides(
            {
                tenant_id: input.tenantId,
                language_hints: resolveLanguageHints(languageHint),
                slides: rehostedSlides.map((s) => ({
                    index: s.index,
                    image_url: s.imageUrl,
                })),
            },
            {
                requestId: input.requestId,
                signal: input.signal,
            },
        );
    } catch (error) {
        if (isRetryableMediaOcrError(error)) {
            logger.warn('Media-Service OCR saturated/unavailable; deferring carousel without advancing cursor', {
                platform: input.platform,
                externalId: input.externalId,
                error: error instanceof Error ? error.message : String(error),
            });
            return {
                status: 'deferred',
                reason: error instanceof Error ? error.message : 'media_ocr_retryable_failure',
            };
        }
        logger.warn('Media-Service OCR failed non-retryably for carousel', {
            platform: input.platform,
            externalId: input.externalId,
            error: error instanceof Error ? error.message : String(error),
        });
        return {
            status: 'visual_noise_drop',
            reason: 'media_ocr_non_retryable_error',
        };
    }

    // Step 3: Visual-only photo dump rejection gate.
    const minConfidence =
        typeof policy.min_carousel_ocr_confidence === 'number'
            ? policy.min_carousel_ocr_confidence
            : DEFAULT_MIN_CAROUSEL_OCR_CONFIDENCE;
    const minWordCount =
        typeof policy.min_carousel_word_count === 'number'
            ? policy.min_carousel_word_count
            : DEFAULT_MIN_CAROUSEL_WORD_COUNT;

    if (ocrResult.mean_confidence < minConfidence || ocrResult.total_word_count < minWordCount) {
        logger.info('Dropping visual-only carousel photo dump after OCR gate', {
            platform: input.platform,
            externalId: input.externalId,
            meanConfidence: ocrResult.mean_confidence,
            minConfidence,
            totalWordCount: ocrResult.total_word_count,
            minWordCount,
        });
        await recordDecision(
            {
                tenant_id: input.tenantId,
                source_id: input.sourceId,
                platform: input.platform,
                external_id: input.externalId,
                route_class: 'visual_noise_drop',
                confidence: ocrResult.mean_confidence,
                decided_by: 'ocr_gate',
                downloaded_media: true,
            },
            input.requestId,
        ).catch((err) => {
            logger.warn('Failed to persist carousel short-form decision', {
                platform: input.platform,
                externalId: input.externalId,
                routeClass: 'visual_noise_drop',
                error: err instanceof Error ? err.message : String(err),
            });
        });
        return {
            status: 'visual_noise_drop',
            reason: 'visual_only_photo_dump',
            meanConfidence: ocrResult.mean_confidence,
            totalWordCount: ocrResult.total_word_count,
        };
    }

    // Step 4: Synthesize structured readable article via Enrichment-Service.
    let synthesized: CarouselArticleResponse;
    try {
        synthesized = await synthesizeArticle(
            {
                platform: input.platform,
                creator_handle: input.creatorHandle.replace(/^@/, ''),
                creator_display_name: input.creatorDisplayName ?? null,
                caption: (input.caption ?? '').trim(),
                language_hint: languageHint,
                slides: ocrResult.slides.map((s) => ({
                    index: s.index,
                    extracted_text: s.extracted_text,
                    confidence: s.confidence,
                    detected_numbers: s.detected_numbers,
                })),
            },
            {
                spendContext: {
                    tenant_id: input.tenantId,
                    trigger_source: 'short_form_carousel_article',
                },
                requestId: input.requestId,
                signal: input.signal,
            },
        );
    } catch (error) {
        logger.warn('Enrichment carousel article synthesis failed; deferring', {
            platform: input.platform,
            externalId: input.externalId,
            error: error instanceof Error ? error.message : String(error),
        });
        return {
            status: 'deferred',
            reason: error instanceof Error ? error.message : 'enrichment_carousel_failed',
        };
    }

    const ocrByIndex = new Map(ocrResult.slides.map((s) => [s.index, s]));
    const slideGallery: SlideGalleryItem[] = rehostedSlides.map((slide) => {
        const ocr = ocrByIndex.get(slide.index);
        return {
            index: slide.index,
            image_url: slide.imageUrl,
            alt_text: (ocr?.extracted_text ?? '').trim().slice(0, 500),
            ocr_confidence: ocr?.confidence ?? 0,
        };
    });

    const bodyText = synthesized.sections
        .map((sec) => {
            const heading = sec.heading.trim();
            const body = sec.body.trim();
            return heading ? `${heading}\n${body}` : body;
        })
        .filter(Boolean)
        .join('\n\n');

    const excerpt = (
        synthesized.sections[0]?.body?.trim() ||
        synthesized.headline.trim()
    ).slice(0, 280);

    const sourceProvenance: CarouselSourceProvenance = {
        platform: input.platform,
        creator_handle: input.creatorHandle.replace(/^@/, ''),
        creator_display_name: input.creatorDisplayName ?? null,
        original_url: input.originalUrl,
        published_at: input.publishedAt ?? null,
        is_verified_official: Boolean(input.isVerifiedOfficial),
        sections: synthesized.sections,
        entities: synthesized.entities,
        numeric_fidelity_passed: synthesized.numeric_fidelity_passed,
        ocr_engine: ocrResult.ocr_engine,
        mean_ocr_confidence: ocrResult.mean_confidence,
        total_word_count: ocrResult.total_word_count,
        requested_slide_count: boundedRawUrls.length,
        rehosted_slide_count: rehostedSuccessCount,
        deduped_slide_count: rehostedSlides.length,
        partial_slide_download: rehostedSuccessCount < boundedRawUrls.length,
        model_provenance: synthesized.model_provenance,
    };

    return {
        status: 'synthesized',
        title: synthesized.headline.trim().slice(0, 140),
        bodyText,
        excerpt,
        language: synthesized.language,
        slideGallery,
        sourceProvenance,
        entities: synthesized.entities,
    };
}
