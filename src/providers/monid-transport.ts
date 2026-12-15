/**
 * Monid Transport Layer — Auth stays strictly inside this boundary.
 *
 * - Injects `Authorization: Bearer <MONID_API_KEY>` ONLY here.
 * - Routes every outbound network call through `sourceProviderOperation`
 *   (`source-provider-io.ts`) so CMS call budgets, leases, and durable start
 *   receipts remain authoritative.
 * - Redacts the API key from any thrown error message.
 * - Supports synchronous 2xx responses, 202 async run polling, and 200 BLOCKED.
 */
import { config } from '../config/index.js';
import { sourceProviderOperation } from '../services/source-provider-io.js';
import type { MonidRawResponse, MonidRunRequest } from './types.js';

export interface MonidTransportOptions {
    apiKey?: string | null;
    baseUrl?: string;
    timeoutMs?: number;
    maxPollAttempts?: number;
    pollIntervalMs?: number;
    fetchImpl?: typeof globalThis.fetch;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 8;
const DEFAULT_POLL_INTERVAL_MS = 750;

export function redactSecret(message: string, secret: string | null | undefined): string {
    if (!secret) return message;
    return message.split(secret).join('[REDACTED_MONID_KEY]');
}

function parseCostUsd(body: unknown): number | null {
    if (!body || typeof body !== 'object') return null;
    const obj = body as Record<string, unknown>;
    if (obj.billing && typeof obj.billing === 'object') {
        const reported = (obj.billing as Record<string, unknown>).reportedCost;
        if (reported && typeof reported === 'object') {
            const rc = reported as Record<string, unknown>;
            const val = typeof rc.value === 'number' ? rc.value : Number(rc.value);
            if (Number.isFinite(val) && val >= 0) {
                const unit = String(rc.unit ?? '').toUpperCase();
                if (unit === 'MICRO_DOLLAR') return val / 1_000_000;
                return val;
            }
        }
    }
    const raw =
        obj.costUsd ??
        obj.cost_usd ??
        (obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>).costUsd ?? (obj.usage as Record<string, unknown>).cost_usd : undefined);
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
    if (typeof raw === 'string') {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return null;
}

function isBlockedEnvelope(body: unknown): boolean {
    if (!body || typeof body !== 'object') return false;
    const status = (body as Record<string, unknown>).status;
    return typeof status === 'string' && status.toUpperCase() === 'BLOCKED';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason ?? new Error('Aborted'));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error('Aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export async function executeMonidRun(
    req: MonidRunRequest,
    signal?: AbortSignal,
    opts?: MonidTransportOptions,
): Promise<MonidRawResponse> {
    const apiKey = opts?.apiKey !== undefined ? opts.apiKey : config.monidApiKey;
    if (!apiKey) {
        throw new Error('MONID_API_KEY_NOT_CONFIGURED');
    }
    const baseUrl = (opts?.baseUrl ?? config.monidBaseUrl).replace(/\/+$/, '');
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
    const started = Date.now();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Monid request timeout')), timeoutMs);
    const onParentAbort = () => controller.abort(signal?.reason ?? new Error('Aborted'));
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
        const inputPayload: Record<string, unknown> = {};
        if (req.body) inputPayload.body = req.body;
        if (req.queryParams) inputPayload.queryParams = req.queryParams;
        if (req.pathParams) inputPayload.pathParams = req.pathParams;

        const response = await sourceProviderOperation(() =>
            fetchFn(`${baseUrl}/v1/run`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                },
                body: JSON.stringify({
                    provider: req.provider,
                    endpoint: req.endpoint,
                    input: inputPayload,
                    ...(req.maxCost !== undefined ? { maxCost: req.maxCost } : {}),
                    tag: req.tag,
                }),
                signal: controller.signal,
            }),
        );

        let body: unknown = null;
        const text = await response.text();
        if (text) {
            try {
                body = JSON.parse(text);
            } catch {
                body = text;
            }
        }

        // Handle bounded 202 async run polling
        if (response.status === 202 && body && typeof body === 'object') {
            const runId = (body as Record<string, unknown>).runId ?? (body as Record<string, unknown>).run_id;
            if (typeof runId === 'string' && runId.length > 0) {
                const maxPolls = opts?.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS;
                const pollMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
                for (let attempt = 0; attempt < maxPolls; attempt++) {
                    await sleep(pollMs, controller.signal);
                    const pollResp = await fetchFn(`${baseUrl}/v1/runs/${encodeURIComponent(runId)}`, {
                        method: 'GET',
                        headers: {
                            Authorization: `Bearer ${apiKey}`,
                            Accept: 'application/json',
                        },
                        signal: controller.signal,
                    });
                    const pollText = await pollResp.text();
                    let pollBody: unknown = null;
                    try {
                        pollBody = pollText ? JSON.parse(pollText) : null;
                    } catch {
                        pollBody = pollText;
                    }
                    const state =
                        pollBody && typeof pollBody === 'object'
                            ? String((pollBody as Record<string, unknown>).status ?? '').toUpperCase()
                            : '';
                    if (state === 'RUNNING' || state === 'PENDING' || pollResp.status === 202) {
                        continue;
                    }
                    return {
                        httpStatus: pollResp.status,
                        body: pollBody,
                        blocked: isBlockedEnvelope(pollBody),
                        costUsd: parseCostUsd(pollBody),
                        latencyMs: Date.now() - started,
                    };
                }
                return {
                    httpStatus: 408,
                    body: { error: 'async_run_timeout' },
                    blocked: false,
                    costUsd: 0,
                    latencyMs: Date.now() - started,
                };
            }
        }

        return {
            httpStatus: response.status,
            body,
            blocked: isBlockedEnvelope(body),
            costUsd: parseCostUsd(body),
            latencyMs: Date.now() - started,
        };
    } catch (err) {
        const safeMsg = redactSecret(err instanceof Error ? err.message : String(err), apiKey);
        const safeErr = new Error(safeMsg);
        safeErr.name = err instanceof Error ? err.name : 'MonidTransportError';
        throw safeErr;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
    }
}
