import { z } from 'zod';

export const tiktokSearchInputSchema = z.object({
    query: z.string().min(1),
    limit: z.number().int().min(1).max(30).default(20),
});

export const tiktokSearchOutputSchema = z.object({
    videos: z.array(z.object({
        id: z.string().min(1),
        url: z.string().optional().nullable(),
        description: z.string().optional().nullable(),
        author_handle: z.string().optional().nullable(),
        author_followers: z.coerce.number().optional().nullable(),
        views: z.coerce.number().optional().default(0),
        likes: z.coerce.number().optional().default(0),
        comments: z.coerce.number().optional().default(0),
        duration_sec: z.coerce.number().optional().nullable(),
    })),
});

export const tiktokTranscriptInputSchema = z.object({
    url: z.string().url(),
});

export const tiktokTranscriptOutputSchema = z.object({
    text: z.string().default(''),
    language: z.string().optional().nullable(),
});

export const instagramProfilePostsInputSchema = z.object({
    handle: z.string().min(1),
    limit: z.number().int().min(1).max(30).default(12),
});

export const instagramProfilePostsOutputSchema = z.object({
    posts: z.array(z.object({
        id: z.string().min(1),
        caption: z.string().optional().nullable(),
        url: z.string().optional().nullable(),
        likes: z.coerce.number().optional().default(0),
        comments: z.coerce.number().optional().default(0),
    })),
});

export function extractTikTokSearchRaw(rawBody: unknown): unknown {
    if (!rawBody || typeof rawBody !== 'object') return rawBody;
    const obj = rawBody as Record<string, unknown>;
    const inner = (
        obj.output && typeof obj.output === 'object'
            ? obj.output
            : obj.data && typeof obj.data === 'object'
              ? obj.data
              : obj
    ) as Record<string, unknown>;
    const rawVideos = Array.isArray(inner.videos) ? inner.videos : Array.isArray(inner.items) ? inner.items : null;
    if (!rawVideos) return rawBody;
    return {
        videos: rawVideos.map((entry) => {
            if (!entry || typeof entry !== 'object') return entry;
            const v = entry as Record<string, unknown>;
            const auth = v.author && typeof v.author === 'object' ? (v.author as Record<string, unknown>) : null;
            return {
                ...v,
                description: v.description ?? v.text ?? null,
                author_handle: v.author_handle ?? auth?.handle ?? null,
                duration_sec: v.duration_sec ?? v.durationSeconds ?? null,
            };
        }),
    };
}
