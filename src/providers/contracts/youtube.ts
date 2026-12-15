import { z } from 'zod';
import type { RawFetchedItem } from '../../fetchers/types.js';
import type { CapabilityEnvelope } from '../types.js';
import { buildProviderProvenance, normalizeIsoDate, normalizeNfcText } from './common.js';

export const youtubeChannelVideosInputSchema = z.object({
    channelId: z.string().min(1),
    limit: z.number().int().min(1).max(50).default(10),
});

export type YouTubeChannelVideosInput = z.infer<typeof youtubeChannelVideosInputSchema>;

export const youtubeVideoItemSchema = z.object({
    id: z.string().min(1),
    title: z.string().default(''),
    description: z.string().optional().nullable(),
    url: z.string().optional().nullable(),
    channel_title: z.string().optional().nullable(),
    channel_id: z.string().optional().nullable(),
    published_at: z.union([z.string(), z.number()]).optional().nullable(),
    thumbnail_url: z.string().optional().nullable(),
    duration_sec: z.coerce.number().optional().nullable(),
    views: z.coerce.number().optional().default(0),
    likes: z.coerce.number().optional().default(0),
    comments: z.coerce.number().optional().default(0),
});

export const youtubeChannelVideosOutputSchema = z.object({
    videos: z.array(youtubeVideoItemSchema),
});

export type YouTubeChannelVideosOutput = z.infer<typeof youtubeChannelVideosOutputSchema>;

export const youtubeTranscriptInputSchema = z.object({
    videoId: z.string().min(1),
    language: z.string().optional(),
});

export const transcriptSegmentSchema = z.object({
    start_ms: z.coerce.number().min(0),
    end_ms: z.coerce.number().min(0),
    text: z.string(),
});

export const youtubeTranscriptOutputSchema = z.object({
    video_id: z.string().optional(),
    language: z.string().optional().nullable(),
    segments: z.array(transcriptSegmentSchema),
});

export const youtubeCommentsInputSchema = z.object({
    videoId: z.string().min(1),
    limit: z.number().int().min(1).max(50).default(20),
});

export const youtubeCommentsOutputSchema = z.object({
    comments: z.array(z.object({
        text: z.string(),
        likes: z.coerce.number().optional().default(0),
        published_at: z.union([z.string(), z.number()]).optional().nullable(),
    })),
});

function normalizeYouTubeVideoEntry(entry: unknown): unknown {
    if (!entry || typeof entry !== 'object') return entry;
    const v = entry as Record<string, unknown>;
    const chan = v.channel && typeof v.channel === 'object' ? (v.channel as Record<string, unknown>) : null;
    const auth = v.author && typeof v.author === 'object' ? (v.author as Record<string, unknown>) : null;
    return {
        ...v,
        description: v.description ?? v.text ?? null,
        channel_title: v.channel_title ?? chan?.name ?? auth?.displayName ?? auth?.handle ?? null,
        channel_id: v.channel_id ?? chan?.id ?? null,
        published_at: v.published_at ?? v.postedAt ?? null,
        thumbnail_url: v.thumbnail_url ?? v.thumbnailUrl ?? null,
        duration_sec: v.duration_sec ?? v.durationSeconds ?? null,
    };
}

export function extractYouTubeVideosRaw(rawBody: unknown): unknown {
    if (!rawBody || typeof rawBody !== 'object') return rawBody;
    const obj = rawBody as Record<string, unknown>;
    const inner = (
        obj.output && typeof obj.output === 'object'
            ? obj.output
            : obj.data && typeof obj.data === 'object'
              ? obj.data
              : obj
    ) as Record<string, unknown>;
    if (Array.isArray(inner.videos)) return { videos: inner.videos.map(normalizeYouTubeVideoEntry) };
    if (Array.isArray(inner.items)) return { videos: inner.items.map(normalizeYouTubeVideoEntry) };
    if (Array.isArray(rawBody)) return { videos: rawBody.map(normalizeYouTubeVideoEntry) };
    return rawBody;
}

export function extractYouTubeTranscriptRaw(rawBody: unknown): unknown {
    if (!rawBody || typeof rawBody !== 'object') return rawBody;
    const obj = rawBody as Record<string, unknown>;
    const inner = (
        obj.output && typeof obj.output === 'object'
            ? obj.output
            : obj.data && typeof obj.data === 'object'
              ? obj.data
              : obj
    ) as Record<string, unknown>;
    const rawSegs = Array.isArray(inner.segments) ? inner.segments : [];
    const segments = rawSegs.map((seg) => {
        if (!seg || typeof seg !== 'object') return seg;
        const s = seg as Record<string, unknown>;
        const startMs = Number(s.start_ms ?? s.startMs ?? 0);
        const durMs = Number(s.durationMs ?? s.duration_ms ?? 0);
        const endMs = s.end_ms ?? s.endMs ?? (Number.isFinite(startMs + durMs) ? startMs + durMs : startMs);
        return {
            start_ms: startMs,
            end_ms: Number(endMs),
            text: String(s.text ?? ''),
        };
    });
    return {
        video_id: inner.video_id ?? inner.videoId,
        language: inner.language ?? null,
        segments,
    };
}

export function normalizeYouTubeVideosToRawItems(
    output: YouTubeChannelVideosOutput,
    channelIdFallback: string,
    env: Pick<CapabilityEnvelope<YouTubeChannelVideosOutput>, 'adapter_id' | 'tier_used' | 'cached' | 'settled_cost_usd'>,
): RawFetchedItem[] {
    const fetchedAt = new Date().toISOString();
    const prov = buildProviderProvenance(env);
    return output.videos.map((v) => {
        const title = normalizeNfcText(v.title, 400);
        const desc = normalizeNfcText(v.description ?? '');
        return {
            externalId: v.id,
            sourceType: 'YOUTUBE',
            url: v.url || `https://www.youtube.com/watch?v=${v.id}`,
            title,
            content: desc || title,
            excerpt: (desc || title).slice(0, 300),
            author: normalizeNfcText(v.channel_title ?? channelIdFallback),
            publishedAt: normalizeIsoDate(v.published_at),
            thumbnailUrl: v.thumbnail_url ?? undefined,
            duration: typeof v.duration_sec === 'number' && v.duration_sec > 0 ? Math.round(v.duration_sec) : undefined,
            engagement: {
                views: v.views ?? 0,
                likes: v.likes ?? 0,
                comments: v.comments ?? 0,
            },
            metadata: {
                videoId: v.id,
                channelId: v.channel_id ?? channelIdFallback,
                provider_provenance: prov,
            },
            fetchedAt,
        };
    });
}
