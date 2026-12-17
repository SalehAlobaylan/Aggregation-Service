/**
 * Plan 01 — External Provider Mesh types & canonical envelopes.
 */
import type { z } from 'zod';

export type CapabilityName =
    | 'youtube.channel_videos'
    | 'youtube.video'
    | 'youtube.transcript'
    | 'youtube.comments'
    | 'spotify.podcast_search'
    | 'spotify.podcast_episodes'
    | 'x.user_tweets'
    | 'x.search'
    | 'reddit.subreddit_posts'
    | 'reddit.post_comments'
    | 'reddit.search'
    | 'telegram.channel_posts'
    | 'news.web_search'
    | 'web.extract'
    | 'tiktok.search'
    | 'tiktok.transcript'
    | 'tiktok.comments'
    | 'tiktok.profile_videos'
    | 'instagram.profile_posts'
    | 'instagram.reels'
    | 'instagram.reel_transcript'
    | 'instagram.audio_reels';

export type CapabilityStatus =
    | 'ok'
    | 'empty'
    | 'provider_error'
    | 'rate_limited'
    | 'schema_drift'
    | 'budget_blocked'
    | 'transport_error';

export type UsageModelKind = 'FREE' | 'PER_CALL' | 'PER_UNIT' | 'COMPOSITE';

export type CapabilityTier = 0 | 1 | 2 | 3;

export interface CapabilityEnvelope<T> {
    capability: CapabilityName;
    tier_used: CapabilityTier;
    adapter_id: string;
    status: CapabilityStatus;
    provider_http_status: number | null;
    latency_ms: number;
    cached: boolean;
    usage_model_kind: UsageModelKind;
    settled_cost_usd: string | null;
    settled_zero_reason: string | null;
    retriable: boolean;
    result_count: number;
    payload: T | null;
    error_code?: string;
}

export interface ExternalProviderPolicy {
    tenant_id: string;
    capability: CapabilityName;
    tier0_enabled: boolean;
    tier1_free_enabled: boolean;
    tier2_paid_enabled: boolean;
    tier3_official_enabled: boolean;
    pinned_adapters: string[];
    max_cost_per_call_usd: string;
    daily_free_soft_cap: number;
    raw_cache_ttl_sec: number;
    breaker_fail_threshold: number;
    breaker_cooldown_sec: number;
    version: number;
}

export interface ExternalDataAllowance {
    allowed: boolean;
    reason?: string;
    cap_usd?: number | null;
    spend_usd?: number;
    remaining_usd?: number | null;
}

export interface ExternalProviderPolicySnapshot {
    tenant_id: string;
    schema_ready: boolean;
    policies: Map<CapabilityName, ExternalProviderPolicy>;
    allowance: ExternalDataAllowance;
    fetched_at_ms: number;
}

export interface MonidRunRequest {
    provider: string;
    endpoint: string;
    body?: Record<string, unknown>;
    queryParams?: Record<string, unknown>;
    pathParams?: Record<string, unknown>;
    maxCost?: number;
    tag: string;
}

export interface MonidRawResponse {
    httpStatus: number;
    body: unknown;
    blocked?: boolean;
    costUsd?: number | null;
    latencyMs: number;
}

export interface AdapterExecuteContext {
    tenantId: string;
    capability: CapabilityName;
    maxCostUsd: number;
    signal?: AbortSignal;
    monidTransport: (req: MonidRunRequest, signal?: AbortSignal) => Promise<MonidRawResponse>;
}

export interface CapabilityAdapter<TIn = unknown, TOut = unknown> {
    id: string;
    capability: CapabilityName;
    tier: CapabilityTier;
    provider: string;          // e.g. "monid:sft", "monid:litescrape"
    endpointSlug: string;      // e.g. "/free/reddit/subreddit-posts"
    usageModelKind: UsageModelKind;
    unitUsd: number;
    inputSchema: z.ZodType<TIn>;
    outputSchema: z.ZodType<TOut>;
    estimateCostUsd(input: TIn): number;
    countResults(output: TOut): number;
    toMonidRequest(input: TIn, ctx: AdapterExecuteContext): MonidRunRequest;
    extractRawData(rawBody: unknown): unknown;
}
