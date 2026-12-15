/**
 * scoreConfidence — pure lexical + health confidence for a candidate (no ML;
 * semantic relevance is a later, CMS-side slice). Range 0..1.
 */
import type { FeedHealth } from './types.js';

export function scoreConfidence(
    keywords: string[],
    sampleTitles: string[],
    health: FeedHealth
): number {
    const kw = keywords.map((k) => k.toLowerCase().trim()).filter(Boolean);
    const text = sampleTitles.join(' ').toLowerCase();

    // Keyword hit-rate across the sample (neutral 0.3 when no keywords given).
    let hits = 0;
    for (const k of kw) {
        if (text.includes(k)) hits++;
    }
    const keywordScore = kw.length > 0 ? hits / kw.length : 0.3;

    // Volume: more items → healthier (caps at 20).
    const volumeScore = Math.min(1, (health.items_count ?? 0) / 20);

    // Recency of the newest item.
    let recencyScore = 0.5;
    if (health.last_item_at) {
        const ageDays = (Date.now() - Date.parse(health.last_item_at)) / 86_400_000;
        recencyScore = ageDays <= 2 ? 1 : ageDays <= 7 ? 0.8 : ageDays <= 30 ? 0.5 : 0.2;
    }

    const baseScore = 0.6 * keywordScore + 0.2 * volumeScore + 0.2 * recencyScore;

    // Plan 02: blend outlier momentum ONLY when sample_size >= 5 and outlier_hit_rate is present,
    // preserving exact legacy scoring whenever outlier metadata is absent.
    if (
        typeof health.outlier_sample_size === 'number' &&
        health.outlier_sample_size >= 5 &&
        typeof health.outlier_hit_rate === 'number' &&
        Number.isFinite(health.outlier_hit_rate)
    ) {
        const hit = Math.max(0, Math.min(1, health.outlier_hit_rate));
        const brRaw = typeof health.breakout_ratio === 'number' && health.breakout_ratio > 0 ? health.breakout_ratio : 0;
        const brNorm = Math.min(1, Math.log1p(brRaw) / Math.log1p(3));
        const outlierMomentum = 0.65 * hit + 0.35 * brNorm;
        const blended = 0.85 * baseScore + 0.15 * outlierMomentum;
        return Math.round(blended * 100) / 100;
    }

    return Math.round(baseScore * 100) / 100;
}
