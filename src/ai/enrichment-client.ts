/**
 * Enrichment-Service HTTP client.
 *
 * Owns text-intelligence calls (embedding, future: translate/summarize/related
 * if Aggregation ever needs them — today it doesn't). Audio + image processing
 * calls (transcribe, image embed) live in media-client.ts after the
 * Media-Service split.
 *
 * Aggregation passes content_id to every call; Enrichment writes back
 * embeddings + topic_tags to CMS via its /internal/* API.
 */
import { sourceProviderOperation } from '../services/source-provider-io.js';
import { config } from '../config/index.js';
import type { ContentStageCorrelation } from '../queues/schemas.js';
import { logger } from '../observability/logger.js';

// The client deadline must exceed Enrichment's bounded 60-second server
// deadline so a valid writeback is not misclassified as a local timeout.
const EMBED_TIMEOUT_MS = 75_000;
const CHAPTERS_TIMEOUT_MS = 90_000;

/** Strip any trailing slash so we never produce `//v1/...` URLs. */
function baseUrl(): string {
    return config.enrichmentBaseUrl.replace(/\/+$/, '');
}

function requestSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
}

function authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (config.enrichmentServiceToken) {
        headers.Authorization = `Bearer ${config.enrichmentServiceToken}`;
    }
    return headers;
}

function tracingHeaders(requestId?: string): Record<string, string> {
    return requestId ? { 'X-Request-ID': requestId } : {};
}

export interface AISpendContext {
    economics_attribution_ref?: string;
    tenant_id: string;
    trigger_source: string;
    system_run_id?: string;
    override_id?: string;
}

export interface EmbedResult {
    /** Qwen3 dense text embedding vector (1024 dimensions in the current Wahb stack). */
    embedding: number[];
    /**
     * Whether Enrichment persisted the vector to CMS. `not_attempted` when no
     * content_id was supplied (stateless mode). The AI worker gates READY on
     * this so content is never published without its embedding.
     */
    writeBackStatus: 'not_attempted' | 'ok' | 'failed';
    writeBackError?: string;
    /** When extractTags was requested and the LLM succeeded. */
    tags?: string[];
    entities?: {
        people?: string[];
        organizations?: string[];
        locations?: string[];
    };
}

interface EnrichmentErrorPayload {
    error?: string;
    error_code?: string;
    retryable?: boolean;
    retry_after_seconds?: number;
}

export class EnrichmentRequestError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly retryable: boolean,
        readonly retryAfterSeconds?: number,
        readonly errorCode?: string,
    ) {
        super(message);
        this.name = 'EnrichmentRequestError';
    }
}

export function isRetryableEnrichmentError(error: unknown): boolean {
    return error instanceof EnrichmentRequestError && error.retryable;
}

export interface ChapterWindowPayload {
    index: number;
    start_sec: number;
    text: string;
}

export interface GeneratedChapterPlan {
    start_index: number;
    end_index?: number | null;
    title: string;
    summary?: string | null;
    context_label?: string | null;
    confidence?: number;
    boundary_reason?: string | null;
    standalone_score?: number;
    contains_sponsor_or_intro?: boolean;
    needs_review_reason?: string | null;
    hook_score?: number | null;
    hook_type?: 'result_first' | 'question' | 'story' | 'contrarian' | 'insight' | 'transition_weak' | null;
    hook_payoff_sec?: number | null;
}

export interface CommentAnchorPayload {
    timestamp_ms: number;
    like_weight: number;
    cluster_count: number;
    excerpt_clean: string;
}

export interface HeatmapPeakPayload {
    start_sec: number;
    end_sec: number;
    value: number;
}

export async function generateChaptersViaEnrichment(
    windows: ChapterWindowPayload[],
    opts: {
        spendContext?: AISpendContext;
        requestId?: string;
        language?: string | null;
        maxChapters?: number;
        minSec?: number;
        maxSec?: number;
        providerChapters?: { start: number; end?: number; title: string; source: string }[];
        commentAnchors?: CommentAnchorPayload[];
        heatmapPeaks?: HeatmapPeakPayload[];
        signal?: AbortSignal;
    } = {},
): Promise<GeneratedChapterPlan[]> {
    const response = await fetch(`${baseUrl()}/v1/chapters/generate`, {
        method: 'POST',
        body: JSON.stringify({
            windows,
            spend_context: opts.spendContext,
            mode: opts.maxChapters ? 'count' : 'auto',
            target_count: opts.maxChapters,
            min_sec: opts.minSec,
            max_sec: opts.maxSec,
            with_summary: true,
            language: opts.language,
            provider_chapters: opts.providerChapters,
            ...(opts.commentAnchors && opts.commentAnchors.length > 0 ? { comment_anchors: opts.commentAnchors.slice(0, 15) } : {}),
            ...(opts.heatmapPeaks && opts.heatmapPeaks.length > 0 ? { heatmap_peaks: opts.heatmapPeaks.slice(0, 15) } : {}),
        }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: requestSignal(opts.signal, CHAPTERS_TIMEOUT_MS),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        let payload: EnrichmentErrorPayload = {};
        try { payload = JSON.parse(errorText) as EnrichmentErrorPayload; } catch { /* bounded error */ }
        throw new EnrichmentRequestError(
            `Chapter planning declined: ${payload.error ?? response.statusText}`,
            response.status, payload.retryable ?? response.status >= 500,
            payload.retry_after_seconds, payload.error_code,
        );
    }

    const result = (await response.json()) as { chapters?: GeneratedChapterPlan[] };
    return result.chapters ?? [];
}

/**
 * Generate a text embedding via Enrichment-Service.
 *
 * If `contentItemId` is supplied, Enrichment writes the vector (and tags, if
 * requested) to CMS itself. Returns the vector to callers regardless — useful
 * for nearest-neighbor lookups before persistence completes.
 *
 * Set `extractTags: true` to also pull topic tags + named entities via LLM.
 * Costs an additional LLM call; enable only for long-form content types
 * (ARTICLE/VIDEO/PODCAST) where the tags are worth the cost.
 */
export async function generateEmbeddingViaEnrichment(
    text: string,
    contentItemId?: string,
    opts: {
        spendContext?: AISpendContext;
        requestId?: string;
        extractTags?: boolean;
        signal?: AbortSignal;
        pipelineRepair?: {
            repair_id: string;
            attempt_id: string;
            claim_token: string;
            fence_token: string;
            expected_item_version: string;
            input_digest: string;
        };
		lane?: 'news' | 'pods';
		contentStage?: ContentStageCorrelation;
    } = {},
): Promise<EmbedResult> {
    const body: {
        texts: string[];
        spend_context?: AISpendContext;
        content_ids?: string[];
        extract_tags?: boolean;
        pipeline_repair?: NonNullable<typeof opts.pipelineRepair>;
		lane?: 'news' | 'pods';
		content_stage?: ContentStageCorrelation;
    } = { texts: [text] };
    body.spend_context = opts.spendContext;
    if (contentItemId) body.content_ids = [contentItemId];
    if (opts.extractTags) body.extract_tags = true;
    if (opts.pipelineRepair) body.pipeline_repair = opts.pipelineRepair;
	if (opts.lane) body.lane = opts.lane;
	if (opts.contentStage) body.content_stage = opts.contentStage;

    let response: Response;
    try {
        response = await fetch(`${baseUrl()}/v1/embed`, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: {
                'Content-Type': 'application/json',
                ...authHeaders(),
                ...tracingHeaders(opts.requestId),
            },
            signal: requestSignal(opts.signal, EMBED_TIMEOUT_MS),
        });
    } catch (error) {
        // A worker shutdown is a real cancellation and must not turn into a
        // retryable provider failure. Other abort/network failures are
        // explicitly unknown-effect: Enrichment may still have finished its
        // CMS writeback after the client stopped waiting.
        if (opts.signal?.aborted) throw error;
        throw new EnrichmentRequestError(
            `Enrichment /v1/embed request did not complete: ${error instanceof Error ? error.message : String(error)}`,
            504,
            true,
            10,
            'UPSTREAM_TIMEOUT_OR_NETWORK',
        );
    }

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        let payload: EnrichmentErrorPayload = {};
        try {
            payload = JSON.parse(errorText) as EnrichmentErrorPayload;
        } catch {
            // Preserve the raw response below when upstream did not return JSON.
        }
        const retryable = payload.retryable === true || response.status === 429 || response.status >= 500;
        const retryAfterHeader = Number(response.headers?.get?.('retry-after'));
        const retryAfterSeconds = payload.retry_after_seconds
            ?? (Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : undefined);
        throw new EnrichmentRequestError(
            `Enrichment /v1/embed failed: ${response.status} ${response.statusText} - ${payload.error ?? errorText}`,
            response.status,
            retryable,
            retryAfterSeconds,
            payload.error_code,
        );
    }

    const result = (await response.json()) as {
        embeddings: number[][];
        dimensions?: number;
        write_back_status?: 'not_attempted' | 'ok' | 'failed';
        write_back_error?: string | null;
        tags?: string[] | null;
        entities?: EmbedResult['entities'] | null;
    };

    if (!result.embeddings || result.embeddings.length === 0) {
        throw new Error('Enrichment /v1/embed returned no embeddings');
    }

    // Surface silent CMS write-back failures. We still return the vector
    // (it's valid) — caller decides whether to fail the job, retry, etc.
    if (contentItemId && result.write_back_status === 'failed') {
        logger.warn('Enrichment embedding write-back did not complete', {
            contentItemId,
            writeBackError: result.write_back_error,
        });
    }

    return {
        embedding: result.embeddings[0],
        writeBackStatus: result.write_back_status ?? 'not_attempted',
        writeBackError: result.write_back_error ?? undefined,
        tags: result.tags ?? undefined,
        entities: result.entities ?? undefined,
    };
}

export async function generateMetadataViaEnrichment(
	text: string,
	contentItemId: string,
	opts: { spendContext?: AISpendContext; requestId?: string; contentStage: ContentStageCorrelation; signal?: AbortSignal },
): Promise<{ writeBackStatus: string; writeBackError?: string }> {
	const response = await fetch(`${baseUrl()}/v1/summarize`, {
		method: 'POST',
		body: JSON.stringify({ spend_context: opts.spendContext, text: text.slice(0, 12_000), max_length: 200, style: 'brief', content_id: contentItemId, content_stage: opts.contentStage }),
		headers: { 'Content-Type': 'application/json', ...authHeaders(), ...tracingHeaders(opts.requestId) },
		signal: requestSignal(opts.signal, EMBED_TIMEOUT_MS),
	});
	if (!response.ok) {
		const errorText = await response.text().catch(() => '');
		const retryAfterHeader = Number(response.headers?.get?.('retry-after'));
		throw new EnrichmentRequestError(
			`Enrichment /v1/summarize failed: ${response.status} ${response.statusText} - ${errorText}`,
			response.status,
			response.status === 429 || response.status >= 500,
			Number.isFinite(retryAfterHeader) && retryAfterHeader > 0 ? retryAfterHeader : undefined,
		);
	}
	const result = await response.json() as { write_back_status?: string; write_back_error?: string | null };
	return { writeBackStatus: result.write_back_status ?? 'not_attempted', writeBackError: result.write_back_error ?? undefined };
}

export interface TelegramChannelInfo {
    username: string;
    exists: boolean;
    title: string | null;
    subscribers: number;
    posts: { text: string; datetime: string | null; views: string | null }[];
    forwarded: string[];
    mentioned: string[];
}

const TELEGRAM_TIMEOUT_MS = 40_000;

/**
 * Scrape a Telegram channel's public preview (t.me/s/<username>) via Enrichment.
 * Stealth web extraction is Enrichment's boundary; Aggregation only orchestrates
 * the forward-graph. Returns exists:false for private/missing channels.
 */
export async function fetchTelegramChannel(
    username: string,
    requestId?: string,
): Promise<TelegramChannelInfo> {
    const response = await fetch(`${baseUrl()}/v1/extract/telegram`, {
        method: 'POST',
        body: JSON.stringify({ username }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/telegram failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }

    return (await response.json()) as TelegramChannelInfo;
}

export interface TwitterPostInfo {
    id: string;
    text: string;
    created_at: string | null;
    url: string | null;
    likes: number;
    retweets: number;
    replies: number;
    is_retweet: boolean;
    is_reply: boolean;
}

export interface TwitterProfileInfo {
    username: string;
    exists: boolean;
    rate_limited?: boolean;
    name: string | null;
    followers: number;
    verified: boolean;
    image_url: string | null;
    description: string;
    posts: TwitterPostInfo[];
    retweeted: string[];
    quoted: string[];
    mentioned: string[];
}

/**
 * Scrape an X profile's public syndication timeline via Enrichment. Stealth
 * extraction is Enrichment's boundary; Aggregation orchestrates the
 * interaction-graph + ingestion. Returns exists:false on missing/throttled.
 */
export async function fetchTwitterProfile(
    username: string,
    requestId?: string,
): Promise<TwitterProfileInfo> {
    const response = await sourceProviderOperation(() => fetch(`${baseUrl()}/v1/extract/twitter`, {
        method: 'POST',
        body: JSON.stringify({ username }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    }));

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/twitter failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }

    return (await response.json()) as TwitterProfileInfo;
}

export interface TwitterRecAccount {
    username: string;
    name: string | null;
    followers: number;
    friends: number;
    statuses: number;
    listed: number;
    verified: boolean;
    is_protected: boolean;
    description: string;
    url: string | null;
    image_url: string | null;
    created_at: string | null;
    user_id: string | null;
}

export interface TwitterRecommendationsResult {
    seed: string;
    exists: boolean;
    rate_limited?: boolean;
    recommendations: TwitterRecAccount[];
}

/**
 * Fetch X's "who to follow" / قد يعجبك recommendations for a seed account via
 * Enrichment (guest-accessible REST — no login, no account-ban risk). Seed-
 * relative: feeding a trusted source returns accounts X considers similar, the
 * Source Intelligence relatedness signal. Each recommendation carries inline
 * validation fields (followers/desc/statuses) — no profile re-fetch needed.
 */
export async function fetchTwitterRecommendations(
    seed: string,
    opts: { limit?: number; requestId?: string } = {},
): Promise<TwitterRecommendationsResult> {
    const response = await fetch(`${baseUrl()}/v1/extract/twitter/recommendations`, {
        method: 'POST',
        body: JSON.stringify({ seed, limit: opts.limit ?? 40 }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/twitter/recommendations failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }

    return (await response.json()) as TwitterRecommendationsResult;
}

export interface YouTubeVideoInfo {
    video_id: string;
    title: string;
}

export interface YouTubeChannelInfo {
    channel: string;
    exists: boolean;
    channel_id: string | null;
    title: string | null;
    subscribers: number;
    description: string;
    image_url: string | null;
    videos: YouTubeVideoInfo[];
    category: string | null;
    audio_first: boolean;
    top_duration_sec: number;
}

export interface YouTubeRelatedChannel {
    channel_id: string;
    name: string | null;
    via: string;
}

export interface YouTubeRelatedResult {
    channel: string;
    exists: boolean;
    related: YouTubeRelatedChannel[];
}

/**
 * Read a YouTube channel via Enrichment's guest InnerTube reader (no API key, no
 * quota). Stealth/extraction is Enrichment's boundary; Aggregation orchestrates
 * the media graph. Returns exists:false on missing/throttled (graceful).
 */
export async function fetchYouTubeChannel(
    channel: string,
    requestId?: string,
): Promise<YouTubeChannelInfo> {
    const response = await fetch(`${baseUrl()}/v1/extract/youtube`, {
        method: 'POST',
        body: JSON.stringify({ channel }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/youtube failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }
    return (await response.json()) as YouTubeChannelInfo;
}

/**
 * Channels in a seed channel's watch-next graph (the YouTube relatedness signal).
 */
export async function fetchYouTubeRelated(
    channel: string,
    requestId?: string,
): Promise<YouTubeRelatedResult> {
    const response = await fetch(`${baseUrl()}/v1/extract/youtube/related`, {
        method: 'POST',
        body: JSON.stringify({ channel }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/youtube/related failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }
    return (await response.json()) as YouTubeRelatedResult;
}

export interface YouTubeSearchChannel {
    channel_id: string;
    title: string | null;
    subscribers: number;
}

/**
 * Topic/keyword YouTube channel search via Enrichment's guest InnerTube — the
 * YouTube analog of the iTunes podcast keyword net (no API key, no quota).
 */
export async function searchYouTubeChannels(
    query: string,
    opts: { limit?: number; requestId?: string } = {},
): Promise<YouTubeSearchChannel[]> {
    const response = await fetch(`${baseUrl()}/v1/extract/youtube/search`, {
        method: 'POST',
        body: JSON.stringify({ query, limit: opts.limit ?? 15 }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/youtube/search failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }
    const data = (await response.json()) as { channels: YouTubeSearchChannel[] };
    return data.channels ?? [];
}

export interface ExtractedChannel {
    channel_id: string;
    title: string | null;
    handle: string | null;
    is_podcast: boolean;
    episode_count: number;
    subscribers: number;
    mention_count: number;
}

/**
 * Podcast-intent YouTube search via Enrichment's guest InnerTube. Unlike the
 * channels-only `searchYouTubeChannels`, this parses YouTube's podcast shelves +
 * video owners for a "بودكاست <topic>" query, so the famous podcast networks
 * (إذاعة ثمانية / Mics مايكس …) actually surface. No API key, no quota.
 */
export async function searchYouTubePodcasts(
    query: string,
    opts: { limit?: number; requestId?: string } = {},
): Promise<ExtractedChannel[]> {
    const response = await fetch(`${baseUrl()}/v1/extract/youtube/podcast-search`, {
        method: 'POST',
        body: JSON.stringify({ query, limit: opts.limit ?? 15 }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/youtube/podcast-search failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }
    const data = (await response.json()) as { channels: ExtractedChannel[] };
    return data.channels ?? [];
}

/**
 * Parse a pasted youtubei/v1 response (e.g. an admin's personalized home feed)
 * into the distinct channels it references — the manual seed path. Stateless;
 * the admin stays the authenticated session, we store no credentials.
 */
export async function parseYouTubeFeed(
    raw: unknown,
    requestId?: string,
): Promise<ExtractedChannel[]> {
    const response = await fetch(`${baseUrl()}/v1/extract/youtube/parse-feed`, {
        method: 'POST',
        body: JSON.stringify({ raw }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/youtube/parse-feed failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }
    const data = (await response.json()) as { channels: ExtractedChannel[] };
    return data.channels ?? [];
}

/**
 * Resolve pasted YouTube references (a @handle, channel URL, /channel/UC… URL,
 * raw UC… id, or any video / share / shorts link) into the channels behind them
 * via guest InnerTube (no auth, no quota). The low-friction seed path — each line
 * is two taps off YouTube's Share button instead of a 1 MB DevTools JSON paste.
 */
export async function resolveYouTubeLinks(
    inputs: string[],
    requestId?: string,
): Promise<ExtractedChannel[]> {
    const response = await fetch(`${baseUrl()}/v1/extract/youtube/resolve-links`, {
        method: 'POST',
        body: JSON.stringify({ inputs }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/youtube/resolve-links failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }
    const data = (await response.json()) as { channels: ExtractedChannel[] };
    return data.channels ?? [];
}

export interface AppleRelatedShow {
    adam_id: string;
    title: string | null;
    genres: string[];
}

export interface ApplePodcastRelatedResult {
    collection_id: string;
    exists: boolean;
    related: AppleRelatedShow[];
}

/**
 * A podcast's Apple "Listeners Also Subscribed" / "You Might Also Like" shelf via
 * Enrichment (scraped from the public show page — no token). The co-listen
 * relation; each adam_id resolves to an RSS feed via the iTunes lookup API.
 */
export async function fetchApplePodcastRelated(
    collectionId: string,
    opts: { country?: string; requestId?: string } = {},
): Promise<ApplePodcastRelatedResult> {
    const response = await fetch(`${baseUrl()}/v1/extract/apple-podcast/related`, {
        method: 'POST',
        body: JSON.stringify({ collection_id: collectionId, country: opts.country ?? 'us' }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        throw new Error(
            `Enrichment /v1/extract/apple-podcast/related failed: ${response.status} ${response.statusText} - ${errorText}`,
        );
    }
    return (await response.json()) as ApplePodcastRelatedResult;
}

export interface DecisionItemResult {
    subject_id?: string | null;
    task_key: string;
    task_version: string;
    backend_provider: string;
    backend_model: string;
    cached?: boolean;
    outcomes: Record<string, unknown>;
    primary_label: string;
    primary_prob: number;
    escalate_s2?: boolean;
    escalation_reason?: string | null;
    avoided_cost_usd?: number;
}

export interface DecisionEvaluateResponse {
    task_key: string;
    mode: string;
    results: DecisionItemResult[];
}

export async function evaluateDecisionViaEnrichment(
    taskKey: string,
    items: Array<Record<string, unknown>>,
    opts: {
        spendContext: AISpendContext;
        requestId?: string;
        signal?: AbortSignal;
    },
): Promise<DecisionEvaluateResponse> {
    const response = await fetch(`${baseUrl()}/v1/decision/evaluate`, {
        method: 'POST',
        body: JSON.stringify({
            task_key: taskKey,
            items,
            spend_context: opts.spendContext,
        }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: requestSignal(opts.signal, 30_000),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        let payload: EnrichmentErrorPayload = {};
        try { payload = JSON.parse(errorText) as EnrichmentErrorPayload; } catch { /* ignore */ }
        throw new EnrichmentRequestError(
            `Enrichment /v1/decision/evaluate failed: ${payload.error ?? response.statusText}`,
            response.status,
            payload.retryable ?? (response.status === 429 || response.status >= 500),
            payload.retry_after_seconds,
            payload.error_code,
        );
    }

    return (await response.json()) as DecisionEvaluateResponse;
}

export interface ShortFormDispatchRequest {
    platform: 'TIKTOK' | 'INSTAGRAM';
    creator_handle: string;
    creator_display_name?: string | null;
    language_hint?: 'ar' | 'en' | 'auto';
    caption?: string;
    transcript_text?: string;
    published_at?: string | null;
    is_verified_official?: boolean;
}

export interface ShortFormDispatchResponse {
    language: 'ar' | 'en';
    headline: string;
    summary_bullets: string[];
    body_paragraphs: string[];
    verbatim_pull_quote: string | null;
    quote_verified: boolean;
    entities: string[];
    is_breaking_announcement: boolean;
    model_provenance: {
        provider: string;
        model: string;
        cached: boolean;
    };
}

export async function synthesizeShortFormDispatchViaEnrichment(
    payload: ShortFormDispatchRequest,
    opts: {
        spendContext: AISpendContext;
        requestId?: string;
        signal?: AbortSignal;
    },
): Promise<ShortFormDispatchResponse> {
    const response = await fetch(`${baseUrl()}/v1/short-form/dispatch`, {
        method: 'POST',
        body: JSON.stringify({
            ...payload,
            spend_context: opts.spendContext,
        }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: requestSignal(opts.signal, 45_000),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        let errPayload: EnrichmentErrorPayload = {};
        try { errPayload = JSON.parse(errorText) as EnrichmentErrorPayload; } catch { /* ignore */ }
        throw new EnrichmentRequestError(
            `Enrichment /v1/short-form/dispatch failed: ${errPayload.error ?? response.statusText}`,
            response.status,
            errPayload.retryable ?? (response.status === 429 || response.status >= 500),
            errPayload.retry_after_seconds,
            errPayload.error_code,
        );
    }

    return (await response.json()) as ShortFormDispatchResponse;
}

export interface CarouselSlideInput {
    index: number;
    extracted_text: string;
    confidence: number;
    detected_numbers: string[];
}

export interface CarouselArticleRequest {
    platform: 'TIKTOK' | 'INSTAGRAM';
    creator_handle: string;
    creator_display_name?: string | null;
    caption?: string;
    language_hint?: 'ar' | 'en' | 'auto';
    slides: CarouselSlideInput[];
}

export interface CarouselArticleSection {
    heading: string;
    body: string;
    source_slide_indices: number[];
}

export interface CarouselArticleResponse {
    language: 'ar' | 'en';
    headline: string;
    sections: CarouselArticleSection[];
    numeric_fidelity_passed: boolean;
    entities: string[];
    model_provenance: {
        provider: string;
        model: string;
        cached: boolean;
    } | null;
}

export async function synthesizeCarouselArticleViaEnrichment(
    payload: CarouselArticleRequest,
    opts: {
        spendContext: AISpendContext;
        requestId?: string;
        signal?: AbortSignal;
    },
): Promise<CarouselArticleResponse> {
    const response = await fetch(`${baseUrl()}/v1/short-form/carousel-article`, {
        method: 'POST',
        body: JSON.stringify({
            ...payload,
            spend_context: opts.spendContext,
        }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: requestSignal(opts.signal, 45_000),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        let errPayload: EnrichmentErrorPayload = {};
        try { errPayload = JSON.parse(errorText) as EnrichmentErrorPayload; } catch { /* ignore */ }
        throw new EnrichmentRequestError(
            `Enrichment /v1/short-form/carousel-article failed: ${errPayload.error ?? response.statusText}`,
            response.status,
            errPayload.retryable ?? (response.status === 429 || response.status >= 500),
            errPayload.retry_after_seconds,
            errPayload.error_code,
        );
    }

    return (await response.json()) as CarouselArticleResponse;
}

export interface ClipAlignWindowInput {
    index: number;
    start_sec: number;
    end_sec: number;
    text: string;
}

export interface ClipAnchorAlignRequest {
    clip_transcript: string;
    parent_windows: ClipAlignWindowInput[];
    min_confidence?: number;
}

export interface ClipAnchorAlignResponse {
    matched: boolean;
    matched_start_ms: number | null;
    matched_end_ms: number | null;
    match_confidence: number;
    matched_window_index: number | null;
    dense_cosine: number;
    lexical_overlap: number;
}

export async function alignClipAnchorViaEnrichment(
    payload: ClipAnchorAlignRequest,
    opts: {
        spendContext: AISpendContext;
        requestId?: string;
        signal?: AbortSignal;
    },
): Promise<ClipAnchorAlignResponse> {
    const response = await fetch(`${baseUrl()}/v1/short-form/align-clip-anchor`, {
        method: 'POST',
        body: JSON.stringify({
            ...payload,
            parent_windows: payload.parent_windows.slice(0, 400),
            spend_context: opts.spendContext,
        }),
        headers: {
            'Content-Type': 'application/json',
            ...authHeaders(),
            ...tracingHeaders(opts.requestId),
        },
        signal: requestSignal(opts.signal, 45_000),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        let errPayload: EnrichmentErrorPayload = {};
        try { errPayload = JSON.parse(errorText) as EnrichmentErrorPayload; } catch { /* ignore */ }
        throw new EnrichmentRequestError(
            `Enrichment /v1/short-form/align-clip-anchor failed: ${errPayload.error ?? response.statusText}`,
            response.status,
            errPayload.retryable ?? (response.status === 429 || response.status >= 500),
            errPayload.retry_after_seconds,
            errPayload.error_code,
        );
    }

    return (await response.json()) as ClipAnchorAlignResponse;
}
