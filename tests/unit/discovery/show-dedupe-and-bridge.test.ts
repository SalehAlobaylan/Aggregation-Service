import { describe, expect, it } from 'vitest';
import { arabicShowFingerprint, isSameArabicShow } from '../../../src/services/discovery/show-dedupe.js';
import { HybridSearchProvider, type SourceSearchProvider } from '../../../src/services/discovery/search-provider.js';
import { extractOutboundSignalsFromRedditPosts } from '../../../src/services/intel/reddit-graph.js';
import { resolveParentFromShortFormClip } from '../../../src/services/intel/short-form-bridge.js';

describe('arabicShowFingerprint & cross-platform show dedupe', () => {
    it('matches identical Arabic shows across diacritics, Alef/Ta-Marbuta, and podcast prefixes', () => {
        const a = arabicShowFingerprint('بُودْكَاسْت فِنْجَان', 'إِذَاعَة ثَمَانِيَة');
        const b = arabicShowFingerprint('فنجان', 'اذاعة ثمانية');
        expect(a).toBe(b);
        expect(
            isSameArabicShow(
                { title: 'بودكاست بدون ورق', publisher: 'ثمانية' },
                { title: 'بدون ورق' },
            ),
        ).toBe(true);
    });
});

describe('short-form-bridge (hard quarantine against TikTok/Instagram Pods sources)', () => {
    it('resolves direct YouTube UC channel links to parent youtube candidates with provenance', () => {
        const ytId = 'UC1234567890abcdefghij12';
        const res = resolveParentFromShortFormClip({
            id: 'tt-1',
            author_handle: '@FنجانClips',
            views: 1_500_000,
            description: `أقوى مقطع من الحلقة الجديدة! تابع القناة الكاملة: https://www.youtube.com/channel/${ytId}`,
        });
        expect(res).not.toBeNull();
        expect(res!.kind).toBe('youtube');
        expect(res!.canonicalKey).toBe(`yt:${ytId}`);
        expect(res!.bridgeProvenance.resolution_confidence).toBeGreaterThanOrEqual(0.8);
        expect(res!.bridgeProvenance.bridge_source_platform).toBe('tiktok');
        expect(res!.bridgeProvenance.sample_clip_views_max).toBe(1_500_000);
    });

    it('returns null (never emits TIKTOK/INSTAGRAM candidate) when no parent YouTube/RSS link exists', () => {
        const res = resolveParentFromShortFormClip({
            id: 'tt-2',
            author_handle: '@randomclips',
            views: 500_000,
            description: 'مقطع قصير بدون رابط قناة #ترند',
        });
        expect(res).toBeNull();
    });
});

describe('reddit-graph outbound signal extraction', () => {
    it('extracts Arabic news domains and YouTube channel links while filtering Reddit/Imgur hosts', () => {
        const ytId = 'UC1234567890abcdefghij12';
        const res = extractOutboundSignalsFromRedditPosts('SaudiArabia', [
            {
                id: 'p1',
                title: 'تقرير اقتصادي',
                url: 'https://www.argaam.com/ar/article/123',
                selftext: `شاهد الحلقة https://www.youtube.com/channel/${ytId}`,
                score: 50,
                num_comments: 12,
            },
            {
                id: 'p2',
                title: 'صورة',
                url: 'https://i.redd.it/abc.png',
                score: 20,
                num_comments: 2,
            },
        ]);

        expect(res.newsDomains.get('argaam.com')).toBe(1);
        expect(res.newsDomains.has('i.redd.it')).toBe(false);
        expect(res.youtubeChannelIds.has(ytId)).toBe(true);
        expect(res.edges.some((e) => e.from === 'rd:r/saudiarabia' && e.to === 'argaam.com')).toBe(true);
        expect(res.edges.some((e) => e.from === 'rd:r/saudiarabia' && e.to === `yt:${ytId}`)).toBe(true);
    });
});

describe('HybridSearchProvider (Mesh + curated Arabic catalog merge)', () => {
    it('merges mesh search origins with curated Arabic catalog without duplicates', async () => {
        const mockMesh: SourceSearchProvider = {
            via: 'monid-search',
            async search() {
                return [
                    { siteUrl: 'https://asharqbusiness.com', title: 'اقتصاد الشرق', via: 'monid-search' },
                    { siteUrl: 'https://asharqbusiness.com', title: 'duplicate', via: 'monid-search' },
                ];
            },
        };
        const hybrid = new HybridSearchProvider(undefined, mockMesh);
        const results = await hybrid.search({
            name: 'اقتصاد',
            keywords: ['اقتصاد'],
            languages: ['ar'],
            category: 'news',
        });
        expect(results[0]?.siteUrl).toBe('https://asharqbusiness.com');
        expect(results.filter((r) => r.siteUrl === 'https://asharqbusiness.com')).toHaveLength(1);
        expect(results.length).toBeGreaterThan(5);
    });
});
