/**
 * Shared normalization utilities for External Provider Mesh contracts.
 */
import type { CapabilityEnvelope } from '../types.js';

export function normalizeNfcText(raw: unknown, maxLen?: number): string {
    if (typeof raw !== 'string') return '';
    // Strip ASCII control chars except newline/tab, normalize Unicode NFC.
    let s = raw.normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
    if (maxLen && s.length > maxLen) {
        s = s.slice(0, maxLen);
    }
    return s;
}

export function normalizeIsoDate(raw: unknown): string | undefined {
    if (raw === null || raw === undefined || raw === '') return undefined;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        // Distinguish seconds vs milliseconds
        const ms = raw > 1e12 ? raw : raw * 1000;
        const d = new Date(ms);
        return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
    }
    if (typeof raw === 'string') {
        const num = Number(raw);
        if (raw.trim() !== '' && Number.isFinite(num) && /^\d+(\.\d+)?$/.test(raw.trim())) {
            const ms = num > 1e12 ? num : num * 1000;
            const d = new Date(ms);
            return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
        }
        const d = new Date(raw);
        return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
    }
    return undefined;
}

export function buildProviderProvenance<T>(env: Pick<CapabilityEnvelope<T>, 'adapter_id' | 'tier_used' | 'cached' | 'settled_cost_usd'>): Record<string, unknown> {
    return {
        adapter_id: env.adapter_id,
        tier_used: env.tier_used,
        cached: env.cached,
        settled_cost_usd: env.settled_cost_usd,
    };
}
