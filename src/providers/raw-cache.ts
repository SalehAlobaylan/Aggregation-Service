/**
 * Bounded TTL raw-payload cache (adapted from OpenGrowth raw/ caching).
 * Stores validated normalized outputs keyed by sha256(capability + params) so
 * repeat discovery runs and Feed Lab experiments incur $0.00 upstream cost.
 */
import { createHash } from 'node:crypto';
import { getRedisConnection } from '../queues/redis.js';

const MAX_CACHE_VALUE_BYTES = 256 * 1024; // 256 KiB cap
const KEY_PREFIX = 'ext:raw:v1:';

export interface RawCacheStore {
    get(key: string): Promise<string | null>;
    setex(key: string, ttlSec: number, value: string): Promise<unknown>;
}

export interface CachedPayloadRecord<T> {
    adapterId: string;
    tier: 0 | 1 | 2 | 3;
    resultCount: number;
    payload: T;
    cachedAt: string;
}

export function computeRawCacheKey(capability: string, input: unknown): string {
    const canonical = JSON.stringify({ capability, input });
    const digest = createHash('sha256').update(canonical).digest('hex');
    return `${KEY_PREFIX}${digest}`;
}

export class RawPayloadCache {
    constructor(private readonly storeProvider: () => RawCacheStore | null = defaultRedisStore) {}

    async get<T>(capability: string, input: unknown): Promise<CachedPayloadRecord<T> | null> {
        try {
            const store = this.storeProvider();
            if (!store) return null;
            const raw = await store.get(computeRawCacheKey(capability, input));
            if (!raw) return null;
            return JSON.parse(raw) as CachedPayloadRecord<T>;
        } catch {
            return null;
        }
    }

    async set<T>(capability: string, input: unknown, ttlSec: number, record: CachedPayloadRecord<T>): Promise<void> {
        if (ttlSec <= 0) return;
        try {
            const serialized = JSON.stringify(record);
            if (Buffer.byteLength(serialized, 'utf8') > MAX_CACHE_VALUE_BYTES) {
                return;
            }
            const store = this.storeProvider();
            if (!store) return;
            await store.setex(computeRawCacheKey(capability, input), ttlSec, serialized);
        } catch {
            // Fail open: cache errors never break ingestion
        }
    }
}

function defaultRedisStore(): RawCacheStore | null {
    try {
        return getRedisConnection();
    } catch {
        return null;
    }
}
