import { sourceProviderFetch as fetch } from '../services/source-provider-io.js';
/**
 * YouTube Data API v3 Fetcher
 * Fetches video metadata from channels and playlists
 */
import { logger } from '../observability/logger.js';
import { rateLimiter } from '../services/rate-limiter.js';
import { getRedisConnection } from '../queues/redis.js';
import type { Fetcher, FetchResult, RawFetchedItem, SourceConfig, YouTubeSourceConfig } from './types.js';
import { configuredMaximumDurationSec, configuredMinimumDurationSec, configuredResultLimit } from '../services/pods-admission.js';
import {
    executeCapability,
    normalizeYouTubeVideosToRawItems,
    type YouTubeChannelVideosInput,
    type YouTubeChannelVideosOutput,
} from '../providers/index.js';
import {
    classifyComparableFormat,
    computeChannelOutlierMetrics,
    selectHybridInitialBackfill,
} from '../services/discovery/outlier-metrics.js';

const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
const QUOTA_KEY = 'youtube:quota:daily';

const QUOTA_COSTS = {
    search: 100,
    playlistItems: 1,
    videos: 1,
    channels: 1,
};

function getApiKey(): string {
    const key = process.env['YOUTUBE_API_KEY'];
    if (!key) {
        throw new Error('YOUTUBE_API_KEY environment variable is required');
    }
    return key;
}

async function resolveHandleToChannelId(handle: string, apiKey: string): Promise<string | null> {
    const url = new URL(`${YOUTUBE_API_BASE}/channels`);
    url.searchParams.set('part', 'id');
    url.searchParams.set('forHandle', handle.startsWith('@') ? handle : `@${handle}`);
    url.searchParams.set('key', apiKey);

    const response = await fetch(url.toString());
    await requireYoutubeOk(response, 'handle resolution');

    const data = await response.json();
    return data.items?.[0]?.id || null;
}

async function resolveCustomUrlToChannelId(customUrl: string, apiKey: string): Promise<string | null> {
    const url = new URL(`${YOUTUBE_API_BASE}/channels`);
    url.searchParams.set('part', 'id');
    url.searchParams.set('forCustomUrl', customUrl);
    url.searchParams.set('key', apiKey);

    const response = await fetch(url.toString());
    await requireYoutubeOk(response, 'custom URL resolution');

    const data = await response.json();
    return data.items?.[0]?.id || null;
}

async function resolveUrlToChannelId(urlStr: string, apiKey: string): Promise<{ channelId?: string; playlistId?: string; searchQuery?: string; isShorts?: boolean } | null> {
    try {
        const url = new URL(urlStr);
        const path = url.pathname;
        
        const isShorts = path.includes('/shorts');
        const isVideos = path.includes('/videos');
        
        const cleanPath = path
            .replace(/\/shorts$/, '')
            .replace(/\/videos$/, '')
            .replace(/\/featured$/, '')
            .replace(/\/playlists$/, '')
            .replace(/\/community$/, '')
            .replace(/\/channels$/, '')
            .replace(/\/about$/, '')
            .replace(/\/search$/, '')
            .replace(/\/live$/, '')
            .replace(/\/join$/, '')
            .replace(/\/members$/, '');
        
        const playlistIdParam = url.searchParams.get('list') || undefined;
        if (path.includes('/playlist') || path.includes('/watch')) {
            if (playlistIdParam) {
                return { playlistId: playlistIdParam };
            }
        }

        if (path.includes('/hashtag/')) {
            const rawTag = path.split('/hashtag/')[1] || '';
            const tag = decodeURIComponent(rawTag).split('/')[0]?.trim();
            if (tag) {
                return { searchQuery: `#${tag.replace(/^#/, '')}` };
            }
        }

        const username = cleanPath.replace('/@', '').replace('/channel/', '').replace('/c/', '').replace('/user/', '').replace('/', '');

        if (cleanPath.includes('/@')) {
            const channelId = await resolveHandleToChannelId(username, apiKey);
            return channelId ? { channelId, isShorts } : null;
        } else if (cleanPath.includes('/channel/')) {
            const channelId = cleanPath.split('/channel/')[1]?.split('/')[0] || null;
            return channelId ? { channelId, isShorts } : null;
        } else if (cleanPath.includes('/c/') || cleanPath.includes('/user/')) {
            const channelId = await resolveCustomUrlToChannelId(urlStr, apiKey);
            return channelId ? { channelId, isShorts } : null;
        }

        return null;
    } catch {
        return null;
    }
}

/**
 * Track quota usage in Redis
 */
async function trackQuota(cost: number): Promise<boolean> {
    const redis = getRedisConnection();
    const today = new Date().toISOString().split('T')[0];
    const key = `${QUOTA_KEY}:${today}`;

    const current = await redis.get(key);
    const used = current ? parseInt(current) : 0;
    const limit = parseInt(process.env['YOUTUBE_QUOTA_LIMIT'] || '10000');

    if (used + cost > limit) {
        logger.warn('YouTube quota limit reached', { used, cost, limit });
        return false;
    }

    await redis.incrby(key, cost);
    await redis.expire(key, 86400 * 2); // 2 days TTL

    return true;
}

/**
 * Parse ISO 8601 duration to seconds
 */
function parseDuration(duration: string): number | undefined {
    if (!duration) return undefined;

    const match = duration.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!match) return undefined;

    const hours = parseInt(match[1] || '0');
    const minutes = parseInt(match[2] || '0');
    const seconds = parseInt(match[3] || '0');

    return hours * 3600 + minutes * 60 + seconds;
}

/**
 * Get best thumbnail URL
 */
function getBestThumbnail(thumbnails: Record<string, { url: string }>): string | undefined {
    const priorities = ['maxres', 'high', 'medium', 'standard', 'default'];
    for (const key of priorities) {
        if (thumbnails[key]?.url) {
            return thumbnails[key].url;
        }
    }
    return undefined;
}

export interface ResolvedYoutubeChannel {
    channelId: string;
    title: string;
    thumbnail?: string;
    subscriberCount?: number;
}

/**
 * Resolve a YouTube channel URL / @handle to channel metadata, for the admin
 * "Add media source" flow (show the resolved channel + avatar before saving).
 * Returns null when the URL can't be resolved to a channel.
 */
export async function resolveYoutubeChannel(urlStr: string): Promise<ResolvedYoutubeChannel | null> {
    const apiKey = getApiKey();
    const resolved = await resolveUrlToChannelId(urlStr, apiKey);
    const channelId = resolved?.channelId;
    if (!channelId) return null;

    const url = new URL(`${YOUTUBE_API_BASE}/channels`);
    url.searchParams.set('part', 'snippet,statistics');
    url.searchParams.set('id', channelId);
    url.searchParams.set('key', apiKey);

    const response = await fetch(url.toString());
    if (!response.ok) {
        logger.warn('Failed to fetch YouTube channel metadata', { channelId, status: response.status });
        return null;
    }

    const data = await response.json();
    const item = data.items?.[0];
    if (!item) return null;

    const subsRaw = item.statistics?.subscriberCount;
    const subs = subsRaw != null ? Number(subsRaw) : undefined;
    return {
        channelId,
        title: item.snippet?.title ?? '',
        thumbnail: getBestThumbnail(item.snippet?.thumbnails ?? {}),
        subscriberCount: Number.isFinite(subs) ? subs : undefined,
    };
}

function getNumber(raw: Record<string, unknown>, keys: string[]): number | undefined {
    for (const key of keys) {
        const value = raw[key];
        if (typeof value === 'number') {
            return value;
        }
    }
    return undefined;
}

async function requireYoutubeOk(response: Response, operation: string): Promise<void> {
    if (response.ok) return;
    let details = '';
    try {
        const body = await response.json() as { error?: { message?: string } };
        details = body.error?.message ? `: ${body.error.message}` : '';
    } catch {
        // Keep the HTTP status as the stable diagnostic for non-JSON bodies.
    }
    throw new Error(`YouTube ${operation} API error: ${response.status}${details}`);
}

export function shouldContinueYoutubePagination(nextCursor: string | undefined, acceptedCount: number, maxResults: number, currentCursor?: string): boolean {
    // Do not stop on an all-Shorts page: stop only after satisfying this
    // page's accepted-item target or exhausting the provider cursor.
    return Boolean(nextCursor && nextCursor !== currentCursor && acceptedCount < maxResults);
}

export function youtubeCandidateLimit(
    maxResults: number,
    minDurationSec?: number,
    maxDurationSec?: number,
): number {
    // Duration filtering happens after the details lookup. Pull a bounded
    // candidate window so a few Shorts do not empty an otherwise valid batch.
    return minDurationSec || maxDurationSec
        ? Math.min(50, maxResults * 4)
        : maxResults;
}

export const youtubeFetcher: Fetcher = {
    sourceType: 'YOUTUBE',

    async fetch(config: SourceConfig, cursor?: string): Promise<FetchResult> {
        const ytConfig = config as YouTubeSourceConfig;
        const rawSettings = (ytConfig.settings || {}) as Record<string, unknown>;

        const maxResults = configuredResultLimit(rawSettings, 10, 50);

        const maxAgeHoursCandidate = getNumber(rawSettings, ['maxAgeHours', 'max_age_hours']);
        const maxAgeHours = typeof maxAgeHoursCandidate === 'number' && maxAgeHoursCandidate > 0
            ? Math.floor(maxAgeHoursCandidate)
            : undefined;

        const minDurationSec = configuredMinimumDurationSec(rawSettings);

        const maxDurationSec = configuredMaximumDurationSec(rawSettings);
        if (maxDurationSec !== undefined && maxDurationSec < minDurationSec) {
            throw new Error('YouTube duration settings are contradictory: maximum is below minimum');
        }
        const initialBackfillStrategy =
            rawSettings['initial_backfill_strategy'] === 'hybrid_outlier' ? 'hybrid_outlier' : 'newest_only';
        const isHybridInitial = initialBackfillStrategy === 'hybrid_outlier' && !cursor;
        const baseCandidateLimit = youtubeCandidateLimit(maxResults, minDurationSec, maxDurationSec);
        const candidateLimit = isHybridInitial ? Math.min(30, Math.max(baseCandidateLimit, 20)) : baseCandidateLimit;

        let { channelId, playlistId, searchQuery } = ytConfig.settings as {
            channelId?: string;
            playlistId?: string;
            searchQuery?: string;
        };

        const items: RawFetchedItem[] = [];
        let nextCursor: string | undefined;

        const rateCheck = await rateLimiter.consumeRateLimit('YOUTUBE', config.id);
        if (!rateCheck.allowed) {
            logger.warn('YouTube rate limit exceeded', { sourceId: config.id });
            throw new Error('YouTube source rate limit exceeded');
        }

        const pullMode = typeof rawSettings['pull_mode'] === 'string' ? rawSettings['pull_mode'] : undefined;
        if (pullMode === 'monid') {
            const directChannelId =
                channelId ||
                (typeof rawSettings['channel_id'] === 'string' ? rawSettings['channel_id'] : undefined) ||
                config.url?.match(/UC[0-9A-Za-z_-]{22}/)?.[0];
            if (directChannelId) {
                const meshEnv = await executeCapability<YouTubeChannelVideosInput, YouTubeChannelVideosOutput>({
                    capability: 'youtube.channel_videos',
                    input: { channelId: directChannelId, limit: maxResults },
                    triggerSource: 'youtube_fetcher_monid_override',
                });
                if (meshEnv.status === 'ok' && meshEnv.payload) {
                    let meshItems = normalizeYouTubeVideosToRawItems(meshEnv.payload, directChannelId, meshEnv);
                    if (maxAgeHours && maxAgeHours > 0) {
                        const cutoffTime = new Date();
                        cutoffTime.setHours(cutoffTime.getHours() - maxAgeHours);
                        meshItems = meshItems.filter((item) => !item.publishedAt || new Date(item.publishedAt) >= cutoffTime);
                    }
                    if (maxResults > 0 && meshItems.length > maxResults) {
                        meshItems = meshItems.slice(0, maxResults);
                    }
                    return {
                        items: meshItems,
                        cursor: undefined,
                        hasMore: false,
                        metadata: { totalFetched: meshItems.length, skipped: 0, errors: 0 },
                    };
                }
                return {
                    items: [],
                    hasMore: false,
                    metadata: {
                        totalFetched: 0,
                        skipped: 0,
                        errors: 1,
                        unavailable: meshEnv.status === 'budget_blocked' || meshEnv.status === 'rate_limited',
                        reason: `YouTube Monid provider mesh unavailable (${meshEnv.status}: ${meshEnv.error_code ?? 'unknown'}).`,
                    },
                };
            }
        }

        try {
            const apiKey = getApiKey();

            if (!channelId && !playlistId && !searchQuery && config.url) {
                logger.info('Resolving YouTube URL to channel/playlist', { url: config.url });
                const resolved = await resolveUrlToChannelId(config.url, apiKey);
                if (resolved) {
                    channelId = resolved.channelId;
                    playlistId = resolved.playlistId;
                    searchQuery = resolved.searchQuery;
                    if (resolved.isShorts && channelId) {
                        // Shorts cannot satisfy the canonical 270-second Pods
                        // floor. Treat the URL as a channel selector and fetch
                        // eligible uploads instead of spending quota on a
                        // surface whose entire inventory will be rejected.
                        logger.info('URL targets Shorts; using channel uploads for Pods eligibility', { channelId });
                    }
                    if (channelId) {
                        logger.info('Resolved channel ID', { channelId });
                    }
                    if (playlistId) {
                        logger.info('Resolved playlist ID', { playlistId });
                    }
                    if (searchQuery) {
                        logger.info('Resolved search query', { searchQuery });
                    }
                } else {
                    logger.warn('Could not resolve channel or playlist from URL', { url: config.url });
                    return {
                        items: [],
                        hasMore: false,
                        metadata: { totalFetched: 0, skipped: 0, errors: 0 },
                    };
                }
            }

            // Check if we need to fetch shorts playlist
            const fetchShorts = playlistId === 'shorts';
            if (fetchShorts) {
                playlistId = undefined; // Reset so we use channelId path
            }

            let videoIds: string[] = [];
            let missingVideoDetails = 0;

            // Determine fetch mode: playlist, search, or channel uploads
            if (playlistId) {
                // Fetch from playlist
                if (!(await trackQuota(QUOTA_COSTS.playlistItems))) {
                    throw new Error('YouTube quota exceeded');
                }

                const playlistUrl = new URL(`${YOUTUBE_API_BASE}/playlistItems`);
                playlistUrl.searchParams.set('part', 'snippet');
                playlistUrl.searchParams.set('playlistId', playlistId);
                playlistUrl.searchParams.set('maxResults', candidateLimit.toString());
                playlistUrl.searchParams.set('key', apiKey);
                if (cursor) playlistUrl.searchParams.set('pageToken', cursor);

                const response = await fetch(playlistUrl.toString());
                await requireYoutubeOk(response, 'playlistItems');

                const data = await response.json();
                nextCursor = data.nextPageToken;

                videoIds = data.items?.map((item: { snippet: { resourceId: { videoId: string } } }) =>
                    item.snippet.resourceId.videoId
                ) || [];

            } else if (searchQuery) {
                if (!(await trackQuota(QUOTA_COSTS.search))) {
                    throw new Error('YouTube quota exceeded');
                }

                const searchUrl = new URL(`${YOUTUBE_API_BASE}/search`);
                searchUrl.searchParams.set('part', 'snippet');
                searchUrl.searchParams.set('type', 'video');
                searchUrl.searchParams.set('order', 'date');
                searchUrl.searchParams.set('q', searchQuery);
                searchUrl.searchParams.set('maxResults', candidateLimit.toString());
                searchUrl.searchParams.set('key', apiKey);
                if (cursor) searchUrl.searchParams.set('pageToken', cursor);

                const searchResponse = await fetch(searchUrl.toString());
                await requireYoutubeOk(searchResponse, 'search');

                const searchData = await searchResponse.json();
                nextCursor = searchData.nextPageToken;
                videoIds = (searchData.items || [])
                    .map((item: { id?: { videoId?: string } }) => item.id?.videoId)
                    .filter((id: string | undefined): id is string => !!id);
            } else if (channelId) {
                // Get channel's uploads or shorts playlist
                if (!(await trackQuota(QUOTA_COSTS.channels))) {
                    throw new Error('YouTube quota exceeded');
                }

                const channelUrl = new URL(`${YOUTUBE_API_BASE}/channels`);
                channelUrl.searchParams.set('part', 'contentDetails');
                channelUrl.searchParams.set('id', channelId);
                channelUrl.searchParams.set('key', apiKey);

                const channelResponse = await fetch(channelUrl.toString());
                await requireYoutubeOk(channelResponse, 'channels');
                const channelData = await channelResponse.json();

                const relatedPlaylists = channelData.items?.[0]?.contentDetails?.relatedPlaylists;
                let targetPlaylistId: string;

                if (fetchShorts) {
                    targetPlaylistId = relatedPlaylists?.shorts;
                    if (!targetPlaylistId) {
                        logger.warn('Channel has no shorts playlist, falling back to search API', { channelId });

                        if (!(await trackQuota(QUOTA_COSTS.search))) {
                            throw new Error('YouTube quota exceeded');
                        }

                        const searchUrl = new URL(`${YOUTUBE_API_BASE}/search`);
                        searchUrl.searchParams.set('part', 'snippet');
                        searchUrl.searchParams.set('channelId', channelId);
                        searchUrl.searchParams.set('type', 'video');
                        searchUrl.searchParams.set('order', 'date');
                        searchUrl.searchParams.set('videoDuration', 'short');
                        searchUrl.searchParams.set('maxResults', candidateLimit.toString());
                        searchUrl.searchParams.set('key', apiKey);
                        if (cursor) searchUrl.searchParams.set('pageToken', cursor);

                        const searchResponse = await fetch(searchUrl.toString());
                        await requireYoutubeOk(searchResponse, 'shorts search');

                        const searchData = await searchResponse.json();
                        nextCursor = searchData.nextPageToken;
                        videoIds = (searchData.items || [])
                            .map((item: { id?: { videoId?: string } }) => item.id?.videoId)
                            .filter((id: string | undefined): id is string => !!id);
                    } else {
                        logger.info('Fetching from shorts playlist', { channelId, playlistId: targetPlaylistId });

                        // Now fetch from selected playlist
                        if (!(await trackQuota(QUOTA_COSTS.playlistItems))) {
                            throw new Error('YouTube quota exceeded');
                        }

                        const playlistUrl = new URL(`${YOUTUBE_API_BASE}/playlistItems`);
                        playlistUrl.searchParams.set('part', 'snippet');
                        playlistUrl.searchParams.set('playlistId', targetPlaylistId);
                        playlistUrl.searchParams.set('maxResults', candidateLimit.toString());
                        playlistUrl.searchParams.set('key', apiKey);
                        if (cursor) playlistUrl.searchParams.set('pageToken', cursor);

                        const response = await fetch(playlistUrl.toString());
                        await requireYoutubeOk(response, 'shorts playlistItems');
                        const data = await response.json();
                        nextCursor = data.nextPageToken;

                        videoIds = data.items?.map((item: { snippet: { resourceId: { videoId: string } } }) =>
                            item.snippet.resourceId.videoId
                        ) || [];
                    }
                } else {
                    targetPlaylistId = relatedPlaylists?.uploads;
                    if (!targetPlaylistId) {
                        throw new Error('Could not find uploads playlist for channel');
                    }

                    // Now fetch from selected playlist
                    if (!(await trackQuota(QUOTA_COSTS.playlistItems))) {
                        throw new Error('YouTube quota exceeded');
                    }

                    const playlistUrl = new URL(`${YOUTUBE_API_BASE}/playlistItems`);
                    playlistUrl.searchParams.set('part', 'snippet');
                    playlistUrl.searchParams.set('playlistId', targetPlaylistId);
                    playlistUrl.searchParams.set('maxResults', candidateLimit.toString());
                    playlistUrl.searchParams.set('key', apiKey);
                    if (cursor) playlistUrl.searchParams.set('pageToken', cursor);

                    const response = await fetch(playlistUrl.toString());
                    await requireYoutubeOk(response, 'uploads playlistItems');
                    const data = await response.json();
                    nextCursor = data.nextPageToken;

                    videoIds = data.items?.map((item: { snippet: { resourceId: { videoId: string } } }) =>
                        item.snippet.resourceId.videoId
                    ) || [];
                }
            }

            // Fetch video details for duration
            if (videoIds.length > 0) {
                if (!(await trackQuota(QUOTA_COSTS.videos))) {
                    throw new Error('YouTube quota exceeded');
                }

                const videosUrl = new URL(`${YOUTUBE_API_BASE}/videos`);
                videosUrl.searchParams.set('part', isHybridInitial ? 'snippet,contentDetails,statistics' : 'snippet,contentDetails');
                videosUrl.searchParams.set('id', videoIds.join(','));
                videosUrl.searchParams.set('key', apiKey);

                const videosResponse = await fetch(videosUrl.toString());
                await requireYoutubeOk(videosResponse, 'videos');
                const videosData = await videosResponse.json();
                missingVideoDetails = Math.max(0, videoIds.length - (videosData.items?.length ?? 0));

                for (const video of videosData.items || []) {
                    const viewsNum = video.statistics?.viewCount ? Number(video.statistics.viewCount) : undefined;
                    const likesNum = video.statistics?.likeCount ? Number(video.statistics.likeCount) : undefined;
                    const commentsNum = video.statistics?.commentCount ? Number(video.statistics.commentCount) : undefined;
                    const item: RawFetchedItem = {
                        externalId: video.id,
                        sourceType: 'YOUTUBE',
                        url: `https://www.youtube.com/watch?v=${video.id}`,
                        title: video.snippet.title,
                        content: video.snippet.description || '',
                        excerpt: video.snippet.description?.substring(0, 200) || '',
                        author: video.snippet.channelTitle,
                        publishedAt: video.snippet.publishedAt,
                        thumbnailUrl: getBestThumbnail(video.snippet.thumbnails || {}),
                        duration: parseDuration(video.contentDetails?.duration),
                        ...(viewsNum !== undefined || likesNum !== undefined || commentsNum !== undefined
                            ? {
                                  engagement: {
                                      ...(viewsNum !== undefined && Number.isFinite(viewsNum) ? { views: viewsNum } : {}),
                                      ...(likesNum !== undefined && Number.isFinite(likesNum) ? { likes: likesNum } : {}),
                                      ...(commentsNum !== undefined && Number.isFinite(commentsNum) ? { comments: commentsNum } : {}),
                                  },
                              }
                            : {}),
                        metadata: {
                            videoId: video.id,
                            channelId: video.snippet.channelId,
                            channelTitle: video.snippet.channelTitle,
                            playlistId: playlistId,
                            tags: video.snippet.tags,
                            categoryId: video.snippet.categoryId,
                        },
                        fetchedAt: new Date().toISOString(),
                    };

                    items.push(item);
                }

                // Plan 03: attach same-format channel outlier telemetry onto metadata.upstream_signal
                // so CMS persists media_upstream_signals during ingest (neutral when sample_size < 5).
                if (items.length > 0) {
                    const metrics = computeChannelOutlierMetrics(
                        items.map((it) => ({
                            id: it.externalId,
                            views: Number(it.engagement?.views ?? 0),
                            durationSec: it.duration ?? undefined,
                            url: it.url,
                            publishedAt: it.publishedAt,
                        })),
                        undefined,
                    );
                    for (const it of items) {
                        const fmt = classifyComparableFormat({ durationSec: it.duration ?? undefined, url: it.url });
                        const mult = metrics.multipliers.get(it.externalId) ?? null;
                        const itemViews = it.engagement?.views ?? null;
                        if (it.metadata) {
                            it.metadata.upstream_signal = {
                                comparable_format: fmt,
                                sample_size: metrics.sampleSize,
                                channel_median_views: metrics.channelMedianViews,
                                item_views: itemViews,
                                outlier_multiplier: mult,
                                breakout_ratio: metrics.breakoutRatio,
                            };
                        }
                    }
                }
            }

            // Apply maxAgeHours filter
            let filteredItems = items;
            let skipped = missingVideoDetails;
            if (maxAgeHours && maxAgeHours > 0) {
                const cutoffTime = new Date();
                cutoffTime.setHours(cutoffTime.getHours() - maxAgeHours);
                
                filteredItems = items.filter(item => {
                    if (item.publishedAt) {
                        const publishedDate = new Date(item.publishedAt);
                        if (publishedDate >= cutoffTime) {
                            return true;
                        }
                    }
                    skipped++;
                    return false;
                });
                
                if (skipped > 0) {
                    logger.info('Filtered out old videos', { maxAgeHours, skipped, remaining: filteredItems.length });
                }
            }

            // Apply duration filter (min/max minutes)
            if (minDurationSec || maxDurationSec) {
                const beforeCount = filteredItems.length;
                filteredItems = filteredItems.filter(item => {
                    const dur = item.duration;
                    if (dur === undefined || dur === null) return true; // keep items without duration info
                    if (minDurationSec && dur < minDurationSec) return false;
                    if (maxDurationSec && dur > maxDurationSec) return false;
                    return true;
                });
                const durationSkipped = beforeCount - filteredItems.length;
                skipped += durationSkipped;
                if (durationSkipped > 0) {
                    logger.info('Filtered videos by duration', {
                        minDurationSec,
                        maxDurationSec,
                        skipped: durationSkipped,
                        remaining: filteredItems.length,
                    });
                }
            }

            // Apply hybrid initial backfill (2 newest + 3 top outliers) or maxResults cap
            if (isHybridInitial && maxResults > 0 && filteredItems.length > 0) {
                const picked = selectHybridInitialBackfill(
                    filteredItems.map((it) => ({
                        id: it.externalId,
                        views: it.engagement?.views,
                        durationSec: it.duration,
                        url: it.url,
                        publishedAt: it.publishedAt,
                        raw: it,
                    })),
                    {
                        maxResults,
                        newestCount: getNumber(rawSettings, ['initial_newest_count']) ?? 2,
                        outlierCount: getNumber(rawSettings, ['initial_outlier_count']) ?? 3,
                        minSampleSize: getNumber(rawSettings, ['outlier_min_sample_size']) ?? 5,
                        minMultiplier: getNumber(rawSettings, ['outlier_min_multiplier']) ?? 2.0,
                    },
                );
                filteredItems = picked.map((p) => p.raw);
            } else if (maxResults && maxResults > 0 && filteredItems.length > maxResults) {
                filteredItems = filteredItems.slice(0, maxResults);
            }

            const shouldContinue = shouldContinueYoutubePagination(nextCursor, filteredItems.length, maxResults, cursor);

            logger.info('YouTube videos fetched', {
                sourceId: config.id,
                totalItems: filteredItems.length,
                skippedItems: skipped,
                hasMore: shouldContinue,
            });

            return {
                items: filteredItems,
                cursor: nextCursor,
                hasMore: shouldContinue,
                metadata: {
                    totalFetched: filteredItems.length,
                    skipped: skipped,
                    errors: 0,
                },
            };
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const isKeyOrQuotaError =
                msg.includes('YOUTUBE_API_KEY') || msg.includes('YouTube quota exceeded');
            const fallbackChannelId =
                channelId ||
                config.url?.match(/UC[0-9A-Za-z_-]{22}/)?.[0];

            if (isKeyOrQuotaError && fallbackChannelId) {
                const meshEnv = await executeCapability<YouTubeChannelVideosInput, YouTubeChannelVideosOutput>({
                    capability: 'youtube.channel_videos',
                    input: { channelId: fallbackChannelId, limit: maxResults },
                    triggerSource: 'youtube_fetcher_fallback',
                });
                if (meshEnv.status === 'ok' && meshEnv.payload) {
                    let meshItems = normalizeYouTubeVideosToRawItems(meshEnv.payload, fallbackChannelId, meshEnv);
                    if (maxAgeHours && maxAgeHours > 0) {
                        const cutoffTime = new Date();
                        cutoffTime.setHours(cutoffTime.getHours() - maxAgeHours);
                        meshItems = meshItems.filter((item) => !item.publishedAt || new Date(item.publishedAt) >= cutoffTime);
                    }
                    if (maxResults > 0 && meshItems.length > maxResults) {
                        meshItems = meshItems.slice(0, maxResults);
                    }
                    logger.info('YouTube videos fetched via provider mesh fallback', {
                        sourceId: config.id,
                        channelId: fallbackChannelId,
                        adapterId: meshEnv.adapter_id,
                        totalItems: meshItems.length,
                    });
                    return {
                        items: meshItems,
                        cursor: undefined,
                        hasMore: false,
                        metadata: { totalFetched: meshItems.length, skipped: 0, errors: 0 },
                    };
                }
            }
            logger.error('Failed to fetch YouTube videos', error, { sourceId: config.id });
            throw error;
        }
    },
};
