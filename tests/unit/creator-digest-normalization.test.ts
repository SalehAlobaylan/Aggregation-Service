import { describe, expect, it } from 'vitest';

import type { ShortFormSeriesBuffer, ShortFormSeriesPart } from '../../src/cms/types.js';
import {
    buildPartLoudnormArgs,
    rebaseStitchedTranscript,
    validateSeriesBufferForStitching,
} from '../../src/media/series-stitcher.js';
import {
    buildCreatorDigestSeriesKey,
    detectTrailingCtaTrimMs,
} from '../../src/services/series-detector.js';
import {
    sanitizeDispatchHeadline,
    stripBoilerplateCtaText,
} from '../../src/services/short-form-dispatch.js';
import { applyNormalizationModeFilter } from '../../src/services/short-form-router.js';
import {
    extractTikTokProfileVideosRaw,
    tiktokProfileVideosOutputSchema,
} from '../../src/providers/contracts/shortform.js';

function makePart(overrides: Partial<ShortFormSeriesPart> & { id: string; part_ordinal: number }): ShortFormSeriesPart {
    return {
        buffer_id: 'buf-digest-1',
        platform: 'TIKTOK',
        external_id: `ext-${overrides.id}`,
        original_url: `/clip/${overrides.id}`,
        creator_handle: 'elma3refa_online',
        s3_audio_key: `short-form/digest/default/tiktok/${overrides.id}.m4a`,
        duration_ms: 95_000,
        transcript_segments: [
            {
                start_ms: 0,
                end_ms: 45_000,
                text: 'في تطور جديد بمنطقة الشرق الأوسط، أعلنت عدة عواصم عن مشاورات أمنية مكثفة.',
            },
            {
                start_ms: 45_000,
                end_ms: 95_000,
                text: 'وتشير التقديرات العسكرية إلى إعادة تموضع استراتيجي خلال الأسابيع المقبلة.',
            },
        ],
        published_at: '2026-12-17T08:00:00Z',
        created_at: '2026-12-17T08:00:00Z',
        ...overrides,
    };
}

function makeDigestBuffer(parts: ShortFormSeriesPart[]): ShortFormSeriesBuffer {
    return {
        id: 'buf-digest-1',
        tenant_id: 'default',
        mode: 'creator_digest',
        platform: 'TIKTOK',
        creator_handle: 'elma3refa_online',
        creator_display_name: 'المعرفة أونلاين',
        series_key: 'digest-elma3refa_online-w10400',
        status: 'READY_FOR_STITCH',
        window_closes_at: '2026-12-19T08:00:00Z',
        created_at: '2026-12-17T08:00:00Z',
        updated_at: '2026-12-17T10:00:00Z',
        parts,
    };
}

describe('Dual-Lane Creator Digest Normalization — Trailing CTA Trimming', () => {
    it('detects Arabic trailing CTA inside the last 14 seconds and trims audio + transcript identically', () => {
        const result = detectTrailingCtaTrimMs(
            [
                { start_ms: 0, end_ms: 40_000, text: 'تحليل شامل لأحدث التطورات الاقتصادية في المنطقة.' },
                { start_ms: 40_000, end_ms: 82_000, text: 'الأرقام تظهر نمواً ملحوظاً في قطاع الطاقة المتجددة.' },
                { start_ms: 82_000, end_ms: 90_000, text: 'لا تنسى اللايك والمتابعة واكتب رأيك في التعليقات.' },
            ],
            90_000,
        );

        expect(result.shouldTrim).toBe(true);
        expect(result.trimEndMs).toBe(82_000);
        expect(result.trimmedMs).toBe(8_000);
        expect(result.matchedPhrase).toBeTruthy();
        expect(result.segments).toHaveLength(2);
        expect(result.segments[1]?.end_ms).toBe(82_000);
    });

    it('detects English trailing CTA phrases inside the last 14 seconds', () => {
        const result = detectTrailingCtaTrimMs(
            [
                { start_ms: 0, end_ms: 52_000, text: 'Here is how the semiconductor export rules changed overnight.' },
                { start_ms: 52_000, end_ms: 60_000, text: 'Follow for more daily tech briefings and link in bio.' },
            ],
            60_000,
        );

        expect(result.shouldTrim).toBe(true);
        expect(result.trimEndMs).toBe(52_000);
        expect(result.segments).toHaveLength(1);
    });

    it('does not trim when CTA appears outside the trailing 14s window or leaves <15s of speech', () => {
        const earlyMention = detectTrailingCtaTrimMs(
            [
                { start_ms: 0, end_ms: 10_000, text: 'لا تنسى المتابعة قبل ما نبدأ التقرير.' },
                { start_ms: 10_000, end_ms: 75_000, text: 'التفاصيل الكاملة للخبر العاجل حول الاتفاقية الجديدة.' },
            ],
            75_000,
        );
        expect(earlyMention.shouldTrim).toBe(false);
        expect(earlyMention.trimEndMs).toBe(75_000);

        const tooShort = detectTrailingCtaTrimMs(
            [
                { start_ms: 0, end_ms: 12_000, text: 'مقدمة قصيرة.' },
                { start_ms: 12_000, end_ms: 18_000, text: 'اشترك في القناة الآن.' },
            ],
            18_000,
        );
        expect(tooShort.shouldTrim).toBe(false);
    });

    it('adds FFmpeg -to and afade=t=out when trimEndSec is passed to buildPartLoudnormArgs', () => {
        const untrimmed = buildPartLoudnormArgs('/tmp/in.m4a', '/tmp/out.m4a');
        expect(untrimmed).not.toContain('-to');

        const trimmed = buildPartLoudnormArgs('/tmp/in.m4a', '/tmp/out.m4a', { trimEndSec: 82.0 });
        expect(trimmed).toContain('-to');
        expect(trimmed).toContain('82');
        const afIdx = trimmed.indexOf('-af');
        expect(afIdx).toBeGreaterThan(-1);
        expect(trimmed[afIdx + 1]).toContain('afade=t=out');
        expect(trimmed[afIdx + 1]).toContain('loudnorm=');
    });
});

describe('Dual-Lane Creator Digest Normalization — Stitching & Rebasing', () => {
    it('validates a 3-part same-creator digest buffer without requiring 0.75 single-story cohesion', () => {
        const parts = [
            makePart({ id: 'p1', part_ordinal: 1, duration_ms: 95_000 }),
            makePart({ id: 'p2', part_ordinal: 2, duration_ms: 100_000 }),
            makePart({ id: 'p3', part_ordinal: 3, duration_ms: 90_000 }),
        ];
        const buffer = makeDigestBuffer(parts);

        const validation = validateSeriesBufferForStitching(buffer, 0.75);

        expect(validation.valid).toBe(true);
        expect(validation.totalDurationSec).toBeGreaterThanOrEqual(270);
    });

    it('rejects a creator_digest buffer if parts come from different creators or fewer than 3 parts', () => {
        const twoParts = makeDigestBuffer([
            makePart({ id: 'p1', part_ordinal: 1, duration_ms: 150_000 }),
            makePart({ id: 'p2', part_ordinal: 2, duration_ms: 150_000 }),
        ]);
        expect(validateSeriesBufferForStitching(twoParts).valid).toBe(false);

        const mixedCreator = makeDigestBuffer([
            makePart({ id: 'p1', part_ordinal: 1, creator_handle: 'elma3refa_online' }),
            makePart({ id: 'p2', part_ordinal: 2, creator_handle: 'someone_else' }),
            makePart({ id: 'p3', part_ordinal: 3, creator_handle: 'elma3refa_online' }),
        ]);
        const mixedRes = validateSeriesBufferForStitching(mixedCreator);
        expect(mixedRes.valid).toBe(false);
        expect(mixedRes.reason).toContain('creator');
    });

    it('rebases creator_digest transcript segments with descriptive chapter titles', () => {
        const parts = [
            makePart({
                id: 'p1',
                part_ordinal: 1,
                duration_ms: 90_000,
                transcript_segments: [
                    { start_ms: 0, end_ms: 90_000, text: 'أزمة الطاقة الأوروبية تدخل مرحلة جديدة بعد قرارات الشتاء.' },
                ],
            }),
            makePart({
                id: 'p2',
                part_ordinal: 2,
                duration_ms: 95_000,
                transcript_segments: [
                    { start_ms: 0, end_ms: 95_000, text: 'سباق الرقائق الذكية بين واشنطن وبكين يتسارع هذا الأسبوع.' },
                ],
            }),
            makePart({
                id: 'p3',
                part_ordinal: 3,
                duration_ms: 100_000,
                transcript_segments: [
                    { start_ms: 0, end_ms: 100_000, text: 'تحديثات مهمة في قطاع الطيران المدني بالمنطقة.' },
                ],
            }),
        ];

        const rebased = rebaseStitchedTranscript(parts, { chimeMs: 500, mode: 'creator_digest' });
        expect(rebased.chapters).toHaveLength(3);
        expect(rebased.chapters[0]?.title).toContain('أزمة الطاقة الأوروبية');
        expect(rebased.chapters[1]?.start_ms).toBe(90_500);
        expect(rebased.chapters[2]?.start_ms).toBe(186_000);
        expect(rebased.segments).toHaveLength(3);
    });
});

describe('Dual-Lane Creator Digest Normalization — Spoken-to-Wire Hygiene & Routing', () => {
    it('strips clickbait punctuation and trailing boilerplate CTAs from Arabic dispatch headlines and copy', () => {
        const cleanedHeadline = sanitizeDispatchHeadline('تقرير.. ماذا يحدث في البحر الأحمر؟؟!!');
        expect(cleanedHeadline).not.toContain('؟؟');
        expect(cleanedHeadline).not.toContain('!!');
        expect(cleanedHeadline).toContain('ماذا يحدث في البحر الأحمر');

        const cleanedBody = stripBoilerplateCtaText(
            'أعلنت الجهات الرسمية تفاصيل الخطة الجديدة. للدعم و المساهمة في تطوير القناة لا تنسى اللايك والمتابعة.',
        );
        expect(cleanedBody).toContain('أعلنت الجهات الرسمية تفاصيل الخطة الجديدة.');
        expect(cleanedBody).not.toContain('للدعم');
        expect(cleanedBody).not.toContain('اللايك');
    });

    it('generates deterministic 48h rolling bucket keys for creator digests', () => {
        const k1 = buildCreatorDigestSeriesKey('@Elma3refa_Online', '2026-12-17T08:00:00Z', 48);
        const k2 = buildCreatorDigestSeriesKey('elma3refa_online', '2026-12-17T14:00:00Z', 48);
        const k3 = buildCreatorDigestSeriesKey('elma3refa_online', '2026-12-21T08:00:00Z', 48);
        expect(k1).toBe(k2);
        expect(k1).not.toBe(k3);
        expect(k1.startsWith('digest-elma3refa_online-w')).toBe(true);
    });

    it('keeps spoken_news_dispatch, carousel_explainer, and multi_part_series under news_and_digest_pods', () => {
        expect(applyNormalizationModeFilter('spoken_news_dispatch', 'news_and_digest_pods')).toBe('spoken_news_dispatch');
        expect(applyNormalizationModeFilter('carousel_explainer', 'news_and_digest_pods')).toBe('carousel_explainer');
        expect(applyNormalizationModeFilter('multi_part_series', 'news_and_digest_pods')).toBe('multi_part_series');
        expect(applyNormalizationModeFilter('podcast_clip_pointer', 'news_and_digest_pods')).toBe('visual_noise_drop');
    });

    it('parses Monid TikTok profile responses with numeric createTime, numeric music.id, and nested stats without schema_drift', () => {
        const raw = {
            output: {
                data: {
                    aweme_list: [
                        {
                            aweme_id: '7441122334455',
                            desc: 'تقرير عاجل حول تطورات السوق',
                            createTime: 1734440000,
                            post_kind: 'photo',
                            images: ['/img1.jpg', '/img2.jpg'],
                            author: { unique_id: 'elma3refa_online', nickname: 'المعرفة أونلاين' },
                            music: { id: 729988776655 },
                            video: { duration: 92, cover: '/cover.jpg' },
                            stats: { playCount: 45000, diggCount: 1800, commentCount: 95, shareCount: 210 },
                        },
                    ],
                },
            },
        };
        const extracted = extractTikTokProfileVideosRaw(raw);
        const parsed = tiktokProfileVideosOutputSchema.parse(extracted);
        expect(parsed.videos).toHaveLength(1);
        expect(parsed.videos[0]?.id).toBe('7441122334455');
        expect(parsed.videos[0]?.post_kind).toBe('carousel');
        expect(parsed.videos[0]?.shared_audio_id).toBe('729988776655');
        expect(parsed.videos[0]?.duration_sec).toBe(92);
        expect(parsed.videos[0]?.views).toBe(45000);
        expect(parsed.videos[0]?.published_at).toMatch(/^2024-/);
    });
});
