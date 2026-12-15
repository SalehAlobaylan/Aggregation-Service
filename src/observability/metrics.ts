/**
 * Prometheus metrics for aggregation service
 * Phase 4: Enhanced metrics with consistent naming
 */
import client from 'prom-client';

// Create a Registry
export const registry = new client.Registry();

// Add default metrics (process CPU, memory, etc.)
client.collectDefaultMetrics({ register: registry });

// ============================================================================
// JOB METRICS
// ============================================================================

/**
 * Counter: Total jobs processed by queue and status
 */
export const jobsTotal = new client.Counter({
    name: 'aggregation_jobs_total',
    help: 'Total number of jobs processed',
    labelNames: ['queue', 'status'] as const,
    registers: [registry],
});

/**
 * Gauge: Current queue depth by queue name
 */
export const queueDepth = new client.Gauge({
    name: 'aggregation_queue_depth',
    help: 'Current number of jobs in queue',
    labelNames: ['queue'] as const,
    registers: [registry],
});

/**
 * Histogram: Job duration in seconds
 */
export const jobDuration = new client.Histogram({
    name: 'aggregation_job_duration_seconds',
    help: 'Job processing duration in seconds',
    labelNames: ['queue', 'source_type'] as const,
    buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 900, 1800, 3600, 7200, 14400, 28800],
    registers: [registry],
});

/** External media children are the actual compute consumers, not Node alone. */
export const managedChildren = new client.Gauge({
    name: 'aggregation_managed_children_active',
    help: 'External media children currently owned by this role',
    labelNames: ['operation'] as const,
    registers: [registry],
});

export const managedProcessTerminations = new client.Counter({
    name: 'aggregation_managed_process_terminations_total',
    help: 'Managed child process group terminations by escalation stage',
    labelNames: ['operation', 'signal'] as const,
    registers: [registry],
});

export const resourcePermits = new client.Gauge({
    name: 'aggregation_resource_permit_weight',
    help: 'Weighted compute permits held by workload and lane',
    labelNames: ['workload', 'lane'] as const,
    registers: [registry],
});

export const resourceDeferrals = new client.Counter({
    name: 'aggregation_resource_deferrals_total',
    help: 'Media effects deferred before starting because no permit was available',
    labelNames: ['workload', 'lane'] as const,
    registers: [registry],
});

/** Oldest eligible Media work observed by the queue metrics collector. */
export const mediaEligibleWorkAge = new client.Gauge({
    name: 'aggregation_media_eligible_work_age_seconds',
    help: 'Age of the oldest waiting Media or atomization job eligible for executor capacity',
    registers: [registry],
});

/** Redis admission reports the shared compute domain's current utilization. */
export const mediaPermitSaturation = new client.Gauge({
    name: 'aggregation_media_permit_saturation',
    help: 'Fraction of the shared Media compute permit capacity currently held',
    registers: [registry],
});

export const contentStageLeaseRenewals = new client.Counter({
    name: 'aggregation_content_stage_lease_renewals_total',
    help: 'Content-stage lease renewal attempts by stage and outcome',
    labelNames: ['stage', 'outcome'] as const,
    registers: [registry],
});

/** Aggregate optional maintenance backlog for its independently pausable role. */
export const maintenanceQueueDepth = new client.Gauge({
    name: 'aggregation_maintenance_queue_depth',
    help: 'Current aggregate depth of optional media maintenance queues',
    registers: [registry],
});

/**
 * Gauge: DLQ size
 */
export const dlqSize = new client.Gauge({
    name: 'aggregation_dlq_size',
    help: 'Number of jobs in dead letter queue',
    registers: [registry],
});

/**
 * Counter: Retry attempts
 */
export const retryCount = new client.Counter({
    name: 'aggregation_retry_count',
    help: 'Number of retry attempts',
    labelNames: ['queue', 'attempt'] as const,
    registers: [registry],
});

// ============================================================================
// CIRCUIT BREAKER METRICS
// ============================================================================

/**
 * Gauge: Circuit breaker state (0 = closed, 1 = open, 2 = half-open)
 */
export const circuitState = new client.Gauge({
    name: 'aggregation_circuit_state',
    help: 'Circuit breaker state (0=closed, 1=open, 2=half-open)',
    labelNames: ['dependency'] as const,
    registers: [registry],
});

/**
 * Counter: Circuit breaker trips (open events)
 */
export const circuitTrips = new client.Counter({
    name: 'aggregation_circuit_trips_total',
    help: 'Number of times circuit breaker opened',
    labelNames: ['dependency'] as const,
    registers: [registry],
});

// ============================================================================
// CMS API METRICS
// ============================================================================

/**
 * Counter: CMS API requests by endpoint and status
 */
export const cmsRequestsTotal = new client.Counter({
    name: 'aggregation_cms_requests_total',
    help: 'Total CMS API requests',
    labelNames: ['endpoint', 'status_code'] as const,
    registers: [registry],
});

/**
 * Histogram: CMS API latency
 */
export const cmsLatency = new client.Histogram({
    name: 'aggregation_cms_latency_seconds',
    help: 'CMS API request latency in seconds',
    labelNames: ['endpoint'] as const,
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
});

// ============================================================================
// STORAGE METRICS
// ============================================================================

/**
 * Counter: Storage operations by type and status
 */
export const storageOpsTotal = new client.Counter({
    name: 'aggregation_storage_operations_total',
    help: 'Total storage operations',
    labelNames: ['operation', 'status'] as const,
    registers: [registry],
});

/**
 * Histogram: Storage operation latency
 */
export const storageLatency = new client.Histogram({
    name: 'aggregation_storage_latency_seconds',
    help: 'Storage operation latency in seconds',
    labelNames: ['operation'] as const,
    buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [registry],
});

/**
 * Counter: Bytes uploaded/downloaded
 */
export const storageBytesTotal = new client.Counter({
    name: 'aggregation_storage_bytes_total',
    help: 'Total bytes transferred to/from storage',
    labelNames: ['direction'] as const,
    registers: [registry],
});

// ============================================================================
// ERROR METRICS
// ============================================================================

/**
 * Counter: Errors by type and source
 */
export const errorsTotal = new client.Counter({
    name: 'aggregation_errors_total',
    help: 'Total errors by type',
    labelNames: ['type', 'source'] as const,
    registers: [registry],
});

// ============================================================================
// RATE LIMITER METRICS
// ============================================================================

/**
 * Counter: Rate limit hits
 */
export const rateLimitHits = new client.Counter({
    name: 'aggregation_rate_limit_hits_total',
    help: 'Number of rate limit hits',
    labelNames: ['source_type', 'source_id'] as const,
    registers: [registry],
});

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Get metrics as Prometheus text format
 */
export async function getMetrics(): Promise<string> {
    return registry.metrics();
}

/**
 * Get content type for Prometheus
 */
export const externalProviderCallsTotal = new client.Counter({
    name: 'wahb_external_provider_calls_total',
    help: 'Total External Provider Mesh capability calls',
    labelNames: ['capability', 'adapter', 'tier', 'status'],
    registers: [registry],
});

export const externalProviderLatencyMs = new client.Histogram({
    name: 'wahb_external_provider_latency_ms',
    help: 'Latency in milliseconds of External Provider Mesh calls',
    labelNames: ['capability', 'adapter', 'tier'],
    buckets: [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000],
    registers: [registry],
});

export const externalProviderSchemaDriftTotal = new client.Counter({
    name: 'wahb_external_provider_schema_drift_total',
    help: 'Total Zod contract schema-drift rejections from external providers',
    labelNames: ['capability', 'adapter'],
    registers: [registry],
});

export function getContentType(): string {
    return registry.contentType;
}

/**
 * Record successful operation
 */
export function recordSuccess(queue: string, durationSec: number, sourceType?: string): void {
    jobsTotal.inc({ queue, status: 'success' });
    jobDuration.observe({ queue, source_type: sourceType || 'unknown' }, durationSec);
}

/**
 * Record failed operation
 */
export function recordFailure(queue: string, errorType: string): void {
    jobsTotal.inc({ queue, status: 'failed' });
    errorsTotal.inc({ type: errorType, source: queue });
}
