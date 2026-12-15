import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

const mocks = vi.hoisted(() => {
    const queueGetJobCounts = vi.fn().mockResolvedValue({
        waiting: 1,
        active: 2,
        completed: 3,
        failed: 0,
        delayed: 0,
    });
    const queueClean = vi.fn().mockResolvedValue([]);
    const queueDrain = vi.fn().mockResolvedValue(undefined);
    const queueGetActive = vi.fn().mockResolvedValue([]);
    const workers = [
        {
            pause: vi.fn().mockResolvedValue(undefined),
            resume: vi.fn().mockResolvedValue(undefined),
        },
        {
            pause: vi.fn().mockResolvedValue(undefined),
            resume: vi.fn().mockResolvedValue(undefined),
        },
    ];

    return {
        queueGetJobCounts,
        queueClean,
        queueDrain,
        queueGetActive,
        workers,
        getAllWorkers: vi.fn(() => workers),
    };
});

vi.mock('../../src/queues/index.js', () => ({
    QUEUE_NAMES: {
        FETCH: 'fetch-queue',
        NORMALIZE: 'normalize-queue',
        MEDIA: 'media-queue',
        AI: 'ai-queue',
        ATOMIZATION: 'atomization-queue',
        ATOMIZATION_SWEEP: 'atomization-sweep-queue',
        STORAGE_SWEEP: 'storage-sweep-queue',
        RECONCILE: 'reconcile-queue',
        QUALITY_REENCODE: 'quality-reencode-queue',
        DISCOVERY: 'discovery-queue',
        DISCOVERY_SWEEP: 'discovery-sweep-queue',
        SOURCE_GRAPH: 'source-graph-queue',
        NEWS_CIRCULATION: 'news-circulation-queue',
        DLQ: 'aggregation-dlq',
    },
    getQueue: vi.fn().mockImplementation(() => ({
        add: vi.fn().mockResolvedValue({ id: 'dlq-job-123' }),
        getJobCounts: mocks.queueGetJobCounts,
        getJob: vi.fn().mockResolvedValue(null),
        clean: mocks.queueClean,
        drain: mocks.queueDrain,
        getActive: mocks.queueGetActive,
    })),
}));

vi.mock('../../src/workers/index.js', () => ({
    getAllWorkers: mocks.getAllWorkers,
    syncDiscoverySweeper: vi.fn().mockResolvedValue(undefined),
    syncNewsCirculationSweeper: vi.fn().mockResolvedValue(undefined),
    syncRepeatableSweepers: vi.fn().mockResolvedValue(undefined),
    syncSourceGraphSweeper: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/storage/client.js', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../src/storage/client.js')>(),
    computeStorageUsage: vi.fn().mockResolvedValue({ usedBytes: 4096, objectCount: 7, byArtifactType: { media: 4096 } }),
    listAllObjects: vi.fn(async function* () {
        yield [{ Key: 'content/11111111-2222-3333-4444-555555555555/processed.mp4', Size: 4096 }];
    }),
    isColdTierConfigured: vi.fn().mockReturnValue(false),
}));

vi.mock('../../src/services/scheduler.service.js', () => ({
    scheduler: {
        triggerPoll: vi.fn().mockResolvedValue('job-123'),
        getScheduledJobs: vi.fn().mockResolvedValue([]),
    },
}));

vi.mock('../../src/services/rate-limiter.js', () => ({
    rateLimiter: {
        getRateLimits: vi.fn().mockReturnValue({}),
        getRateLimitStatus: vi.fn().mockResolvedValue({
            current: 0,
            max: 60,
            remaining: 60,
            windowMs: 60000,
        }),
    },
}));

vi.mock('../../src/services/itunes-search.js', () => ({
    itunesSearch: {
        isEnabled: vi.fn().mockReturnValue(false),
        searchPodcasts: vi.fn().mockResolvedValue({}),
    },
}));

function makeJwt(
    payload: Record<string, unknown>,
    secret: string
): string {
    const header = Buffer.from(
        JSON.stringify({ alg: 'HS256', typ: 'JWT' })
    ).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = createHmac('sha256', secret)
        .update(`${header}.${body}`)
        .digest('base64url');
    return `${header}.${body}.${signature}`;
}

async function buildServer(): Promise<FastifyInstance> {
    vi.resetModules();

    process.env.CMS_BASE_URL = 'http://localhost:8080/internal';
    process.env.CMS_AGGREGATION_SERVICE_TOKEN = 'test-token';
    process.env.CMS_SERVICE_TOKEN = '';
    process.env.AGGREGATION_CMS_SERVICE_TOKEN = 'storage-read-token';
    process.env.INTERNAL_SERVICE_TOKEN = 'storage-read-token';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.STORAGE_ENDPOINT = 'http://localhost:9000';
    process.env.STORAGE_BUCKET = 'test-bucket';
    process.env.STORAGE_ACCESS_KEY = 'key';
    process.env.STORAGE_SECRET_KEY = 'secret';
    process.env.STORAGE_PUBLIC_URL = 'http://localhost:9000';
    process.env.ENRICHMENT_BASE_URL = 'http://localhost:5050';
    process.env.ENRICHMENT_SERVICE_TOKEN = 'test-enrichment-token';
    process.env.JWT_SECRET = 'test-jwt-secret';
    process.env.ADMIN_JWT_ISSUER = 'cms-service';
    process.env.ADMIN_JWT_AUDIENCE = 'platform-console';
    process.env.ADMIN_ALLOWED_ROLES = 'admin,manager';
    process.env.PLATFORM_CONSOLE_ORIGINS = 'http://localhost:3005';
    process.env.AGGREGATION_AUTOMATION_TOKEN = 'cms-automation-token';

    const { createServer, registerRoutes } = await import('../../src/server/index.js');
    const fastify = createServer();
    await registerRoutes(fastify);
    return fastify;
}

describe('Admin auth and route protections', () => {
    afterEach(async () => {
        vi.clearAllMocks();
    });

    it('exposes only read-only bucket totals to the CMS service credential', async () => {
        const server = await buildServer();
        try {
            const anonymous = await server.inject({ method: 'GET', url: '/internal/storage/stats' });
            expect(anonymous.statusCode).toBe(401);
            const wrong = await server.inject({ method: 'GET', url: '/internal/storage/stats', headers: { authorization: 'Bearer wrong' } });
            expect(wrong.statusCode).toBe(401);
            const read = await server.inject({ method: 'GET', url: '/internal/storage/stats', headers: { authorization: 'Bearer storage-read-token' } });
            expect(read.statusCode).toBe(200);
            expect(read.json()).toMatchObject({ used_bytes: 4096, object_count: 7, cold_enabled: false });
            const admin = await server.inject({ method: 'GET', url: '/admin/storage/stats', headers: { authorization: 'Bearer storage-read-token' } });
            expect(admin.statusCode).toBe(401);
            expect(mocks.queueClean).not.toHaveBeenCalled();
            expect(mocks.queueDrain).not.toHaveBeenCalled();
        } finally { await server.close(); }
    });

    it('gates /internal/storage/inventory with internal service auth', async () => {
        const server = await buildServer();
        try {
            const anonymous = await server.inject({ method: 'GET', url: '/internal/storage/inventory' });
            expect(anonymous.statusCode).toBe(401);
            const wrong = await server.inject({ method: 'GET', url: '/internal/storage/inventory', headers: { authorization: 'Bearer wrong' } });
            expect(wrong.statusCode).toBe(401);
            const ok = await server.inject({ method: 'GET', url: '/internal/storage/inventory', headers: { authorization: 'Bearer storage-read-token' } });
            expect(ok.statusCode).toBe(200);
            expect(ok.json()).toMatchObject({
                complete: true,
                scanned_object_count: 1,
                cold_enabled: false,
            });
        } finally { await server.close(); }
    });

    it('keeps /health public', async () => {
        const server = await buildServer();
        const response = await server.inject({
            method: 'GET',
            url: '/health',
        });
        expect(response.statusCode).toBe(200);
        await server.close();
    });

    it('returns 401 when admin token is missing', async () => {
        const server = await buildServer();
        const response = await server.inject({
            method: 'GET',
            url: '/admin/queues',
        });
        expect(response.statusCode).toBe(401);
        await server.close();
    });

    it('returns 401 for invalid signature', async () => {
        const server = await buildServer();
        const token = makeJwt(
            {
                iss: 'cms-service',
                aud: 'platform-console',
                role: 'admin',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'wrong-secret'
        );

        const response = await server.inject({
            method: 'GET',
            url: '/admin/queues',
            headers: { authorization: `Bearer ${token}` },
        });
        expect(response.statusCode).toBe(401);
        await server.close();
    });

    it('returns 403 for disallowed role', async () => {
        const server = await buildServer();
        const token = makeJwt(
            {
                iss: 'cms-service',
                aud: 'platform-console',
                role: 'agent',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'test-jwt-secret'
        );

        const response = await server.inject({
            method: 'GET',
            url: '/admin/queues',
            headers: { authorization: `Bearer ${token}` },
        });
        expect(response.statusCode).toBe(403);
        await server.close();
    });

    it('allows admin and manager roles', async () => {
        const server = await buildServer();
        const adminToken = makeJwt(
            {
                iss: 'cms-service',
                aud: 'platform-console',
                role: 'admin',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'test-jwt-secret'
        );
        const managerToken = makeJwt(
            {
                iss: 'cms-service',
                aud: 'platform-console',
                role: 'manager',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'test-jwt-secret'
        );

        const adminResponse = await server.inject({
            method: 'GET',
            url: '/admin/queues',
            headers: { authorization: `Bearer ${adminToken}` },
        });
        const managerResponse = await server.inject({
            method: 'GET',
            url: '/admin/queues',
            headers: { authorization: `Bearer ${managerToken}` },
        });

        expect(adminResponse.statusCode).toBe(200);
        expect(managerResponse.statusCode).toBe(200);
        await server.close();
    });

    it('rejects the legacy atomization sweep even for the CMS automation credential', async () => {
        const server = await buildServer();
        const allowed = await server.inject({
            method: 'POST',
            url: '/admin/atomization/sweep-now',
            headers: { authorization: 'Bearer cms-automation-token' },
        });
        const denied = await server.inject({
            method: 'GET',
            url: '/admin/queues',
            headers: { authorization: 'Bearer cms-automation-token' },
        });
        expect(allowed.statusCode).toBe(410);
        expect(denied.statusCode).toBe(401);
        await server.close();
    });

    it('rejects browser-selected direct atomization targets', async () => {
        const server = await buildServer();
        const token = makeJwt(
            { iss: 'cms-service', aud: 'platform-console', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 },
            'test-jwt-secret'
        );
        const response = await server.inject({
            method: 'POST',
            url: '/admin/atomization/parents/11111111-1111-4111-8111-111111111111/atomize',
            headers: { authorization: `Bearer ${token}` },
            payload: { contentItemId: '11111111-1111-4111-8111-111111111111' },
        });
        expect(response.statusCode).toBe(410);
        await server.close();
    });

    it('rejects destructive queue purge without touching workers or queues', async () => {
        const server = await buildServer();
        const token = makeJwt(
            {
                iss: 'cms-service',
                aud: 'platform-console',
                role: 'admin',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'test-jwt-secret'
        );

        const response = await server.inject({
            method: 'POST',
            url: '/admin/queues/purge',
            headers: { authorization: `Bearer ${token}` },
            payload: {
                queue: 'fetch-queue',
                states: ['active', 'failed'],
            },
        });

        expect(response.statusCode).toBe(410);
        expect(mocks.getAllWorkers).not.toHaveBeenCalled();
        for (const worker of mocks.workers) {
            expect(worker.pause).not.toHaveBeenCalled();
            expect(worker.resume).not.toHaveBeenCalled();
        }

        await server.close();
    });

    it('sets CORS headers for allowed origin and blocks disallowed origin', async () => {
        const server = await buildServer();
        const token = makeJwt(
            {
                iss: 'cms-service',
                aud: 'platform-console',
                role: 'admin',
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
            'test-jwt-secret'
        );

        const allowedOriginResponse = await server.inject({
            method: 'OPTIONS',
            url: '/admin/queues',
            headers: {
                origin: 'http://localhost:3005',
                authorization: `Bearer ${token}`,
                'access-control-request-method': 'GET',
                'access-control-request-headers': 'authorization,content-type',
            },
        });
        expect(allowedOriginResponse.statusCode).toBe(204);
        expect(allowedOriginResponse.headers['access-control-allow-origin']).toBe(
            'http://localhost:3005'
        );

        const disallowedOriginResponse = await server.inject({
            method: 'OPTIONS',
            url: '/admin/queues',
            headers: {
                origin: 'http://malicious.example',
                authorization: `Bearer ${token}`,
                'access-control-request-method': 'GET',
                'access-control-request-headers': 'authorization,content-type',
            },
        });
        expect(disallowedOriginResponse.headers['access-control-allow-origin']).toBeUndefined();
        await server.close();
    });
});
