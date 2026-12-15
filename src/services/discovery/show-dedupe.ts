/**
 * Cross-platform Arabic show fingerprinting & deduplication (Plan 02).
 *
 * Prevents duplicate suggestions when the same Arabic podcast appears across
 * Apple Podcasts RSS, Spotify, and YouTube under slight diacritic/Alef/prefix
 * variations (e.g. "بُودْكَاسْت فِنْجَان" vs "فنجان").
 */
import { normalizeArabicMatchKey } from '../../utils/canonical-source-key.js';

const LEADING_SHOW_PREFIXES = /^(?:بودكاست|برنامج|اذاعه|قناه|podcast|show)\s+/i;

export function arabicShowFingerprint(title: string, publisher?: string | null): string {
    const normTitle = normalizeArabicMatchKey(title)
        .replace(LEADING_SHOW_PREFIXES, '')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!normTitle) return '';
    if (!publisher) return normTitle;
    const normPub = normalizeArabicMatchKey(publisher)
        .replace(LEADING_SHOW_PREFIXES, '')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return normPub && normPub !== normTitle ? `${normTitle}|${normPub}` : normTitle;
}

export function isSameArabicShow(
    a: { title: string; publisher?: string | null },
    b: { title: string; publisher?: string | null },
): boolean {
    const fa = arabicShowFingerprint(a.title);
    const fb = arabicShowFingerprint(b.title);
    if (!fa || !fb) return false;
    if (fa === fb) return true;
    const fullA = arabicShowFingerprint(a.title, a.publisher);
    const fullB = arabicShowFingerprint(b.title, b.publisher);
    return fullA !== '' && fullA === fullB;
}
