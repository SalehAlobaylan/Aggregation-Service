/**
 * Short-Form Direct Long-Form Pods Gate (Part A) & Viral Clip -> Full-Episode Hook Radar (Part B).
 *
 * Plan 05:
 * - Part A: enforces strict 270s..2400s duration and audio-first suitability before
 *   a TikTok/Instagram video can enter Pods directly.
 * - Part B: resolves `podcast_clip_pointer` clips to their parent YouTube/RSS full
 *   episode in CMS, aligns the spoken quote via Enrichment `/v1/short-form/align-clip-anchor`
 *   (match_confidence >= 0.78), persists `short_form_clip_anchors` in CMS, and injects
 *   verified viral clip anchors into `atomization.worker.ts` within the 15-anchor cap.
 *   Unresolved clips log `unresolved_parent_episode` and feed `SourceSuggestion`.
 */
import {
    alignClipAnchorViaEnrichment,
    type ClipAlignWindowInput,
    type ClipAnchorAlignResponse,
} from '../ai/enrichment-client.js';
import { cmsClient } from '../cms/client.js';
import type {
    AtomizationSegment,
    InternalContentListItem,
    ShortFormClipAnchor,
} from '../cms/types.js';
import { logger } from '../observability/logger.js';
import type { NormalizedCommentAnchor } from './comment-anchors.js';
import { resolveParentFromShortFormClip } from './intel/short-form-bridge.js';
import { countWords } from './short-form-router.js';

export const PODS_DIRECT_MIN_DURATION_SEC = 270;
export const PODS_DIRECT_MAX_DURATION_SEC = 2400;
export const DEFAULT_MIN_SPEECH_WPM_PODS = 70;
export const CLIP_ANCHOR_MIN_CONFIDENCE = 0.78;
export const MAX_CLIP_ALIGN_WINDOWS = 400;
export const MAX_MERGED_ATOMIZATION_ANCHORS = 15;

export interface LongFormDirectPodGateInput {
    durationSec: number | null | undefined;
    transcriptText?: string | null;
    mediaSuitability?: string | null;
    minSpeechWpmPods?: number;
}

export interface LongFormDirectPodGateResult {
    eligible: boolean;
    reason: string;
    wordsPerMin: number;
}

/**
 * Hard Part A admission gate before a TikTok/Instagram post can enter Pods directly.
 * A 269s post MUST NEVER enter Pods directly.
 */
export function isEligibleForLongFormDirectPod(
    input: LongFormDirectPodGateInput,
): LongFormDirectPodGateResult {
    const durationSec = input.durationSec;
    if (
        typeof durationSec !== 'number' ||
        !Number.isFinite(durationSec) ||
        durationSec < PODS_DIRECT_MIN_DURATION_SEC
    ) {
        return {
            eligible: false,
            reason: 'duration_below_pods_270s_floor',
            wordsPerMin: 0,
        };
    }
    if (durationSec > PODS_DIRECT_MAX_DURATION_SEC) {
        return {
            eligible: false,
            reason: 'duration_above_pods_2400s_ceiling',
            wordsPerMin: 0,
        };
    }

    const words = countWords(input.transcriptText);
    const wordsPerMin = durationSec > 0 ? (words / durationSec) * 60 : 0;
    const minWpm =
        typeof input.minSpeechWpmPods === 'number' && input.minSpeechWpmPods > 0
            ? input.minSpeechWpmPods
            : DEFAULT_MIN_SPEECH_WPM_PODS;
    const suitability = (input.mediaSuitability ?? '').toLowerCase();
    const audioFirstSuitability =
        suitability === 'audio_first_talking_head' ||
        suitability === 'audio_first_show';

    if (wordsPerMin >= minWpm || audioFirstSuitability) {
        return {
            eligible: true,
            reason: audioFirstSuitability
                ? `audio_first_suitability:${suitability}`
                : 'speech_wpm_passed',
            wordsPerMin: Math.round(wordsPerMin * 10) / 10,
        };
    }

    return {
        eligible: false,
        reason: 'speech_wpm_below_pods_threshold',
        wordsPerMin: Math.round(wordsPerMin * 10) / 10,
    };
}

/**
 * Build sliding 45-60s transcript windows from parent timestamped segments
 * for Enrichment `/v1/short-form/align-clip-anchor` (capped at 400 windows).
 */
export function buildClipAlignWindows(
    segments: AtomizationSegment[],
    windowSec = 60,
    strideSec = 30,
    maxWindows = MAX_CLIP_ALIGN_WINDOWS,
): ClipAlignWindowInput[] {
    const valid = segments
        .filter((s) => typeof s.start === 'number' && typeof s.end === 'number' && s.text.trim().length > 0)
        .sort((a, b) => a.start - b.start);
    if (valid.length === 0) return [];

    const totalEnd = valid[valid.length - 1]!.end;
    const windows: ClipAlignWindowInput[] = [];
    let cursor = Math.max(0, Math.floor(valid[0]!.start));
    let idx = 0;

    while (cursor < totalEnd && windows.length < maxWindows) {
        const winEnd = cursor + windowSec;
        const parts: string[] = [];
        for (const seg of valid) {
            if (seg.end <= cursor) continue;
            if (seg.start >= winEnd) break;
            parts.push(seg.text.trim());
        }
        const text = parts.join(' ').trim();
        if (text.length > 0) {
            windows.push({
                index: idx,
                start_sec: cursor,
                end_sec: Math.min(winEnd, totalEnd),
                text,
            });
            idx++;
        }
        cursor += Math.max(15, strideSec);
    }

    return windows;
}

/**
 * Merge verified CMS `short_form_clip_anchors` into YouTube `comment_anchors`
 * passed to `Enrichment /v1/chapters/generate`, prioritizing high-view viral clip
 * hooks within the strict 15-anchor bound.
 */
export function mergeClipAnchorsIntoCommentAnchors(
    commentAnchors: NormalizedCommentAnchor[],
    clipAnchors: ShortFormClipAnchor[],
    maxAnchors = MAX_MERGED_ATOMIZATION_ANCHORS,
): NormalizedCommentAnchor[] {
    const bound = Math.max(1, Math.min(MAX_MERGED_ATOMIZATION_ANCHORS, maxAnchors));
    const qualifiedClips = clipAnchors
        .filter(
            (a) =>
                typeof a.match_confidence === 'number' &&
                a.match_confidence >= CLIP_ANCHOR_MIN_CONFIDENCE &&
                typeof a.matched_start_ms === 'number' &&
                a.matched_start_ms >= 0,
        )
        .sort((a, b) => {
            if ((b.clip_views || 0) !== (a.clip_views || 0)) {
                return (b.clip_views || 0) - (a.clip_views || 0);
            }
            return b.match_confidence - a.match_confidence;
        });

    const merged: NormalizedCommentAnchor[] = [];
    for (const clip of qualifiedClips) {
        if (merged.length >= bound) break;
        const nearExisting = merged.some(
            (existing) => Math.abs(existing.timestamp_ms - clip.matched_start_ms) <= 10_000,
        );
        if (nearExisting) continue;

        const views = Math.max(0, clip.clip_views || 0);
        const handle = clip.clip_creator_handle
            ? ` @${clip.clip_creator_handle.replace(/^@/, '').slice(0, 40)}`
            : '';
        merged.push({
            timestamp_ms: Math.round(clip.matched_start_ms),
            like_weight: Math.max(
                100,
                Math.round(Math.log1p(views) * 100 + clip.match_confidence * 500),
            ),
            cluster_count: Math.max(
                1,
                Math.min(20, Math.round(Math.log10(Math.max(10, views)))),
            ),
            excerpt_clean: `Viral clip anchor (${clip.clip_platform}${handle}, ${views} views)`.slice(0, 120),
        });
    }

    for (const comment of commentAnchors) {
        if (merged.length >= bound) break;
        const nearExisting = merged.some(
            (existing) => Math.abs(existing.timestamp_ms - comment.timestamp_ms) <= 10_000,
        );
        if (nearExisting) continue;
        merged.push(comment);
    }

    return merged.slice(0, bound);
}

export interface PodcastClipPointerInput {
    tenantId: string;
    platform: 'TIKTOK' | 'INSTAGRAM';
    externalId: string;
    clipUrl: string;
    creatorHandle?: string | null;
    caption?: string | null;
    transcriptText: string;
    views?: number;
    likes?: number;
    requestId?: string;
    signal?: AbortSignal;
}

export type ClipRadarOutcome =
    | {
          status: 'anchored';
          parentContentItemId: string;
          matchedStartMs: number;
          matchedEndMs: number;
          matchConfidence: number;
      }
    | {
          status: 'below_threshold';
          bestConfidence: number;
      }
    | {
          status: 'unresolved_parent_episode';
          suggestedSourceKey: string | null;
      }
    | {
          status: 'skipped_insufficient_transcript';
      };

export interface ClipRadarDeps {
    listContentItems?: typeof cmsClient.listContentItems;
    getAtomizationInput?: typeof cmsClient.getAtomizationInput;
    upsertClipAnchor?: typeof cmsClient.upsertClipAnchor;
    postSourceSuggestions?: typeof cmsClient.postSourceSuggestions;
    alignClipAnchor?: (
        payload: { clip_transcript: string; parent_windows: ClipAlignWindowInput[]; min_confidence?: number },
        opts: {
            spendContext: { tenant_id: string; trigger_source: string };
            requestId?: string;
            signal?: AbortSignal;
        },
    ) => Promise<ClipAnchorAlignResponse>;
}

function matchCandidateParent(
    item: InternalContentListItem,
    bridgedDomain: string | null,
    captionLower: string,
): boolean {
    const bridgedLower = bridgedDomain?.toLowerCase() ?? '';
    const urlLower = (item.original_url ?? '').toLowerCase();
    if (bridgedLower && urlLower.includes(bridgedLower)) {
        return true;
    }
    const sourceFeedUrlLower = (item.source_feed_url ?? '').toLowerCase();
    if (bridgedLower && sourceFeedUrlLower.includes(bridgedLower)) {
        return true;
    }
    const meta = item.metadata ?? {};
    const channelId = typeof meta['channelId'] === 'string' ? meta['channelId'] : '';
    if (bridgedLower && channelId && channelId.toLowerCase() === bridgedLower) {
        return true;
    }
    const itemSourceName = (item.source_name ?? '').trim().toLowerCase();
    if (itemSourceName.length >= 3 && captionLower.includes(itemSourceName)) {
        return true;
    }
    const metaSourceName = typeof meta['sourceName'] === 'string' ? meta['sourceName'].trim().toLowerCase() : '';
    if (metaSourceName.length >= 3 && captionLower.includes(metaSourceName)) {
        return true;
    }
    return false;
}

/**
 * Resolve a `podcast_clip_pointer` short-form clip to its parent YouTube/RSS full
 * episode, align its spoken transcript quote via Enrichment, and persist a verified
 * `short_form_clip_anchors` row in CMS.
 */
export async function processPodcastClipPointer(
    input: PodcastClipPointerInput,
    deps: ClipRadarDeps = {},
): Promise<ClipRadarOutcome> {
    const transcript = (input.transcriptText ?? '').trim();
    if (countWords(transcript) < 8) {
        return { status: 'skipped_insufficient_transcript' };
    }

    const listContentItems = deps.listContentItems ?? cmsClient.listContentItems.bind(cmsClient);
    const getAtomizationInput = deps.getAtomizationInput ?? cmsClient.getAtomizationInput.bind(cmsClient);
    const upsertClipAnchor = deps.upsertClipAnchor ?? cmsClient.upsertClipAnchor.bind(cmsClient);
    const postSourceSuggestions = deps.postSourceSuggestions ?? cmsClient.postSourceSuggestions.bind(cmsClient);
    const alignClipAnchor = deps.alignClipAnchor ?? alignClipAnchorViaEnrichment;

    // 1. Attempt parent show resolution via short-form-bridge.ts
    const bridgePlatform = input.platform.toLowerCase() as 'tiktok' | 'instagram';
    const bridged = resolveParentFromShortFormClip({
        id: input.externalId,
        platform: bridgePlatform,
        description: input.caption ?? transcript,
        author_handle: input.creatorHandle ?? undefined,
        views: input.views,
    });

    // 2. Search CMS for candidate parent full episodes (YouTube / Podcast)
    const sourcesToSearch: Array<'YOUTUBE' | 'PODCAST'> =
        bridged?.kind === 'podcast'
            ? ['PODCAST', 'YOUTUBE']
            : ['YOUTUBE', 'PODCAST'];

    const candidateItems: InternalContentListItem[] = [];
    const captionLower = (input.caption ?? '').toLowerCase();

    for (const source of sourcesToSearch) {
        const res = await listContentItems(
            {
                tenant_id: input.tenantId,
                source,
                status: 'READY',
                limit: 25,
            },
            input.requestId,
        ).catch(() => ({ data: [], total: 0, page: 1, limit: 25 }));

        for (const item of res.data ?? []) {
            if (matchCandidateParent(item, bridged?.domain ?? null, captionLower)) {
                candidateItems.push(item);
            }
        }
        if (candidateItems.length >= 3) break;
    }

    if (candidateItems.length === 0) {
        logger.info('unresolved_parent_episode', {
            tenantId: input.tenantId,
            platform: input.platform,
            externalId: input.externalId,
            creatorHandle: input.creatorHandle ?? null,
            bridgedCanonicalKey: bridged?.canonicalKey ?? null,
        });
        if (bridged) {
            const derivedName =
                input.creatorHandle?.replace(/^@/, '').trim() ||
                bridged.sampleTitles[0]?.title?.slice(0, 80).trim() ||
                bridged.domain ||
                bridged.canonicalKey;
            await postSourceSuggestions(
                {
                    tenantId: input.tenantId,
                    candidates: [
                        {
                            name: derivedName,
                            type: bridged.kind === 'youtube' ? 'YOUTUBE' : 'PODCAST',
                            feed_url: bridged.feedUrl,
                            canonical_key: bridged.canonicalKey,
                            confidence: bridged.bridgeProvenance.resolution_confidence,
                            sample_items: bridged.sampleTitles,
                            discovered_via: 'short_form_clip_radar',
                            bridge_provenance: {
                                ...bridged.bridgeProvenance,
                                bridge_source_platform: bridgePlatform,
                            },
                        },
                    ],
                },
                input.requestId,
            ).catch((err) => {
                logger.warn('Failed to feed unresolved clip parent into SourceSuggestion', {
                    externalId: input.externalId,
                    error: err instanceof Error ? err.message : String(err),
                });
            });
        }
        return {
            status: 'unresolved_parent_episode',
            suggestedSourceKey: bridged?.canonicalKey ?? null,
        };
    }

    // 3. Align clip quote against top candidate parent episodes' timestamped transcripts
    let bestMatch: {
        parentId: string;
        res: ClipAnchorAlignResponse;
    } | null = null;
    let bestConfidence = 0;

    for (const parent of candidateItems.slice(0, 3)) {
        const atomInput = await getAtomizationInput(
            parent.id,
            input.requestId,
            input.signal,
        ).catch(() => null);
        if (!atomInput || !atomInput.segments || atomInput.segments.length === 0) {
            continue;
        }
        const windows = buildClipAlignWindows(atomInput.segments);
        if (windows.length === 0) continue;

        const alignRes = await alignClipAnchor(
            {
                clip_transcript: transcript,
                parent_windows: windows,
                min_confidence: CLIP_ANCHOR_MIN_CONFIDENCE,
            },
            {
                spendContext: {
                    tenant_id: input.tenantId,
                    trigger_source: 'short_form_clip_radar',
                },
                requestId: input.requestId,
                signal: input.signal,
            },
        ).catch((err) => {
            logger.warn('Clip anchor alignment request failed', {
                parentId: parent.id,
                externalId: input.externalId,
                error: err instanceof Error ? err.message : String(err),
            });
            return null;
        });

        if (!alignRes) continue;
        if (alignRes.match_confidence > bestConfidence) {
            bestConfidence = alignRes.match_confidence;
        }
        if (
            alignRes.matched &&
            alignRes.match_confidence >= CLIP_ANCHOR_MIN_CONFIDENCE &&
            alignRes.matched_start_ms !== null &&
            alignRes.matched_end_ms !== null
        ) {
            if (!bestMatch || alignRes.match_confidence > bestMatch.res.match_confidence) {
                bestMatch = { parentId: parent.id, res: alignRes };
            }
        }
    }

    if (!bestMatch) {
        return {
            status: 'below_threshold',
            bestConfidence,
        };
    }

    // 4. Persist verified anchor in CMS
    await upsertClipAnchor(
        bestMatch.parentId,
        {
            tenant_id: input.tenantId,
            clip_platform: input.platform,
            clip_external_id: input.externalId,
            clip_url: input.clipUrl,
            clip_creator_handle: input.creatorHandle ?? null,
            clip_views: input.views ?? 0,
            clip_likes: input.likes ?? 0,
            matched_start_ms: bestMatch.res.matched_start_ms!,
            matched_end_ms: bestMatch.res.matched_end_ms!,
            match_confidence: bestMatch.res.match_confidence,
        },
        input.requestId,
        input.signal,
    );

    logger.info('Persisted verified viral clip anchor on parent episode', {
        tenantId: input.tenantId,
        parentContentItemId: bestMatch.parentId,
        platform: input.platform,
        externalId: input.externalId,
        matchedStartMs: bestMatch.res.matched_start_ms,
        matchConfidence: bestMatch.res.match_confidence,
    });

    return {
        status: 'anchored',
        parentContentItemId: bestMatch.parentId,
        matchedStartMs: bestMatch.res.matched_start_ms!,
        matchedEndMs: bestMatch.res.matched_end_ms!,
        matchConfidence: bestMatch.res.match_confidence,
    };
}
