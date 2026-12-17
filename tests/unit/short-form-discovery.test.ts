import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockExecuteCapability = vi.fn();
const mockPostSourceSuggestions = vi.fn();

vi.mock('../../src/providers/index.js', () => ({
    executeCapability: (...args: unknown[]) => mockExecuteCapability(...args),
}));

vi.mock('../../src/cms/client.js', () => ({
    cmsClient: {
        postSourceSuggestions: (...args: unknown[]) => mockPostSourceSuggestions(...args),
    },
}));

import {
    buildIntentQueries,
    classifyPostHeuristic,
    extractInstagramHandleFromUrl,
    runShortFormDiscovery,
    scoreShortFormCreator,
    selectWorthyOneOffPosts,
    type AuditedPostSample,
} from '../../src/services/discovery/short-form-discovery.js';

const P = 'https' + '://';
const TT = P + 'www.' + 'tiktok.com';
const IG = P + 'www.' + 'instagram.com';

beforeEach(() => {
    mockExecuteCapability.mockReset();
    mockPostSourceSuggestions.mockReset();
});

describe('Short-Form Creator Radar — intent queries & URL extraction', () => {
    it('pairs Arabic and English topics with substance modifiers', () => {
        const ar = buildIntentQueries(['الذكاء الاصطناعي', 'الاقتصاد السعودي'], ['ar'], 4);
        expect(ar.length).toBeGreaterThanOrEqual(2);
        expect(ar[0]?.language).toBe('ar');
        expect(ar[0]?.query).toMatch(/شرح|تحليل|ملخص|قصة|أخبار/);

        const en = buildIntentQueries(['AI startups', 'Saudi tech'], ['en'], 4);
        expect(en.length).toBeGreaterThanOrEqual(2);
        expect(en[0]?.language).toBe('en');
        expect(en[0]?.query).toMatch(/explained|breakdown|analysis/);
    });

    it('extracts valid Instagram creator handles and ignores reserved routes', () => {
        expect(extractInstagramHandleFromUrl(`${IG}/saudi_tech.ar/reel/C8abc123/`)).toBe('saudi_tech.ar');
        expect(extractInstagramHandleFromUrl(`${IG}/creator_one/`)).toBe('creator_one');
        expect(extractInstagramHandleFromUrl(`${IG}/reel/C8abc123/`)).toBeNull();
        expect(extractInstagramHandleFromUrl(`${IG}/explore/tags/ai/`)).toBeNull();
        expect(extractInstagramHandleFromUrl(`${TT}/@someone/video/1`)).toBeNull();
    });
});

describe('Short-Form Creator Radar — post classification & Worthiness Score', () => {
    it('classifies short-form post formats deterministically zero-byte', () => {
        expect(
            classifyPostHeuristic({
                id: '1',
                platform: 'INSTAGRAM',
                url: `${IG}/c/p/1`,
                authorHandle: 'c',
                caption: '5 دروس من تقرير الاقتصاد',
                postKind: 'carousel',
                slideCount: 6,
            }).routeClass,
        ).toBe('carousel_explainer');

        expect(
            classifyPostHeuristic({
                id: '2',
                platform: 'TIKTOK',
                url: `${TT}/@c/video/2`,
                authorHandle: 'c',
                caption: 'الجزء الثاني: كيف تعمل الرقائق الذكية',
                durationSec: 75,
            }).routeClass,
        ).toBe('multi_part_series');

        expect(
            classifyPostHeuristic({
                id: '3',
                platform: 'TIKTOK',
                url: `${TT}/@c/video/3`,
                authorHandle: 'c',
                caption: 'مقطع من بودكاست فنجان عن الاستثمار',
                durationSec: 65,
            }).routeClass,
        ).toBe('podcast_clip_pointer');

        expect(
            classifyPostHeuristic({
                id: '4',
                platform: 'TIKTOK',
                url: `${TT}/@c/video/4`,
                authorHandle: 'c',
                caption: 'تحليل عميق لمستقبل الطاقة',
                durationSec: 320,
            }).routeClass,
        ).toBe('long_spoken_pod');

        expect(
            classifyPostHeuristic({
                id: '5',
                platform: 'TIKTOK',
                url: `${TT}/@c/video/5`,
                authorHandle: 'c',
                caption: '#fyp #viral',
                durationSec: 12,
            }).survives,
        ).toBe(false);
    });

    it('scores high-yield Arabic explainer creators above low-yield dance/noise creators and computes breakoutRatio', () => {
        const goodPosts: AuditedPostSample[] = Array.from({ length: 8 }, (_, idx) => ({
            id: `g-${idx}`,
            platform: 'TIKTOK',
            url: `${TT}/@arabic_ai/video/${idx}`,
            authorHandle: 'arabic_ai',
            authorName: 'شرح الذكاء الاصطناعي',
            caption: `شرح مبسط لأهم أخبار الذكاء الاصطناعي وتأثيرها على السوق رقم ${idx + 1}`,
            durationSec: 70 + idx * 10,
            views: idx === 0 || idx === 3 ? 95_000 : 18_000,
            likes: 1200,
        }));

        const noisePosts: AuditedPostSample[] = Array.from({ length: 8 }, (_, idx) => ({
            id: `n-${idx}`,
            platform: 'TIKTOK',
            url: `${TT}/@noise_clips/video/${idx}`,
            authorHandle: 'noise_clips',
            caption: '#fyp #dance',
            durationSec: 11,
            views: 900,
        }));

        const good = scoreShortFormCreator({
            platform: 'TIKTOK',
            handle: 'arabic_ai',
            displayName: 'شرح الذكاء الاصطناعي',
            posts: goodPosts,
            topics: ['الذكاء الاصطناعي'],
            languages: ['ar'],
            authorFollowers: 6_000,
        });

        const noisy = scoreShortFormCreator({
            platform: 'TIKTOK',
            handle: 'noise_clips',
            posts: noisePosts,
            topics: ['الذكاء الاصطناعي'],
            languages: ['ar'],
        });

        expect(good.worthinessScore).toBeGreaterThanOrEqual(75);
        expect(good.survivalYield).toBe(1);
        expect(good.breakoutRatio).toBe(3);
        expect(good.dominantFormat).toBe('News Explainer');
        expect(good.recommendedMode).toBe('news_and_digest_pods');
        expect(good.canonicalKey).toBe('tt:@arabic_ai');

        expect(noisy.worthinessScore).toBeLessThan(30);
        expect(noisy.survivalYield).toBe(0);
        expect(noisy.breakoutRatio).toBeNull();
    });

    it('recommends news_dispatches_only for ultra-short (<45s) news explainers instead of digest pods', () => {
        const shortPosts: AuditedPostSample[] = Array.from({ length: 5 }, (_, idx) => ({
            id: `short-${idx}`,
            platform: 'TIKTOK',
            url: `${TT}/@flash_wire/video/${idx}`,
            authorHandle: 'flash_wire',
            caption: `خبر عاجل وسريع حول التطورات الاقتصادية اليوم رقم ${idx + 1}`,
            durationSec: 32,
            views: 20_000,
        }));
        const scored = scoreShortFormCreator({
            platform: 'TIKTOK',
            handle: 'flash_wire',
            posts: shortPosts,
            topics: ['اقتصاد'],
            languages: ['ar'],
        });
        expect(scored.dominantFormat).toBe('News Explainer');
        expect(scored.recommendedMode).toBe('news_dispatches_only');
    });

    it('recommends clip_radar_only for podcast clippers and long_pods_only for long-form talkers', () => {
        const clipPosts: AuditedPostSample[] = Array.from({ length: 6 }, (_, i) => ({
            id: `clip-${i}`,
            platform: 'TIKTOK',
            url: `${TT}/@pod_clips/video/${i}`,
            authorHandle: 'pod_clips',
            caption: `مقطع بودكاست رائع من الحلقة رقم ${i + 1}`,
            durationSec: 55,
            views: 30_000,
        }));
        const clipper = scoreShortFormCreator({
            platform: 'TIKTOK',
            handle: 'pod_clips',
            posts: clipPosts,
            topics: ['بودكاست'],
            languages: ['ar'],
        });
        expect(clipper.dominantFormat).toBe('Podcast Clipper');
        expect(clipper.recommendedMode).toBe('clip_radar_only');

        const longPosts: AuditedPostSample[] = Array.from({ length: 6 }, (_, i) => ({
            id: `long-${i}`,
            platform: 'INSTAGRAM',
            url: `${IG}/deep_talk/reel/${i}`,
            authorHandle: 'deep_talk',
            caption: `تحليل اقتصادي مفصل عن الأسواق العالمية ${i + 1}`,
            durationSec: 340,
            views: 22_000,
        }));
        const talker = scoreShortFormCreator({
            platform: 'INSTAGRAM',
            handle: 'deep_talk',
            posts: longPosts,
            topics: ['اقتصادي'],
            languages: ['ar'],
        });
        expect(talker.dominantFormat).toBe('Long-Form Talker');
        expect(talker.recommendedMode).toBe('long_pods_only');
    });

    it('selects worthy one-off posts and filters out short noise clips', () => {
        const posts: AuditedPostSample[] = [
            {
                id: 'good-1',
                platform: 'TIKTOK',
                url: `${TT}/@creator_a/video/1`,
                authorHandle: 'creator_a',
                caption: 'شرح سريع لتحديث الذكاء الاصطناعي الجديد وأثره على الشركات',
                durationSec: 85,
                views: 45_000,
            },
            {
                id: 'bad-1',
                platform: 'TIKTOK',
                url: `${TT}/@creator_b/video/2`,
                authorHandle: 'creator_b',
                caption: '#fyp',
                durationSec: 9,
                views: 120_000,
            },
        ];

        const worthy = selectWorthyOneOffPosts(posts, ['الذكاء الاصطناعي'], ['ar'], 10);
        expect(worthy).toHaveLength(1);
        expect(worthy[0]?.id).toBe('good-1');
        expect(worthy[0]?.score).toBeGreaterThanOrEqual(80);
    });
});

describe('Short-Form Creator Radar — runShortFormDiscovery end-to-end harness', () => {
    it('runs Stage 1 concurrently, skips existing handles in Stage 2, audits Stage 3 with fallback, and persists breakout_ratio', async () => {
        mockExecuteCapability.mockImplementation(async (args: { capability: string; input: Record<string, unknown> }) => {
            if (args.capability === 'tiktok.search') {
                return {
                    status: 'ok',
                    settled_cost_usd: '0',
                    payload: {
                        videos: [
                            {
                                id: 'v1',
                                url: `${TT}/@already_followed/video/v1`,
                                author_handle: 'already_followed',
                                author_name: 'Already Followed',
                                author_followers: 10_000,
                                description: 'شرح الذكاء الاصطناعي اليوم',
                                duration_sec: 70,
                                views: 50_000,
                            },
                            {
                                id: 'v2',
                                url: `${TT}/@rising_ai/video/v2`,
                                author_handle: 'rising_ai',
                                author_name: 'Rising AI',
                                author_followers: 5_000,
                                description: 'شرح عميق لتقنيات الذكاء الاصطناعي في السعودية',
                                duration_sec: 85,
                                views: 25_000,
                            },
                        ],
                    },
                };
            }
            if (args.capability === 'news.web_search') {
                return {
                    status: 'ok',
                    settled_cost_usd: '0',
                    payload: {
                        results: [
                            {
                                url: `${IG}/ig_analyst/reel/C9xyz/`,
                                title: 'تحليل الذكاء الاصطناعي والاقتصاد',
                                snippet: 'ملخص لأهم تحولات سوق التقنية هذا الأسبوع',
                            },
                        ],
                    },
                };
            }
            if (args.capability === 'tiktok.profile_videos') {
                return {
                    status: 'ok',
                    settled_cost_usd: '0.00015',
                    payload: {
                        videos: Array.from({ length: 5 }, (_, i) => ({
                            id: `p-${i}`,
                            url: `${TT}/@rising_ai/video/p-${i}`,
                            author_handle: 'rising_ai',
                            author_name: 'Rising AI',
                            caption: `شرح الذكاء الاصطناعي وتأثيره على الشركات الناشئة ${i + 1}`,
                            duration_sec: 80 + i * 5,
                            views: i === 0 ? 45_000 : 15_000,
                        })),
                    },
                };
            }
            if (args.capability === 'instagram.reels') {
                // Simulate IG Tier 1 unavailable -> triggers graceful search_sample fallback
                return { status: 'policy_denied', payload: null };
            }
            return { status: 'empty', payload: null };
        });

        mockPostSourceSuggestions.mockResolvedValue({ upserted: 2, skipped: 0 });

        const result = await runShortFormDiscovery({
            topics: ['الذكاء الاصطناعي'],
            languages: ['ar'],
            platforms: ['TIKTOK', 'INSTAGRAM'],
            existingKeys: [`${TT}/@already_followed`],
            tenantId: 'default',
        });

        expect(result.success).toBe(true);
        expect(result.stats.handles_filtered_existing).toBe(1);
        expect(result.stats.handles_audited).toBe(2);
        expect(result.stats.creators_upserted).toBe(2);
        expect(result.stats.estimated_cost_usd).toBeCloseTo(0.00015, 6);
        expect(result.stats.warnings.some((w) => w.includes('Instagram Reels audit'))).toBe(true);

        const ttCreator = result.creators.find((c) => c.handle === 'rising_ai');
        expect(ttCreator).toBeDefined();
        expect(ttCreator?.breakoutRatio).toBe(3);
        expect(ttCreator?.auditMode).toBe('profile_audit');

        const igCreator = result.creators.find((c) => c.handle === 'ig_analyst');
        expect(igCreator).toBeDefined();
        expect(igCreator?.auditMode).toBe('search_sample');

        expect(mockPostSourceSuggestions).toHaveBeenCalledTimes(1);
        const postedPayload = mockPostSourceSuggestions.mock.calls[0]?.[0] as {
            candidates: Array<{ discovered_via: string; breakout_ratio?: number }>;
        };
        expect(postedPayload.candidates.every((c) => c.discovered_via === 'short-form-radar')).toBe(true);
        expect(postedPayload.candidates.some((c) => c.breakout_ratio === 3)).toBe(true);
        expect(result.worthy_posts.length).toBeGreaterThan(0);
    });
});
