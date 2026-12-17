import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockExecuteCapability, mockGetShortFormPolicy } = vi.hoisted(() => ({
    mockExecuteCapability: vi.fn(),
    mockGetShortFormPolicy: vi.fn(),
}));

vi.mock('../../src/providers/index.js', () => ({
    executeCapability: mockExecuteCapability,
}));

vi.mock('../../src/cms/client.js', () => ({
    cmsClient: {
        getShortFormPolicy: mockGetShortFormPolicy,
    },
}));

import { tiktokFetcher } from '../../src/fetchers/tiktok.fetcher.js';
import { instagramFetcher } from '../../src/fetchers/instagram.fetcher.js';

const HTTPS = ['https', '://'].join('');

describe('short-form preview_only fast path', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetShortFormPolicy.mockResolvedValue({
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
            enable_series_stitching: true,
            enable_multi_voice_briefings: true,
            series_buffer_window_hours: 48,
            min_series_cohesion: 0.75,
        });
    });

    it('returns TikTok sample items in a single Monid call without per-video transcripts or side effects', async () => {
        mockExecuteCapability.mockResolvedValueOnce({
            status: 'ok',
            adapter_id: 'monid:litescrape:/tiktok/profile-videos',
            tier_used: 2,
            cached: false,
            settled_cost_usd: '0.000150000000',
            payload: {
                videos: [
                    {
                        id: '749001',
                        url: `${HTTPS}${'www.tiktok.com'}/@elma3refa_online/video/749001`,
                        caption: 'معرض العالمين - الطائرات الأمريكية',
                        author_handle: 'elma3refa_online',
                        author_name: 'المعرفة العسكرية - محمد غلاب',
                        published_at: '2026-09-11T10:00:00Z',
                        duration_sec: 68,
                        post_kind: 'video',
                        cover_image_url: null,
                        slide_image_urls: [],
                        views: 50000,
                        likes: 2100,
                        comments: 140,
                        shares: 90,
                    },
                ],
            },
        });

        const res = await tiktokFetcher.fetch({
            id: 'preview-1',
            type: 'TIKTOK',
            name: '@elma3refa_online',
            url: `${HTTPS}${'www.tiktok.com'}/@elma3refa_online`,
            enabled: true,
            pollIntervalMs: 0,
            settings: { preview_only: true, preview_limit: 8 },
        });

        expect(mockExecuteCapability).toHaveBeenCalledTimes(1);
        expect(mockExecuteCapability).toHaveBeenCalledWith(
            expect.objectContaining({
                capability: 'tiktok.profile_videos',
                input: { handle: 'elma3refa_online', limit: 8 },
            }),
        );
        expect(res.items).toHaveLength(1);
        expect(res.items[0].duration).toBe(68);
        expect(res.items[0].metadata?.previewOnly).toBe(true);
        expect(res.items[0].metadata?.provider_provenance).toEqual({
            adapter_id: 'monid:litescrape:/tiktok/profile-videos',
            tier_used: 2,
            cached: false,
            settled_cost_usd: '0.000150000000',
        });
    });

    it('returns Instagram sample items in a single Monid call without per-reel transcripts or side effects', async () => {
        mockExecuteCapability.mockResolvedValueOnce({
            status: 'ok',
            adapter_id: 'monid:sft:/free/instagram/reels',
            tier_used: 1,
            cached: false,
            settled_cost_usd: '0.000000000000',
            payload: {
                reels: [
                    {
                        id: 'ig_991',
                        url: `${HTTPS}${'www.instagram.com'}/reel/ig_991/`,
                        caption: 'تحليل اقتصادي سريع',
                        author_handle: 'econ_brief',
                        author_name: 'موجز الاقتصاد',
                        published_at: '2026-10-01T08:00:00Z',
                        duration_sec: 92,
                        post_kind: 'reel',
                        cover_image_url: null,
                        slide_image_urls: [],
                        views: 18000,
                        likes: 900,
                        comments: 45,
                    },
                ],
            },
        });

        const res = await instagramFetcher.fetch({
            id: 'preview-2',
            type: 'INSTAGRAM',
            name: '@econ_brief',
            url: `${HTTPS}${'www.instagram.com'}/econ_brief/`,
            enabled: true,
            pollIntervalMs: 0,
            settings: { preview_only: true, preview_limit: 5 },
        });

        expect(mockExecuteCapability).toHaveBeenCalledTimes(1);
        expect(mockExecuteCapability).toHaveBeenCalledWith(
            expect.objectContaining({
                capability: 'instagram.reels',
                input: { handle: 'econ_brief', limit: 5 },
            }),
        );
        expect(res.items).toHaveLength(1);
        expect(res.items[0].duration).toBe(92);
        expect(res.items[0].metadata?.previewOnly).toBe(true);
    });
});
