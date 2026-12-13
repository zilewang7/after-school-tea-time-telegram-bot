/**
 * Does a picture carry transparency? The sidecar's derivative is a JPEG, which
 * would flatten a transparent sticker or logo onto white, so such pictures keep
 * their original bytes.
 *
 * The header answers most cases. A PNG whose color type has an alpha channel
 * (4 or 6) is often fully opaque (screenshots, some generated images): those
 * are `maybe` here and `png-alpha-scan.ts` decodes them to find out.
 */

export type AlphaVerdict = 'none' | 'present' | 'maybe';

const PNG_SIGNATURE_BYTES = 8;
/** Chunk length + type */
const PNG_CHUNK_HEADER_BYTES = 8;
const PNG_CHUNK_CRC_BYTES = 4;

const pngColorTypeOf = (data: Buffer): number | null => {
    // Signature, IHDR length (4), 'IHDR' (4), width (4), height (4), bit depth (1), color type (1)
    if (data.length < 26 || data.toString('ascii', 12, 16) !== 'IHDR') return null;
    return data[25] ?? null;
};

/** Walk the chunks before the image data: a tRNS chunk means a transparent color or palette entry */
const pngHasTransparencyChunk = (data: Buffer): boolean => {
    let offset = PNG_SIGNATURE_BYTES;
    while (offset + PNG_CHUNK_HEADER_BYTES <= data.length) {
        const length = data.readUInt32BE(offset);
        const type = data.toString('ascii', offset + 4, offset + 8);
        if (type === 'tRNS') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        offset += PNG_CHUNK_HEADER_BYTES + length + PNG_CHUNK_CRC_BYTES;
    }
    return false;
};

const pngAlpha = (data: Buffer): AlphaVerdict => {
    const colorType = pngColorTypeOf(data);
    // An unreadable header is treated as transparent: keeping the original is the safe side
    if (colorType === null) return 'present';
    if (colorType === 4 || colorType === 6) return 'maybe';
    return pngHasTransparencyChunk(data) ? 'present' : 'none';
};

/**
 * WebP: the extended format flags alpha in its VP8X header; the lossless
 * format has an alpha_is_used bit; plain lossy VP8 has no alpha at all.
 */
const webpAlpha = (data: Buffer): AlphaVerdict => {
    const format = data.toString('ascii', 12, 16);
    if (format === 'VP8X') {
        const flags = data[20];
        if (flags === undefined) return 'present';
        return (flags & 0x10) === 0 ? 'none' : 'present';
    }
    if (format === 'VP8L') {
        if (data.length < 25) return 'present';
        // Signature byte 0x2f at 20, then 14+14 bits of size, then alpha_is_used
        const bits = data.readUInt32LE(21);
        return ((bits >>> 28) & 1) === 0 ? 'none' : 'present';
    }
    if (format === 'VP8 ') return 'none';
    return 'present';
};

export const alphaVerdictOf = (data: Buffer, mimeType: 'image/png' | 'image/jpeg' | 'image/webp'): AlphaVerdict => {
    switch (mimeType) {
        case 'image/jpeg':
            return 'none';
        case 'image/png':
            return pngAlpha(data);
        case 'image/webp':
            return webpAlpha(data);
    }
};
