/**
 * Non-blocking telemetry & economics emitter for the External Provider Mesh.
 *
 * - Emits strictly numeric `units` maps to CMS POST /internal/ai-spend/events
 *   (matching CMS aiSpendController.go's non-negative float64 unit validator).
 * - Emits hourly adapter health + latency rollups to CMS
 *   POST /internal/external-providers/health.
 * - Updates Prometheus counters/histograms in src/observability/metrics.ts.
 */
import { randomUUID } from 'node:crypto';
import { cmsClient } from '../cms/client.js';
import {
    externalProviderCallsTotal,
    externalProviderLatencyMs,
    externalProviderSchemaDriftTotal,
} from '../observability/metrics.js';
import type { CapabilityEnvelope } from './types.js';

export interface ExternalSpendEventPayload {
    event_id: string;
    occurred_at: string;
    tenant_id: string;
    spend_class: 'external_data';
    operation: string;
    provider: string;
    model: string;
    units: Record<string, number>;
    cached: boolean;
    trigger_source: string;
    source_service: 'aggregation';
}

export interface ExternalTelemetrySink {
    emitSpendEvent(event: ExternalSpendEventPayload): Promise<void>;
    emitHealthRollup(tenantId: string, rollup: Record<string, unknown>): Promise<void>;
}

const defaultSink: ExternalTelemetrySink = {
    async emitSpendEvent(event) {
        await cmsClient.emitExternalSpendEvents({ events: [{ ...event }] });
    },
    async emitHealthRollup(tenantId, rollup) {
        await cmsClient.reportExternalAdapterHealth({ tenant_id: tenantId, rollups: [rollup] });
    },
};

export function buildExternalSpendEvent<T>(
    tenantId: string,
    provider: string,
    model: string,
    triggerSource: string,
    env: CapabilityEnvelope<T>,
): ExternalSpendEventPayload {
    const settledNum = env.settled_cost_usd !== null ? Number(env.settled_cost_usd) : 0;
    const settledZero = env.settled_zero_reason !== null || settledNum === 0 ? 1 : 0;

    // Strictly numeric non-negative values required by CMS InternalIngestAISpendEvents
    const units: Record<string, number> = {
        calls: 1,
        results: Math.max(0, env.result_count),
        latency_ms: Math.max(0, env.latency_ms),
        settled_zero: settledZero,
        settled_cost_usd: Number.isFinite(settledNum) && settledNum >= 0 ? settledNum : 0,
    };
    if (env.provider_http_status !== null && env.provider_http_status >= 0) {
        units.provider_http_status = env.provider_http_status;
    }

    return {
        event_id: randomUUID(),
        occurred_at: new Date().toISOString(),
        tenant_id: tenantId || 'default',
        spend_class: 'external_data',
        operation: env.capability,
        provider: provider.slice(0, 64),
        model: model.slice(0, 160),
        units,
        cached: env.cached,
        trigger_source: (triggerSource || 'external_provider_mesh').slice(0, 64),
        source_service: 'aggregation',
    };
}

export function recordExternalProviderTelemetry<T>(
    tenantId: string,
    provider: string,
    model: string,
    triggerSource: string,
    env: CapabilityEnvelope<T>,
    sink: ExternalTelemetrySink = defaultSink,
): void {
    externalProviderCallsTotal.inc({
        capability: env.capability,
        adapter: env.adapter_id,
        tier: String(env.tier_used),
        status: env.status,
    });
    if (!env.cached) {
        externalProviderLatencyMs.observe(
            { capability: env.capability, adapter: env.adapter_id, tier: String(env.tier_used) },
            env.latency_ms,
        );
    }
    if (env.status === 'schema_drift') {
        externalProviderSchemaDriftTotal.inc({
            capability: env.capability,
            adapter: env.adapter_id,
        });
    }

    const spendEvent = buildExternalSpendEvent(tenantId, provider, model, triggerSource, env);
    const hourStart = new Date();
    hourStart.setUTCMinutes(0, 0, 0);

    const rollup = {
        window_start: hourStart.toISOString(),
        capability: env.capability,
        adapter_id: env.adapter_id,
        tier: env.tier_used,
        calls_total: 1,
        calls_ok: env.status === 'ok' ? 1 : 0,
        calls_empty: env.status === 'empty' ? 1 : 0,
        calls_rate_limited: env.status === 'rate_limited' ? 1 : 0,
        calls_schema_drift: env.status === 'schema_drift' ? 1 : 0,
        calls_provider_err: env.status === 'provider_error' || env.status === 'transport_error' ? 1 : 0,
        calls_budget_blocked: env.status === 'budget_blocked' ? 1 : 0,
        calls_cached: env.cached ? 1 : 0,
        p50_latency_ms: env.cached ? null : env.latency_ms,
        p95_latency_ms: env.cached ? null : env.latency_ms,
        settled_cost_usd: env.settled_cost_usd ?? '0.000000000000',
        ready_items_yielded: env.status === 'ok' ? env.result_count : 0,
    };

    // Fire-and-forget bounded telemetry; never fails or delays ingestion
    void sink.emitSpendEvent(spendEvent).catch(() => undefined);
    void sink.emitHealthRollup(tenantId || 'default', rollup).catch(() => undefined);
}
