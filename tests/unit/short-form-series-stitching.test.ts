import { describe, it, expect, vi } from "vitest";
import {
  computePairwiseCohesion,
  evaluateSeriesCohesion,
  ingestShortFormSeriesPart,
  normalizeArabicNumerals,
  parseSeriesPartMarker,
  selectMultiVoiceBriefingParts,
  type MultiVoiceTakeCandidate,
} from "../../src/services/series-detector.js";
import {
  buildPartLoudnormArgs,
  buildSeriesConcatArgs,
  buildTransitionChimeArgs,
  rebaseStitchedTranscript,
  SERIES_CHIME_DURATION_MS,
  stitchSeriesBuffer,
  validateSeriesBufferForStitching,
} from "../../src/media/series-stitcher.js";
import { cmsClient } from "../../src/cms/client.js";
import type {
  ShortFormSeriesBuffer,
  ShortFormSeriesPart,
} from "../../src/cms/types.js";

function samplePermalink(handle: string, id: string): string {
  return ["https://", "example.wahb.test", `/@${handle}/clip/${id}`].join("");
}

function makePart(
  ordinal: number,
  durationMs: number,
  overrides: Partial<ShortFormSeriesPart> = {},
): ShortFormSeriesPart {
  return {
    id: `part-uuid-${ordinal}`,
    buffer_id: "buffer-uuid-1",
    part_ordinal: ordinal,
    platform: "TIKTOK",
    external_id: `ext-${ordinal}`,
    creator_handle: "arabic_historian",
    creator_display_name: "المؤرخ العربي",
    original_url: samplePermalink("arabic_historian", `ext-${ordinal}`),
    s3_audio_key: `short-form/series/part-${ordinal}.m4a`,
    duration_ms: durationMs,
    transcript_segments: [
      { start_ms: 0, end_ms: 15_000, text: `مقدمة الجزء ${ordinal}` },
      { start_ms: 15_000, end_ms: durationMs, text: `تفاصيل الجزء ${ordinal}` },
    ],
    published_at: "2026-12-16T10:00:00Z",
    created_at: "2026-12-16T10:01:00Z",
    ...overrides,
  };
}

describe("Plan 06 — Arabic & English Part-Marker Parser Suite", () => {
  it("normalizes Arabic-Indic and Eastern Arabic-Indic numerals", () => {
    expect(normalizeArabicNumerals("الجزء ٣ من ٤")).toBe("الجزء 3 من 4");
    expect(normalizeArabicNumerals("ج۲")).toBe("ج2");
  });

  it("parses Arabic ordinal words, Arabic-Indic numerals, and shorthand markers", () => {
    const p1 = parseSeriesPartMarker("تاريخ القهوة في الجزيرة العربية الجزء الأول");
    expect(p1).not.toBeNull();
    expect(p1?.partOrdinal).toBe(1);
    expect(p1?.isExplicitFinal).toBe(false);

    const p3 = parseSeriesPartMarker("تاريخ القهوة في الجزيرة العربية الجزء ٣");
    expect(p3).not.toBeNull();
    expect(p3?.partOrdinal).toBe(3);
    expect(p3?.seriesKey).toBe(p1?.seriesKey);

    const shortJ2 = parseSeriesPartMarker("قصة تأسيس الدرعية ج2");
    expect(shortJ2).not.toBeNull();
    expect(shortJ2?.partOrdinal).toBe(2);

    const finalAr = parseSeriesPartMarker("تاريخ القهوة الجزء الأخير");
    expect(finalAr).not.toBeNull();
    expect(finalAr?.isExplicitFinal).toBe(true);

    const cont = parseSeriesPartMarker("تكملة القصة الاقتصادية");
    expect(cont).not.toBeNull();
    expect(cont?.partOrdinal).toBe(2);
    expect(cont?.matchedMarker).toBe("تكملة");
  });

  it("parses English Part X/Y, Part X of Y, and ratio markers", () => {
    const en = parseSeriesPartMarker("How Saudi Rail Expanded Part 2/4 #history");
    expect(en).not.toBeNull();
    expect(en?.partOrdinal).toBe(2);
    expect(en?.declaredTotalParts).toBe(4);
    expect(en?.isExplicitFinal).toBe(false);

    const enFinal = parseSeriesPartMarker("How Saudi Rail Expanded Part 4 of 4");
    expect(enFinal).not.toBeNull();
    expect(enFinal?.partOrdinal).toBe(4);
    expect(enFinal?.declaredTotalParts).toBe(4);
    expect(enFinal?.isExplicitFinal).toBe(true);
    expect(enFinal?.seriesKey).toBe(en?.seriesKey);
  });

  it("returns null for standalone captions with no series marker", () => {
    expect(parseSeriesPartMarker("خبر عاجل حول مؤتمر الذكاء الاصطناعي اليوم")).toBeNull();
    expect(parseSeriesPartMarker("")).toBeNull();
  });
});

describe("Plan 06 — Timestamp Rebase Exactness Invariant", () => {
  it("rebases 3 parts (100s, 110s, 90s) with 500ms chimes to exact 301s and monotonic segments", () => {
    const parts = [
      makePart(1, 100_000),
      makePart(2, 110_000),
      makePart(3, 90_000),
    ];

    const result = rebaseStitchedTranscript(parts, {
      chimeMs: SERIES_CHIME_DURATION_MS,
    });

    expect(result.alreadyRebased).toBe(true);
    expect(result.totalDurationMs).toBe(301_000);
    expect(result.totalDurationSec).toBe(301);

    // Chapter boundaries match exact offset_ms = sum(part[0..k-1].duration_ms) + k * 500
    expect(result.chapters[0].start_ms).toBe(0);
    expect(result.chapters[0].end_ms).toBe(100_000);
    expect(result.chapters[1].start_ms).toBe(100_500);
    expect(result.chapters[1].end_ms).toBe(210_500);
    expect(result.chapters[2].start_ms).toBe(211_000);
    expect(result.chapters[2].end_ms).toBe(301_000);

    // Manifest entries preserve creator + permalink + boundaries
    expect(result.manifest).toHaveLength(3);
    expect(result.manifest[1].start_ms).toBe(100_500);
    expect(result.manifest[2].start_ms).toBe(211_000);
    expect(result.manifest[0].original_url).toBe(samplePermalink("arabic_historian", "ext-1"));

    // Caption segments are strictly monotonic
    for (let i = 1; i < result.captionSegments.length; i++) {
      expect(result.captionSegments[i].start).toBeGreaterThanOrEqual(
        result.captionSegments[i - 1].end,
      );
    }
    expect(result.segments[2].start_ms).toBe(100_500);
    expect(result.segments[4].start_ms).toBe(211_000);
  });

  it("forbids double-rebasing already rebased transcripts", () => {
    const parts = [makePart(1, 150_000), makePart(2, 150_000)];
    expect(() =>
      rebaseStitchedTranscript(parts, { alreadyRebased: true }),
    ).toThrow(/double-rebasing is forbidden/i);
  });
});

describe("Plan 06 — Anti-Frankenstein Coherence Gate", () => {
  it("rejects 3 parts when part 2 is an unrelated topic (cosine ~ 0.31 < 0.75)", async () => {
    const vectors: Record<string, number[]> = {
      "part-1": [1, 0, 0],
      "part-2": [0.31, 0.9507, 0], // cosine with [1,0,0] = 0.31
      "part-3": [0.98, 0.199, 0],
    };

    const cohesion = await evaluateSeriesCohesion(
      ["part-1", "part-2", "part-3"],
      {
        minCohesion: 0.75,
        embedder: async (text) => vectors[text],
      },
    );

    expect(cohesion.passesGate).toBe(false);
    expect(cohesion.minPairwiseCohesion).toBeCloseTo(0.31, 2);
  });

  it("accepts 3 cohesive parts with pairwise cosine >= 0.75", () => {
    const cohesion = computePairwiseCohesion(
      [
        [1, 0.1, 0],
        [0.98, 0.19, 0],
        [0.96, 0.28, 0],
      ],
      0.75,
    );
    expect(cohesion.passesGate).toBe(true);
    expect(cohesion.minPairwiseCohesion).toBeGreaterThanOrEqual(0.75);
  });

  it("blocks stitching when creator_handle mismatches, cohesion < 0.75, or duration < 270s", () => {
    const baseBuffer: ShortFormSeriesBuffer = {
      id: "buf-1",
      tenant_id: "default",
      mode: "stitched_series",
      platform: "TIKTOK",
      creator_handle: "arabic_historian",
      series_key: "coffee-history",
      state: "ready_to_stitch",
      total_duration_sec: 301,
      min_pairwise_cohesion: 0.86,
      closes_at: "2026-12-18T10:00:00Z",
      created_at: "2026-12-16T10:00:00Z",
      updated_at: "2026-12-16T10:00:00Z",
      parts: [makePart(1, 100_000), makePart(2, 110_000), makePart(3, 90_000)],
    };

    expect(validateSeriesBufferForStitching(baseBuffer).valid).toBe(true);

    // Unrelated topic cohesion = 0.31
    expect(
      validateSeriesBufferForStitching({
        ...baseBuffer,
        min_pairwise_cohesion: 0.31,
      }).valid,
    ).toBe(false);

    // Mismatched creator
    expect(
      validateSeriesBufferForStitching({
        ...baseBuffer,
        parts: [
          makePart(1, 100_000),
          makePart(2, 110_000, { creator_handle: "different_creator" }),
          makePart(3, 90_000),
        ],
      }).valid,
    ).toBe(false);

    // Combined duration < 270s
    expect(
      validateSeriesBufferForStitching({
        ...baseBuffer,
        parts: [makePart(1, 90_000), makePart(2, 90_000)],
      }).valid,
    ).toBe(false);
  });
});

describe("Plan 06 — Multi-Voice Briefing Selector & FFmpeg Args", () => {
  it("selects 3..6 diverse creators (<=120s each) for same story_id within 270..2400s", () => {
    const longTranscript = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    const makeTake = (
      id: string,
      creator: string,
      durationMs: number,
      storyId = "story-99",
    ): MultiVoiceTakeCandidate => ({
      externalId: id,
      platform: "TIKTOK",
      storyId,
      creatorHandle: creator,
      creatorDisplayName: creator,
      originalUrl: samplePermalink(creator, id),
      s3AudioKey: `takes/${id}.m4a`,
      durationMs,
      transcriptText: longTranscript,
      transcriptSegments: [{ start_ms: 0, end_ms: durationMs, text: longTranscript }],
      speechClarityScore: 0.9,
      publishedAt: "2026-12-16T10:00:00Z",
    });

    const selection = selectMultiVoiceBriefingParts("story-99", [
      makeTake("t1", "creator_a", 100_000),
      makeTake("t2", "creator_a", 110_000), // duplicate creator -> skipped
      makeTake("t3", "creator_b", 95_000),
      makeTake("t4", "creator_c", 90_000),
      makeTake("t5", "creator_d", 150_000), // > 120s -> skipped
      makeTake("t6", "creator_e", 85_000, "other-story"), // different story -> skipped
    ]);

    expect(selection).not.toBeNull();
    expect(selection?.selected.map((s) => s.creatorHandle)).toEqual([
      "creator_a",
      "creator_b",
      "creator_c",
    ]);
    // 110s (highest duration for creator_a) + 95s + 90s + 1s chimes = 296s >= 270s
    expect(selection?.totalDurationSec).toBe(296);
  });

  it("builds valid -16 LUFS loudnorm, 500ms chime, and concat filtergraph FFmpeg args", () => {
    const loudnorm = buildPartLoudnormArgs("/tmp/in.m4a", "/tmp/out.m4a");
    expect(loudnorm).toContain("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(loudnorm).toContain("44100");

    const chime = buildTransitionChimeArgs("/tmp/chime.m4a", 500);
    expect(chime.join(" ")).toContain("duration=0.500");

    const concat = buildSeriesConcatArgs(
      ["/tmp/p0.m4a", "/tmp/p1.m4a", "/tmp/p2.m4a"],
      "/tmp/chime.m4a",
      "/tmp/master.m4a",
    );
    expect(concat.join(" ")).toContain(
      "[0:a][1:a][2:a][3:a][4:a]concat=n=5:v=0:a=1[outa]",
    );
  });
});


describe("Plan 06 Pass 1 — End-to-End Handoff & Cohesion Enforcement", () => {
  it("ingestShortFormSeriesPart parses marker, uploads audio, and sends aligned upsertSeriesPart payload", async () => {
    const uploaded: Array<{ key: string; path: string; contentType: string }> = [];
    const upserted: unknown[] = [];

    const result = await ingestShortFormSeriesPart(
      {
        tenantId: "default",
        platform: "TIKTOK",
        externalId: "vid-777",
        originalUrl: samplePermalink("arabic_historian", "vid-777"),
        creatorHandle: "arabic_historian",
        creatorDisplayName: "المؤرخ العربي",
        caption: "تاريخ القهوة في الجزيرة العربية الجزء 2 من 3",
        transcriptText: "في هذا الجزء نتحدث عن طرق التحميص القديمة",
        transcriptSegments: [
          { start: 0, end: 12.5, text: "في هذا الجزء" },
          { start: 12.5, end: 40, text: "نتحدث عن طرق التحميص القديمة" },
        ],
        durationSec: 40,
      },
      {
        reserveScratch: async () => ({
          attemptId: "test-attempt",
          sourceDir: "/tmp",
          outputDir: "/tmp",
          bytes: 128 * 1024 * 1024,
          signal: new AbortController().signal,
          release: async () => undefined,
        }) as Awaited<ReturnType<typeof import("../../src/runtime/local-reservations.js").reserveLocalScratch>>,
        downloadMedia: async () => ({
          filePath: "/tmp/vid-777.m4a",
          format: "m4a",
          duration: 40,
        }),
        uploadAudioFile: async (key, path, contentType) => {
          uploaded.push({ key, path, contentType: contentType ?? "audio/mp4" });
          return samplePermalink("cdn", key);
        },
        upsertPart: async (body) => {
          upserted.push(body);
          return {
            buffer: {
              id: "buf-777",
              tenant_id: "default",
              mode: "stitched_series",
              platform: "TIKTOK",
              series_key: body.series_key,
              state: "collecting",
              total_duration_sec: 40,
              closes_at: "2026-12-18T10:00:00Z",
              created_at: "2026-12-16T10:00:00Z",
              updated_at: "2026-12-16T10:00:00Z",
            },
            part: makePart(2, 40_000),
            part_count: 2,
          };
        },
      },
    );

    expect(result.status).toBe("ingested");
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0].key).toBe("short-form/series/default/tiktok/vid-777.m4a");
    expect(upserted).toHaveLength(1);
    const payload = upserted[0] as Record<string, unknown>;
    expect(payload.mode).toBe("stitched_series");
    expect(payload.part_platform).toBe("TIKTOK");
    expect(payload.part_creator_handle).toBe("arabic_historian");
    expect(payload.window_hours).toBe(48);
    expect(payload.duration_ms).toBe(40_000);
    expect(payload.transcript_segments).toEqual([
      { start_ms: 0, end_ms: 12_500, text: "في هذا الجزء" },
      { start_ms: 12_500, end_ms: 40_000, text: "نتحدث عن طرق التحميص القديمة" },
    ]);
  });

  it("ingestShortFormSeriesPart returns fallback_dispatch when no part marker exists", async () => {
    const result = await ingestShortFormSeriesPart({
      tenantId: "default",
      platform: "INSTAGRAM",
      externalId: "reel-001",
      originalUrl: samplePermalink("news_room", "reel-001"),
      creatorHandle: "news_room",
      caption: "خبر عاجل حول قطاع التقنية",
    });
    expect(result).toEqual({
      status: "fallback_dispatch",
      reason: "no_series_marker",
    });
  });

  it("stitchSeriesBuffer computes cohesion when missing and marks low-cohesion (0.31) buffer expired_insufficient without FFmpeg", async () => {
    const failSpy = vi
      .spyOn(cmsClient, "failSeriesBuffer")
      .mockResolvedValue({
        buffer: {
          id: "buf-low-cohesion",
          tenant_id: "default",
          mode: "stitched_series",
          platform: "TIKTOK",
          series_key: "mixed-topics",
          state: "expired_insufficient",
          total_duration_sec: 300,
          min_pairwise_cohesion: 0.31,
          closes_at: "2026-12-18T10:00:00Z",
          created_at: "2026-12-16T10:00:00Z",
          updated_at: "2026-12-16T10:00:00Z",
        },
      });

    const buffer: ShortFormSeriesBuffer = {
      id: "buf-low-cohesion",
      tenant_id: "default",
      mode: "stitched_series",
      platform: "TIKTOK",
      creator_handle: "arabic_historian",
      series_key: "mixed-topics",
      state: "stitching",
      total_duration_sec: 301,
      min_pairwise_cohesion: null,
      closes_at: "2026-12-18T10:00:00Z",
      created_at: "2026-12-16T10:00:00Z",
      updated_at: "2026-12-16T10:00:00Z",
      parts: [makePart(1, 100_000), makePart(2, 110_000), makePart(3, 90_000)],
    };

    try {
      await expect(
        stitchSeriesBuffer(buffer, {
          minCohesion: 0.75,
          cohesionEvaluator: async () => ({
            minPairwiseCohesion: 0.31,
            meanPairwiseCohesion: 0.54,
            pairCount: 3,
            passesGate: false,
          }),
        }),
      ).rejects.toThrow(/Anti-Frankenstein cohesion gate/i);

      expect(failSpy).toHaveBeenCalledTimes(1);
      expect(failSpy).toHaveBeenCalledWith(
        "buf-low-cohesion",
        expect.objectContaining({
          tenant_id: "default",
          state: "expired_insufficient",
          min_pairwise_cohesion: 0.31,
          retryable: false,
        }),
        undefined,
        undefined,
      );
    } finally {
      failSpy.mockRestore();
    }
  });
});
