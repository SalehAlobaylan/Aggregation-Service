/**
 * Plan 03 — Arabic & Bilingual Comment-Timestamp Anchor Normalization.
 *
 * Parses listener-pinned timestamps from top YouTube comments ("14:22 أفضل كلام في الحلقة"),
 * clamps them inside valid media bounds, clusters nearby mentions (±15s), strips PII /
 * prompt-injection patterns, and caps output at 15 anchors for Enrichment chapter planning.
 */

import type { z } from 'zod';
import { executeCapability } from '../providers/index.js';
import type { youtubeCommentsInputSchema, youtubeCommentsOutputSchema } from '../providers/contracts/youtube.js';

type YouTubeCommentsInput = z.infer<typeof youtubeCommentsInputSchema>;
type YouTubeCommentsOutput = z.infer<typeof youtubeCommentsOutputSchema>;

export interface NormalizedCommentAnchor {
    timestamp_ms: number;
    like_weight: number;
    cluster_count: number;
    excerpt_clean: string; // sanitized, <= 120 chars, untrusted data
}

export interface RawCommentInput {
    text: string;
    likeCount?: number;
}

const ARABIC_INDIC_MAP: Record<string, string> = {
    '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
    '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
    '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
    '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

const TIMESTAMP_REGEX = /(?<!\d)(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?!\d)/g;
const CLUSTER_WINDOW_MS = 15_000;
const TAIL_MARGIN_MS = 15_000;
const MAX_EXCERPT_CHARS = 120;
const MAX_ANCHORS = 15;

export function normalizeArabicDigits(text: string): string {
    return text.replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_INDIC_MAP[ch] ?? ch);
}

/**
 * Strip @handles, URLs, emojis/control chars, and neutralize common prompt-injection
 * phrases before passing untrusted comment excerpts to Enrichment.
 */
export function sanitizeAnchorExcerpt(raw: string): string {
    let clean = normalizeArabicDigits(raw);
    // Strip URLs
    clean = clean.replace(/https?:\/\/\S+/gi, ' ');
    clean = clean.replace(/\bwww\.\S+/gi, ' ');
    // Strip @handles and email addresses
    clean = clean.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, ' ');
    clean = clean.replace(/@[\w\u0600-\u06FF.-]+/g, ' ');
    // Strip control chars and extended emojis/pictographs
    clean = clean.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
    clean = clean.replace(/\p{Extended_Pictographic}/gu, ' ');
    // Neutralize obvious prompt-injection directives
    clean = clean.replace(
        /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|(?:system|assistant|developer)\s*:|you\s+are\s+now\b)/gi,
        ' ',
    );
    // Collapse whitespace and trim
    clean = clean.replace(/\s+/g, ' ').trim();
    if (clean.length > MAX_EXCERPT_CHARS) {
        clean = clean.slice(0, MAX_EXCERPT_CHARS).trim();
    }
    return clean;
}

interface RawAnchorMention {
    timestamp_ms: number;
    like_weight: number;
    likes: number;
    excerpt_clean: string;
}

export function extractTimestampAnchorsFromComments(
    comments: RawCommentInput[],
    parentDurationMs: number,
): NormalizedCommentAnchor[] {
    if (!comments.length || parentDurationMs <= TAIL_MARGIN_MS) {
        return [];
    }

    const maxValidMs = parentDurationMs - TAIL_MARGIN_MS;
    const mentions: RawAnchorMention[] = [];

    for (const comment of comments) {
        if (!comment?.text) continue;
        const normalized = normalizeArabicDigits(comment.text);
        const likes = Math.max(0, Number(comment.likeCount ?? 0) || 0);
        const likeWeight = Math.log1p(likes);
        const excerptClean = sanitizeAnchorExcerpt(comment.text);

        TIMESTAMP_REGEX.lastIndex = 0;
        let match: RegExpExecArray | null;
        const seenInComment = new Set<number>();

        while ((match = TIMESTAMP_REGEX.exec(normalized)) !== null) {
            const hasHours = match[1] !== undefined;
            const h = hasHours ? Number(match[1]) : 0;
            const m = Number(match[2]);
            const s = Number(match[3]);

            if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) continue;
            if (s >= 60) continue;
            if (hasHours && m >= 60) continue;
            // Without hours, reject implausible >= 600 minutes
            if (!hasHours && m >= 600) continue;

            const tsMs = ((h * 3600) + (m * 60) + s) * 1000;
            if (tsMs < 0 || tsMs >= maxValidMs) continue;
            if (seenInComment.has(tsMs)) continue;
            seenInComment.add(tsMs);

            mentions.push({
                timestamp_ms: tsMs,
                like_weight: likeWeight,
                likes,
                excerpt_clean: excerptClean,
            });
        }
    }

    if (mentions.length === 0) return [];

    // Sort chronologically for ±15s window clustering
    mentions.sort((a, b) => a.timestamp_ms - b.timestamp_ms);

    interface Cluster {
        weightedTsSum: number;
        weightSum: number;
        likeWeightSum: number;
        count: number;
        centroidMs: number;
        bestLikes: number;
        bestExcerpt: string;
    }

    const clusters: Cluster[] = [];

    for (const m of mentions) {
        const w = Math.max(0.1, m.like_weight + 0.1);
        const last = clusters[clusters.length - 1];
        if (last && Math.abs(m.timestamp_ms - last.centroidMs) <= CLUSTER_WINDOW_MS) {
            last.weightedTsSum += m.timestamp_ms * w;
            last.weightSum += w;
            last.likeWeightSum += m.like_weight;
            last.count += 1;
            last.centroidMs = Math.round(last.weightedTsSum / last.weightSum);
            if (m.likes > last.bestLikes || (!last.bestExcerpt && m.excerpt_clean)) {
                last.bestLikes = m.likes;
                last.bestExcerpt = m.excerpt_clean;
            }
        } else {
            clusters.push({
                weightedTsSum: m.timestamp_ms * w,
                weightSum: w,
                likeWeightSum: m.like_weight,
                count: 1,
                centroidMs: m.timestamp_ms,
                bestLikes: m.likes,
                bestExcerpt: m.excerpt_clean,
            });
        }
    }

    return clusters
        .map((c) => ({
            timestamp_ms: c.centroidMs,
            like_weight: Math.round(c.likeWeightSum * 1000) / 1000,
            cluster_count: c.count,
            excerpt_clean: c.bestExcerpt,
        }))
        .sort((a, b) => {
            if (b.like_weight !== a.like_weight) return b.like_weight - a.like_weight;
            if (b.cluster_count !== a.cluster_count) return b.cluster_count - a.cluster_count;
            return a.timestamp_ms - b.timestamp_ms;
        })
        .slice(0, MAX_ANCHORS);
}

/**
 * Extract a YouTube 11-character video ID from standard watch, youtu.be, or shorts URLs.
 */
export function extractYouTubeVideoId(url: string | null | undefined): string | null {
    if (!url) return null;
    try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase();
        if (host.includes('youtu.be')) {
            const seg = parsed.pathname.split('/').filter(Boolean)[0];
            return seg && /^[a-zA-Z0-9_-]{11}$/.test(seg) ? seg : null;
        }
        if (host.includes('youtube.com')) {
            const v = parsed.searchParams.get('v');
            if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
            const parts = parsed.pathname.split('/').filter(Boolean);
            if (parts.length >= 2 && (parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live')) {
                return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]!) ? parts[1]! : null;
            }
        }
    } catch {
        // ignore invalid URL
    }
    return null;
}

/**
 * Harvest top-20 YouTube comments via Plan 01 capability mesh and normalize timestamp anchors.
 * Gracefully degrades to [] whenever comments are disabled, unconfigured, or unavailable.
 */
export async function harvestYouTubeCommentAnchors(
    videoId: string,
    parentDurationMs: number,
    tenantId = 'default',
): Promise<NormalizedCommentAnchor[]> {
    if (!videoId || parentDurationMs <= TAIL_MARGIN_MS) return [];
    try {
        const res = await executeCapability<YouTubeCommentsInput, YouTubeCommentsOutput>({
            capability: 'youtube.comments',
            input: { videoId, limit: 20 },
            tenantId,
        });
        if (res.status !== 'ok' || !res.payload || !Array.isArray(res.payload.comments) || res.payload.comments.length === 0) {
            return [];
        }
        return extractTimestampAnchorsFromComments(
            res.payload.comments.map((c) => ({ text: c.text, likeCount: c.likes })),
            parentDurationMs,
        );
    } catch {
        return [];
    }
}
