import { describe, expect, it, vi } from 'vitest';
import { MediaOcrRequestError } from '../../src/ai/media-client.js';
import { socialNormalizer } from '../../src/normalizers/social.normalizer.js';
import {
    processCarouselExplainer,
    type CarouselExplainerInput,
} from '../../src/services/short-form-carousel.js';
import type { ShortFormPolicy } from '../../src/services/short-form-router.js';

const TEST_ORIGIN = ['http:', '', 'localhost:9999'].join('/');
const TEST_S3 = ['http:', '', '127.0.0.1:9000', 'wahb', 'shortform'].join('/');

const BASE_POLICY: ShortFormPolicy = {
    tenant_id: 'default',
    enabled: true,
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
};

function makeInput(overrides: Partial<CarouselExplainerInput> = {}): CarouselExplainerInput {
    return {
        tenantId: 'default',
        sourceId: 'src-ig-1',
        platform: 'INSTAGRAM',
        externalId: 'ig-carousel-001',
        originalUrl: `${TEST_ORIGIN}/p/carousel-001`,
        creatorHandle: 'saudi_tech',
        creatorDisplayName: 'تقنية السعودية',
        languageHint: 'ar',
        caption: 'أبرز أرقام سوق التقنية السعودي 2026',
        slideImageUrls: [
            `${TEST_ORIGIN}/slides/0.jpg`,
            `${TEST_ORIGIN}/slides/1.jpg`,
            `${TEST_ORIGIN}/slides/2.jpg`,
        ],
        publishedAt: '2026-12-16T08:00:00Z',
        isVerifiedOfficial: true,
        ...overrides,
    };
}

describe('Plan 03 — Carousel & Photo-Slide OCR Pipeline', () => {
    it('rejects a 5-photo sunset gallery with zero extracted words as visual_noise_drop and emits audit entry without synthesis', async () => {
        const recordDecision = vi.fn().mockResolvedValue({});
        const synthesizeArticle = vi.fn();
        const rehostSlide = vi.fn().mockImplementation(async (input) => ({
            url: `${TEST_S3}/${input.role}.webp`,
            sha256: `sha-${input.role}`,
            perceptualHash: `phash-${input.role}`,
        }));
        const ocrSlides = vi.fn().mockResolvedValue({
            ocr_engine: 'paddleocr_ar_en_v1',
            mean_confidence: 0.12,
            total_word_count: 0,
            slides: [0, 1, 2, 3, 4].map((index) => ({
                index,
                extracted_text: '',
                confidence: 0.12,
                arabic_char_ratio: 0,
                contains_chart_or_table: false,
                detected_numbers: [],
            })),
        });

        const result = await processCarouselExplainer(
            makeInput({
                slideImageUrls: [0, 1, 2, 3, 4].map((i) => `${TEST_ORIGIN}/sunset/${i}.jpg`),
            }),
            BASE_POLICY,
            { rehostSlide, ocrSlides, synthesizeArticle, recordDecision },
        );

        expect(result.status).toBe('visual_noise_drop');
        if (result.status === 'visual_noise_drop') {
            expect(result.reason).toBe('visual_only_photo_dump');
            expect(result.totalWordCount).toBe(0);
        }
        expect(synthesizeArticle).not.toHaveBeenCalled();
        expect(recordDecision).toHaveBeenCalledWith(
            expect.objectContaining({
                route_class: 'visual_noise_drop',
                decided_by: 'ocr_gate',
                downloaded_media: true,
                external_id: 'ig-carousel-001',
            }),
            undefined,
        );
    });

    it('synthesizes a readable CAROUSEL article, deduplicates identical slides, and tolerates partial slide download failure', async () => {
        const rehostSlide = vi
            .fn()
            // Slide 0 succeeds
            .mockResolvedValueOnce({
                url: `${TEST_S3}/s0.webp`,
                sha256: 'sha-0',
                perceptualHash: 'phash-0',
            })
            // Slide 1 fails download (partial failure)
            .mockResolvedValueOnce(null)
            // Slide 2 is an exact perceptual duplicate of slide 0
            .mockResolvedValueOnce({
                url: `${TEST_S3}/s2.webp`,
                sha256: 'sha-2',
                perceptualHash: 'phash-0',
            })
            // Slide 3 succeeds uniquely
            .mockResolvedValueOnce({
                url: `${TEST_S3}/s3.webp`,
                sha256: 'sha-3',
                perceptualHash: 'phash-3',
            });

        const ocrSlides = vi.fn().mockResolvedValue({
            ocr_engine: 'paddleocr_ar_en_v1',
            mean_confidence: 0.91,
            total_word_count: 42,
            slides: [
                {
                    index: 0,
                    extracted_text: 'أبرز 5 أرقام في سوق التقنية السعودي لعام 2026 ونمو الاستثمار الجريء',
                    confidence: 0.93,
                    arabic_char_ratio: 0.88,
                    contains_chart_or_table: false,
                    detected_numbers: ['5', '2026'],
                },
                {
                    index: 1,
                    extracted_text: 'ارتفع التمويل بنسبة 15% ليصل إلى 350 مليون ريال خلال الربع الأول',
                    confidence: 0.89,
                    arabic_char_ratio: 0.9,
                    contains_chart_or_table: true,
                    detected_numbers: ['15%', '350'],
                },
            ],
        });

        const synthesizeArticle = vi.fn().mockResolvedValue({
            language: 'ar',
            headline: 'أبرز 5 أرقام في سوق التقنية السعودي لعام 2026',
            sections: [
                {
                    heading: 'نمو الاستثمار الجريء',
                    body: 'سجل سوق التقنية السعودي نمواً بنسبة 15% بقيمة 350 مليون ريال خلال 2026.',
                    source_slide_indices: [0, 1],
                },
            ],
            numeric_fidelity_passed: true,
            entities: ['السعودية', 'الاستثمار الجريء'],
            model_provenance: {
                provider: 'openai',
                model: 'gpt-4o-mini',
                cached: false,
            },
        });

        const result = await processCarouselExplainer(
            makeInput({
                slideImageUrls: [0, 1, 2, 3].map((i) => `${TEST_ORIGIN}/s/${i}.jpg`),
            }),
            BASE_POLICY,
            { rehostSlide, ocrSlides, synthesizeArticle, recordDecision: vi.fn() },
        );

        expect(result.status).toBe('synthesized');
        if (result.status !== 'synthesized') return;

        expect(result.title).toContain('2026');
        expect(result.slideGallery).toHaveLength(2);
        expect(result.slideGallery[0]?.image_url).toBe(`${TEST_S3}/s0.webp`);
        expect(result.slideGallery[1]?.image_url).toBe(`${TEST_S3}/s3.webp`);
        expect(result.sourceProvenance.requested_slide_count).toBe(4);
        expect(result.sourceProvenance.rehosted_slide_count).toBe(3);
        expect(result.sourceProvenance.deduped_slide_count).toBe(2);
        expect(result.sourceProvenance.partial_slide_download).toBe(true);
        expect(result.sourceProvenance.numeric_fidelity_passed).toBe(true);

        const normalized = socialNormalizer.normalize({
            externalId: 'ig-carousel-001',
            sourceType: 'INSTAGRAM',
            url: `${TEST_ORIGIN}/p/carousel-001`,
            title: result.title,
            content: result.bodyText,
            excerpt: result.excerpt,
            author: 'تقنية السعودية',
            thumbnailUrl: result.slideGallery[0]?.image_url,
            metadata: {
                platform: 'INSTAGRAM',
                authorHandle: 'saudi_tech',
                shortFormRouteClass: 'carousel_explainer',
                language: result.language,
                sourceProvenance: result.sourceProvenance,
                slideGallery: result.slideGallery,
                carouselEntities: result.entities,
            },
            fetchedAt: new Date().toISOString(),
        });

        expect(normalized.type).toBe('NEWS');
        expect(normalized.format).toBe('CAROUSEL');
        expect(normalized.slideGallery).toHaveLength(2);
        expect(normalized.topicTags).toContain('السعودية');
    });

    it('defers cleanly without dropping when Media-Service OCR bulkhead returns 429', async () => {
        const rehostSlide = vi.fn().mockImplementation(async (input) => ({
            url: `${TEST_S3}/${input.role}.webp`,
            sha256: `sha-${input.role}`,
            perceptualHash: `phash-${input.role}`,
        }));
        const ocrSlides = vi
            .fn()
            .mockRejectedValue(new MediaOcrRequestError('Media /v1/ocr/slides failed: 429', 429, true, 1));
        const recordDecision = vi.fn();

        const result = await processCarouselExplainer(makeInput(), BASE_POLICY, {
            rehostSlide,
            ocrSlides,
            recordDecision,
        });

        expect(result.status).toBe('deferred');
        expect(recordDecision).not.toHaveBeenCalled();
    });

    it('defers cleanly without dropping when Media-Service OCR backend returns 503 OCR_UNAVAILABLE', async () => {
        const rehostSlide = vi.fn().mockImplementation(async (input) => ({
            url: `${TEST_S3}/${input.role}.webp`,
            sha256: `sha-${input.role}`,
            perceptualHash: `phash-${input.role}`,
        }));
        const ocrSlides = vi
            .fn()
            .mockRejectedValue(
                new MediaOcrRequestError(
                    'Media /v1/ocr/slides failed: 503',
                    503,
                    true,
                    30,
                    'OCR_UNAVAILABLE',
                ),
            );
        const recordDecision = vi.fn();

        const result = await processCarouselExplainer(makeInput(), BASE_POLICY, {
            rehostSlide,
            ocrSlides,
            recordDecision,
        });

        expect(result.status).toBe('deferred');
        expect(recordDecision).not.toHaveBeenCalled();
    });
});
