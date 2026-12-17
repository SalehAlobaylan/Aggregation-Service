/**
 * Declarative Capability Router (Plan 01).
 *
 * Orchestrates:
 *   1. Raw TTL cache lookup (cache hit settles at $0.00 without touching upstream or CMS provider-call budget)
 *   2. CMS tenant policy & class:external_data budget allowance (fails closed to Tier 0 if CMS unreachable)
 *   3. Tier-ordered pinned adapter iteration (skipping disabled tiers, open circuit breakers, exhausted free quota, or maxCost violations)
 *   4. Transport execution (auth injected strictly in monid-transport.ts inside sourceProviderOperation)
 *   5. Zod schema validation & structural zero-charge settlement
 *   6. Non-blocking spend & health telemetry emission
 */
import { config } from '../config/index.js';
import { logger } from '../observability/logger.js';
import { FreeQuotaTracker } from './free-quota.js';
import { executeMonidRun, type MonidTransportOptions } from './monid-transport.js';
import { ExternalPolicyCache, failClosedPolicy } from './policy-cache.js';
import { RawPayloadCache } from './raw-cache.js';
import { getAdaptersForCapability } from './registry.js';
import { settleRawEnvelope } from './settlement.js';
import { recordExternalProviderTelemetry, type ExternalTelemetrySink } from './telemetry.js';
import type {
    CapabilityAdapter,
    CapabilityEnvelope,
    CapabilityName,
    CapabilityTier,
    ExternalProviderPolicy,
    MonidRawResponse,
    MonidRunRequest,
} from './types.js';

interface AdapterBreakerState {
    consecutiveFailures: number;
    openUntilMs: number;
}

export interface ExecuteCapabilityOptions<TIn, TOut> {
    capability: CapabilityName;
    input: TIn;
    tenantId?: string;
    triggerSource?: string;
    signal?: AbortSignal;
    /** Optional override adapters (primarily for unit tests). */
    adapters?: CapabilityAdapter<TIn, TOut>[];
    policyCache?: ExternalPolicyCache;
    rawCache?: RawPayloadCache;
    freeQuota?: FreeQuotaTracker;
    telemetrySink?: ExternalTelemetrySink;
    monidTransport?: (req: MonidRunRequest, signal?: AbortSignal) => Promise<MonidRawResponse>;
    monidTransportOpts?: MonidTransportOptions;
    breakerMap?: Map<string, AdapterBreakerState>;
    nowMs?: () => number;
}

const defaultPolicyCache = new ExternalPolicyCache();
const defaultRawCache = new RawPayloadCache();
const defaultFreeQuota = new FreeQuotaTracker();
const defaultBreakers = new Map<string, AdapterBreakerState>();

function isTierEnabled(policy: ExternalProviderPolicy, tier: CapabilityTier): boolean {
    switch (tier) {
        case 0: return policy.tier0_enabled;
        case 1: return policy.tier1_free_enabled;
        case 2: return policy.tier2_paid_enabled;
        case 3: return policy.tier3_official_enabled;
    }
}

export async function executeCapability<TIn, TOut>(
    opts: ExecuteCapabilityOptions<TIn, TOut>,
): Promise<CapabilityEnvelope<TOut>> {
    const tenantId = opts.tenantId ?? 'default';
    const triggerSource = opts.triggerSource ?? 'external_provider_mesh';
    const policyCache = opts.policyCache ?? defaultPolicyCache;
    const rawCache = opts.rawCache ?? defaultRawCache;
    const freeQuota = opts.freeQuota ?? defaultFreeQuota;
    const breakers = opts.breakerMap ?? defaultBreakers;
    const nowMs = opts.nowMs ?? (() => Date.now());
    const hasCustomTransport = Boolean(opts.monidTransport || opts.monidTransportOpts?.apiKey);
    if (!hasCustomTransport && !config.monidApiKey) {
        return settleRawEnvelope<TOut>({
            capability: opts.capability,
            tier: 0,
            adapterId: 'none:unconfigured',
            usageModelKind: 'FREE',
            latencyMs: 0,
            budgetBlocked: true,
            httpStatus: null,
            errorCode: 'MONID_API_KEY_NOT_CONFIGURED',
        });
    }
    const monidTransport =
        opts.monidTransport ??
        ((req: MonidRunRequest, sig?: AbortSignal) => executeMonidRun(req, sig, opts.monidTransportOpts));

    // 1. Raw payload cache check (zero upstream call, zero CMS provider-call budget)
    const cached = await rawCache.get<TOut>(opts.capability, opts.input);
    if (cached) {
        const env = settleRawEnvelope<TOut>({
            capability: opts.capability,
            tier: cached.tier,
            adapterId: cached.adapterId,
            usageModelKind: 'FREE',
            latencyMs: 0,
            cached: true,
            httpStatus: 200,
            parsedPayload: cached.payload,
            resultCount: cached.resultCount,
        });
        recordExternalProviderTelemetry(tenantId, cached.adapterId.split(':').slice(0, 2).join(':'), cached.adapterId, triggerSource, env, opts.telemetrySink);
        return env;
    }

    // 2. Policy & allowance snapshot (fails closed to Tier 0 if CMS unreachable)
    const snapshot = await policyCache.getSnapshot(tenantId);
    const policy = snapshot.policies.get(opts.capability) ?? failClosedPolicy(tenantId, opts.capability);
    const maxCostUsd = Number(policy.max_cost_per_call_usd);
    const safeMaxCost = Number.isFinite(maxCostUsd) && maxCostUsd >= 0 ? maxCostUsd : 0;

    const candidates = (opts.adapters ?? getAdaptersForCapability<TIn, TOut>(opts.capability)).slice().sort((a, b) => a.tier - b.tier);

    let lastEnvelope: CapabilityEnvelope<TOut> | null = null;

    for (const adapter of candidates) {
        if (!isTierEnabled(policy, adapter.tier)) {
            continue;
        }
        if (policy.pinned_adapters.length > 0 && !policy.pinned_adapters.includes(adapter.id)) {
            continue;
        }

        // Per-adapter circuit breaker check
        const br = breakers.get(adapter.id);
        if (br && br.openUntilMs > nowMs()) {
            continue;
        }

        // Validate input against adapter Zod contract before any I/O
        const parsedInput = adapter.inputSchema.safeParse(opts.input);
        if (!parsedInput.success) {
            continue;
        }

        // Tier 1 free quota guard
        if (adapter.tier === 1) {
            const hasQuota = await freeQuota.canConsume(policy.daily_free_soft_cap);
            if (!hasQuota) {
                continue;
            }
        }

        // Tier 2 paid budget & maxCost pre-flight guard
        const estCost = adapter.estimateCostUsd(parsedInput.data);
        if (adapter.tier === 2) {
            if (!snapshot.allowance.allowed || estCost > safeMaxCost) {
                const blockedEnv = settleRawEnvelope<TOut>({
                    capability: opts.capability,
                    tier: adapter.tier,
                    adapterId: adapter.id,
                    usageModelKind: adapter.usageModelKind,
                    latencyMs: 0,
                    budgetBlocked: true,
                    httpStatus: null,
                    errorCode: !snapshot.allowance.allowed ? 'ALLOWANCE_DENIED' : 'MAX_COST_EXCEEDED',
                });
                recordExternalProviderTelemetry(tenantId, adapter.provider, adapter.endpointSlug, triggerSource, blockedEnv, opts.telemetrySink);
                lastEnvelope = blockedEnv;
                continue;
            }
        }

        const monidReq = adapter.toMonidRequest(parsedInput.data, {
            tenantId,
            capability: opts.capability,
            maxCostUsd: safeMaxCost,
            signal: opts.signal,
            monidTransport,
        });

        let rawResp: MonidRawResponse;
        const startedAt = nowMs();
        try {
            rawResp = await monidTransport(monidReq, opts.signal);
        } catch (err) {
            const code = err instanceof Error ? err.message : 'TRANSPORT_ERROR';
            const env = settleRawEnvelope<TOut>({
                capability: opts.capability,
                tier: adapter.tier,
                adapterId: adapter.id,
                usageModelKind: adapter.usageModelKind,
                latencyMs: nowMs() - startedAt,
                transportError: true,
                httpStatus: null,
                errorCode: code.slice(0, 80),
            });
            recordExternalProviderTelemetry(tenantId, adapter.provider, adapter.endpointSlug, triggerSource, env, opts.telemetrySink);
            lastEnvelope = env;
            // Missing API key or aborted signal should not trip breaker noisily, just try next
            continue;
        }

        if (rawResp.blocked) {
            const env = settleRawEnvelope<TOut>({
                capability: opts.capability,
                tier: adapter.tier,
                adapterId: adapter.id,
                usageModelKind: adapter.usageModelKind,
                latencyMs: rawResp.latencyMs,
                budgetBlocked: true,
                httpStatus: rawResp.httpStatus,
                errorCode: 'MONID_BLOCKED',
            });
            recordExternalProviderTelemetry(tenantId, adapter.provider, adapter.endpointSlug, triggerSource, env, opts.telemetrySink);
            lastEnvelope = env;
            continue;
        }

        if (rawResp.httpStatus < 200 || rawResp.httpStatus >= 300) {
            const env = settleRawEnvelope<TOut>({
                capability: opts.capability,
                tier: adapter.tier,
                adapterId: adapter.id,
                usageModelKind: adapter.usageModelKind,
                latencyMs: rawResp.latencyMs,
                httpStatus: rawResp.httpStatus,
            });
            tripBreaker(breakers, adapter.id, policy, nowMs());
            recordExternalProviderTelemetry(tenantId, adapter.provider, adapter.endpointSlug, triggerSource, env, opts.telemetrySink);
            lastEnvelope = env;
            continue;
        }

        const extracted = adapter.extractRawData(rawResp.body);
        const parsedOut = adapter.outputSchema.safeParse(extracted);
        if (!parsedOut.success) {
            const rawTopKeys =
                rawResp.body && typeof rawResp.body === 'object' && !Array.isArray(rawResp.body)
                    ? Object.keys(rawResp.body as Record<string, unknown>).slice(0, 8)
                    : [Array.isArray(rawResp.body) ? 'array' : typeof rawResp.body];
            const rawObj =
                rawResp.body && typeof rawResp.body === 'object' && !Array.isArray(rawResp.body)
                    ? (rawResp.body as Record<string, unknown>)
                    : null;
            const outField = rawObj?.output ?? rawObj?.data;
            const outObj =
                outField && typeof outField === 'object' && !Array.isArray(outField)
                    ? (outField as Record<string, unknown>)
                    : null;
            const outKeys = outObj
                ? Object.keys(outObj).slice(0, 8)
                : outField !== undefined
                  ? [Array.isArray(outField) ? `array(${outField.length})` : typeof outField]
                  : [];
            const innerData = outObj?.data;
            const innerDataShape =
                innerData === undefined
                    ? ''
                    : innerData === null
                      ? 'data=null'
                      : Array.isArray(innerData)
                        ? `data=array(${innerData.length})`
                        : typeof innerData === 'object'
                          ? `data={${Object.keys(innerData as Record<string, unknown>).slice(0, 6).join(',')}}`
                          : `data=${typeof innerData}:${String(innerData).slice(0, 40)}`;
            const errHint =
                typeof rawObj?.error === 'string'
                    ? rawObj.error.slice(0, 60)
                    : typeof rawObj?.message === 'string'
                      ? rawObj.message.slice(0, 60)
                      : typeof rawObj?.status === 'string'
                        ? `status=${rawObj.status}`
                        : '';
            const issueSummaries = parsedOut.error.issues
                .slice(0, 5)
                .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`);
            logger.warn('External provider schema drift detected', {
                capability: opts.capability,
                adapterId: adapter.id,
                rawTopKeys,
                outKeys,
                innerDataShape,
                errHint,
                issues: issueSummaries,
            });
            const firstPath = parsedOut.error.issues[0]?.path.join('.') || 'root';
            const diagParts = [
                firstPath,
                ...(innerDataShape ? [innerDataShape] : [`out=${outKeys.join(',')}`]),
                ...(errHint ? [errHint] : []),
            ];
            const env = settleRawEnvelope<TOut>({
                capability: opts.capability,
                tier: adapter.tier,
                adapterId: adapter.id,
                usageModelKind: adapter.usageModelKind,
                latencyMs: rawResp.latencyMs,
                httpStatus: rawResp.httpStatus,
                schemaDrift: true,
                errorCode: `SCHEMA_DRIFT(${diagParts.join(' | ').slice(0, 140)})`,
            });
            tripBreaker(breakers, adapter.id, policy, nowMs());
            recordExternalProviderTelemetry(tenantId, adapter.provider, adapter.endpointSlug, triggerSource, env, opts.telemetrySink);
            lastEnvelope = env;
            continue;
        }

        // Valid 2xx response — reset breaker
        breakers.delete(adapter.id);

        const count = adapter.countResults(parsedOut.data);
        const env = settleRawEnvelope<TOut>({
            capability: opts.capability,
            tier: adapter.tier,
            adapterId: adapter.id,
            usageModelKind: adapter.usageModelKind,
            latencyMs: rawResp.latencyMs,
            httpStatus: rawResp.httpStatus,
            parsedPayload: parsedOut.data,
            resultCount: count,
            rawCostUsd: rawResp.costUsd,
            estimatedCostUsd: estCost,
        });

        if (adapter.tier === 1) {
            await freeQuota.recordConsumed(count === 0);
        }

        recordExternalProviderTelemetry(tenantId, adapter.provider, adapter.endpointSlug, triggerSource, env, opts.telemetrySink);

        if (env.status === 'ok' && policy.raw_cache_ttl_sec > 0) {
            await rawCache.set(opts.capability, opts.input, policy.raw_cache_ttl_sec, {
                adapterId: adapter.id,
                tier: adapter.tier,
                resultCount: count,
                payload: parsedOut.data,
                cachedAt: new Date(nowMs()).toISOString(),
            });
        }

        return env;
    }

    if (lastEnvelope) {
        return lastEnvelope;
    }

    return settleRawEnvelope<TOut>({
        capability: opts.capability,
        tier: 0,
        adapterId: 'none:disabled',
        usageModelKind: 'FREE',
        latencyMs: 0,
        budgetBlocked: true,
        httpStatus: null,
        errorCode: 'NO_ELIGIBLE_ADAPTER',
    });
}

function tripBreaker(
    breakers: Map<string, AdapterBreakerState>,
    adapterId: string,
    policy: ExternalProviderPolicy,
    now: number,
): void {
    const prev = breakers.get(adapterId) ?? { consecutiveFailures: 0, openUntilMs: 0 };
    const nextCount = prev.consecutiveFailures + 1;
    const openUntilMs =
        nextCount >= policy.breaker_fail_threshold ? now + policy.breaker_cooldown_sec * 1000 : 0;
    breakers.set(adapterId, { consecutiveFailures: nextCount, openUntilMs });
}

export function invalidateExternalPolicyCache(tenantId?: string): void {
    defaultPolicyCache.invalidate(tenantId);
}

export function resetDefaultProviderMeshState(): void {
    defaultPolicyCache.clear();
    defaultBreakers.clear();
}
