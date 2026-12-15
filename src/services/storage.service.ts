/**
 * Storage circulation service.
 *
 * Owns bounded storage relief for one tenant.
 * Used by:
 *   - the storage worker's repeatable BullMQ tick
 *   - the manual `/admin/storage/sweep` endpoint
 */
import { cmsClient } from '../cms/client.js';
import { config } from '../config/index.js';
import {
    deleteContentObjects,
    computeStorageUsage,
    listAllObjects,
    moveObjectBetweenTiers,
    isColdTierConfigured,
    artifactFamilyForKey,
    type StorageTier,
} from '../storage/client.js';
import { logger } from '../observability/logger.js';
import type { StoragePolicy, MoveToColdItem } from '../cms/types.js';
import { getQueue, QUEUE_NAMES, type QualityReencodeJob } from '../queues/index.js';

export interface SweepResult {
    tenantId: string;
    deletedCount: number;
    movedToColdCount?: number;
    reEncodedCount?: number;
    freedBytes: number;
    skipped: boolean;
    reason?: string;
    error?: string;
}

export interface SweepOptions {
    candidateIds?: string[];
    maxBytes?: number;
    limit?: number;
    archiveAction?: 'move_to_cold' | 're_encode';
    correlationId?: string;
    ownerRequestId?: string;
    idempotencyKey?: string;
    manifestHash?: string;
}

/**
 * Run one sweep cycle for the given policy. Returns a SweepResult and writes
 * a sweep-run row back to CMS. Safe to call when policy is disabled — it
 * returns `skipped: true` without touching storage.
 */
export async function runSweepForTenant(
    policy: StoragePolicy,
    trigger: 'auto' | 'manual' | 'retention' = 'auto',
    options: SweepOptions = {}
): Promise<SweepResult> {
    const tenantId = policy.tenant_id ?? 'default';
    const startedAt = new Date().toISOString();
	// Every object mutation has one durable, per-run idempotency root. Owner
	// calls supply their action key; legacy worker/admin runs receive a fresh
	// run key and still cannot mutate without a prepared CMS saga.
	const operationIdempotencyKey = options.idempotencyKey ?? `storage-${trigger}-${tenantId}-${startedAt}`;

    if (!policy.enabled) {
        return { tenantId, deletedCount: 0, freedBytes: 0, skipped: true, reason: 'policy disabled' };
    }

    // Every caller shares the policy and budget guard. The Retention bridge is
    // not an escape hatch around Storage's own cost controls.
    {
        try {
            const budget = await cmsClient.getStorageOpBudget(tenantId);
            if (budget.class_a_status === 'cap') {
                logger.warn('Storage sweep skipped — Class A budget cap reached', {
                    tenantId,
                    used: budget.class_a_used,
                    budget: budget.class_a_budget,
                });
                return {
                    tenantId,
                    deletedCount: 0,
                    freedBytes: 0,
                    skipped: true,
                    reason: 'class_a_budget_cap',
                };
            }
        } catch (err) {
            logger.warn('Storage sweep: budget check failed; skipping', { err });
            return { tenantId, deletedCount: 0, freedBytes: 0, skipped: true, reason: 'budget_proof_unavailable' };
        }
    }

    let deletedCount = 0;
    let movedToColdCount = 0;
    let reEncodedCount = 0;
    let freedBytes = 0;
    let errorMessage: string | undefined;

    try {
        // Figure out how many bytes we need to free
        const usage = await computeStorageUsage();
        const targetBytes = Math.floor(
            (policy.max_storage_bytes * policy.target_utilization_pct) / 100
        );
        const overage = usage.usedBytes - targetBytes;

        const scopedCandidateIds = [...new Set((options.candidateIds ?? []).map(id => id.trim()).filter(Boolean))];
        const scoped = scopedCandidateIds.length > 0;

        if (overage <= 0 && trigger === 'auto' && !scoped) {
            const finishedAt = new Date().toISOString();
            await cmsClient.createSweepRun({
                tenant_id: tenantId,
                started_at: startedAt,
                finished_at: finishedAt,
                deleted_count: 0,
                freed_bytes: 0,
                trigger,
                correlation_id: options.correlationId,
                owner_request_id: options.ownerRequestId,
                idempotency_key: options.idempotencyKey,
                manifest_hash: options.manifestHash,
            });
            return { tenantId, deletedCount: 0, freedBytes: 0, skipped: true, reason: 'under target' };
        }

        // Manual triggers normally do at least one batch worth. Scoped Autopilot
        // sweeps pass an explicit maxBytes/candidateIds set, so they never expand
        // to the general candidate pool.
        const requestedMaxBytes = options.maxBytes && options.maxBytes > 0 ? options.maxBytes : undefined;
        const maxBytes = requestedMaxBytes ?? (trigger !== 'auto' && overage <= 0 ? undefined : Math.max(overage, 0));
        const archiveAction = options.archiveAction ?? policy.archive_action;
        const limit = Math.max(1, Math.min(options.limit ?? (scoped ? scopedCandidateIds.length : 1000), 1000));

        const candidates = await cmsClient.listStorageCandidates({
            tenant_id: tenantId,
            min_age_days: policy.min_age_days,
            max_view_count: policy.min_view_count_for_keep,
            delete_failed_immediately: policy.delete_failed_immediately,
            include_atomized_parents: true,
            archive_action: archiveAction,
            limit,
            max_bytes: maxBytes,
            ids: scopedCandidateIds,
        });

        if (candidates.data.length === 0) {
            const finishedAt = new Date().toISOString();
            await cmsClient.createSweepRun({
                tenant_id: tenantId,
                started_at: startedAt,
                finished_at: finishedAt,
                deleted_count: 0,
                freed_bytes: 0,
                trigger,
                correlation_id: options.correlationId,
                owner_request_id: options.ownerRequestId,
                idempotency_key: options.idempotencyKey,
                manifest_hash: options.manifestHash,
            });
            return { tenantId, deletedCount: 0, freedBytes: 0, skipped: true, reason: 'no candidates' };
        }

        const artifacts = policy.preserve_thumbnails
            ? ['processed', 'original']
            : ['processed', 'original', 'thumbnail'];

        const configuredAction = archiveAction ?? 're_encode';
        const moveToCold = configuredAction === 'move_to_cold' && isColdTierConfigured();
        const action = configuredAction === 'move_to_cold' && !moveToCold ? 're_encode' : configuredAction;
        if (configuredAction === 'move_to_cold' && !moveToCold) {
            logger.warn('storage.sweep: archive_action=move_to_cold but cold tier is not configured; falling back to re-encode guardrails', {
                tenantId,
            });
        }

        if (action === 'delete' && trigger === 'auto') {
            for (const candidate of candidates.data) {
                await cmsClient.recordStorageArtifactEvent({
                    tenant_id: tenantId,
                    content_item_id: candidate.id,
                    event_type: 'recoverable_deleted',
                    status: 'approval_required',
                    reason: isColdTierConfigured()
                        ? 'auto_delete_requires_approval'
                        : 'degraded_no_cold_delete_requires_approval',
                    trigger,
                    source: 'aggregation_storage_sweep',
                    old_media_url: candidate.media_url,
                    old_size_bytes: candidate.file_size_bytes,
                    artifact_keys: { artifacts },
                    recovery_payload: {
                        original_url: candidate.original_url,
                        source_feed_url: candidate.source_feed_url,
                        source_episode_id: candidate.source_episode_id,
                        parent_content_item_id: candidate.parent_content_item_id,
                        is_feed_unit: candidate.is_feed_unit,
                        feed_visibility: candidate.feed_visibility,
                        duration_sec: candidate.duration_sec,
                        media_suitability: candidate.media_suitability,
                    },
                }).catch(err => logger.warn('storage.sweep: failed to record delete approval requirement', {
                    err,
                    contentId: candidate.id,
                }));
            }
            errorMessage = isColdTierConfigured()
                ? 'auto_delete_requires_approval'
                : 'degraded_no_cold_delete_requires_approval';
            logger.warn('storage.sweep: automatic recoverable delete requires approval; no objects were deleted', {
                tenantId,
                candidateCount: candidates.data.length,
                coldTierConfigured: isColdTierConfigured(),
            });
        } else if (action === 're_encode') {
            // Enqueue one QUALITY_REENCODE job per candidate. We don't wait
            // for them here — they run async on the quality.worker queue and
            // patch CMS as each completes. The sweep run row records the
            // count enqueued; cumulative byte savings emerge via the
            // per-item `current_quality_profile_id` + `file_size_bytes`
            // updates the re-encode worker performs.
            const queue = getQueue(QUEUE_NAMES.QUALITY_REENCODE);
            if (!queue) {
                logger.error('storage.sweep: QUALITY_REENCODE queue not initialised; cannot re-encode', { tenantId });
                errorMessage = 'quality_queue_not_initialised';
            } else {
                const roleProfileCache = new Map<string, number>();
                for (const candidate of candidates.data) {
                    const targetId = await resolveReencodeTargetForRole(policy, candidate, roleProfileCache);
                    const contentRole = candidate.content_role ?? storageRoleForCandidate(candidate);
                    if (!candidate.media_url || contentRole === 'failed_or_orphan_artifact') {
                        await cmsClient.recordStorageArtifactEvent({
                            tenant_id: tenantId,
                            content_item_id: candidate.id,
                            event_type: 'reencoded',
                            status: 'skipped',
                            reason: !candidate.media_url ? 'missing_media_url' : 'failed_or_orphan_artifact',
                            trigger,
                            source: 'aggregation_storage_sweep',
                            old_media_url: candidate.media_url,
                            old_size_bytes: candidate.file_size_bytes,
                            artifact_keys: { content_role: contentRole, target_profile_id: targetId },
                        }).catch(err => logger.warn('storage.sweep: failed to record unsafe re-encode skip', {
                            err,
                            contentId: candidate.id,
                        }));
                        continue;
                    }
                    const payload: QualityReencodeJob = {
                        contentItemId: candidate.id,
                        targetProfileId: targetId,
                        tenantId,
                        trigger: trigger === 'manual' ? 'manual' : 'rule',
                        contentRole,
                    };
                    try {
                        const jobId = buildReencodeJobId(tenantId, candidate.id, targetId, contentRole);
                        const existing = await queue.getJob(jobId);
                        if (existing) {
                            logger.info('storage.sweep: re-encode already queued; skipping duplicate', {
                                contentId: candidate.id,
                                jobId,
                                state: await existing.getState().catch(() => 'unknown'),
                            });
                            await cmsClient.recordStorageArtifactEvent({
                                tenant_id: tenantId,
                                content_item_id: candidate.id,
                                event_type: 'reencoded',
                                status: 'skipped',
                                reason: 'already_queued',
                                trigger,
                                source: 'aggregation_storage_sweep',
                                old_media_url: candidate.media_url,
                                old_size_bytes: candidate.file_size_bytes,
                                artifact_keys: { job_id: jobId, content_role: contentRole, target_profile_id: targetId },
                            }).catch(err => logger.warn('storage.sweep: failed to record duplicate re-encode skip', {
                                err,
                                contentId: candidate.id,
                            }));
                            continue;
                        }
                        await queue.add('reencode', payload, {
                            jobId,
                            // Storage-driven re-encodes are lower priority than
                            // direct admin actions so they queue behind manual work.
                            priority: trigger === 'manual' ? 0 : 5,
                            attempts: 2,
                            backoff: { type: 'exponential', delay: 30_000 },
                            removeOnComplete: { age: 86400, count: 500 },
                            removeOnFail: { age: 86400 },
                        });
                        reEncodedCount++;
                    } catch (err) {
                        logger.error('storage.sweep: failed to enqueue re-encode', err, {
                            contentId: candidate.id,
                        });
                        await cmsClient.recordStorageArtifactEvent({
                            tenant_id: tenantId,
                            content_item_id: candidate.id,
                            event_type: 'reencoded',
                            status: 'error',
                            reason: 'queue_enqueue_failed',
                            trigger,
                            source: 'aggregation_storage_sweep',
                            old_media_url: candidate.media_url,
                            old_size_bytes: candidate.file_size_bytes,
                            artifact_keys: { content_role: contentRole, target_profile_id: targetId },
                            error: err instanceof Error ? err.message : String(err),
                        }).catch(writeErr => logger.warn('storage.sweep: failed to record re-encode enqueue error', {
                            err: writeErr,
                            contentId: candidate.id,
                        }));
                    }
                }
            }
        } else if (moveToCold) {
            const movedItems: MoveToColdItem[] = [];
            for (const candidate of candidates.data) {
                try {
					const saga = await cmsClient.startStorageOperationSaga({
						tenant_id: tenantId,
						content_item_id: candidate.id,
						operation: 'move_to_cold',
						idempotency_key: operationIdempotencyKey,
						manifest_hash: options.manifestHash,
						correlation_id: options.correlationId,
						owner_request_id: options.ownerRequestId,
						evidence: { updated_at: candidate.updated_at, old_size_bytes: candidate.file_size_bytes, old_media_url: candidate.media_url ?? null, old_thumbnail_url: candidate.thumbnail_url ?? null, artifacts, from_tier: 'primary', to_tier: 'cold' },
					});
					if (!saga.created) throw new Error(`storage operation saga already exists in ${saga.state}; reconciliation required`);
                    const moveResult = await moveObjectBetweenTiers(
                        candidate.id,
                        'primary',
                        'cold',
                        artifacts
                    );
                    if (moveResult.movedCount === 0) {
                        // Nothing moved (probably already gone) — skip the CMS update so
                        // we don't lie about the URL change.
                        await cmsClient.recordStorageArtifactEvent({
                            tenant_id: tenantId,
                            content_item_id: candidate.id,
                            event_type: 'moved_cold',
                            status: 'skipped',
                            reason: 'no_objects_moved',
                            trigger,
                            source: 'aggregation_storage_sweep',
                            old_media_url: candidate.media_url,
                            old_size_bytes: candidate.file_size_bytes,
                            artifact_keys: { artifacts },
                        }).catch(err => logger.warn('storage.sweep: failed to record cold move skip', {
                            err,
                            contentId: candidate.id,
                        }));
                        continue;
                    }
					if (moveResult.errors.length > 0) {
						throw new Error('object move was partial; CMS references were not changed');
					}
					await cmsClient.markStorageSagaObjectApplied(saga.id, {
						moved_count: moveResult.movedCount,
						bytes_moved: moveResult.bytesMoved,
						new_primary_urls: moveResult.newPrimaryUrls,
						errors: moveResult.errors,
					});
                    // Track moves separately from deletes so the sweep-run row
                    // distinguishes the two actions.
                    movedToColdCount += moveResult.movedCount;
                    freedBytes += moveResult.bytesMoved || candidate.file_size_bytes;
                    movedItems.push({
                        id: candidate.id,
                        expected_updated_at: candidate.updated_at,
                        media_url: moveResult.newPrimaryUrls['processed'] ?? moveResult.newPrimaryUrls['original'],
                        thumbnail_url: moveResult.newPrimaryUrls['thumbnail'],
                        new_size_bytes: moveResult.bytesMoved,
                    });
                    if (moveResult.errors.length > 0) {
                        logger.warn('storage.sweep: partial move errors', {
                            contentId: candidate.id,
                            errors: moveResult.errors,
                        });
                    }
                } catch (err) {
                    logger.error('storage.sweep: failed to move to cold', err, {
                        contentId: candidate.id,
                    });
                    await cmsClient.recordStorageArtifactEvent({
                        tenant_id: tenantId,
                        content_item_id: candidate.id,
                        event_type: 'moved_cold',
                        status: 'error',
                        reason: 'move_to_cold_failed',
                        trigger,
                        source: 'aggregation_storage_sweep',
                        old_media_url: candidate.media_url,
                        old_size_bytes: candidate.file_size_bytes,
                        artifact_keys: { artifacts },
                        error: err instanceof Error ? err.message : String(err),
                    }).catch(writeErr => logger.warn('storage.sweep: failed to record cold move error', {
                        err: writeErr,
                        contentId: candidate.id,
                    }));
                }
            }

            if (movedItems.length > 0) {
                try {
                    await cmsClient.moveItemsToCold({ items: movedItems, tenant_id: tenantId, idempotency_key: operationIdempotencyKey, manifest_hash: options.manifestHash, correlation_id: options.correlationId, owner_request_id: options.ownerRequestId });
                } catch (err) {
                    logger.error('storage.sweep: failed to flag moved items in CMS', err, {
                        count: movedItems.length,
                    });
                }
            }
        } else {
            // delete-from-primary path
            const archivedIds: string[] = [];
            for (const candidate of candidates.data) {
                try {
					const saga = await cmsClient.startStorageOperationSaga({
						tenant_id: tenantId,
						content_item_id: candidate.id,
						operation: 'recoverable_delete',
						idempotency_key: operationIdempotencyKey,
						manifest_hash: options.manifestHash,
						correlation_id: options.correlationId,
						owner_request_id: options.ownerRequestId,
						evidence: { updated_at: candidate.updated_at, old_size_bytes: candidate.file_size_bytes, old_media_url: candidate.media_url ?? null, old_thumbnail_url: candidate.thumbnail_url ?? null, artifacts },
					});
					if (!saga.created) throw new Error(`storage operation saga already exists in ${saga.state}; reconciliation required`);
                    const result = await deleteContentObjects(candidate.id, artifacts);
                    if (result.errors.length > 0) {
                        logger.warn('storage.sweep: partial delete errors', {
                            contentId: candidate.id,
                            errors: result.errors,
                        });
                    }
                    if (result.errors.length > 0) {
						throw new Error('object deletion was partial; CMS references were not changed');
					}
					await cmsClient.markStorageSagaObjectApplied(saga.id, {
						deleted_count: result.deletedCount,
						freed_bytes: result.freedBytes,
						objects_absent: result.objectsAbsent,
						requested_artifacts_absent: result.requestedArtifactsAbsent,
						errors: result.errors,
						artifacts,
					});
                    deletedCount += result.deletedCount;
                    freedBytes += result.freedBytes || candidate.file_size_bytes;
                    archivedIds.push(candidate.id);
                } catch (err) {
                    logger.error('storage.sweep: failed to delete objects', err, {
                        contentId: candidate.id,
                    });
                    await cmsClient.recordStorageArtifactEvent({
                        tenant_id: tenantId,
                        content_item_id: candidate.id,
                        event_type: 'recoverable_deleted',
                        status: 'error',
                        reason: 'delete_objects_failed',
                        trigger,
                        source: 'aggregation_storage_sweep',
                        old_media_url: candidate.media_url,
                        old_size_bytes: candidate.file_size_bytes,
                        artifact_keys: { artifacts },
                        error: err instanceof Error ? err.message : String(err),
                    }).catch(writeErr => logger.warn('storage.sweep: failed to record delete error', {
                        err: writeErr,
                        contentId: candidate.id,
                    }));
                }
            }

            if (archivedIds.length > 0) {
                try {
                    await cmsClient.archiveItems({
                        ids: archivedIds,
                        preserve_thumbnails: policy.preserve_thumbnails,
						tenant_id: tenantId,
						idempotency_key: operationIdempotencyKey,
						manifest_hash: options.manifestHash,
						correlation_id: options.correlationId,
						owner_request_id: options.ownerRequestId,
                    });
                } catch (err) {
                    logger.error('storage.sweep: failed to archive in CMS', err, {
                        count: archivedIds.length,
                    });
                }
            }
        }
    } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
        logger.error('storage.sweep: unhandled error', err, { tenantId });
    }

    const finishedAt = new Date().toISOString();
    try {
        await cmsClient.createSweepRun({
            tenant_id: tenantId,
            started_at: startedAt,
            finished_at: finishedAt,
            deleted_count: deletedCount,
            moved_to_cold_count: movedToColdCount,
            re_encoded_count: reEncodedCount,
            freed_bytes: freedBytes,
            trigger,
            error: errorMessage,
            correlation_id: options.correlationId,
            owner_request_id: options.ownerRequestId,
            idempotency_key: options.idempotencyKey,
            manifest_hash: options.manifestHash,
        });
    } catch (err) {
        logger.error('storage.sweep: failed to record sweep run', err, { tenantId });
    }

    return {
        tenantId,
        deletedCount,
        movedToColdCount,
        reEncodedCount,
        freedBytes,
        skipped: false,
        error: errorMessage,
    };
}

async function resolveReencodeTargetForRole(
    policy: StoragePolicy,
    candidate: { tenant_id?: string; type?: string; content_role?: string; media_suitability?: string },
    cache: Map<string, number>
): Promise<number> {
    if (policy.re_encode_target_profile_id && policy.re_encode_target_profile_id > 0) {
        return policy.re_encode_target_profile_id;
    }
    const role = candidate.content_role ?? storageRoleForCandidate(candidate);
    const presetKey = presetKeyForStorageRole(role);
    if (!presetKey) return 0;

    const tenantId = candidate.tenant_id ?? policy.tenant_id ?? undefined;
    const sourceType = candidate.type;
    const cacheKey = `${tenantId ?? ''}:${sourceType ?? ''}:${presetKey}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey) ?? 0;

    try {
        const resolved = await cmsClient.resolveQualityProfile({
            tenant_id: tenantId,
            source_type: sourceType,
            preset_key: presetKey,
        });
        const id = resolved?.profile?.id ?? 0;
        cache.set(cacheKey, id);
        return id;
    } catch (err) {
        logger.warn('storage.sweep: role profile resolution failed; falling back to per-item profile', {
            err,
            role,
            presetKey,
            tenantId,
            sourceType,
        });
        cache.set(cacheKey, 0);
        return 0;
    }
}

function presetKeyForStorageRole(role: string): string | null {
    switch (role) {
        case 'atomized_parent_source':
        case 'dormant_feed_unit':
        case 'unsuitable_media':
        case 'failed_or_orphan_artifact':
            return 'storage-saver';
        case 'normal_feed_unit':
            return 'mobile-feed';
        case 'hot_feed_unit':
            return 'high-quality';
        default:
            return null;
    }
}

function storageRoleForCandidate(candidate: { status?: string; is_feed_unit?: boolean; feed_visibility?: string; duration_sec?: number; parent_content_item_id?: string; media_suitability?: string; view_count?: number }): string {
    if (candidate.status === 'FAILED') return 'failed_or_orphan_artifact';
    if (candidate.media_suitability === 'visual_dependent' || candidate.media_suitability === 'unsuitable') return 'unsuitable_media';
    if (!candidate.parent_content_item_id && candidate.is_feed_unit === false && (candidate.duration_sec ?? 0) > 2400) return 'atomized_parent_source';
    if (candidate.is_feed_unit && candidate.feed_visibility === 'visible') {
        return (candidate.view_count ?? 0) <= 5 ? 'dormant_feed_unit' : 'normal_feed_unit';
    }
    return 'dormant_feed_unit';
}

function buildReencodeJobId(
    tenantId: string,
    contentItemId: string,
    targetProfileId: number,
    contentRole: string
): string {
    const safe = (value: string) =>
        value.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';

    return [
        'reencode',
        safe(tenantId),
        safe(contentItemId),
        String(targetProfileId),
        safe(contentRole),
    ].join('-');
}

export interface TierInventorySnapshot {
    tier: StorageTier;
    bucket: string;
    public_url: string;
    object_count: number;
    used_bytes: number;
    keys: string[];
}

export interface StorageInventorySnapshot {
    complete: boolean;
    tiers: TierInventorySnapshot[];
    scanned_object_count: number;
    cold_enabled: boolean;
}

export interface ReconcileMissingItem {
    content_item_id: string;
    type: string;
    status: string;
    missing_keys: string[];
    missing_media: boolean;
    missing_thumbnail_only: boolean;
    file_size_bytes: number;
}

const RENDITION_URL_KEYS = new Set([
    'url',
    'playback_url',
    'fallback_playback_url',
    'master_url',
    'progressive_url',
    'manifest_url',
]);

const SKIPPED_RECONCILE_STORAGE_STATES = new Set([
    'missing',
    'recoverable_deleted',
    'unrecoverable',
]);

export function extractStorageRefFromUrl(
    url: string | null | undefined,
    tiers: Array<{ tier: StorageTier; publicUrl: string }>
): { tier: StorageTier; key: string } | null {
    if (!url) return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    const withoutFragment = trimmed.split('#')[0] ?? '';
    const clean = (withoutFragment.split('?')[0] ?? '').trim();
    if (!clean) return null;

    for (const entry of tiers) {
        const prefix = entry.publicUrl.trim().replace(/\/+$/, '');
        if (!prefix) continue;
        if (!clean.startsWith(`${prefix}/`)) continue;
        const rawRemainder = clean.slice(prefix.length + 1);
        let decoded = rawRemainder;
        try {
            decoded = decodeURIComponent(rawRemainder);
        } catch {
            decoded = rawRemainder;
        }
        const key = decoded.replace(/^\/+/, '');
        if (key) {
            return { tier: entry.tier, key };
        }
    }
    return null;
}

export function extractRenditionUrls(mediaRenditions: unknown): string[] {
    const out: string[] = [];
    const visit = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            for (const item of node) visit(item);
            return;
        }
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
            if (typeof v === 'string' && RENDITION_URL_KEYS.has(k)) {
                const trimmed = v.trim();
                if (trimmed) out.push(trimmed);
            } else if (v && typeof v === 'object') {
                visit(v);
            }
        }
    };
    visit(mediaRenditions);
    return out;
}

export async function listConfiguredTierInventories(): Promise<StorageInventorySnapshot> {
    if (config.coldStorageEnabled && !isColdTierConfigured()) {
        throw new Error('Cold storage is enabled but incomplete; refusing partial inventory');
    }
    const coldEnabled = isColdTierConfigured();
    const tiersToScan: Array<{ tier: StorageTier; bucket: string; publicUrl: string }> = [
        {
            tier: 'primary',
            bucket: config.storageBucket,
            publicUrl: config.storagePublicUrl,
        },
    ];
    if (coldEnabled) {
        tiersToScan.push({
            tier: 'cold',
            bucket: config.coldStorageBucket ?? '',
            publicUrl: config.coldStoragePublicUrl ?? '',
        });
    }

    const tiers: TierInventorySnapshot[] = [];
    let scannedObjectCount = 0;

    for (const entry of tiersToScan) {
        const keys: string[] = [];
        let usedBytes = 0;
        for await (const page of listAllObjects(undefined, entry.tier)) {
            for (const obj of page) {
                if (!obj.Key) continue;
                keys.push(obj.Key);
                usedBytes += obj.Size ?? 0;
            }
        }
        scannedObjectCount += keys.length;
        tiers.push({
            tier: entry.tier,
            bucket: entry.bucket,
            public_url: entry.publicUrl,
            object_count: keys.length,
            used_bytes: usedBytes,
            keys,
        });
    }

    return {
        complete: true,
        tiers,
        scanned_object_count: scannedObjectCount,
        cold_enabled: coldEnabled,
    };
}

/**
 * Reconcile S3 against CMS: report orphan keys (in S3, not referenced) and
 * missing objects (DB references storage-hosted URLs absent from S3).
 */
export async function reconcileStorage(options?: { tenantId?: string }): Promise<{
    orphanKeys: string[];
    missingObjects: string[];
    orphanCount: number;
    missingCount: number;
    missingItems: ReconcileMissingItem[];
    missingItemCount: number;
    scannedObjectCount: number;
    scannedCmsItemCount: number;
    partial: boolean;
    truncatedReason?: string;
}> {
    // 1) Build a complete, paginated inventory across all configured tiers.
    const inventory = await listConfiguredTierInventories();
    const liveKeysByTier = new Map<StorageTier, Set<string>>();
    const allTierKeys: Array<{ tier: StorageTier; key: string }> = [];
    const keysByContentId = new Map<string, Set<string>>();
    const processedByContentId = new Set<string>();

    for (const tierSnap of inventory.tiers) {
        const set = new Set<string>();
        for (const key of tierSnap.keys) {
            set.add(key);
            allTierKeys.push({ tier: tierSnap.tier, key });
            const parsed = parseContentObjectKey(key);
            if (parsed) {
                const formatted = tierSnap.tier === 'cold' ? `cold:${key}` : key;
                const keys = keysByContentId.get(parsed.contentId) ?? new Set<string>();
                keys.add(formatted);
                keysByContentId.set(parsed.contentId, keys);
                if (parsed.artifact === 'processed') {
                    processedByContentId.add(parsed.contentId);
                }
            }
        }
        liveKeysByTier.set(tierSnap.tier, set);
    }

    // 2) Resolve the CMS rows that correspond to observed object IDs.
    const cmsIdsWithObjects = new Set<string>();
    const resolvedObjectIds = new Set<string>();
    const objectIds = Array.from(keysByContentId.keys());
    for (let i = 0; i < objectIds.length; i += 100) {
        const ids = objectIds.slice(i, i + 100);
        if (ids.length === 0) continue;
        ids.forEach(id => resolvedObjectIds.add(id));
        const list = await cmsClient.listContentItems({ ids, limit: ids.length });
        for (const item of list.data ?? []) {
            cmsIdsWithObjects.add(item.id);
        }
    }

    // 3) Walk CMS pages to detect missing storage-hosted media/thumbnail objects.
    const tierMatchers = inventory.tiers.map(t => ({ tier: t.tier, publicUrl: t.public_url }));
    const expectedKeys = new Set<string>();
    const missingSet = new Set<string>();
    const missingObjects: string[] = [];
    const missingItems: ReconcileMissingItem[] = [];

    let page = 1;
    const limit = 500;
    let scannedCmsItemCount = 0;
    while (true) {
        const list = await cmsClient.listContentItems({
            page,
            limit,
            tenant_id: options?.tenantId,
        });
        if (!list.data || list.data.length === 0) break;

        for (const item of list.data) {
            scannedCmsItemCount += 1;
            const keys = keysByContentId.get(item.id);
            if (keys) {
                keys.forEach(key => expectedKeys.add(key));
            }
            if (
                item.status === 'ARCHIVED' ||
                item.status === 'PENDING' ||
                item.status === 'PROCESSING' ||
                item.retired_payload_at ||
                (item.storage_state && SKIPPED_RECONCILE_STORAGE_STATES.has(item.storage_state))
            ) {
                continue;
            }

            const mediaUrls: Array<string | null | undefined> = [
                item.media_url,
                item.playback_url,
                item.fallback_playback_url,
                ...extractRenditionUrls(item.media_renditions),
            ];
            const itemMissingKeys = new Set<string>();
            let extractedAnyRef = false;
            let missingMedia = false;
            let missingThumbnail = false;

            for (const url of mediaUrls) {
                const ref = extractStorageRefFromUrl(url, tierMatchers);
                if (!ref) continue;
                extractedAnyRef = true;
                const live = liveKeysByTier.get(ref.tier);
                if (!live || !live.has(ref.key)) {
                    const formatted = ref.tier === 'cold' ? `cold:${ref.key}` : ref.key;
                    itemMissingKeys.add(formatted);
                    missingMedia = true;
                }
            }

            const thumbRef = extractStorageRefFromUrl(item.thumbnail_url, tierMatchers);
            if (thumbRef) {
                extractedAnyRef = true;
                const live = liveKeysByTier.get(thumbRef.tier);
                if (!live || !live.has(thumbRef.key)) {
                    const formatted = thumbRef.tier === 'cold' ? `cold:${thumbRef.key}` : thumbRef.key;
                    itemMissingKeys.add(formatted);
                    missingThumbnail = true;
                }
            }

            if (
                !extractedAnyRef &&
                item.metadata &&
                (item.metadata as Record<string, unknown>)['expects_processed'] &&
                !processedByContentId.has(item.id)
            ) {
                const legacyMissing = `content/${item.id}/processed.*`;
                itemMissingKeys.add(legacyMissing);
                missingMedia = true;
            }

            if (itemMissingKeys.size > 0) {
                const sortedKeys = Array.from(itemMissingKeys).sort();
                for (const key of sortedKeys) {
                    if (!missingSet.has(key)) {
                        missingSet.add(key);
                        missingObjects.push(key);
                    }
                }
                missingItems.push({
                    content_item_id: item.id,
                    type: item.type,
                    status: item.status,
                    missing_keys: sortedKeys,
                    missing_media: missingMedia,
                    missing_thumbnail_only: !missingMedia && missingThumbnail,
                    file_size_bytes: item.file_size_bytes ?? 0,
                });
            }
        }
        if (list.data.length < limit) break;
        page += 1;
    }

    const orphanKeys: string[] = [];
    for (const { tier, key } of allTierKeys) {
        const formatted = tier === 'cold' ? `cold:${key}` : key;
        const parsed = parseContentObjectKey(key);
        if (parsed) {
            if (resolvedObjectIds.has(parsed.contentId) && !cmsIdsWithObjects.has(parsed.contentId)) {
                orphanKeys.push(formatted);
            }
            continue;
        }
        if (!expectedKeys.has(formatted)) {
            orphanKeys.push(formatted);
        }
    }

    return {
        orphanKeys,
        missingObjects,
        orphanCount: orphanKeys.length,
        missingCount: missingObjects.length,
        missingItems,
        missingItemCount: missingItems.length,
        scannedObjectCount: inventory.scanned_object_count,
        scannedCmsItemCount,
        partial: false,
    };
}

function parseContentObjectKey(key: string): { contentId: string; artifact: string } | null {
    const parts = key.split('/');
    if (parts.length < 3 || parts[0] !== 'content' || !parts[1]) {
        return null;
    }
    const filename = parts[parts.length - 1] ?? '';
    const dot = filename.lastIndexOf('.');
    const artifact = artifactFamilyForKey(key) ?? (dot > 0 ? filename.slice(0, dot) : filename);
    return { contentId: parts[1], artifact };
}
