/**
 * canonicalSourceKey & normalizeSourceIdentity — stable dedupe keys for URLs
 * and cross-platform social/media identities.
 *
 * `canonicalSourceKey` preserves existing URL normalization: lowercases host,
 * strips a leading `www.`, forces https, drops trailing slashes and known
 * tracking params.
 *
 * `normalizeSourceIdentity` extends this with deterministic cross-platform
 * prefixes (`url:`, `yt:`, `rd:`, `x:`, `tg:`, `sp:`, `tt:`, `ig:`) and marks
 * short-form platforms (`tt`, `ig`) as `bridgeOnly: true` so they can never
 * pass Pods `ContentSource` creation validation.
 */

const TRACKING_PARAMS = new Set([
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_term',
    'utm_content',
    'fbclid',
    'gclid',
    'mc_cid',
    'mc_eid',
    'ref',
    'ref_src',
    'igshid',
]);

export function canonicalSourceKey(rawUrl: string): string {
    const trimmed = (rawUrl ?? '').trim();
    if (!trimmed) {
        return '';
    }
    try {
        const u = new URL(trimmed);

        let host = u.hostname.toLowerCase();
        if (host.startsWith('www.')) {
            host = host.slice(4);
        }

        const params = new URLSearchParams(u.search);
        for (const key of [...params.keys()]) {
            if (TRACKING_PARAMS.has(key.toLowerCase())) {
                params.delete(key);
            }
        }
        params.sort();
        const search = params.toString();

        const path = u.pathname.replace(/\/+$/, '');

        return `https://${host}${path}${search ? `?${search}` : ''}`.toLowerCase();
    } catch {
        return trimmed.toLowerCase();
    }
}

export type SourceIdentityKind = 'url' | 'yt' | 'rd' | 'x' | 'tg' | 'sp' | 'tt' | 'ig';

export interface NormalizedSourceIdentity {
    kind: SourceIdentityKind;
    canonicalKey: string;
    rawInput: string;
    normalizedHost?: string;
    bridgeOnly: boolean;
}

const YT_CHANNEL_RE = /UC[0-9A-Za-z_-]{22}/;
const X_HANDLE_RE = /^[a-z0-9_]{1,15}$/;
const SPOTIFY_SHOW_RE = /show\/([A-Za-z0-9]{10,40})/;

const ARABIC_INDIC_DIGITS: Record<string, string> = {
    '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
    '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
    '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
    '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

/**
 * normalizeArabicMatchKey — deterministic Arabic/bilingual normalization for
 * matching, deduplication, and hash keys ONLY (never mutates display titles or
 * canonical URLs).
 */
export function normalizeArabicMatchKey(text: string): string {
    if (!text) return '';
    return text
        .normalize('NFC')
        .replace(/[\u064B-\u065F\u0670\u0640]/g, '') // diacritics + tatweel
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_INDIC_DIGITS[ch] ?? ch)
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanHandle(raw: string, prefixPattern?: RegExp): string {
    let s = raw.trim().normalize('NFC');
    if (prefixPattern) {
        s = s.replace(prefixPattern, '');
    }
    s = s.replace(/^@+/, '');
    s = s.split(/[/?#]/)[0] ?? '';
    return s.trim().toLowerCase();
}

export function normalizeSourceIdentity(
    rawInput: string,
    hintKind?: SourceIdentityKind,
): NormalizedSourceIdentity {
    const raw = (rawInput ?? '').trim();
    if (!raw) {
        return { kind: hintKind ?? 'url', canonicalKey: '', rawInput: raw, bridgeOnly: false };
    }

    // Explicit prefixed inputs
    const lower = raw.toLowerCase();
    if (lower.startsWith('yt:') || hintKind === 'yt') {
        const match = raw.match(YT_CHANNEL_RE);
        const id = match ? match[0] : raw.replace(/^yt:/i, '').trim();
        return { kind: 'yt', canonicalKey: `yt:${id}`, rawInput: raw, normalizedHost: 'youtube.com', bridgeOnly: false };
    }
    if (lower.startsWith('rd:') || hintKind === 'rd' || /(?:^|\/\/)(?:www\.|old\.)?reddit\.com\/r\//i.test(raw) || /^\/?r\//i.test(raw)) {
        const sub = raw
            .replace(/^rd:/i, '')
            .replace(/^https?:\/\/(?:www\.|old\.)?reddit\.com\//i, '')
            .replace(/^\/?r\//i, '')
            .split(/[/?#]/)[0]
            ?.trim()
            .toLowerCase() ?? '';
        return { kind: 'rd', canonicalKey: `rd:r/${sub}`, rawInput: raw, normalizedHost: 'reddit.com', bridgeOnly: false };
    }
    if (lower.startsWith('x:') || hintKind === 'x' || /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\//i.test(raw)) {
        const handle = cleanHandle(raw.replace(/^x:/i, ''), /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\//i);
        const validHandle = X_HANDLE_RE.test(handle) ? handle : handle.replace(/[^a-z0-9_]/g, '').slice(0, 15);
        return { kind: 'x', canonicalKey: `x:${validHandle}`, rawInput: raw, normalizedHost: 'x.com', bridgeOnly: false };
    }
    if (lower.startsWith('tg:') || hintKind === 'tg' || /^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\//i.test(raw)) {
        const channel = cleanHandle(raw.replace(/^tg:/i, ''), /^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\/(?:s\/)?/i);
        return { kind: 'tg', canonicalKey: `tg:${channel}`, rawInput: raw, normalizedHost: 't.me', bridgeOnly: false };
    }
    if (lower.startsWith('sp:') || hintKind === 'sp' || /^https?:\/\/open\.spotify\.com\/show\//i.test(raw)) {
        const match = raw.match(SPOTIFY_SHOW_RE);
        const id = match ? match[1] : raw.replace(/^sp:(?:show:)?/i, '').split(/[/?#]/)[0]?.trim() ?? '';
        return { kind: 'sp', canonicalKey: `sp:show:${id}`, rawInput: raw, normalizedHost: 'open.spotify.com', bridgeOnly: false };
    }
    if (lower.startsWith('tt:') || hintKind === 'tt' || /^https?:\/\/(?:www\.|m\.)?tiktok\.com\/@/i.test(raw)) {
        const handle = cleanHandle(raw.replace(/^tt:/i, ''), /^https?:\/\/(?:www\.|m\.)?tiktok\.com\//i);
        return { kind: 'tt', canonicalKey: `tt:@${handle}`, rawInput: raw, normalizedHost: 'tiktok.com', bridgeOnly: true };
    }
    if (lower.startsWith('ig:') || hintKind === 'ig' || /^https?:\/\/(?:www\.)?instagram\.com\//i.test(raw)) {
        const handle = cleanHandle(raw.replace(/^ig:/i, ''), /^https?:\/\/(?:www\.)?instagram\.com\//i);
        return { kind: 'ig', canonicalKey: `ig:${handle}`, rawInput: raw, normalizedHost: 'instagram.com', bridgeOnly: true };
    }
    if (/^https?:\/\/(?:www\.|m\.)?youtube\.com\/channel\/UC[0-9A-Za-z_-]{22}/i.test(raw)) {
        const match = raw.match(YT_CHANNEL_RE)!;
        return { kind: 'yt', canonicalKey: `yt:${match[0]}`, rawInput: raw, normalizedHost: 'youtube.com', bridgeOnly: false };
    }

    const strippedUrl = raw.replace(/^url:/i, '');
    const key = canonicalSourceKey(strippedUrl);
    let normalizedHost: string | undefined;
    try {
        normalizedHost = new URL(key).hostname;
    } catch {
        // leave undefined
    }
    return {
        kind: 'url',
        canonicalKey: key ? `url:${key}` : '',
        rawInput: raw,
        normalizedHost,
        bridgeOnly: false,
    };
}
