import { describe, expect, it } from 'vitest';
import { settleRawEnvelope, ZERO_USD } from '../../../src/providers/settlement.js';

describe('settleRawEnvelope (structural zero-charge settlement truth table)', () => {
    const base = {
        capability: 'reddit.subreddit_posts' as const,
        tier: 2 as const,
        adapterId: 'monid:litescrape:/reddit',
        usageModelKind: 'PER_CALL' as const,
        latencyMs: 120,
    };

    it('marks transport_error as retriable with uncertain null cost', () => {
        const env = settleRawEnvelope({ ...base, transportError: true, httpStatus: null });
        expect(env.status).toBe('transport_error');
        expect(env.retriable).toBe(true);
        expect(env.settled_cost_usd).toBeNull();
    });

    it('settles budget_blocked at $0.00 non-retriable', () => {
        const env = settleRawEnvelope({ ...base, budgetBlocked: true, httpStatus: 200 });
        expect(env.status).toBe('budget_blocked');
        expect(env.retriable).toBe(false);
        expect(env.settled_cost_usd).toBe(ZERO_USD);
        expect(env.settled_zero_reason).toBe('budget_blocked');
    });

    it('settles HTTP 429 rate_limited at $0.00 non-retriable', () => {
        const env = settleRawEnvelope({ ...base, httpStatus: 429 });
        expect(env.status).toBe('rate_limited');
        expect(env.retriable).toBe(false);
        expect(env.settled_cost_usd).toBe(ZERO_USD);
        expect(env.settled_zero_reason).toBe('provider_non_2xx');
    });

    it('settles HTTP 500 provider_error at $0.00 non-retriable', () => {
        const env = settleRawEnvelope({ ...base, httpStatus: 500 });
        expect(env.status).toBe('provider_error');
        expect(env.retriable).toBe(false);
        expect(env.settled_cost_usd).toBe(ZERO_USD);
        expect(env.settled_zero_reason).toBe('provider_non_2xx');
    });

    it('settles schema_drift at $0.00 non-retriable', () => {
        const env = settleRawEnvelope({ ...base, httpStatus: 200, schemaDrift: true });
        expect(env.status).toBe('schema_drift');
        expect(env.retriable).toBe(false);
        expect(env.settled_cost_usd).toBe(ZERO_USD);
        expect(env.settled_zero_reason).toBe('schema_drift');
    });

    it('settles 2xx empty result (0 items) at $0.00 non-retriable', () => {
        const env = settleRawEnvelope({ ...base, httpStatus: 200, resultCount: 0, parsedPayload: { posts: [] } });
        expect(env.status).toBe('empty');
        expect(env.retriable).toBe(false);
        expect(env.settled_cost_usd).toBe(ZERO_USD);
        expect(env.settled_zero_reason).toBe('empty_result');
    });

    it('settles cache hit at $0.00 with cache_hit reason', () => {
        const env = settleRawEnvelope({ ...base, cached: true, httpStatus: 200, resultCount: 5, parsedPayload: { posts: [] } });
        expect(env.status).toBe('ok');
        expect(env.cached).toBe(true);
        expect(env.settled_cost_usd).toBe(ZERO_USD);
        expect(env.settled_zero_reason).toBe('cache_hit');
    });

    it('settles Tier 1 free ok response at $0.00 free_tier', () => {
        const env = settleRawEnvelope({
            ...base,
            tier: 1,
            usageModelKind: 'FREE',
            httpStatus: 200,
            resultCount: 10,
            parsedPayload: { posts: [] },
        });
        expect(env.status).toBe('ok');
        expect(env.settled_cost_usd).toBe(ZERO_USD);
        expect(env.settled_zero_reason).toBe('free_tier');
    });

    it('settles Tier 2 paid ok response using exact rawCostUsd formatted to 12 decimals', () => {
        const env = settleRawEnvelope({
            ...base,
            httpStatus: 200,
            resultCount: 10,
            rawCostUsd: 0.00015,
            estimatedCostUsd: 0.0005,
            parsedPayload: { posts: [] },
        });
        expect(env.status).toBe('ok');
        expect(env.settled_cost_usd).toBe('0.000150000000');
        expect(env.settled_zero_reason).toBeNull();
    });
});
