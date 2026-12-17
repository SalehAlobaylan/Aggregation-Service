/**
 * Media Downloader
 * Downloads media from YouTube (yt-dlp) and HTTP sources
 */
import { createWriteStream } from "fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  unlink,
  stat,
  writeFile,
} from "fs/promises";
import { join, basename } from "path";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { config } from "../config/index.js";
import { logger } from "../observability/logger.js";
import { assertPublicUrl, safeFetchResponse } from "../utils/safe-fetch.js";
import { runManagedProcess } from "../runtime/managed-process.js";
import {
  createTelegramClient,
  disconnectTelegramClient,
  wrapTelegramMediaDownloadError,
} from "../services/telegram-client.js";
import {
  extractCaptionsAndChapters,
  type ExtractedCaptions,
  type HeatmapPoint,
  type SponsorSegment,
} from "./captions.js";
import type { TranscriptChapter } from "../cms/types.js";
import { getMediaInfo, type MediaInfo } from "./transcoder.js";

export interface DownloadResult {
  captionOutcome?: 'available' | 'unavailable';
  filePath: string;
  format: string;
  duration?: number;
  title?: string;
  thumbnailUrl?: string;
  // Caption-first (YouTube only): the best caption track + native chapters,
  // parsed from the same yt-dlp call's info-json + subtitle files.
  captions?: ExtractedCaptions;
  chapters?: TranscriptChapter[];
  // Extra YouTube signals from the same info-json (engagement + segments).
  heatmap?: HeatmapPoint[];
  sponsorSegments?: SponsorSegment[];
  categories?: string[];
}

// Flags appended to YouTube yt-dlp calls. Fetches human + auto captions for
// Arabic/English. Parsing happens in captions.ts; auto-translated caption tracks
// are rejected there.
const SUBTITLE_ARGS = [
  "--write-subs",
  "--write-auto-subs",
  "--sub-langs",
  "ar.*,en.*",
  "--sub-format",
  "vtt",
];

// Mark (don't cut) sponsor/intro/outro/… segments into the info-json. Kept
// separate so we can retry media download without subtitle files if YouTube
// rate-limits captions.
const SPONSORBLOCK_ARGS = ["--sponsorblock-mark", "all"];

// Safety cap for a single media download. Code default (not env) per config
// discipline. Podcast/video episodes are well under this; anything larger is
// almost certainly a mistake or abuse.
export const MAX_MEDIA_DOWNLOAD_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
// The canonical ingest profile caps output at 720p. Downloading 1080p/4K only
// increases transfer, disk, and encode pressure before those pixels are thrown
// away by the transcoder.
export const YOUTUBE_VIDEO_FORMAT =
  "bestvideo[height<=720][ext=mp4][vcodec^=avc1]+bestaudio[ext=m4a]/best[height<=720][ext=mp4][vcodec^=avc1]/bestvideo[height<=720][vcodec!*=av01][vcodec!*=av1]+bestaudio/best[height<=720][vcodec!*=av01][vcodec!*=av1]";
export const YOUTUBE_FORCE_OVERWRITE_ARGS = ["--force-overwrites"] as const;
const MAX_YTDLP_BUF = 4 * 1024 * 1024; // Tail keeps --print-json and recent logs.
const MEDIA_RESPONSE_TIMEOUT_MS = 30_000;

interface TelegramDownloadRef {
  channelUsername: string;
  channelId?: string;
  messageId: number;
  mediaKind: "audio" | "voice" | "video" | "photo";
  fileName?: string;
  mimeType?: string;
}

/**
 * Throws if a Content-Length header declares a size over the cap.
 */
export function assertContentLengthWithinCap(
  contentLengthHeader: string | null,
  cap: number = MAX_MEDIA_DOWNLOAD_BYTES,
): void {
  if (!contentLengthHeader) {
    return;
  }

  const declared = Number(contentLengthHeader);
  if (Number.isFinite(declared) && declared > cap) {
    throw new Error(
      `media download exceeds size cap: ${declared} > ${cap} bytes`,
    );
  }
}

/**
 * Append `chunk` to `buf` but keep only the last `maxBytes` characters.
 */
export function boundedAppend(
  buf: string,
  chunk: string,
  maxBytes: number,
): string {
  const next = buf + chunk;
  return next.length > maxBytes ? next.slice(next.length - maxBytes) : next;
}

/**
 * Ensure temp directory exists
 */
async function ensureTempDir(tempDir = config.mediaTempDir): Promise<string> {
  await mkdir(tempDir, { recursive: true });
  return tempDir;
}

/**
 * Generate temp file path
 */
function getTempPath(
  contentItemId: string,
  extension: string,
  tempDir = config.mediaTempDir,
): string {
  return join(tempDir, `${contentItemId}.${extension}`);
}

/** Return a same-item source download from an earlier attempt, if one exists. */
export async function findExistingYouTubeDownload(
  contentItemId: string,
  tempDir: string = config.mediaTempDir,
): Promise<DownloadResult | undefined> {
  for (const format of ["mp4", "mkv", "webm", "m4a"]) {
    const filePath = join(tempDir, `${contentItemId}.${format}`);
    try {
      const file = await stat(filePath);
      if (file.isFile() && file.size > 0) return { filePath, format };
    } catch {
      // Try the next canonical yt-dlp output extension.
    }
  }
  return undefined;
}

export interface CachedYouTubeFallback {
  url: string;
  extension: string;
  height: number;
  videoCodec: string;
  formatId?: string;
}

export type YouTubeFailureClass =
  | "bot_challenge"
  | "attestation_required"
  | "authentication_required"
  | "credential_expired"
  | "rate_limited"
  | "unavailable"
  | "unknown";

export class YouTubeAccessDeferredError extends Error {
  readonly retryAfterSec: number;
  readonly failureClass: YouTubeFailureClass;

  constructor(
    failureClass:
      | "bot_challenge"
      | "attestation_required"
      | "authentication_required"
      | "credential_expired"
      | "rate_limited",
    message: string,
  ) {
    super(message);
    this.name = "YouTubeAccessDeferredError";
    this.failureClass = failureClass;
    this.retryAfterSec = failureClass === "rate_limited" ? 15 * 60 : 30 * 60;
  }
}

const YOUTUBE_CHALLENGE_PATTERNS = [
  /sign in to confirm (?:that )?you(?:'|’)re not a bot/i,
  /sign in to confirm you/i,
  /confirm (?:that )?you(?:'|’)re not a bot/i,
  /use --cookies(?:-from-browser)?/i,
  /cookies are needed/i,
];

const YOUTUBE_ATTESTATION_PATTERNS = [
  /proof[- ]of[- ]origin|po token/i,
  /http error 403|403 forbidden/i,
  /no supported javascript runtime/i,
  /javascript (?:challenge|runtime).*(?:failed|unavailable|not available)/i,
  /challenge solver/i,
];

export function classifyYouTubeFailure(message: string): YouTubeFailureClass {
  if (/cookies?.*(?:expired|no longer valid)|expired cookies?/i.test(message))
    return "credential_expired";
  if (YOUTUBE_CHALLENGE_PATTERNS.some((pattern) => pattern.test(message)))
    return "bot_challenge";
  if (YOUTUBE_ATTESTATION_PATTERNS.some((pattern) => pattern.test(message)))
    return "attestation_required";
  if (/login required|members-only|age.?restricted|confirm your age/i.test(message))
    return "authentication_required";
  if (/too many requests|http error 429|rate.?limit/i.test(message))
    return "rate_limited";
  if (/video unavailable|private video|removed by the uploader|copyright/i.test(message))
    return "unavailable";
  return "unknown";
}

export function buildYtDlpProviderArgs(
  providerUrl?: string | null,
): string[] {
  const args = ["--js-runtimes", "node"];
  if (!providerUrl) return args;
  return [
    ...args,
    "--extractor-args",
    "youtube:player-client=mweb",
    "--extractor-args",
    `youtubepot-bgutilhttp:base_url=${providerUrl}`,
  ];
}

export function youtubeVideoId(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "youtu.be") return parsed.pathname.split("/").filter(Boolean)[0];
    if (host === "youtube.com" || host.endsWith(".youtube.com")) {
      const queryID = parsed.searchParams.get("v")?.trim();
      if (queryID) return queryID;
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (["shorts", "embed", "live"].includes(parts[0] ?? "")) return parts[1];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isAv1Codec(codec: string): boolean {
  const normalized = codec.toLowerCase();
  return normalized.includes("av01") || normalized === "av1";
}

function signedURLHasUsefulLifetime(rawUrl: string, now: Date): boolean {
  try {
    const expires = new URL(rawUrl).searchParams.get("expire");
    if (!expires) return true;
    const expiresAtMs = Number(expires) * 1000;
    return Number.isFinite(expiresAtMs) && expiresAtMs > now.getTime() + 5 * 60_000;
  } catch {
    return false;
  }
}

/**
 * Choose a muxed, bounded video+audio URL from yt-dlp metadata written by a
 * previous same-item attempt. The URL still passes downloadHttp's public-host,
 * response-type, and byte-cap checks before any file is accepted.
 */
export function selectCachedYouTubeFallback(
  metadata: unknown,
  expectedVideoId?: string,
  now: Date = new Date(),
): CachedYouTubeFallback | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const root = metadata as { id?: unknown; formats?: unknown };
  if (
    expectedVideoId &&
    (typeof root.id !== "string" || root.id !== expectedVideoId)
  )
    return undefined;
  const formats = root.formats;
  if (!Array.isArray(formats)) return undefined;

  const candidates = formats.flatMap((value): CachedYouTubeFallback[] => {
    if (!value || typeof value !== "object") return [];
    const format = value as Record<string, unknown>;
    const url = typeof format.url === "string" ? format.url : "";
    const extension =
      typeof format.ext === "string" ? format.ext.toLowerCase() : "";
    const height = Number(format.height ?? 0);
    const size = Number(format.filesize ?? format.filesize_approx ?? 0);
    const videoCodec =
      typeof format.vcodec === "string" ? format.vcodec.toLowerCase() : "";
    const formatId =
      typeof format.format_id === "string" ? format.format_id : undefined;
    const hasVideo =
      videoCodec !== "" && videoCodec !== "none";
    const hasAudio =
      typeof format.acodec === "string" && format.acodec !== "none";
    let protocolAllowed = false;
    try {
      const protocol = new URL(url).protocol;
      protocolAllowed = protocol === "https:" || protocol === "http:";
    } catch {
      protocolAllowed = false;
    }
    if (
      !protocolAllowed ||
      !hasVideo ||
      !hasAudio ||
      isAv1Codec(videoCodec) ||
      !Number.isFinite(height) ||
      height <= 0 ||
      height > 720 ||
      (size > 0 && size > MAX_MEDIA_DOWNLOAD_BYTES) ||
      !["mp4", "webm"].includes(extension) ||
      !signedURLHasUsefulLifetime(url, now)
    ) {
      return [];
    }
    return [{ url, extension, height, videoCodec, formatId }];
  });

  return candidates.sort((a, b) => {
    if (a.height !== b.height) return b.height - a.height;
    const aH264 = a.videoCodec.startsWith("avc1") || a.videoCodec === "h264";
    const bH264 = b.videoCodec.startsWith("avc1") || b.videoCodec === "h264";
    if (aH264 !== bH264) return Number(bH264) - Number(aH264);
    return Number(b.extension === "mp4") - Number(a.extension === "mp4");
  })[0];
}

async function readCachedYouTubeFallback(
  contentItemId: string,
  expectedVideoId?: string,
  tempDir = config.mediaTempDir,
): Promise<CachedYouTubeFallback | undefined> {
  try {
    const raw = await readFile(
      getTempPath(contentItemId, "info.json", tempDir),
      "utf8",
    );
    return selectCachedYouTubeFallback(JSON.parse(raw), expectedVideoId);
  } catch {
    return undefined;
  }
}

interface YouTubeSourceEvidence {
  videoId: string;
  fileName: string;
}

function youtubeSourceEvidencePath(
  contentItemId: string,
  tempDir: string,
): string {
  return getTempPath(contentItemId, "youtube-source.json", tempDir);
}

async function hasSameItemYouTubeEvidence(
  contentItemId: string,
  expectedVideoId: string | undefined,
  filePath: string,
  tempDir: string,
): Promise<boolean> {
  if (!expectedVideoId) return false;
  try {
    const evidence = JSON.parse(
      await readFile(youtubeSourceEvidencePath(contentItemId, tempDir), "utf8"),
    ) as Partial<YouTubeSourceEvidence>;
    if (
      evidence.videoId === expectedVideoId &&
      evidence.fileName === basename(filePath)
    )
      return true;
  } catch {
    // A pre-sidecar attempt may still have exact yt-dlp metadata below.
  }
  try {
    const metadata = JSON.parse(
      await readFile(getTempPath(contentItemId, "info.json", tempDir), "utf8"),
    ) as { id?: unknown };
    return metadata.id === expectedVideoId;
  } catch {
    return false;
  }
}

async function persistYouTubeSourceEvidence(
  contentItemId: string,
  videoId: string,
  filePath: string,
  tempDir: string,
): Promise<void> {
  await writeFile(
    youtubeSourceEvidencePath(contentItemId, tempDir),
    JSON.stringify({ videoId, fileName: basename(filePath) } satisfies YouTubeSourceEvidence),
    { encoding: "utf8", mode: 0o600 },
  );
}

async function validateYouTubeCookieSource(): Promise<string | undefined> {
  if (!config.youtubeCookiesFile) return undefined;
  const cookieFile = await stat(config.youtubeCookiesFile).catch(() => undefined);
  if (!cookieFile?.isFile() || cookieFile.size <= 0) {
    throw new YouTubeAccessDeferredError(
      "authentication_required",
      "YouTube cookie credential is configured but is not a readable non-empty file",
    );
  }
  if (cookieFile.size > 10 * 1024 * 1024) {
    throw new YouTubeAccessDeferredError(
      "authentication_required",
      "YouTube cookie credential exceeds the bounded credential size",
    );
  }
  const sample = (await readFile(config.youtubeCookiesFile))
    .subarray(0, 4096)
    .toString("utf8")
    .replace(/^\uFEFF/, "");
  const header = sample.split(/\r?\n/, 1)[0]?.trim().toLowerCase();
  if (
    header !== "# netscape http cookie file" &&
    header !== "# http cookie file"
  ) {
    throw new YouTubeAccessDeferredError(
      "authentication_required",
      "YouTube cookie credential is not a Netscape-format cookie jar",
    );
  }
  return config.youtubeCookiesFile;
}

async function assertYouTubeSourceProfile(
  result: DownloadResult,
  signal?: AbortSignal,
): Promise<DownloadResult> {
  const info = await getMediaInfo(result.filePath, { signal });
  const failure = youtubeSourceProfileFailure(info);
  if (failure) throw new Error(failure);
  return { ...result, duration: result.duration ?? info.duration };
}

export function youtubeSourceProfileFailure(
  info: Pick<MediaInfo, "hasVideo" | "hasAudio" | "duration" | "height" | "videoCodec">,
): string | undefined {
  if (!info.hasVideo || !info.hasAudio || info.duration <= 0)
    return "YouTube source is not valid muxed audio/video media";
  if (!info.height || info.height > 720)
    return `YouTube source violates 720p ingest ceiling: ${info.height ?? "unknown"}`;
  if (info.videoCodec && isAv1Codec(info.videoCodec))
    return `YouTube source uses prohibited AV1 ingest codec: ${info.videoCodec}`;
  return undefined;
}

export function isAllowedYouTubeUrl(rawUrl: string): boolean {
  try {
    const { protocol, hostname } = new URL(rawUrl);
    if (protocol !== "https:" && protocol !== "http:") return false;
    const host = hostname.toLowerCase();
    return (
      host === "youtu.be" ||
      host === "youtube.com" ||
      host.endsWith(".youtube.com")
    );
  } catch {
    return false;
  }
}

async function assertAllowedYouTubeUrl(rawUrl: string): Promise<void> {
  if (!isAllowedYouTubeUrl(rawUrl)) {
    throw new Error("blocked non-YouTube media URL");
  }
  await assertPublicUrl(rawUrl);
}

interface YtDlpRunOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

const YTDLP_NO_PROGRESS_TIMEOUT_MS = 5 * 60_000;

async function runYtDlp(
  args: string[],
  url: string,
  options: YtDlpRunOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? config.mediaJobTimeoutMs;
  const cookieSource = await validateYouTubeCookieSource();
  let cookieScratchDir: string | undefined;
  let effectiveArgs = args;
  if (cookieSource) {
    await ensureTempDir();
    cookieScratchDir = await mkdtemp(join(config.mediaTempDir, "yt-auth-"));
    const cookieCopy = join(cookieScratchDir, "cookies.txt");
    try {
      await copyFile(cookieSource, cookieCopy);
    } catch {
      await rm(cookieScratchDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
      cookieScratchDir = undefined;
      throw new YouTubeAccessDeferredError(
        "authentication_required",
        "YouTube cookie credential could not be prepared for extraction",
      );
    }
    // yt-dlp may update its cookie jar. Every invocation receives a private
    // copy so concurrent workers cannot corrupt or mutate the mounted secret.
    effectiveArgs = ["--cookies", cookieCopy, ...args];
  }
  effectiveArgs = [
    ...buildYtDlpProviderArgs(config.youtubePoTokenProviderUrl),
    "--newline",
    "--progress-template",
    "download:wahb-progress:%(progress.downloaded_bytes)s",
    ...effectiveArgs,
  ];
  let stdout = "";
  let stderr = "";
  let progressBuffer = "";
  let downloadedBytes = 0;
  const downloadedByteProgress = (chunk: Buffer): boolean => {
    progressBuffer = boundedAppend(progressBuffer, chunk.toString(), 4096);
    let advanced = false;
    for (const match of progressBuffer.matchAll(/wahb-progress:(\d+)/g)) {
      const next = Number(match[1]);
      if (Number.isFinite(next) && next > downloadedBytes) {
        downloadedBytes = next;
        advanced = true;
      }
    }
    const lastNewline = progressBuffer.lastIndexOf("\n");
    if (lastNewline >= 0) progressBuffer = progressBuffer.slice(lastNewline + 1);
    return advanced;
  };
  try {
    const result = await runManagedProcess({
      label: "yt-dlp",
      args: effectiveArgs,
      timeoutMs,
      noProgressTimeoutMs: YTDLP_NO_PROGRESS_TIMEOUT_MS,
      signal: options.signal,
      onProgress: (chunk) => downloadedByteProgress(chunk),
      onStdout: (chunk) => {
        stdout = boundedAppend(stdout, chunk.toString(), MAX_YTDLP_BUF);
      },
      onStderr: (chunk) => {
        stderr = boundedAppend(stderr, chunk.toString(), MAX_YTDLP_BUF);
      },
    });
    if (result.code !== 0) {
      // URLs can contain signed credentials, so keep them out of the error
      // payload and logs while preserving bounded diagnostic output.
      logger.error("yt-dlp failed", { code: result.code, stderr });
      throw new Error(`yt-dlp exited with code ${result.code}: ${stderr}`);
    }
    return { stdout, stderr };
  } finally {
    if (cookieScratchDir)
      await rm(cookieScratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Download YouTube video using yt-dlp
 */
export async function downloadYouTube(
  url: string,
  contentItemId: string,
  signal?: AbortSignal,
  tempDir = config.mediaTempDir,
): Promise<DownloadResult> {
  await ensureTempDir(tempDir);
  await assertAllowedYouTubeUrl(url);
  // Validate credential material before parking a reusable source. A bad
  // secret mount must not strand the previous attempt in backup state.
  await validateYouTubeCookieSource();

  const outputTemplate = getTempPath(contentItemId, "%(ext)s", tempDir);
  const expectedVideoId = youtubeVideoId(url);
  const foundExistingDownload = await findExistingYouTubeDownload(
    contentItemId,
    tempDir,
  );
  let existingDownload: DownloadResult | undefined;
  if (foundExistingDownload) {
    try {
      if (
        !(await hasSameItemYouTubeEvidence(
          contentItemId,
          expectedVideoId,
          foundExistingDownload.filePath,
          tempDir,
        ))
      )
        throw new Error("prior source lacks exact same-video evidence");
      existingDownload = await assertYouTubeSourceProfile(foundExistingDownload, signal);
    } catch (error) {
      logger.warn("Discarding incompatible prior YouTube source", {
        contentItemId,
        error: error instanceof Error ? error.message : String(error),
      });
      await unlink(foundExistingDownload.filePath).catch(() => undefined);
      await unlink(youtubeSourceEvidencePath(contentItemId, tempDir)).catch(
        () => undefined,
      );
    }
  }
  const cachedFallback = await readCachedYouTubeFallback(
    contentItemId,
    expectedVideoId,
    tempDir,
  );
  const backupPath = existingDownload
    ? `${existingDownload.filePath}.retry-backup`
    : undefined;

  if (existingDownload && backupPath) {
    await unlink(backupPath).catch(() => {});
    await rename(existingDownload.filePath, backupPath);
  }

  const restoreExistingDownload = async (): Promise<
    DownloadResult | undefined
  > => {
    if (!existingDownload || !backupPath) return undefined;
    await unlink(existingDownload.filePath).catch(() => {});
    await rename(backupPath, existingDownload.filePath);
    return existingDownload;
  };

  const discardExistingBackup = async (): Promise<void> => {
    if (backupPath) await unlink(backupPath).catch(() => {});
  };

  logger.info("Starting YouTube download", { url, contentItemId });

  const buildArgs = (withSubtitles: boolean, forceOverwrite: boolean) => [
    "-f",
    YOUTUBE_VIDEO_FORMAT,
    "--merge-output-format",
    "mp4",
    "-o",
    outputTemplate,
    "--no-playlist",
    ...(forceOverwrite ? YOUTUBE_FORCE_OVERWRITE_ARGS : []),
    "--write-info-json",
    ...(withSubtitles ? SUBTITLE_ARGS : []),
    ...SPONSORBLOCK_ARGS,
    "--print-json",
    url,
  ];

  const parseResult = async (stdout: string): Promise<DownloadResult> => {
    try {
      // Parse JSON output from yt-dlp
      const metadata = JSON.parse(stdout.trim().split("\n").pop() || "{}");
      if (
        typeof metadata.id !== "string" ||
        (expectedVideoId && metadata.id !== expectedVideoId)
      )
        throw new Error("yt-dlp metadata does not match requested YouTube video");

      // Find the actual downloaded file
      const actualPath = getTempPath(
        contentItemId,
        metadata.ext || "mp4",
        tempDir,
      );

      await stat(actualPath); // Verify file exists

      // Caption-first: read chapters, the best caption track, plus
      // heatmap / SponsorBlock / categories from the info-json + .vtt
      // files yt-dlp just wrote (no extra request). Fail closed on caption errors.
      const { captions, chapters, heatmap, sponsorSegments, categories, captionOutcome } =
        await extractCaptionsAndChapters(
          getTempPath(contentItemId, "info.json", tempDir),
        );

      logger.info("YouTube download complete", {
        contentItemId,
        title: metadata.title,
        duration: metadata.duration,
        hasCaptions: !!captions,
        captionIsAuto: captions?.isAuto,
        chapterCount: chapters.length,
        heatmapPoints: heatmap?.length ?? 0,
        sponsorSegments: sponsorSegments?.length ?? 0,
      });

      const validated = await assertYouTubeSourceProfile({
        filePath: actualPath,
        format: metadata.ext || "mp4",
        duration: metadata.duration,
        title: metadata.title,
        thumbnailUrl: metadata.thumbnail,
        captions,
        captionOutcome,
        chapters,
        heatmap,
        sponsorSegments,
        categories,
      }, signal);
      await persistYouTubeSourceEvidence(
        contentItemId,
        metadata.id,
        validated.filePath,
        tempDir,
      );
      return validated;
    } catch (parseError) {
      logger.error("Failed to validate yt-dlp output", {
        parseError,
      });
      throw parseError;
    }
  };

  const recoverProviderAccess = async (
    failure: unknown,
  ): Promise<DownloadResult | undefined> => {
    const message = failure instanceof Error ? failure.message : String(failure);
    const failureClass = classifyYouTubeFailure(message);
    if (
      failureClass !== "bot_challenge" &&
      failureClass !== "attestation_required" &&
      failureClass !== "authentication_required" &&
      failureClass !== "credential_expired" &&
      failureClass !== "rate_limited"
    )
      return undefined;
    const restoredDownload = await restoreExistingDownload();
    if (restoredDownload) {
      if (!restoredDownload.captions) {
        throw new YouTubeAccessDeferredError(failureClass, "Cached media has no caption evidence; fresh provider caption lookup is required before transcription");
      }
      logger.warn(
        "YouTube challenged fresh download; reusing validated same-item source",
        { contentItemId, format: restoredDownload.format },
      );
      return restoredDownload;
    }
    if (cachedFallback) {
      // A signed media URL proves neither caption absence nor a completed
      // caption lookup. Do not transfer a long source just to fail that check.
      throw new YouTubeAccessDeferredError(
        failureClass,
        "Cached media URL has no caption evidence; retry provider extraction before downloading",
      );
    }
    throw new YouTubeAccessDeferredError(
      failureClass,
      failureClass === "rate_limited"
        ? "YouTube rate-limited media extraction; no proven same-item fallback is available"
        : failureClass === "attestation_required"
          ? "YouTube requires a working JavaScript/PO-token attestation provider; no proven same-item fallback is available"
          : failureClass === "credential_expired"
            ? "YouTube cookie credentials expired; refresh them before retrying this item"
          : "YouTube access requires a fresh authenticated cookie jar; no proven same-item fallback is available",
    );
  };

  try {
    // Replace a prior source when YouTube is available so retries honor the
    // current 720p ingest ceiling. yt-dlp writes through a .part file, so a
    // pre-existing complete source remains available if extraction is
    // rejected before transfer begins.
    const { stdout } = await runYtDlp(buildArgs(true, true), url, { signal });
    const result = await parseResult(stdout);
    await discardExistingBackup();
    return result;
  } catch (err) {
    const recovered = await recoverProviderAccess(err);
    if (recovered) return recovered;
    await restoreExistingDownload();
    throw err;
  }
}

/**
 * Download audio from YouTube using yt-dlp (for podcast/audio-only)
 */
export async function downloadYouTubeAudio(
  url: string,
  contentItemId: string,
  signal?: AbortSignal,
  tempDir = config.mediaTempDir,
): Promise<DownloadResult> {
  await ensureTempDir(tempDir);
  await assertAllowedYouTubeUrl(url);

  const outputPath = getTempPath(contentItemId, "m4a", tempDir);

  logger.info("Starting YouTube audio download", { url, contentItemId });

  const args = [
    "-f",
    "bestaudio[ext=m4a]/bestaudio",
    "-x",
    "--audio-format",
    "m4a",
    "-o",
    outputPath,
    "--no-playlist",
    "--write-info-json",
    ...SUBTITLE_ARGS,
    "--print-json",
    url,
  ];

  let stdout: string;
  try {
    ({ stdout } = await runYtDlp(args, url, { signal }));
  } catch (error) {
    const failureClass = classifyYouTubeFailure(
      error instanceof Error ? error.message : String(error),
    );
    if (
      failureClass === "bot_challenge" ||
      failureClass === "attestation_required" ||
      failureClass === "authentication_required" ||
      failureClass === "credential_expired" ||
      failureClass === "rate_limited"
    ) {
      throw new YouTubeAccessDeferredError(
        failureClass,
        failureClass === "rate_limited"
          ? "YouTube rate-limited audio extraction"
          : failureClass === "attestation_required"
            ? "YouTube audio extraction requires a working JavaScript/PO-token attestation provider"
            : failureClass === "credential_expired"
              ? "YouTube audio extraction requires refreshed cookie credentials"
            : "YouTube audio extraction requires a fresh authenticated cookie jar",
      );
    }
    throw error;
  }
  const metadata = JSON.parse(stdout.trim().split("\n").pop() || "{}");
  const signals = await extractCaptionsAndChapters(
    getTempPath(contentItemId, "info.json", tempDir),
  );
  return {
    filePath: outputPath,
    format: "m4a",
    duration: metadata.duration,
    title: metadata.title,
    thumbnailUrl: metadata.thumbnail,
    ...signals,
  };
}

/**
 * Download file via HTTP (for podcast enclosures)
 */
export async function downloadHttp(
  url: string,
  contentItemId: string,
  expectedExtension?: string,
  signal?: AbortSignal,
  tempDir = config.mediaTempDir,
): Promise<DownloadResult> {
  if (signal?.aborted) throw signal.reason;
  await ensureTempDir(tempDir);

  // Determine extension from URL or use default
  const urlPath = new URL(url).pathname;
  const ext = expectedExtension || basename(urlPath).split(".").pop() || "mp3";
  await mkdir(tempDir, { recursive: true });
  const outputPath = join(tempDir, `${contentItemId}.${ext}`);

  logger.debug("Starting HTTP download", { url, contentItemId, ext });

  const stalled = new AbortController();
  const downloadSignal = signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal;
  const abortStalled = () => stalled.abort(new Error("Media download made no progress for 30 seconds"));
  let progressTimer = setTimeout(abortStalled, MEDIA_RESPONSE_TIMEOUT_MS);
  progressTimer.unref();
  const { response, close } = await safeFetchResponse(url, {
    // A source can be hundreds of MB. Bound inactivity, not the entire
    // transfer to the response-header timeout; the owner lease still aborts it.
    timeoutMs: config.mediaJobTimeoutMs,
    signal: downloadSignal,
    rateLimit: false,
    headers: {
      "User-Agent": "WahbBot/1.0 (Media Download)",
      Accept: "audio/*,video/*,application/octet-stream,*/*;q=0.5",
    },
  }).catch((error) => { clearTimeout(progressTimer); throw error; });

  try {
    if (!response.ok) {
      throw new Error(
        `HTTP download failed: ${response.status} ${response.statusText}`,
      );
    }

    // Defense-in-depth: reject clearly-textual responses before saving. A 200 HTML
    // page (e.g. an article/tweet URL mistakenly enqueued as media) would otherwise
    // be written as .mp4 and fail ffprobe later with a cryptic "moov atom not found".
    // Stay permissive — allow audio/video, octet-stream, and missing/unknown types
    // (some CDNs mislabel mp3s); only reject obviously non-media content types.
    const contentType = (
      response.headers.get("content-type") || ""
    ).toLowerCase();
    if (
      contentType.startsWith("text/") ||
      contentType.includes("html") ||
      contentType.includes("json") ||
      contentType.includes("xml")
    ) {
      throw new Error(
        `HTTP download returned non-media content-type: ${contentType}`,
      );
    }

    assertContentLengthWithinCap(response.headers.get("content-length"));

    const fileStream = createWriteStream(outputPath);
    let bytesWritten = 0;
    const capCounter = new Transform({
      transform(chunk, _encoding, callback) {
        clearTimeout(progressTimer);
        progressTimer = setTimeout(abortStalled, MEDIA_RESPONSE_TIMEOUT_MS);
        progressTimer.unref();
        bytesWritten += chunk.length;
        if (bytesWritten > MAX_MEDIA_DOWNLOAD_BYTES) {
          callback(
            new Error(
              `media download exceeds size cap during stream: > ${MAX_MEDIA_DOWNLOAD_BYTES} bytes`,
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      // @ts-expect-error - Undici fetch body is a Web ReadableStream.
      await pipeline(response.body, capCounter, fileStream, { signal: downloadSignal });
    } catch (error) {
      await cleanupTempFile(outputPath).catch(() => {});
      throw error;
    }

    if (downloadSignal.aborted) throw downloadSignal.reason;
    const fileStats = await stat(outputPath);

    logger.info("HTTP download complete", {
      contentItemId,
      size: fileStats.size,
      ext,
    });

    return {
      filePath: outputPath,
      format: ext,
    };
  } finally {
    clearTimeout(progressTimer);
    await close();
  }
}

/**
 * Download Telegram media by channel + message locator
 */
export async function downloadTelegram(
  downloadRef: TelegramDownloadRef,
  contentItemId: string,
  signal?: AbortSignal,
  tempDir = config.mediaTempDir,
): Promise<DownloadResult> {
  if (signal?.aborted) throw signal.reason;
  await ensureTempDir(tempDir);

  if (
    !config.telegramApiId ||
    !config.telegramApiHash ||
    !config.telegramSessionString
  ) {
    throw new Error(
      "Telegram is not configured. TELEGRAM_API_ID, TELEGRAM_API_HASH, and TELEGRAM_SESSION_STRING are required",
    );
  }

  const extension = inferTelegramExtension(downloadRef);
  const outputPath = getTempPath(contentItemId, extension, tempDir);
  const normalizedChannel = normalizeTelegramChannel(
    downloadRef.channelUsername,
  );
  if (!normalizedChannel) {
    throw new Error("Telegram downloadRef.channelUsername is required");
  }
  if (!Number.isInteger(downloadRef.messageId) || downloadRef.messageId <= 0) {
    throw new Error(
      "Telegram downloadRef.messageId must be a positive integer",
    );
  }

  logger.info("Starting Telegram media download", {
    contentItemId,
    channel: normalizedChannel,
    messageId: downloadRef.messageId,
    mediaKind: downloadRef.mediaKind,
  });

  const client = createTelegramClient();
  const abortTelegram = () => {
    void client.disconnect().catch(() => undefined);
  };
  signal?.addEventListener("abort", abortTelegram, { once: true });

  try {
    await client.connect();
    const messages = await client.getMessages(normalizedChannel, {
      ids: [downloadRef.messageId],
    });
    const message = messages?.[0];

    if (!message) {
      throw new Error(
        `Telegram message ${downloadRef.messageId} not found in ${normalizedChannel}`,
      );
    }

    const mediaData = await client.downloadMedia(message);
    if (!mediaData) {
      throw new Error("Telegram media download returned empty payload");
    }

    if (typeof mediaData === "string") {
      // Some clients may return a local path when file mode is used.
      // Verify and reuse that path as the downloaded artifact.
      const mediaStats = await stat(mediaData);
      if (mediaStats.size > MAX_MEDIA_DOWNLOAD_BYTES) {
        throw new Error(
          `Telegram media exceeds size cap: ${mediaStats.size} > ${MAX_MEDIA_DOWNLOAD_BYTES} bytes`,
        );
      }
      return {
        filePath: mediaData,
        format: extension,
      };
    }

    const buffer =
      mediaData instanceof Uint8Array
        ? Buffer.from(mediaData)
        : Buffer.from([]);

    if (buffer.length === 0) {
      throw new Error("Telegram media download returned unsupported data type");
    }
    if (buffer.length > MAX_MEDIA_DOWNLOAD_BYTES) {
      throw new Error(
        `Telegram media exceeds size cap: ${buffer.length} > ${MAX_MEDIA_DOWNLOAD_BYTES} bytes`,
      );
    }

    await writeFile(outputPath, buffer);
    await stat(outputPath);

    logger.info("Telegram media download complete", {
      contentItemId,
      outputPath,
      size: buffer.length,
    });

    return {
      filePath: outputPath,
      format: extension,
    };
  } catch (error) {
    throw wrapTelegramMediaDownloadError(error);
  } finally {
    signal?.removeEventListener("abort", abortTelegram);
    await disconnectTelegramClient(client, {
      contentItemId,
      channel: normalizedChannel,
      messageId: downloadRef.messageId,
    });
  }
}

function normalizeTelegramChannel(channelUsername: string): string {
  const trimmed = channelUsername.trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("@")) {
    return trimmed;
  }
  if (
    trimmed.startsWith("https://t.me/") ||
    trimmed.startsWith("http://t.me/")
  ) {
    const withoutPrefix = trimmed.replace(/^https?:\/\/t\.me\//, "");
    const cleaned = withoutPrefix.replace(/^s\//, "");
    const username = cleaned.split("/")[0];
    return username ? `@${username}` : "";
  }
  if (
    trimmed.startsWith("https://telegram.me/") ||
    trimmed.startsWith("http://telegram.me/")
  ) {
    const withoutPrefix = trimmed.replace(/^https?:\/\/telegram\.me\//, "");
    const username = withoutPrefix.split("/")[0];
    return username ? `@${username}` : "";
  }
  return `@${trimmed}`;
}

function inferTelegramExtension(downloadRef: TelegramDownloadRef): string {
  const fileName = downloadRef.fileName?.toLowerCase() || "";
  if (fileName.endsWith(".m4a")) return "m4a";
  if (fileName.endsWith(".mp3")) return "mp3";
  if (fileName.endsWith(".ogg")) return "ogg";
  if (fileName.endsWith(".wav")) return "wav";
  if (fileName.endsWith(".opus")) return "opus";
  if (fileName.endsWith(".mp4")) return "mp4";
  if (fileName.endsWith(".mov")) return "mov";
  if (fileName.endsWith(".jpg") || fileName.endsWith(".jpeg")) return "jpg";
  if (fileName.endsWith(".png")) return "png";
  if (fileName.endsWith(".webp")) return "webp";

  const mimeType = downloadRef.mimeType?.toLowerCase() || "";
  if (mimeType.includes("jpeg") || mimeType.includes("jpg")) return "jpg";
  if (mimeType.includes("png")) return "png";
  if (mimeType.includes("webp")) return "webp";
  if (mimeType.includes("video")) return "mp4";
  if (mimeType.includes("mp4")) return "m4a";
  if (mimeType.includes("mpeg")) return "mp3";
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("wav")) return "wav";

  if (downloadRef.mediaKind === "photo") return "jpg";
  if (downloadRef.mediaKind === "video") return "mp4";
  return downloadRef.mediaKind === "voice" ? "ogg" : "mp3";
}

export const downloaderTestUtils = {
  normalizeTelegramChannel,
  inferTelegramExtension,
};

/**
 * Clean up temp file
 */
export async function cleanupTempFile(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
    logger.debug("Cleaned up temp file", { filePath });
  } catch (error) {
    logger.warn("Failed to cleanup temp file", { filePath, error });
  }
  const extensionIndex = filePath.lastIndexOf(".");
  if (extensionIndex > 0) {
    await unlink(
      `${filePath.slice(0, extensionIndex)}.youtube-source.json`,
    ).catch(() => undefined);
  }
}

const SHORT_FORM_TIKTOK_ROOT = ["tiktok", "com"].join(".");
const SHORT_FORM_INSTAGRAM_ROOT = ["instagram", "com"].join(".");
const SHORT_FORM_INSTAGRAM_HOSTS = new Set([
  SHORT_FORM_INSTAGRAM_ROOT,
  `www.${SHORT_FORM_INSTAGRAM_ROOT}`,
  `m.${SHORT_FORM_INSTAGRAM_ROOT}`,
]);

export function isAllowedShortFormUrl(
  rawUrl: string,
  platform?: "TIKTOK" | "INSTAGRAM",
): boolean {
  try {
    const { protocol, hostname } = new URL(rawUrl);
    if (protocol !== "https:" && protocol !== "http:") return false;
    const host = hostname.toLowerCase();
    const isTikTok =
      host === SHORT_FORM_TIKTOK_ROOT ||
      host.endsWith(`.${SHORT_FORM_TIKTOK_ROOT}`);
    const isInstagram = SHORT_FORM_INSTAGRAM_HOSTS.has(host);
    if (platform === "TIKTOK") return isTikTok;
    if (platform === "INSTAGRAM") return isInstagram;
    return isTikTok || isInstagram;
  } catch {
    return false;
  }
}

/**
 * Download a long-form TikTok or Instagram video via managed yt-dlp with
 * explicit host allowlist and MAX_MEDIA_DOWNLOAD_BYTES enforcement.
 */
export async function downloadShortFormMedia(
  url: string,
  platform: "TIKTOK" | "INSTAGRAM",
  contentItemId: string,
  signal?: AbortSignal,
  tempDir = config.mediaTempDir,
): Promise<DownloadResult> {
  if (signal?.aborted) throw signal.reason;
  if (!isAllowedShortFormUrl(url, platform)) {
    throw new Error(`blocked non-${platform} short-form media URL`);
  }
  await assertPublicUrl(url);
  await ensureTempDir(tempDir);

  const outputTemplate = getTempPath(contentItemId, "%(ext)s", tempDir);
  const args = [
    "-f",
    "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best",
    "--merge-output-format",
    "mp4",
    "--max-filesize",
    String(MAX_MEDIA_DOWNLOAD_BYTES),
    "-o",
    outputTemplate,
    "--no-playlist",
    "--newline",
    "--print-json",
    "--",
    url,
  ];

  logger.info("Starting short-form media download", {
    platform,
    contentItemId,
  });

  let stdout = "";
  let stderr = "";
  const result = await runManagedProcess({
    label: "yt-dlp",
    args,
    timeoutMs: config.mediaJobTimeoutMs,
    noProgressTimeoutMs: YTDLP_NO_PROGRESS_TIMEOUT_MS,
    signal,
    onStdout: (chunk) => {
      stdout = boundedAppend(stdout, chunk.toString(), MAX_YTDLP_BUF);
    },
    onStderr: (chunk) => {
      stderr = boundedAppend(stderr, chunk.toString(), MAX_YTDLP_BUF);
    },
  });

  if (result.code !== 0) {
    logger.error("Short-form yt-dlp download failed", {
      platform,
      contentItemId,
      code: result.code,
      stderr,
    });
    throw new Error(`short-form yt-dlp exited with code ${result.code}: ${stderr}`);
  }

  const metadata = JSON.parse(stdout.trim().split("\n").pop() || "{}") as {
    ext?: string;
    duration?: number;
    title?: string;
    thumbnail?: string;
  };
  let format = metadata.ext || "mp4";
  let actualPath = getTempPath(contentItemId, format, tempDir);
  let fileStats;
  try {
    fileStats = await stat(actualPath);
  } catch (err) {
    if (format !== "mp4") {
      const mergedPath = getTempPath(contentItemId, "mp4", tempDir);
      fileStats = await stat(mergedPath);
      actualPath = mergedPath;
      format = "mp4";
    } else {
      throw err;
    }
  }
  if (fileStats.size > MAX_MEDIA_DOWNLOAD_BYTES) {
    await cleanupTempFile(actualPath);
    throw new Error(
      `short-form media download exceeds size cap: ${fileStats.size} > ${MAX_MEDIA_DOWNLOAD_BYTES} bytes`,
    );
  }

  logger.info("Short-form media download complete", {
    platform,
    contentItemId,
    size: fileStats.size,
    duration: metadata.duration,
  });

  return {
    filePath: actualPath,
    format,
    duration: metadata.duration,
    title: metadata.title,
    thumbnailUrl: metadata.thumbnail,
  };
}

export const downloader = {
  downloadYouTube,
  downloadYouTubeAudio,
  downloadShortFormMedia,
  downloadHttp,
  downloadTelegram,
  cleanupTempFile,
  getTempPath,
  ensureTempDir,
  isAllowedShortFormUrl,
};
