import { describe, expect, it } from 'vitest';
import {
    classifyComparableFormat,
    computeChannelOutlierMetrics,
    selectHybridInitialBackfill,
} from '../../../src/services/discovery/outlier-metrics.js';
import { scoreConfidence } from '../../../src/services/discovery/scorer.js';

describe('outlier-metrics (Shorts isolation & channel baseline)', () => {
    it('isolates YouTube Shorts (<=180s or /shorts/) so they never pollute long-form medians', () => {
        expect(classifyComparableFormat({ durationSec: 45 })).toBe('youtube_short');
        expect(classifyComparableFormat({ url: 'https://youtube.com/shorts/abc123' })).toBe('youtube_short');
        expect(classifyComparableFormat({ durationSec: 1800, url: 'https://youtube.com/watch?v=abc' })).toBe('youtube_longform');

        const shorts = Array.from({ length: 10 }, (_, i) => ({
            id: `short-${i}`,
            views: 5_000_000,
            durationSec: 30,
        }));
        const longform = [
            { id: 'lf-1', views: 18_000, durationSec: 2400 },
            { id: 'lf-2', views: 19_000, durationSec: 2100 },
            { id: 'lf-3', views: 20_000, durationSec: 3000 },
            { id: 'lf-4', views: 20_000, durationSec: 2700 },
            { id: 'lf-5', views: 21_000, durationSec: 1900 },
            { id: 'lf-6', views: 22_000, durationSec: 2500 },
            { id: 'lf-7', views: 120_000, durationSec: 3600 }, // 6.0x outlier
        ];

        const res = computeChannelOutlierMetrics([...shorts, ...longform], 10_000);
        expect(res.status).toBe('available');
        expect(res.sampleSize).toBe(7);
        expect(res.channelMedianViews).toBe(20_000);
        expect(res.multipliers.get('lf-7')).toBe(6);
        expect(res.multipliers.has('short-0')).toBe(false);
        expect(res.outlierHitRate).toBeCloseTo(1 / 7, 2);
        expect(res.breakoutRatio).toBe(2);
    });

    it('returns unavailable_small_sample when fewer than 5 long-form videos exist', () => {
        const res = computeChannelOutlierMetrics(
            [
                { id: 'a', views: 1000, durationSec: 1200 },
                { id: 'b', views: 50000, durationSec: 1200 },
            ],
            5000,
        );
        expect(res.status).toBe('unavailable_small_sample');
        expect(res.outlierHitRate).toBeNull();
        expect(res.channelMedianViews).toBeNull();
    });
});

describe('selectHybridInitialBackfill', () => {
    it('selects 2 newest + 3 top outliers strictly capped at maxResults=5 without duplicates', () => {
        const now = Date.parse('2026-12-13T00:00:00Z');
        const day = 86_400_000;
        const pool = [
            { id: 'newest-1', views: 10_000, durationSec: 2000, publishedAt: new Date(now - 1 * day).toISOString() },
            { id: 'newest-2-also-outlier', views: 90_000, durationSec: 2000, publishedAt: new Date(now - 2 * day).toISOString() },
            { id: 'normal-3', views: 10_000, durationSec: 2000, publishedAt: new Date(now - 5 * day).toISOString() },
            { id: 'outlier-a', views: 80_000, durationSec: 2000, publishedAt: new Date(now - 15 * day).toISOString() },
            { id: 'normal-4', views: 10_000, durationSec: 2000, publishedAt: new Date(now - 20 * day).toISOString() },
            { id: 'normal-5', views: 10_000, durationSec: 2000, publishedAt: new Date(now - 22 * day).toISOString() },
            { id: 'normal-6', views: 10_000, durationSec: 2000, publishedAt: new Date(now - 24 * day).toISOString() },
            { id: 'normal-7', views: 10_000, durationSec: 2000, publishedAt: new Date(now - 26 * day).toISOString() },
            { id: 'normal-8', views: 10_000, durationSec: 2000, publishedAt: new Date(now - 28 * day).toISOString() },
            { id: 'outlier-b', views: 60_000, durationSec: 2000, publishedAt: new Date(now - 30 * day).toISOString() },
            { id: 'outlier-c', views: 50_000, durationSec: 2000, publishedAt: new Date(now - 40 * day).toISOString() },
            { id: 'old-outlier-ignored', views: 500_000, durationSec: 2000, publishedAt: new Date(now - 300 * day).toISOString() },
            { id: 'short-ignored', views: 9_000_000, durationSec: 45, publishedAt: new Date(now - 1 * day).toISOString() },
        ];

        const picked = selectHybridInitialBackfill(pool, {
            maxResults: 5,
            newestCount: 2,
            outlierCount: 3,
            minSampleSize: 5,
            minMultiplier: 2.0,
            maxAgeDays: 180,
            nowMs: now,
        });

        expect(picked).toHaveLength(5);
        expect(picked.map((p) => p.id)).toEqual([
            'newest-1',
            'newest-2-also-outlier',
            'outlier-a',
            'outlier-b',
            'outlier-c',
        ]);
    });

    it('falls back cleanly to newest-only when sample size < 5', () => {
        const now = Date.parse('2026-12-13T00:00:00Z');
        const pool = [
            { id: 'a', views: 1000, durationSec: 1800, publishedAt: new Date(now - 1000).toISOString() },
            { id: 'b', views: 9000, durationSec: 1800, publishedAt: new Date(now - 2000).toISOString() },
            { id: 'c', views: 1000, durationSec: 1800, publishedAt: new Date(now - 3000).toISOString() },
        ];
        const picked = selectHybridInitialBackfill(pool, { maxResults: 2, nowMs: now });
        expect(picked.map((p) => p.id)).toEqual(['a', 'b']);
    });
});

describe('scoreConfidence with Plan 02 outlier momentum', () => {
    it('preserves exact legacy score when outlier_sample_size < 5 and boosts strong outlier channels', () => {
        const base = scoreConfidence(['تقنية'], ['بودكاست تقنية'], {
            items_count: 10,
            last_item_at: null,
            parse_ok: true,
        });
        const smallSample = scoreConfidence(['تقنية'], ['بودكاست تقنية'], {
            items_count: 10,
            last_item_at: null,
            parse_ok: true,
            outlier_sample_size: 3,
            outlier_hit_rate: 1.0,
        });
        expect(smallSample).toBe(base);

        const strongOutlier = scoreConfidence(['تقنية'], ['عنوان مختلف'], {
            items_count: 10,
            last_item_at: null,
            parse_ok: true,
            outlier_sample_size: 12,
            outlier_hit_rate: 0.9,
            breakout_ratio: 3.0,
        });
        const weakNoOutlier = scoreConfidence(['تقنية'], ['عنوان مختلف'], {
            items_count: 10,
            last_item_at: null,
            parse_ok: true,
        });
        expect(strongOutlier).toBeGreaterThan(weakNoOutlier);
    });
});
