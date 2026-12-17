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

function unwrapMonidContainer(rawBody: unknown): unknown {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) return rawBody;
    const obj = rawBody as Record<string, unknown>;
    const outer = obj.output !== undefined && obj.output !== null ? obj.output : obj;
    if (outer && typeof outer === 'object' && !Array.isArray(outer)) {
        const outerObj = outer as Record<string, unknown>;
        if (outerObj.data !== undefined && outerObj.data !== null) {
            return outerObj.data;
        }
    }
    return outer;
}

export function extractTikTokSearchRaw(rawBody: unknown): unknown {
    const unwrapped = unwrapMonidContainer(rawBody);
    const inner = unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped) ? (unwrapped as Record<string, unknown>) : null;
    const rawVideos = Array.isArray(unwrapped)
        ? unwrapped
        : inner && Array.isArray(inner.videos)
          ? inner.videos
          : inner && Array.isArray(inner.items)
            ? inner.items
            : inner && Array.isArray(inner.data)
              ? inner.data
              : null;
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

export const tiktokProfileVideosInputSchema = z.object({
    handle: z.string().min(1),
    limit: z.number().int().min(1).max(30).default(20),
});

export type TikTokProfileVideosInput = z.infer<typeof tiktokProfileVideosInputSchema>;

export const tiktokProfileVideoItemSchema = z.object({
    id: z.string().min(1),
    url: z.string().optional().nullable(),
    caption: z.string().optional().nullable(),
    author_handle: z.string().optional().nullable(),
    author_name: z.string().optional().nullable(),
    published_at: z.string().optional().nullable(),
    duration_sec: z.coerce.number().optional().nullable(),
    post_kind: z.enum(['video', 'carousel', 'image']).optional().default('video'),
    cover_image_url: z.string().optional().nullable(),
    slide_image_urls: z.array(z.string()).optional().default([]),
    shared_audio_id: z.string().optional().nullable(),
    transcript_text: z.string().optional().nullable(),
    language: z.string().optional().nullable(),
    views: z.coerce.number().optional().default(0),
    likes: z.coerce.number().optional().default(0),
    comments: z.coerce.number().optional().default(0),
    shares: z.coerce.number().optional().default(0),
});

export const tiktokProfileVideosOutputSchema = z.object({
    videos: z.array(tiktokProfileVideoItemSchema),
});

export type TikTokProfileVideosOutput = z.infer<typeof tiktokProfileVideosOutputSchema>;

function coerceIsoTimestamp(raw: unknown): string | null {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        const ms = raw > 1e12 ? raw : raw * 1000;
        return new Date(ms).toISOString();
    }
    return null;
}

function coerceOptionalString(raw: unknown): string | null {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    return null;
}

function normalizeTikTokPostKind(raw: unknown, slideCount: number): 'video' | 'carousel' | 'image' {
    if (raw === 'video' || raw === 'carousel' || raw === 'image') return raw;
    if (typeof raw === 'string') {
        const lower = raw.trim().toLowerCase();
        if (lower.includes('carousel') || lower.includes('slideshow') || lower.includes('album')) return 'carousel';
        if (lower.includes('photo') || lower.includes('image')) return slideCount >= 2 ? 'carousel' : 'image';
    }
    return slideCount >= 2 ? 'carousel' : 'video';
}

function coerceOptionalNumber(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string') {
        const cleaned = raw.trim().replace(/,/g, '');
        if (!cleaned) return null;
        if (/^\d+:\d{2}(?::\d{2})?$/.test(cleaned)) {
            const parts = cleaned.split(':').map(Number);
            if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
            if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
        }
        const compact = cleaned.match(/^([\d.]+)\s*([kmb])$/i);
        if (compact) {
            const n = Number(compact[1]);
            const mult = compact[2]!.toLowerCase() === 'b' ? 1e9 : compact[2]!.toLowerCase() === 'm' ? 1e6 : 1e3;
            if (Number.isFinite(n)) return Math.round(n * mult);
        }
        const stripped = cleaned.replace(/s$/i, '');
        const parsed = Number(stripped);
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

function coerceImageUrl(raw: unknown): string | null {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (raw && typeof raw === 'object') {
        const obj = raw as Record<string, unknown>;
        if (typeof obj.url === 'string' && obj.url.trim()) return obj.url.trim();
        if (typeof obj.src === 'string' && obj.src.trim()) return obj.src.trim();
        if (Array.isArray(obj.url_list)) {
            const first = obj.url_list.find((u): u is string => typeof u === 'string' && u.trim().length > 0);
            if (first) return first.trim();
        }
    }
    return null;
}

function tryParseJsonString(val: unknown): unknown {
    if (typeof val !== 'string') return val;
    const trimmed = val.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return val;
    try {
        return JSON.parse(trimmed);
    } catch {
        return val;
    }
}

function looksLikeVideoEntry(entry: unknown): boolean {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const v = entry as Record<string, unknown>;
    return Boolean(
        v.id ??
            v.video_id ??
            v.videoId ??
            v.aweme_id ??
            v.itemId ??
            v.webVideoUrl ??
            v.share_url ??
            v.play_count ??
            v.playCount ??
            v.duration_sec ??
            v.durationSeconds ??
            v.desc ??
            v.caption,
    );
}

function extractTikTokIdFromUrl(url: string | null): string {
    if (!url) return '';
    const match = url.match(/\/(?:video|photo)\/(\d+)/i);
    return match?.[1] ?? '';
}

function findRawVideoArray(rawBody: unknown): unknown[] | null {
    const root = tryParseJsonString(rawBody);
    if (Array.isArray(root)) return root;
    if (!root || typeof root !== 'object') return null;

    const queue: unknown[] = [root];
    const visited = new Set<object>();
    const listKeys = [
        'videos',
        'items',
        'posts',
        'aweme_list',
        'itemList',
        'videoList',
        'results',
        'profile_videos',
        'clips',
        'feed',
        'list',
        'entries',
        'records',
        'data',
    ];

    let steps = 0;
    while (queue.length > 0 && steps < 40) {
        steps++;
        const current = tryParseJsonString(queue.shift());
        if (!current || typeof current !== 'object' || visited.has(current)) continue;
        visited.add(current);

        if (Array.isArray(current)) {
            if (current.length === 0 || current.some(looksLikeVideoEntry)) {
                return current;
            }
            continue;
        }
        const obj = current as Record<string, unknown>;

        // First check known list keys at this level
        for (const key of listKeys) {
            const val = tryParseJsonString(obj[key]);
            if (Array.isArray(val)) return val;
        }

        // Then check any array property whose elements look like videos
        for (const val of Object.values(obj)) {
            const parsed = tryParseJsonString(val);
            if (Array.isArray(parsed) && parsed.length > 0 && parsed.some(looksLikeVideoEntry)) {
                return parsed;
            }
        }

        // Finally enqueue nested objects (prioritizing common wrapper keys)
        const entries = Object.entries(obj);
        const priority = new Set(['output', 'data', 'result', 'response', 'payload', 'body', 'user', 'profile']);
        entries.sort(([a], [b]) => Number(priority.has(b)) - Number(priority.has(a)));
        for (const [, val] of entries) {
            const parsed = tryParseJsonString(val);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                queue.push(parsed);
            }
        }
    }
    return null;
}

export function extractTikTokProfileVideosRaw(rawBody: unknown): unknown {
    const rawVideos = findRawVideoArray(rawBody);
    if (!rawVideos) return rawBody;
    return {
        videos: rawVideos
            .map((entry) => {
                if (!entry || typeof entry !== 'object') return null;
                const v = entry as Record<string, unknown>;
                const resolvedUrl = coerceOptionalString(
                    v.url ?? v.share_url ?? v.web_url ?? v.webVideoUrl ?? v.video_url ?? v.videoUrl ?? v.link,
                );
                const id = String(
                    v.id ?? v.video_id ?? v.videoId ?? v.aweme_id ?? v.itemId ?? extractTikTokIdFromUrl(resolvedUrl) ?? '',
                ).trim();
                if (!id) return null;
                const authObj = v.author && typeof v.author === 'object' ? (v.author as Record<string, unknown>) : null;
                const authStr = typeof v.author === 'string' ? v.author : null;
                const stats = v.stats && typeof v.stats === 'object' ? (v.stats as Record<string, unknown>) : null;
                const videoMeta = v.video && typeof v.video === 'object' ? (v.video as Record<string, unknown>) : null;
                const rawSlides = Array.isArray(v.slide_image_urls)
                    ? v.slide_image_urls
                    : Array.isArray(v.images)
                      ? v.images
                      : Array.isArray(v.carousel_images)
                        ? v.carousel_images
                        : [];
                const slideUrls = rawSlides
                    .map((s) => coerceImageUrl(s))
                    .filter((s): s is string => s !== null);
                const kind = normalizeTikTokPostKind(v.post_kind, slideUrls.length);
                const rawAudioId =
                    v.shared_audio_id ??
                    v.audio_id ??
                    (v.music && typeof v.music === 'object' ? (v.music as Record<string, unknown>).id ?? null : null);
                return {
                    id,
                    url: resolvedUrl,
                    caption: coerceOptionalString(v.caption ?? v.description ?? v.desc ?? v.text ?? v.title),
                    author_handle: coerceOptionalString(
                        v.author_handle ??
                            v.authorUsername ??
                            v.username ??
                            v.uniqueId ??
                            authObj?.handle ??
                            authObj?.uniqueId ??
                            authObj?.unique_id ??
                            authObj?.username ??
                            authStr,
                    ),
                    author_name: coerceOptionalString(v.author_name ?? v.nickname ?? authObj?.name ?? authObj?.nickname),
                    published_at: coerceIsoTimestamp(
                        v.published_at ?? v.created_at ?? v.createTimeISO ?? v.createTime ?? v.create_time,
                    ),
                    duration_sec: coerceOptionalNumber(
                        v.duration_sec ?? v.duration ?? v.durationSeconds ?? videoMeta?.duration,
                    ),
                    post_kind: kind,
                    cover_image_url: coerceImageUrl(
                        v.cover_image_url ?? v.cover ?? v.thumbnail_url ?? v.thumbnail ?? videoMeta?.cover,
                    ),
                    slide_image_urls: slideUrls,
                    shared_audio_id: coerceOptionalString(rawAudioId),
                    transcript_text: coerceOptionalString(v.transcript_text ?? v.transcript),
                    language: coerceOptionalString(v.language),
                    views: coerceOptionalNumber(v.views ?? v.viewCount ?? v.play_count ?? v.playCount ?? stats?.playCount) ?? 0,
                    likes: coerceOptionalNumber(v.likes ?? v.likeCount ?? v.digg_count ?? v.diggCount ?? stats?.diggCount) ?? 0,
                    comments: coerceOptionalNumber(v.comments ?? v.comment_count ?? v.commentCount ?? stats?.commentCount) ?? 0,
                    shares: coerceOptionalNumber(v.shares ?? v.share_count ?? v.shareCount ?? stats?.shareCount) ?? 0,
                };
            })
            .filter((item): item is NonNullable<typeof item> => item !== null),
    };
}

export const instagramReelsInputSchema = z.object({
    handle: z.string().min(1),
    limit: z.number().int().min(1).max(30).default(20),
});

export type InstagramReelsInput = z.infer<typeof instagramReelsInputSchema>;

export const instagramReelItemSchema = z.object({
    id: z.string().min(1),
    url: z.string().optional().nullable(),
    caption: z.string().optional().nullable(),
    author_handle: z.string().optional().nullable(),
    author_name: z.string().optional().nullable(),
    published_at: z.string().optional().nullable(),
    duration_sec: z.coerce.number().optional().nullable(),
    post_kind: z.enum(['reel', 'carousel', 'image']).optional().default('reel'),
    cover_image_url: z.string().optional().nullable(),
    slide_image_urls: z.array(z.string()).optional().default([]),
    shared_audio_id: z.string().optional().nullable(),
    transcript_text: z.string().optional().nullable(),
    language: z.string().optional().nullable(),
    views: z.coerce.number().optional().default(0),
    likes: z.coerce.number().optional().default(0),
    comments: z.coerce.number().optional().default(0),
});

export const instagramReelsOutputSchema = z.object({
    reels: z.array(instagramReelItemSchema),
});

export type InstagramReelsOutput = z.infer<typeof instagramReelsOutputSchema>;

export function extractInstagramReelsRaw(rawBody: unknown): unknown {
    const unwrapped = unwrapMonidContainer(rawBody);
    const inner = unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped) ? (unwrapped as Record<string, unknown>) : null;
    const rawReels = Array.isArray(unwrapped)
        ? unwrapped
        : inner && Array.isArray(inner.reels)
          ? inner.reels
          : inner && Array.isArray(inner.items)
            ? inner.items
            : inner && Array.isArray(inner.posts)
              ? inner.posts
              : inner && Array.isArray(inner.data)
                ? inner.data
                : null;
    if (!rawReels) return rawBody;
    return {
        reels: rawReels.map((entry) => {
            if (!entry || typeof entry !== 'object') return entry;
            const entryObj = entry as Record<string, unknown>;
            const r = (
                entryObj.media && typeof entryObj.media === 'object'
                    ? (entryObj.media as Record<string, unknown>)
                    : entryObj
            );
            const owner =
                r.owner && typeof r.owner === 'object'
                    ? (r.owner as Record<string, unknown>)
                    : r.user && typeof r.user === 'object'
                      ? (r.user as Record<string, unknown>)
                      : null;
            const slides = Array.isArray(r.slide_image_urls)
                ? r.slide_image_urls
                : Array.isArray(r.carousel_media)
                  ? r.carousel_media
                  : Array.isArray(r.images)
                    ? r.images
                    : [];
            const kind = r.post_kind ?? (slides.length >= 2 ? 'carousel' : 'reel');
            return {
                id: String(r.id ?? r.pk ?? r.shortcode ?? r.code ?? ''),
                url: r.url ?? r.permalink ?? null,
                caption: r.caption ?? r.text ?? null,
                author_handle: r.author_handle ?? owner?.username ?? null,
                author_name: r.author_name ?? owner?.full_name ?? null,
                published_at: r.published_at ?? r.postedAt ?? r.taken_at ?? r.created_at ?? null,
                duration_sec: r.duration_sec ?? r.durationSeconds ?? r.video_duration ?? r.duration ?? null,
                post_kind: kind,
                cover_image_url: r.cover_image_url ?? r.thumbnailUrl ?? r.thumbnail_url ?? r.display_url ?? null,
                slide_image_urls: slides.filter((s): s is string => typeof s === 'string'),
                shared_audio_id: r.shared_audio_id ?? r.audio_id ?? (r.music && typeof r.music === 'object' ? (r.music as Record<string, unknown>).id ?? null : null),
                transcript_text: r.transcript_text ?? r.transcript ?? null,
                language: r.language ?? null,
                views: r.views ?? r.play_count ?? r.video_view_count ?? 0,
                likes: r.likes ?? r.like_count ?? 0,
                comments: r.comments ?? r.comment_count ?? 0,
            };
        }),
    };
}

export const instagramReelTranscriptInputSchema = z.object({
    url: z.string().url(),
});

export type InstagramReelTranscriptInput = z.infer<typeof instagramReelTranscriptInputSchema>;

export const instagramReelTranscriptOutputSchema = z.object({
    text: z.string().default(''),
    language: z.string().optional().nullable(),
});

export type InstagramReelTranscriptOutput = z.infer<typeof instagramReelTranscriptOutputSchema>;

export function extractInstagramReelTranscriptRaw(rawBody: unknown): unknown {
    const unwrapped = unwrapMonidContainer(rawBody);
    if (!unwrapped || typeof unwrapped !== 'object' || Array.isArray(unwrapped)) return rawBody;
    const inner = unwrapped as Record<string, unknown>;
    return {
        text: typeof inner.text === 'string' ? inner.text : typeof inner.transcript === 'string' ? inner.transcript : '',
        language: typeof inner.language === 'string' ? inner.language : null,
    };
}

export const instagramAudioReelsInputSchema = z.object({
    audioId: z.string().min(1),
    limit: z.number().int().min(1).max(30).default(15),
});

export type InstagramAudioReelsInput = z.infer<typeof instagramAudioReelsInputSchema>;

export const instagramAudioReelItemSchema = z.object({
    id: z.string().min(1),
    url: z.string().optional().nullable(),
    caption: z.string().optional().nullable(),
    author_handle: z.string().optional().nullable(),
    author_name: z.string().optional().nullable(),
    shared_audio_id: z.string().optional().nullable(),
    published_at: z.string().optional().nullable(),
    views: z.coerce.number().optional().default(0),
    likes: z.coerce.number().optional().default(0),
    comments: z.coerce.number().optional().default(0),
});

export const instagramAudioReelsOutputSchema = z.object({
    reels: z.array(instagramAudioReelItemSchema),
});

export type InstagramAudioReelsOutput = z.infer<typeof instagramAudioReelsOutputSchema>;

export function extractInstagramAudioReelsRaw(rawBody: unknown): unknown {
    const unwrapped = unwrapMonidContainer(rawBody);
    const inner = unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped) ? (unwrapped as Record<string, unknown>) : null;
    const rawReels = Array.isArray(unwrapped)
        ? unwrapped
        : inner && Array.isArray(inner.reels)
          ? inner.reels
          : inner && Array.isArray(inner.items)
            ? inner.items
            : inner && Array.isArray(inner.posts)
              ? inner.posts
              : inner && Array.isArray(inner.data)
                ? inner.data
                : null;
    if (!rawReels) return rawBody;
    return {
        reels: rawReels.map((entry) => {
            if (!entry || typeof entry !== 'object') return entry;
            const entryObj = entry as Record<string, unknown>;
            const r = (
                entryObj.media && typeof entryObj.media === 'object'
                    ? (entryObj.media as Record<string, unknown>)
                    : entryObj
            );
            const owner =
                r.owner && typeof r.owner === 'object'
                    ? (r.owner as Record<string, unknown>)
                    : r.user && typeof r.user === 'object'
                      ? (r.user as Record<string, unknown>)
                      : null;
            return {
                id: String(r.id ?? r.pk ?? r.shortcode ?? r.code ?? ''),
                url: r.url ?? r.permalink ?? null,
                caption: r.caption ?? r.text ?? null,
                author_handle: r.author_handle ?? owner?.username ?? null,
                author_name: r.author_name ?? owner?.full_name ?? null,
                shared_audio_id: r.shared_audio_id ?? r.audio_id ?? null,
                published_at: r.published_at ?? r.postedAt ?? r.taken_at ?? r.created_at ?? null,
                views: r.views ?? r.play_count ?? r.video_view_count ?? 0,
                likes: r.likes ?? r.like_count ?? 0,
                comments: r.comments ?? r.comment_count ?? 0,
            };
        }),
    };
}

export const tiktokCommentsInputSchema = z.object({
    videoUrl: z.string().min(1),
    limit: z.number().int().min(1).max(50).default(20),
});

export type TikTokCommentsInput = z.infer<typeof tiktokCommentsInputSchema>;

export const tiktokCommentItemSchema = z.object({
    id: z.string().min(1),
    author_handle: z.string().optional().nullable(),
    author_name: z.string().optional().nullable(),
    text: z.string().default(''),
    likes: z.coerce.number().optional().default(0),
    published_at: z.string().optional().nullable(),
});

export const tiktokCommentsOutputSchema = z.object({
    comments: z.array(tiktokCommentItemSchema),
});

export type TikTokCommentsOutput = z.infer<typeof tiktokCommentsOutputSchema>;

export function extractTikTokCommentsRaw(rawBody: unknown): unknown {
    const unwrapped = unwrapMonidContainer(rawBody);
    const inner = unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped) ? (unwrapped as Record<string, unknown>) : null;
    const rawComments = Array.isArray(unwrapped)
        ? unwrapped
        : inner && Array.isArray(inner.comments)
          ? inner.comments
          : inner && Array.isArray(inner.items)
            ? inner.items
            : inner && Array.isArray(inner.data)
              ? inner.data
              : null;
    if (!rawComments) return rawBody;
    return {
        comments: rawComments.map((entry, idx) => {
            if (!entry || typeof entry !== 'object') return entry;
            const c = entry as Record<string, unknown>;
            const user =
                c.user && typeof c.user === 'object'
                    ? (c.user as Record<string, unknown>)
                    : c.author && typeof c.author === 'object'
                      ? (c.author as Record<string, unknown>)
                      : null;
            return {
                id: String(c.id ?? c.cid ?? `comment_${idx}`),
                author_handle: c.author_handle ?? user?.unique_id ?? user?.uniqueId ?? user?.handle ?? null,
                author_name: c.author_name ?? user?.nickname ?? user?.name ?? null,
                text: typeof c.text === 'string' ? c.text : typeof c.comment === 'string' ? c.comment : '',
                likes: c.likes ?? c.digg_count ?? c.like_count ?? 0,
                published_at: c.published_at ?? c.create_time_iso ?? c.created_at ?? null,
            };
        }),
    };
}
