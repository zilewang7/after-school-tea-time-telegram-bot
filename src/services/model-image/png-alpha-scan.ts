/**
 * Decode a PNG with an alpha channel far enough to know whether any pixel is
 * actually transparent. Screenshots and some generated images are saved as
 * RGBA with every pixel opaque; those can become a JPEG derivative without
 * losing anything, a real transparent sticker cannot.
 *
 * Only the common layout is decoded (8 or 16 bit, not interlaced, color type 4
 * or 6). Anything else, a decoded size above the cap, or a malformed stream
 * counts as transparent: keeping the original is always the safe answer.
 *
 * Inflating runs on the libuv pool; undoing the row filters runs here, in
 * slices that yield to the event loop so a large screenshot never stalls the
 * bot's other replies.
 */
import { promisify } from 'node:util';
import { inflate } from 'node:zlib';

const inflateAsync = promisify(inflate);

/** Inflated pixel data this scan is willing to hold (2 run at most, see the deriver) */
const MAX_RAW_BYTES = 40 * 1024 * 1024;
/** Unfiltered bytes between two yields to the event loop */
const BYTES_PER_SLICE = 1024 * 1024;

interface PngHeader {
    readonly width: number;
    readonly height: number;
    readonly bitDepth: number;
    readonly colorType: number;
    readonly interlace: number;
}

interface PixelLayout {
    readonly width: number;
    readonly height: number;
    readonly pixelBytes: number;
    readonly sampleBytes: number;
    readonly rowBytes: number;
}

const headerOf = (data: Buffer): PngHeader | null => {
    if (data.length < 33 || data.toString('ascii', 12, 16) !== 'IHDR') return null;
    return {
        width: data.readUInt32BE(16),
        height: data.readUInt32BE(20),
        bitDepth: data[24] ?? 0,
        colorType: data[25] ?? 0,
        interlace: data[28] ?? 0,
    };
};

const layoutOf = (header: PngHeader): PixelLayout | null => {
    if (header.interlace !== 0 || (header.bitDepth !== 8 && header.bitDepth !== 16)) return null;
    if (header.colorType !== 4 && header.colorType !== 6) return null;
    if (header.width === 0 || header.height === 0) return null;
    const sampleBytes = header.bitDepth / 8;
    const pixelBytes = (header.colorType === 6 ? 4 : 2) * sampleBytes;
    return {
        width: header.width,
        height: header.height,
        pixelBytes,
        sampleBytes,
        rowBytes: header.width * pixelBytes,
    };
};

/** All IDAT payloads, in order: together they are one zlib stream */
const imageDataOf = (data: Buffer): Buffer | null => {
    const parts: Buffer[] = [];
    let offset = 8;
    while (offset + 8 <= data.length) {
        const length = data.readUInt32BE(offset);
        const type = data.toString('ascii', offset + 4, offset + 8);
        const start = offset + 8;
        const end = start + length;
        if (end > data.length) return null;
        if (type === 'IDAT') parts.push(data.subarray(start, end));
        if (type === 'IEND') break;
        offset = end + 4;
    }
    return parts.length === 0 ? null : Buffer.concat(parts);
};

const paeth = (left: number, up: number, upLeft: number): number => {
    const estimate = left + up - upLeft;
    const toLeft = Math.abs(estimate - left);
    const toUp = Math.abs(estimate - up);
    const toUpLeft = Math.abs(estimate - upLeft);
    if (toLeft <= toUp && toLeft <= toUpLeft) return left;
    return toUp <= toUpLeft ? up : upLeft;
};

/**
 * Undo one row's filter in place. `previous` is the start of the row above,
 * or -1 for the first row (whose "above" is all zeros). False = bad filter.
 */
const unfilterRow = (raw: Buffer, start: number, previous: number, rowBytes: number, pixelBytes: number): boolean => {
    const filter = raw[start - 1];
    const end = start + rowBytes;
    switch (filter) {
        case 0:
            return true;
        case 1:
            for (let index = start + pixelBytes; index < end; index += 1) {
                raw[index] = ((raw[index] ?? 0) + (raw[index - pixelBytes] ?? 0)) & 0xff;
            }
            return true;
        case 2:
            if (previous < 0) return true;
            for (let index = 0; index < rowBytes; index += 1) {
                raw[start + index] = ((raw[start + index] ?? 0) + (raw[previous + index] ?? 0)) & 0xff;
            }
            return true;
        case 3:
            for (let index = 0; index < rowBytes; index += 1) {
                const left = index >= pixelBytes ? (raw[start + index - pixelBytes] ?? 0) : 0;
                const up = previous < 0 ? 0 : (raw[previous + index] ?? 0);
                raw[start + index] = ((raw[start + index] ?? 0) + ((left + up) >> 1)) & 0xff;
            }
            return true;
        case 4:
            for (let index = 0; index < rowBytes; index += 1) {
                const hasLeft = index >= pixelBytes;
                const left = hasLeft ? (raw[start + index - pixelBytes] ?? 0) : 0;
                const up = previous < 0 ? 0 : (raw[previous + index] ?? 0);
                const upLeft = previous < 0 || !hasLeft ? 0 : (raw[previous + index - pixelBytes] ?? 0);
                raw[start + index] = ((raw[start + index] ?? 0) + paeth(left, up, upLeft)) & 0xff;
            }
            return true;
        default:
            return false;
    }
};

/** Whether one unfiltered row holds a pixel whose alpha is below full */
const rowHasTransparency = (raw: Buffer, start: number, layout: PixelLayout): boolean => {
    const end = start + layout.rowBytes;
    // The alpha sample is the last one of each pixel; 16-bit alpha is opaque only as 0xFFFF
    for (let alpha = start + layout.pixelBytes - layout.sampleBytes; alpha < end; alpha += layout.pixelBytes) {
        if (raw[alpha] !== 0xff) return true;
        if (layout.sampleBytes === 2 && raw[alpha + 1] !== 0xff) return true;
    }
    return false;
};

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** True when any pixel is not fully opaque, or when the PNG cannot be judged */
export const pngHasTransparentPixels = async (data: Buffer): Promise<boolean> => {
    const header = headerOf(data);
    const layout = header === null ? null : layoutOf(header);
    if (layout === null) return true;
    const rawBytes = layout.height * (layout.rowBytes + 1);
    if (rawBytes > MAX_RAW_BYTES) return true;

    const compressed = imageDataOf(data);
    if (compressed === null) return true;
    let raw: Buffer;
    try {
        raw = await inflateAsync(compressed, { maxOutputLength: rawBytes });
    } catch {
        return true;
    }
    if (raw.length < rawBytes) return true;

    let sinceYield = 0;
    for (let row = 0; row < layout.height; row += 1) {
        const start = row * (layout.rowBytes + 1) + 1;
        const previous = row === 0 ? -1 : start - (layout.rowBytes + 1);
        if (!unfilterRow(raw, start, previous, layout.rowBytes, layout.pixelBytes)) return true;
        if (rowHasTransparency(raw, start, layout)) return true;
        sinceYield += layout.rowBytes;
        if (sinceYield >= BYTES_PER_SLICE) {
            sinceYield = 0;
            await yieldToEventLoop();
        }
    }
    return false;
};
