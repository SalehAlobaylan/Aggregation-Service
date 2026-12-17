import type {
  SourceRunExecutionEnvelope,
  SourceRunReceipt,
} from "../contracts/source-runs.js";

/**
 * Queue job type definitions
 */

// Source types
export type SourceType =
  | "RSS"
  | "WEBSITE"
  | "TELEGRAM"
  | "YOUTUBE"
  | "PODCAST"
  | "PODCAST_DISCOVERY"
  | "TWITTER"
  | "REDDIT"
  | "TIKTOK"
  | "INSTAGRAM"
  | "UPLOAD"
  | "MANUAL";

// Content types. NEWS is the CMS-side primary kind (with a `format` sub-type);
// Aggregation still normalizes to the legacy ARTICLE/TWEET/COMMENT shapes and
// CMS folds them into NEWS+format at the ingest boundary. NEWS appears here for
// the reconcile read-back path, which reads `type` straight from CMS.
export type ContentType =
  "NEWS" | "ARTICLE" | "VIDEO" | "TWEET" | "COMMENT" | "PODCAST";

// Content status
export type ContentStatus =
  "PENDING" | "PROCESSING" | "READY" | "FAILED" | "ARCHIVED";

/**
 * Fetch Job - triggers content fetching from a source
 */
export interface FetchJob {
  sourceId: string;
  sourceType: SourceType;
  config: Record<string, unknown>;
  triggeredBy: "schedule" | "manual";
  triggeredAt: string;
  /** CMS-owned source-run handoff UUID; absent for legacy/scheduled work. */
  sourceRunRequestId?: string;
  /** Authoritative CMS tenant propagated from the trigger, never inferred from a name. */
  tenantId?: string;
  operatorPlanId?: string;
  operatorStepId?: string;
  idempotencyKey?: string;
  /** Present only for a CMS-issued, fenced source-run execution unit. */
  sourceRun?: SourceRunExecutionEnvelope;
  /** Deprecated envelope retained only to reject historical queue jobs. */
  contentResetReplay?: unknown; // Reject historical campaign payloads before effects.
  /** Internal routing context for a CMS-admitted fetch page; not evidence. */
  sourceRunCoordinatorUnitId?: string;
  sourceRunPageId?: string;
  /** Compatibility-only bounded continuation counters. */
  providerCallsSoFar?: number;
  observedBytesSoFar?: number;
}

export interface LifecycleReceiptJob {
  receipt: SourceRunReceipt;
}

export interface LifecycleReceiptActionJob {
  trigger: "auto";
}

/**
 * Normalize Job - normalizes raw content to canonical format
 */
export interface NormalizeJob {
  sourceId: string;
  sourceType: SourceType;
  rawItems: RawItem[];
  fetchJobId: string;
  triggeredBy?: "schedule" | "manual";
  sourceSettings?: Record<string, unknown>;
  sourceRunRequestId?: string;
  tenantId?: string;
  operatorPlanId?: string;
  operatorStepId?: string;
  idempotencyKey?: string;
  /** Present only when this batch was authorized beneath a fetch-page unit. */
  sourceRun?: SourceRunExecutionEnvelope;
  /** Deprecated envelope retained only to reject historical queue jobs. */
  contentResetReplay?: unknown; // Reject historical campaign payloads before effects.
  sourceRunPageId?: string;
  sourceRunBatchId?: string;
}

/** One bounded CMS dispatch tick. The job carries no source/tenant target. */
export interface SourceRunDispatchJob {
  trigger: "auto" | "manual";
}

/** One bounded read-only verification tick; CMS chooses the task. */
export interface SourceRunVerificationJob {
  trigger: "auto" | "manual";
}

/** A CMS-selected exact repair tick. It deliberately carries no target. */
export interface PipelineRepairDispatchJob {
  trigger: "auto";
}
/** Immutable CMS repair command copied verbatim from the claim response. */
export interface PipelineRepairStageJob {
  schemaVersion: "pipeline-repair/v1";
  repairId: string;
  attemptId: string;
  claimToken: string;
  deterministicJobId: string;
  stage:
    | "media_download"
    | "media_transcode"
    | "media_thumbnail"
    | "media_delivery_generation"
    | "text_embedding";
  tenantId: string;
  contentItemId: string;
  itemVersion: string;
  sourceRunRequestId?: number;
  fenceToken: string;
  leaseExpiresAt: string;
  leaseEpoch: number;
  effectInputDigest: string;
  producerEventId: string;
  content: {
    type: ContentType;
    source: SourceType;
    originalUrl?: string;
    mediaUrl?: string;
    title?: string;
    excerpt?: string;
    bodyText?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface RawItem {
  externalId: string;
  rawData: Record<string, unknown>;
  fetchedAt: string;
  /** CMS-reserved replay identity. Never accepted from a dashboard/provider. */
  upstreamObservationId?: string;
  upstreamFingerprint?: string;
}

/**
 * Media Job - handles media download, transcoding, and upload
 */
export interface MediaJob {
  contentItemId: string;
  /**
   * Authoritative CMS tenant. User-upload admission obtains this from CMS;
   * legacy jobs may omit it and the worker resolves it before policy lookup.
   */
  tenantId?: string;
  contentType: ContentType;
  sourceType: SourceType;
  sourceUrl: string;
  // Content text captured during normalization. Forwarded to the AI job after
  // media processing so video/podcast embeddings include title/description.
  textContent?: {
    title: string;
    excerpt?: string;
    bodyText?: string;
  };
  downloadRef?: {
    channelUsername: string;
    channelId?: string;
    messageId: number;
    mediaKind: "audio" | "voice" | "video" | "photo";
    fileName?: string;
    mimeType?: string;
  };
  operations: ("download" | "transcode" | "thumbnail")[];
  workAttemptId?: string;
  contentStage?: ContentStageCorrelation;
  contentStageClaim?: ContentStageClaim;
}

/**
 * AI Job - handles transcript, embedding, and image-embedding generation
 */
export interface AIJob {
  tenantId?: string;
  contentItemId: string;
  contentType: ContentType;
  operations: ("transcript" | "embedding")[];
  textContent: {
    title: string;
    excerpt?: string;
    bodyText?: string;
  };
  mediaUrl?: string; // CMS-approved playback URL
  /** Preferred durable audio URL for STT, usually an analysis-audio artifact. */
  transcriptionUrl?: string;
  /** Authoritatively verified duration from Media/CMS; never probe just to route STT. */
  durationSec?: number;
  // Hero image / video thumbnail URL — when set, the AI worker also runs
  // CLIP image embedding via Enrichment (best-effort, non-blocking).
  heroImageUrl?: string;
  // Caption-first: when the media worker extracted a YouTube caption it writes
  // it to CMS and passes the state here. 'youtube_human' → skip STT entirely;
  // 'youtube_auto'/'none' → ask CMS to (maybe) upgrade via STT (guard-gated).
  // captionText feeds embedding so caption items embed with their text even
  // though STT (if any) runs asynchronously.
  captionState?: "youtube_human" | "youtube_auto" | "none";
  captionText?: string;
  forceStt?: boolean;
  contentStage?: ContentStageCorrelation;
}

export interface ContentStageCorrelation {
  request_id: string;
  attempt_id: string;
  claim_token: string;
  fence_token: string;
  input_fingerprint: string;
  producer_event_id: string;
}

export type ContentStageKey =
  | "news_text_embedding"
  | "news_story_classification"
  | "news_asset"
  | "news_llm_metadata"
  | "pods_media_artifacts"
  | "pods_text_embedding"
  | "pods_transcript"
  | "pods_atomization"
  | "pods_caption_reembedding"
  | "pods_image_embedding"
  | "pods_llm_metadata";

export interface ContentStageClaim {
  schema_version: "content-stage/v1";
  request_id: string;
  attempt_id: string;
  tenant_id: string;
  content_item_id: string;
  processing_generation: number;
  lane: "news" | "pods";
  stage: ContentStageKey;
  input_fingerprint: string;
  claim_token: string;
  fence_token: string;
  lease_epoch: number;
  lease_expires_at: string;
  deterministic_job_id: string;
  bounded_input: {
    title?: string | null;
    excerpt?: string | null;
    body_text?: string | null;
    content_language?: string | null;
    content_type?: ContentType;
    original_url?: string | null;
    source?: SourceType;
    source_name?: string | null;
    playback_url?: string | null;
    media_url?: string | null;
    duration_sec?: number | null;
    file_size_bytes?: number | null;
    transcript_id?: string | null;
    analysis_audio_manifest_id?: string | null;
    analysis_audio_url?: string | null;
    thumbnail_url?: string | null;
    caption_text?: string;
    caption_artifact?: Record<string, unknown>;
  };
}

export interface ContentStageJob {
  claim: ContentStageClaim;
}

/**
 * Atomization Job - turns one parent podcast/video item into chapter feed units.
 */
export interface AtomizationJob {
  contentItemId: string;
  reason:
    "media-ready" | "transcript-ready" | "manual" | "reatomize" | "sweeper";
  contentStageClaim?: ContentStageClaim;
  workRequestId?: string;
  workAttemptId?: string;
  workClaimToken?: string;
  workFenceToken?: string;
  workInputFingerprint?: string;
}

/**
 * Atomization Sweep Job - periodically asks CMS for transcript-ready media
 * parents that missed the original AI-worker enqueue moment.
 */
export interface AtomizationSweepJob {
  trigger: "auto" | "manual";
  tenantId?: string;
}

/**
 * Storage Sweep Job - one circulation tick for one tenant
 */
export interface StorageSweepJob {
  tenantId: string;
  trigger: "auto" | "manual";
}

/**
 * Reconcile Job - one sweep tick that re-enqueues embedding-only AI jobs for
 * READY content items still missing a dense embedding (the H2 backstop for
 * items where the original AI job exhausted retries, plus historical rows).
 */
export interface ReconcileJob {
  trigger: "auto" | "manual";
}

/**
 * Quality Re-encode Job - one item, one target profile.
 * Workflow: download → ffprobe → ffmpeg(profile) → upload to versioned key →
 * patch CMS → schedule grace-period cleanup of the prior key.
 */
export interface QualityReencodeJob {
  contentItemId: string;
  targetProfileId: number;
  tenantId: string;
  ruleId?: number;
  trigger: "manual" | "rule" | "ingest";
  contentRole?: string;
}

/**
 * Quality cleanup job — delayed deletion of the old versioned media key
 * once the URL swap has propagated past any in-flight reads.
 */
export interface QualityCleanupJob {
  contentItemId: string;
  tenantId: string;
  keyToDelete: string;
  tier: "primary" | "cold";
}

// QualitySweepJob removed in Phase 7 — re-encoding old content is now
// orchestrated by the storage sweep worker (when archive_action='re_encode'),
// which enqueues directly onto QUALITY_REENCODE.

/**
 * Discovery Job - hunts the open web for new news sources matching a profile,
 * validates them, and posts candidates back to CMS for admin review.
 */
export interface DiscoveryProfileInput {
  id: string; // CMS discovery_profiles.public_id
  name: string;
  description?: string;
  keywords?: string[];
  languages?: string[];
  maxSuggestionsPerRun?: number;
  tenantId?: string;
  // Category ('news' | 'media') routes the sweep to the right keyword provider:
  // media profiles discover podcasts via iTunes instead of the news web search.
  category?: string;
  // Config-driven overrides (from CMS discovery_config) so scheduled and manual
  // runs share the same tuning.
  recencyDays?: number;
  searchProvider?: string; // 'auto' | 'tavily' | 'crawl'
}

export interface DiscoveryJob {
  profile: DiscoveryProfileInput;
  triggeredBy: "schedule" | "manual";
}

// Discovery Sweep Job — the repeatable that fans out a DiscoveryJob per enabled
// profile on the configured interval.
export interface DiscoverySweepJob {
  trigger: "auto" | "manual";
}

// Source Graph Job — the repeatable that rebuilds the source-intelligence graph.
export interface SourceGraphJob {
  trigger: "auto" | "manual";
}

// News Circulation Job — claims due CMS news sources and enqueues fetch jobs.
export interface NewsCirculationJob {
  trigger: "auto" | "manual";
  tenantId?: string;
  recovery?: {
    runId: string;
    manifestHash: string;
    lane: "news" | "media";
    sourceIds: string[];
    lookbackHours: number;
    maxItems: number;
    preserveCheckpoints: true;
  };
}

// Media Circulation Job — claims due, active Pods sources from CMS. CMS owns
// cadence, selection, per-source result caps, and durable run lineage.
export interface MediaCirculationJob {
  trigger: "auto" | "manual";
  tenantId?: string;
}

/**
 * DLQ Job - failed job moved to dead letter queue
 */
export interface DLQJob {
  originalQueue: string;
  originalJobId: string;
  metadata: import("../observability/job-projection.js").SafeJobMetadata;
  payloadHash: string;
  schemaVersion: 1;
  failureCode: string;
  failureSummary: string;
  failedAt: string;
  attemptsMade: number;
}

// Queue names
export const QUEUE_NAMES = {
  FETCH: "fetch-queue",
  NORMALIZE: "normalize-queue",
  MEDIA: "media-queue",
  AI: "ai-queue",
  NEWS_ASSET: "news-asset-queue",
  NEWS_ENRICHMENT: "news-enrichment-queue",
  NEWS_OPTIONAL: "news-optional-queue",
  PODS_MEDIA: "pods-media-queue",
  PODS_COMPLETION: "pods-completion-queue",
  PODS_OPTIONAL: "pods-optional-queue",
  PODS_ATOMIZATION: "pods-atomization-queue",
  NEWS_STAGE_DLQ: "news-stage-dlq",
  PODS_STAGE_DLQ: "pods-stage-dlq",
  ATOMIZATION: "atomization-queue",
  ATOMIZATION_SWEEP: "atomization-sweep-queue",
  STORAGE_SWEEP: "storage-sweep-queue",
  RECONCILE: "reconcile-queue",
  QUALITY_REENCODE: "quality-reencode-queue",
  DISCOVERY: "discovery-queue",
  DISCOVERY_SWEEP: "discovery-sweep-queue",
  SOURCE_GRAPH: "source-graph-queue",
  NEWS_CIRCULATION: "news-circulation-queue",
  MEDIA_CIRCULATION: "media-circulation-queue",
  SOURCE_RUN_DISPATCH: "source-run-dispatch-queue",
  SOURCE_RUN_VERIFICATION: "source-run-verification-queue",
  LIFECYCLE_RECEIPTS: "lifecycle-receipts-queue",
  PIPELINE_REPAIR: "pipeline-repair-queue",
  DLQ: "aggregation-dlq",
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];
