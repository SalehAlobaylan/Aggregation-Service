import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    synthesizeShortFormDispatchViaEnrichment,
    type ShortFormDispatchRequest,
    type ShortFormDispatchResponse,
} from '../ai/enrichment-client.js';
import { getMediaInfo } from '../media/transcoder.js';
import { logger } from '../observability/logger.js';
import { runManagedProcess } from '../runtime/managed-process.js';
import { uploadFileWithManifest } from '../storage/manifest.js';
import { countWords, type ShortFormPolicy } from './short-form-router.js';

export const CAPTION_ONLY_MIN_WORDS = 40;
export const DEFAULT_MAX_COMPANION_AUDIO_SEC = 180;
const COMPANION_AUDIO_TIMEOUT_MS = 90_000;

export interface CompanionAudioInput {
    videoUrl: string;
    platform: 'TIKTOK' | 'INSTAGRAM';
    externalId: string;
    tenantId: string;
    maxDurationSec: number;
    signal?: AbortSignal;
}

export interface CompanionAudioResult {
    url: string;
    durationSec: number;
}

export interface SpokenDispatchInput {
    tenantId: string;
    platform: 'TIKTOK' | 'INSTAGRAM';
    externalId: string;
    originalUrl: string;
    creatorHandle: string;
    creatorDisplayName?: string | null;
    languageHint?: 'ar' | 'en' | 'auto';
    caption?: string | null;
    transcriptText?: string | null;
    durationSec?: number | null;
    publishedAt?: string | null;
    isVerifiedOfficial?: boolean;
    signal?: AbortSignal;
    requestId?: string;
}

export interface DispatchSourceProvenance extends Record<string, unknown> {
    platform: 'TIKTOK' | 'INSTAGRAM';
    creator_handle: string;
    creator_display_name: string | null;
    original_url: string;
    published_at: string | null;
    is_verbatim_transcript: false;
    is_verified_official: boolean;
    summary_bullets: string[];
    verbatim_pull_quote: string | null;
    quote_verified: boolean;
    entities: string[];
    is_breaking_announcement: boolean;
    model_provenance: {
        provider: string;
        model: string;
        cached: boolean;
    };
}

export type SpokenDispatchResult =
    | {
          status: 'synthesized';
          title: string;
          bodyText: string;
          excerpt: string;
          language: 'ar' | 'en';
          sourceProvenance: DispatchSourceProvenance;
          companionAudioUrl: string | null;
          companionAudioDurationSec: number | null;
          entities: string[];
          isBreakingAnnouncement: boolean;
      }
    | {
          status: 'skipped' | 'deferred';
          reason: string;
      };

export interface SpokenDispatchDeps {
    synthesize?: (
        payload: ShortFormDispatchRequest,
        opts: {
            spendContext: { tenant_id: string; trigger_source: string };
            requestId?: string;
            signal?: AbortSignal;
        },
    ) => Promise<ShortFormDispatchResponse>;
    extractCompanionAudio?: (input: CompanionAudioInput) => Promise<CompanionAudioResult | null>;
}

/**
 * Non-blocking best-effort companion audio extractor.
 * Downloads audio from the short-form URL via yt-dlp, transcodes to 64 kbps mono AAC
 * (`ffmpeg -vn -c:a aac -b:a 64k -ac 1 -ar 44100`), and uploads to Wahb S3/MinIO.
 * Any failure logs a warning and returns null so the readable DISPATCH still publishes.
 */
export async function extractCompanionAudio(
    input: CompanionAudioInput,
): Promise<CompanionAudioResult | null> {
    if (!input.videoUrl?.trim()) return null;

    const workDir = path.join(os.tmpdir(), `wahb-dispatch-audio-${randomUUID()}`);
    await fs.mkdir(workDir, { recursive: true });
    try {
        const rawTemplate = path.join(workDir, 'source.%(ext)s');
        let ytdlpStderr = '';
        const dlRes = await runManagedProcess({
            label: 'yt-dlp',
            args: [
                '--no-playlist',
                '--no-warnings',
                '-f',
                'bestaudio/best',
                '-o',
                rawTemplate,
                input.videoUrl,
            ],
            timeoutMs: COMPANION_AUDIO_TIMEOUT_MS,
            signal: input.signal,
            onStderr: (chunk) => {
                ytdlpStderr += chunk.toString();
            },
        });
        if (dlRes.code !== 0) {
            logger.warn('Companion audio yt-dlp download failed (non-blocking)', {
                platform: input.platform,
                externalId: input.externalId,
                stderr: ytdlpStderr.slice(-400),
            });
            return null;
        }

        const files = await fs.readdir(workDir);
        const downloaded = files.find((f) => f.startsWith('source.') && !f.endsWith('.part'));
        if (!downloaded) {
            return null;
        }
        const downloadedPath = path.join(workDir, downloaded);
        const outPath = path.join(workDir, 'companion.m4a');

        let ffmpegStderr = '';
        const ffRes = await runManagedProcess({
            label: 'ffmpeg',
            args: [
                '-y',
                '-i',
                downloadedPath,
                '-vn',
                '-c:a',
                'aac',
                '-b:a',
                '64k',
                '-ac',
                '1',
                '-ar',
                '44100',
                '-movflags',
                '+faststart',
                '-t',
                String(Math.max(1, input.maxDurationSec)),
                outPath,
            ],
            timeoutMs: COMPANION_AUDIO_TIMEOUT_MS,
            signal: input.signal,
            onStderr: (chunk) => {
                ffmpegStderr += chunk.toString();
            },
        });
        if (ffRes.code !== 0) {
            logger.warn('Companion audio ffmpeg transcode failed (non-blocking)', {
                platform: input.platform,
                externalId: input.externalId,
                stderr: ffmpegStderr.slice(-400),
            });
            return null;
        }

        const info = await getMediaInfo(outPath, { signal: input.signal });
        const durationSec = Math.max(1, Math.round(info.duration));
        if (durationSec > input.maxDurationSec + 2) {
            logger.info('Companion audio exceeds max duration after probe; skipping', {
                platform: input.platform,
                externalId: input.externalId,
                durationSec,
                maxDurationSec: input.maxDurationSec,
            });
            return null;
        }

        const fileBuf = await fs.readFile(outPath);
        const sha256 = createHash('sha256').update(fileBuf).digest('hex');
        const safeTenant = input.tenantId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeId = input.externalId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const key = `shortform/${safeTenant}/${input.platform.toLowerCase()}/${safeId}/companion-${sha256.slice(0, 16)}.m4a`;

        const receipt = await uploadFileWithManifest(
            {
                tenantId: input.tenantId,
                artifactRole: 'playback_audio',
                key,
                filePath: outPath,
                contentType: 'audio/mp4',
                tier: 'primary',
                inputDigest: sha256,
                creatorRole: 'short_form_dispatch',
            },
            input.signal,
        );

        return {
            url: receipt.url,
            durationSec,
        };
    } catch (error) {
        logger.warn('Companion audio extraction failed (non-blocking)', {
            platform: input.platform,
            externalId: input.externalId,
            error: error instanceof Error ? error.message : String(error),
        });
        return null;
    } finally {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

const TRAILING_CTA_LINE_RE =
    /(?:للدعم\s+و?\s*المساهمة|ممكن\s+تدعمنا|ادعمنا\s+عبر|لا\s+تنس[ىي]?\s+(?:اللايك|الاشتراك|المتابعة)|اشترك\s+في\s+القناة|فع[ّل]?\s+الجرس|اكتب(?:وا)?\s+لنا\s+في\s+التعليقات|رابط\s+(?:الدعم|القناة)\s+في\s+البايو|follow\s+for\s+more|like\s+and\s+subscribe|link\s+in\s+bio|support\s+us\s+on|hit\s+the\s+bell)/iu;

export function stripBoilerplateCtaText(raw: string): string {
    if (!raw) return '';
    const lines = raw.split(/\r?\n/);
    const kept: string[] = [];
    for (const line of lines) {
        const match = line.match(TRAILING_CTA_LINE_RE);
        if (!match || match.index === undefined) {
            kept.push(line);
            continue;
        }
        const prefix = line.slice(0, match.index).replace(/[\s\-–—:|•]+$/u, '').trim();
        if (prefix.length >= 16) {
            kept.push(prefix);
        }
    }
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function sanitizeDispatchHeadline(raw: string): string {
    return raw
        .replace(/[؟?]{2,}/g, (m) => (m.includes('؟') ? '؟' : '?'))
        .replace(/[!]{2,}/g, '')
        .replace(/[؟?!]{2,}/g, (m) => (m.includes('؟') ? '؟' : '?'))
        .replace(/\.{3,}/g, '…')
        .replace(/^\s*(?:تقرير|عاجل|شاهد|فيديو)\s*[.:\-–—…]+\s*/u, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
}

function normalizeLanguageHint(raw: string | null | undefined): 'ar' | 'en' | 'auto' {
    const val = (raw ?? '').trim().toLowerCase();
    if (val === 'ar' || val.startsWith('ar-')) return 'ar';
    if (val === 'en' || val.startsWith('en-')) return 'en';
    return 'auto';
}

/**
 * Orchestrates spoken short-form dispatch synthesis and optional companion audio extraction.
 *
 * Failure guarantees (Plan 02 §5):
 * - Empty transcript + caption < 40 meaningful words -> skip cleanly.
 * - Enrichment failure / budget cap -> defer cleanly (NEVER publish raw unedited ASR text).
 * - Companion audio extraction failure -> non-blocking; publish readable DISPATCH with null audio.
 */
export async function synthesizeSpokenDispatch(
    input: SpokenDispatchInput,
    policy: ShortFormPolicy,
    deps: SpokenDispatchDeps = {},
): Promise<SpokenDispatchResult> {
    const transcript = stripBoilerplateCtaText(input.transcriptText ?? '');
    const caption = stripBoilerplateCtaText(input.caption ?? '');

    if (!transcript && countWords(caption) < CAPTION_ONLY_MIN_WORDS) {
        return {
            status: 'skipped',
            reason: 'empty_transcript_and_caption_below_40_words',
        };
    }

    const synthesizeFn = deps.synthesize ?? synthesizeShortFormDispatchViaEnrichment;
    const extractAudioFn = deps.extractCompanionAudio ?? extractCompanionAudio;

    let synthesized: ShortFormDispatchResponse;
    try {
        synthesized = await synthesizeFn(
            {
                platform: input.platform,
                creator_handle: input.creatorHandle.replace(/^@/, ''),
                creator_display_name: input.creatorDisplayName ?? null,
                language_hint: normalizeLanguageHint(input.languageHint),
                caption,
                transcript_text: transcript,
                published_at: input.publishedAt ?? null,
                is_verified_official: Boolean(input.isVerifiedOfficial),
            },
            {
                spendContext: {
                    tenant_id: input.tenantId,
                    trigger_source: 'short_form_dispatch',
                },
                requestId: input.requestId,
                signal: input.signal,
            },
        );
    } catch (error) {
        logger.warn('Enrichment short-form dispatch synthesis failed; deferring without publishing raw ASR', {
            platform: input.platform,
            externalId: input.externalId,
            error: error instanceof Error ? error.message : String(error),
        });
        return {
            status: 'deferred',
            reason: error instanceof Error ? error.message : 'enrichment_dispatch_failed',
        };
    }

    const maxAudioSec =
        typeof policy.max_companion_audio_sec === 'number' && policy.max_companion_audio_sec >= 0
            ? policy.max_companion_audio_sec
            : DEFAULT_MAX_COMPANION_AUDIO_SEC;
    const audioEnabled = policy.enable_dispatch_companion_audio !== false && maxAudioSec > 0;
    const withinDurationCap =
        input.durationSec === null ||
        input.durationSec === undefined ||
        input.durationSec <= maxAudioSec;

    let companionAudioUrl: string | null = null;
    let companionAudioDurationSec: number | null = null;

    if (audioEnabled && withinDurationCap && input.originalUrl) {
        try {
            const audio = await extractAudioFn({
                videoUrl: input.originalUrl,
                platform: input.platform,
                externalId: input.externalId,
                tenantId: input.tenantId,
                maxDurationSec: maxAudioSec,
                signal: input.signal,
            });
            if (audio) {
                companionAudioUrl = audio.url;
                companionAudioDurationSec = audio.durationSec;
            }
        } catch (error) {
            logger.warn('Companion audio callback threw (non-blocking)', {
                platform: input.platform,
                externalId: input.externalId,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    const bodyText = synthesized.body_paragraphs
        .map((p) => p.trim())
        .filter(Boolean)
        .join('\n\n');
    const excerptSource =
        synthesized.summary_bullets.length > 0
            ? synthesized.summary_bullets.join(' • ')
            : synthesized.body_paragraphs[0] ?? synthesized.headline;

    const sourceProvenance: DispatchSourceProvenance = {
        platform: input.platform,
        creator_handle: input.creatorHandle.replace(/^@/, ''),
        creator_display_name: input.creatorDisplayName ?? null,
        original_url: input.originalUrl,
        published_at: input.publishedAt ?? null,
        is_verbatim_transcript: false,
        is_verified_official: Boolean(input.isVerifiedOfficial),
        summary_bullets: synthesized.summary_bullets,
        verbatim_pull_quote: synthesized.quote_verified ? synthesized.verbatim_pull_quote : null,
        quote_verified: synthesized.quote_verified,
        entities: synthesized.entities,
        is_breaking_announcement: synthesized.is_breaking_announcement,
        model_provenance: synthesized.model_provenance,
    };

    return {
        status: 'synthesized',
        title: sanitizeDispatchHeadline(synthesized.headline),
        bodyText: stripBoilerplateCtaText(bodyText) || bodyText,
        excerpt: stripBoilerplateCtaText(excerptSource).slice(0, 280),
        language: synthesized.language,
        sourceProvenance,
        companionAudioUrl,
        companionAudioDurationSec,
        entities: synthesized.entities,
        isBreakingAnnouncement: synthesized.is_breaking_announcement,
    };
}
