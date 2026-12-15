import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockExecuteCapability = vi.fn();
const mockConsumeRateLimit = vi.fn();

vi.mock('../../src/providers/index.js', async () => {
    const actual = await vi.importActual<typeof import('../../src/providers/index.js')>(
        '../../src/providers/index.js',
    );
    return {
        ...actual,
        executeCapability: (...args: unknown[]) => mockExecuteCapability(...args),
    };
});

vi.mock('../../src/services/rate-limiter.js', () => ({
    rateLimiter: {
        consumeRateLimit: (...args: unknown[]) => mockConsumeRateLimit(...args),
    },
}));

vi.mock('../../src/queues/redis.js', () => ({
    getRedisConnection: () => ({
        get: vi.fn().mockResolvedValue(null),
        setex: vi.fn().mockResolvedValue('OK'),
    }),
}));

import { hydrateRedditPostThumbnails, redditFetcher } from '../../src/fetchers/reddit.fetcher.js';
import { extractRedditThumbnailUrl } from '../../src/providers/contracts/reddit.js';

describe('redditFetcher pull_mode & snake_case settings', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        delete process.env['REDDIT_CLIENT_ID'];
        delete process.env['REDDIT_CLIENT_SECRET'];
        mockConsumeRateLimit.mockResolvedValue({ allowed: true });
    });

    it('honors snake_case sort, min_score, and pull_mode: monid with URL-derived subreddit', async () => {
        mockExecuteCapability.mockResolvedValue({
            status: 'ok',
            adapter_id: 'monid:sft:/free/reddit/subreddit-posts',
            tier_used: 1,
            cached: false,
            settled_cost_usd: '0.000000000000',
            payload: {
                posts: [
                    {
                        id: 'p1',
                        title: 'Low score post',
                        author: 'alice',
                        subreddit: 'podcasts',
                        permalink: '/r/podcasts/comments/p1/low/',
                        url: 'https://www.reddit.com/r/podcasts/comments/p1/low/',
                        score: 5,
                        num_comments: 2,
                        created_utc: 1700000000,
                        is_self: true,
                        selftext: 'short',
                    },
                    {
                        id: 'p2',
                        title: 'High score post',
                        author: 'bob',
                        subreddit: 'podcasts',
                        permalink: '/r/podcasts/comments/p2/high/',
                        url: 'https://www.reddit.com/r/podcasts/comments/p2/high/',
                        score: 120,
                        num_comments: 15,
                        created_utc: 1700000100,
                        is_self: true,
                        selftext: 'detailed podcast discussion',
                    },
                ],
                next_cursor: null,
            },
        });

        const res = await redditFetcher.fetch({
            id: 'src-reddit-1',
            name: 'r/podcasts',
            type: 'REDDIT',
            url: 'https://www.reddit.com/r/podcasts',
            settings: {
                subreddit: '',
                sort: 'new',
                min_score: 50,
                limit: 10,
                pull_mode: 'monid',
            },
        } as never);

        expect(mockExecuteCapability).toHaveBeenCalledWith(
            expect.objectContaining({
                capability: 'reddit.subreddit_posts',
                input: expect.objectContaining({
                    subreddit: 'podcasts',
                    sortBy: 'new',
                    limit: 10,
                }),
            }),
        );
        expect(res.items).toHaveLength(1);
        expect(res.items[0]?.title).toBe('High score post');
        expect(res.metadata.skipped).toBe(1);
    });

    it('skips Monid mesh when pull_mode is official', async () => {
        await expect(
            redditFetcher.fetch({
                id: 'src-reddit-2',
                name: 'r/podcasts',
                type: 'REDDIT',
                url: 'https://www.reddit.com/r/podcasts',
                settings: {
                    subreddit: 'podcasts',
                    pull_mode: 'official',
                },
            } as never),
        ).rejects.toThrow(/Reddit OAuth credentials not configured/);

        expect(mockExecuteCapability).not.toHaveBeenCalled();
    });

    it('surfaces Monid HTTP_404 cleanly in auto mode when OAuth is unconfigured instead of throwing OAuth error', async () => {
        mockExecuteCapability.mockResolvedValue({
            status: 'provider_error',
            adapter_id: 'monid:sft:/free/reddit/subreddit-posts',
            tier_used: 1,
            cached: false,
            settled_cost_usd: '0.000000000000',
            error_code: 'HTTP_404',
            payload: null,
        });

        const res = await redditFetcher.fetch({
            id: 'src-reddit-3',
            name: 'r/ai',
            type: 'REDDIT',
            url: 'https://www.reddit.com/r/ai',
            settings: {
                subreddit: 'ai',
                sort: 'hot',
                pull_mode: 'auto',
            },
        } as never);

        expect(res.items).toHaveLength(0);
        expect(res.metadata.errors).toBe(1);
        expect(res.metadata.reason).toMatch(/not found/i);
        expect(res.metadata.reason).not.toMatch(/OAuth/i);
    });

    it('extracts direct i.redd.it image URLs from post url or selftext', () => {
        expect(
            extractRedditThumbnailUrl({
                thumbnail: 'self',
                url: 'https://i.redd.it/abc123.png',
            }),
        ).toBe('https://i.redd.it/abc123.png');

        expect(
            extractRedditThumbnailUrl({
                thumbnail: null,
                selftext: 'Check this chart: https://preview.redd.it/xyz.jpg?width=640&amp;auto=webp',
            }),
        ).toBe('https://preview.redd.it/xyz.jpg?width=640&auto=webp');
    });

    it('hydrates missing thumbnails via free Monid /free/reddit/post and fails open on error', async () => {
        const items = [
            {
                externalId: 'post1',
                sourceType: 'REDDIT' as const,
                url: 'https://www.reddit.com/r/technology/comments/post1/ai_news/',
                title: 'AI News',
                content: 'Body',
                engagement: { score: 500, comments: 50 },
                metadata: {},
                fetchedAt: new Date().toISOString(),
            },
            {
                externalId: 'post2',
                sourceType: 'REDDIT' as const,
                url: 'https://www.reddit.com/r/technology/comments/post2/other/',
                title: 'Other',
                content: 'Body',
                engagement: { score: 100, comments: 10 },
                metadata: {},
                fetchedAt: new Date().toISOString(),
            },
        ];

        const fakeTransport = vi
            .fn()
            .mockResolvedValueOnce({
                httpStatus: 200,
                body: { output: { thumbnailUrl: 'https://external-preview.redd.it/real.jpg' } },
                blocked: false,
                costUsd: 0,
                latencyMs: 120,
            })
            .mockRejectedValueOnce(new Error('timeout'));

        await hydrateRedditPostThumbnails(items, undefined, fakeTransport as never);
        expect(items[0].thumbnailUrl).toBe('https://external-preview.redd.it/real.jpg');
        expect(items[1].thumbnailUrl).toBeUndefined();
    });
});
