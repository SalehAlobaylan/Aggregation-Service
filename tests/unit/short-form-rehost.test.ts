import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    detectImageTypeFromMagicBytes,
    isEphemeralShortFormCdnUrl,
    MAX_SHORTFORM_IMAGE_BYTES,
    rehostShortFormImage,
} from '../../src/services/short-form-rehost.js';
import * as safeFetchMod from '../../src/utils/safe-fetch.js';
import * as manifestMod from '../../src/storage/manifest.js';

function makeUrl(host: string, path: string): string {
    return ['https:', '', host, path].join('/');
}

describe('short-form-rehost', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('identifies ephemeral TikTok and Instagram CDN hosts', () => {
        expect(isEphemeralShortFormCdnUrl(makeUrl('p16-sign-sg.tiktokcdn.com', 'obj/cover.jpg'))).toBe(true);
        expect(isEphemeralShortFormCdnUrl(makeUrl('scontent-iad3-1.cdninstagram.com', 'v/cover.jpg'))).toBe(true);
        expect(isEphemeralShortFormCdnUrl(makeUrl('cdn.wahb.internal', 'shortform/cover.jpg'))).toBe(false);
    });

    it('validates JPEG, PNG, and WebP magic bytes', () => {
        const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
        const webp = Buffer.from('RIFF1234WEBPxxxx');
        const bad = Buffer.from('<html>not an image</html>');

        expect(detectImageTypeFromMagicBytes(jpeg)).toBe('jpg');
        expect(detectImageTypeFromMagicBytes(png)).toBe('png');
        expect(detectImageTypeFromMagicBytes(webp)).toBe('webp');
        expect(detectImageTypeFromMagicBytes(bad)).toBeNull();
    });

    it('rehosts valid cover image from ephemeral CDN to S3 and never returns CDN URL', async () => {
        const cdnUrl = makeUrl('p16-sign-sg.tiktokcdn.com', 'obj/cover.jpg');
        const s3Url = makeUrl('s3.wahb.internal', 'shortform/default/tiktok/vid1/cover-abc.jpg');
        const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
        const closeMock = vi.fn().mockResolvedValue(undefined);
        vi.spyOn(safeFetchMod, 'safeFetchResponse').mockResolvedValue({
            url: cdnUrl,
            signal: new AbortController().signal,
            close: closeMock,
            response: new Response(jpegBytes, {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            }) as any,
        });
        const uploadSpy = vi
            .spyOn(manifestMod, 'uploadFileWithManifest')
            .mockResolvedValue({ url: s3Url } as any);

        const result = await rehostShortFormImage({
            imageUrl: cdnUrl,
            platform: 'TIKTOK',
            externalId: 'vid1',
            tenantId: 'default',
        });

        expect(result).toBe(s3Url);
        expect(isEphemeralShortFormCdnUrl(result)).toBe(false);
        expect(uploadSpy).toHaveBeenCalledTimes(1);
        expect(closeMock).toHaveBeenCalledTimes(1);
    });

    it('fails closed (returns null) when image exceeds 10MB cap or has invalid magic bytes', async () => {
        const igBigUrl = makeUrl('scontent.cdninstagram.com', 'v/big.jpg');
        const igBadUrl = makeUrl('scontent.cdninstagram.com', 'v/bad.jpg');
        const closeMock = vi.fn().mockResolvedValue(undefined);
        vi.spyOn(safeFetchMod, 'safeFetchResponse').mockResolvedValue({
            url: igBigUrl,
            signal: new AbortController().signal,
            close: closeMock,
            response: new Response(null, {
                status: 200,
                headers: {
                    'content-type': 'image/jpeg',
                    'content-length': String(MAX_SHORTFORM_IMAGE_BYTES + 1),
                },
            }) as any,
        });
        const uploadSpy = vi.spyOn(manifestMod, 'uploadFileWithManifest').mockResolvedValue({ url: 'unused' } as any);

        const oversized = await rehostShortFormImage({
            imageUrl: igBigUrl,
            platform: 'INSTAGRAM',
            externalId: 'ig1',
        });
        expect(oversized).toBeNull();
        expect(uploadSpy).not.toHaveBeenCalled();

        vi.spyOn(safeFetchMod, 'safeFetchResponse').mockResolvedValue({
            url: igBadUrl,
            signal: new AbortController().signal,
            close: closeMock,
            response: new Response(Buffer.from('not-an-image-payload-123456'), {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            }) as any,
        });

        const invalidMagic = await rehostShortFormImage({
            imageUrl: igBadUrl,
            platform: 'INSTAGRAM',
            externalId: 'ig2',
        });
        expect(invalidMagic).toBeNull();
        expect(uploadSpy).not.toHaveBeenCalled();
    });
});
