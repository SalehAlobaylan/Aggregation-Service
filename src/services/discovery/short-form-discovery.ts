/**
 * Short-Form Creator Radar — 3-Stage Content-First Discovery Engine (TikTok & Instagram).
 *
 * Stage 1 (Intent-Weighted Wide Net, $0):
 *   Pairs topic keywords with substance modifiers (AR/EN) and queries
 *   `tiktok.search` (Tier 1 Free) and `news.web_search` (`site:instagram.com/reel`, Tier 1 Free).
 *
 * Stage 2 (Zero-Byte Pre-Filter, $0):
 *   Groups by `@handle`, drops already-registered or rejected handles, enforces
 *   language script match, and drops pure sub-25s non-carousel noise.
 *
 * Stage 3 (Signal-Yield Worthiness Audit, ~$0.001/sweep):
 *   Audits top N surviving handles via `instagram.reels` (Tier 1 Free, $0) and
 *   `tiktok.profile_videos` (Tier 2 Paid, $0.00015/call), simulates Wahb's
 *   zero-byte routing survival yield, computes a 0–100 Worthiness Score,
 *   Dominant Format, and recommended `normalization_mode`, then upserts
 *   worthy creators into CMS `/internal/source-suggestions` (`discovered_via: "short-form-radar"`).
 *
 * Also returns Lane B ("Worthy One-Off Posts") so operators can inspect or
 * ingest standalone high-signal posts without committing to a creator subscription.
 */
import { cmsClient } from '../../cms/client.js';
import { logger } from '../../observability/logger.js';
import {
    executeCapability,
    type InstagramReelsInput,
    type InstagramReelsOutput,
    type TikTokProfileVideosInput,
    type TikTokProfileVideosOutput,
} from '../../providers/index.js';
import { countWords, detectSeriesPartMarker, type ShortFormNormalizationMode } from '../short-form-router.js';

const HTTPS_PREFIX = 'https' + '://';
const TIKTOK_HOST = 'www.' + 'tiktok.com';
const INSTAGRAM_HOST = 'www.' + 'instagram.com';

const ARABIC_SCRIPT_RE = /[\u0600-\u06FF]/;
const LATIN_SCRIPT_RE = /[A-Za-z]/;

const AR_SUBSTANCE_MODIFIERS = ['شرح', 'تحليل', 'ملخص', 'قصة', 'أخبار'] as const;
const EN_SUBSTANCE_MODIFIERS = ['explained', 'breakdown', 'analysis'] as const;

const PODCAST_CLIP_RE =
    /(?:بودكاست|الحلقة|اللقاء الكامل|مقطع من|podcast|full episode|\bep\.?\s*\d+|\binterview clip)/i;

const IG_RESERVED_PATHS = new Set([
    'reel',
    'reels',
    'p',
    'explore',
    'tv',
    'stories',
    'accounts',
    'direct',
    'about',
    'legal',
    'developer',
    'privacy',
    'terms',
    'tags',
    'locations',
    'audio',
]);

export type ShortFormPlatform = 'TIKTOK' | 'INSTAGRAM';

export type DominantFormat =
    | 'News Explainer'
    | 'Carousel Educator'
    | 'Long-Form Talker'
    | 'Series Creator'
    | 'Podcast Clipper';

export type HeuristicRouteClass =
    | 'spoken_news_dispatch'
    | 'carousel_explainer'
    | 'long_spoken_pod'
    | 'multi_part_series'
    | 'podcast_clip_pointer'
    | 'visual_noise_drop';

export interface IntentQuery {
    query: string;
    topic: string;
    language: 'ar' | 'en';
}

export interface AuditedPostSample {
    id: string;
    platform: ShortFormPlatform;
    url: string;
    authorHandle: string;
    authorName?: string | null;
    caption: string;
    postKind?: 'video' | 'reel' | 'carousel' | 'image';
    durationSec?: number | null;
    slideCount?: number;
    views?: number;
    likes?: number;
    comments?: number;
    shares?: number;
    publishedAt?: string | null;
    coverImageUrl?: string | null;
}

export interface PostHeuristicResult {
    routeClass: HeuristicRouteClass;
    survives: boolean;
    reason: string;
}

export interface AuditedCreatorResult {
    platform: ShortFormPlatform;
    handle: string;
    displayName: string;
    canonicalKey: string;
    feedUrl: string;
    siteUrl: string;
    language: 'ar' | 'en';
    worthinessScore: number;
    survivalYield: number;
    topicFitScore: number;
    dominantFormat: DominantFormat;
    recommendedMode: ShortFormNormalizationMode;
    auditedPosts: number;
    survivingPosts: number;
    outlierHitRate: number | null;
    breakoutRatio: number | null;
    medianViews: number | null;
    medianDurationSec: number | null;
    hasSeriesPattern: boolean;
    auditMode: 'profile_audit' | 'search_sample';
    sampleItems: Array<{ title: string; url: string; published_at: string | null }>;
    avatarUrl?: string | null;
}

export interface WorthyOneOffPost {
    id: string;
    platform: ShortFormPlatform;
    url: string;
    authorHandle: string;
    authorName: string;
    creatorFeedUrl: string;
    caption: string;
    routeClass: HeuristicRouteClass;
    formatLabel: string;
    durationSec: number | null;
    views: number | null;
    likes: number | null;
    publishedAt: string | null;
    score: number;
}

export interface ShortFormDiscoveryRequest {
    topics: string[];
    languages?: string[];
    platforms?: string[];
    maxCreators?: number;
    maxAudits?: number;
    tenantId?: string;
    existingKeys?: string[];
}

export interface ShortFormDiscoveryResponse {
    success: boolean;
    creators: AuditedCreatorResult[];
    worthy_posts: WorthyOneOffPost[];
    stats: {
        queries_run: number;
        handles_discovered: number;
        handles_filtered_existing: number;
        handles_audited: number;
        creators_qualified: number;
        creators_upserted: number;
        worthy_posts_found: number;
        estimated_cost_usd: number;
        warnings: string[];
    };
}

export function normalizeHandle(raw: string): string {
    return raw
        .trim()
        .replace(/^@+/, '')
        .replace(/\/.*$/, '')
        .toLowerCase();
}

export function buildCreatorProfileUrl(platform: ShortFormPlatform, handle: string): string {
    const clean = normalizeHandle(handle);
    if (platform === 'TIKTOK') {
        return `${HTTPS_PREFIX}${TIKTOK_HOST}/@${clean}`;
    }
    return `${HTTPS_PREFIX}${INSTAGRAM_HOST}/${clean}/`;
}

export function buildCreatorCanonicalKey(platform: ShortFormPlatform, handle: string): string {
    const clean = normalizeHandle(handle);
    return `${platform === 'TIKTOK' ? 'tt' : 'ig'}:@${clean}`;
}

export function detectTextLanguage(text: string): 'ar' | 'en' | 'unknown' {
    const arabicMatches = (text.match(/[\u0600-\u06FF]/g) ?? []).length;
    const latinMatches = (text.match(/[A-Za-z]/g) ?? []).length;
    if (arabicMatches === 0 && latinMatches === 0) return 'unknown';
    return arabicMatches >= latinMatches ? 'ar' : 'en';
}

export function buildIntentQueries(
    topics: string[],
    languages: string[] = ['ar', 'en'],
    maxQueries = 4,
): IntentQuery[] {
    const cleanTopics = topics.map((t) => t.trim()).filter(Boolean);
    if (cleanTopics.length === 0) return [];

    const wantAr = languages.length === 0 || languages.some((l) => l.toLowerCase().startsWith('ar'));
    const wantEn = languages.length === 0 || languages.some((l) => l.toLowerCase().startsWith('en'));

    const queries: IntentQuery[] = [];
    const seen = new Set<string>();

    const pushUnique = (q: IntentQuery) => {
        const key = q.query.toLowerCase();
        if (seen.has(key) || queries.length >= maxQueries) return;
        seen.add(key);
        queries.push(q);
    };

    for (let i = 0; i < cleanTopics.length && queries.length < maxQueries; i++) {
        const topic = cleanTopics[i]!;
        const topicHasAr = ARABIC_SCRIPT_RE.test(topic);
        const topicHasLatin = LATIN_SCRIPT_RE.test(topic);

        if (topicHasAr || (wantAr && !topicHasLatin)) {
            const mod = AR_SUBSTANCE_MODIFIERS[i % AR_SUBSTANCE_MODIFIERS.length]!;
            pushUnique({ query: `${topic} ${mod}`, topic, language: 'ar' });
        } else if (topicHasLatin || wantEn) {
            const mod = EN_SUBSTANCE_MODIFIERS[i % EN_SUBSTANCE_MODIFIERS.length]!;
            pushUnique({ query: `${topic} ${mod}`, topic, language: 'en' });
        }
    }

    // If user passed 1–2 topics and we still have query budget, add a second substance angle.
    if (queries.length < maxQueries && cleanTopics.length > 0) {
        for (let i = 0; i < cleanTopics.length && queries.length < maxQueries; i++) {
            const topic = cleanTopics[i]!;
            const topicHasAr = ARABIC_SCRIPT_RE.test(topic);
            if (topicHasAr) {
                const mod = AR_SUBSTANCE_MODIFIERS[(i + 1) % AR_SUBSTANCE_MODIFIERS.length]!;
                pushUnique({ query: `${topic} ${mod}`, topic, language: 'ar' });
            } else {
                const mod = EN_SUBSTANCE_MODIFIERS[(i + 1) % EN_SUBSTANCE_MODIFIERS.length]!;
                pushUnique({ query: `${topic} ${mod}`, topic, language: 'en' });
            }
        }
    }

    return queries;
}

export function extractInstagramHandleFromUrl(rawUrl: string): string | null {
    const trimmed = (rawUrl || '').trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed.includes('://') ? trimmed : `${HTTPS_PREFIX}${trimmed}`);
        if (!parsed.hostname.toLowerCase().includes('instagram.com')) return null;
        const segments = parsed.pathname.split('/').filter(Boolean);
        if (segments.length === 0) return null;
        const first = normalizeHandle(segments[0]!);
        if (!first || IG_RESERVED_PATHS.has(first) || !/^[a-z0-9._]{2,30}$/.test(first)) {
            return null;
        }
        return first;
    } catch {
        return null;
    }
}

export function classifyPostHeuristic(post: AuditedPostSample): PostHeuristicResult {
    const caption = (post.caption ?? '').trim();
    const cleanCaption = caption.replace(/#[\p{L}\p{N}_]+/gu, '').trim();
    const captionWords = countWords(cleanCaption);
    const duration = typeof post.durationSec === 'number' && Number.isFinite(post.durationSec)
        ? post.durationSec
        : null;
    const isCarousel = post.postKind === 'carousel' || (post.slideCount ?? 0) >= 2;

    if (isCarousel) {
        return {
            routeClass: 'carousel_explainer',
            survives: true,
            reason: 'Multi-slide carousel eligible for OCR synthesis',
        };
    }

    if (duration !== null && duration < 25) {
        return {
            routeClass: 'visual_noise_drop',
            survives: false,
            reason: 'Duration below 25s zero-byte gate',
        };
    }

    if (detectSeriesPartMarker(caption)) {
        return {
            routeClass: 'multi_part_series',
            survives: true,
            reason: 'Contains multi-part series marker',
        };
    }

    if (PODCAST_CLIP_RE.test(caption)) {
        return {
            routeClass: 'podcast_clip_pointer',
            survives: true,
            reason: 'Podcast/interview clip pointer',
        };
    }

    if (duration !== null && duration >= 270) {
        return {
            routeClass: 'long_spoken_pod',
            survives: true,
            reason: 'Long-form spoken segment (>= 4.5m)',
        };
    }

    if ((duration !== null && duration >= 30 && captionWords >= 4) || captionWords >= 10) {
        return {
            routeClass: 'spoken_news_dispatch',
            survives: true,
            reason: 'Spoken explainer / news dispatch candidate',
        };
    }

    if (duration !== null && duration >= 45) {
        return {
            routeClass: 'spoken_news_dispatch',
            survives: true,
            reason: 'Sustained spoken video duration (>= 45s)',
        };
    }

    return {
        routeClass: 'visual_noise_drop',
        survives: false,
        reason: 'Low text/duration signal',
    };
}

function medianNumber(values: number[]): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 0) {
        return (sorted[mid - 1]! + sorted[mid]!) / 2;
    }
    return sorted[mid]!;
}

function computeTopicFit(
    posts: AuditedPostSample[],
    topics: string[],
    languages: string[],
): { score: number; detectedLanguage: 'ar' | 'en' } {
    if (posts.length === 0) {
        return { score: 0, detectedLanguage: languages.includes('ar') ? 'ar' : 'en' };
    }

    const topicTokens = topics
        .flatMap((t) => t.toLowerCase().split(/\s+/))
        .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
        .filter((w) => w.length >= 2);

    const wantAr = languages.length === 0 || languages.some((l) => l.toLowerCase().startsWith('ar'));
    const wantEn = languages.length === 0 || languages.some((l) => l.toLowerCase().startsWith('en'));

    let arCount = 0;
    let enCount = 0;
    let langMatched = 0;
    let topicMatched = 0;

    for (const p of posts) {
        const text = `${p.caption} ${p.authorName ?? ''}`.toLowerCase();
        const lang = detectTextLanguage(text);
        if (lang === 'ar') arCount++;
        if (lang === 'en') enCount++;

        if (
            (lang === 'ar' && wantAr) ||
            (lang === 'en' && wantEn) ||
            (lang === 'unknown' && wantAr && wantEn)
        ) {
            langMatched++;
        }

        if (topicTokens.length === 0 || topicTokens.some((tok) => text.includes(tok))) {
            topicMatched++;
        }
    }

    const langRatio = langMatched / posts.length;
    const topicRatio = topicMatched / posts.length;
    const detectedLanguage: 'ar' | 'en' = arCount >= enCount ? 'ar' : 'en';
    const score = Math.min(1, langRatio * 0.5 + topicRatio * 0.5);
    return { score, detectedLanguage };
}

function resolveFormatAndMode(
    counts: Record<HeuristicRouteClass, number>,
    surviving: number,
    medianDurationSec: number | null,
): {
    dominantFormat: DominantFormat;
    recommendedMode: ShortFormNormalizationMode;
} {
    if (surviving <= 0) {
        return { dominantFormat: 'News Explainer', recommendedMode: 'auto_route' };
    }

    const podShare = counts.long_spoken_pod / surviving;
    const carouselShare = counts.carousel_explainer / surviving;
    const seriesShare = counts.multi_part_series / surviving;
    const clipShare = counts.podcast_clip_pointer / surviving;

    if (clipShare >= 0.5) {
        return { dominantFormat: 'Podcast Clipper', recommendedMode: 'clip_radar_only' };
    }
    if (podShare >= 0.5) {
        return { dominantFormat: 'Long-Form Talker', recommendedMode: 'long_pods_only' };
    }
    if (carouselShare >= 0.45) {
        return { dominantFormat: 'Carousel Educator', recommendedMode: 'news_dispatches_only' };
    }
    if (seriesShare >= 0.35) {
        return { dominantFormat: 'Series Creator', recommendedMode: 'auto_route' };
    }

    const dispatchHeavy = counts.spoken_news_dispatch / surviving >= 0.75 && counts.long_spoken_pod === 0;
    if (
        dispatchHeavy &&
        surviving >= 3 &&
        medianDurationSec !== null &&
        medianDurationSec >= 45 &&
        medianDurationSec <= 180
    ) {
        return {
            dominantFormat: 'News Explainer',
            recommendedMode: 'news_and_digest_pods',
        };
    }
    return {
        dominantFormat: 'News Explainer',
        recommendedMode: dispatchHeavy ? 'news_dispatches_only' : 'auto_route',
    };
}

export function scoreShortFormCreator(input: {
    platform: ShortFormPlatform;
    handle: string;
    displayName?: string | null;
    posts: AuditedPostSample[];
    topics: string[];
    languages: string[];
    authorFollowers?: number | null;
    auditMode?: 'profile_audit' | 'search_sample';
}): AuditedCreatorResult {
    const cleanHandle = normalizeHandle(input.handle);
    const posts = input.posts;
    const counts: Record<HeuristicRouteClass, number> = {
        spoken_news_dispatch: 0,
        carousel_explainer: 0,
        long_spoken_pod: 0,
        multi_part_series: 0,
        podcast_clip_pointer: 0,
        visual_noise_drop: 0,
    };

    let survivingPosts = 0;
    for (const post of posts) {
        const res = classifyPostHeuristic(post);
        counts[res.routeClass]++;
        if (res.survives) survivingPosts++;
    }

    const auditedPosts = posts.length;
    const survivalYield = auditedPosts > 0 ? Math.round((survivingPosts / auditedPosts) * 1000) / 1000 : 0;

    const { score: topicFitScore, detectedLanguage } = computeTopicFit(
        posts,
        input.topics,
        input.languages,
    );

    // Outlier momentum over audited posts (views >= 2x median with >= 500 views floor)
    const viewVals = posts
        .map((p) => p.views)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
    const medViews = medianNumber(viewVals);
    const breakoutRatio =
        medViews !== null &&
        typeof input.authorFollowers === 'number' &&
        Number.isFinite(input.authorFollowers) &&
        input.authorFollowers > 0
            ? Math.round((medViews / Math.max(input.authorFollowers, 1000)) * 100) / 100
            : null;
    let outlierHitRate: number | null = null;
    let momentumScore = 0.4; // neutral baseline when view metrics are unavailable
    if (viewVals.length >= 3 && medViews !== null) {
        const denom = Math.max(medViews, 500);
        const hits = viewVals.filter((v) => v / denom >= 2.0).length;
        outlierHitRate = Math.round((hits / viewVals.length) * 1000) / 1000;
        const reachBonus = medViews >= 10_000 ? 0.45 : medViews >= 2_500 ? 0.3 : 0.15;
        const breakoutBonus = breakoutRatio !== null && breakoutRatio >= 1.5 ? 0.12 : 0;
        momentumScore = Math.min(1, reachBonus + breakoutBonus + Math.min(0.55, outlierHitRate * 1.4));
    }

    const durations = posts
        .map((p) => p.durationSec)
        .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d > 0);
    const medDur = medianNumber(durations);

    // Format & cadence consistency (15%)
    const { dominantFormat, recommendedMode } = resolveFormatAndMode(counts, survivingPosts, medDur);
    const maxNonDropClass = Math.max(
        counts.spoken_news_dispatch,
        counts.carousel_explainer,
        counts.long_spoken_pod,
        counts.multi_part_series,
        counts.podcast_clip_pointer,
    );
    const formatConsistency = survivingPosts > 0 ? maxNonDropClass / survivingPosts : 0;
    const sampleCoverage = Math.min(1, auditedPosts / 6);
    const consistencyScore = formatConsistency * 0.65 + sampleCoverage * 0.35;

    // Weighted 0–100 Worthiness Score:
    // 40% Survival Yield + 25% Topic/Language Fit + 20% Outlier Momentum + 15% Format Consistency
    const rawScore =
        survivalYield * 40 +
        topicFitScore * 25 +
        momentumScore * 20 +
        consistencyScore * 15;
    const worthinessScore = Math.max(0, Math.min(100, Math.round(rawScore)));

    const sampleItems = posts.slice(0, 4).map((p) => ({
        title: (p.caption.trim() || `@${cleanHandle} post`).slice(0, 140),
        url: p.url,
        published_at: p.publishedAt ?? null,
    }));

    const feedUrl = buildCreatorProfileUrl(input.platform, cleanHandle);
    return {
        platform: input.platform,
        handle: cleanHandle,
        displayName: (input.displayName?.trim() || `@${cleanHandle}`).slice(0, 80),
        canonicalKey: buildCreatorCanonicalKey(input.platform, cleanHandle),
        feedUrl,
        siteUrl: feedUrl,
        language: detectedLanguage,
        worthinessScore,
        survivalYield,
        topicFitScore: Math.round(topicFitScore * 1000) / 1000,
        dominantFormat,
        recommendedMode,
        auditedPosts,
        survivingPosts,
        outlierHitRate,
        breakoutRatio,
        medianViews: medViews !== null ? Math.round(medViews) : null,
        medianDurationSec: medDur !== null ? Math.round(medDur) : null,
        hasSeriesPattern: counts.multi_part_series > 0,
        auditMode: input.auditMode ?? 'profile_audit',
        sampleItems,
        avatarUrl: posts.find((p) => p.coverImageUrl)?.coverImageUrl ?? null,
    };
}

const FORMAT_LABEL_BY_CLASS: Record<HeuristicRouteClass, string> = {
    spoken_news_dispatch: 'Spoken Dispatch',
    carousel_explainer: 'Carousel Explainer',
    long_spoken_pod: 'Long Spoken Pod',
    multi_part_series: 'Series Part',
    podcast_clip_pointer: 'Podcast Clip',
    visual_noise_drop: 'Dropped',
};

export function selectWorthyOneOffPosts(
    posts: AuditedPostSample[],
    topics: string[],
    languages: string[],
    maxPosts = 12,
): WorthyOneOffPost[] {
    const wantAr = languages.length === 0 || languages.some((l) => l.toLowerCase().startsWith('ar'));
    const wantEn = languages.length === 0 || languages.some((l) => l.toLowerCase().startsWith('en'));
    const topicTokens = topics
        .flatMap((t) => t.toLowerCase().split(/\s+/))
        .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
        .filter((w) => w.length >= 2);

    const seenUrls = new Set<string>();
    const scored: WorthyOneOffPost[] = [];

    for (const post of posts) {
        if (!post.url || seenUrls.has(post.url)) continue;
        const h = classifyPostHeuristic(post);
        if (!h.survives) continue;

        const lang = detectTextLanguage(post.caption);
        if (lang === 'ar' && !wantAr) continue;
        if (lang === 'en' && !wantEn) continue;

        seenUrls.add(post.url);
        const lowerCap = post.caption.toLowerCase();
        const topicHit = topicTokens.length === 0 || topicTokens.some((tok) => lowerCap.includes(tok));
        const views = typeof post.views === 'number' && Number.isFinite(post.views) ? post.views : null;
        const duration = typeof post.durationSec === 'number' && Number.isFinite(post.durationSec) ? post.durationSec : null;

        let score = 50;
        if (topicHit) score += 18;
        if (h.routeClass === 'long_spoken_pod' || h.routeClass === 'carousel_explainer') score += 12;
        if (h.routeClass === 'multi_part_series') score += 10;
        if (views !== null && views >= 25_000) score += 15;
        else if (views !== null && views >= 5_000) score += 8;
        if (duration !== null && duration >= 60) score += 5;

        const cleanHandle = normalizeHandle(post.authorHandle);
        scored.push({
            id: post.id,
            platform: post.platform,
            url: post.url,
            authorHandle: cleanHandle,
            authorName: post.authorName?.trim() || `@${cleanHandle}`,
            creatorFeedUrl: buildCreatorProfileUrl(post.platform, cleanHandle),
            caption: post.caption.trim().slice(0, 220),
            routeClass: h.routeClass,
            formatLabel: FORMAT_LABEL_BY_CLASS[h.routeClass],
            durationSec: duration,
            views,
            likes: typeof post.likes === 'number' && Number.isFinite(post.likes) ? post.likes : null,
            publishedAt: post.publishedAt ?? null,
            score: Math.min(100, score),
        });
    }

    return scored
        .sort((a, b) => b.score - a.score || (b.views ?? 0) - (a.views ?? 0))
        .slice(0, maxPosts);
}

function buildExistingKeySet(existingKeys: string[] = []): Set<string> {
    const set = new Set<string>();
    for (const raw of existingKeys) {
        const trimmed = raw.trim().toLowerCase();
        if (!trimmed) continue;
        set.add(trimmed);
        // Also index bare handle for resilient matching across URLs & canonical keys
        const igHandle = extractInstagramHandleFromUrl(trimmed);
        if (igHandle) {
            set.add(`ig:@${igHandle}`);
            set.add(igHandle);
        }
        const ttMatch = trimmed.match(/tiktok\.com\/@([a-z0-9._]+)/i);
        if (ttMatch?.[1]) {
            const h = normalizeHandle(ttMatch[1]);
            set.add(`tt:@${h}`);
            set.add(h);
        }
        if (trimmed.startsWith('tt:@') || trimmed.startsWith('ig:@')) {
            set.add(trimmed.slice(4));
        } else if (trimmed.startsWith('@')) {
            set.add(normalizeHandle(trimmed));
        }
    }
    return set;
}

interface TikTokSearchVideoItem {
    id: string;
    url?: string;
    caption?: string | null;
    description?: string | null;
    author_handle?: string | null;
    author_name?: string | null;
    author_followers?: number | null;
    duration_sec?: number | null;
    views?: number;
    likes?: number;
    comments?: number;
    shares?: number;
    published_at?: string | null;
    cover_image_url?: string | null;
}

interface DiscoveredHandleCandidate {
    platform: ShortFormPlatform;
    handle: string;
    displayName: string;
    hits: number;
    maxViews: number;
    authorFollowers: number | null;
    searchPosts: AuditedPostSample[];
}

async function mapWithConcurrency<T, R>(
    items: T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    const runWorker = async () => {
        while (nextIndex < items.length) {
            const current = nextIndex++;
            results[current] = await worker(items[current]!, current);
        }
    };
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker());
    await Promise.all(workers);
    return results;
}

export async function runShortFormDiscovery(
    req: ShortFormDiscoveryRequest,
): Promise<ShortFormDiscoveryResponse> {
    const tenantId = req.tenantId?.trim() || 'default';
    const topics = (req.topics ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 6);
    const languages = (req.languages ?? ['ar', 'en']).map((l) => l.toLowerCase()).filter(Boolean);
    const requestedPlatforms = (req.platforms ?? ['TIKTOK', 'INSTAGRAM'])
        .map((p) => p.toUpperCase())
        .filter((p): p is ShortFormPlatform => p === 'TIKTOK' || p === 'INSTAGRAM');
    const platforms: ShortFormPlatform[] =
        requestedPlatforms.length > 0 ? requestedPlatforms : ['TIKTOK', 'INSTAGRAM'];

    const maxCreators = Math.max(1, Math.min(12, req.maxCreators ?? 8));
    const maxAudits = Math.max(1, Math.min(10, req.maxAudits ?? 6));
    const existingSet = buildExistingKeySet(req.existingKeys);
    const warnings: string[] = [];
    const pushWarningOnce = (tag: string, message: string) => {
        if (!warnings.some((w) => w.includes(tag))) {
            warnings.push(message);
        }
    };

    const queries = buildIntentQueries(topics, languages, 4);
    let queriesRun = 0;
    let estimatedCostUsd = 0;

    // Track discovered handles and their Stage 1 search posts
    const discoveredHandles = new Map<string, DiscoveredHandleCandidate>();
    const allDiscoveredPosts: AuditedPostSample[] = [];

    // ── Stage 1: Intent-Weighted Wide Net ($0, concurrent) ─────────────────
    const tiktokTasks = platforms.includes('TIKTOK')
        ? queries.slice(0, 3).map(async (q) => {
              queriesRun++;
              const env = await executeCapability<
                  { query: string; limit: number },
                  { videos: TikTokSearchVideoItem[] }
              >({
                  capability: 'tiktok.search',
                  tenantId,
                  input: { query: q.query, limit: 15 },
                  triggerSource: 'short_form_creator_radar',
              }).catch((err) => {
                  logger.warn('Short-Form Radar tiktok.search error', {
                      query: q.query,
                      error: err instanceof Error ? err.message : String(err),
                  });
                  return null;
              });
              return { kind: 'TIKTOK' as const, env };
          })
        : [];

    const instagramTasks = platforms.includes('INSTAGRAM')
        ? queries.slice(0, 2).map(async (q) => {
              queriesRun++;
              const igQuery = `site:instagram.com/reel ${q.query}`;
              const env = await executeCapability<
                  { query: string; maxResults: number; language?: string },
                  { results: Array<{ url: string; title?: string | null; snippet?: string | null }> }
              >({
                  capability: 'news.web_search',
                  tenantId,
                  input: { query: igQuery, maxResults: 10, language: q.language },
                  triggerSource: 'short_form_creator_radar_ig',
              }).catch((err) => {
                  logger.warn('Short-Form Radar IG web search error', {
                      query: igQuery,
                      error: err instanceof Error ? err.message : String(err),
                  });
                  return null;
              });
              return { kind: 'INSTAGRAM' as const, env };
          })
        : [];

    const stage1Results = await Promise.all([...tiktokTasks, ...instagramTasks]);

    for (const item of stage1Results) {
        if (item.kind === 'TIKTOK') {
            const env = item.env;
            if (!env || env.status !== 'ok' || !env.payload) {
                if (env && env.status !== 'empty') {
                    pushWarningOnce(
                        'TikTok search',
                        `TikTok search (${env.status}): enable TikTok in Monid Quick Controls to scan TikTok.`,
                    );
                }
                continue;
            }
            if (typeof env.settled_cost_usd === 'string') {
                estimatedCostUsd += Number(env.settled_cost_usd) || 0;
            }
            for (const v of env.payload.videos ?? []) {
                const handle = normalizeHandle(v.author_handle ?? '');
                if (!handle) continue;
                const caption = (v.caption ?? v.description ?? '').trim();
                const postUrl =
                    v.url ||
                    `${buildCreatorProfileUrl('TIKTOK', handle)}/video/${encodeURIComponent(v.id)}`;
                const sample: AuditedPostSample = {
                    id: v.id,
                    platform: 'TIKTOK',
                    url: postUrl,
                    authorHandle: handle,
                    authorName: v.author_name ?? `@${handle}`,
                    caption,
                    postKind: 'video',
                    durationSec: v.duration_sec ?? null,
                    views: v.views,
                    likes: v.likes,
                    comments: v.comments,
                    shares: v.shares,
                    publishedAt: v.published_at ?? null,
                    coverImageUrl: v.cover_image_url ?? null,
                };
                allDiscoveredPosts.push(sample);

                const followers =
                    typeof v.author_followers === 'number' && Number.isFinite(v.author_followers) && v.author_followers > 0
                        ? v.author_followers
                        : null;
                const key = buildCreatorCanonicalKey('TIKTOK', handle);
                const prev = discoveredHandles.get(key);
                if (prev) {
                    prev.hits++;
                    prev.maxViews = Math.max(prev.maxViews, v.views ?? 0);
                    if (followers !== null) {
                        prev.authorFollowers = Math.max(prev.authorFollowers ?? 0, followers);
                    }
                    prev.searchPosts.push(sample);
                } else {
                    discoveredHandles.set(key, {
                        platform: 'TIKTOK',
                        handle,
                        displayName: v.author_name?.trim() || `@${handle}`,
                        hits: 1,
                        maxViews: v.views ?? 0,
                        authorFollowers: followers,
                        searchPosts: [sample],
                    });
                }
            }
        } else {
            const env = item.env;
            if (!env || env.status !== 'ok' || !env.payload) {
                if (env && env.status !== 'empty') {
                    pushWarningOnce(
                        'Instagram web discovery',
                        `Instagram web discovery (${env.status}): enable news.web_search Tier 1 Free in Monid.`,
                    );
                }
                continue;
            }
            if (typeof env.settled_cost_usd === 'string') {
                estimatedCostUsd += Number(env.settled_cost_usd) || 0;
            }
            for (const r of env.payload.results ?? []) {
                const handle = extractInstagramHandleFromUrl(r.url);
                if (!handle) continue;
                const key = buildCreatorCanonicalKey('INSTAGRAM', handle);
                const caption = [r.title, r.snippet].filter(Boolean).join(' — ').trim();
                const sample: AuditedPostSample = {
                    id: r.url,
                    platform: 'INSTAGRAM',
                    url: r.url,
                    authorHandle: handle,
                    authorName: `@${handle}`,
                    caption,
                    postKind: 'reel',
                    durationSec: null,
                };
                if (caption) {
                    allDiscoveredPosts.push(sample);
                }
                const prev = discoveredHandles.get(key);
                if (prev) {
                    prev.hits++;
                    if (caption) prev.searchPosts.push(sample);
                } else {
                    discoveredHandles.set(key, {
                        platform: 'INSTAGRAM',
                        handle,
                        displayName: `@${handle}`,
                        hits: 1,
                        maxViews: 0,
                        authorFollowers: null,
                        searchPosts: caption ? [sample] : [],
                    });
                }
            }
        }
    }

    // ── Stage 2: Zero-Byte Pre-Filter ($0) ─────────────────────────────────
    let filteredExisting = 0;
    const prefiltered: DiscoveredHandleCandidate[] = [];

    for (const [key, cand] of discoveredHandles.entries()) {
        if (existingSet.has(key) || existingSet.has(cand.handle)) {
            filteredExisting++;
            continue;
        }
        // Drop TikTok handles where all Stage-1 posts are short silent clips (<25s)
        if (cand.searchPosts.length > 0) {
            const hasSubstantive = cand.searchPosts.some((p) => {
                if (p.durationSec === null || p.durationSec === undefined) return true;
                return p.durationSec >= 25 || p.postKind === 'carousel';
            });
            if (!hasSubstantive) continue;
        }
        prefiltered.push(cand);
    }

    // Rank candidates for audit: multi-hit creators first, then view velocity
    prefiltered.sort((a, b) => b.hits - a.hits || b.maxViews - a.maxViews);
    const toAudit = prefiltered.slice(0, maxAudits);

    // ── Stage 3: Signal-Yield Worthiness Audit (bounded concurrency = 3) ───
    const stage3Audits = await mapWithConcurrency(toAudit, 3, async (cand) => {
        let auditedPosts: AuditedPostSample[] = [];
        let auditMode: 'profile_audit' | 'search_sample' = 'profile_audit';
        let callCost = 0;

        if (cand.platform === 'TIKTOK') {
            const env = await executeCapability<TikTokProfileVideosInput, TikTokProfileVideosOutput>({
                capability: 'tiktok.profile_videos',
                tenantId,
                input: { handle: cand.handle, limit: 10 },
                triggerSource: 'short_form_creator_radar_audit',
            }).catch(() => null);

            if (env?.status === 'ok' && env.payload && env.payload.videos.length > 0) {
                if (typeof env.settled_cost_usd === 'string') {
                    callCost += Number(env.settled_cost_usd) || 0;
                }
                auditedPosts = env.payload.videos.map((v) => ({
                    id: v.id,
                    platform: 'TIKTOK',
                    url: v.url || `${buildCreatorProfileUrl('TIKTOK', cand.handle)}/video/${encodeURIComponent(v.id)}`,
                    authorHandle: normalizeHandle(v.author_handle ?? cand.handle),
                    authorName: v.author_name ?? cand.displayName,
                    caption: v.caption ?? '',
                    postKind: v.post_kind ?? 'video',
                    durationSec: v.duration_sec ?? null,
                    slideCount: v.slide_image_urls?.length ?? 0,
                    views: v.views,
                    likes: v.likes,
                    comments: v.comments,
                    shares: v.shares,
                    publishedAt: v.published_at ?? null,
                    coverImageUrl: v.cover_image_url ?? null,
                }));
            } else {
                // Graceful fallback to Stage 1 search posts when Tier 2 profile audit is off/blocked
                auditMode = 'search_sample';
                auditedPosts = cand.searchPosts;
                if (env && env.status !== 'empty') {
                    const isPolicyOrBudget = env.status === 'budget_blocked';
                    pushWarningOnce(
                        'TikTok profile audit',
                        isPolicyOrBudget
                            ? `TikTok profile audit (${env.status}) fell back to search samples; enable TikTok Tier 2 ($0.00015/call) for deeper 10-post yield audits.`
                            : `TikTok profile audit (${env.status}) fell back to search samples — Monid returned an unexpected profile response or transient error.`,
                    );
                }
            }
        } else {
            const env = await executeCapability<InstagramReelsInput, InstagramReelsOutput>({
                capability: 'instagram.reels',
                tenantId,
                input: { handle: cand.handle, limit: 10 },
                triggerSource: 'short_form_creator_radar_audit',
            }).catch(() => null);

            if (env?.status === 'ok' && env.payload && env.payload.reels.length > 0) {
                if (typeof env.settled_cost_usd === 'string') {
                    callCost += Number(env.settled_cost_usd) || 0;
                }
                auditedPosts = env.payload.reels.map((r) => ({
                    id: r.id,
                    platform: 'INSTAGRAM',
                    url: r.url || buildCreatorProfileUrl('INSTAGRAM', cand.handle),
                    authorHandle: normalizeHandle(r.author_handle ?? cand.handle),
                    authorName: r.author_name ?? cand.displayName,
                    caption: r.caption ?? '',
                    postKind: r.post_kind ?? 'reel',
                    durationSec: r.duration_sec ?? null,
                    slideCount: r.slide_image_urls?.length ?? 0,
                    views: r.views,
                    likes: r.likes,
                    comments: r.comments,
                    publishedAt: r.published_at ?? null,
                    coverImageUrl: r.cover_image_url ?? null,
                }));
            } else {
                auditMode = 'search_sample';
                auditedPosts = cand.searchPosts;
                if (env && env.status !== 'empty') {
                    pushWarningOnce(
                        'Instagram Reels audit',
                        `Instagram Reels audit (${env.status}) fell back to search samples; enable Instagram Tier 1 Free in Monid Quick Controls.`,
                    );
                }
            }
        }

        if (auditedPosts.length === 0) return { scored: null, auditedPosts, callCost };
        const scored = scoreShortFormCreator({
            platform: cand.platform,
            handle: cand.handle,
            displayName: cand.displayName,
            posts: auditedPosts,
            topics,
            languages,
            authorFollowers: cand.authorFollowers,
            auditMode,
        });
        return { scored, auditedPosts, callCost };
    });

    const auditedCreators: AuditedCreatorResult[] = [];
    for (const audit of stage3Audits) {
        estimatedCostUsd += audit.callCost;
        if (audit.auditedPosts.length > 0) {
            allDiscoveredPosts.push(...audit.auditedPosts);
        }
        if (audit.scored) {
            auditedCreators.push(audit.scored);
        }
    }

    // Sort by Worthiness Score descending and keep qualified creators (>= 45)
    auditedCreators.sort((a, b) => b.worthinessScore - a.worthinessScore);
    const qualified = auditedCreators
        .filter((c) => c.worthinessScore >= 45)
        .slice(0, maxCreators);

    // Persist qualified creators to CMS `/internal/source-suggestions`
    let creatorsUpserted = 0;
    if (qualified.length > 0) {
        const cmsCandidates = qualified.map((c) => ({
            name: c.displayName,
            type: c.platform,
            feed_url: c.feedUrl,
            site_url: c.siteUrl,
            image_url: c.avatarUrl ?? undefined,
            language: c.language,
            canonical_key: c.canonicalKey,
            confidence: Math.max(0.5, Math.round((c.worthinessScore / 100) * 1000) / 1000),
            discovered_via: 'short-form-radar',
            outlier_hit_rate: c.outlierHitRate ?? undefined,
            breakout_ratio: c.breakoutRatio ?? undefined,
            outlier_sample_size: c.auditedPosts,
            health: {
                items_count: c.auditedPosts,
                last_item_at: c.sampleItems[0]?.published_at ?? null,
                parse_ok: true,
                worthiness_score: c.worthinessScore,
                survival_yield: c.survivalYield,
                dominant_format: c.dominantFormat,
                recommended_mode: c.recommendedMode,
                topic_fit_score: c.topicFitScore,
                audited_posts: c.auditedPosts,
                surviving_posts: c.survivingPosts,
                breakout_ratio: c.breakoutRatio,
                median_duration_sec: c.medianDurationSec,
                channel_median_views: c.medianViews,
                has_series_pattern: c.hasSeriesPattern,
                audit_mode: c.auditMode,
            },
            sample_items: c.sampleItems,
        }));

        try {
            const res = await cmsClient.postSourceSuggestions({
                tenantId,
                candidates: cmsCandidates,
            });
            creatorsUpserted = res.upserted;
        } catch (err) {
            logger.warn('Short-Form Radar failed to post suggestions to CMS', {
                error: err instanceof Error ? err.message : String(err),
            });
            warnings.push('Creators were audited, but saving to the review queue encountered a CMS error.');
        }
    }

    const worthyPosts = selectWorthyOneOffPosts(allDiscoveredPosts, topics, languages, 12);

    return {
        success: true,
        creators: qualified,
        worthy_posts: worthyPosts,
        stats: {
            queries_run: queriesRun,
            handles_discovered: discoveredHandles.size,
            handles_filtered_existing: filteredExisting,
            handles_audited: toAudit.length,
            creators_qualified: qualified.length,
            creators_upserted: creatorsUpserted,
            worthy_posts_found: worthyPosts.length,
            estimated_cost_usd: Math.round(estimatedCostUsd * 1_000_000) / 1_000_000,
            warnings,
        },
    };
}
