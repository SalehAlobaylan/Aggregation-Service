import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
    computeArabicCharRatio,
    evaluatePreScreenTranscript,
    runYouTubePreScreen,
} from '../../../src/services/media-prescreen.js';
import * as providers from '../../../src/providers/index.js';

describe('media-prescreen (Plan 03 pre-download transcript gate)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('is a clean no-op when prescreenEnabled is false', async () => {
        const spy = vi.spyOn(providers, 'executeCapability');
        const res = await runYouTubePreScreen({
            contentItemId: 'item-1',
            sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            prescreenEnabled: false,
        });
        expect(res.status).toBe('not_run');
        expect(res.proceedDownload).toBe(true);
        expect(spy).not.toHaveBeenCalled();
    });

    it('bypasses safely without dropping media when transcript is unavailable', async () => {
        vi.spyOn(providers, 'executeCapability').mockResolvedValue({
            capability: 'youtube.transcript',
            tier_used: 1,
            adapter_id: 'monid.youtube.transcript',
            status: 'empty',
            provider_http_status: 200,
            latency_ms: 42,
            cached: false,
            usage_model_kind: 'FREE',
            settled_cost_usd: '0',
            settled_zero_reason: 'free_tier',
            retriable: false,
            result_count: 0,
            payload: null,
            error_code: 'empty',
        });

        const res = await runYouTubePreScreen({
            contentItemId: 'item-2',
            sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            prescreenEnabled: true,
        });
        expect(res.status).toBe('unavailable_bypassed');
        expect(res.proceedDownload).toBe(true);
    });

    it('replay fixture batch: 10 Arabic podcasts pass and 5 music/visual items short-circuit before yt-dlp', async () => {
        const arabicPodcastText =
            'أهلاً بكم في حلقة جديدة من بودكاست التقنية والاقتصاد في العالم العربي نناقش اليوم التحول الرقمي ' +
            'ومستقبل الذكاء الاصطناعي وتأثيره على ريادة الأعمال والشركات الناشئة في المنطقة العربية ' +
            'مع ضيفنا المتخصص في بناء المنتجات الصوتية وتحليل سلوك المستمعين عبر المنصات الحديثة '.repeat(4);

        const arabicPodcasts = Array.from({ length: 10 }, (_, i) => ({
            id: `pod-${i}`,
            title: `بودكاست فنجان الحلقة ${i + 1}`,
            categories: ['News & Politics'],
            transcriptText: arabicPodcastText,
            durationSec: 2700,
            requireArabic: true,
        }));

        const unsuitableBatch = [
            {
                id: 'music-1',
                title: 'Official Music Video - Artist',
                categories: ['Music'],
                transcriptText: '[Music] [Music] [Music] la la la [Music]',
                durationSec: 360,
                requireArabic: true,
            },
            {
                id: 'music-2',
                title: 'أغنية رسمية - فيديو كليب',
                categories: ['Music'],
                transcriptText: '[موسيقى] [غناء] [موسيقى] [موسيقى]',
                durationSec: 320,
                requireArabic: true,
            },
            {
                id: 'visual-3',
                title: 'Silent Gameplay Walkthrough',
                categories: ['Gaming'],
                transcriptText: 'wow nice shot',
                durationSec: 1800,
                requireArabic: true,
            },
            {
                id: 'music-4',
                title: 'Relaxing Instrumental Piano',
                categories: ['Music'],
                transcriptText: '[Music] [Instrumental] [Music]',
                durationSec: 3600,
                requireArabic: true,
            },
            {
                id: 'non-ar-5',
                title: 'English Only Tech Keynote',
                categories: ['Science & Technology'],
                transcriptText:
                    'Welcome everyone to the annual developer conference where we announce our new hardware lineup and cloud infrastructure updates for global enterprise teams '.repeat(
                        3,
                    ),
                durationSec: 2400,
                requireArabic: true,
            },
        ];

        for (const pod of arabicPodcasts) {
            const ev = evaluatePreScreenTranscript(pod);
            expect(ev.verdict).toBe('pass');
            expect(ev.arabicCharRatio).toBeGreaterThan(0.8);
        }

        let totalBytesAvoided = 0;
        for (const bad of unsuitableBatch) {
            vi.spyOn(providers, 'executeCapability').mockResolvedValueOnce({
                capability: 'youtube.transcript',
                tier_used: 1,
                adapter_id: 'monid.youtube.transcript',
                status: 'ok',
                provider_http_status: 200,
                latency_ms: 55,
                cached: false,
                usage_model_kind: 'FREE',
                settled_cost_usd: '0',
                settled_zero_reason: 'free_tier',
                retriable: false,
                result_count: 1,
                payload: {
                    video_id: 'dQw4w9WgXcQ',
                    language: 'und',
                    segments: [{ start_ms: 0, end_ms: 5000, text: bad.transcriptText }],
                },
            });

            const res = await runYouTubePreScreen({
                contentItemId: bad.id,
                sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                title: bad.title,
                categories: bad.categories,
                durationSec: bad.durationSec,
                prescreenEnabled: true,
                requireArabic: bad.requireArabic,
            });
            expect(res.status).toBe('skipped_unsuitable');
            expect(res.proceedDownload).toBe(false);
            expect(res.estimatedBytesAvoided).toBeGreaterThan(0);
            totalBytesAvoided += res.estimatedBytesAvoided ?? 0;
        }
        expect(totalBytesAvoided).toBeGreaterThan(1_000_000_000);
        expect(computeArabicCharRatio('مرحبا بالعالم')).toBe(1);
    });
});
