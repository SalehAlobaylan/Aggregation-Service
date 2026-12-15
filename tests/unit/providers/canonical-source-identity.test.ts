import { describe, expect, it } from 'vitest';
import {
    canonicalSourceKey,
    normalizeArabicMatchKey,
    normalizeSourceIdentity,
} from '../../../src/utils/canonical-source-key.js';

describe('normalizeSourceIdentity (cross-platform canonical keys)', () => {
    it('normalizes web URLs with url: prefix and preserves canonicalSourceKey', () => {
        const res = normalizeSourceIdentity('HTTP://WWW.Example.com/Feed/?utm_source=x&a=1');
        expect(res.kind).toBe('url');
        expect(res.canonicalKey).toBe('url:https://example.com/feed?a=1');
        expect(res.bridgeOnly).toBe(false);
        expect(canonicalSourceKey('HTTP://WWW.Example.com/Feed/?utm_source=x&a=1')).toBe('https://example.com/feed?a=1');
    });

    it('normalizes YouTube UC channel IDs from URLs and prefixes', () => {
        const id = 'UC1234567890abcdefghij12';
        expect(normalizeSourceIdentity(`https://www.youtube.com/channel/${id}/videos`).canonicalKey).toBe(`yt:${id}`);
        expect(normalizeSourceIdentity(`yt:${id}`).bridgeOnly).toBe(false);
    });

    it('normalizes Reddit subreddits consistently', () => {
        expect(normalizeSourceIdentity('https://www.reddit.com/r/SaudiArabia/top/').canonicalKey).toBe('rd:r/saudiarabia');
        expect(normalizeSourceIdentity('r/SaudiArabia').canonicalKey).toBe('rd:r/saudiarabia');
        expect(normalizeSourceIdentity('rd:r/SaudiArabia').kind).toBe('rd');
    });

    it('normalizes X/Twitter handles', () => {
        expect(normalizeSourceIdentity('https://x.com/Thamanyah/status/123').canonicalKey).toBe('x:thamanyah');
        expect(normalizeSourceIdentity('@Thamanyah', 'x').canonicalKey).toBe('x:thamanyah');
    });

    it('normalizes Telegram channels', () => {
        expect(normalizeSourceIdentity('https://t.me/s/AlJazeeraChannel').canonicalKey).toBe('tg:aljazeerachannel');
        expect(normalizeSourceIdentity('@AlJazeeraChannel', 'tg').canonicalKey).toBe('tg:aljazeerachannel');
    });

    it('normalizes Spotify podcast show IDs', () => {
        expect(normalizeSourceIdentity('https://open.spotify.com/show/4rOoJ6Egrf8K2IrywzwOMk?si=abc').canonicalKey)
            .toBe('sp:show:4rOoJ6Egrf8K2IrywzwOMk');
    });

    it('marks TikTok and Instagram strictly as bridgeOnly=true (quarantined from Pods)', () => {
        const tt = normalizeSourceIdentity('https://www.tiktok.com/@PodClipsAr/video/123');
        expect(tt.kind).toBe('tt');
        expect(tt.canonicalKey).toBe('tt:@podclipsar');
        expect(tt.bridgeOnly).toBe(true);

        const ig = normalizeSourceIdentity('https://www.instagram.com/PodClipsAr/reels/');
        expect(ig.kind).toBe('ig');
        expect(ig.canonicalKey).toBe('ig:podclipsar');
        expect(ig.bridgeOnly).toBe(true);
    });
});

describe('normalizeArabicMatchKey', () => {
    it('normalizes diacritics, tatweel, Alef/Ya/Ta-Marbuta, and Arabic-Indic digits', () => {
        const a = normalizeArabicMatchKey('بُودْكَاسْت فِنْجَان — إِذَاعَة ثَمَانِيَة ١٤:٢٢');
        const b = normalizeArabicMatchKey('بودكاست فنجان — اذاعه ثمانيه 14:22');
        expect(a).toBe(b);
        expect(normalizeArabicMatchKey('حلقة ۱۲۳')).toBe('حلقه 123');
    });
});
