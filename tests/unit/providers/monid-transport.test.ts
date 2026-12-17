import { describe, expect, it, vi } from 'vitest';
import { executeMonidRun } from '../../../src/providers/monid-transport.js';
import {
    extractTikTokProfileVideosRaw,
    tiktokProfileVideosOutputSchema,
} from '../../../src/providers/contracts/shortform.js';

const HTTPS = ['https', '://'].join('');
const HTTP = ['http', '://'].join('');
const MONID_BASE = `${HTTPS}${'api.monid.ai'}`;
const OFFLOAD_URL = `${HTTPS}${'storage.monid.ai'}/runs/run_123/output.json?sig=abc`;

function jsonResponse(status: number, payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

describe('executeMonidRun offloaded download_link resolution', () => {
    it('resolves sync 200 output.data.download_link without sending Authorization and parses TikTok videos', async () => {
        const calls: Array<{ url: string; headers: Record<string, string> }> = [];
        const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const headers = Object.fromEntries(new Headers(init?.headers).entries());
            calls.push({ url, headers });

            if (url.endsWith('/v1/run')) {
                return jsonResponse(200, {
                    runId: 'run_123',
                    provider: 'litescrape',
                    endpoint: '/tiktok/profile-videos',
                    tag: 'wahb:default:tiktok.profile_videos',
                    tenantId: 'default',
                    status: 'COMPLETED',
                    output: {
                        data: {
                            download_link: OFFLOAD_URL,
                            content_type: 'application/json',
                            link_expires_at: '2026-12-18T00:00:00Z',
                            file_expires_at: '2026-12-19T00:00:00Z',
                        },
                    },
                    outputSizeBytes: 512000,
                    costUsd: 0.00015,
                });
            }
            if (url === OFFLOAD_URL) {
                return jsonResponse(200, {
                    videos: [
                        {
                            id: '7490123456789',
                            desc: 'أبرز أخبار الاقتصاد والتقنية اليوم',
                            createTime: 1765900000,
                            duration: 58,
                            playCount: 120000,
                            diggCount: 4500,
                            author: { uniqueId: 'elma3refa_online', nickname: 'المعرفة أونلاين' },
                        },
                    ],
                });
            }
            throw new Error(`Unexpected URL: ${url}`);
        }) as unknown as typeof globalThis.fetch;

        const res = await executeMonidRun(
            {
                provider: 'litescrape',
                endpoint: '/tiktok/profile-videos',
                queryParams: { handle: 'elma3refa_online', count: 8 },
                tag: 'wahb:default:tiktok.profile_videos',
            },
            undefined,
            {
                apiKey: 'secret_monid_key_123',
                baseUrl: MONID_BASE,
                fetchImpl,
            },
        );

        expect(res.httpStatus).toBe(200);
        expect(res.blocked).toBe(false);
        expect(res.costUsd).toBe(0.00015);
        expect(calls).toHaveLength(2);
        // Primary Monid call sends Bearer auth; presigned offload download NEVER sends Authorization
        expect(calls[0].headers['authorization']).toBe('Bearer secret_monid_key_123');
        expect(calls[1].url).toBe(OFFLOAD_URL);
        expect(calls[1].headers['authorization']).toBeUndefined();

        // Downstream TikTok contract parses the resolved response cleanly
        const extracted = extractTikTokProfileVideosRaw(res.body);
        const parsed = tiktokProfileVideosOutputSchema.safeParse(extracted);
        expect(parsed.success).toBe(true);
        if (parsed.success) {
            expect(parsed.data.videos).toHaveLength(1);
            expect(parsed.data.videos[0].id).toBe('7490123456789');
            expect(parsed.data.videos[0].author_handle).toBe('elma3refa_online');
        }
    });

    it('resolves async 202 -> COMPLETED polled output.data.download_link', async () => {
        let pollCount = 0;
        const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.endsWith('/v1/run')) {
                return jsonResponse(202, { runId: 'run_async_9', status: 'PENDING' });
            }
            if (url.endsWith('/v1/runs/run_async_9')) {
                pollCount += 1;
                if (pollCount === 1) {
                    return jsonResponse(200, { runId: 'run_async_9', status: 'RUNNING' });
                }
                return jsonResponse(200, {
                    runId: 'run_async_9',
                    status: 'COMPLETED',
                    output: {
                        data: {
                            download_link: OFFLOAD_URL,
                            content_type: 'application/json',
                            link_expires_at: '2026-12-18T00:00:00Z',
                        },
                    },
                });
            }
            if (url === OFFLOAD_URL) {
                return jsonResponse(200, [{ id: '7499999', desc: 'نشرة سريعة', duration: 42 }]);
            }
            throw new Error(`Unexpected URL: ${url}`);
        }) as unknown as typeof globalThis.fetch;

        const res = await executeMonidRun(
            { provider: 'litescrape', endpoint: '/tiktok/profile-videos', tag: 'test' },
            undefined,
            {
                apiKey: 'secret_monid_key_123',
                baseUrl: MONID_BASE,
                pollIntervalMs: 1,
                fetchImpl,
            },
        );

        expect(res.httpStatus).toBe(200);
        const extracted = extractTikTokProfileVideosRaw(res.body);
        const parsed = tiktokProfileVideosOutputSchema.safeParse(extracted);
        expect(parsed.success).toBe(true);
        if (parsed.success) {
            expect(parsed.data.videos).toHaveLength(1);
            expect(parsed.data.videos[0].id).toBe('7499999');
        }
    });

    it('rejects unsafe non-HTTPS or private/localhost download_link URLs', async () => {
        const unsafeUrls = [
            `${HTTP}${'storage.monid.ai'}/file.json`,
            `${HTTPS}127.0.0.1/secret.json`,
            `${HTTPS}localhost/secret.json`,
            `${HTTPS}169.254.169.254/latest/meta-data`,
        ];

        for (const badUrl of unsafeUrls) {
            const fetchImpl = vi.fn(async () =>
                jsonResponse(200, {
                    status: 'COMPLETED',
                    output: {
                        data: {
                            download_link: badUrl,
                            content_type: 'application/json',
                        },
                    },
                }),
            ) as unknown as typeof globalThis.fetch;

            await expect(
                executeMonidRun(
                    { provider: 'litescrape', endpoint: '/tiktok/profile-videos', tag: 'test' },
                    undefined,
                    { apiKey: 'key_123', baseUrl: MONID_BASE, fetchImpl },
                ),
            ).rejects.toThrow('MONID_OFFLOAD_UNSAFE_URL');
        }
    });

    it('maps HTTP 200 FAILED Monid envelopes to 502 instead of SCHEMA_DRIFT', async () => {
        const fetchImpl = vi.fn(async () =>
            jsonResponse(200, {
                runId: 'run_fail_1',
                status: 'FAILED',
                error: 'upstream timeout',
            }),
        ) as unknown as typeof globalThis.fetch;

        const res = await executeMonidRun(
            { provider: 'litescrape', endpoint: '/tiktok/profile-videos', tag: 'test' },
            undefined,
            { apiKey: 'key_123', baseUrl: MONID_BASE, fetchImpl },
        );

        expect(res.httpStatus).toBe(502);
        expect(res.blocked).toBe(false);
    });
});
