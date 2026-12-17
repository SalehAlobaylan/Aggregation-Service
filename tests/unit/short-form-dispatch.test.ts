import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockExecuteCapability = vi.hoisted(() => vi.fn());
const mockRehostShortFormImage = vi.hoisted(() => vi.fn());
const mockSynthesizeDispatch = vi.hoisted(() => vi.fn());

vi.mock('../../src/providers/index.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/providers/index.js')>();
    return {
        ...actual,
        executeCapability: mockExecuteCapability,
    };
});

vi.mock('../../src/services/short-form-rehost.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/services/short-form-rehost.js')>();
    return {
        ...actual,
        rehostShortFormImage: mockRehostShortFormImage,
    };
});

vi.mock('../../src/ai/enrichment-client.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/ai/enrichment-client.js')>();
    return {
        ...actual,
        synthesizeShortFormDispatchViaEnrichment: mockSynthesizeDispatch,
    };
});
import { cmsClient } from '../../src/cms/client.js';
import { instagramFetcher } from '../../src/fetchers/instagram.fetcher.js';
import { tiktokFetcher } from '../../src/fetchers/tiktok.fetcher.js';
import { socialNormalizer } from '../../src/normalizers/social.normalizer.js';
import { synthesizeSpokenDispatch } from '../../src/services/short-form-dispatch.js';
import type { ShortFormPolicy } from '../../src/services/short-form-router.js';

const BASE_POLICY: ShortFormPolicy = {
    tenant_id: 'default',
    enabled: true,
    min_transcript_words_news: 35,
    min_speech_wpm_pods: 70,
    max_daily_posts_per_source: 25,
    rehost_cover_images: true,
    enable_dispatch_companion_audio: true,
    max_companion_audio_sec: 180,
};

function sampleUrl(host: string, path: string): string {
    return ['https:', '', host, path].join('/');
}

describe('synthesizeSpokenDispatch', () => {
    it('synthesizes a DISPATCH with verified pull quote, is_verbatim_transcript=false, and companion audio', async () => {
        const videoUrl = sampleUrl('tiktok.example', '@arabic_econ/video/101');
        const audioUrl = sampleUrl('s3.wahb.internal', 'shortform/default/tiktok/101/companion.m4a');

        const synthesize = vi.fn().mockResolvedValue({
            language: 'ar',
            headline: 'البنك المركزي يثبت أسعار الفائدة عند 5%',
            summary_bullets: ['تثبيت الفائدة عند 5%', 'دعم مباشر لقطاع التمويل العقاري'],
            body_paragraphs: ['أعلن البنك المركزي اليوم تثبيت أسعار الفائدة.'],
            verbatim_pull_quote: 'تثبيت أسعار الفائدة عند خمسة بالمية',
            quote_verified: true,
            entities: ['البنك المركزي السعودي'],
            is_breaking_announcement: false,
            model_provenance: { provider: 'deepseek', model: 'deepseek-chat', cached: false },
        });
        const extractCompanionAudio = vi.fn().mockResolvedValue({
            url: audioUrl,
            durationSec: 78,
        });

        const result = await synthesizeSpokenDispatch(
            {
                tenantId: 'default',
                platform: 'TIKTOK',
                externalId: '101',
                originalUrl: videoUrl,
                creatorHandle: '@arabic_econ',
                creatorDisplayName: 'الاقتصاد اليوم',
                transcriptText: 'أعلن البنك المركزي اليوم تثبيت أسعار الفائدة عند خمسة بالمية لدعم القطاع العقاري.',
                caption: 'تحديث الفائدة',
                durationSec: 78,
                isVerifiedOfficial: true,
            },
            BASE_POLICY,
            { synthesize, extractCompanionAudio },
        );

        expect(result.status).toBe('synthesized');
        if (result.status !== 'synthesized') return;
        expect(result.title).toBe('البنك المركزي يثبت أسعار الفائدة عند 5%');
        expect(result.sourceProvenance.is_verbatim_transcript).toBe(false);
        expect(result.sourceProvenance.is_verified_official).toBe(true);
        expect(result.sourceProvenance.quote_verified).toBe(true);
        expect(result.sourceProvenance.verbatim_pull_quote).toBe('تثبيت أسعار الفائدة عند خمسة بالمية');
        expect(result.companionAudioUrl).toBe(audioUrl);
        expect(result.companionAudioDurationSec).toBe(78);
    });

    it('skips when transcript is empty and caption has fewer than 40 meaningful words', async () => {
        const synthesize = vi.fn();
        const result = await synthesizeSpokenDispatch(
            {
                tenantId: 'default',
                platform: 'INSTAGRAM',
                externalId: '202',
                originalUrl: sampleUrl('instagram.example', 'reel/202'),
                creatorHandle: 'short_caption',
                transcriptText: '',
                caption: 'Short update without enough words for a news dispatch.',
            },
            BASE_POLICY,
            { synthesize, extractCompanionAudio: vi.fn() },
        );

        expect(result.status).toBe('skipped');
        expect(synthesize).not.toHaveBeenCalled();
    });

    it('synthesizes from caption alone when caption has >= 40 meaningful words', async () => {
        const longCaption = Array.from({ length: 45 }, (_, i) => `word${i + 1}`).join(' ');
        const synthesize = vi.fn().mockResolvedValue({
            language: 'en',
            headline: 'Official announcement from caption',
            summary_bullets: ['Key announcement detail'],
            body_paragraphs: ['The ministry released a detailed official statement in the post caption.'],
            verbatim_pull_quote: null,
            quote_verified: false,
            entities: ['Ministry'],
            is_breaking_announcement: true,
            model_provenance: { provider: 'deepseek', model: 'deepseek-chat', cached: false },
        });

        const result = await synthesizeSpokenDispatch(
            {
                tenantId: 'default',
                platform: 'INSTAGRAM',
                externalId: '203',
                originalUrl: sampleUrl('instagram.example', 'reel/203'),
                creatorHandle: 'official_acct',
                transcriptText: '',
                caption: longCaption,
                isVerifiedOfficial: true,
            },
            { ...BASE_POLICY, enable_dispatch_companion_audio: false },
            { synthesize, extractCompanionAudio: vi.fn() },
        );

        expect(result.status).toBe('synthesized');
        expect(synthesize).toHaveBeenCalledTimes(1);
    });

    it('defers cleanly without publishing raw ASR when Enrichment fails or budget-caps', async () => {
        const synthesize = vi.fn().mockRejectedValue(new Error('429 budget capped'));
        const extractCompanionAudio = vi.fn();

        const result = await synthesizeSpokenDispatch(
            {
                tenantId: 'default',
                platform: 'TIKTOK',
                externalId: '303',
                originalUrl: sampleUrl('tiktok.example', '@news/video/303'),
                creatorHandle: 'news_desk',
                transcriptText: 'Raw unedited ASR transcript that must never be published directly.',
            },
            BASE_POLICY,
            { synthesize, extractCompanionAudio },
        );

        expect(result.status).toBe('deferred');
        expect(extractCompanionAudio).not.toHaveBeenCalled();
    });

    it('publishes cleanly with companionAudioUrl=null when audio extraction fails', async () => {
        const synthesize = vi.fn().mockResolvedValue({
            language: 'en',
            headline: 'Dispatch still publishes without audio',
            summary_bullets: ['Bullet 1'],
            body_paragraphs: ['Clean synthesized editorial paragraph.'],
            verbatim_pull_quote: null,
            quote_verified: false,
            entities: [],
            is_breaking_announcement: false,
            model_provenance: { provider: 'deepseek', model: 'deepseek-chat', cached: false },
        });
        const extractCompanionAudio = vi.fn().mockRejectedValue(new Error('ffmpeg exited 1'));

        const result = await synthesizeSpokenDispatch(
            {
                tenantId: 'default',
                platform: 'TIKTOK',
                externalId: '404',
                originalUrl: sampleUrl('tiktok.example', '@news/video/404'),
                creatorHandle: 'news_desk',
                transcriptText: 'Transcript text for non-blocking audio fallback test.',
                durationSec: 65,
            },
            BASE_POLICY,
            { synthesize, extractCompanionAudio },
        );

        expect(result.status).toBe('synthesized');
        if (result.status !== 'synthesized') return;
        expect(result.companionAudioUrl).toBeNull();
        expect(result.companionAudioDurationSec).toBeNull();
    });
});

describe('short-form fetchers dispatch S3 hygiene and cursor retryability', () => {
    const longTranscript = Array.from({ length: 50 }, (_, i) => `briefingword${i + 1}`).join(' ');

    beforeEach(() => {
        vi.restoreAllMocks();
        mockExecuteCapability.mockReset();
        mockRehostShortFormImage.mockReset();
        mockSynthesizeDispatch.mockReset();
        vi.spyOn(cmsClient, 'getShortFormPolicy').mockResolvedValue(BASE_POLICY);
        vi.spyOn(cmsClient, 'postShortFormDecision').mockResolvedValue(undefined);
    });

    it('tiktokFetcher does not upload cover image or advance cursor when dispatch is deferred', async () => {
        mockExecuteCapability.mockResolvedValue({
            status: 'ok',
            payload: {
                videos: [
                    {
                        id: 'vid-new-deferred',
                        url: sampleUrl('tiktok.example', '@official/video/vid-new-deferred'),
                        author_handle: 'official',
                        author_name: 'Official Desk',
                        caption: 'Breaking policy announcement',
                        post_kind: 'video',
                        duration_sec: 85,
                        transcript_text: longTranscript,
                        language: 'en',
                        cover_image_url: sampleUrl('cdn.tiktok.example', 'cover.jpg'),
                    },
                ],
            },
        });
        mockSynthesizeDispatch.mockRejectedValue(new Error('enrichment 503 outage'));

        const result = await tiktokFetcher.fetch(
            {
                id: 'src-tiktok-1',
                type: 'TIKTOK',
                name: 'Official Desk',
                url: sampleUrl('tiktok.example', '@official'),
                settings: {
                    tenant_id: 'default',
                    normalization_mode: 'news_dispatches_only',
                },
            },
            'vid-prev-cursor',
        );

        expect(result.items).toHaveLength(0);
        expect(mockRehostShortFormImage).not.toHaveBeenCalled();
        expect(result.cursor).toBe('vid-prev-cursor');
    });

    it('tiktokFetcher does not upload cover image when dispatch is skipped (short caption, empty transcript)', async () => {
        mockExecuteCapability
            .mockResolvedValueOnce({
                status: 'ok',
                payload: {
                    videos: [
                        {
                            id: 'vid-new-skipped',
                            url: sampleUrl('tiktok.example', '@official/video/vid-new-skipped'),
                            author_handle: 'official',
                            author_name: 'Official Desk',
                            caption: 'Short teaser caption with too few words',
                            post_kind: 'video',
                            duration_sec: 45,
                            transcript_text: '',
                            language: 'en',
                            cover_image_url: sampleUrl('cdn.tiktok.example', 'cover-skip.jpg'),
                        },
                    ],
                },
            })
            .mockResolvedValueOnce({
                status: 'empty',
                payload: null,
            });

        const result = await tiktokFetcher.fetch(
            {
                id: 'src-tiktok-1',
                type: 'TIKTOK',
                name: 'Official Desk',
                url: sampleUrl('tiktok.example', '@official'),
                settings: {
                    tenant_id: 'default',
                    normalization_mode: 'news_dispatches_only',
                },
            },
            'vid-prev-cursor',
        );

        expect(result.items).toHaveLength(0);
        expect(mockSynthesizeDispatch).not.toHaveBeenCalled();
        expect(mockRehostShortFormImage).not.toHaveBeenCalled();
    });

    it('instagramFetcher does not upload cover image and preserves cursor when dispatch is deferred', async () => {
        mockExecuteCapability.mockResolvedValue({
            status: 'ok',
            payload: {
                reels: [
                    {
                        id: 'reel-new-deferred',
                        url: sampleUrl('instagram.example', 'reel/reel-new-deferred'),
                        author_handle: 'official_ig',
                        author_name: 'Official IG',
                        caption: 'Official briefing',
                        post_kind: 'reel',
                        duration_sec: 90,
                        transcript_text: longTranscript,
                        language: 'en',
                        cover_image_url: sampleUrl('cdn.instagram.example', 'cover.jpg'),
                    },
                ],
            },
        });
        mockSynthesizeDispatch.mockRejectedValue(new Error('budget capped'));

        const result = await instagramFetcher.fetch(
            {
                id: 'src-ig-1',
                type: 'INSTAGRAM',
                name: 'Official IG',
                url: sampleUrl('instagram.example', 'official_ig'),
                settings: {
                    tenant_id: 'default',
                    normalization_mode: 'news_dispatches_only',
                },
            },
            'reel-prev-cursor',
        );

        expect(result.items).toHaveLength(0);
        expect(mockRehostShortFormImage).not.toHaveBeenCalled();
        expect(result.cursor).toBe('reel-prev-cursor');
    });
});

describe('socialNormalizer DISPATCH mapping', () => {
    it('maps spoken_news_dispatch to type=NEWS and format=DISPATCH with provenance and companion audio', () => {
        const audioUrl = sampleUrl('s3.wahb.internal', 'shortform/default/tiktok/505/companion.m4a');
        const normalized = socialNormalizer.normalize({
            externalId: '505',
            sourceType: 'TIKTOK',
            url: sampleUrl('tiktok.example', '@ministry/video/505'),
            title: 'Official transport update',
            content: 'Synthesized dispatch body paragraph.',
            excerpt: 'Summary bullet',
            author: 'Transport Authority',
            publishedAt: '2026-12-16T08:00:00Z',
            thumbnailUrl: sampleUrl('s3.wahb.internal', 'shortform/default/tiktok/505/cover.jpg'),
            duration: 92,
            metadata: {
                platform: 'TIKTOK',
                authorHandle: 'transport_sa',
                shortFormRouteClass: 'spoken_news_dispatch',
                language: 'ar',
                sourceProvenance: {
                    platform: 'TIKTOK',
                    creator_handle: 'transport_sa',
                    is_verbatim_transcript: false,
                },
                companionAudioUrl: audioUrl,
                companionAudioDurationSec: 92,
                isVerifiedOfficialSource: true,
                dispatchEntities: ['Transport Authority', 'Riyadh'],
            },
            fetchedAt: '2026-12-16T08:05:00Z',
        });

        expect(normalized.type).toBe('NEWS');
        expect(normalized.format).toBe('DISPATCH');
        expect(normalized.contentLanguage).toBe('ar');
        expect(normalized.companionAudioUrl).toBe(audioUrl);
        expect(normalized.companionAudioDurationSec).toBe(92);
        expect(normalized.isVerifiedOfficialSource).toBe(true);
        expect(normalized.sourceProvenance).toEqual({
            platform: 'TIKTOK',
            creator_handle: 'transport_sa',
            is_verbatim_transcript: false,
        });
        expect(normalized.topicTags).toEqual(['Transport Authority', 'Riyadh']);
    });
});
