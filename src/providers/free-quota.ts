/**
 * UTC sliding-window quota guard for Monid Simple Free Tools (sft).
 *
 * Monid SFT enforces 50/hr and 200/day shared across social platforms (300/day
 * total, resetting 00:00 UTC). Empty/zero-cost responses do NOT burn quota.
 */
import { getRedisConnection } from '../queues/redis.js';

export interface QuotaStore {
    get(key: string): Promise<string | null>;
    incr(key: string): Promise<number>;
    expire(key: string, seconds: number): Promise<unknown>;
}

const HOURLY_CAP = 50;

export class FreeQuotaTracker {
    constructor(
        private readonly storeProvider: () => QuotaStore | null = defaultQuotaStore,
        private readonly nowProvider: () => Date = () => new Date(),
    ) {}

    private keys(): { hourKey: string; dayKey: string } {
        const iso = this.nowProvider().toISOString();
        const day = iso.slice(0, 10);       // YYYY-MM-DD (UTC)
        const hour = iso.slice(0, 13);      // YYYY-MM-DDTHH (UTC)
        return {
            hourKey: `ext:quota:sft:h:${hour}`,
            dayKey: `ext:quota:sft:d:${day}`,
        };
    }

    async canConsume(dailySoftCap: number): Promise<boolean> {
        if (dailySoftCap <= 0) return false;
        try {
            const store = this.storeProvider();
            if (!store) return true;
            const { hourKey, dayKey } = this.keys();
            const [hourRaw, dayRaw] = await Promise.all([store.get(hourKey), store.get(dayKey)]);
            const hourUsed = hourRaw ? Number(hourRaw) : 0;
            const dayUsed = dayRaw ? Number(dayRaw) : 0;
            return hourUsed < HOURLY_CAP && dayUsed < dailySoftCap;
        } catch {
            return true;
        }
    }

    async recordConsumed(wasZeroCostMiss: boolean): Promise<void> {
        if (wasZeroCostMiss) return;
        try {
            const store = this.storeProvider();
            if (!store) return;
            const { hourKey, dayKey } = this.keys();
            await Promise.all([
                store.incr(hourKey).then(() => store.expire(hourKey, 7200)),
                store.incr(dayKey).then(() => store.expire(dayKey, 172800)),
            ]);
        } catch {
            // Never crash fetch on quota counter write failure
        }
    }
}

function defaultQuotaStore(): QuotaStore | null {
    try {
        return getRedisConnection();
    } catch {
        return null;
    }
}
