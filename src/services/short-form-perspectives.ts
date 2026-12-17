/**
 * Plan 04 — Shared-Audio & Creator Perspectives Layer (format = REACTION).
 *
 * Harvests creator reactions from Instagram shared audio tracks and TikTok
 * comment threads, strips raw PII before CMS ingest, enforces anti-astroturf
 * per-creator & per-story caps, and submits `NEWS` + `REACTION` items with
 * `shared_audio_id` and structured `source_provenance`.
 */
import { cmsClient } from '../cms/client.js';
import type { StoryPerspectivesPolicy } from '../cms/types.js';
import { logger } from '../observability/logger.js';
import { executeCapability } from '../providers/capability-router.js';
import { getQueue, QUEUE_NAMES } from '../queues/index.js';
import { aiPriorityForContentType } from './ai-queue-priority.js';
import type {
    InstagramAudioReelsInput,
    InstagramAudioReelsOutput,
    TikTokCommentsInput,
    TikTokCommentsOutput,
} from '../providers/contracts/shortform.js';
import type { CapabilityEnvelope } from '../providers/types.js';

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const PHONE_RE = /(?:\+?\d[\d\s().-]{7,}\d)/g;
const HANDLE_RE = /(?:^|[\s([{"'])(?:@[a-zA-Z0-9_\u0600-\u06FF.-]{2,}|u\/[a-zA-Z0-9_-]{2,})/g;

/**
 * Returns true if the text contains raw PII (email, phone number, raw URL,
 * or @handle / u/user mention). Mirrors CMS `validateReactionNoRawPII`.
 */
export function containsRawPII(text: string): boolean {
    if (!text) return false;
    EMAIL_RE.lastIndex = 0;
    if (EMAIL_RE.test(text)) return true;
    URL_RE.lastIndex = 0;
    if (URL_RE.test(text)) return true;
    PHONE_RE.lastIndex = 0;
    if (PHONE_RE.test(text)) return true;
    HANDLE_RE.lastIndex = 0;
    if (HANDLE_RE.test(text)) return true;
    return false;
}

/**
 * Strips raw PII (emails, URLs, phone numbers, @handles, u/users) from a
 * reaction caption or comment prior to CMS ingest so it passes the strict
 * HTTP 422 `REACTION_RAW_PII_REJECTED` gate.
 */
export function stripRawPIIForReaction(text: string): string {
    if (!text) return '';
    return text
        .replace(EMAIL_RE, ' ')
        .replace(URL_RE, ' ')
        .replace(PHONE_RE, ' ')
        .replace(HANDLE_RE, (match) => {
            const first = match[0] ?? '';
            return /[\s([{"']/.test(first) ? first : ' ';
        })
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Normalizes a creator handle to lowercase without a leading `@` for
 * anti-astroturf deduplication.
 */
export function normalizeCreatorHandle(raw?: string | null): string {
    if (!raw) return '';
    return raw.trim().replace(/^@+/, '').toLowerCase();
}

export interface ReactionEmbeddingPayload {
    contentItemId: string;
    tenantId: string;
    title: string;
    excerpt?: string;
    bodyText?: string;
}

export interface HarvestPerspectivesDeps {
    getPolicy?: (tenantId: string, requestId?: string) => Promise<StoryPerspectivesPolicy>;
    invokeAudioReels?: (
        input: InstagramAudioReelsInput,
        tenantId: string,
    ) => Promise<CapabilityEnvelope<InstagramAudioReelsOutput>>;
    invokeTikTokComments?: (
        input: TikTokCommentsInput,
        tenantId: string,
    ) => Promise<CapabilityEnvelope<TikTokCommentsOutput>>;
    createContentItem?: typeof cmsClient.createContentItem;
    enqueueEmbedding?: (payload: ReactionEmbeddingPayload) => Promise<void>;
}

async function defaultEnqueueReactionEmbedding(payload: ReactionEmbeddingPayload): Promise<void> {
    const aiQueue = getQueue(QUEUE_NAMES.AI);
    if (!aiQueue) {
        logger.warn('AI queue unavailable for reaction embedding handoff', {
            contentItemId: payload.contentItemId,
            tenantId: payload.tenantId,
        });
        return;
    }
    await aiQueue.add(
        `ai-reaction-${payload.contentItemId}`,
        {
            contentItemId: payload.contentItemId,
            tenantId: payload.tenantId,
            contentType: 'NEWS',
            operations: ['embedding'],
            textContent: {
                title: payload.title,
                excerpt: payload.excerpt,
                bodyText: payload.bodyText,
            },
        },
        { priority: aiPriorityForContentType('NEWS'), jobId: `ai-${payload.contentItemId}` },
    );
}

function shouldEnqueueReactionEmbedding(created: {
    delivery_mode?: string;
    next_required_stages?: string[];
}): boolean {
    if (created.delivery_mode === 'durable_required') {
        return false;
    }
    const stages = Array.isArray(created.next_required_stages) ? created.next_required_stages : [];
    return stages.length === 0 || stages.includes('news_text_embedding');
}

export interface HarvestPerspectivesSummary {
    enabled: boolean;
    fetched: number;
    submitted: number;
    skipped_empty_after_pii_strip: number;
    skipped_creator_cap: number;
    skipped_story_cap: number;
    failed: number;
}

export interface HarvestSharedAudioOptions {
    tenantId?: string;
    audioId: string;
    sourceName: string;
    sourceId?: string;
    limit?: number;
    requestId?: string;
    deps?: HarvestPerspectivesDeps;
}

function defaultPolicy(tenantId: string): StoryPerspectivesPolicy {
    return {
        tenant_id: tenantId,
        enabled: false,
        max_reactions_per_story: 5,
        max_per_creator_per_story: 1,
        min_cosine_attach: 0.72,
        allow_standalone_story: false,
    };
}

function engagementScore(item: { views?: number; likes?: number; comments?: number }): number {
    return (item.likes ?? 0) * 3 + (item.comments ?? 0) * 5 + (item.views ?? 0) * 0.05;
}

/**
 * Harvests sibling Instagram reels sharing a `shared_audio_id`, strips PII,
 * enforces `max_per_creator_per_story` and `max_reactions_per_story`, and
 * ingests them into CMS as `type = NEWS`, `format = REACTION`.
 */
export async function harvestSharedAudioPerspectives(
    opts: HarvestSharedAudioOptions,
): Promise<HarvestPerspectivesSummary> {
    const tenantId = opts.tenantId ?? 'default';
    const getPolicy = opts.deps?.getPolicy ?? cmsClient.getStoryPerspectivesPolicy.bind(cmsClient);
    const createContentItem = opts.deps?.createContentItem ?? cmsClient.createContentItem.bind(cmsClient);
    const enqueueEmbedding = opts.deps?.enqueueEmbedding ?? defaultEnqueueReactionEmbedding;
    const invokeAudioReels =
        opts.deps?.invokeAudioReels ??
        ((input: InstagramAudioReelsInput, tid: string) =>
            executeCapability<InstagramAudioReelsInput, InstagramAudioReelsOutput>({
                capability: 'instagram.audio_reels',
                input,
                tenantId: tid,
                triggerSource: 'short_form_perspectives',
            }));

    let policy: StoryPerspectivesPolicy;
    try {
        policy = await getPolicy(tenantId, opts.requestId);
    } catch (err) {
        logger.warn('Failed to fetch story perspectives policy; using safe defaults', {
            tenantId,
            error: err instanceof Error ? err.message : String(err),
        });
        policy = defaultPolicy(tenantId);
    }

    const summary: HarvestPerspectivesSummary = {
        enabled: policy.enabled,
        fetched: 0,
        submitted: 0,
        skipped_empty_after_pii_strip: 0,
        skipped_creator_cap: 0,
        skipped_story_cap: 0,
        failed: 0,
    };

    if (!policy.enabled) {
        return summary;
    }

    const envelope = await invokeAudioReels(
        { audioId: opts.audioId, limit: opts.limit ?? 15 },
        tenantId,
    );
    const reels = envelope.payload?.reels ?? [];
    summary.fetched = reels.length;
    if (reels.length === 0) {
        return summary;
    }

    // Sort highest engagement first so the strongest reaction per creator wins.
    const ranked = reels.slice().sort((a, b) => engagementScore(b) - engagementScore(a));
    const perCreatorCounts = new Map<string, number>();

    for (const reel of ranked) {
        if (summary.submitted >= policy.max_reactions_per_story) {
            summary.skipped_story_cap += 1;
            continue;
        }

        const handle = normalizeCreatorHandle(reel.author_handle) || `ig_${reel.id}`;
        const prevCount = perCreatorCounts.get(handle) ?? 0;
        if (prevCount >= policy.max_per_creator_per_story) {
            summary.skipped_creator_cap += 1;
            continue;
        }

        const cleanBody = stripRawPIIForReaction(reel.caption ?? '');
        if (!cleanBody || cleanBody.length < 8) {
            summary.skipped_empty_after_pii_strip += 1;
            continue;
        }

        const title = cleanBody.length > 140 ? `${cleanBody.slice(0, 137)}...` : cleanBody;
        const creatorDisplayName = stripRawPIIForReaction(reel.author_name ?? '') || handle;
        const originalUrl =
            reel.url && reel.url.trim().length > 0
                ? reel.url.trim()
                : ['https:', '', 'www.instagram.com', 'reel', reel.id].join('/');

        try {
            const created = await createContentItem(
                {
                    idempotency_key: `reaction:ig:audio:${opts.audioId}:${reel.id}`,
                    type: 'NEWS',
                    format: 'REACTION',
                    source: 'INSTAGRAM',
                    status: 'PENDING',
                    tenant_id: tenantId,
                    content_source_id: opts.sourceId,
                    title,
                    body_text: cleanBody,
                    excerpt: title,
                    author: creatorDisplayName,
                    source_name: opts.sourceName,
                    original_url: originalUrl,
                    shared_audio_id: reel.shared_audio_id || opts.audioId,
                    published_at: reel.published_at ?? null,
                    source_provenance: {
                        platform: 'INSTAGRAM',
                        creator_handle: handle,
                        creator_display_name: creatorDisplayName,
                        shared_audio_id: reel.shared_audio_id || opts.audioId,
                        engagement: {
                            views: reel.views ?? 0,
                            likes: reel.likes ?? 0,
                            comments: reel.comments ?? 0,
                        },
                    },
                },
                opts.requestId,
            );
            if (created?.id && shouldEnqueueReactionEmbedding(created)) {
                await enqueueEmbedding({
                    contentItemId: created.id,
                    tenantId,
                    title,
                    excerpt: title,
                    bodyText: cleanBody,
                });
            }
            perCreatorCounts.set(handle, prevCount + 1);
            summary.submitted += 1;
        } catch (err) {
            summary.failed += 1;
            logger.warn('Failed to submit shared-audio reaction perspective', {
                tenantId,
                audioId: opts.audioId,
                reelId: reel.id,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return summary;
}

export interface HarvestTikTokCommentsOptions {
    tenantId?: string;
    videoUrl: string;
    videoId: string;
    sourceName: string;
    sourceId?: string;
    sharedAudioId?: string | null;
    limit?: number;
    requestId?: string;
    deps?: HarvestPerspectivesDeps;
}

/**
 * Harvests top TikTok comments for a dispatch/reaction video, strips PII,
 * enforces anti-astroturf caps, and ingests them as `type = NEWS`,
 * `format = REACTION`.
 */
export async function harvestTikTokCommentPerspectives(
    opts: HarvestTikTokCommentsOptions,
): Promise<HarvestPerspectivesSummary> {
    const tenantId = opts.tenantId ?? 'default';
    const getPolicy = opts.deps?.getPolicy ?? cmsClient.getStoryPerspectivesPolicy.bind(cmsClient);
    const createContentItem = opts.deps?.createContentItem ?? cmsClient.createContentItem.bind(cmsClient);
    const enqueueEmbedding = opts.deps?.enqueueEmbedding ?? defaultEnqueueReactionEmbedding;
    const invokeTikTokComments =
        opts.deps?.invokeTikTokComments ??
        ((input: TikTokCommentsInput, tid: string) =>
            executeCapability<TikTokCommentsInput, TikTokCommentsOutput>({
                capability: 'tiktok.comments',
                input,
                tenantId: tid,
                triggerSource: 'short_form_perspectives',
            }));

    let policy: StoryPerspectivesPolicy;
    try {
        policy = await getPolicy(tenantId, opts.requestId);
    } catch (err) {
        logger.warn('Failed to fetch story perspectives policy; using safe defaults', {
            tenantId,
            error: err instanceof Error ? err.message : String(err),
        });
        policy = defaultPolicy(tenantId);
    }

    const summary: HarvestPerspectivesSummary = {
        enabled: policy.enabled,
        fetched: 0,
        submitted: 0,
        skipped_empty_after_pii_strip: 0,
        skipped_creator_cap: 0,
        skipped_story_cap: 0,
        failed: 0,
    };

    if (!policy.enabled) {
        return summary;
    }

    const envelope = await invokeTikTokComments(
        { videoUrl: opts.videoUrl, limit: opts.limit ?? 20 },
        tenantId,
    );
    const comments = envelope.payload?.comments ?? [];
    summary.fetched = comments.length;
    if (comments.length === 0) {
        return summary;
    }

    const ranked = comments.slice().sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0));
    const perCreatorCounts = new Map<string, number>();

    for (const comment of ranked) {
        if (summary.submitted >= policy.max_reactions_per_story) {
            summary.skipped_story_cap += 1;
            continue;
        }

        const handle = normalizeCreatorHandle(comment.author_handle) || `tt_${comment.id}`;
        const prevCount = perCreatorCounts.get(handle) ?? 0;
        if (prevCount >= policy.max_per_creator_per_story) {
            summary.skipped_creator_cap += 1;
            continue;
        }

        const cleanBody = stripRawPIIForReaction(comment.text ?? '');
        if (!cleanBody || cleanBody.length < 8) {
            summary.skipped_empty_after_pii_strip += 1;
            continue;
        }

        const title = cleanBody.length > 140 ? `${cleanBody.slice(0, 137)}...` : cleanBody;
        const creatorDisplayName = stripRawPIIForReaction(comment.author_name ?? '') || handle;

        try {
            const created = await createContentItem(
                {
                    idempotency_key: `reaction:tt:comment:${opts.videoId}:${comment.id}`,
                    type: 'NEWS',
                    format: 'REACTION',
                    source: 'TIKTOK',
                    status: 'PENDING',
                    tenant_id: tenantId,
                    content_source_id: opts.sourceId,
                    title,
                    body_text: cleanBody,
                    excerpt: title,
                    author: creatorDisplayName,
                    source_name: opts.sourceName,
                    original_url: opts.videoUrl,
                    shared_audio_id: opts.sharedAudioId ?? null,
                    published_at: comment.published_at ?? null,
                    source_provenance: {
                        platform: 'TIKTOK',
                        creator_handle: handle,
                        creator_display_name: creatorDisplayName,
                        parent_video_id: opts.videoId,
                        engagement: {
                            likes: comment.likes ?? 0,
                        },
                    },
                },
                opts.requestId,
            );
            if (created?.id && shouldEnqueueReactionEmbedding(created)) {
                await enqueueEmbedding({
                    contentItemId: created.id,
                    tenantId,
                    title,
                    excerpt: title,
                    bodyText: cleanBody,
                });
            }
            perCreatorCounts.set(handle, prevCount + 1);
            summary.submitted += 1;
        } catch (err) {
            summary.failed += 1;
            logger.warn('Failed to submit TikTok comment perspective', {
                tenantId,
                videoId: opts.videoId,
                commentId: comment.id,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    return summary;
}
