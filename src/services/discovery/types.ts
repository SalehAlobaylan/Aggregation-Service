import type { DiscoveryProfileInput } from '../../queues/schemas.js';

export type { DiscoveryProfileInput };

export type DiscoveryVia =
    | 'tavily'
    | 'crawl'
    | 'itunes'
    | 'youtube-search'
    | 'youtube-import'
    | 'monid-search'
    | 'spotify'
    | 'reddit-graph'
    | 'short-form-bridge'
    | 'short-form-radar';

export interface SiteCandidate {
    siteUrl: string;
    title?: string;
    via: DiscoveryVia;
}

export interface SampleItem {
    title: string;
    url?: string;
    published_at?: string | null;
}

export interface FeedHealth {
    items_count: number;
    last_item_at: string | null;
    parse_ok: boolean;
    // Media channel signals (YouTube keyword candidates) surfaced on the card.
    subscribers?: number;
    image?: string;
    bio?: string;
    // Audio-first detection (YouTube): is the channel talk-driven (works as audio)
    // vs visual-first (Music/Gaming/Sports). category = dominant sampled category.
    audio_first?: boolean;
    category?: string;
    duration_sec?: number;
    // YouTube tagged the source as a podcast (or it was found via podcast-intent
    // search / a pasted podcast lockup) — drives the card's "Podcast" badge.
    is_podcast?: boolean;
    episode_count?: number;
    // Plan 02 outlier momentum & cross-platform acquirability signals.
    outlier_hit_rate?: number;
    breakout_ratio?: number;
    outlier_sample_size?: number;
    channel_median_views?: number;
    playback_acquirable?: boolean;
    spotify_show_id?: string;
    bridge_provenance?: Record<string, unknown>;
    // Short-Form Creator Radar audit metadata.
    worthiness_score?: number;
    survival_yield?: number;
    dominant_format?: string;
    recommended_mode?: string;
    topic_fit_score?: number;
    audited_posts?: number;
    surviving_posts?: number;
    median_duration_sec?: number;
    has_series_pattern?: boolean;
}

export interface SuggestionCandidate {
    name: string;
    type: 'RSS' | 'PODCAST' | 'YOUTUBE' | 'REDDIT' | 'TIKTOK' | 'INSTAGRAM';
    feedUrl: string;
    siteUrl?: string;
    imageUrl?: string;
    language?: string;
    canonicalKey: string;
    confidence: number;
    health: FeedHealth;
    sampleItems: SampleItem[];
    discoveredVia: DiscoveryVia;
    outlierHitRate?: number;
    breakoutRatio?: number;
    outlierSampleSize?: number;
    bridgeProvenance?: Record<string, unknown>;
}
