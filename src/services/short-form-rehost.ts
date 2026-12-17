import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from '../observability/logger.js';
import { uploadFileWithManifest } from '../storage/manifest.js';
import { safeFetchResponse } from '../utils/safe-fetch.js';

export const MAX_SHORTFORM_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_IMAGE_MIME_TO_EXT: Record<string, 'jpg' | 'png' | 'webp'> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
};

const EPHEMERAL_CDN_HOST_PATTERNS = [
    /(^|\.)tiktokcdn(-[a-z0-9]+)?\.com$/i,
    /(^|\.)tiktokcdn\.us$/i,
    /(^|\.)cdninstagram\.com$/i,
    /(^|\.)fbcdn\.net$/i,
];

export function isEphemeralShortFormCdnUrl(rawUrl: string | null | undefined): boolean {
    if (!rawUrl) return false;
    try {
        const host = new URL(rawUrl).hostname.toLowerCase();
        return EPHEMERAL_CDN_HOST_PATTERNS.some((re) => re.test(host));
    } catch {
        return false;
    }
}

export function detectImageTypeFromMagicBytes(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
    if (buf.length < 12) return null;
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return 'jpg';
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
    ) {
        return 'png';
    }
    // WebP: "RIFF" .... "WEBP"
    if (
        buf[0] === 0x52 &&
        buf[1] === 0x49 &&
        buf[2] === 0x46 &&
        buf[3] === 0x46 &&
        buf[8] === 0x57 &&
        buf[9] === 0x45 &&
        buf[10] === 0x42 &&
        buf[11] === 0x50
    ) {
        return 'webp';
    }
    return null;
}

export interface RehostImageInput {
    imageUrl: string | null | undefined;
    platform: 'TIKTOK' | 'INSTAGRAM';
    externalId: string;
    tenantId?: string;
    role?: string;
    signal?: AbortSignal;
}

export interface RehostedImageResult {
    url: string;
    sha256: string;
    perceptualHash: string;
}

/**
 * Deterministic 64-bit sampled difference hash (dHash-style) over image payload
 * bytes so identical or near-identical carousel slides can be deduplicated
 * without requiring native image libraries in Aggregation-Service.
 */
export function computeSlidePerceptualHash(buf: Buffer): string {
    if (buf.length < 16) {
        return createHash('sha256').update(buf).digest('hex').slice(0, 16);
    }
    const buckets = 65;
    const means: number[] = [];
    for (let i = 0; i < buckets; i++) {
        const start = Math.floor((i * buf.length) / buckets);
        const end = Math.max(start + 1, Math.floor(((i + 1) * buf.length) / buckets));
        let sum = 0;
        for (let j = start; j < end; j++) {
            sum += buf[j] ?? 0;
        }
        means.push(sum / (end - start));
    }
    let bits = 0n;
    for (let i = 0; i < 64; i++) {
        bits = (bits << 1n) | (means[i] >= means[i + 1] ? 1n : 0n);
    }
    return bits.toString(16).padStart(16, '0');
}

/**
 * Downloads an ephemeral TikTok/Instagram cover or carousel image through
 * safeFetchResponse, validates MIME + magic bytes + 10 MB cap, and uploads it
 * to Wahb's S3/MinIO storage, returning both the S3 URL and content hashes.
 *
 * Fail-closed: returns `null` if anything fails so ephemeral CDN URLs are
 * never persisted to CMS.
 */
export async function rehostShortFormImageWithHash(
    input: RehostImageInput,
): Promise<RehostedImageResult | null> {
    const rawUrl = input.imageUrl?.trim();
    if (!rawUrl) return null;

    let fetched: Awaited<ReturnType<typeof safeFetchResponse>> | null = null;
    try {
        fetched = await safeFetchResponse(rawUrl, {
            timeoutMs: 10_000,
            signal: input.signal,
            headers: {
                Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.8',
            },
        });
        if (!fetched.response.ok) {
            logger.warn('Short-form cover rehost HTTP error', {
                platform: input.platform,
                externalId: input.externalId,
                status: fetched.response.status,
            });
            return null;
        }

        const rawContentType = (fetched.response.headers.get('content-type') ?? '')
            .split(';', 1)[0]
            .trim()
            .toLowerCase();
        if (rawContentType && !ALLOWED_IMAGE_MIME_TO_EXT[rawContentType]) {
            logger.warn('Short-form cover rehost rejected unsupported MIME', {
                platform: input.platform,
                externalId: input.externalId,
                contentType: rawContentType,
            });
            return null;
        }

        const contentLengthHeader = fetched.response.headers.get('content-length');
        if (contentLengthHeader) {
            const declared = Number(contentLengthHeader);
            if (Number.isFinite(declared) && declared > MAX_SHORTFORM_IMAGE_BYTES) {
                logger.warn('Short-form cover rehost exceeded 10MB content-length', {
                    platform: input.platform,
                    externalId: input.externalId,
                    declared,
                });
                return null;
            }
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        if (fetched.response.body) {
            const reader = fetched.response.body.getReader();
            try {
                while (true) {
                    if (fetched.signal.aborted) return null;
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        totalBytes += value.byteLength;
                        if (totalBytes > MAX_SHORTFORM_IMAGE_BYTES) {
                            await reader.cancel().catch(() => undefined);
                            logger.warn('Short-form cover rehost stream exceeded 10MB cap', {
                                platform: input.platform,
                                externalId: input.externalId,
                            });
                            return null;
                        }
                        chunks.push(Buffer.from(value));
                    }
                }
            } finally {
                reader.releaseLock();
            }
        } else {
            const arr = await fetched.response.arrayBuffer();
            if (arr.byteLength > MAX_SHORTFORM_IMAGE_BYTES) return null;
            chunks.push(Buffer.from(arr));
        }

        const buffer = Buffer.concat(chunks);
        const detectedExt = detectImageTypeFromMagicBytes(buffer);
        if (!detectedExt) {
            logger.warn('Short-form cover rehost failed magic-byte validation', {
                platform: input.platform,
                externalId: input.externalId,
            });
            return null;
        }

        const contentType =
            detectedExt === 'png'
                ? 'image/png'
                : detectedExt === 'webp'
                  ? 'image/webp'
                  : 'image/jpeg';

        const fullSha256 = createHash('sha256').update(buffer).digest('hex');
        const perceptualHash = computeSlidePerceptualHash(buffer);
        const hash = fullSha256.slice(0, 16);
        const safeTenant = (input.tenantId ?? 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeId = input.externalId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const role = (input.role ?? 'cover').replace(/[^a-zA-Z0-9_-]/g, '_');
        const key = `shortform/${safeTenant}/${input.platform.toLowerCase()}/${safeId}/${role}-${hash}.${detectedExt}`;

        const tmpFile = path.join(os.tmpdir(), `sf-rehost-${safeId}-${hash}-${randomUUID()}.${detectedExt}`);
        await fs.writeFile(tmpFile, buffer);
        try {
            const receipt = await uploadFileWithManifest(
                {
                    tenantId: input.tenantId ?? 'default',
                    artifactRole: 'thumbnail',
                    key,
                    filePath: tmpFile,
                    contentType,
                    tier: 'primary',
                    inputDigest: fullSha256,
                    creatorRole: 'short_form_rehost',
                },
                input.signal,
            );
            return {
                url: receipt.url,
                sha256: fullSha256,
                perceptualHash,
            };
        } finally {
            await fs.unlink(tmpFile).catch(() => undefined);
        }
    } catch (error) {
        logger.warn('Short-form cover rehost failed', {
            platform: input.platform,
            externalId: input.externalId,
            error: error instanceof Error ? error.message : String(error),
        });
        return null;
    } finally {
        if (fetched) {
            await fetched.close().catch(() => undefined);
        }
    }
}

export async function rehostShortFormImage(input: RehostImageInput): Promise<string | null> {
    const res = await rehostShortFormImageWithHash(input);
    return res ? res.url : null;
}
