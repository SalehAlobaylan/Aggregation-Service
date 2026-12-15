/**
 * Outlier Momentum & Hybrid Initial Backfill (Plan 02).
 *
 * Isolates YouTube Shorts (<=180s or /shorts/) from long-form videos so Shorts
 * never distort channel medians, enforces n >= 5 sample floors, and computes
 * channel outlier hit rate, small-creator breakout ratio, and hybrid initial
 * backfill selection (2 newest + 3 top outliers, strictly capped at maxResults).
 */

export type ComparableFormat = 'youtube_short' | 'youtube_longform';

export interface OutlierVideoSample {
    id: string;
    views?: number;
    durationSec?: number;
    url?: string;
    publishedAt?: string;
}

export interface ChannelOutlierMetrics {
    status: 'available' | 'unavailable_small_sample';
    sampleSize: number;
    channelMedianViews: number | null;
    outlierHitRate: number | null;
    breakoutRatio: number | null;
    multipliers: Map<string, number>;
}

export function classifyComparableFormat(item: { durationSec?: number; url?: string }): ComparableFormat {
    if (item.url && /\/shorts\//i.test(item.url)) {
        return 'youtube_short';
    }
    if (typeof item.durationSec === 'number' && item.durationSec > 0 && item.durationSec <= 180) {
        return 'youtube_short';
    }
    return 'youtube_longform';
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 0) {
        return (sorted[mid - 1]! + sorted[mid]!) / 2;
    }
    return sorted[mid]!;
}

export function computeChannelOutlierMetrics(
    videos: OutlierVideoSample[],
    subscribers?: number,
    opts?: {
        minSampleSize?: number;
        minMultiplier?: number;
        minViewsFloor?: number;
        minSubsFloor?: number;
    },
): ChannelOutlierMetrics {
    const minSampleSize = opts?.minSampleSize ?? 5;
    const minMultiplier = opts?.minMultiplier ?? 2.0;
    const minViewsFloor = opts?.minViewsFloor ?? 500;
    const minSubsFloor = opts?.minSubsFloor ?? 1000;

    const longform = videos.filter(
        (v) =>
            classifyComparableFormat(v) === 'youtube_longform' &&
            typeof v.views === 'number' &&
            Number.isFinite(v.views) &&
            v.views >= 0,
    );

    if (longform.length < minSampleSize) {
        return {
            status: 'unavailable_small_sample',
            sampleSize: longform.length,
            channelMedianViews: null,
            outlierHitRate: null,
            breakoutRatio: null,
            multipliers: new Map(),
        };
    }

    const med = median(longform.map((v) => v.views!));
    const denom = Math.max(med, minViewsFloor);
    const multipliers = new Map<string, number>();
    let hits = 0;

    for (const v of longform) {
        const mult = v.views! / denom;
        multipliers.set(v.id, Math.round(mult * 100) / 100);
        if (mult >= minMultiplier) {
            hits++;
        }
    }

    const outlierHitRate = Math.round((hits / longform.length) * 1000) / 1000;
    const breakoutRatio =
        typeof subscribers === 'number' && Number.isFinite(subscribers) && subscribers > 0
            ? Math.round((med / Math.max(subscribers, minSubsFloor)) * 1000) / 1000
            : null;

    return {
        status: 'available',
        sampleSize: longform.length,
        channelMedianViews: Math.round(med),
        outlierHitRate,
        breakoutRatio,
        multipliers,
    };
}

export function selectHybridInitialBackfill<T extends OutlierVideoSample>(
    candidates: T[],
    opts: {
        maxResults: number;
        newestCount?: number;
        outlierCount?: number;
        minSampleSize?: number;
        minMultiplier?: number;
        maxAgeDays?: number;
        nowMs?: number;
    },
): T[] {
    const cap = Math.max(0, opts.maxResults);
    if (cap === 0 || candidates.length === 0) return [];

    const newestCount = Math.min(cap, Math.max(0, opts.newestCount ?? 2));
    const outlierCount = Math.max(0, opts.outlierCount ?? 3);
    const minSampleSize = opts.minSampleSize ?? 5;
    const minMultiplier = opts.minMultiplier ?? 2.0;
    const maxAgeDays = opts.maxAgeDays ?? 180;
    const nowMs = opts.nowMs ?? Date.now();
    const ageCutoffMs = nowMs - maxAgeDays * 86_400_000;

    const longform = candidates
        .filter((c) => classifyComparableFormat(c) === 'youtube_longform')
        .sort((a, b) => {
            const ta = a.publishedAt ? Date.parse(a.publishedAt) : 0;
            const tb = b.publishedAt ? Date.parse(b.publishedAt) : 0;
            return tb - ta;
        });

    if (longform.length === 0) return [];

    const selected: T[] = [];
    const pickedIds = new Set<string>();

    // 1. Pick newestCount most recent long-form items
    for (const item of longform) {
        if (selected.length >= newestCount || selected.length >= cap) break;
        if (pickedIds.has(item.id)) continue;
        selected.push(item);
        pickedIds.add(item.id);
    }

    // 2. Compute channel outlier metrics over long-form pool and pick top outliers within maxAgeDays
    const metrics = computeChannelOutlierMetrics(longform, undefined, {
        minSampleSize,
        minMultiplier,
    });
    if (metrics.status === 'available' && selected.length < cap && outlierCount > 0) {
        const eligibleOutliers = longform
            .filter((item) => {
                if (pickedIds.has(item.id)) return false;
                const mult = metrics.multipliers.get(item.id) ?? 0;
                if (mult < minMultiplier) return false;
                if (item.publishedAt) {
                    const ts = Date.parse(item.publishedAt);
                    if (Number.isFinite(ts) && ts < ageCutoffMs) return false;
                }
                return true;
            })
            .sort((a, b) => (metrics.multipliers.get(b.id) ?? 0) - (metrics.multipliers.get(a.id) ?? 0));

        let outliersAdded = 0;
        for (const item of eligibleOutliers) {
            if (outliersAdded >= outlierCount || selected.length >= cap) break;
            selected.push(item);
            pickedIds.add(item.id);
            outliersAdded++;
        }
    }

    // 3. Pad any unfilled slots up to cap with next-newest remaining items
    for (const item of longform) {
        if (selected.length >= cap) break;
        if (pickedIds.has(item.id)) continue;
        selected.push(item);
        pickedIds.add(item.id);
    }

    return selected.slice(0, cap);
}
