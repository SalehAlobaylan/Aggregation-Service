import { z } from 'zod';

export const webSearchInputSchema = z.object({
    query: z.string().min(1),
    maxResults: z.number().int().min(1).max(30).default(10),
    language: z.string().optional(),
});

export const webSearchOutputSchema = z.object({
    results: z.array(z.object({
        url: z.string().url(),
        title: z.string().optional().nullable(),
        snippet: z.string().optional().nullable(),
        published_at: z.union([z.string(), z.number()]).optional().nullable(),
    })),
});

export const webExtractInputSchema = z.object({
    url: z.string().url(),
});

export const webExtractOutputSchema = z.object({
    url: z.string().url(),
    title: z.string().optional().nullable(),
    content: z.string().default(''),
});

export function extractSearchResultsRaw(rawBody: unknown): unknown {
    if (!rawBody || typeof rawBody !== 'object') return rawBody;
    const obj = rawBody as Record<string, unknown>;
    const inner = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
    if (Array.isArray(inner.results)) return { results: inner.results };
    if (Array.isArray(inner.organic)) return { results: inner.organic };
    if (Array.isArray(rawBody)) return { results: rawBody };
    return rawBody;
}
