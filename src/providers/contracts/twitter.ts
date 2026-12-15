import { z } from 'zod';
import type { RawFetchedItem } from '../../fetchers/types.js';
import type { CapabilityEnvelope } from '../types.js';
import { buildProviderProvenance, normalizeIsoDate, normalizeNfcText } from './common.js';

export const twitterUserTweetsInputSchema = z.object({
    handle: z.string().min(1),
    limit: z.number().int().min(1).max(50).default(20),
});

export type TwitterUserTweetsInput = z.infer<typeof twitterUserTweetsInputSchema>;

export const tweetItemSchema = z.object({
    id: z.union([z.string(), z.number()]).transform((v) => String(v)),
    text: z.string().default(''),
    url: z.string().optional().nullable(),
    author_name: z.string().optional().nullable(),
    author_handle: z.string().optional().nullable(),
    created_at: z.union([z.string(), z.number()]).optional().nullable(),
    likes: z.coerce.number().optional().default(0),
    retweets: z.coerce.number().optional().default(0),
    replies: z.coerce.number().optional().default(0),
    is_retweet: z.boolean().optional().default(false),
    is_reply: z.boolean().optional().default(false),
});

export const twitterUserTweetsOutputSchema = z.object({
    tweets: z.array(tweetItemSchema),
});

export type TwitterUserTweetsOutput = z.infer<typeof twitterUserTweetsOutputSchema>;

export function extractTwitterTweetsRaw(rawBody: unknown): unknown {
    if (!rawBody || typeof rawBody !== 'object') return rawBody;
    const obj = rawBody as Record<string, unknown>;
    const inner = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
    if (Array.isArray(inner.tweets)) return { tweets: inner.tweets };
    if (Array.isArray(inner.posts)) return { tweets: inner.posts };
    if (Array.isArray(inner.results)) return { tweets: inner.results };
    if (Array.isArray(rawBody)) return { tweets: rawBody };
    return rawBody;
}

function idGt(a: string, b: string): boolean {
    try {
        return BigInt(a) > BigInt(b);
    } catch {
        return a > b;
    }
}

export function normalizeTweetsToRawItems(
    output: TwitterUserTweetsOutput,
    handle: string,
    opts: { cursor?: string; skipRetweets?: boolean; skipReplies?: boolean; minEngagement?: number },
    env: Pick<CapabilityEnvelope<TwitterUserTweetsOutput>, 'adapter_id' | 'tier_used' | 'cached' | 'settled_cost_usd'>,
): { items: RawFetchedItem[]; skipped: number; newestId?: string } {
    const items: RawFetchedItem[] = [];
    let skipped = 0;
    let newestId = opts.cursor || '0';
    const fetchedAt = new Date().toISOString();
    const prov = buildProviderProvenance(env);

    for (const t of output.tweets) {
        if (idGt(t.id, newestId)) newestId = t.id;
        if (opts.cursor && !idGt(t.id, opts.cursor)) { skipped++; continue; }
        if (opts.skipRetweets && t.is_retweet) { skipped++; continue; }
        if (opts.skipReplies && t.is_reply) { skipped++; continue; }
        if ((t.likes + t.retweets) < (opts.minEngagement ?? 0)) { skipped++; continue; }

        const text = normalizeNfcText(t.text);
        if (!text) { skipped++; continue; }

        const cleanHandle = (t.author_handle || handle).replace(/^@/, '');
        items.push({
            externalId: t.id,
            sourceType: 'TWITTER',
            url: t.url || `https://x.com/${cleanHandle}/status/${t.id}`,
            title: text.slice(0, 100),
            content: text,
            excerpt: text.slice(0, 280),
            author: normalizeNfcText(t.author_name || cleanHandle),
            publishedAt: normalizeIsoDate(t.created_at),
            engagement: { likes: t.likes, shares: t.retweets, comments: t.replies },
            metadata: {
                tweetId: t.id,
                authorUsername: cleanHandle,
                isRetweet: t.is_retweet,
                isReply: t.is_reply,
                provider_provenance: prov,
            },
            fetchedAt,
        });
    }

    return { items, skipped, newestId: newestId !== '0' ? newestId : undefined };
}
