/**
 * Plan 05 — Social Pulse, PII Scrubber, Dense Cosine Clustering & Comment-News Normalization.
 */

import { cmsClient } from '../cms/client.js';
import { executeCapability } from '../providers/index.js';
import { generateEmbeddingViaEnrichment } from '../ai/enrichment-client.js';
import { logger } from '../observability/logger.js';

export type SocialIntentKind =
    | 'asked_for'
    | 'complained_about'
    | 'loved'
    | 'breaking_chatter'
    | 'noise';

export interface RawSocialUtterance {
    text: string;
    platform: 'youtube' | 'reddit' | 'tiktok';
    engagement?: number;
    intentHint?: SocialIntentKind;
    embedding?: number[];
}

export interface NormalizedDemandCluster {
    window_bucket: string;
    intent_kind: Exclude<SocialIntentKind, 'noise'>;
    label_ar: string;
    label_en: string;
    embedding?: number[];
    embedding_model?: string;
    mention_count: number;
    source_platform_count: number;
    source_platforms: string[];
    momentum_score: number;
    sanitized_examples: string[];
}

export interface NormalizedCommentNewsItem {
    type: 'NEWS';
    format: 'COMMENT';
    title: string;
    body_text: string;
    excerpt: string;
    source_platform: 'reddit' | 'tiktok' | 'youtube';
    original_url: string;
    published_at: string;
    media_url: null; // Pods quarantine: strictly text-only NEWS commentary
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const HANDLE_RE = /(?:^|[\s(])(?:@[A-Za-z0-9_\u0600-\u06FF.-]{2,}|u\/[A-Za-z0-9_-]{2,})/g;
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const PHONE_RE = /(?:\+\d{1,3}[\s-]?)?(?:05\d{8}|\d{3}[\s-]?\d{3}[\s-]?\d{3,4})/g;
const CTRL_RE = /[\u0000-\u001F\u007F-\u009F]/g;

/**
 * Strip all PII (@handles, u/usernames, emails, Saudi/international phone numbers, URLs)
 * and normalize to Unicode NFC before any cluster leaves Aggregation for CMS.
 */
export function scrubSocialPII(raw: string): string {
    let clean = (raw ?? '').normalize('NFC');
    clean = clean.replace(URL_RE, ' ');
    clean = clean.replace(EMAIL_RE, ' ');
    clean = clean.replace(HANDLE_RE, ' ');
    clean = clean.replace(PHONE_RE, ' ');
    clean = clean.replace(CTRL_RE, ' ');
    clean = clean.replace(/\s+/g, ' ').trim();
    if (clean.length > 240) {
        clean = clean.slice(0, 240).trim();
    }
    return clean;
}

export function containsRawPII(text: string): boolean {
    if (!text) return false;
    EMAIL_RE.lastIndex = 0;
    HANDLE_RE.lastIndex = 0;
    URL_RE.lastIndex = 0;
    PHONE_RE.lastIndex = 0;
    return (
        EMAIL_RE.test(text) ||
        HANDLE_RE.test(text) ||
        URL_RE.test(text) ||
        PHONE_RE.test(text)
    );
}

export function classifyIntentHeuristic(text: string): SocialIntentKind {
    const lower = text.toLowerCase();
    if (text.length < 12) return 'noise';
    if (/(?:نريد|نبي|ممكن حلقة|تكلموا عن|اشرحوا|could you cover|please make|deep dive on|topic request)/i.test(lower)) {
        return 'asked_for';
    }
    if (/(?:مشكلة|سيء|ممل|طويل جداً|complaint|disappointed|bad audio|too long)/i.test(lower)) {
        return 'complained_about';
    }
    if (/(?:عاجل|الآن|أخبار|breaking|just happened|announced)/i.test(lower)) {
        return 'breaking_chatter';
    }
    if (/(?:رائع|ممتاز|أفضل حلقة|شكراً|amazing|loved this|best episode)/i.test(lower)) {
        return 'loved';
    }
    return 'noise';
}

export function cosineSimilarity(a: number[], b: number[]): number {
    if (!a.length || a.length !== b.length) return 0;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
        const av = a[i]!;
        const bv = b[i]!;
        dot += av * bv;
        na += av * av;
        nb += bv * bv;
    }
    if (na === 0 || nb === 0) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function clusterDemandSignals(
    utterances: Array<{
        cleanText: string;
        platform: 'youtube' | 'reddit' | 'tiktok';
        intent: Exclude<SocialIntentKind, 'noise'>;
        embedding: number[];
        engagement?: number;
    }>,
    opts: { threshold?: number; windowBucket?: string; embeddingModel?: string } = {},
): NormalizedDemandCluster[] {
    const threshold = opts.threshold ?? 0.78;
    const windowBucket = opts.windowBucket ?? new Date().toISOString();
    const embeddingModel = opts.embeddingModel ?? 'Qwen/Qwen3-Embedding-0.6B';

    interface ClusterAcc {
        intent: Exclude<SocialIntentKind, 'noise'>;
        centroid: number[];
        count: number;
        platforms: Set<string>;
        engagementSum: number;
        examples: string[];
    }

    const clusters: ClusterAcc[] = [];

    for (const u of utterances) {
        if (!u.cleanText || containsRawPII(u.cleanText) || !u.embedding.length) continue;

        let matched: ClusterAcc | null = null;
        let bestSim = -1;
        for (const c of clusters) {
            if (c.intent !== u.intent) continue;
            const sim = cosineSimilarity(c.centroid, u.embedding);
            if (sim >= threshold && sim > bestSim) {
                bestSim = sim;
                matched = c;
            }
        }

        if (matched) {
            const n = matched.count;
            for (let i = 0; i < matched.centroid.length; i++) {
                matched.centroid[i] = ((matched.centroid[i]! * n) + u.embedding[i]!) / (n + 1);
            }
            matched.count += 1;
            matched.platforms.add(u.platform);
            matched.engagementSum += Math.max(0, u.engagement ?? 0);
            if (matched.examples.length < 3 && !matched.examples.includes(u.cleanText)) {
                matched.examples.push(u.cleanText);
            }
        } else {
            clusters.push({
                intent: u.intent,
                centroid: [...u.embedding],
                count: 1,
                platforms: new Set([u.platform]),
                engagementSum: Math.max(0, u.engagement ?? 0),
                examples: [u.cleanText],
            });
        }
    }

    return clusters
        .map((c) => {
            const label = (c.examples[0] ?? '').slice(0, 80);
            const rawMomentum =
                (Math.log1p(c.count) / Math.log1p(30)) * 0.55 +
                (Math.min(3, c.platforms.size) / 3) * 0.30 +
                (Math.log1p(c.engagementSum) / Math.log1p(1000)) * 0.15;
            return {
                window_bucket: windowBucket,
                intent_kind: c.intent,
                label_ar: label,
                label_en: label,
                embedding: c.centroid,
                embedding_model: embeddingModel,
                mention_count: c.count,
                source_platform_count: c.platforms.size,
                source_platforms: Array.from(c.platforms).sort(),
                momentum_score: Math.round(Math.min(1, Math.max(0, rawMomentum)) * 1000) / 1000,
                sanitized_examples: c.examples,
            };
        })
        .sort((a, b) => b.momentum_score - a.momentum_score);
}

/**
 * Normalize a high-score Reddit discussion or corroborated TikTok commentary
 * transcript into a strictly text-only NEWS item (format=COMMENT).
 * Zero Pods media URLs or artifacts may ever be attached.
 */
export function normalizeCommentNewsItem(args: {
    title: string;
    bodyText: string;
    platform: 'reddit' | 'tiktok' | 'youtube';
    originalUrl: string;
    publishedAt?: string;
}): NormalizedCommentNewsItem {
    const cleanTitle = scrubSocialPII(args.title).slice(0, 160);
    const cleanBody = scrubSocialPII(args.bodyText);
    return {
        type: 'NEWS',
        format: 'COMMENT',
        title: cleanTitle,
        body_text: cleanBody,
        excerpt: cleanBody.slice(0, 220),
        source_platform: args.platform,
        original_url: args.originalUrl,
        published_at: args.publishedAt ?? new Date().toISOString(),
        media_url: null,
    };
}

/**
 * Bounded Social Pulse sweep: no-op unless tenant policy enables Social Pulse.
 */
export async function runSocialPulseSweep(args: {
    tenantId?: string;
    youtubeVideoIds?: string[];
    subreddits?: string[];
}): Promise<{ ran: boolean; clustersPosted: number }> {
    const tenantId = args.tenantId ?? 'default';
    let policy;
    try {
        policy = await cmsClient.getSocialPulsePolicy(tenantId);
    } catch {
        return { ran: false, clustersPosted: 0 };
    }
    if (!policy?.enabled) {
        return { ran: false, clustersPosted: 0 };
    }

    const utterances: RawSocialUtterance[] = [];

    for (const videoId of (args.youtubeVideoIds ?? []).slice(0, 5)) {
        try {
            const res = await executeCapability<{ videoId: string; limit: number }, { comments?: Array<{ text: string; likes?: number }> }>({
                capability: 'youtube.comments',
                input: { videoId, limit: 20 },
                tenantId,
            });
            if (res.status === 'ok' && res.payload?.comments) {
                for (const c of res.payload.comments) {
                    utterances.push({ text: c.text, platform: 'youtube', engagement: c.likes ?? 0 });
                }
            }
        } catch {
            // graceful degradation
        }
    }

    const retained: Array<{
        cleanText: string;
        platform: 'youtube' | 'reddit' | 'tiktok';
        intent: Exclude<SocialIntentKind, 'noise'>;
        embedding: number[];
        engagement?: number;
    }> = [];

    for (const u of utterances.slice(0, 60)) {
        const cleanText = scrubSocialPII(u.text);
        if (!cleanText || containsRawPII(cleanText)) continue;
        const intent = u.intentHint ?? classifyIntentHeuristic(cleanText);
        if (intent === 'noise') continue;
        try {
            const emb = u.embedding ?? (await generateEmbeddingViaEnrichment(cleanText));
            if (Array.isArray(emb) && emb.length > 0) {
                retained.push({ cleanText, platform: u.platform, intent, embedding: emb, engagement: u.engagement });
            }
        } catch {
            // skip unembeddable item
        }
    }

    if (retained.length === 0) {
        return { ran: true, clustersPosted: 0 };
    }

    const clusters = clusterDemandSignals(retained);
    if (clusters.length === 0) {
        return { ran: true, clustersPosted: 0 };
    }

    try {
        const res = await cmsClient.postSocialPulseSignals({
            tenant_id: tenantId,
            signals: clusters as unknown as Record<string, unknown>[],
        });
        logger.info('Social pulse sweep posted demand clusters', {
            tenantId,
            accepted: res.accepted,
            proposalsCreated: res.proposals_created,
        });
        return { ran: true, clustersPosted: res.accepted };
    } catch (err) {
        logger.warn('Failed to post social pulse clusters to CMS', {
            tenantId,
            error: err instanceof Error ? err.message : String(err),
        });
        return { ran: true, clustersPosted: 0 };
    }
}
