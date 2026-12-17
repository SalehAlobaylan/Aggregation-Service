/**
 * 60-second TTL cache for CMS-owned External Provider Policies.
 *
 * FAIL-CLOSED INVARIANT: when CMS is unreachable and no cached snapshot exists,
 * returns Tier-0-only policies (tier1FreeEnabled=false, tier2PaidEnabled=false)
 * so zero unapproved paid calls can ever fire.
 */
import { cmsClient } from '../cms/client.js';
import type {
    CapabilityName,
    ExternalProviderPolicy,
    ExternalProviderPolicySnapshot,
} from './types.js';

const POLICY_TTL_MS = 60_000;

export function failClosedPolicy(tenantId: string, capability: CapabilityName): ExternalProviderPolicy {
    return {
        tenant_id: tenantId,
        capability,
        tier0_enabled: true,
        tier1_free_enabled: false,
        tier2_paid_enabled: false,
        tier3_official_enabled: true,
        pinned_adapters: [],
        max_cost_per_call_usd: '0.000000000000',
        daily_free_soft_cap: 0,
        raw_cache_ttl_sec: 1800,
        breaker_fail_threshold: 5,
        breaker_cooldown_sec: 300,
        version: 0,
    };
}

export type PolicyFetcher = (tenantId: string) => Promise<{
    tenant_id: string;
    schema_ready: boolean;
    policies: ExternalProviderPolicy[];
    allowance: { allowed: boolean; reason?: string; cap_usd?: number | null; spend_usd?: number; remaining_usd?: number | null };
}>;

export class ExternalPolicyCache {
    private readonly cache = new Map<string, ExternalProviderPolicySnapshot>();

    constructor(
        private readonly fetcher: PolicyFetcher = (tenantId) => cmsClient.getExternalProviderPolicies(tenantId),
        private readonly nowMs: () => number = () => Date.now(),
    ) {}

    async getSnapshot(tenantId = 'default'): Promise<ExternalProviderPolicySnapshot> {
        const now = this.nowMs();
        const cached = this.cache.get(tenantId);
        if (cached && now - cached.fetched_at_ms < POLICY_TTL_MS) {
            return cached;
        }
        try {
            const resp = await this.fetcher(tenantId);
            const map = new Map<CapabilityName, ExternalProviderPolicy>();
            for (const p of resp.policies ?? []) {
                map.set(p.capability, p);
            }
            const snap: ExternalProviderPolicySnapshot = {
                tenant_id: resp.tenant_id || tenantId,
                schema_ready: Boolean(resp.schema_ready),
                policies: map,
                allowance: resp.allowance ?? { allowed: false, reason: 'unavailable' },
                fetched_at_ms: now,
            };
            this.cache.set(tenantId, snap);
            return snap;
        } catch {
            // If we have a previously fetched snapshot, keep it only for Tier-0 safety;
            // on cold start or unreachable CMS, fail closed to Tier-0-only.
            return {
                tenant_id: tenantId,
                schema_ready: false,
                policies: new Map(),
                allowance: { allowed: false, reason: 'cms_policy_unreachable' },
                fetched_at_ms: now,
            };
        }
    }

    invalidate(tenantId?: string): void {
        if (tenantId) {
            this.cache.delete(tenantId);
            return;
        }
        this.cache.clear();
    }

    clear(): void {
        this.cache.clear();
    }
}
