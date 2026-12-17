import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    containsRawPII,
    stripRawPIIForReaction,
    normalizeCreatorHandle,
    harvestSharedAudioPerspectives,
    harvestTikTokCommentPerspectives,
    type ReactionEmbeddingPayload,
} from '../../src/services/short-form-perspectives.js';
import {
    extractInstagramAudioReelsRaw,
    extractTikTokCommentsRaw,
    instagramAudioReelsOutputSchema,
    tiktokCommentsOutputSchema,
} from '../../src/providers/contracts/shortform.js';
import { getAdaptersForCapability } from '../../src/providers/registry.js';
import { socialNormalizer } from '../../src/normalizers/social.normalizer.js';
import { cmsClient } from '../../src/cms/client.js';
import * as capabilityRouter from '../../src/providers/capability-router.js';
import * as shortFormRouter from '../../src/services/short-form-router.js';
import { instagramFetcher } from '../../src/fetchers/instagram.fetcher.js';
import type { CreateContentItemRequest, StoryPerspectivesPolicy } from '../../src/cms/types.js';

const TEST_IG_REEL_URL = ['https:', '', 'www.instagram.com', 'reel', 'abc123'].join('/');
const TEST_TT_VIDEO_URL = ['https:', '', 'www.tiktok.com', '@news', 'video', '778899'].join('/');
const TEST_EXTERNAL_LINK = ['https:', '', 'example.com', 'leak'].join('/');

function makePolicy(overrides: Partial<StoryPerspectivesPolicy> = {}): StoryPerspectivesPolicy {
    return {
        tenant_id: 'default',
        enabled: true,
        max_reactions_per_story: 5,
        max_per_creator_per_story: 1,
        min_cosine_attach: 0.72,
        allow_standalone_story: false,
        ...overrides,
    };
}

describe('Plan 04 — short-form perspectives & shared-audio layer', () => {
    it('registers instagram.audio_reels and tiktok.comments adapters in registry', () => {
        const igAdapters = getAdaptersForCapability('instagram.audio_reels');
        expect(igAdapters.map((a) => a.id)).toContain('monid:scrapecreators:/instagram/audio-reels');

        const ttAdapters = getAdaptersForCapability('tiktok.comments');
        expect(ttAdapters.map((a) => a.id)).toEqual([
            'monid:sft:/free/tiktok/comments',
            'monid:anyapi:/tiktok.video_comments',
        ]);
    });

    it('extracts and validates instagram.audio_reels and tiktok.comments payloads', () => {
        const igParsed = instagramAudioReelsOutputSchema.parse(
            extractInstagramAudioReelsRaw({
                data: {
                    items: [
                        {
                            media: {
                                pk: 'r1',
                                permalink: TEST_IG_REEL_URL,
                                caption: 'Central bank rate cut reaction',
                                owner: { username: '@econ_watch', full_name: 'Econ Watch' },
                                audio_id: 'aud_42',
                                like_count: 450,
                                comment_count: 18,
                                play_count: 12000,
                            },
                        },
                    ],
                },
            }),
        );
        expect(igParsed.reels).toHaveLength(1);
        expect(igParsed.reels[0]?.id).toBe('r1');
        expect(igParsed.reels[0]?.shared_audio_id).toBe('aud_42');
        expect(igParsed.reels[0]?.author_handle).toBe('@econ_watch');

        const ttParsed = tiktokCommentsOutputSchema.parse(
            extractTikTokCommentsRaw({
                output: {
                    comments: [
                        {
                            cid: 'c1',
                            text: 'Housing affordability is still the main bottleneck here.',
                            digg_count: 89,
                            user: { unique_id: 'urban_analyst', nickname: 'Urban Analyst' },
                        },
                    ],
                },
            }),
        );
        expect(ttParsed.comments).toHaveLength(1);
        expect(ttParsed.comments[0]?.author_handle).toBe('urban_analyst');
        expect(ttParsed.comments[0]?.likes).toBe(89);
    });

    it('detects and strips raw PII (email, phone, URL, @handle, u/user)', () => {
        const dirty = `Contact analyst@corp.io or +966 55 123 4567 and see ${TEST_EXTERNAL_LINK} cc @jane_doe u/mod_user about the budget shift`;
        expect(containsRawPII(dirty)).toBe(true);

        const cleaned = stripRawPIIForReaction(dirty);
        expect(containsRawPII(cleaned)).toBe(false);
        expect(cleaned).toContain('about the budget shift');
        expect(cleaned).not.toContain('analyst@corp.io');
        expect(cleaned).not.toContain('jane_doe');
        expect(cleaned).not.toContain('mod_user');
    });

    it('normalizes creator handles consistently', () => {
        expect(normalizeCreatorHandle('  @Macro_Desk ')).toBe('macro_desk');
        expect(normalizeCreatorHandle(null)).toBe('');
    });

    it('enforces kill-switch, anti-astroturf per-creator cap, story cap, and PII stripping on shared-audio harvest', async () => {
        const submitted: CreateContentItemRequest[] = [];
        const createContentItem = vi.fn(async (req: CreateContentItemRequest) => {
            submitted.push(req);
            return {
                id: `item_${submitted.length}`,
                tenant_id: 'default',
                status: 'PENDING' as const,
                created: true,
                created_at: new Date().toISOString(),
                processing_generation: 1,
                disposition: 'created' as const,
                required_stages: [],
                active_stages: [],
                delivery_mode: 'durable_required' as const,
            };
        });

        // 1. Kill-switch off -> no provider call or CMS ingest
        const invokeDisabled = vi.fn();
        const offResult = await harvestSharedAudioPerspectives({
            audioId: 'aud_99',
            sourceName: 'Instagram Audio',
            deps: {
                getPolicy: async () => makePolicy({ enabled: false }),
                invokeAudioReels: invokeDisabled,
                createContentItem,
            },
        });
        expect(offResult.enabled).toBe(false);
        expect(invokeDisabled).not.toHaveBeenCalled();
        expect(createContentItem).not.toHaveBeenCalled();

        // 2. Active policy with max_per_creator = 1, max_reactions_per_story = 2
        const onResult = await harvestSharedAudioPerspectives({
            audioId: 'aud_99',
            sourceName: 'Instagram Audio',
            deps: {
                getPolicy: async () =>
                    makePolicy({ enabled: true, max_per_creator_per_story: 1, max_reactions_per_story: 2 }),
                invokeAudioReels: async () => ({
                    capability: 'instagram.audio_reels',
                    tier_used: 2,
                    adapter_id: 'monid:scrapecreators:/instagram/audio-reels',
                    status: 'ok',
                    provider_http_status: 200,
                    latency_ms: 40,
                    cached: false,
                    usage_model_kind: 'PER_CALL',
                    settled_cost_usd: '0.00188',
                    settled_zero_reason: null,
                    retriable: false,
                    result_count: 4,
                    payload: {
                        reels: [
                            // Same creator twice: higher likes (500) must win over lower likes (50)
                            {
                                id: 'r_low',
                                url: TEST_IG_REEL_URL,
                                caption: 'Low engagement duplicate from same creator on tariff shock',
                                author_handle: '@MacroCreator',
                                author_name: 'Macro Creator',
                                shared_audio_id: 'aud_99',
                                likes: 400,
                                comments: 1,
                                views: 500,
                            },
                            {
                                id: 'r_high',
                                url: TEST_IG_REEL_URL,
                                caption: `Top breakdown of tariff shock cc @someone ${TEST_EXTERNAL_LINK}`,
                                author_handle: 'macrocreator',
                                author_name: 'Macro Creator',
                                shared_audio_id: 'aud_99',
                                likes: 500,
                                comments: 20,
                                views: 10000,
                            },
                            {
                                id: 'r_second',
                                url: TEST_IG_REEL_URL,
                                caption: 'Independent logistics perspective on port delays this quarter',
                                author_handle: '@supply_chain',
                                author_name: 'Supply Chain',
                                shared_audio_id: 'aud_99',
                                likes: 300,
                                comments: 10,
                                views: 4000,
                            },
                            {
                                id: 'r_third_capped',
                                url: TEST_IG_REEL_URL,
                                caption: 'Third creator perspective that exceeds the story cap of two',
                                author_handle: '@third_voice',
                                author_name: 'Third Voice',
                                shared_audio_id: 'aud_99',
                                likes: 100,
                                comments: 5,
                                views: 1000,
                            },
                        ],
                    },
                }),
                createContentItem,
            },
        });

        expect(onResult.submitted).toBe(2);
        expect(onResult.skipped_creator_cap).toBe(1);
        expect(onResult.skipped_story_cap).toBe(1);
        expect(submitted).toHaveLength(2);
        expect(submitted[0]?.format).toBe('REACTION');
        expect(submitted[0]?.shared_audio_id).toBe('aud_99');
        expect(containsRawPII(submitted[0]?.body_text ?? '')).toBe(false);
        expect(submitted[0]?.idempotency_key).toContain('r_high');
    });

    it('harvests TikTok comments as PII-clean REACTION items respecting caps', async () => {
        const submitted: CreateContentItemRequest[] = [];
        const result = await harvestTikTokCommentPerspectives({
            videoUrl: TEST_TT_VIDEO_URL,
            videoId: '778899',
            sourceName: 'TikTok Comments',
            sharedAudioId: 'aud_tt_1',
            deps: {
                getPolicy: async () => makePolicy({ max_per_creator_per_story: 1, max_reactions_per_story: 3 }),
                invokeTikTokComments: async () => ({
                    capability: 'tiktok.comments',
                    tier_used: 1,
                    adapter_id: 'monid:sft:/free/tiktok/comments',
                    status: 'ok',
                    provider_http_status: 200,
                    latency_ms: 25,
                    cached: false,
                    usage_model_kind: 'FREE',
                    settled_cost_usd: '0',
                    settled_zero_reason: 'FREE_TIER',
                    retriable: false,
                    result_count: 2,
                    payload: {
                        comments: [
                            {
                                id: 'c_pii_only',
                                author_handle: '@bot',
                                author_name: 'Bot',
                                text: 'ping@spam.io',
                                likes: 500,
                            },
                            {
                                id: 'c_good',
                                author_handle: '@energy_observer',
                                author_name: 'Energy Observer',
                                text: 'Grid storage investment is finally catching up with solar output.',
                                likes: 120,
                            },
                        ],
                    },
                }),
                createContentItem: async (req) => {
                    submitted.push(req);
                    return {
                        id: 'tt_item_1',
                        tenant_id: 'default',
                        status: 'PENDING' as const,
                        created: true,
                        created_at: new Date().toISOString(),
                        processing_generation: 1,
                        disposition: 'created' as const,
                        required_stages: [],
                        active_stages: [],
                        delivery_mode: 'durable_required' as const,
                    };
                },
            },
        });

        expect(result.submitted).toBe(1);
        expect(result.skipped_empty_after_pii_strip).toBe(1);
        expect(submitted[0]?.type).toBe('NEWS');
        expect(submitted[0]?.format).toBe('REACTION');
        expect(submitted[0]?.shared_audio_id).toBe('aud_tt_1');
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('fails closed with zero provider calls when CMS policy lookup throws', async () => {
        const invokeAudioReels = vi.fn();
        const createContentItem = vi.fn();
        const summary = await harvestSharedAudioPerspectives({
            audioId: 'aud_fail_closed',
            sourceName: 'Instagram Audio',
            deps: {
                getPolicy: async () => {
                    throw new Error('CMS unreachable');
                },
                invokeAudioReels,
                createContentItem,
            },
        });
        expect(summary.enabled).toBe(false);
        expect(summary.submitted).toBe(0);
        expect(invokeAudioReels).not.toHaveBeenCalled();
        expect(createContentItem).not.toHaveBeenCalled();
    });

    it('strips Arabic @mentions from reaction text', () => {
        const arabicDirty = 'تعليق مهم حول أسعار الفائدة مع @خالد_تقنية اليوم';
        expect(containsRawPII(arabicDirty)).toBe(true);
        const cleaned = stripRawPIIForReaction(arabicDirty);
        expect(containsRawPII(cleaned)).toBe(false);
        expect(cleaned).not.toContain('خالد_تقنية');
        expect(cleaned).toContain('أسعار الفائدة');
    });

    it('enqueues text embedding when CMS returns legacy/compatibility delivery mode', async () => {
        const enqueued: ReactionEmbeddingPayload[] = [];
        const result = await harvestSharedAudioPerspectives({
            audioId: 'aud_embed_1',
            sourceName: 'Instagram Audio',
            deps: {
                getPolicy: async () => makePolicy({ enabled: true }),
                invokeAudioReels: async () => ({
                    capability: 'instagram.audio_reels',
                    tier_used: 2,
                    adapter_id: 'monid:scrapecreators:/instagram/audio-reels',
                    status: 'ok',
                    provider_http_status: 200,
                    latency_ms: 20,
                    cached: false,
                    usage_model_kind: 'PER_CALL',
                    settled_cost_usd: '0.00188',
                    settled_zero_reason: null,
                    retriable: false,
                    result_count: 1,
                    payload: {
                        reels: [
                            {
                                id: 'r_embed',
                                url: TEST_IG_REEL_URL,
                                caption: 'Clear market commentary on regional infrastructure spending',
                                author_handle: '@infra_desk',
                                author_name: 'Infra Desk',
                                shared_audio_id: 'aud_embed_1',
                                likes: 80,
                                comments: 4,
                                views: 1000,
                            },
                        ],
                    },
                }),
                createContentItem: async () => ({
                    id: 'reaction_uuid_1',
                    tenant_id: 'default',
                    status: 'PENDING' as const,
                    created: true,
                    created_at: new Date().toISOString(),
                    processing_generation: 1,
                    disposition: 'created' as const,
                    required_stages: ['news_text_embedding'],
                    active_stages: [],
                    next_required_stages: ['news_text_embedding'],
                    delivery_mode: 'legacy' as const,
                }),
                enqueueEmbedding: async (payload) => {
                    enqueued.push(payload);
                },
            },
        });
        expect(result.submitted).toBe(1);
        expect(enqueued).toHaveLength(1);
        expect(enqueued[0]?.contentItemId).toBe('reaction_uuid_1');
        expect(enqueued[0]?.tenantId).toBe('default');
    });

    it('forwards shared_audio_id through socialNormalizer and makes zero Monid perspective calls when disabled in fetcher', async () => {
        vi.spyOn(cmsClient, 'getShortFormPolicy').mockResolvedValue({
            tenant_id: 'default',
            enabled: true,
            min_transcript_words_news: 10,
            min_speech_wpm_pods: 1,
            max_daily_posts_per_source: 5,
            rehost_cover_images: false,
            enable_dispatch_companion_audio: false,
            max_companion_audio_sec: 180,
            enable_carousel_ocr: false,
            min_carousel_ocr_confidence: 0.55,
            min_carousel_word_count: 25,
            max_carousel_slides: 12,
        });
        vi.spyOn(cmsClient, 'getStoryPerspectivesPolicy').mockResolvedValue(makePolicy({ enabled: false }));
        vi.spyOn(shortFormRouter, 'routeShortFormItem').mockResolvedValue({
            routeClass: 'long_spoken_pod',
            drop: false,
            confidence: 0.95,
            decidedBy: 'rule',
            reasons: ['test'],
        });
        const execSpy = vi.spyOn(capabilityRouter, 'executeCapability').mockImplementation(async (req) => {
            if (req.capability === 'instagram.reels') {
                return {
                    capability: 'instagram.reels',
                    tier_used: 1,
                    adapter_id: 'mock:ig',
                    status: 'ok',
                    provider_http_status: 200,
                    latency_ms: 10,
                    cached: false,
                    usage_model_kind: 'FREE',
                    settled_cost_usd: '0',
                    settled_zero_reason: 'FREE_TIER',
                    retriable: false,
                    result_count: 1,
                    payload: {
                        reels: [
                            {
                                id: 'reel_shared_1',
                                url: TEST_IG_REEL_URL,
                                caption: 'Long form analysis on regional logistics and port expansion.',
                                author_handle: 'logistics_daily',
                                author_name: 'Logistics Daily',
                                duration_sec: 320,
                                post_kind: 'reel',
                                shared_audio_id: 'aud_shared_77',
                                transcript_text: 'A detailed breakdown of port expansion and regional logistics corridors across the Gulf for traders and investors.',
                                language: 'en',
                                slide_image_urls: [],
                                views: 5000,
                                likes: 200,
                                comments: 15,
                            },
                        ],
                    },
                } as unknown as Awaited<ReturnType<typeof capabilityRouter.executeCapability>>;
            }
            throw new Error(`Unexpected capability call: ${req.capability}`);
        });

        const fetched = await instagramFetcher.fetch({
            id: 'src_ig_1',
            name: 'Logistics Daily',
            sourceType: 'INSTAGRAM',
            url: ['https:', '', 'www.instagram.com', 'logistics_daily'].join('/'),
            settings: { tenant_id: 'default', normalization_mode: 'long_pods_only' },
        });

        expect(fetched.items).toHaveLength(1);
        expect(fetched.items[0]?.metadata.sharedAudioId).toBe('aud_shared_77');
        const audioReelsCalls = execSpy.mock.calls.filter((c) => c[0].capability === 'instagram.audio_reels');
        expect(audioReelsCalls).toHaveLength(0);

        const normalized = socialNormalizer.normalize(fetched.items[0]!);
        expect(normalized.sharedAudioId).toBe('aud_shared_77');
    });
});
