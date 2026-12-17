/**
 * Short-Form → Long-Form Podcast Bridge (Plan 02).
 *
 * Detects viral Arabic TikTok/Instagram podcast clips and resolves them to
 * their PARENT YouTube channel (`yt:UC...`) or Podcast RSS feed.
 *
 * HARD INVARIANT: This contributor NEVER emits `tiktok` or `instagram`
 * candidates. Only parent `youtube` or `podcast` candidates with
 * `resolution_confidence >= 0.80` are emitted.
 */
import { executeCapability } from '../../providers/index.js';
import { canonicalSourceKey, normalizeSourceIdentity } from '../../utils/canonical-source-key.js';
import type { GraphEdge } from './pagerank.js';

const YT_CHANNEL_RE = /youtube\.com\/channel\/(UC[0-9A-Za-z_-]{22})/i;
const RSS_URL_RE = /(https?:\/\/[^\s<>")]+\.(?:xml|rss)(?:\?[^\s<>"]*)?)/i;
const MIN_RESOLUTION_CONFIDENCE = 0.8;

export interface BridgeProvenance {
    bridge_source_platform: 'tiktok' | 'instagram';
    bridge_handle_key: string;
    resolution_method: 'bio_link' | 'linktree' | 'caption_handle' | 'title_entity_match';
    resolution_confidence: number;
    sample_clip_views_max: number;
    resolved_parent_key: string;
}

export interface BridgedParentCandidate {
    kind: 'youtube' | 'podcast';
    domain: string;
    canonicalKey: string;
    feedUrl: string;
    sampleTitles: { title: string }[];
    bridgeProvenance: BridgeProvenance;
}

export interface ShortFormClipInput {
    id: string;
    platform?: 'tiktok' | 'instagram';
    description?: string | null;
    author_handle?: string | null;
    views?: number;
}

export function resolveParentFromShortFormClip(clip: ShortFormClipInput): BridgedParentCandidate | null {
    const desc = (clip.description ?? '').trim();
    if (!desc) return null;

    const bridgePlatform: 'tiktok' | 'instagram' = clip.platform ?? 'tiktok';
    const handleIdentity = normalizeSourceIdentity(
        clip.author_handle ?? 'unknown',
        bridgePlatform === 'instagram' ? 'ig' : 'tt',
    );
    const views = typeof clip.views === 'number' && Number.isFinite(clip.views) ? clip.views : 0;

    // 1. Direct YouTube UC channel link in clip description (confidence 0.95)
    const ytMatch = desc.match(YT_CHANNEL_RE);
    if (ytMatch?.[1]) {
        const channelId = ytMatch[1];
        const parentKey = `yt:${channelId}`;
        return {
            kind: 'youtube',
            domain: channelId,
            canonicalKey: parentKey,
            feedUrl: `https://www.youtube.com/channel/${channelId}`,
            sampleTitles: [{ title: desc.slice(0, 120) }],
            bridgeProvenance: {
                bridge_source_platform: bridgePlatform,
                bridge_handle_key: handleIdentity.canonicalKey,
                resolution_method: 'bio_link',
                resolution_confidence: 0.95,
                sample_clip_views_max: views,
                resolved_parent_key: parentKey,
            },
        };
    }

    // 2. Direct Podcast RSS feed URL in description (confidence 0.90)
    const rssMatch = desc.match(RSS_URL_RE);
    if (rssMatch?.[1]) {
        const rssUrl = rssMatch[1];
        const key = canonicalSourceKey(rssUrl);
        if (key) {
            return {
                kind: 'podcast',
                domain: key,
                canonicalKey: key,
                feedUrl: rssUrl,
                sampleTitles: [{ title: desc.slice(0, 120) }],
                bridgeProvenance: {
                    bridge_source_platform: bridgePlatform,
                    bridge_handle_key: handleIdentity.canonicalKey,
                    resolution_method: 'linktree',
                    resolution_confidence: 0.9,
                    sample_clip_views_max: views,
                    resolved_parent_key: `url:${key}`,
                },
            };
        }
    }

    return null;
}

export async function buildShortFormBridgeGraph(
    queries: string[] = ['بودكاست عربي', 'مقطع بودكاست'],
): Promise<{ edges: GraphEdge[]; candidates: BridgedParentCandidate[] }> {
    const edges: GraphEdge[] = [];
    const byKey = new Map<string, BridgedParentCandidate>();

    for (const q of queries.slice(0, 4)) {
        const env = await executeCapability<
            { query: string; limit: number },
            { videos: ShortFormClipInput[] }
        >({
            capability: 'tiktok.search',
            input: { query: q, limit: 20 },
            triggerSource: 'source_graph_short_form_bridge',
        });
        if (env.status !== 'ok' || !env.payload) continue;

        for (const clip of env.payload.videos) {
            const resolved = resolveParentFromShortFormClip(clip);
            if (!resolved || resolved.bridgeProvenance.resolution_confidence < MIN_RESOLUTION_CONFIDENCE) {
                continue;
            }
            edges.push({
                from: resolved.bridgeProvenance.bridge_handle_key,
                to: resolved.canonicalKey,
                weight: 1,
            });
            const existing = byKey.get(resolved.canonicalKey);
            if (!existing || resolved.bridgeProvenance.sample_clip_views_max > existing.bridgeProvenance.sample_clip_views_max) {
                byKey.set(resolved.canonicalKey, resolved);
            }
        }
    }

    return { edges, candidates: [...byKey.values()] };
}
