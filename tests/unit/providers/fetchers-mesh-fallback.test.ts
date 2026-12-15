import { afterEach, describe, expect, it, vi } from 'vitest';

const mockExecuteCapability = vi.fn();
const mockFetchTwitterProfile = vi.fn();

vi.mock('../../../src/providers/index.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/providers/index.js')>();
    return {
        ...actual,
        executeCapability: (...args: unknown[]) => mockExecuteCapability(...args),
    };
});

vi.mock('../../../src/ai/enrichment-client.js', () => ({
    fetchTwitterProfile: (...args: unknown[]) => mockFetchTwitterProfile(...args),
}));

vi.mock('../../../src/services/rate-limiter.js', () => ({
    rateLimiter: {
        consumeRateLimit: vi.fn(async () => ({ allowed: true })),
    },
}));

import { redditFetcher } from '../../../src/fetchers/reddit.fetcher.js';
import { twitterFetcher } from '../../../src/fetchers/twitter.fetcher.js';
import { youtubeFetcher } from '../../../src/fetchers/youtube.fetcher.js';

describe('fetchers External Provider Mesh fallbacks', () => {
    const origRedditId = process.env.REDDIT_CLIENT_ID;
    const origRedditSecret = process.env.REDDIT_CLIENT_SECRET;
    const origYtKey = process.env.YOUTUBE_API_KEY;

    afterEach(() => {
        mockExecuteCapability.mockReset();
        mockFetchTwitterProfile.mockReset();
        if (origRedditId === undefined) delete process.env.REDDIT_CLIENT_ID; else process.env.REDDIT_CLIENT_ID = origRedditId;
        if (origRedditSecret === undefined) delete process.env.REDDIT_CLIENT_SECRET; else process.env.REDDIT_CLIENT_SECRET = origRedditSecret;
        if (origYtKey === undefined) delete process.env.YOUTUBE_API_KEY; else process.env.YOUTUBE_API_KEY = origYtKey;
    });

    it('redditFetcher uses Monid mesh cleanly when no Reddit OAuth credentials exist', async () => {
        delete process.env.REDDIT_CLIENT_ID;
        delete process.env.REDDIT_CLIENT_SECRET;
        mockExecuteCapability.mockResolvedValue({
            capability: 'reddit.subreddit_posts',
            tier_used: 1,
            adapter_id: 'monid:sft:/free/reddit/subreddit-posts',
            status: 'ok',
            provider_http_status: 200,
            latency_ms: 85,
            cached: false,
            usage_model_kind: 'FREE',
            settled_cost_usd: '0.000000000000',
            settled_zero_reason: 'free_tier',
            retriable: false,
            result_count: 1,
            payload: {
                posts: [
                    { id: 'rd1', title: 'نقاش تقني', selftext: 'محتوى عربي', score: 25, num_comments: 4, created_utc: 1765500000 },
                ],
                next_cursor: 't3_next',
            },
        });

        const res = await redditFetcher.fetch({
            id: 'src-rd-1',
            type: 'REDDIT',
            name: 'SaudiArabia',
            url: 'https://reddit.com/r/saudiarabia',
            enabled: true,
            pollIntervalMs: 3600000,
            settings: { subreddit: 'saudiarabia', minScore: 10 },
        });

        expect(res.items).toHaveLength(1);
        expect(res.items[0].externalId).toBe('rd1');
        expect(res.cursor).toBe('t3_next');
        expect(res.hasMore).toBe(true);
        expect(res.items[0].metadata.provider_provenance).toMatchObject({
            adapter_id: 'monid:sft:/free/reddit/subreddit-posts',
            tier_used: 1,
        });
    });

    it('twitterFetcher falls back to mesh on Tier-0 429 rate limit and preserves Snowflake cursor filtering', async () => {
        mockFetchTwitterProfile.mockResolvedValue({ exists: false, rate_limited: true, posts: [] });
        mockExecuteCapability.mockResolvedValue({
            capability: 'x.user_tweets',
            tier_used: 2,
            adapter_id: 'monid:everyinfra:/twitter/user-tweets',
            status: 'ok',
            provider_http_status: 200,
            latency_ms: 110,
            cached: false,
            usage_model_kind: 'PER_CALL',
            settled_cost_usd: '0.000560000000',
            settled_zero_reason: null,
            retriable: false,
            result_count: 2,
            payload: {
                tweets: [
                    { id: '100', text: 'older tweet', likes: 5, retweets: 1, replies: 0 },
                    { id: '200', text: 'تغريدة جديدة مهمة', likes: 50, retweets: 10, replies: 3 },
                ],
            },
        });

        const res = await twitterFetcher.fetch(
            {
                id: 'src-x-1',
                type: 'TWITTER',
                name: 'Thamanyah',
                url: 'https://x.com/thamanyah',
                enabled: true,
                pollIntervalMs: 3600000,
                settings: { username: 'thamanyah', mode: 'scrape' },
            },
            '150',
        );

        expect(res.items).toHaveLength(1);
        expect(res.items[0].externalId).toBe('200');
        expect(res.cursor).toBe('200');
        expect(res.metadata.errors).toBe(0);
    });

    it('youtubeFetcher falls back to mesh when YOUTUBE_API_KEY is missing and channelId is present', async () => {
        delete process.env.YOUTUBE_API_KEY;
        mockExecuteCapability.mockResolvedValue({
            capability: 'youtube.channel_videos',
            tier_used: 1,
            adapter_id: 'monid:sft:/free/youtube/channel-videos',
            status: 'ok',
            provider_http_status: 200,
            latency_ms: 90,
            cached: false,
            usage_model_kind: 'FREE',
            settled_cost_usd: '0.000000000000',
            settled_zero_reason: 'free_tier',
            retriable: false,
            result_count: 1,
            payload: {
                videos: [
                    { id: 'abcDEF12345', title: 'حلقة بودكاست فنجان', duration_sec: 3600, views: 120000 },
                ],
            },
        });

        const res = await youtubeFetcher.fetch({
            id: 'src-yt-1',
            type: 'YOUTUBE',
            name: 'Thmanyah',
            url: 'https://www.youtube.com/channel/UC1234567890abcdefghij12',
            enabled: true,
            pollIntervalMs: 3600000,
            settings: { channelId: 'UC1234567890abcdefghij12', maxResults: 5 },
        });

        expect(res.items).toHaveLength(1);
        expect(res.items[0].externalId).toBe('abcDEF12345');
        expect(res.items[0].duration).toBe(3600);
    });
});
