import { z } from 'zod';
import type { RawFetchedItem } from '../../fetchers/types.js';
import type { CapabilityEnvelope } from '../types.js';
import { buildProviderProvenance, normalizeIsoDate, normalizeNfcText } from './common.js';

export const redditSubredditInputSchema = z.object({
    subreddit: z.string().min(1),
    sortBy: z.enum(['hot', 'new', 'top', 'rising']).default('hot'),
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().optional(),
});

export type RedditSubredditInput = z.infer<typeof redditSubredditInputSchema>;

export const redditPostSchema = z.object({
    id: z.string().min(1),
    title: z.string().default(''),
    selftext: z.string().optional().nullable(),
    body: z.string().optional().nullable(),
    author: z.string().optional().nullable(),
    subreddit: z.string().optional().nullable(),
    permalink: z.string().optional().nullable(),
    url: z.string().optional().nullable(),
    score: z.coerce.number().optional().default(0),
    num_comments: z.coerce.number().optional().default(0),
    created_utc: z.union([z.number(), z.string()]).optional().nullable(),
    created_at: z.union([z.number(), z.string()]).optional().nullable(),
    thumbnail: z.string().optional().nullable(),
    flair: z.string().optional().nullable(),
});

export const redditPostsOutputSchema = z.object({
    posts: z.array(redditPostSchema),
    next_cursor: z.string().optional().nullable(),
});

export type RedditPostsOutput = z.infer<typeof redditPostsOutputSchema>;

function normalizeRedditPostEntry(entry: unknown): unknown {
    if (!entry || typeof entry !== 'object') return entry;
    const p = entry as Record<string, unknown>;
    const rawAuthor = p.author;
    let author: string | null | undefined;
    if (rawAuthor && typeof rawAuthor === 'object') {
        const a = rawAuthor as Record<string, unknown>;
        author = String(a.handle ?? a.displayName ?? a.name ?? 'unknown');
    } else if (typeof rawAuthor === 'string') {
        author = rawAuthor;
    } else {
        author = null;
    }
    return {
        ...p,
        selftext: p.selftext ?? p.body ?? p.text ?? null,
        author,
        score: p.score ?? p.likes ?? 0,
        num_comments: p.num_comments ?? p.comments ?? 0,
        created_at: p.created_at ?? p.created_utc ?? p.postedAt ?? null,
        thumbnail: p.thumbnail ?? p.thumbnailUrl ?? null,
    };
}

export function extractRedditPostsRaw(rawBody: unknown): unknown {
    if (!rawBody || typeof rawBody !== 'object') return rawBody;
    const obj = rawBody as Record<string, unknown>;
    const inner = (
        obj.output && typeof obj.output === 'object'
            ? obj.output
            : obj.data && typeof obj.data === 'object'
              ? obj.data
              : obj
    ) as Record<string, unknown>;
    if (Array.isArray(inner.posts)) {
        return {
            posts: inner.posts.map(normalizeRedditPostEntry),
            next_cursor: inner.next_cursor ?? inner.after ?? undefined,
        };
    }
    if (Array.isArray(inner.items)) {
        return {
            posts: inner.items.map(normalizeRedditPostEntry),
            next_cursor: inner.next_cursor ?? inner.after ?? undefined,
        };
    }
    if (Array.isArray(rawBody)) {
        return { posts: rawBody.map(normalizeRedditPostEntry) };
    }
    return rawBody;
}

const DIRECT_IMAGE_URL_RE =
    /https?:\/\/(?:i\.redd\.it|preview\.redd\.it|external-preview\.redd\.it|i\.imgur\.com)\/[^\s"'<>)]+|https?:\/\/[^\s"'<>)]+\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>)]*)?/i;

export function extractRedditThumbnailUrl(p: {
    thumbnail?: string | null;
    url?: string | null;
    selftext?: string | null;
    body?: string | null;
}): string | undefined {
    const thumb = typeof p.thumbnail === 'string' ? p.thumbnail.trim() : '';
    if (thumb.startsWith('http://') || thumb.startsWith('https://')) {
        return thumb;
    }
    const postUrl = typeof p.url === 'string' ? p.url.trim() : '';
    if (postUrl && DIRECT_IMAGE_URL_RE.test(postUrl)) {
        const match = postUrl.match(DIRECT_IMAGE_URL_RE);
        if (match?.[0]) return match[0];
    }
    const text = `${p.selftext ?? ''} ${p.body ?? ''}`;
    const embedded = text.match(DIRECT_IMAGE_URL_RE);
    if (embedded?.[0]) {
        return embedded[0].replace(/&amp;/g, '&');
    }
    return undefined;
}

export function normalizeRedditPostsToRawItems(
    output: RedditPostsOutput,
    subredditFallback: string,
    minScore: number,
    env: Pick<CapabilityEnvelope<RedditPostsOutput>, 'adapter_id' | 'tier_used' | 'cached' | 'settled_cost_usd'>,
): { items: RawFetchedItem[]; skipped: number } {
    const items: RawFetchedItem[] = [];
    let skipped = 0;
    const fetchedAt = new Date().toISOString();
    const prov = buildProviderProvenance(env);

    for (const p of output.posts) {
        if ((p.score ?? 0) < minScore) {
            skipped++;
            continue;
        }
        const title = normalizeNfcText(p.title, 400);
        const body = normalizeNfcText(p.selftext ?? p.body ?? title);
        const sub = normalizeNfcText(p.subreddit ?? subredditFallback);
        const permalink = p.permalink
            ? (p.permalink.startsWith('http') ? p.permalink : `https://reddit.com${p.permalink}`)
            : (p.url || `https://reddit.com/r/${sub}/comments/${p.id}`);

        items.push({
            externalId: p.id,
            sourceType: 'REDDIT',
            url: permalink,
            title: title || body.slice(0, 120),
            content: body || title,
            excerpt: (body || title).slice(0, 300),
            author: normalizeNfcText(p.author ?? 'unknown'),
            publishedAt: normalizeIsoDate(p.created_utc ?? p.created_at),
            thumbnailUrl: extractRedditThumbnailUrl(p),
            engagement: {
                score: p.score ?? 0,
                comments: p.num_comments ?? 0,
            },
            metadata: {
                subreddit: sub,
                flair: p.flair ?? undefined,
                provider_provenance: prov,
            },
            fetchedAt,
        });
    }
    return { items, skipped };
}
