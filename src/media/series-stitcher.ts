import { writeFile } from "fs/promises";
import { join } from "path";
import {
  cmsClient,
  type ShortFormSeriesBuffer,
  type ShortFormSeriesPart,
  type StitchedPartManifestEntry,
} from "../cms/client.js";
import { importYouTubeCaptionViaMedia, type TranscriptSegment } from "../ai/media-client.js";
import { generateEmbeddingViaEnrichment } from "../ai/enrichment-client.js";
import { readObjectBuffer } from "../storage/index.js";
import { deleteObjectsByKeys } from "../storage/client.js";
import { reserveLocalScratch } from "../runtime/local-reservations.js";
import { runManagedProcess } from "../runtime/managed-process.js";
import { createAndUploadAudioDeliveryLadder, preferredAudioRendition } from "./audio-ladder.js";
import { getMediaInfo } from "./transcoder.js";
import { logger } from "../observability/logger.js";
import {
  CREATOR_DIGEST_MAX_PARTS,
  CREATOR_DIGEST_MIN_PARTS,
  DEFAULT_MIN_SERIES_COHESION,
  detectTrailingCtaTrimMs,
  evaluateSeriesCohesion,
  PODS_MAX_DURATION_SEC,
  PODS_MIN_DURATION_SEC,
  selectMultiVoiceBriefingParts,
  SERIES_MAX_PARTS,
  SERIES_MIN_PARTS,
  type MultiVoiceTakeCandidate,
} from "../services/series-detector.js";

export const SERIES_CHIME_DURATION_MS = 500;
const SERIES_STITCH_SCRATCH_BYTES = 256 * 1024 * 1024; // 256 MiB bounded scratch budget

export interface RebasedTranscriptSegment {
  start_ms: number;
  end_ms: number;
  start: number;
  end: number;
  text: string;
  part_ordinal: number;
}

export interface StitchedChapterMarker {
  part_ordinal: number;
  title: string;
  start_ms: number;
  end_ms: number;
  original_url: string;
  creator_handle: string;
  creator_display_name?: string | null;
}

export interface RebasedSeriesTranscriptResult {
  alreadyRebased: true;
  totalDurationMs: number;
  totalDurationSec: number;
  segments: RebasedTranscriptSegment[];
  captionSegments: TranscriptSegment[];
  fullText: string;
  chapters: StitchedChapterMarker[];
  manifest: StitchedPartManifestEntry[];
}

export interface SeriesStitchGateResult {
  valid: boolean;
  reason?: string;
  sortedParts: ShortFormSeriesPart[];
  totalDurationSec: number;
}

/**
 * Single-pass exact transcript rebase invariant:
 * Part k's timestamps are rebased ONCE at stitch time:
 *   offset_ms = sum(part[0..k-1].duration_ms) + k * chimeMs
 * and NEVER rebased a second time by the player or CMS.
 */
function deriveDigestChapterTitle(part: ShortFormSeriesPart): string {
  const firstText = Array.isArray(part.transcript_segments)
    ? part.transcript_segments
        .map((s) => (s.text ?? "").trim())
        .find((t) => t.length >= 12)
    : undefined;
  if (firstText) {
    const sentence = firstText.split(/[.!؟\n]/u)[0]?.trim() || firstText;
    if (sentence.length >= 8) {
      return sentence.length > 68 ? `${sentence.slice(0, 65).trim()}…` : sentence;
    }
  }
  const label = part.creator_display_name || `@${part.creator_handle}`;
  return `${label} — Briefing ${part.part_ordinal}`;
}

export function rebaseStitchedTranscript(
  parts: ReadonlyArray<ShortFormSeriesPart>,
  opts: {
    chimeMs?: number;
    alreadyRebased?: boolean;
    mode?: ShortFormSeriesBuffer["mode"];
  } = {},
): RebasedSeriesTranscriptResult {
  if (opts.alreadyRebased) {
    throw new Error("Transcript segments have already been rebased; double-rebasing is forbidden");
  }

  const chimeMs = opts.chimeMs ?? SERIES_CHIME_DURATION_MS;
  const sorted = [...parts].sort((a, b) => a.part_ordinal - b.part_ordinal);

  const segments: RebasedTranscriptSegment[] = [];
  const captionSegments: TranscriptSegment[] = [];
  const chapters: StitchedChapterMarker[] = [];
  const manifest: StitchedPartManifestEntry[] = [];
  const fullTextChunks: string[] = [];

  let offsetMs = 0;
  let lastEndMs = 0;

  for (let idx = 0; idx < sorted.length; idx++) {
    const part = sorted[idx];
    const partStartMs = offsetMs;
    const partEndMs = partStartMs + part.duration_ms;

    const partTitle =
      opts.mode === "creator_digest"
        ? deriveDigestChapterTitle(part)
        : part.creator_display_name
          ? `${part.creator_display_name} — Part ${part.part_ordinal}`
          : `@${part.creator_handle} — Part ${part.part_ordinal}`;

    chapters.push({
      part_ordinal: part.part_ordinal,
      title: partTitle,
      start_ms: partStartMs,
      end_ms: partEndMs,
      original_url: part.original_url,
      creator_handle: part.creator_handle,
      creator_display_name: part.creator_display_name ?? null,
    });

    manifest.push({
      part_ordinal: part.part_ordinal,
      title: partTitle,
      platform: part.platform,
      external_id: part.external_id,
      creator_handle: part.creator_handle,
      creator_display_name: part.creator_display_name ?? null,
      original_url: part.original_url,
      start_ms: partStartMs,
      end_ms: partEndMs,
      duration_ms: part.duration_ms,
      published_at: part.published_at,
    });

    const partSegments = Array.isArray(part.transcript_segments)
      ? part.transcript_segments
      : [];
    for (const seg of partSegments) {
      const text = (seg.text ?? "").trim();
      if (!text) continue;
      const rawStartMs = Math.max(0, Math.round(seg.start_ms));
      const rawEndMs = Math.max(rawStartMs + 1, Math.round(seg.end_ms));
      const rebasedStartMs = Math.max(lastEndMs, partStartMs + rawStartMs);
      const rebasedEndMs = Math.min(
        partEndMs,
        Math.max(rebasedStartMs + 1, partStartMs + rawEndMs),
      );
      lastEndMs = rebasedEndMs;

      segments.push({
        start_ms: rebasedStartMs,
        end_ms: rebasedEndMs,
        start: Number((rebasedStartMs / 1000).toFixed(3)),
        end: Number((rebasedEndMs / 1000).toFixed(3)),
        text,
        part_ordinal: part.part_ordinal,
      });

      captionSegments.push({
        start: Number((rebasedStartMs / 1000).toFixed(3)),
        end: Number((rebasedEndMs / 1000).toFixed(3)),
        text,
      });

      fullTextChunks.push(text);
    }

    offsetMs = partEndMs + (idx < sorted.length - 1 ? chimeMs : 0);
  }

  const totalDurationMs = offsetMs;
  const totalDurationSec = Math.round(totalDurationMs / 1000);

  return {
    alreadyRebased: true,
    totalDurationMs,
    totalDurationSec,
    segments,
    captionSegments,
    fullText: fullTextChunks.join(" "),
    chapters,
    manifest,
  };
}

/**
 * Validate Anti-Frankenstein Coherence Gate before invoking FFmpeg.
 */
export function validateSeriesBufferForStitching(
  buffer: ShortFormSeriesBuffer,
  minCohesion = DEFAULT_MIN_SERIES_COHESION,
): SeriesStitchGateResult {
  const parts = Array.isArray(buffer.parts) ? buffer.parts : [];
  // Deduplicate by (platform, external_id)
  const deduped: ShortFormSeriesPart[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const key = `${part.platform}:${part.external_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(part);
  }

  const sortedParts = deduped.sort((a, b) => a.part_ordinal - b.part_ordinal);

  const minParts = buffer.mode === "creator_digest" ? CREATOR_DIGEST_MIN_PARTS : SERIES_MIN_PARTS;
  const maxParts = buffer.mode === "creator_digest" ? CREATOR_DIGEST_MAX_PARTS : SERIES_MAX_PARTS;
  if (sortedParts.length < minParts || sortedParts.length > maxParts) {
    return {
      valid: false,
      reason: `part_count_out_of_range:${sortedParts.length}`,
      sortedParts,
      totalDurationSec: 0,
    };
  }

  if (buffer.mode === "stitched_series" || buffer.mode === "creator_digest") {
    const expectedCreator = (
      buffer.creator_handle ?? sortedParts[0].creator_handle ?? ""
    )
      .trim()
      .toLowerCase();
    const mismatch = sortedParts.some(
      (p) => p.creator_handle.trim().toLowerCase() !== expectedCreator,
    );
    if (!expectedCreator || mismatch) {
      return {
        valid: false,
        reason: "creator_handle_mismatch",
        sortedParts,
        totalDurationSec: 0,
      };
    }
  } else if (buffer.mode === "multi_voice_briefing") {
    if (!buffer.story_id) {
      return {
        valid: false,
        reason: "missing_story_id",
        sortedParts,
        totalDurationSec: 0,
      };
    }
  }

  if (buffer.mode !== "creator_digest") {
    const cohesion = buffer.min_pairwise_cohesion;
    if (typeof cohesion !== "number" || !Number.isFinite(cohesion) || cohesion < minCohesion) {
      return {
        valid: false,
        reason: `cohesion_below_threshold:${cohesion ?? "null"}<${minCohesion}`,
        sortedParts,
        totalDurationSec: 0,
      };
    }
  }

  const totalDurationMs =
    sortedParts.reduce((sum, p) => sum + p.duration_ms, 0) +
    (sortedParts.length - 1) * SERIES_CHIME_DURATION_MS;
  const totalDurationSec = Math.round(totalDurationMs / 1000);

  if (
    totalDurationSec < PODS_MIN_DURATION_SEC ||
    totalDurationSec > PODS_MAX_DURATION_SEC
  ) {
    return {
      valid: false,
      reason: `duration_out_of_pods_contract:${totalDurationSec}s`,
      sortedParts,
      totalDurationSec,
    };
  }

  return {
    valid: true,
    sortedParts,
    totalDurationSec,
  };
}

/**
 * Build FFmpeg arguments to normalize an individual part to -16 LUFS / -1.5 dBTP
 * at 44.1kHz mono AAC/M4A.
 */
export function buildPartLoudnormArgs(
  inputPath: string,
  outputPath: string,
  opts: { trimEndSec?: number } = {},
): string[] {
  const trimEndSec =
    typeof opts.trimEndSec === "number" && Number.isFinite(opts.trimEndSec) && opts.trimEndSec > 5
      ? Number(opts.trimEndSec.toFixed(3))
      : null;
  const filterChain = trimEndSec
    ? `afade=t=out:st=${Math.max(0, trimEndSec - 0.35).toFixed(3)}:d=0.35,loudnorm=I=-16:TP=-1.5:LRA=11`
    : "loudnorm=I=-16:TP=-1.5:LRA=11";

  return [
    "-y",
    "-i",
    inputPath,
    ...(trimEndSec ? ["-to", String(trimEndSec)] : []),
    "-vn",
    "-af",
    filterChain,
    "-ar",
    "44100",
    "-ac",
    "1",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    outputPath,
  ];
}

/**
 * Build FFmpeg arguments to generate a clean 500ms audio transition chime
 * (soft 528Hz sine tone with 60ms fade-in/out at -24dB).
 */
export function buildTransitionChimeArgs(
  outputPath: string,
  chimeMs = SERIES_CHIME_DURATION_MS,
): string[] {
  const durationSec = (chimeMs / 1000).toFixed(3);
  const fadeOutStart = Math.max(0, chimeMs / 1000 - 0.08).toFixed(3);
  return [
    "-y",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=528:sample_rate=44100:duration=${durationSec}`,
    "-af",
    `volume=-24dB,afade=t=in:st=0:d=0.06,afade=t=out:st=${fadeOutStart}:d=0.08`,
    "-ar",
    "44100",
    "-ac",
    "1",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    outputPath,
  ];
}

/**
 * Build FFmpeg arguments to concatenate normalized parts with a 500ms chime
 * between every consecutive pair: [part_0, chime, part_1, chime, ..., part_n].
 */
export function buildSeriesConcatArgs(
  normalizedPartPaths: string[],
  chimePath: string,
  masterOutputPath: string,
): string[] {
  const inputArgs: string[] = [];
  const filterInputs: string[] = [];
  let inputIdx = 0;

  for (let i = 0; i < normalizedPartPaths.length; i++) {
    inputArgs.push("-i", normalizedPartPaths[i]);
    filterInputs.push(`[${inputIdx}:a]`);
    inputIdx += 1;

    if (i < normalizedPartPaths.length - 1) {
      inputArgs.push("-i", chimePath);
      filterInputs.push(`[${inputIdx}:a]`);
      inputIdx += 1;
    }
  }

  const filterComplex = `${filterInputs.join("")}concat=n=${inputIdx}:v=0:a=1[outa]`;
  return [
    "-y",
    ...inputArgs,
    "-filter_complex",
    filterComplex,
    "-map",
    "[outa]",
    "-ar",
    "44100",
    "-ac",
    "1",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    masterOutputPath,
  ];
}

async function runFfmpeg(args: string[], signal?: AbortSignal): Promise<void> {
  let ffmpegStderr = "";
  const result = await runManagedProcess({
    label: "ffmpeg",
    args,
    timeoutMs: 180_000,
    signal,
    onStderr: (chunk) => {
      ffmpegStderr += chunk.toString();
    },
  });
  if (result.code !== 0) {
    throw new Error(
      `ffmpeg exited with code ${result.code}: ${ffmpegStderr.slice(-400)}`,
    );
  }
}

function buildEpisodeTitle(
  buffer: ShortFormSeriesBuffer,
  partCount: number,
): string {
  const readableKey = buffer.series_key.replace(/[-_]+/g, " ").trim();
  if (buffer.mode === "multi_voice_briefing") {
    return `${readableKey || "Story Briefing"} (${partCount} voices)`;
  }
  if (buffer.mode === "creator_digest") {
    const firstDisplay = buffer.parts?.[0]?.creator_display_name?.trim();
    const creatorLabel = firstDisplay || (buffer.creator_handle ? `@${buffer.creator_handle}` : "Creator");
    return `${creatorLabel} Briefing Digest (${partCount} reports)`;
  }
  const creator = buffer.creator_handle ? `@${buffer.creator_handle}` : "Series";
  return readableKey
    ? `${readableKey} — ${creator} (${partCount} parts)`
    : `${creator} Series (${partCount} parts)`;
}

/**
 * Stitch a claimed `ready_to_stitch` buffer into a canonical audio-only Pods
 * episode (`PODCAST`) with `-16 LUFS` loudnorm, `500ms` chimes, exact rebased
 * transcript, and full `stitched_part_manifest` attribution.
 */
export async function stitchSeriesBuffer(
  buffer: ShortFormSeriesBuffer,
  opts: {
    minCohesion?: number;
    requestId?: string;
    signal?: AbortSignal;
    embedder?: (text: string) => Promise<number[]>;
    cohesionEvaluator?: typeof evaluateSeriesCohesion;
  } = {},
): Promise<{ publishedContentId: string; totalDurationSec: number }> {
  const minCohesionThreshold = opts.minCohesion ?? DEFAULT_MIN_SERIES_COHESION;
  let effectiveBuffer: ShortFormSeriesBuffer = buffer;

  // Anti-Frankenstein Coherence Gate: compute Qwen3 pairwise cosine cohesion
  // before validating or invoking FFmpeg when CMS has not stored a score yet.
  // Creator digests intentionally bundle multi-beat daily reports from the same creator.
  if (
    effectiveBuffer.mode !== "creator_digest" &&
    effectiveBuffer.min_pairwise_cohesion == null &&
    Array.isArray(effectiveBuffer.parts) &&
    effectiveBuffer.parts.length >= SERIES_MIN_PARTS
  ) {
    const sortedForCohesion = [...effectiveBuffer.parts].sort(
      (a, b) => a.part_ordinal - b.part_ordinal,
    );
    const partTranscripts = sortedForCohesion.map((p) =>
      (Array.isArray(p.transcript_segments) ? p.transcript_segments : [])
        .map((s) => (s.text ?? "").trim())
        .filter(Boolean)
        .join(" "),
    );
    const evalFn = opts.cohesionEvaluator ?? evaluateSeriesCohesion;
    const cohesion = await evalFn(partTranscripts, {
      minCohesion: minCohesionThreshold,
      requestId: opts.requestId,
      signal: opts.signal,
      embedder: opts.embedder,
    });
    if (!cohesion.passesGate) {
      await cmsClient
        .failSeriesBuffer(
          effectiveBuffer.id,
          {
            tenant_id: effectiveBuffer.tenant_id,
            state: "expired_insufficient",
            min_pairwise_cohesion: cohesion.minPairwiseCohesion,
            reason: `cohesion_below_threshold:${cohesion.minPairwiseCohesion}<${minCohesionThreshold}`,
            retryable: false,
          },
          opts.requestId,
          opts.signal,
        )
        .catch(() => undefined);
      throw new Error(
        `Series buffer ${effectiveBuffer.id} failed Anti-Frankenstein cohesion gate: ${cohesion.minPairwiseCohesion} < ${minCohesionThreshold}`,
      );
    }
    effectiveBuffer = {
      ...effectiveBuffer,
      min_pairwise_cohesion: cohesion.minPairwiseCohesion,
    };
  }

  const gate = validateSeriesBufferForStitching(
    effectiveBuffer,
    minCohesionThreshold,
  );
  if (!gate.valid) {
    const isCohesionFailure = (gate.reason ?? "").startsWith(
      "cohesion_below_threshold",
    );
    await cmsClient
      .failSeriesBuffer(
        effectiveBuffer.id,
        {
          tenant_id: effectiveBuffer.tenant_id,
          state: isCohesionFailure ? "expired_insufficient" : "failed",
          min_pairwise_cohesion: effectiveBuffer.min_pairwise_cohesion ?? null,
          reason: gate.reason,
          retryable: false,
        },
        opts.requestId,
        opts.signal,
      )
      .catch(() => undefined);
    throw new Error(
      `Series buffer ${effectiveBuffer.id} failed stitch gate: ${gate.reason}`,
    );
  }

  // Transcript-guided CTA outro trim: trim trailing follow/like/subscribe CTAs
  // identically from both FFmpeg audio (-to + afade) and rebased transcript segments.
  // Safety guard: never allow CTA trimming to push a valid buffer below the 270s Pods floor.
  let trimPlans = gate.sortedParts.map((part) =>
    detectTrailingCtaTrimMs(part.transcript_segments ?? [], part.duration_ms),
  );
  let trimmedParts: ShortFormSeriesPart[] = gate.sortedParts.map((part, i) => {
    const plan = trimPlans[i]!;
    if (!plan.shouldTrim) return part;
    return {
      ...part,
      duration_ms: plan.trimEndMs,
      transcript_segments: plan.segments,
    };
  });

  let rebased = rebaseStitchedTranscript(trimmedParts, {
    chimeMs: SERIES_CHIME_DURATION_MS,
    mode: effectiveBuffer.mode,
  });
  if (rebased.totalDurationSec < PODS_MIN_DURATION_SEC && trimPlans.some((p) => p.shouldTrim)) {
    logger.info("Skipping trailing CTA trim to preserve 270s Pods duration floor", {
      bufferId: effectiveBuffer.id,
      trimmedDurationSec: rebased.totalDurationSec,
      rawDurationSec: gate.totalDurationSec,
    });
    trimPlans = gate.sortedParts.map((part) => ({
      shouldTrim: false,
      trimEndMs: part.duration_ms,
      trimmedMs: 0,
      matchedPhrase: null,
      segments: [...(part.transcript_segments ?? [])],
    }));
    trimmedParts = gate.sortedParts;
    rebased = rebaseStitchedTranscript(trimmedParts, {
      chimeMs: SERIES_CHIME_DURATION_MS,
      mode: effectiveBuffer.mode,
    });
  }

  const attemptId = `series-stitch-${buffer.id}-${Date.now()}`;
  const reservation = await reserveLocalScratch(
    attemptId,
    SERIES_STITCH_SCRATCH_BYTES,
    {
      contentId: buffer.id,
      ownerRole: "media-maintenance",
    },
  );

  const effectiveSignal =
    opts.signal && reservation.signal
      ? AbortSignal.any([opts.signal, reservation.signal])
      : (opts.signal ?? reservation.signal);

  const uploadedKeys: string[] = [];
  try {
    // 1. Download each part's S3 audio asset into bounded scratch dir
    const normalizedPaths: string[] = [];
    for (let i = 0; i < gate.sortedParts.length; i++) {
      const part = gate.sortedParts[i];
      const plan = trimPlans[i]!;
      const rawPath = join(reservation.sourceDir, `part-${i}.audio`);
      const normPath = join(reservation.outputDir, `part-${i}-norm.m4a`);
      const audioBytes = await readObjectBuffer(part.s3_audio_key, 64 * 1024 * 1024);
      if (!audioBytes || audioBytes.length === 0) {
        throw new Error(`Missing S3 audio object for part ${part.external_id}`);
      }
      await writeFile(rawPath, audioBytes);
      // 2. Loudnorm each part individually to -16 LUFS / -1.5 dBTP (trimming trailing CTA if detected)
      await runFfmpeg(
        buildPartLoudnormArgs(rawPath, normPath, {
          trimEndSec: plan.shouldTrim ? plan.trimEndMs / 1000 : undefined,
        }),
        effectiveSignal,
      );
      normalizedPaths.push(normPath);
    }

    // 3. Generate 500ms chime & concatenate master M4A
    const chimePath = join(reservation.outputDir, "chime-500ms.m4a");
    await runFfmpeg(
      buildTransitionChimeArgs(chimePath, SERIES_CHIME_DURATION_MS),
      effectiveSignal,
    );
    const masterPath = join(reservation.outputDir, `stitched-${buffer.id}.m4a`);
    await runFfmpeg(
      buildSeriesConcatArgs(normalizedPaths, chimePath, masterPath),
      effectiveSignal,
    );

    const probed = await getMediaInfo(masterPath, { signal: effectiveSignal });
    const verifiedDurationSec = Math.round(probed.duration);
    if (
      verifiedDurationSec < PODS_MIN_DURATION_SEC ||
      verifiedDurationSec > PODS_MAX_DURATION_SEC
    ) {
      throw new Error(
        `Stitched master duration ${verifiedDurationSec}s outside Pods contract [${PODS_MIN_DURATION_SEC}..${PODS_MAX_DURATION_SEC}]`,
      );
    }

    // 4. Upload audio-only delivery ladder
    const storagePrefix = `pods/stitched-series/${buffer.tenant_id}/${buffer.id}`;
    const audioRenditions = await createAndUploadAudioDeliveryLadder({
      tenantId: buffer.tenant_id,
      attemptId,
      sourcePath: masterPath,
      sourceInfo: probed,
      allowSourcePassthrough: false,
      outputDir: reservation.outputDir,
      outputBaseName: `stitched-${buffer.id}`,
      storagePrefix,
      artifactRole: "playback_audio",
      creatorRole: "series_stitcher",
      inputDigest: `series:${buffer.id}:${gate.sortedParts.length}`,
      signal: effectiveSignal,
    });
    for (const r of audioRenditions) {
      if (!r.sourcePassthrough && r.key) {
        uploadedKeys.push(r.key);
      }
    }
    const primaryAudio = preferredAudioRendition(audioRenditions);

    // 5. Create canonical PODCAST content_item in CMS
    const episodeTitle = buildEpisodeTitle(buffer, gate.sortedParts.length);
    const firstPart = gate.sortedParts[0];
    const created = await cmsClient.createContentItem(
      {
        idempotency_key: `series-stitch:${buffer.tenant_id}:${buffer.mode}:${buffer.id}`,
        type: "PODCAST",
        source: buffer.platform === "MIXED" ? "TIKTOK" : buffer.platform,
        status: "PROCESSING",
        tenant_id: buffer.tenant_id,
        title: episodeTitle,
        author: buffer.creator_handle ?? firstPart.creator_handle,
        source_name:
          buffer.mode === "multi_voice_briefing"
            ? "Wahb Multi-Voice Briefing"
            : firstPart.creator_display_name ?? `@${firstPart.creator_handle}`,
        original_url: firstPart.original_url,
        duration_sec: verifiedDurationSec,
        synthesis_mode: buffer.mode,
        stitched_part_manifest: rebased.manifest,
        source_provenance: {
          platform: buffer.platform,
          synthesis_mode: buffer.mode,
          part_count: gate.sortedParts.length,
          series_buffer_id: buffer.id,
          min_pairwise_cohesion: effectiveBuffer.min_pairwise_cohesion,
        },
        metadata: {
          duration_verification: {
            source: "ffprobe",
            duration_sec: verifiedDurationSec,
          },
          stitched_chapters: rebased.chapters,
          transcript_rebased: true,
        },
        published_at: new Date().toISOString(),
      },
      opts.requestId,
      effectiveSignal,
    );

    // 6. Persist audio-only serving artifacts
    await cmsClient.updateArtifacts(
      created.id,
      {
        media_url: primaryAudio.url,
        playback_url: primaryAudio.url,
        playback_type: "audio",
        has_video: false,
        visual_available: false,
        duration_sec: verifiedDurationSec,
        file_size_bytes: primaryAudio.bytes,
        media_suitability: "audio_first_show",
        media_renditions: audioRenditions.map((r) => ({
          type: "audio",
          role: "native_audio",
          url: r.url,
          has_video: false,
          mime_type: r.mimeType,
          bitrate_kbps: r.bitrateKbps,
          quality_tier: r.tier,
          codec: r.codec,
          container: r.container,
          manifest_id: r.manifestId,
          delivery_class: "audio_only",
          is_primary: r.url === primaryAudio.url,
        })),
        metadata: {
          duration_verification: {
            source: "ffprobe",
            duration_sec: verifiedDurationSec,
          },
        },
      },
      opts.requestId,
      effectiveSignal,
    );

    // 7. Import exact rebased transcript via Media-Service (never re-rebased!)
    if (rebased.captionSegments.length > 0) {
      await importYouTubeCaptionViaMedia(
        {
          contentItemId: created.id,
          fullText: rebased.fullText,
          language: /[\u0600-\u06FF]/.test(rebased.fullText) ? "ar" : "en",
          segments: rebased.captionSegments,
          chapters: rebased.chapters.map((ch) => ({
            start: Number((ch.start_ms / 1000).toFixed(3)),
            end: Number((ch.end_ms / 1000).toFixed(3)),
            title: ch.title,
            source: "derived" as const,
          })),
          source: "youtube_auto",
          provider: "monid",
          provenance: "monid_caption",
        },
        { requestId: opts.requestId, signal: effectiveSignal },
      );
    }

    // 8. Generate dense embedding and persist to CMS before publishing READY
    const embeddingText = `${episodeTitle}\n${rebased.fullText}`.slice(0, 6000);
    try {
      const embedRes = await generateEmbeddingViaEnrichment(
        embeddingText,
        created.id,
        { requestId: opts.requestId, signal: effectiveSignal },
      );
      if (Array.isArray(embedRes.embedding) && embedRes.embedding.length > 0) {
        await cmsClient.updateEmbedding(
          created.id,
          { embedding: embedRes.embedding },
          opts.requestId,
        );
      }
    } catch (embedErr) {
      logger.warn("Series episode embedding deferred; continuing publication", {
        bufferId: effectiveBuffer.id,
        contentId: created.id,
        error: embedErr instanceof Error ? embedErr.message : String(embedErr),
      });
    }

    // 9. Transition canonical episode to READY & visible in Pods feed
    await cmsClient.updateStatus(
      created.id,
      { status: "READY", feed_visibility: "visible" },
      opts.requestId,
      effectiveSignal,
    );

    // 10. Mark buffer published in CMS with verified metrics
    await cmsClient.completeSeriesBuffer(
      effectiveBuffer.id,
      {
        tenant_id: effectiveBuffer.tenant_id,
        published_content_id: created.id,
        min_pairwise_cohesion: effectiveBuffer.min_pairwise_cohesion ?? null,
        total_duration_sec: verifiedDurationSec,
      },
      opts.requestId,
      effectiveSignal,
    );

    logger.info("Stitched series buffer into audio-first Pods episode", {
      bufferId: buffer.id,
      mode: buffer.mode,
      partCount: gate.sortedParts.length,
      publishedContentId: created.id,
      durationSec: verifiedDurationSec,
    });

    return {
      publishedContentId: created.id,
      totalDurationSec: verifiedDurationSec,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (uploadedKeys.length > 0) {
      await deleteObjectsByKeys(uploadedKeys, "primary").catch((cleanupErr) => {
        logger.warn("Failed to delete uncommitted S3 series objects during rollback", {
          bufferId: effectiveBuffer.id,
          keyCount: uploadedKeys.length,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      });
    }
    logger.warn("Series stitching failed; rolling back scratch/S3 and marking buffer failed", {
      bufferId: effectiveBuffer.id,
      deletedS3Keys: uploadedKeys.length,
      error: reason,
    });
    await cmsClient
      .failSeriesBuffer(
        effectiveBuffer.id,
        {
          tenant_id: effectiveBuffer.tenant_id,
          reason,
          retryable: true,
        },
        opts.requestId,
      )
      .catch(() => undefined);
    throw error;
  } finally {
    await reservation.release().catch(() => undefined);
  }
}

/**
 * Bounded sweep called by the existing `atomization-sweep` worker role
 * (preserving strict `ROLE_TOPOLOGY_SCHEMA_VERSION` invariants).
 */
export async function runSeriesStitchSweep(opts: {
  tenantId?: string;
  limit?: number;
  requestId?: string;
  signal?: AbortSignal;
} = {}): Promise<{ claimed: number; published: number; failed: number }> {
  const tenantId = opts.tenantId ?? "default";
  const policy = await cmsClient
    .getShortFormPolicy(tenantId, opts.requestId)
    .catch(() => null);
  if (!policy || !policy.enabled) {
    return { claimed: 0, published: 0, failed: 0 };
  }

  const { buffers } = await cmsClient.listReadySeriesBuffers(
    tenantId,
    opts.limit ?? 3,
    opts.requestId,
    opts.signal,
  );
  if (!buffers || buffers.length === 0) {
    return { claimed: 0, published: 0, failed: 0 };
  }

  let published = 0;
  let failed = 0;
  for (const buffer of buffers) {
    if (
      buffer.mode === "stitched_series" &&
      !policy.enable_series_stitching
    ) {
      continue;
    }
    if (
      buffer.mode === "multi_voice_briefing" &&
      !policy.enable_multi_voice_briefings
    ) {
      continue;
    }
    try {
      await stitchSeriesBuffer(buffer, {
        minCohesion: policy.min_series_cohesion ?? DEFAULT_MIN_SERIES_COHESION,
        requestId: opts.requestId,
        signal: opts.signal,
      });
      published += 1;
    } catch {
      failed += 1;
    }
  }

  return { claimed: buffers.length, published, failed };
}


/**
 * Optional bounded Multi-Voice Story Audio Briefing builder (strictly opt-in).
 * Enforces `enable_multi_voice_briefings === true`, creator diversity, and
 * `3..6` takes (`<= 120s` each) within `[270..2400s]`.
 */
export async function runMultiVoiceBriefingSweep(opts: {
  tenantId: string;
  storyId: string;
  candidates: MultiVoiceTakeCandidate[];
  requestId?: string;
  signal?: AbortSignal;
}): Promise<{ queued: boolean; bufferId?: string; selectedCount: number }> {
  const policy = await cmsClient
    .getShortFormPolicy(opts.tenantId, opts.requestId)
    .catch(() => null);
  if (!policy || !policy.enabled || !policy.enable_multi_voice_briefings) {
    return { queued: false, selectedCount: 0 };
  }

  const selection = selectMultiVoiceBriefingParts(opts.storyId, opts.candidates);
  if (!selection) {
    return { queued: false, selectedCount: 0 };
  }

  let lastBufferId: string | undefined;
  for (let i = 0; i < selection.selected.length; i++) {
    const take = selection.selected[i];
    const res = await cmsClient.upsertSeriesPart(
      {
        tenant_id: opts.tenantId,
        mode: "multi_voice_briefing",
        platform: "MIXED",
        part_platform: take.platform,
        story_id: opts.storyId,
        creator_handle: take.creatorHandle,
        part_creator_handle: take.creatorHandle,
        creator_display_name: take.creatorDisplayName ?? null,
        series_key: `story-${opts.storyId}`,
        declared_total_parts: selection.selected.length,
        is_explicit_final: i === selection.selected.length - 1,
        window_hours: policy.series_buffer_window_hours ?? 48,
        part_ordinal: i + 1,
        external_id: take.externalId,
        original_url: take.originalUrl,
        s3_audio_key: take.s3AudioKey,
        duration_ms: take.durationMs,
        transcript_segments: take.transcriptSegments,
        published_at: take.publishedAt,
      },
      opts.requestId,
      opts.signal,
    );
    lastBufferId = res.buffer.id;
  }

  return {
    queued: Boolean(lastBufferId),
    bufferId: lastBufferId,
    selectedCount: selection.selected.length,
  };
}
