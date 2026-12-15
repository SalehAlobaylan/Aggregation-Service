/**
 * Declarative External Provider Registry (adapted from monid-ai/monid defineProvider).
 *
 * Every Monid endpoint used in production MUST be pinned here with explicit
 * Zod input/output schemas, UsageModelKind, and pure-arithmetic cost estimation.
 */
import type { CapabilityAdapter, CapabilityName } from './types.js';
import {
    extractRedditPostsRaw,
    redditPostsOutputSchema,
    redditSubredditInputSchema,
    type RedditPostsOutput,
    type RedditSubredditInput,
} from './contracts/reddit.js';
import {
    extractTwitterTweetsRaw,
    twitterUserTweetsInputSchema,
    twitterUserTweetsOutputSchema,
    type TwitterUserTweetsInput,
    type TwitterUserTweetsOutput,
} from './contracts/twitter.js';
import {
    extractYouTubeTranscriptRaw,
    extractYouTubeVideosRaw,
    youtubeChannelVideosInputSchema,
    youtubeChannelVideosOutputSchema,
    youtubeCommentsInputSchema,
    youtubeCommentsOutputSchema,
    youtubeTranscriptInputSchema,
    youtubeTranscriptOutputSchema,
    type YouTubeChannelVideosInput,
    type YouTubeChannelVideosOutput,
} from './contracts/youtube.js';
import {
    extractTelegramPostsRaw,
    telegramChannelPostsInputSchema,
    telegramChannelPostsOutputSchema,
    type TelegramChannelPostsInput,
    type TelegramChannelPostsOutput,
} from './contracts/telegram.js';
import {
    extractSearchResultsRaw,
    webSearchInputSchema,
    webSearchOutputSchema,
} from './contracts/search.js';
import {
    spotifyPodcastEpisodesInputSchema,
    spotifyPodcastEpisodesOutputSchema,
    spotifyPodcastSearchInputSchema,
    spotifyPodcastSearchOutputSchema,
} from './contracts/spotify.js';
import {
    extractTikTokSearchRaw,
    instagramProfilePostsInputSchema,
    instagramProfilePostsOutputSchema,
    tiktokSearchInputSchema,
    tiktokSearchOutputSchema,
    tiktokTranscriptInputSchema,
    tiktokTranscriptOutputSchema,
} from './contracts/shortform.js';

export function defineCapabilityAdapter<TIn, TOut>(
    adapter: CapabilityAdapter<TIn, TOut>,
): CapabilityAdapter<TIn, TOut> {
    return Object.freeze(adapter);
}

const ADAPTERS: CapabilityAdapter<any, any>[] = [
    // ── Reddit ─────────────────────────────────────────────────────────────
    defineCapabilityAdapter<RedditSubredditInput, RedditPostsOutput>({
        id: 'monid:sft:/free/reddit/subreddit-posts',
        capability: 'reddit.subreddit_posts',
        tier: 1,
        provider: 'monid:sft',
        endpointSlug: '/free/reddit/subreddit-posts',
        usageModelKind: 'FREE',
        unitUsd: 0,
        inputSchema: redditSubredditInputSchema,
        outputSchema: redditPostsOutputSchema,
        estimateCostUsd: () => 0,
        countResults: (out) => out.posts.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'sft',
            endpoint: '/free/reddit/subreddit-posts',
            body: {
                subreddit: input.subreddit,
                sort: input.sortBy === 'rising' ? 'new' : input.sortBy,
                limit: Math.min(25, input.limit),
            },
            maxCost: 0,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractRedditPostsRaw,
    }),

    // ── X / Twitter (Tier 2 fallback behind Enrichment Tier 0) ─────────────
    defineCapabilityAdapter<TwitterUserTweetsInput, TwitterUserTweetsOutput>({
        id: 'monid:everyinfra:/twitter/user-tweets',
        capability: 'x.user_tweets',
        tier: 2,
        provider: 'monid:everyinfra',
        endpointSlug: '/twitter/user-tweets',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.00056,
        inputSchema: twitterUserTweetsInputSchema,
        outputSchema: twitterUserTweetsOutputSchema,
        estimateCostUsd: () => 0.00056,
        countResults: (out) => out.tweets.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'everyinfra',
            endpoint: '/twitter/user-tweets',
            queryParams: { username: input.handle, limit: input.limit },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractTwitterTweetsRaw,
    }),
    defineCapabilityAdapter<TwitterUserTweetsInput, TwitterUserTweetsOutput>({
        id: 'monid:search1api:/promo/search:x',
        capability: 'x.user_tweets',
        tier: 2,
        provider: 'monid:search1api',
        endpointSlug: '/promo/search',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.0005,
        inputSchema: twitterUserTweetsInputSchema,
        outputSchema: twitterUserTweetsOutputSchema,
        estimateCostUsd: () => 0.0005,
        countResults: (out) => out.tweets.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'search1api',
            endpoint: '/promo/search',
            body: {
                query: `from:${input.handle}`,
                search_service: 'x',
                max_results: input.limit,
            },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractTwitterTweetsRaw,
    }),

    // ── YouTube (Channel Videos, Transcripts, Comments) ────────────────────
    defineCapabilityAdapter<YouTubeChannelVideosInput, YouTubeChannelVideosOutput>({
        id: 'monid:sft:/free/youtube/channel-videos',
        capability: 'youtube.channel_videos',
        tier: 1,
        provider: 'monid:sft',
        endpointSlug: '/free/youtube/channel-videos',
        usageModelKind: 'FREE',
        unitUsd: 0,
        inputSchema: youtubeChannelVideosInputSchema,
        outputSchema: youtubeChannelVideosOutputSchema,
        estimateCostUsd: () => 0,
        countResults: (out) => out.videos.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'sft',
            endpoint: '/free/youtube/channel-videos',
            body: { channel: input.channelId, limit: Math.min(10, input.limit) },
            maxCost: 0,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractYouTubeVideosRaw,
    }),
    defineCapabilityAdapter<YouTubeChannelVideosInput, YouTubeChannelVideosOutput>({
        id: 'monid:crawl4ai:/youtube/channel',
        capability: 'youtube.channel_videos',
        tier: 2,
        provider: 'monid:crawl4ai',
        endpointSlug: '/youtube/channel',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.00014,
        inputSchema: youtubeChannelVideosInputSchema,
        outputSchema: youtubeChannelVideosOutputSchema,
        estimateCostUsd: () => 0.00014,
        countResults: (out) => out.videos.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'crawl4ai',
            endpoint: '/youtube/channel',
            queryParams: { channel_id: input.channelId, limit: input.limit },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractYouTubeVideosRaw,
    }),
    defineCapabilityAdapter({
        id: 'monid:sft:/free/youtube/transcript',
        capability: 'youtube.transcript',
        tier: 1,
        provider: 'monid:sft',
        endpointSlug: '/free/youtube/transcript',
        usageModelKind: 'FREE',
        unitUsd: 0,
        inputSchema: youtubeTranscriptInputSchema,
        outputSchema: youtubeTranscriptOutputSchema,
        estimateCostUsd: () => 0,
        countResults: (out) => out.segments.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'sft',
            endpoint: '/free/youtube/transcript',
            body: { video: input.videoId, ...(input.language ? { language: input.language } : {}) },
            maxCost: 0,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractYouTubeTranscriptRaw,
    }),
    defineCapabilityAdapter({
        id: 'monid:sft:/free/youtube/comments',
        capability: 'youtube.comments',
        tier: 1,
        provider: 'monid:sft',
        endpointSlug: '/free/youtube/comments',
        usageModelKind: 'FREE',
        unitUsd: 0,
        inputSchema: youtubeCommentsInputSchema,
        outputSchema: youtubeCommentsOutputSchema,
        estimateCostUsd: () => 0,
        countResults: (out) => out.comments.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'sft',
            endpoint: '/free/youtube/comments',
            queryParams: { video_id: input.videoId, limit: Math.min(20, input.limit) },
            maxCost: 0,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: (raw) => (raw && typeof raw === 'object' && 'data' in (raw as object) ? (raw as Record<string, unknown>).data : raw),
    }),
    defineCapabilityAdapter({
        id: 'monid:crawl4ai:/youtube/comments',
        capability: 'youtube.comments',
        tier: 2,
        provider: 'monid:crawl4ai',
        endpointSlug: '/youtube/comments',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.0001,
        inputSchema: youtubeCommentsInputSchema,
        outputSchema: youtubeCommentsOutputSchema,
        estimateCostUsd: () => 0.0001,
        countResults: (out) => out.comments.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'crawl4ai',
            endpoint: '/youtube/comments',
            queryParams: { video_id: input.videoId, limit: input.limit },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: (raw) => (raw && typeof raw === 'object' && 'data' in (raw as object) ? (raw as Record<string, unknown>).data : raw),
    }),

    // ── Telegram Public Channel Fallback ───────────────────────────────────
    defineCapabilityAdapter<TelegramChannelPostsInput, TelegramChannelPostsOutput>({
        id: 'monid:litescrape:/telegram/posts',
        capability: 'telegram.channel_posts',
        tier: 2,
        provider: 'monid:litescrape',
        endpointSlug: '/telegram/posts',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.00015,
        inputSchema: telegramChannelPostsInputSchema,
        outputSchema: telegramChannelPostsOutputSchema,
        estimateCostUsd: () => 0.00015,
        countResults: (out) => out.posts.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'litescrape',
            endpoint: '/telegram/posts',
            queryParams: { channel: input.channelUsername.replace(/^@/, ''), limit: input.limit },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractTelegramPostsRaw,
    }),

    // ── News / Web Search (ready for Plan 02) ──────────────────────────────
    defineCapabilityAdapter({
        id: 'monid:tinyfish:/free/search',
        capability: 'news.web_search',
        tier: 1,
        provider: 'monid:tinyfish',
        endpointSlug: '/free/search',
        usageModelKind: 'FREE',
        unitUsd: 0,
        inputSchema: webSearchInputSchema,
        outputSchema: webSearchOutputSchema,
        estimateCostUsd: () => 0,
        countResults: (out) => out.results.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'tinyfish',
            endpoint: '/free/search',
            queryParams: { query: input.query, max_results: input.maxResults },
            maxCost: 0,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractSearchResultsRaw,
    }),
    defineCapabilityAdapter({
        id: 'monid:litescrape:/google/news',
        capability: 'news.web_search',
        tier: 2,
        provider: 'monid:litescrape',
        endpointSlug: '/google/news',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.00015,
        inputSchema: webSearchInputSchema,
        outputSchema: webSearchOutputSchema,
        estimateCostUsd: () => 0.00015,
        countResults: (out) => out.results.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'litescrape',
            endpoint: '/google/news',
            queryParams: { q: input.query, ...(input.language ? { hl: input.language } : {}) },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractSearchResultsRaw,
    }),
    defineCapabilityAdapter({
        id: 'monid:search1api:/promo/news',
        capability: 'news.web_search',
        tier: 2,
        provider: 'monid:search1api',
        endpointSlug: '/promo/news',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.0005,
        inputSchema: webSearchInputSchema,
        outputSchema: webSearchOutputSchema,
        estimateCostUsd: () => 0.0005,
        countResults: (out) => out.results.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'search1api',
            endpoint: '/promo/news',
            body: { query: input.query, max_results: input.maxResults },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractSearchResultsRaw,
    }),

    // ── Spotify Podcasts (ready for Plan 02) ───────────────────────────────
    defineCapabilityAdapter({
        id: 'monid:scrapecreators:/spotify/search',
        capability: 'spotify.podcast_search',
        tier: 2,
        provider: 'monid:scrapecreators',
        endpointSlug: '/spotify/search',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.0019,
        inputSchema: spotifyPodcastSearchInputSchema,
        outputSchema: spotifyPodcastSearchOutputSchema,
        estimateCostUsd: () => 0.0019,
        countResults: (out) => out.shows.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'scrapecreators',
            endpoint: '/spotify/search',
            queryParams: { query: input.query, type: 'show', limit: input.limit },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: (raw) => (raw && typeof raw === 'object' && 'data' in (raw as object) ? (raw as Record<string, unknown>).data : raw),
    }),
    defineCapabilityAdapter({
        id: 'monid:scrapecreators:/spotify/podcast-episodes',
        capability: 'spotify.podcast_episodes',
        tier: 2,
        provider: 'monid:scrapecreators',
        endpointSlug: '/spotify/podcast-episodes',
        usageModelKind: 'PER_CALL',
        unitUsd: 0.0019,
        inputSchema: spotifyPodcastEpisodesInputSchema,
        outputSchema: spotifyPodcastEpisodesOutputSchema,
        estimateCostUsd: () => 0.0019,
        countResults: (out) => out.episodes.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'scrapecreators',
            endpoint: '/spotify/podcast-episodes',
            queryParams: { show_id: input.showId, limit: input.limit },
            maxCost: ctx.maxCostUsd,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: (raw) => (raw && typeof raw === 'object' && 'data' in (raw as object) ? (raw as Record<string, unknown>).data : raw),
    }),

    // ── Short-Form Bridge / Pulse (non-Pods; ready for Plans 02/05) ────────
    defineCapabilityAdapter({
        id: 'monid:sft:/free/tiktok/search',
        capability: 'tiktok.search',
        tier: 1,
        provider: 'monid:sft',
        endpointSlug: '/free/tiktok/search',
        usageModelKind: 'FREE',
        unitUsd: 0,
        inputSchema: tiktokSearchInputSchema,
        outputSchema: tiktokSearchOutputSchema,
        estimateCostUsd: () => 0,
        countResults: (out) => out.videos.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'sft',
            endpoint: '/free/tiktok/search',
            body: { query: input.query, limit: Math.min(20, input.limit) },
            maxCost: 0,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: extractTikTokSearchRaw,
    }),
    defineCapabilityAdapter({
        id: 'monid:sft:/free/tiktok/transcript',
        capability: 'tiktok.transcript',
        tier: 1,
        provider: 'monid:sft',
        endpointSlug: '/free/tiktok/transcript',
        usageModelKind: 'FREE',
        unitUsd: 0,
        inputSchema: tiktokTranscriptInputSchema,
        outputSchema: tiktokTranscriptOutputSchema,
        estimateCostUsd: () => 0,
        countResults: (out) => (out.text.trim().length > 0 ? 1 : 0),
        toMonidRequest: (input, ctx) => ({
            provider: 'sft',
            endpoint: '/free/tiktok/transcript',
            body: { video: input.url },
            maxCost: 0,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: (raw) => {
            if (!raw || typeof raw !== 'object') return raw;
            const obj = raw as Record<string, unknown>;
            return obj.output ?? obj.data ?? raw;
        },
    }),
    defineCapabilityAdapter({
        id: 'monid:sft:/free/instagram/posts',
        capability: 'instagram.profile_posts',
        tier: 1,
        provider: 'monid:sft',
        endpointSlug: '/free/instagram/posts',
        usageModelKind: 'FREE',
        unitUsd: 0,
        inputSchema: instagramProfilePostsInputSchema,
        outputSchema: instagramProfilePostsOutputSchema,
        estimateCostUsd: () => 0,
        countResults: (out) => out.posts.length,
        toMonidRequest: (input, ctx) => ({
            provider: 'sft',
            endpoint: '/free/instagram/posts',
            queryParams: { username: input.handle.replace(/^@/, ''), limit: input.limit },
            maxCost: 0,
            tag: `wahb:${ctx.tenantId}:${ctx.capability}`,
        }),
        extractRawData: (raw) => (raw && typeof raw === 'object' && 'data' in (raw as object) ? (raw as Record<string, unknown>).data : raw),
    }),
];

export function getAdaptersForCapability<TIn = unknown, TOut = unknown>(
    capability: CapabilityName,
): CapabilityAdapter<TIn, TOut>[] {
    return ADAPTERS
        .filter((a) => a.capability === capability)
        .sort((a, b) => a.tier - b.tier) as CapabilityAdapter<TIn, TOut>[];
}

export function listAllRegisteredAdapters(): readonly CapabilityAdapter<any, any>[] {
    return ADAPTERS;
}
