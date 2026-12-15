/**
 * Structural Zero-Charge Settlement (adapted from monid-ai/monid engine/engine.ts).
 *
 * - Transport/network errors are the ONLY retriable errors (`settled_cost_usd: null`).
 * - Vendor non-2xx, 429, budget blocks, schema drift, cache hits, and 2xx empty results
 *   all settle at proven "$0.000000000000" with an explicit `settled_zero_reason`.
 */
import type {
    CapabilityEnvelope,
    CapabilityName,
    CapabilityTier,
    UsageModelKind,
} from './types.js';

export function formatDecimalUSD(value: number): string {
    if (!Number.isFinite(value) || value <= 0) {
        return '0.000000000000';
    }
    return value.toFixed(12);
}

export const ZERO_USD = '0.000000000000';

export interface SettleRawEnvelopeInput<T> {
    capability: CapabilityName;
    tier: CapabilityTier;
    adapterId: string;
    usageModelKind: UsageModelKind;
    latencyMs: number;
    cached?: boolean;
    transportError?: boolean;
    budgetBlocked?: boolean;
    httpStatus: number | null;
    schemaDrift?: boolean;
    parsedPayload?: T | null;
    resultCount?: number;
    rawCostUsd?: number | null;
    estimatedCostUsd?: number;
    errorCode?: string;
}

export function settleRawEnvelope<T>(input: SettleRawEnvelopeInput<T>): CapabilityEnvelope<T> {
    const base = {
        capability: input.capability,
        tier_used: input.tier,
        adapter_id: input.adapterId,
        provider_http_status: input.httpStatus,
        latency_ms: Math.max(0, Math.round(input.latencyMs)),
        cached: Boolean(input.cached),
        usage_model_kind: input.usageModelKind,
    };

    if (input.cached) {
        return {
            ...base,
            status: 'ok',
            settled_cost_usd: ZERO_USD,
            settled_zero_reason: 'cache_hit',
            retriable: false,
            result_count: input.resultCount ?? 0,
            payload: input.parsedPayload ?? null,
        };
    }

    if (input.transportError) {
        return {
            ...base,
            status: 'transport_error',
            settled_cost_usd: null,
            settled_zero_reason: null,
            retriable: true,
            result_count: 0,
            payload: null,
            error_code: input.errorCode ?? 'TRANSPORT_ERROR',
        };
    }

    if (input.budgetBlocked) {
        return {
            ...base,
            status: 'budget_blocked',
            settled_cost_usd: ZERO_USD,
            settled_zero_reason: 'budget_blocked',
            retriable: false,
            result_count: 0,
            payload: null,
            error_code: input.errorCode ?? 'BUDGET_BLOCKED',
        };
    }

    if (input.httpStatus === 429) {
        return {
            ...base,
            status: 'rate_limited',
            settled_cost_usd: ZERO_USD,
            settled_zero_reason: 'provider_non_2xx',
            retriable: false,
            result_count: 0,
            payload: null,
            error_code: input.errorCode ?? 'RATE_LIMITED',
        };
    }

    if (input.httpStatus === null || input.httpStatus < 200 || input.httpStatus >= 300) {
        return {
            ...base,
            status: 'provider_error',
            settled_cost_usd: ZERO_USD,
            settled_zero_reason: 'provider_non_2xx',
            retriable: false,
            result_count: 0,
            payload: null,
            error_code: input.errorCode ?? `HTTP_${input.httpStatus ?? 'UNKNOWN'}`,
        };
    }

    if (input.schemaDrift) {
        return {
            ...base,
            status: 'schema_drift',
            settled_cost_usd: ZERO_USD,
            settled_zero_reason: 'schema_drift',
            retriable: false,
            result_count: 0,
            payload: null,
            error_code: input.errorCode ?? 'SCHEMA_DRIFT',
        };
    }

    const count = input.resultCount ?? 0;
    if (count <= 0) {
        return {
            ...base,
            status: 'empty',
            settled_cost_usd: ZERO_USD,
            settled_zero_reason: 'empty_result',
            retriable: false,
            result_count: 0,
            payload: input.parsedPayload ?? null,
        };
    }

    // Valid 2xx with >= 1 items
    if (input.tier === 0 || input.tier === 1 || input.usageModelKind === 'FREE') {
        return {
            ...base,
            status: 'ok',
            settled_cost_usd: ZERO_USD,
            settled_zero_reason: 'free_tier',
            retriable: false,
            result_count: count,
            payload: input.parsedPayload ?? null,
        };
    }

    const billed =
        input.rawCostUsd !== undefined && input.rawCostUsd !== null && Number.isFinite(input.rawCostUsd) && input.rawCostUsd >= 0
            ? input.rawCostUsd
            : input.estimatedCostUsd ?? 0;

    return {
        ...base,
        status: 'ok',
        settled_cost_usd: formatDecimalUSD(billed),
        settled_zero_reason: billed === 0 ? 'provider_zero' : null,
        retriable: false,
        result_count: count,
        payload: input.parsedPayload ?? null,
    };
}
