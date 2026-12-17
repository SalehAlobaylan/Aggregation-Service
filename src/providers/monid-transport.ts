/**
 * Monid Transport Layer — Auth stays strictly inside this boundary.
 *
 * - Injects `Authorization: Bearer <MONID_API_KEY>` ONLY here.
 * - Routes every outbound network call through `sourceProviderOperation`
 *   (`source-provider-io.ts`) so CMS call budgets, leases, and durable start
 *   receipts remain authoritative.
 * - Redacts the API key from any thrown error message.
 * - Supports synchronous 2xx responses, 202 async run polling, 200 BLOCKED,
 *   HTTP 200 FAILED envelopes, and Monid offloaded `download_link` payloads.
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
const MAX_OFFLOAD_BYTES = 15 * 1024 * 1024; // 15 MiB safety cap for offloaded Monid payloads

const OFFLOAD_PAYLOAD_ARRAY_KEYS = new Set([
    'videos',
    'items',
    'posts',
    'reels',
    'tweets',
    'results',
    'comments',
    'episodes',
    'shows',
    'aweme_list',
    'itemList',
]);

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

function isFailedEnvelope(body: unknown): boolean {
    if (!body || typeof body !== 'object') return false;
    const status = (body as Record<string, unknown>).status;
    if (typeof status !== 'string') return false;
    const upper = status.toUpperCase();
    return upper === 'FAILED' || upper === 'ERROR' || upper === 'CANCELLED' || upper === 'TIMEOUT';
}

function extractOffloadDescriptorUrl(candidate: unknown): string | null {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const obj = candidate as Record<string, unknown>;
    const rawUrl =
        obj.download_link ??
        obj.downloadLink ??
        obj.download_url ??
        obj.downloadUrl;
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return null;

    const keys = Object.keys(obj);
    for (const k of keys) {
        if (OFFLOAD_PAYLOAD_ARRAY_KEYS.has(k)) return null;
    }
    const hasOffloadMeta =
        'link_expires_at' in obj ||
        'file_expires_at' in obj ||
        'content_type' in obj ||
        'linkExpiresAt' in obj ||
        'fileExpiresAt' in obj ||
        'contentType' in obj;
    if (!hasOffloadMeta && keys.length > 4) return null;
    return rawUrl.trim();
}

function isSafeOffloadUrl(rawUrl: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
        return false;
    }
    // Reject loopback, link-local, and RFC1918 private IPv4/IPv6 literals
    if (
        host === '::1' ||
        host.startsWith('fe80:') ||
        host.startsWith('fc') ||
        host.startsWith('fd') ||
        /^0\./.test(host) ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
        return false;
    }
    return true;
}

function parseOffloadedText(rawText: string): unknown {
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    try {
        return JSON.parse(trimmed);
    } catch {
        // Handle NDJSON / JSONL payloads cleanly
        const lines = trimmed
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 0);
        if (lines.length > 1 && lines.every((l) => l.startsWith('{') || l.startsWith('['))) {
            try {
                return lines.map((l) => JSON.parse(l));
            } catch {
                // fall through to raw text
            }
        }
        return rawText;
    }
}

async function fetchOffloadedPayload(
    downloadUrl: string,
    fetchFn: typeof globalThis.fetch,
    signal: AbortSignal,
): Promise<unknown> {
    if (!isSafeOffloadUrl(downloadUrl)) {
        throw new Error('MONID_OFFLOAD_UNSAFE_URL');
    }
    // Never send Authorization headers to presigned cloud storage URLs
    const resp = await fetchFn(downloadUrl, {
        method: 'GET',
        headers: {
            Accept: 'application/json, text/plain;q=0.9, */*;q=0.5',
        },
        signal,
    });
    if (!resp.ok) {
        throw new Error(`MONID_OFFLOAD_HTTP_${resp.status}`);
    }
    const contentLengthHeader = resp.headers?.get?.('content-length');
    if (contentLengthHeader) {
        const declaredBytes = Number(contentLengthHeader);
        if (Number.isFinite(declaredBytes) && declaredBytes > MAX_OFFLOAD_BYTES) {
            throw new Error('MONID_OFFLOAD_TOO_LARGE');
        }
    }
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_OFFLOAD_BYTES) {
        throw new Error('MONID_OFFLOAD_TOO_LARGE');
    }
    return parseOffloadedText(text);
}

/**
 * Monid offloads large provider responses to temporary cloud storage and returns
 * a descriptor `{ download_link, content_type, link_expires_at, file_expires_at }`
 * inside `output.data` (or `output` / `data` / root). Resolve it transparently here
 * so every capability adapter receives the actual parsed JSON payload.
 */
async function resolveOffloadedOutput(
    body: unknown,
    fetchFn: typeof globalThis.fetch,
    signal: AbortSignal,
): Promise<unknown> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
    const root = body as Record<string, unknown>;

    // 1. Standard Monid envelope: { output: { data: { download_link, ... } } }
    if (root.output && typeof root.output === 'object' && !Array.isArray(root.output)) {
        const outputObj = root.output as Record<string, unknown>;
        const nestedUrl = extractOffloadDescriptorUrl(outputObj.data);
        if (nestedUrl) {
            const resolved = await fetchOffloadedPayload(nestedUrl, fetchFn, signal);
            return {
                ...root,
                output: {
                    ...outputObj,
                    data: resolved,
                },
            };
        }
        // 2. Output-level descriptor: { output: { download_link, ... } }
        const outputUrl = extractOffloadDescriptorUrl(outputObj);
        if (outputUrl) {
            const resolved = await fetchOffloadedPayload(outputUrl, fetchFn, signal);
            return {
                ...root,
                output: resolved,
            };
        }
    }

    // 3. Data-level descriptor: { data: { download_link, ... } }
    const dataUrl = extractOffloadDescriptorUrl(root.data);
    if (dataUrl) {
        const resolved = await fetchOffloadedPayload(dataUrl, fetchFn, signal);
        return {
            ...root,
            data: resolved,
        };
    }

    // 4. Root-level descriptor: { download_link, ... }
    const rootUrl = extractOffloadDescriptorUrl(root);
    if (rootUrl) {
        return fetchOffloadedPayload(rootUrl, fetchFn, signal);
    }

    return body;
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

async function finalizeMonidResponse(
    httpStatus: number,
    rawBody: unknown,
    fetchFn: typeof globalThis.fetch,
    signal: AbortSignal,
    startedMs: number,
): Promise<MonidRawResponse> {
    const blocked = isBlockedEnvelope(rawBody);
    const costUsd = parseCostUsd(rawBody);
    if (httpStatus >= 200 && httpStatus < 300 && !blocked) {
        if (isFailedEnvelope(rawBody)) {
            return {
                httpStatus: 502,
                body: rawBody,
                blocked: false,
                costUsd,
                latencyMs: Date.now() - startedMs,
            };
        }
        const resolvedBody = await resolveOffloadedOutput(rawBody, fetchFn, signal);
        return {
            httpStatus,
            body: resolvedBody,
            blocked: false,
            costUsd,
            latencyMs: Date.now() - startedMs,
        };
    }
    return {
        httpStatus,
        body: rawBody,
        blocked,
        costUsd,
        latencyMs: Date.now() - startedMs,
    };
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
                    return await finalizeMonidResponse(
                        pollResp.status,
                        pollBody,
                        fetchFn,
                        controller.signal,
                        started,
                    );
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

        return await finalizeMonidResponse(
            response.status,
            body,
            fetchFn,
            controller.signal,
            started,
        );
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
