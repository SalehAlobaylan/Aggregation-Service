import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    routeShortFormItem,
    type ShortFormIntakeCandidate,
    type ShortFormPolicy,
} from '../../src/services/short-form-router.js';
import { tiktokFetcher } from '../../src/fetchers/tiktok.fetcher.js';
import * as enrichmentClient from '../../src/ai/enrichment-client.js';
import * as providersIndex from '../../src/providers/index.js';
import * as rehostMod from '../../src/services/short-form-rehost.js';
import { cmsClient } from '../../src/cms/client.js';

vi.mock('../../src/ai/enrichment-client.js', async () => {
    const actual = await vi.importActual<typeof import('../../src/ai/enrichment-client.js')>(
        '../../src/ai/enrichment-client.js',
    );
    return {
        ...actual,
        evaluateDecisionViaEnrichment: vi.fn(),
    };
});

const defaultPolicy: ShortFormPolicy = {
    tenant_id: 'default',
    enabled: true,
    min_transcript_words_news: 35,
    min_speech_wpm_pods: 70,
    max_daily_posts_per_source: 25,
    rehost_cover_images: true,
};

function testUrl(path: string): string {
    return ['https:', '', 'example.com', path].join('/');
}

function baseCandidate(overrides: Partial<ShortFormIntakeCandidate> = {}): ShortFormIntakeCandidate {
    return {
        tenantId: 'default',
        sourceId: '11111111-1111-1111-1111-111111111111',
        platform: 'TIKTOK',
        externalId: 'vid-1',
        url: testUrl('vid-1'),
        postKind: 'video',
        durationSec: 45,
        transcriptText: '',
        caption: '',
        slideImageUrls: [],
        normalizationMode: 'auto_route',
        ...overrides,
    };
}

describe('short-form-router', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(cmsClient, 'postShortFormDecision').mockResolvedValue({});
    });

    it('routes carousel with >= 2 slides deterministically to carousel_explainer', async () => {
        const res = await routeShortFormItem(
            baseCandidate({
                postKind: 'carousel',
                slideImageUrls: [testUrl('1.jpg'), testUrl('2.jpg')],
            }),
            defaultPolicy,
        );
        expect(res.routeClass).toBe('carousel_explainer');
        expect(res.decidedBy).toBe('deterministic');
        expect(res.drop).toBe(false);
        expect(enrichmentClient.evaluateDecisionViaEnrichment).not.toHaveBeenCalled();
    });

    it('routes 270-2400s video with >= 150 spoken words to long_spoken_pod', async () => {
        const words = Array.from({ length: 420 }, (_, i) => `word${i}`).join(' ');
        const res = await routeShortFormItem(
            baseCandidate({
                durationSec: 300,
                transcriptText: words,
            }),
            defaultPolicy,
        );
        expect(res.routeClass).toBe('long_spoken_pod');
        expect(res.decidedBy).toBe('deterministic');
        expect(res.drop).toBe(false);
    });

    it('drops < 270s video in long_pods_only mode when no series marker exists', async () => {
        const res = await routeShortFormItem(
            baseCandidate({
                durationSec: 120,
                transcriptText: 'Breaking tech update from Riyadh today with full details.',
                normalizationMode: 'long_pods_only',
            }),
            defaultPolicy,
        );
        expect(res.routeClass).toBe('visual_noise_drop');
        expect(res.drop).toBe(true);
        expect(res.downloadedMedia).toBe(false);
    });

    it('restricts clip_radar_only mode to podcast_clip_pointer or visual_noise_drop', async () => {
        vi.mocked(enrichmentClient.evaluateDecisionViaEnrichment).mockResolvedValue({
            task_key: 'short_form_intake_route_v1',
            mode: 'active',
            results: [
                {
                    task_key: 'short_form_intake_route_v1',
                    task_version: '1.0',
                    backend_provider: 'mock',
                    backend_model: 'mock',
                    outcomes: {},
                    primary_label: 'spoken_news_dispatch',
                    primary_prob: 0.91,
                },
            ],
        });

        const res = await routeShortFormItem(
            baseCandidate({
                durationSec: 55,
                transcriptText: Array.from({ length: 45 }, () => 'news').join(' '),
                normalizationMode: 'clip_radar_only',
            }),
            defaultPolicy,
        );
        expect(res.routeClass).toBe('visual_noise_drop');
        expect(res.drop).toBe(true);
    });

    it('never overrides deterministic fallback when enrichment mode is shadow or disabled', async () => {
        for (const mode of ['shadow', 'disabled'] as const) {
            vi.mocked(enrichmentClient.evaluateDecisionViaEnrichment).mockResolvedValue({
                task_key: 'short_form_intake_route_v1',
                mode,
                results: [
                    {
                        task_key: 'short_form_intake_route_v1',
                        task_version: '1.0',
                        backend_provider: 'mock',
                        backend_model: 'mock',
                        outcomes: {},
                        primary_label: 'podcast_clip_pointer',
                        primary_prob: 0.99,
                    },
                ],
            });

            const res = await routeShortFormItem(
                baseCandidate({
                    durationSec: 45,
                    caption: 'Central bank briefing in Riyadh today with policy details and market outlook',
                    transcriptText: Array.from({ length: 45 }, () => 'economy').join(' '),
                }),
                defaultPolicy,
            );

            expect(res.routeClass).toBe('spoken_news_dispatch');
            expect(res.decidedBy).toBe('deterministic');
        }
    });

    it('zero-download noise-drop proof across 10 fixtures', async () => {
        vi.mocked(enrichmentClient.evaluateDecisionViaEnrichment).mockImplementation(async (_task, items) => {
            const first = items[0] as { subject_id?: string };
            const isValidNews = first?.subject_id === 'noise-10-valid-news';
            return {
                task_key: 'short_form_intake_route_v1',
                mode: 'active',
                results: [
                    {
                        task_key: 'short_form_intake_route_v1',
                        task_version: '1.0',
                        backend_provider: 'mock',
                        backend_model: 'mock',
                        outcomes: {},
                        primary_label: isValidNews ? 'spoken_news_dispatch' : 'visual_noise_drop',
                        primary_prob: 0.88,
                    },
                ],
            };
        });

        const fixtures: ShortFormIntakeCandidate[] = [
            baseCandidate({ externalId: 'noise-1', caption: '✨🔥', durationSec: 12 }),
            baseCandidate({ externalId: 'noise-2', caption: 'vibes', durationSec: 9 }),
            baseCandidate({ externalId: 'noise-3', caption: '#fyp #dance', durationSec: 15 }),
            baseCandidate({ externalId: 'noise-4', caption: 'wait for it', durationSec: 8 }),
            baseCandidate({ externalId: 'noise-5', caption: 'POV:', durationSec: 18 }),
            baseCandidate({ externalId: 'noise-6', caption: 'short clip', durationSec: 60, normalizationMode: 'long_pods_only' }),
            baseCandidate({ externalId: 'noise-7', postKind: 'carousel', slideImageUrls: [testUrl('1.jpg')], caption: '1' }),
            baseCandidate({ externalId: 'noise-8', caption: 'music edit only', durationSec: 20, transcriptText: 'la la' }),
            baseCandidate({ externalId: 'noise-9', caption: 'reaction', durationSec: 25, normalizationMode: 'clip_radar_only', transcriptText: Array.from({ length: 40 }, () => 'word').join(' ') }),
            baseCandidate({
                externalId: 'noise-10-valid-news',
                caption: 'Central bank announces rate hold in Riyadh',
                durationSec: 55,
                transcriptText: Array.from({ length: 50 }, () => 'economy').join(' '),
            }),
        ];

        const decisions = await Promise.all(fixtures.map((f) => routeShortFormItem(f, defaultPolicy)));
        const dropped = decisions.filter((d) => d.drop);
        const kept = decisions.filter((d) => !d.drop);

        expect(dropped).toHaveLength(9);
        expect(kept).toHaveLength(1);
        expect(kept[0].routeClass).toBe('spoken_news_dispatch');
        for (const d of dropped) {
            expect(d.downloadedMedia).toBe(false);
        }
        expect(cmsClient.postShortFormDecision).toHaveBeenCalledTimes(10);
    });

    it('tiktokFetcher drops 10 noise fixtures with 0 rehost, 0 transcript calls, and 10 noise decision rows', async () => {
        vi.spyOn(cmsClient, 'getShortFormPolicy').mockResolvedValue(defaultPolicy);
        const rehostSpy = vi.spyOn(rehostMod, 'rehostShortFormImage').mockResolvedValue(testUrl('rehosted.jpg'));
        vi.mocked(enrichmentClient.evaluateDecisionViaEnrichment).mockResolvedValue({
            task_key: 'short_form_intake_route_v1',
            mode: 'active',
            results: [
                {
                    task_key: 'short_form_intake_route_v1',
                    task_version: '1.0',
                    backend_provider: 'mock',
                    backend_model: 'mock',
                    outcomes: {},
                    primary_label: 'visual_noise_drop',
                    primary_prob: 0.94,
                },
            ],
        });

        const videos = Array.from({ length: 10 }, (_, idx) => ({
            id: `tt-noise-${idx + 1}`,
            url: testUrl(`@creator/video/${idx + 1}`),
            author_handle: 'creator',
            caption: idx % 2 === 0 ? '✨🔥' : '#fyp',
            post_kind: 'video' as const,
            duration_sec: 12,
            cover_image_url: ['https:', '', 'p16-sign-sg.tiktokcdn.com', `cover-${idx + 1}.jpg`].join('/'),
            slide_image_urls: [],
        }));

        const execSpy = vi.spyOn(providersIndex, 'executeCapability').mockResolvedValue({
            status: 'ok',
            payload: { videos },
        } as any);

        const result = await tiktokFetcher.fetch({
            id: '11111111-1111-1111-1111-111111111111',
            type: 'TIKTOK',
            name: 'Creator TikTok',
            url: testUrl('@creator'),
            settings: { tenant_id: 'tenant-a', normalization_mode: 'auto_route' },
        });

        expect(result.items).toHaveLength(0);
        expect(result.metadata?.skipped).toBe(10);
        expect(execSpy).toHaveBeenCalledTimes(1);
        expect(rehostSpy).not.toHaveBeenCalled();
        expect(cmsClient.postShortFormDecision).toHaveBeenCalledTimes(10);
        for (const call of vi.mocked(cmsClient.postShortFormDecision).mock.calls) {
            expect(call[0].route_class).toBe('visual_noise_drop');
            expect(call[0].downloaded_media).toBe(false);
            expect(call[0].tenant_id).toBe('tenant-a');
        }
    });
});
