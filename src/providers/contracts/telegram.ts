import { z } from 'zod';
import type { RawFetchedItem } from '../../fetchers/types.js';
import type { CapabilityEnvelope } from '../types.js';
import { buildProviderProvenance, normalizeIsoDate, normalizeNfcText } from './common.js';

export const telegramChannelPostsInputSchema = z.object({
    channelUsername: z.string().min(1),
    limit: z.number().int().min(1).max(100).default(25),
});

export type TelegramChannelPostsInput = z.infer<typeof telegramChannelPostsInputSchema>;

export const telegramPostSchema = z.object({
    id: z.union([z.string(), z.number()]).transform((v) => String(v)),
    text: z.string().default(''),
    url: z.string().optional().nullable(),
    published_at: z.union([z.string(), z.number()]).optional().nullable(),
    views: z.coerce.number().optional().default(0),
});

export const telegramChannelPostsOutputSchema = z.object({
    posts: z.array(telegramPostSchema),
});

export type TelegramChannelPostsOutput = z.infer<typeof telegramChannelPostsOutputSchema>;

export function extractTelegramPostsRaw(rawBody: unknown): unknown {
    if (!rawBody || typeof rawBody !== 'object') return rawBody;
    const obj = rawBody as Record<string, unknown>;
    const inner = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
    if (Array.isArray(inner.posts)) return { posts: inner.posts };
    if (Array.isArray(inner.messages)) return { posts: inner.messages };
    if (Array.isArray(rawBody)) return { posts: rawBody };
    return rawBody;
}

export function normalizeTelegramPostsToRawItems(
    output: TelegramChannelPostsOutput,
    channelUsername: string,
    minTextLength: number,
    env: Pick<CapabilityEnvelope<TelegramChannelPostsOutput>, 'adapter_id' | 'tier_used' | 'cached' | 'settled_cost_usd'>,
): { items: RawFetchedItem[]; skipped: number } {
    const items: RawFetchedItem[] = [];
    let skipped = 0;
    const fetchedAt = new Date().toISOString();
    const prov = buildProviderProvenance(env);
    const cleanChannel = channelUsername.replace(/^@/, '');

    for (const p of output.posts) {
        const text = normalizeNfcText(p.text);
        if (text.length < minTextLength) {
            skipped++;
            continue;
        }
        items.push({
            externalId: `${cleanChannel}:${p.id}`,
            sourceType: 'TELEGRAM',
            url: p.url || `https://t.me/${cleanChannel}/${p.id}`,
            title: text.slice(0, 120),
            content: text,
            excerpt: text.slice(0, 300),
            author: cleanChannel,
            publishedAt: normalizeIsoDate(p.published_at),
            engagement: { views: p.views ?? 0 },
            metadata: {
                channelUsername: cleanChannel,
                messageId: p.id,
                mediaKind: 'text',
                provider_provenance: prov,
            },
            fetchedAt,
        });
    }
    return { items, skipped };
}
