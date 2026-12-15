/**
 * Plan 03 — Pre-Download Transcript-First Gate for YouTube Pods Media.
 *
 * Fetches timestamped captions via Plan 01 `youtube.transcript` BEFORE invoking
 * yt-dlp/FFmpeg/Deepgram. Clearly unsuitable (music-only, non-speech, or wrong-language
 * when Arabic is required) items short-circuit with `skipped_unsuitable`; any missing or
 * rate-limited transcript degrades safely to `unavailable_bypassed` so valid media is
 * NEVER dropped due to external transcript lookup failures.
 */

import type { z } from 'zod';
import { executeCapability } from '../providers/index.js';
import type { youtubeTranscriptInputSchema, youtubeTranscriptOutputSchema } from '../providers/contracts/youtube.js';
import { extractYouTubeVideoId } from './comment-anchors.js';

type YouTubeTranscriptInput = z.infer<typeof youtubeTranscriptInputSchema>;
type YouTubeTranscriptOutput = z.infer<typeof youtubeTranscriptOutputSchema>;

export type PreScreenStatus =
    | 'not_run'
    | 'passed'
    | 'skipped_unsuitable'
    | 'unavailable_bypassed';

export interface PreScreenEvaluation {
    verdict: 'pass' | 'skipped_unsuitable';
    suitability: 'audio_first_show' | 'audio_first_talking_head' | 'unsuitable' | 'unknown';
    confidence: number;
    reason: string | null;
    arabicCharRatio: number;
    wordCount: number;
    speechChars: number;
}

export interface PreScreenCaptionArtifact {
    fullText: string;
    language: string;
    segments: Array<{ start: number; end: number; text: string }>;
    source: 'youtube_auto' | 'youtube_human';
    provider: 'youtube' | 'monid';
    provenance: 'source_caption' | 'monid_caption';
}

export interface YouTubePreScreenResult {
    status: PreScreenStatus;
    proceedDownload: boolean;
    reason: string | null;
    suitability?: PreScreenEvaluation['suitability'];
    confidence?: number;
    arabicCharRatio?: number;
    estimatedBytesAvoided?: number;
    captionArtifact?: PreScreenCaptionArtifact;
}

const ARABIC_CHAR_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g;
const LETTER_REGEX = /\p{L}/gu;
const MUSIC_MARKER_REGEX = /\[(?:music|applause|laughter|singing|instrumental|موسيقى|غناء|تصفيق)\]|\b(?:official\s+music\s+video|lyric\s+video|lyrics|karaoke|instrumental|موسيقى\s+فقط|أغنية|فيديو\s+كليب)\b/gi;
const UNSUITABLE_CATEGORIES = new Set(['music', 'gaming', 'autos & vehicles', 'pets & animals']);
const ESTIMATED_720P_BYTES_PER_SEC = 180_000; // ~1.4 Mbps conservative 720p estimate

export function computeArabicCharRatio(text: string): number {
    if (!text) return 0;
    const letters = text.match(LETTER_REGEX);
    if (!letters || letters.length === 0) return 0;
    const arabic = text.match(ARABIC_CHAR_REGEX);
    return (arabic?.length ?? 0) / letters.length;
}

export function evaluatePreScreenTranscript(args: {
    title?: string;
    excerpt?: string;
    categories?: string[];
    transcriptText: string;
    durationSec?: number | null;
    requireArabic?: boolean;
}): PreScreenEvaluation {
    const rawText = (args.transcriptText ?? '').trim();
    const cleanedNoMusic = rawText.replace(MUSIC_MARKER_REGEX, ' ').replace(/\s+/g, ' ').trim();
    const speechChars = (cleanedNoMusic.match(LETTER_REGEX) ?? []).length;
    const words = cleanedNoMusic ? cleanedNoMusic.split(/\s+/).filter(Boolean) : [];
    const wordCount = words.length;
    const arabicCharRatio = computeArabicCharRatio(cleanedNoMusic || rawText);

    const metaText = `${args.title ?? ''} ${args.excerpt ?? ''}`.toLowerCase();
    const musicMarkerMatches = (rawText.match(MUSIC_MARKER_REGEX) ?? []).length;
    const titleMusicMatch = /(?:official\s+music\s+video|lyric\s+video|karaoke|instrumental|فيديو\s+كليب|أغنية\s+رسمية|موسيقى\s+هادئة)/i.test(metaText);
    const hasUnsuitableCategory = (args.categories ?? []).some((c) => UNSUITABLE_CATEGORIES.has(c.trim().toLowerCase()));

    // 1. Music-only / non-speech transcript (high confidence)
    if (
        (musicMarkerMatches >= 3 && wordCount < 45) ||
        (titleMusicMatch && wordCount < 80) ||
        (hasUnsuitableCategory && wordCount < 35 && speechChars < 180)
    ) {
        return {
            verdict: 'skipped_unsuitable',
            suitability: 'unsuitable',
            confidence: 0.9,
            reason: 'prescreen_music_or_non_speech',
            arabicCharRatio,
            wordCount,
            speechChars,
        };
    }

    // 2. Non-Arabic transcript when Arabic target language is required
    if (args.requireArabic && speechChars >= 80 && arabicCharRatio < 0.08) {
        return {
            verdict: 'skipped_unsuitable',
            suitability: 'unsuitable',
            confidence: 0.88,
            reason: `prescreen_non_arabic_transcript (arabic_ratio=${arabicCharRatio.toFixed(2)})`,
            arabicCharRatio,
            wordCount,
            speechChars,
        };
    }

    // 3. Spoken audio-first content passes
    const suitability = wordCount >= 80 ? 'audio_first_show' : 'unknown';
    return {
        verdict: 'pass',
        suitability,
        confidence: wordCount >= 80 ? 0.8 : 0.5,
        reason: null,
        arabicCharRatio,
        wordCount,
        speechChars,
    };
}

export async function runYouTubePreScreen(args: {
    contentItemId: string;
    sourceUrl: string;
    title?: string;
    excerpt?: string;
    categories?: string[];
    durationSec?: number | null;
    prescreenEnabled: boolean;
    requireArabic?: boolean;
    tenantId?: string;
}): Promise<YouTubePreScreenResult> {
    if (!args.prescreenEnabled) {
        return { status: 'not_run', proceedDownload: true, reason: null };
    }

    const videoId = extractYouTubeVideoId(args.sourceUrl);
    if (!videoId) {
        return { status: 'unavailable_bypassed', proceedDownload: true, reason: 'invalid_youtube_video_id' };
    }

    let payload: YouTubeTranscriptOutput | null = null;
    let providerUsed: 'youtube' | 'monid' = 'youtube';
    let provenance: 'source_caption' | 'monid_caption' = 'source_caption';

    try {
        const res = await executeCapability<YouTubeTranscriptInput, YouTubeTranscriptOutput>({
            capability: 'youtube.transcript',
            input: { videoId, language: args.requireArabic ? 'ar' : undefined },
            tenantId: args.tenantId ?? 'default',
        });
        if (res.status !== 'ok' || !res.payload || !Array.isArray(res.payload.segments) || res.payload.segments.length === 0) {
            return {
                status: 'unavailable_bypassed',
                proceedDownload: true,
                reason: res.error_code ?? 'transcript_unavailable',
            };
        }
        payload = res.payload;
        if (res.adapter_id?.startsWith('monid') || res.tier_used === 1) {
            providerUsed = 'monid';
            provenance = 'monid_caption';
        }
    } catch {
        return {
            status: 'unavailable_bypassed',
            proceedDownload: true,
            reason: 'transcript_lookup_error',
        };
    }

    const fullText = payload.segments.map((s) => (s.text ?? '').trim()).filter(Boolean).join(' ').trim();
    if (!fullText) {
        return {
            status: 'unavailable_bypassed',
            proceedDownload: true,
            reason: 'empty_transcript',
        };
    }

    const evaluation = evaluatePreScreenTranscript({
        title: args.title,
        excerpt: args.excerpt,
        categories: args.categories,
        transcriptText: fullText,
        durationSec: args.durationSec,
        requireArabic: args.requireArabic,
    });

    if (evaluation.verdict === 'skipped_unsuitable') {
        const estDuration = Math.max(60, args.durationSec ?? 900);
        return {
            status: 'skipped_unsuitable',
            proceedDownload: false,
            reason: evaluation.reason,
            suitability: evaluation.suitability,
            confidence: evaluation.confidence,
            arabicCharRatio: evaluation.arabicCharRatio,
            estimatedBytesAvoided: estDuration * ESTIMATED_720P_BYTES_PER_SEC,
        };
    }

    // Build monotonic caption artifact for Media-Service durable caption import
    const monotonicSegments: Array<{ start: number; end: number; text: string }> = [];
    let prevStart = -1;
    for (const seg of payload.segments ?? []) {
        const start = Math.max(0, seg.start_ms / 1000);
        const end = Math.max(start + 0.05, seg.end_ms / 1000);
        const text = (seg.text ?? '').trim();
        if (!text || start < prevStart - 0.05) continue;
        monotonicSegments.push({ start, end, text });
        prevStart = start;
    }

    return {
        status: 'passed',
        proceedDownload: true,
        reason: null,
        suitability: evaluation.suitability,
        confidence: evaluation.confidence,
        arabicCharRatio: evaluation.arabicCharRatio,
        captionArtifact: {
            fullText,
            language: payload.language || (evaluation.arabicCharRatio >= 0.3 ? 'ar' : 'en'),
            segments: monotonicSegments,
            source: 'youtube_auto',
            provider: providerUsed,
            provenance,
        },
    };
}
