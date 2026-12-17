import { describe, expect, it, vi } from 'vitest';
import { isAllowedShortFormUrl } from '../../src/media/downloader.js';
import {
    buildClipAlignWindows,
    isEligibleForLongFormDirectPod,
    mergeClipAnchorsIntoCommentAnchors,
    processPodcastClipPointer,
} from '../../src/services/short-form-clip-radar.js';
import type { ShortFormClipAnchor } from '../../src/cms/types.js';
import type { NormalizedCommentAnchor } from '../../src/services/comment-anchors.js';

const buildUrl = (parts: string[], path: string) =>
    ['https:', '', parts.join('.'), path].join('/');

describe('Plan 05 — Part A: Direct Long-Form Pods Gate & Short-Form URL Allowlist', () => {
    it('strictly rejects a 269s TikTok/IG item from direct Pods admission', () => {
        const res = isEligibleForLongFormDirectPod({
            durationSec: 269,
            transcriptText: Array.from({ length: 450 }, () => 'كلمة').join(' '),
            minSpeechWpmPods: 70,
        });
        expect(res.eligible).toBe(false);
        expect(res.reason).toBe('duration_below_pods_270s_floor');
    });

    it('strictly rejects items above the 2400s Pods ceiling', () => {
        const res = isEligibleForLongFormDirectPod({
            durationSec: 2401,
            transcriptText: Array.from({ length: 3000 }, () => 'word').join(' '),
            minSpeechWpmPods: 70,
        });
        expect(res.eligible).toBe(false);
        expect(res.reason).toBe('duration_above_pods_2400s_ceiling');
    });

    it('admits a 320s audio-first spoken TikTok talk passing >= 70 WPM', () => {
        const res = isEligibleForLongFormDirectPod({
            durationSec: 320,
            transcriptText: Array.from({ length: 420 }, () => 'تحليل').join(' '),
            minSpeechWpmPods: 70,
        });
        expect(res.eligible).toBe(true);
        expect(res.wordsPerMin).toBeGreaterThanOrEqual(70);
    });

    it('admits a 600s item when mediaSuitability is audio_first_talking_head', () => {
        const res = isEligibleForLongFormDirectPod({
            durationSec: 600,
            transcriptText: 'short caption only',
            mediaSuitability: 'audio_first_talking_head',
            minSpeechWpmPods: 70,
        });
        expect(res.eligible).toBe(true);
        expect(res.reason).toBe('audio_first_suitability:audio_first_talking_head');
    });

    it('rejects a 400s music/low-speech item with WPM below threshold and no audio_first suitability', () => {
        const res = isEligibleForLongFormDirectPod({
            durationSec: 400,
            transcriptText: 'music ambient background sound',
            minSpeechWpmPods: 70,
        });
        expect(res.eligible).toBe(false);
        expect(res.reason).toBe('speech_wpm_below_pods_threshold');
    });

    it('enforces explicit TikTok & Instagram host allowlist in isAllowedShortFormUrl', () => {
        const ttMain = buildUrl(['www', 'tiktok', 'com'], '@creator/video/123');
        const ttShort = buildUrl(['vm', 'tiktok', 'com'], 'ZM123456/');
        const igMain = buildUrl(['www', 'instagram', 'com'], 'reel/ABC123/');
        const badCdn = buildUrl(['v16', 'tiktokcdn-us', 'com'], 'video.mp4');
        const evilHost = buildUrl(['evil-tiktok', 'com'], 'video/1');

        expect(isAllowedShortFormUrl(ttMain, 'TIKTOK')).toBe(true);
        expect(isAllowedShortFormUrl(ttShort, 'TIKTOK')).toBe(true);
        expect(isAllowedShortFormUrl(igMain, 'INSTAGRAM')).toBe(true);
        expect(isAllowedShortFormUrl(igMain, 'TIKTOK')).toBe(false);
        expect(isAllowedShortFormUrl(ttMain, 'INSTAGRAM')).toBe(false);
        expect(isAllowedShortFormUrl(badCdn, 'TIKTOK')).toBe(false);
        expect(isAllowedShortFormUrl(evilHost, 'TIKTOK')).toBe(false);
    });
});

describe('Plan 05 — Part B: Viral Clip -> Full-Episode Hook Radar', () => {
    it('persists verified clip anchor when parent matches and confidence >= 0.78', async () => {
        const ytChannelUrl = buildUrl(['www', 'youtube', 'com'], 'channel/UC1234567890123456789012');
        const clipUrl = buildUrl(['www', 'tiktok', 'com'], '@podcastclips/video/999');
        const upsertClipAnchor = vi.fn().mockResolvedValue({
            anchor: { id: 'anchor-1' },
            clip_anchor_boost_score: 0.42,
        });

        const outcome = await processPodcastClipPointer(
            {
                tenantId: 'default',
                platform: 'TIKTOK',
                externalId: 'tt-clip-999',
                clipUrl,
                creatorHandle: 'podcastclips',
                caption: `مقطع رائع من الحلقة الكاملة ${ytChannelUrl}`,
                transcriptText:
                    'السوق العقاري في الرياض يشهد تحولا هيكليا كبيرا بسبب مشاريع البنية التحتية والنقل العام',
                views: 2_900_000,
                likes: 180_000,
            },
            {
                listContentItems: vi.fn().mockResolvedValue({
                    data: [
                        {
                            id: 'parent-ep-1',
                            tenant_id: 'default',
                            type: 'VIDEO',
                            source: 'YOUTUBE',
                            status: 'READY',
                            original_url: ytChannelUrl,
                            metadata: { channelId: 'UC1234567890123456789012' },
                        },
                    ],
                    total: 1,
                    page: 1,
                    limit: 25,
                }),
                getAtomizationInput: vi.fn().mockResolvedValue({
                    item: { id: 'parent-ep-1', tenant_id: 'default' },
                    segments: [
                        { start: 0, end: 45, text: 'مقدمة الحلقة والترحيب بالضيف' },
                        {
                            start: 600,
                            end: 650,
                            text: 'السوق العقاري في الرياض يشهد تحولا هيكليا كبيرا بسبب مشاريع البنية التحتية والنقل العام',
                        },
                    ],
                } as never),
                alignClipAnchor: vi.fn().mockResolvedValue({
                    matched: true,
                    matched_start_ms: 600_000,
                    matched_end_ms: 650_000,
                    match_confidence: 0.91,
                    matched_window_index: 1,
                    dense_cosine: 0.93,
                    lexical_overlap: 0.87,
                }),
                upsertClipAnchor,
                postSourceSuggestions: vi.fn(),
            },
        );

        expect(outcome.status).toBe('anchored');
        if (outcome.status === 'anchored') {
            expect(outcome.parentContentItemId).toBe('parent-ep-1');
            expect(outcome.matchedStartMs).toBe(600_000);
            expect(outcome.matchConfidence).toBe(0.91);
        }
        expect(upsertClipAnchor).toHaveBeenCalledTimes(1);
    });

    it('discards weak alignment below 0.78 without writing to CMS', async () => {
        const ytChannelUrl = buildUrl(['www', 'youtube', 'com'], 'channel/UC1234567890123456789012');
        const clipUrl = buildUrl(['www', 'tiktok', 'com'], '@podcastclips/video/888');
        const upsertClipAnchor = vi.fn();

        const outcome = await processPodcastClipPointer(
            {
                tenantId: 'default',
                platform: 'TIKTOK',
                externalId: 'tt-clip-888',
                clipUrl,
                caption: `مقطع ${ytChannelUrl}`,
                transcriptText: 'كلام مختلف تماما عن الحلقة الأصلية ولا يتطابق مع النص',
                views: 50_000,
            },
            {
                listContentItems: vi.fn().mockResolvedValue({
                    data: [
                        {
                            id: 'parent-ep-1',
                            tenant_id: 'default',
                            type: 'VIDEO',
                            source: 'YOUTUBE',
                            status: 'READY',
                            original_url: ytChannelUrl,
                            metadata: { channelId: 'UC1234567890123456789012' },
                        },
                    ],
                    total: 1,
                    page: 1,
                    limit: 25,
                }),
                getAtomizationInput: vi.fn().mockResolvedValue({
                    item: { id: 'parent-ep-1', tenant_id: 'default' },
                    segments: [{ start: 0, end: 60, text: 'حديث عن صناعة القهوة المختصة في المملكة' }],
                } as never),
                alignClipAnchor: vi.fn().mockResolvedValue({
                    matched: false,
                    matched_start_ms: null,
                    matched_end_ms: null,
                    match_confidence: 0.41,
                    matched_window_index: null,
                    dense_cosine: 0.5,
                    lexical_overlap: 0.24,
                }),
                upsertClipAnchor,
                postSourceSuggestions: vi.fn(),
            },
        );

        expect(outcome.status).toBe('below_threshold');
        expect(upsertClipAnchor).not.toHaveBeenCalled();
    });

    it('matches a realistic youtube.com/watch?v=... episode via source_feed_url and source_name', async () => {
        const ytChannelId = 'UC7777777777777777777777';
        const ytChannelUrl = buildUrl(['www', 'youtube', 'com'], `channel/${ytChannelId}`);
        const ytWatchUrl = buildUrl(['www', 'youtube', 'com'], 'watch?v=dQw4w9WgXcQ');
        const clipUrl = buildUrl(['www', 'tiktok', 'com'], '@finjanclips/video/777');
        const upsertClipAnchor = vi.fn().mockResolvedValue({
            anchor: { id: 'anchor-watch-1' },
            clip_anchor_boost_score: 0.55,
        });

        const outcome = await processPodcastClipPointer(
            {
                tenantId: 'default',
                platform: 'TIKTOK',
                externalId: 'tt-clip-777',
                clipUrl,
                creatorHandle: 'finjanclips',
                caption: `مقطع من بودكاست فنجان ${ytChannelUrl}`,
                transcriptText:
                    'السوق السعودي يشهد تحولا تاريخيا في البنية التحتية السحابية ومراكز البيانات والمدفوعات الفورية',
                views: 1_500_000,
                likes: 95_000,
            },
            {
                listContentItems: vi.fn().mockResolvedValue({
                    data: [
                        {
                            id: 'parent-watch-ep-1',
                            tenant_id: 'default',
                            type: 'VIDEO',
                            source: 'YOUTUBE',
                            status: 'READY',
                            source_name: 'بودكاست فنجان',
                            source_feed_url: `https://www.youtube.com/feeds/videos.xml?channel_id=${ytChannelId}`,
                            original_url: ytWatchUrl,
                            metadata: {},
                        },
                    ],
                    total: 1,
                    page: 1,
                    limit: 25,
                }),
                getAtomizationInput: vi.fn().mockResolvedValue({
                    item: { id: 'parent-watch-ep-1', tenant_id: 'default' },
                    segments: [
                        {
                            start: 300,
                            end: 350,
                            text: 'السوق السعودي يشهد تحولا تاريخيا في البنية التحتية السحابية ومراكز البيانات والمدفوعات الفورية',
                        },
                    ],
                } as never),
                alignClipAnchor: vi.fn().mockResolvedValue({
                    matched: true,
                    matched_start_ms: 300_000,
                    matched_end_ms: 350_000,
                    match_confidence: 0.94,
                    matched_window_index: 0,
                    dense_cosine: 0.95,
                    lexical_overlap: 0.92,
                }),
                upsertClipAnchor,
                postSourceSuggestions: vi.fn(),
            },
        );

        expect(outcome.status).toBe('anchored');
        if (outcome.status === 'anchored') {
            expect(outcome.parentContentItemId).toBe('parent-watch-ep-1');
            expect(outcome.matchedStartMs).toBe(300_000);
        }
        expect(upsertClipAnchor).toHaveBeenCalledTimes(1);
    });

    it('feeds unresolved parent show into SourceSuggestion with canonical CMS candidate fields', async () => {
        const ytChannelUrl = buildUrl(['www', 'youtube', 'com'], 'channel/UC9999999999999999999999');
        const clipUrl = buildUrl(['www', 'instagram', 'com'], 'reel/XYZ999/');
        const postSourceSuggestions = vi.fn().mockResolvedValue({ upserted: 1, skipped: 0 });

        const outcome = await processPodcastClipPointer(
            {
                tenantId: 'default',
                platform: 'INSTAGRAM',
                externalId: 'ig-reel-999',
                clipUrl,
                creatorHandle: '@newshow',
                caption: `شاهد الحلقة الكاملة على ${ytChannelUrl}`,
                transcriptText: 'هذا حوار مهم جدا حول مستقبل الذكاء الاصطناعي في الشرق الأوسط والعالم العربي',
                views: 1_200_000,
            },
            {
                listContentItems: vi.fn().mockResolvedValue({ data: [], total: 0, page: 1, limit: 25 }),
                postSourceSuggestions,
            },
        );

        expect(outcome.status).toBe('unresolved_parent_episode');
        if (outcome.status === 'unresolved_parent_episode') {
            expect(outcome.suggestedSourceKey).toBe('yt:UC9999999999999999999999');
        }
        expect(postSourceSuggestions).toHaveBeenCalledTimes(1);
        const callArg = postSourceSuggestions.mock.calls[0]?.[0] as {
            tenantId: string;
            candidates: Array<Record<string, unknown>>;
        };
        expect(callArg.tenantId).toBe('default');
        expect(callArg.candidates).toHaveLength(1);
        const cand = callArg.candidates[0]!;
        expect(cand.name).toBe('newshow');
        expect(cand.type).toBe('YOUTUBE');
        expect(cand.feed_url).toBe(ytChannelUrl);
        expect(cand.canonical_key).toBe('yt:UC9999999999999999999999');
        expect(typeof cand.confidence).toBe('number');
        expect(cand.confidence as number).toBeGreaterThanOrEqual(0.8);
        expect(Array.isArray(cand.sample_items)).toBe(true);
        expect(cand.discovered_via).toBe('short_form_clip_radar');
        const prov = cand.bridge_provenance as Record<string, unknown>;
        expect(prov.bridge_source_platform).toBe('instagram');
        expect(prov.resolved_parent_key).toBe('yt:UC9999999999999999999999');
    });

    it('merges viral clip anchors with YouTube comment anchors within the 15-anchor cap', () => {
        const ytComments: NormalizedCommentAnchor[] = Array.from({ length: 14 }, (_, idx) => ({
            timestamp_ms: (idx + 1) * 120_000,
            like_weight: 50 + idx,
            cluster_count: 1,
            excerpt_clean: `YT comment ${idx}`,
        }));

        const clipAnchors: ShortFormClipAnchor[] = [
            {
                id: 'a1',
                tenant_id: 'default',
                parent_content_item_id: 'p1',
                clip_platform: 'TIKTOK',
                clip_external_id: 'c1',
                clip_url: buildUrl(['www', 'tiktok', 'com'], '@finjan/video/1'),
                clip_creator_handle: 'finjan',
                clip_views: 2_900_000,
                clip_likes: 200_000,
                matched_start_ms: 420_000,
                matched_end_ms: 480_000,
                match_confidence: 0.92,
                created_at: new Date().toISOString(),
            },
            {
                id: 'a2-weak',
                tenant_id: 'default',
                parent_content_item_id: 'p1',
                clip_platform: 'INSTAGRAM',
                clip_external_id: 'c2',
                clip_url: buildUrl(['www', 'instagram', 'com'], 'reel/2/'),
                clip_creator_handle: 'weak',
                clip_views: 5_000_000,
                clip_likes: 300_000,
                matched_start_ms: 900_000,
                matched_end_ms: 960_000,
                match_confidence: 0.71, // below 0.78 -> must be excluded
                created_at: new Date().toISOString(),
            },
            {
                id: 'a3',
                tenant_id: 'default',
                parent_content_item_id: 'p1',
                clip_platform: 'INSTAGRAM',
                clip_external_id: 'c3',
                clip_url: buildUrl(['www', 'instagram', 'com'], 'reel/3/'),
                clip_creator_handle: 'thmanyah',
                clip_views: 850_000,
                clip_likes: 60_000,
                matched_start_ms: 1_500_000,
                matched_end_ms: 1_560_000,
                match_confidence: 0.86,
                created_at: new Date().toISOString(),
            },
        ];

        const merged = mergeClipAnchorsIntoCommentAnchors(ytComments, clipAnchors, 15);
        expect(merged.length).toBeLessThanOrEqual(15);
        // Highest-view valid viral clip anchor is prioritized first
        expect(merged[0]?.timestamp_ms).toBe(420_000);
        expect(merged[0]?.excerpt_clean).toContain('Viral clip anchor (TIKTOK @finjan');
        expect(merged[1]?.timestamp_ms).toBe(1_500_000);
        // Weak clip anchor (0.71 < 0.78) must never be injected
        expect(merged.some((m) => m.timestamp_ms === 900_000)).toBe(false);
    });

    it('builds bounded sliding transcript windows for clip alignment', () => {
        const segments = Array.from({ length: 10 }, (_, idx) => ({
            start: idx * 30,
            end: (idx + 1) * 30,
            text: `segment ${idx}`,
        }));
        const windows = buildClipAlignWindows(segments, 60, 30, 400);
        expect(windows.length).toBeGreaterThan(0);
        expect(windows[0]?.start_sec).toBe(0);
        expect(windows[0]?.text).toContain('segment 0');
        expect(windows[0]?.text).toContain('segment 1');
    });
});
