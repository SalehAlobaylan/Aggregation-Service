import { describe, expect, it, vi } from 'vitest';
import { executeCapability } from '../../../src/providers/capability-router.js';
import { FreeQuotaTracker, type QuotaStore } from '../../../src/providers/free-quota.js';
import { executeMonidRun } from '../../../src/providers/monid-transport.js';
import { ExternalPolicyCache } from '../../../src/providers/policy-cache.js';
import { RawPayloadCache, type RawCacheStore } from '../../../src/providers/raw-cache.js';
import { ZERO_USD } from '../../../src/providers/settlement.js';
import type { ExternalSpendEventPayload, ExternalTelemetrySink } from '../../../src/providers/telemetry.js';
import type { ExternalProviderPolicy, MonidRawResponse } from '../../../src/providers/types.js';
import { withSourceProviderIO } from '../../../src/services/source-provider-io.js';

function createMemoryCache(): RawPayloadCache {
    const map = new Map<string, string>();
    const store: RawCacheStore = {
        async get(k) { return map.get(k) ?? null; },
        async setex(k, _ttl, v) { map.set(k, v); },
    };
    return new RawPayloadCache(() => store);
}

function createMemoryQuota(): FreeQuotaTracker {
    const map = new Map<string, number>();
    const store: QuotaStore = {
        async get(k) { return map.has(k) ? String(map.get(k)) : null; },
        async incr(k) { const n = (map.get(k) ?? 0) + 1; map.set(k, n); return n; },
        async expire() { return 1; },
    };
    return new FreeQuotaTracker(() => store);
}

function createPolicyCache(policies: ExternalProviderPolicy[], allowed = true): ExternalPolicyCache {
    return new ExternalPolicyCache(async (tenantId) => ({
        tenant_id: tenantId,
        schema_ready: true,
        policies,
        allowance: { allowed, reason: allowed ? 'within_budget' : 'budget_capped' },
    }));
}

function basePolicy(capability: ExternalProviderPolicy['capability'], overrides: Partial<ExternalProviderPolicy> = {}): ExternalProviderPolicy {
    return {
        tenant_id: 'default',
        capability,
        tier0_enabled: true,
        tier1_free_enabled: true,
        tier2_paid_enabled: true,
        tier3_official_enabled: true,
        pinned_adapters: [],
        max_cost_per_call_usd: '0.005000000000',
        daily_free_soft_cap: 180,
        raw_cache_ttl_sec: 1800,
        breaker_fail_threshold: 2,
        breaker_cooldown_sec: 300,
        version: 1,
        ...overrides,
    };
}

describe('executeCapability (External Provider Mesh router)', () => {
    it('fails closed to Tier 0 when CMS policy is unreachable (zero paid calls)', async () => {
        const transport = vi.fn<() => Promise<MonidRawResponse>>();
        const unreachablePolicy = new ExternalPolicyCache(async () => {
            throw new Error('CMS connection refused');
        });
        const env = await executeCapability({
            capability: 'reddit.subreddit_posts',
            input: { subreddit: 'saudiarabia', sortBy: 'hot', limit: 10 },
            policyCache: unreachablePolicy,
            rawCache: createMemoryCache(),
            freeQuota: createMemoryQuota(),
            monidTransport: transport,
            telemetrySink: { emitSpendEvent: async () => {}, emitHealthRollup: async () => {} },
        });
        expect(transport).not.toHaveBeenCalled();
        expect(env.status).toBe('budget_blocked');
        expect(env.settled_cost_usd).toBe(ZERO_USD);
    });

    it('falls back from Tier 1 429/schema_drift to Tier 2 paid adapter and settles correctly', async () => {
        const spendEvents: ExternalSpendEventPayload[] = [];
        const sink: ExternalTelemetrySink = {
            emitSpendEvent: async (e) => { spendEvents.push(e); },
            emitHealthRollup: async () => {},
        };

        const transport = vi.fn(async (req) => {
            if (req.provider === 'sft') {
                return { httpStatus: 429, body: { error: 'rate limited' }, latencyMs: 40 };
            }
            return {
                httpStatus: 200,
                body: {
                    data: {
                        videos: [
                            { id: 'vid12345678', title: 'بودكاست ثمانية', published_at: '2026-12-10T10:00:00Z', views: 50000 },
                        ],
                    },
                },
                costUsd: 0.00014,
                latencyMs: 95,
            };
        });

        const env = await executeCapability({
            capability: 'youtube.channel_videos',
            input: { channelId: 'UC1234567890abcdefghij12', limit: 10 },
            policyCache: createPolicyCache([basePolicy('youtube.channel_videos')]),
            rawCache: createMemoryCache(),
            freeQuota: createMemoryQuota(),
            monidTransport: transport,
            telemetrySink: sink,
        });

        expect(transport).toHaveBeenCalledTimes(2);
        expect(env.status).toBe('ok');
        expect(env.tier_used).toBe(2);
        expect(env.adapter_id).toBe('monid:crawl4ai:/youtube/channel');
        expect(env.settled_cost_usd).toBe('0.000140000000');
        // Verify all emitted spend event units are strictly numeric non-negative
        expect(spendEvents.length).toBe(2);
        for (const ev of spendEvents) {
            expect(ev.spend_class).toBe('external_data');
            for (const v of Object.values(ev.units)) {
                expect(typeof v).toBe('number');
                expect(v).toBeGreaterThanOrEqual(0);
            }
        }
        expect(spendEvents[0].units.settled_zero).toBe(1);
    });

    it('blocks Tier 2 when maxCost is exceeded or allowance is denied', async () => {
        const transport = vi.fn<() => Promise<MonidRawResponse>>();
        const env = await executeCapability({
            capability: 'telegram.channel_posts',
            input: { channelUsername: 'aljazeera', limit: 10 },
            policyCache: createPolicyCache([
                basePolicy('telegram.channel_posts', { max_cost_per_call_usd: '0.000010000000' }),
            ]),
            rawCache: createMemoryCache(),
            freeQuota: createMemoryQuota(),
            monidTransport: transport,
            telemetrySink: { emitSpendEvent: async () => {}, emitHealthRollup: async () => {} },
        });
        expect(transport).not.toHaveBeenCalled();
        expect(env.status).toBe('budget_blocked');
        expect(env.error_code).toBe('MAX_COST_EXCEEDED');
    });

    it('opens per-adapter circuit breaker after threshold schema_drift failures', async () => {
        const breakers = new Map();
        const transport = vi.fn(async () => ({
            httpStatus: 200,
            body: { unexpected_shape: true }, // triggers Zod schema_drift
            latencyMs: 30,
        }));
        const policyCache = createPolicyCache([
            basePolicy('reddit.subreddit_posts', { tier2_paid_enabled: false, breaker_fail_threshold: 2 }),
        ]);

        const first = await executeCapability({
            capability: 'reddit.subreddit_posts',
            input: { subreddit: 'saudiarabia', sortBy: 'hot', limit: 5 },
            policyCache,
            rawCache: createMemoryCache(),
            freeQuota: createMemoryQuota(),
            monidTransport: transport,
            breakerMap: breakers,
            telemetrySink: { emitSpendEvent: async () => {}, emitHealthRollup: async () => {} },
        });
        expect(first.status).toBe('schema_drift');

        await executeCapability({
            capability: 'reddit.subreddit_posts',
            input: { subreddit: 'saudiarabia', sortBy: 'hot', limit: 5 },
            policyCache,
            rawCache: createMemoryCache(),
            freeQuota: createMemoryQuota(),
            monidTransport: transport,
            breakerMap: breakers,
            telemetrySink: { emitSpendEvent: async () => {}, emitHealthRollup: async () => {} },
        });
        expect(transport).toHaveBeenCalledTimes(2);

        // 3rd call must be short-circuited by the open breaker without calling transport
        const third = await executeCapability({
            capability: 'reddit.subreddit_posts',
            input: { subreddit: 'saudiarabia', sortBy: 'hot', limit: 5 },
            policyCache,
            rawCache: createMemoryCache(),
            freeQuota: createMemoryQuota(),
            monidTransport: transport,
            breakerMap: breakers,
            telemetrySink: { emitSpendEvent: async () => {}, emitHealthRollup: async () => {} },
        });
        expect(transport).toHaveBeenCalledTimes(2);
        expect(third.status).toBe('budget_blocked');
    });

    it('preserves source-provider-io start proof on live call and consumes ZERO provider-call budget on cache hit', async () => {
        const rawCache = createMemoryCache();
        const started = vi.fn(async () => {});
        const canaryKey = 'monid_canary_secret_999';
        const spendEvents: ExternalSpendEventPayload[] = [];
        const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
            expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${canaryKey}`);
            return new Response(
                JSON.stringify({
                    data: {
                        posts: [{ id: 'abc123', title: 'أخبار التقنية', score: 42, created_utc: 1765500000 }],
                    },
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
        }) as unknown as typeof globalThis.fetch;

        const policyCache = createPolicyCache([basePolicy('reddit.subreddit_posts')]);
        const sink: ExternalTelemetrySink = {
            emitSpendEvent: async (e) => { spendEvents.push(e); },
            emitHealthRollup: async () => {},
        };

        // Call 1: live call inside withSourceProviderIO(cap = 1)
        const env1 = await withSourceProviderIO(1, started, () => {}, () =>
            executeCapability({
                capability: 'reddit.subreddit_posts',
                input: { subreddit: 'saudiarabia', sortBy: 'hot', limit: 5 },
                policyCache,
                rawCache,
                freeQuota: createMemoryQuota(),
                monidTransportOpts: { apiKey: canaryKey, baseUrl: 'https://api.monid.ai', fetchImpl: fetchMock },
                telemetrySink: sink,
            }),
        );
        expect(env1.status).toBe('ok');
        expect(env1.cached).toBe(false);
        expect(started).toHaveBeenCalledTimes(1);

        // Call 2: cache hit inside withSourceProviderIO(cap = 0) — must NOT invoke transport or start proof!
        const started2 = vi.fn(async () => {});
        const env2 = await withSourceProviderIO(0, started2, () => {}, () =>
            executeCapability({
                capability: 'reddit.subreddit_posts',
                input: { subreddit: 'saudiarabia', sortBy: 'hot', limit: 5 },
                policyCache,
                rawCache,
                freeQuota: createMemoryQuota(),
                monidTransportOpts: { apiKey: canaryKey, baseUrl: 'https://api.monid.ai', fetchImpl: fetchMock },
                telemetrySink: sink,
            }),
        );
        expect(env2.status).toBe('ok');
        expect(env2.cached).toBe(true);
        expect(env2.settled_cost_usd).toBe(ZERO_USD);
        expect(env2.settled_zero_reason).toBe('cache_hit');
        expect(started2).not.toHaveBeenCalled();

        // Canary credential-leak assertion across envelopes and emitted telemetry
        const serialized = JSON.stringify({ env1, env2, spendEvents });
        expect(serialized).not.toContain(canaryKey);
    });

    it('redacts MONID_API_KEY from thrown transport errors', async () => {
        const canaryKey = 'monid_canary_secret_999';
        const failingFetch = vi.fn(async () => {
            throw new Error(`Upstream failure with header Bearer ${canaryKey}`);
        }) as unknown as typeof globalThis.fetch;

        await expect(
            executeMonidRun(
                { provider: 'sft', endpoint: '/free/reddit/subreddit-posts', tag: 'wahb:test' },
                undefined,
                { apiKey: canaryKey, baseUrl: 'https://api.monid.ai', fetchImpl: failingFetch },
            ),
        ).rejects.toThrow('[REDACTED_MONID_KEY]');
    });
});
