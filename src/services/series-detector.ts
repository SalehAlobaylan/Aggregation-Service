import { unlink } from "fs/promises";
import {
  generateEmbeddingViaEnrichment,
  type AISpendContext,
} from "../ai/enrichment-client.js";
import { cmsClient } from "../cms/client.js";
import { downloadShortFormMedia } from "../media/downloader.js";
import { getMediaInfo } from "../media/transcoder.js";
import { reserveLocalScratch } from "../runtime/local-reservations.js";
import { uploadFile } from "../storage/index.js";
import { logger } from "../observability/logger.js";

export interface DetectedSeriesPart {
  seriesKey: string;
  partOrdinal: number;
  declaredTotalParts: number | null;
  isExplicitFinal: boolean;
  matchedMarker: string;
}

export interface SeriesCohesionResult {
  minPairwiseCohesion: number;
  meanPairwiseCohesion: number;
  pairCount: number;
  passesGate: boolean;
}

export interface MultiVoiceTakeCandidate {
  externalId: string;
  platform: "TIKTOK" | "INSTAGRAM";
  storyId: string;
  creatorHandle: string;
  creatorDisplayName?: string | null;
  originalUrl: string;
  s3AudioKey: string;
  durationMs: number;
  transcriptText: string;
  transcriptSegments: Array<{ start_ms: number; end_ms: number; text: string }>;
  speechClarityScore?: number;
  publishedAt: string;
}

export interface MultiVoiceSelectionResult {
  storyId: string;
  selected: MultiVoiceTakeCandidate[];
  totalDurationSec: number;
}

const ARABIC_INDIC_MAP: Record<string, string> = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
  "۰": "0",
  "۱": "1",
  "۲": "2",
  "۳": "3",
  "۴": "4",
  "۵": "5",
  "۶": "6",
  "۷": "7",
  "۸": "8",
  "۹": "9",
};

const ARABIC_ORDINAL_MAP: Record<string, number> = {
  الأول: 1,
  الاول: 1,
  أول: 1,
  اول: 1,
  الثاني: 2,
  ثاني: 2,
  الثالث: 3,
  ثالث: 3,
  الرابع: 4,
  رابع: 4,
  الخامس: 5,
  خامس: 5,
  السادس: 6,
  سادس: 6,
  السابع: 7,
  سابع: 7,
  الثامن: 8,
  ثامن: 8,
};

const ARABIC_FINAL_WORDS = new Set(["الأخير", "الاخير", "أخير", "اخير"]);

export const SERIES_MIN_PARTS = 2;
export const SERIES_MAX_PARTS = 8;
export const DEFAULT_MIN_SERIES_COHESION = 0.75;
export const MULTI_VOICE_MIN_TAKES = 3;
export const MULTI_VOICE_MAX_TAKES = 6;
export const MULTI_VOICE_MAX_TAKE_DURATION_MS = 120_000;
export const PODS_MIN_DURATION_SEC = 270;
export const PODS_MAX_DURATION_SEC = 2400;

/**
 * Normalize Arabic-Indic and Eastern Arabic-Indic digits to ASCII 0-9.
 */
export function normalizeArabicNumerals(input: string): string {
  return input.replace(/[٠-٩۰-۹]/g, (digit) => ARABIC_INDIC_MAP[digit] ?? digit);
}

/**
 * Build a stable normalized series_key by stripping part markers, hashtags,
 * punctuation, and collapsing whitespace.
 */
export function normalizeSeriesKey(
  rawCaption: string,
  matchedMarker?: string,
): string {
  let cleaned = normalizeArabicNumerals(rawCaption);
  if (matchedMarker) {
    cleaned = cleaned.replace(matchedMarker, " ");
  }
  cleaned = cleaned
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(
      /(?:الجزء|الحلقة|حلقة)\s*(?:\d+|الأول|الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|الأخير|الاخير)(?:\s*من\s*\d+)?/gu,
      " ",
    )
    .replace(/(?:^|\s)ج\s*\d+(?=\s|$|[^\p{L}\p{N}])/gu, " ")
    .replace(/\b(?:part|pt\.?|ep\.?|episode)\s*\d+(?:\s*(?:of|\/)\s*\d+)?\b/gi, " ")
    .replace(/\b\d+\s*\/\s*\d+\b/g, " ")
    .replace(/(?:تكملة|تابع)\s*/gu, " ")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  if (!cleaned) {
    return "untitled-series";
  }
  return cleaned.slice(0, 180);
}

/**
 * Deterministic Arabic & English part-marker extractor.
 * Supports:
 * - "الجزء الأول", "الجزء ٣", "الجزء الثاني من 4", "الجزء الأخير"
 * - "ج2", "ج 3"
 * - "Part 2/4", "Part 2 of 4", "Pt. 3", "Episode 2", "#part2"
 * - "2/4"
 * - "تكملة القصة", "تابع ..."
 */
export function parseSeriesPartMarker(
  caption: string | null | undefined,
): DetectedSeriesPart | null {
  if (!caption || !caption.trim()) return null;
  const normalized = normalizeArabicNumerals(caption);

  // 1. Arabic explicit part / episode: الجزء الأول | الجزء 3 | الجزء 2 من 4 | الجزء الأخير
  const arabicPartRe =
    /(?:الجزء|الحلقة|حلقة)\s*(?:(\d+)|(الأول|الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|الأخير|الاخير))(?:\s*(?:من|\/)\s*(\d+))?/u;
  const arabicMatch = normalized.match(arabicPartRe);
  if (arabicMatch) {
    const matchedMarker = arabicMatch[0];
    const numStr = arabicMatch[1];
    const word = arabicMatch[2];
    const totalStr = arabicMatch[3];
    const declaredTotal = totalStr ? parseInt(totalStr, 10) : null;

    if (word && ARABIC_FINAL_WORDS.has(word)) {
      const ordinal =
        declaredTotal && declaredTotal >= 2 && declaredTotal <= SERIES_MAX_PARTS
          ? declaredTotal
          : 2;
      return {
        seriesKey: normalizeSeriesKey(normalized, matchedMarker),
        partOrdinal: ordinal,
        declaredTotalParts:
          declaredTotal && declaredTotal >= 2 && declaredTotal <= SERIES_MAX_PARTS
            ? declaredTotal
            : null,
        isExplicitFinal: true,
        matchedMarker,
      };
    }

    const ordinal = numStr
      ? parseInt(numStr, 10)
      : word
        ? ARABIC_ORDINAL_MAP[word] ?? 0
        : 0;
    if (ordinal >= 1 && ordinal <= SERIES_MAX_PARTS) {
      const validTotal =
        declaredTotal &&
        declaredTotal >= ordinal &&
        declaredTotal <= SERIES_MAX_PARTS
          ? declaredTotal
          : null;
      return {
        seriesKey: normalizeSeriesKey(normalized, matchedMarker),
        partOrdinal: ordinal,
        declaredTotalParts: validTotal,
        isExplicitFinal: validTotal !== null && ordinal === validTotal,
        matchedMarker,
      };
    }
  }

  // 2. Arabic shorthand "ج2" or "ج 3" (bounded so it doesn't match inside words)
  const arabicShortRe = /(?:^|[\s\-–—:|(])(ج\s*(\d+))(?=$|[\s\-–—:|)\/])/u;
  const arabicShortMatch = normalized.match(arabicShortRe);
  if (arabicShortMatch) {
    const ordinal = parseInt(arabicShortMatch[2], 10);
    if (ordinal >= 1 && ordinal <= SERIES_MAX_PARTS) {
      return {
        seriesKey: normalizeSeriesKey(normalized, arabicShortMatch[1]),
        partOrdinal: ordinal,
        declaredTotalParts: null,
        isExplicitFinal: false,
        matchedMarker: arabicShortMatch[1],
      };
    }
  }

  // 3. English explicit: "Part 2/4", "Part 2 of 4", "Pt. 3", "Ep 2"
  const englishPartRe =
    /\b(?:part|pt\.?|ep\.?|episode)\s*(\d+)(?:\s*(?:of|\/)\s*(\d+))?\b/i;
  const englishMatch = normalized.match(englishPartRe);
  if (englishMatch) {
    const ordinal = parseInt(englishMatch[1], 10);
    const total = englishMatch[2] ? parseInt(englishMatch[2], 10) : null;
    if (ordinal >= 1 && ordinal <= SERIES_MAX_PARTS) {
      const validTotal =
        total && total >= ordinal && total <= SERIES_MAX_PARTS ? total : null;
      return {
        seriesKey: normalizeSeriesKey(normalized, englishMatch[0]),
        partOrdinal: ordinal,
        declaredTotalParts: validTotal,
        isExplicitFinal: validTotal !== null && ordinal === validTotal,
        matchedMarker: englishMatch[0],
      };
    }
  }

  // 4. Hashtag marker: #part2, #pt3
  const hashtagPartRe = /#(?:part|pt)(\d+)\b/i;
  const hashtagMatch = normalized.match(hashtagPartRe);
  if (hashtagMatch) {
    const ordinal = parseInt(hashtagMatch[1], 10);
    if (ordinal >= 1 && ordinal <= SERIES_MAX_PARTS) {
      return {
        seriesKey: normalizeSeriesKey(normalized, hashtagMatch[0]),
        partOrdinal: ordinal,
        declaredTotalParts: null,
        isExplicitFinal: false,
        matchedMarker: hashtagMatch[0],
      };
    }
  }

  // 5. Ratio marker: "2/4" (strictly bounded to 1..8 and ordinal <= total)
  const ratioRe = /(?:^|[\s(\[])(\d+)\s*\/\s*(\d+)(?=$|[\s)\],.!؟])/u;
  const ratioMatch = normalized.match(ratioRe);
  if (ratioMatch) {
    const ordinal = parseInt(ratioMatch[1], 10);
    const total = parseInt(ratioMatch[2], 10);
    if (
      ordinal >= 1 &&
      total >= SERIES_MIN_PARTS &&
      total <= SERIES_MAX_PARTS &&
      ordinal <= total
    ) {
      const marker = `${ratioMatch[1]}/${ratioMatch[2]}`;
      return {
        seriesKey: normalizeSeriesKey(normalized, marker),
        partOrdinal: ordinal,
        declaredTotalParts: total,
        isExplicitFinal: ordinal === total,
        matchedMarker: marker,
      };
    }
  }

  // 6. Arabic continuation markers: "تكملة ..." or "تابع ..."
  const continuationRe = /(?:^|\s)(تكملة|تابع)(?=\s|$)/u;
  const continuationMatch = normalized.match(continuationRe);
  if (continuationMatch) {
    return {
      seriesKey: normalizeSeriesKey(normalized, continuationMatch[1]),
      partOrdinal: 2,
      declaredTotalParts: null,
      isExplicitFinal: false,
      matchedMarker: continuationMatch[1],
    };
  }

  return null;
}

/**
 * Compute cosine similarity between two equal-length dense vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Anti-Frankenstein Coherence Gate math: computes the minimum and mean
 * pairwise cosine similarity across all part transcript embeddings.
 */
export function computePairwiseCohesion(
  embeddings: number[][],
  minThreshold = DEFAULT_MIN_SERIES_COHESION,
): SeriesCohesionResult {
  if (embeddings.length < SERIES_MIN_PARTS) {
    return {
      minPairwiseCohesion: 0,
      meanPairwiseCohesion: 0,
      pairCount: 0,
      passesGate: false,
    };
  }

  let minSim = 1;
  let sumSim = 0;
  let pairCount = 0;

  for (let i = 0; i < embeddings.length; i++) {
    for (let j = i + 1; j < embeddings.length; j++) {
      const sim = cosineSimilarity(embeddings[i], embeddings[j]);
      if (sim < minSim) minSim = sim;
      sumSim += sim;
      pairCount += 1;
    }
  }

  const meanSim = pairCount > 0 ? sumSim / pairCount : 0;
  return {
    minPairwiseCohesion: Number(minSim.toFixed(4)),
    meanPairwiseCohesion: Number(meanSim.toFixed(4)),
    pairCount,
    passesGate: minSim >= minThreshold,
  };
}

/**
 * Embeds each part's transcript via Enrichment `/v1/embed` (Qwen3) and
 * evaluates the Anti-Frankenstein pairwise cosine cohesion gate.
 */
export async function evaluateSeriesCohesion(
  partTranscripts: string[],
  opts: {
    minCohesion?: number;
    spendContext?: AISpendContext;
    requestId?: string;
    signal?: AbortSignal;
    embedder?: (text: string) => Promise<number[]>;
  } = {},
): Promise<SeriesCohesionResult> {
  const minThreshold = opts.minCohesion ?? DEFAULT_MIN_SERIES_COHESION;
  if (
    partTranscripts.length < SERIES_MIN_PARTS ||
    partTranscripts.length > SERIES_MAX_PARTS
  ) {
    return {
      minPairwiseCohesion: 0,
      meanPairwiseCohesion: 0,
      pairCount: 0,
      passesGate: false,
    };
  }

  const embed =
    opts.embedder ??
    (async (text: string) => {
      const res = await generateEmbeddingViaEnrichment(text, undefined, {
        spendContext: opts.spendContext,
        requestId: opts.requestId,
        signal: opts.signal,
      });
      return res.embedding;
    });

  const embeddings: number[][] = [];
  for (const transcript of partTranscripts) {
    const trimmed = transcript.trim();
    if (!trimmed) {
      return {
        minPairwiseCohesion: 0,
        meanPairwiseCohesion: 0,
        pairCount: 0,
        passesGate: false,
      };
    }
    embeddings.push(await embed(trimmed.slice(0, 6000)));
  }

  return computePairwiseCohesion(embeddings, minThreshold);
}

/**
 * Multi-Voice Story Audio Briefing selector (strictly opt-in).
 * Selects 3..6 attributed creator takes (<= 120s each, diverse creators,
 * same story_id, high speech clarity) whose stitched duration falls strictly
 * within [270s, 2400s].
 */
export function selectMultiVoiceBriefingParts(
  storyId: string,
  candidates: MultiVoiceTakeCandidate[],
  opts: {
    chimeMs?: number;
    minClarityScore?: number;
    minWordsPerTake?: number;
  } = {},
): MultiVoiceSelectionResult | null {
  const chimeMs = opts.chimeMs ?? 500;
  const minClarity = opts.minClarityScore ?? 0.6;
  const minWords = opts.minWordsPerTake ?? 20;

  const eligible = candidates
    .filter((c) => c.storyId === storyId)
    .filter((c) => c.durationMs > 0 && c.durationMs <= MULTI_VOICE_MAX_TAKE_DURATION_MS)
    .filter((c) => (c.speechClarityScore ?? 0.8) >= minClarity)
    .filter(
      (c) =>
        c.transcriptText.trim().split(/\s+/).filter(Boolean).length >= minWords,
    )
    .sort((a, b) => {
      const clarityDiff =
        (b.speechClarityScore ?? 0.8) - (a.speechClarityScore ?? 0.8);
      if (Math.abs(clarityDiff) > 0.05) return clarityDiff;
      return b.durationMs - a.durationMs;
    });

  // Enforce strict creator diversity (at most one take per creator_handle)
  const selected: MultiVoiceTakeCandidate[] = [];
  const seenCreators = new Set<string>();
  for (const candidate of eligible) {
    const creatorKey = candidate.creatorHandle.trim().toLowerCase();
    if (!creatorKey || seenCreators.has(creatorKey)) continue;
    seenCreators.add(creatorKey);
    selected.push(candidate);
    if (selected.length >= MULTI_VOICE_MAX_TAKES) break;
  }

  if (selected.length < MULTI_VOICE_MIN_TAKES) {
    return null;
  }

  const totalMs =
    selected.reduce((sum, part) => sum + part.durationMs, 0) +
    (selected.length - 1) * chimeMs;
  const totalDurationSec = Math.round(totalMs / 1000);

  if (
    totalDurationSec < PODS_MIN_DURATION_SEC ||
    totalDurationSec > PODS_MAX_DURATION_SEC
  ) {
    return null;
  }

  return {
    storyId,
    selected,
    totalDurationSec,
  };
}


export interface IngestShortFormSeriesPartInput {
  tenantId: string;
  platform: "TIKTOK" | "INSTAGRAM";
  externalId: string;
  originalUrl: string;
  creatorHandle: string;
  creatorDisplayName?: string | null;
  caption: string;
  transcriptText?: string;
  transcriptSegments?: Array<{ start: number; end: number; text: string }>;
  durationSec?: number | null;
  publishedAt?: string | null;
  windowHours?: number;
  requestId?: string;
  signal?: AbortSignal;
}

export type IngestShortFormSeriesPartResult =
  | {
      status: "ingested";
      bufferId: string;
      partCount: number;
      seriesKey: string;
      partOrdinal: number;
      s3AudioKey: string;
    }
  | { status: "fallback_dispatch"; reason: "no_series_marker" }
  | { status: "failed"; reason: string };

/**
 * Ingest a detected short-form series part into CMS's durable series buffer:
 * parses the Arabic/English part marker, downloads media into bounded scratch,
 * uploads the audio object to S3, normalizes transcript segments to ms, and
 * calls `cmsClient.upsertSeriesPart`.
 */
export async function ingestShortFormSeriesPart(
  input: IngestShortFormSeriesPartInput,
  deps: {
    downloadMedia?: typeof downloadShortFormMedia;
    probeMedia?: typeof getMediaInfo;
    uploadAudioFile?: typeof uploadFile;
    upsertPart?: typeof cmsClient.upsertSeriesPart;
    reserveScratch?: typeof reserveLocalScratch;
  } = {},
): Promise<IngestShortFormSeriesPartResult> {
  const marker = parseSeriesPartMarker(input.caption);
  if (!marker) {
    return { status: "fallback_dispatch", reason: "no_series_marker" };
  }

  const downloadMedia = deps.downloadMedia ?? downloadShortFormMedia;
  const probeMedia = deps.probeMedia ?? getMediaInfo;
  const uploadAudioFile = deps.uploadAudioFile ?? uploadFile;
  const upsertPart = deps.upsertPart ?? cmsClient.upsertSeriesPart.bind(cmsClient);
  const reserveScratch = deps.reserveScratch ?? reserveLocalScratch;

  const attemptId = `series-part-${input.platform.toLowerCase()}-${input.externalId}-${Date.now()}`;
  const reservation = await reserveScratch(attemptId, 128 * 1024 * 1024, {
    contentId: input.externalId,
    ownerRole: "media-ingest",
  }).catch(() => null);

  const effectiveSignal =
    input.signal && reservation?.signal
      ? AbortSignal.any([input.signal, reservation.signal])
      : (input.signal ?? reservation?.signal);

  let downloadedPath: string | null = null;
  try {
    const dl = await downloadMedia(
      input.originalUrl,
      input.platform,
      `series-${input.externalId}`,
      effectiveSignal,
      reservation?.sourceDir,
    );
    downloadedPath = dl.filePath;

    let durationMs =
      typeof input.durationSec === "number" && input.durationSec > 0
        ? Math.round(input.durationSec * 1000)
        : 0;
    if (durationMs <= 0 && typeof dl.duration === "number" && dl.duration > 0) {
      durationMs = Math.round(dl.duration * 1000);
    }
    if (durationMs <= 0) {
      const info = await probeMedia(dl.filePath, { signal: effectiveSignal });
      if (info.duration > 0) {
        durationMs = Math.round(info.duration * 1000);
      }
    }
    if (durationMs <= 0) {
      return { status: "failed", reason: "missing_part_duration" };
    }

    const s3AudioKey = `short-form/series/${input.tenantId}/${input.platform.toLowerCase()}/${input.externalId}.m4a`;
    await uploadAudioFile(
      s3AudioKey,
      dl.filePath,
      dl.format.includes("mp3") ? "audio/mpeg" : "audio/mp4",
      "primary",
      effectiveSignal,
      "public, max-age=31536000, immutable",
    );

    const normalizedSegments = Array.isArray(input.transcriptSegments)
      ? input.transcriptSegments
          .map((seg) => ({
            start_ms: Math.max(0, Math.round(seg.start * 1000)),
            end_ms: Math.max(
              Math.round(seg.start * 1000) + 1,
              Math.round(seg.end * 1000),
            ),
            text: (seg.text ?? "").trim(),
          }))
          .filter((seg) => seg.text.length > 0)
      : [];

    if (
      normalizedSegments.length === 0 &&
      input.transcriptText &&
      input.transcriptText.trim().length > 0
    ) {
      normalizedSegments.push({
        start_ms: 0,
        end_ms: durationMs,
        text: input.transcriptText.trim(),
      });
    }

    const response = await upsertPart(
      {
        tenant_id: input.tenantId,
        mode: "stitched_series",
        platform: input.platform,
        part_platform: input.platform,
        creator_handle: input.creatorHandle,
        part_creator_handle: input.creatorHandle,
        creator_display_name: input.creatorDisplayName ?? null,
        series_key: marker.seriesKey,
        declared_total_parts: marker.declaredTotalParts,
        is_explicit_final: marker.isExplicitFinal,
        window_hours: input.windowHours ?? 48,
        part_ordinal: marker.partOrdinal,
        external_id: input.externalId,
        original_url: input.originalUrl,
        s3_audio_key: s3AudioKey,
        duration_ms: durationMs,
        transcript_segments: normalizedSegments,
        published_at: input.publishedAt ?? new Date().toISOString(),
      },
      input.requestId,
      effectiveSignal,
    );

    return {
      status: "ingested",
      bufferId: response.buffer.id,
      partCount: response.part_count,
      seriesKey: marker.seriesKey,
      partOrdinal: marker.partOrdinal,
      s3AudioKey,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn("Failed to ingest short-form series part", {
      platform: input.platform,
      externalId: input.externalId,
      error: reason,
    });
    return { status: "failed", reason };
  } finally {
    if (downloadedPath && !reservation) {
      await unlink(downloadedPath).catch(() => undefined);
    }
    await reservation?.release().catch(() => undefined);
  }
}

export const CREATOR_DIGEST_MIN_PARTS = 3;
export const CREATOR_DIGEST_MAX_PARTS = 6;
export const TRAILING_CTA_WINDOW_MS = 14_000;
export const MIN_POST_TRIM_DURATION_MS = 15_000;

const TRAILING_SPOKEN_CTA_RE =
  /(?:لا\s+تنس[ىي]?\s+(?:اللايك|الاشتراك|المتابعة|الدعم)|اللايك\s+و\s*المتابعة|اضغط\s+لايك|اعمل\s+لايك|اشترك\s+في\s+القناة|اشتركوا\s+في|ادعمنا|للدعم\s+و?\s*المساهمة|اكتب(?:وا)?\s+(?:لنا\s+)?في\s+التعليقات|رأيك(?:م)?\s+في\s+التعليقات|تابعن[يا]|فع[ّل]?\s+الجرس|الرابط\s+في\s+البايو|follow\s+for\s+more|like\s+and\s+(?:follow|subscribe)|don['’]?t\s+forget\s+to\s+(?:like|follow|subscribe)|link\s+in\s+bio|comment\s+below|hit\s+the\s+bell|share\s+this\s+video|subscribe\s+to\s+the\s+channel)/iu;

export interface TrailingCtaTrimResult {
  shouldTrim: boolean;
  trimEndMs: number;
  trimmedMs: number;
  matchedPhrase: string | null;
  segments: Array<{ start_ms: number; end_ms: number; text: string }>;
}

/**
 * Transcript-guided outro/CTA trimmer:
 * Scans transcript segments inside the trailing 14 seconds of a short-form clip
 * for Arabic/English follow/like/subscribe/support boilerplate. When found (and
 * at least 15s of substantive speech remain), returns the exact trim boundary
 * and filtered segments so FFmpeg `-to` + `afade` and rebased transcripts stay
 * 100% synchronized.
 */
export function detectTrailingCtaTrimMs(
  segments: ReadonlyArray<{ start_ms: number; end_ms: number; text: string }>,
  durationMs: number,
): TrailingCtaTrimResult {
  if (!Array.isArray(segments) || segments.length === 0 || durationMs <= MIN_POST_TRIM_DURATION_MS) {
    return {
      shouldTrim: false,
      trimEndMs: durationMs,
      trimmedMs: 0,
      matchedPhrase: null,
      segments: Array.isArray(segments) ? [...segments] : [],
    };
  }

  const windowStartMs = Math.max(MIN_POST_TRIM_DURATION_MS, durationMs - TRAILING_CTA_WINDOW_MS);
  let earliestCtaStartMs: number | null = null;
  let matchedPhrase: string | null = null;

  for (const seg of segments) {
    if (seg.start_ms < windowStartMs) continue;
    const match = (seg.text ?? "").match(TRAILING_SPOKEN_CTA_RE);
    if (match) {
      if (earliestCtaStartMs === null || seg.start_ms < earliestCtaStartMs) {
        earliestCtaStartMs = seg.start_ms;
        matchedPhrase = match[0];
      }
    }
  }

  if (earliestCtaStartMs === null || earliestCtaStartMs < MIN_POST_TRIM_DURATION_MS) {
    return {
      shouldTrim: false,
      trimEndMs: durationMs,
      trimmedMs: 0,
      matchedPhrase: null,
      segments: [...segments],
    };
  }

  const trimEndMs = Math.max(MIN_POST_TRIM_DURATION_MS, Math.min(durationMs, earliestCtaStartMs));
  const trimmedMs = Math.max(0, durationMs - trimEndMs);
  if (trimmedMs < 500) {
    return {
      shouldTrim: false,
      trimEndMs: durationMs,
      trimmedMs: 0,
      matchedPhrase: null,
      segments: [...segments],
    };
  }

  const keptSegments = segments
    .filter((seg) => seg.start_ms < trimEndMs)
    .map((seg) => ({
      start_ms: seg.start_ms,
      end_ms: Math.min(seg.end_ms, trimEndMs),
      text: seg.text,
    }))
    .filter((seg) => seg.end_ms > seg.start_ms);

  return {
    shouldTrim: true,
    trimEndMs,
    trimmedMs,
    matchedPhrase,
    segments: keptSegments,
  };
}

/**
 * Deterministic rolling-window bucket key for Dual-Lane Creator Digest Pods.
 * Groups spoken dispatches from the same creator within a `windowHours` (default 48h)
 * bucket without requiring explicit "Part 1/2" caption markers.
 */
export function buildCreatorDigestSeriesKey(
  creatorHandle: string,
  publishedAtIso?: string | null,
  windowHours = 48,
): string {
  const cleanHandle = creatorHandle
    .trim()
    .replace(/^@+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .slice(0, 64) || "creator";
  const parsedMs = publishedAtIso ? Date.parse(publishedAtIso) : NaN;
  const effectiveMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
  const windowMs = Math.max(12, Math.min(168, windowHours)) * 3_600_000;
  const bucket = Math.floor(effectiveMs / windowMs);
  return `digest-${cleanHandle}-w${bucket}`;
}

export interface IngestCreatorDigestPartInput {
  tenantId: string;
  platform: "TIKTOK" | "INSTAGRAM";
  externalId: string;
  originalUrl: string;
  creatorHandle: string;
  creatorDisplayName?: string | null;
  dispatchHeadline?: string | null;
  transcriptText?: string;
  transcriptSegments?: Array<{ start: number; end: number; text: string }>;
  durationSec?: number | null;
  publishedAt?: string | null;
  windowHours?: number;
  requestId?: string;
  signal?: AbortSignal;
}

export type IngestCreatorDigestPartResult =
  | {
      status: "ingested";
      bufferId: string;
      partCount: number;
      seriesKey: string;
      s3AudioKey: string;
    }
  | { status: "failed"; reason: string };

/**
 * Dual-Lane Creator Digest buffer ingestion:
 * Called non-blockingly after a spoken_news_dispatch is synthesized on a
 * `news_and_digest_pods` source so the creator's rapid-fire 45–150s explainers
 * publish immediately to News AND accumulate into a chaptered Creator Digest Pod.
 */
export async function ingestCreatorDigestPart(
  input: IngestCreatorDigestPartInput,
  deps: {
    downloadMedia?: typeof downloadShortFormMedia;
    probeMedia?: typeof getMediaInfo;
    uploadAudioFile?: typeof uploadFile;
    upsertPart?: typeof cmsClient.upsertSeriesPart;
    reserveScratch?: typeof reserveLocalScratch;
  } = {},
): Promise<IngestCreatorDigestPartResult> {
  const downloadMedia = deps.downloadMedia ?? downloadShortFormMedia;
  const probeMedia = deps.probeMedia ?? getMediaInfo;
  const uploadAudioFile = deps.uploadAudioFile ?? uploadFile;
  const upsertPart = deps.upsertPart ?? cmsClient.upsertSeriesPart.bind(cmsClient);
  const reserveScratch = deps.reserveScratch ?? reserveLocalScratch;

  const windowHours = input.windowHours ?? 48;
  const seriesKey = buildCreatorDigestSeriesKey(
    input.creatorHandle,
    input.publishedAt,
    windowHours,
  );

  const attemptId = `digest-part-${input.platform.toLowerCase()}-${input.externalId}-${Date.now()}`;
  const reservation = await reserveScratch(attemptId, 128 * 1024 * 1024, {
    contentId: input.externalId,
    ownerRole: "media-ingest",
  }).catch(() => null);

  const effectiveSignal =
    input.signal && reservation?.signal
      ? AbortSignal.any([input.signal, reservation.signal])
      : (input.signal ?? reservation?.signal);

  let downloadedPath: string | null = null;
  try {
    const dl = await downloadMedia(
      input.originalUrl,
      input.platform,
      `digest-${input.externalId}`,
      effectiveSignal,
      reservation?.sourceDir,
    );
    downloadedPath = dl.filePath;

    let durationMs =
      typeof input.durationSec === "number" && input.durationSec > 0
        ? Math.round(input.durationSec * 1000)
        : 0;
    if (durationMs <= 0 && typeof dl.duration === "number" && dl.duration > 0) {
      durationMs = Math.round(dl.duration * 1000);
    }
    if (durationMs <= 0) {
      const info = await probeMedia(dl.filePath, { signal: effectiveSignal });
      if (info.duration > 0) {
        durationMs = Math.round(info.duration * 1000);
      }
    }
    if (durationMs <= 0) {
      return { status: "failed", reason: "missing_part_duration" };
    }

    const s3AudioKey = `short-form/digest/${input.tenantId}/${input.platform.toLowerCase()}/${input.externalId}.m4a`;
    await uploadAudioFile(
      s3AudioKey,
      dl.filePath,
      dl.format.includes("mp3") ? "audio/mpeg" : "audio/mp4",
      "primary",
      effectiveSignal,
      "public, max-age=31536000, immutable",
    );

    const normalizedSegments = Array.isArray(input.transcriptSegments)
      ? input.transcriptSegments
          .map((seg) => ({
            start_ms: Math.max(0, Math.round(seg.start * 1000)),
            end_ms: Math.max(
              Math.round(seg.start * 1000) + 1,
              Math.round(seg.end * 1000),
            ),
            text: (seg.text ?? "").trim(),
          }))
          .filter((seg) => seg.text.length > 0)
      : [];

    if (
      normalizedSegments.length === 0 &&
      input.transcriptText &&
      input.transcriptText.trim().length > 0
    ) {
      normalizedSegments.push({
        start_ms: 0,
        end_ms: durationMs,
        text: input.transcriptText.trim(),
      });
    }

    const response = await upsertPart(
      {
        tenant_id: input.tenantId,
        mode: "creator_digest",
        platform: input.platform,
        part_platform: input.platform,
        creator_handle: input.creatorHandle,
        part_creator_handle: input.creatorHandle,
        creator_display_name: input.creatorDisplayName ?? null,
        series_key: seriesKey,
        window_hours: windowHours,
        part_ordinal: 0,
        external_id: input.externalId,
        original_url: input.originalUrl,
        s3_audio_key: s3AudioKey,
        duration_ms: durationMs,
        transcript_segments: normalizedSegments,
        published_at: input.publishedAt ?? new Date().toISOString(),
      },
      input.requestId,
      effectiveSignal,
    );

    return {
      status: "ingested",
      bufferId: response.buffer.id,
      partCount: response.part_count,
      seriesKey,
      s3AudioKey,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn("Failed to ingest creator digest part (non-blocking)", {
      platform: input.platform,
      externalId: input.externalId,
      error: reason,
    });
    return { status: "failed", reason };
  } finally {
    if (downloadedPath && !reservation) {
      await unlink(downloadedPath).catch(() => undefined);
    }
    await reservation?.release().catch(() => undefined);
  }
}
