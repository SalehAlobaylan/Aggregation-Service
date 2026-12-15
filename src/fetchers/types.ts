/**
 * Fetcher types and interfaces
 */
import type { SourceType } from '../queues/schemas.js';

/**
 * Raw item fetched from a source
 */
export interface RawFetchedItem {
    externalId: string;
    sourceType: SourceType;
    url: string;
    title: string;
    content?: string;
    excerpt?: string;
    author?: string;
    publishedAt?: string;
    thumbnailUrl?: string;
    duration?: number;
    engagement?: EngagementMetrics;
    metadata: Record<string, unknown>;
    fetchedAt: string;
}

/**
 * Engagement metrics for social content
 */
export interface EngagementMetrics {
    likes?: number;
    shares?: number;
    comments?: number;
    views?: number;
    score?: number;
}

/**
 * Fetch result from a source
 */
export interface FetchResult {
    items: RawFetchedItem[];
    cursor?: string;           // For pagination
    hasMore: boolean;
    metadata: {
        totalFetched: number;
        skipped: number;
        errors: number;
		/** Returned rows do not cover the complete provider page. */
		truncated?: boolean;
		/** No provider observation occurred (for example local rate limiting). */
		unavailable?: boolean;
        /** Human-readable failure reason when a fetch yields nothing (surfaced in UI). */
        reason?: string;
    };
}

/**
 * Source configuration for fetching
 */
export interface SourceConfig {
    id: string;
    type: SourceType;
    name: string;
    url: string;                    // Feed URL, channel ID, etc.
    enabled: boolean;
    pollIntervalMs: number;         // How often to poll
    settings: Record<string, unknown>;
}

/**
 * Fetcher interface - all fetchers must implement this
 */
export interface Fetcher {
    sourceType: SourceType;
    fetch(config: SourceConfig, cursor?: string, signal?: AbortSignal): Promise<FetchResult>;
}

export type PullModeOverride = 'auto' | 'monid' | 'native' | 'official';

/**
 * YouTube-specific config
 */
export interface YouTubeSourceConfig extends SourceConfig {
    type: 'YOUTUBE';
    settings: {
        channelId?: string;
        playlistId?: string;
        searchQuery?: string;
        maxResults?: number;
        pull_mode?: PullModeOverride;
    };
}

/**
 * Telegram-specific media kinds supported by ingestion
 */
export type TelegramMediaType = 'audio' | 'voice' | 'video' | 'photo' | 'text';

/**
 * Telegram message locator used by media worker download step
 */
export interface TelegramDownloadRef {
    channelUsername: string;
    channelId?: string;
    messageId: number;
    mediaKind: TelegramMediaType;
    fileName?: string;
    mimeType?: string;
}

/**
 * Telegram-specific config
 */
export interface TelegramSourceConfig extends SourceConfig {
    type: 'TELEGRAM';
    settings: {
        channelUsername?: string;
        minDurationSec?: number;
        maxDurationSec?: number;
        mediaTypes?: TelegramMediaType[];
        maxResults?: number;
        /** Only fetch messages newer than this many hours. Break iteration when exceeded. */
        maxAgeHours?: number;
        /** Minimum character count for text posts to be ingested (default 20). */
        minTextLength?: number;
        pull_mode?: PullModeOverride;
    };
}

/**
 * Reddit-specific config
 */
export interface RedditSourceConfig extends SourceConfig {
    type: 'REDDIT';
    settings: {
        subreddit: string;
        sortBy?: 'hot' | 'new' | 'top' | 'rising';
        sort?: 'hot' | 'new' | 'top' | 'rising';
        minScore?: number;
        min_score?: number;
        limit?: number;
        mode?: 'auto' | 'oauth' | 'monid';
        pull_mode?: PullModeOverride;
    };
}

/**
 * Twitter-specific config
 */
export interface TwitterSourceConfig extends SourceConfig {
    type: 'TWITTER';
    settings: {
        searchQuery?: string;
        userId?: string;
        username?: string;          // handle, if not derivable from url
        mode?: 'api' | 'scrape';
        pull_mode?: PullModeOverride;
        minEngagement?: number;
        skipRetweets?: boolean;
        skipReplies?: boolean;
    };
}

/**
 * Manual/Upload source config
 */
export interface ManualPayload {
    externalId?: string;
    contentType: 'ARTICLE' | 'VIDEO' | 'PODCAST' | 'TWEET' | 'COMMENT';
    title: string;
    bodyText?: string;
    excerpt?: string;
    author?: string;
    originalUrl?: string;
    mediaUrl?: string;
    thumbnailUrl?: string;
    durationSec?: number;
    publishedAt?: string;
    sourceName?: string;
    sourceFeedUrl?: string;
    topicTags?: string[];
    idempotencyKey?: string;
    mediaReady?: boolean;
    metadata?: Record<string, unknown>;
}

export interface ManualSourceConfig extends SourceConfig {
    type: 'UPLOAD' | 'MANUAL';
    settings: {
        payload?: ManualPayload;
    };
}

/**
 * iTunes podcast discovery config
 */
export interface ItunesDiscoverySourceConfig extends SourceConfig {
    type: 'PODCAST_DISCOVERY';
    settings: {
        searchTerm?: string;
        term?: string;
        category?: string;
        limit?: number;
        country?: string;
    };
}

/**
 * Website scraper source config
 */
export interface WebsiteSourceConfig extends SourceConfig {
    type: 'WEBSITE';
    settings: {
        // Optional override URL (if different from config.url)
        url?: string;
        selectors?: {
            // Container selector for repeated items
            item?: string;
            // Selector inside item for article link
            link?: string;
            // Optional selectors for extracted fields
            title?: string;
            excerpt?: string;
            author?: string;
            date?: string;
        };
        maxItems?: number;
    };
}
