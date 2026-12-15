import { sourceProviderFetch as fetch } from '../services/source-provider-io.js';
/**
 * Reddit API Fetcher
 * Fetches posts/comments from subreddits with OAuth authentication
 */
import { config as appConfig } from '../config/index.js';
import { logger } from '../observability/logger.js';
import { rateLimiter } from '../services/rate-limiter.js';
import { getRedisConnection } from '../queues/redis.js';
import {
    executeCapability,
    executeMonidRun,
    normalizeRedditPostsToRawItems,
    type RedditPostsOutput,
    type RedditSubredditInput,
} from '../providers/index.js';
import type { Fetcher, FetchResult, RawFetchedItem, SourceConfig, RedditSourceConfig } from './types.js';

const REDDIT_API_BASE = 'https://oauth.reddit.com';
const TOKEN_KEY = 'reddit:accesstoken';
const TOKEN_EXPIRY_KEY = 'reddit:tokenexpiry';

interface RedditPost {
    data: {
        id: string;
        name: string;
        title: string;
        selftext?: string;
        author: string;
        permalink: string;
        url: string;
        created_utc: number;
        score: number;
        num_comments: number;
        ups: number;
        subreddit: string;
        subreddit_id: string;
        is_self: boolean;
        thumbnail?: string;
        link_flair_text?: string;
        parent_id?: string;  // For comments
        body?: string;       // For comments
    };
}

interface RedditListing {
    data: {
        after?: string;
        before?: string;
        children: RedditPost[];
    };
}

/**
 * Get OAuth access token for Reddit API
 */
async function getAccessToken(): Promise<string> {
    const redis = getRedisConnection();

    // Check cached token
    const cachedToken = await redis.get(TOKEN_KEY);
    const expiry = await redis.get(TOKEN_EXPIRY_KEY);

    if (cachedToken && expiry && parseInt(expiry) > Date.now()) {
        return cachedToken;
    }

    // Get new token
    const clientId = process.env['REDDIT_CLIENT_ID'];
    const clientSecret = process.env['REDDIT_CLIENT_SECRET'];
    const username = process.env['REDDIT_USERNAME'];
    const password = process.env['REDDIT_PASSWORD'];

    if (!clientId || !clientSecret) {
        throw new Error('Reddit OAuth credentials not configured');
    }

    const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    let body: string;
    if (username && password) {
        // Script app flow
        body = `grant_type=password&username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;
    } else {
        // App-only flow
        body = 'grant_type=client_credentials';
    }

    const response = await fetch('https://www.reddit.com/api/v1/access_token', {
        method: 'POST',
        headers: {
            'Authorization': `Basic ${auth}`,
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'WahbBot/1.0',
        },
        body,
    });

    if (!response.ok) {
        throw new Error(`Reddit auth failed: ${response.status}`);
    }

    const data = await response.json();
    const token = data.access_token;
    const expiresIn = data.expires_in || 3600;

    // Cache token
    await redis.setex(TOKEN_KEY, expiresIn - 60, token);
    await redis.setex(TOKEN_EXPIRY_KEY, expiresIn - 60, (Date.now() + (expiresIn - 60) * 1000).toString());

    return token;
}

/**
 * Fetch parent context for a comment
 */
async function fetchParentContext(
    accessToken: string,
    subreddit: string,
    postId: string
): Promise<{ id: string; title: string; author: string; text?: string } | undefined> {
    try {
        const response = await fetch(`${REDDIT_API_BASE}/r/${subreddit}/comments/${postId}?depth=1&limit=1`, {
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'User-Agent': 'WahbBot/1.0',
            },
        });

        if (!response.ok) return undefined;

        const data = await response.json();
        const post = data[0]?.data?.children?.[0]?.data;

        if (post) {
            return {
                id: post.id,
                title: post.title,
                author: post.author,
                text: post.selftext?.substring(0, 500),
            };
        }
    } catch {
        // Ignore parent fetch errors
    }

    return undefined;
}

function deriveSubredditFromUrl(url?: string): string {
    if (!url) return '';
    const trimmed = url.trim();
    const match = trimmed.match(/(?:reddit\.com\/r\/|^\/?r\/)([A-Za-z0-9_]+)/i);
    if (match?.[1]) return match[1];
    if (/^[A-Za-z0-9_]{2,50}$/.test(trimmed)) return trimmed;
    return '';
}

const REDDIT_POST_THUMB_CACHE_PREFIX = 'reddit:post-thumb:v1:';
const REDDIT_POST_THUMB_TTL_SEC = 6 * 60 * 60; // 6 hours
const MAX_THUMB_HYDRATE_PER_FETCH = 5;

/**
 * Best-effort, fail-open thumbnail hydration for top Reddit posts via Monid's
 * free `/free/reddit/post` endpoint ($0.00). Cached in Redis for 6h so repeat
 * fetches never re-hit upstream. Errors are swallowed cleanly.
 */
export async function hydrateRedditPostThumbnails(
    items: RawFetchedItem[],
    signal?: AbortSignal,
    transport: typeof executeMonidRun = executeMonidRun,
): Promise<void> {
    if (!appConfig.monidApiKey && transport === executeMonidRun) {
        return;
    }
    const candidates = items
        .filter((it) => !it.thumbnailUrl && typeof it.url === 'string' && it.url.includes('/comments/'))
        .sort((a, b) => (b.engagement?.score ?? 0) - (a.engagement?.score ?? 0))
        .slice(0, MAX_THUMB_HYDRATE_PER_FETCH);

    if (candidates.length === 0) return;

    let redis: ReturnType<typeof getRedisConnection> | null = null;
    try {
        redis = getRedisConnection();
    } catch {
        redis = null;
    }

    const hydrateOne = async (item: RawFetchedItem): Promise<void> => {
        const cacheKey = `${REDDIT_POST_THUMB_CACHE_PREFIX}${item.externalId}`;
        if (redis) {
            try {
                const cached = await redis.get(cacheKey);
                if (cached) {
                    if (cached !== 'none' && /^https?:\/\//i.test(cached)) {
                        item.thumbnailUrl = cached;
                    }
                    return;
                }
            } catch {
                // ignore Redis read error
            }
        }
        try {
            const resp = await transport(
                {
                    provider: 'sft',
                    endpoint: '/free/reddit/post',
                    body: { post: item.url },
                    maxCost: 0,
                    tag: 'wahb:default:reddit.post_thumb',
                },
                signal,
                { timeoutMs: 8000 },
            );
            const body = resp.body as Record<string, unknown> | null;
            const out = (body?.output && typeof body.output === 'object' ? body.output : body) as Record<string, unknown> | null;
            const thumb = typeof out?.thumbnailUrl === 'string' ? out.thumbnailUrl.trim() : '';
            if (thumb && /^https?:\/\//i.test(thumb)) {
                item.thumbnailUrl = thumb;
                if (redis) {
                    await redis.setex(cacheKey, REDDIT_POST_THUMB_TTL_SEC, thumb).catch(() => {});
                }
            } else if (redis) {
                await redis.setex(cacheKey, REDDIT_POST_THUMB_TTL_SEC, 'none').catch(() => {});
            }
        } catch {
            // Fail-open: never block or fail subreddit ingestion on thumbnail lookup
        }
    };

    // Bounded concurrency of 2
    for (let i = 0; i < candidates.length; i += 2) {
        await Promise.all(candidates.slice(i, i + 2).map(hydrateOne));
    }
}

export const redditFetcher: Fetcher = {
    sourceType: 'REDDIT',

    async fetch(config: SourceConfig, cursor?: string, signal?: AbortSignal): Promise<FetchResult> {
        const redditConfig = config as RedditSourceConfig;
        const settings = redditConfig.settings ?? ({} as RedditSourceConfig['settings']);
        const rawSub = (settings.subreddit ?? '').trim().replace(/^\/?r\//i, '');
        const subreddit = rawSub || deriveSubredditFromUrl(config.url);
        const sortBy = settings.sortBy ?? settings.sort ?? 'hot';
        const minScore = settings.minScore ?? settings.min_score ?? 10;
        const limit = settings.limit ?? 25;
        const rawMode = settings.pull_mode ?? settings.mode ?? 'auto';
        const mode: 'auto' | 'oauth' | 'monid' =
            rawMode === 'official' || rawMode === 'oauth'
                ? 'oauth'
                : rawMode === 'monid'
                  ? 'monid'
                  : 'auto';

        if (!subreddit) {
            return {
                items: [],
                hasMore: false,
                metadata: {
                    totalFetched: 0,
                    skipped: 0,
                    errors: 1,
                    reason: 'Subreddit name or Reddit URL (e.g. https://www.reddit.com/r/podcasts) is required.',
                },
            };
        }

        const items: RawFetchedItem[] = [];
        let skipped = 0;

        // Check rate limit
        const rateCheck = await rateLimiter.consumeRateLimit('REDDIT', config.id);
        if (!rateCheck.allowed) {
            logger.warn('Reddit rate limit exceeded', { sourceId: config.id });
            return {
                items: [],
                hasMore: false,
                metadata: { totalFetched: 0, skipped: 0, errors: 0, unavailable: true, reason: 'rate_limited' },
            };
        }

        const hasOAuth = Boolean(process.env['REDDIT_CLIENT_ID'] && process.env['REDDIT_CLIENT_SECRET']);
        if (mode === 'monid' || (mode === 'auto' && !hasOAuth)) {
            const env = await executeCapability<RedditSubredditInput, RedditPostsOutput>({
                capability: 'reddit.subreddit_posts',
                input: { subreddit, sortBy, limit, cursor },
                triggerSource: 'reddit_fetcher',
                signal,
            });
            if (env.status === 'ok' && env.payload) {
                const normalized = normalizeRedditPostsToRawItems(env.payload, subreddit, minScore, env);
                await hydrateRedditPostThumbnails(normalized.items, signal);
                return {
                    items: normalized.items,
                    cursor: env.payload.next_cursor ?? undefined,
                    hasMore: Boolean(env.payload.next_cursor),
                    metadata: { totalFetched: normalized.items.length, skipped: normalized.skipped, errors: 0 },
                };
            }
            if (env.status === 'empty') {
                return {
                    items: [],
                    hasMore: false,
                    metadata: { totalFetched: 0, skipped: 0, errors: 0, reason: 'No matching Reddit posts returned.' },
                };
            }
            if (mode === 'monid' || !hasOAuth) {
                let reason = `Monid Reddit pull failed (${env.status}: ${env.error_code ?? 'unknown'}).`;
                if (env.error_code === 'HTTP_404') {
                    reason = `Subreddit r/${subreddit} was not found or is private on Reddit (Monid HTTP 404). Check the exact subreddit name (e.g. r/artificial, r/LocalLLaMA, r/MachineLearning, r/technology).`;
                } else if (env.error_code === 'MONID_API_KEY_NOT_CONFIGURED') {
                    reason = 'Monid API key is not configured for Reddit pulling.';
                } else if (env.error_code === 'NO_ELIGIBLE_ADAPTER') {
                    reason = 'Monid Tier 1 Free is disabled for reddit.subreddit_posts in External Data policy.';
                }
                return {
                    items: [],
                    hasMore: false,
                    metadata: {
                        totalFetched: 0,
                        skipped: 0,
                        errors: 1,
                        unavailable: env.status === 'budget_blocked' || env.status === 'rate_limited',
                        reason,
                    },
                };
            }
        }

        try {
            const accessToken = await getAccessToken();

            const url = new URL(`${REDDIT_API_BASE}/r/${subreddit}/${sortBy}`);
            url.searchParams.set('limit', limit.toString());
            if (cursor) url.searchParams.set('after', cursor);

            logger.info('Fetching Reddit posts', { subreddit, sortBy, sourceId: config.id });

            const response = await fetch(url.toString(), {
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'User-Agent': 'WahbBot/1.0',
                },
            });

            if (!response.ok) {
                throw new Error(`Reddit API error: ${response.status}`);
            }

            const listing: RedditListing = await response.json();

            for (const post of listing.data.children) {
                const postData = post.data;

                // Engagement filtering
                if (postData.score < minScore) {
                    skipped++;
                    continue;
                }

                const item: RawFetchedItem = {
                    externalId: postData.id,
                    sourceType: 'REDDIT',
                    url: `https://reddit.com${postData.permalink}`,
                    title: postData.title,
                    content: postData.selftext || postData.title,
                    excerpt: (postData.selftext || postData.title).substring(0, 300),
                    author: postData.author,
                    publishedAt: new Date(postData.created_utc * 1000).toISOString(),
                    thumbnailUrl: postData.thumbnail?.startsWith('http') ? postData.thumbnail : undefined,
                    engagement: {
                        score: postData.score,
                        likes: postData.ups,
                        comments: postData.num_comments,
                    },
                    metadata: {
                        subreddit: postData.subreddit,
                        subredditId: postData.subreddit_id,
                        isSelfPost: postData.is_self,
                        externalUrl: postData.is_self ? undefined : postData.url,
                        flairText: postData.link_flair_text,
                        redditName: postData.name,
                    },
                    fetchedAt: new Date().toISOString(),
                };

                items.push(item);
            }

            logger.info('Reddit posts fetched', {
                sourceId: config.id,
                subreddit,
                totalPosts: items.length,
                skipped,
                hasMore: !!listing.data.after,
            });

            return {
                items,
                cursor: listing.data.after,
                hasMore: !!listing.data.after,
                metadata: {
                    totalFetched: items.length,
                    skipped,
                    errors: 0,
                },
            };
        } catch (error) {
            logger.error('Failed to fetch Reddit posts', error, { sourceId: config.id });
            throw error;
        }
    },
};
