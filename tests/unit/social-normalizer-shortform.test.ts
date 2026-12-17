import { describe, expect, it } from 'vitest';
import { socialNormalizer } from '../../src/normalizers/social.normalizer.js';
import { knownDurationAdmissionFailure } from '../../src/services/pods-admission.js';
import type { RawFetchedItem } from '../../src/fetchers/types.js';

function shortFormItem(overrides: Partial<RawFetchedItem> = {}): RawFetchedItem {
    return {
        externalId: 'vid-1',
        sourceType: 'TIKTOK',
        url: 'https://www.tiktok.com/@creator/video/1',
        title: 'Test post',
        content: 'Some caption',
        publishedAt: '2026-12-16T00:00:00.000Z',
        duration: 45,
        metadata: { shortFormRouteClass: 'spoken_news_dispatch' },
        fetchedAt: '2026-12-16T00:00:00.000Z',
        ...overrides,
    };
}

describe('socialNormalizer short-form admission contract', () => {
    it('maps a 45s spoken_news_dispatch to NEWS/DISPATCH so News Dispatches survive Pods admission', () => {
        const normalized = socialNormalizer.normalize(shortFormItem({ duration: 45 }));

        expect(normalized.type).toBe('NEWS');
        expect(normalized.format).toBe('DISPATCH');
        expect(knownDurationAdmissionFailure(normalized.type, normalized.durationSec)).toBeUndefined();
    });

    it('maps a 320s long_spoken_pod to VIDEO and passes admission', () => {
        const normalized = socialNormalizer.normalize(
            shortFormItem({
                duration: 320,
                metadata: { shortFormRouteClass: 'long_spoken_pod' },
            }),
        );

        expect(normalized.type).toBe('VIDEO');
        expect(knownDurationAdmissionFailure(normalized.type, normalized.durationSec)).toBeUndefined();
    });

    it('maps carousel explainers to NEWS/CAROUSEL so they survive admission', () => {
        const normalized = socialNormalizer.normalize(
            shortFormItem({ metadata: { shortFormRouteClass: 'carousel_explainer' } }),
        );

        expect(normalized.type).toBe('NEWS');
        expect(normalized.format).toBe('CAROUSEL');
        expect(knownDurationAdmissionFailure(normalized.type, normalized.durationSec)).toBeUndefined();
    });

    it('regression guard: a short VIDEO route is still rejected by Pods admission', () => {
        expect(knownDurationAdmissionFailure('VIDEO', 45)).toBe('media_duration_below_pods_minimum');
    });
});
