/**
 * Image bytes for offline cases: headers real enough for the sniffers and the
 * size reader, padded to any byte size, plus small PNGs with real (filtered,
 * deflated) pixel data for the alpha scan. Nothing here needs an encoder.
 */
import { crc32, deflateSync } from 'node:zlib';

const pngChunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typeBytes = Buffer.from(type, 'ascii');
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])) >>> 0);
    return Buffer.concat([length, typeBytes, data, checksum]);
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ihdr = (width: number, height: number, colorType: number, bitDepth = 8): Buffer => {
    const data = Buffer.alloc(13);
    data.writeUInt32BE(width, 0);
    data.writeUInt32BE(height, 4);
    data[8] = bitDepth;
    data[9] = colorType;
    return pngChunk('IHDR', data);
};

/**
 * A PNG header claiming `width×height`, padded with a private ancillary chunk
 * to `totalBytes`; its pixel data is a stub. Color type 2 (RGB) by default.
 */
export const paddedPng = (
    width: number,
    height: number,
    totalBytes: number,
    options: { readonly colorType?: number; readonly transparencyChunk?: boolean } = {}
): Buffer => {
    const head = Buffer.concat([PNG_SIGNATURE, ihdr(width, height, options.colorType ?? 2)]);
    const trns = options.transparencyChunk === true ? pngChunk('tRNS', Buffer.from([0, 0, 0, 0, 0, 0])) : Buffer.alloc(0);
    const tail = Buffer.concat([pngChunk('IDAT', deflateSync(Buffer.alloc(1))), pngChunk('IEND', Buffer.alloc(0))]);
    const fixed = head.length + trns.length + tail.length + 12;
    const padding = pngChunk('pAdd', Buffer.alloc(Math.max(0, totalBytes - fixed), 7));
    return Buffer.concat([head, trns, padding, tail]);
};

const paethOf = (left: number, up: number, upLeft: number): number => {
    const estimate = left + up - upLeft;
    const toLeft = Math.abs(estimate - left);
    const toUp = Math.abs(estimate - up);
    const toUpLeft = Math.abs(estimate - upLeft);
    if (toLeft <= toUp && toLeft <= toUpLeft) return left;
    return toUp <= toUpLeft ? up : upLeft;
};

/** One row filtered with `filter` (0–4), the way an encoder would */
const filterRow = (row: Buffer, previous: Buffer | null, filter: number, pixelBytes: number): Buffer => {
    const out = Buffer.alloc(row.length + 1);
    out[0] = filter;
    for (let index = 0; index < row.length; index += 1) {
        const value = row[index] ?? 0;
        const left = index >= pixelBytes ? (row[index - pixelBytes] ?? 0) : 0;
        const up = previous === null ? 0 : (previous[index] ?? 0);
        const upLeft = previous === null || index < pixelBytes ? 0 : (previous[index - pixelBytes] ?? 0);
        const predictor =
            filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : filter === 4 ? paethOf(left, up, upLeft) : 0;
        out[index + 1] = (value - predictor) & 0xff;
    }
    return out;
};

/**
 * A real RGBA PNG (color type 6, 8 bit) of a color gradient. Rows cycle through
 * all five filters. `transparentAt` makes one pixel half transparent.
 */
export const rgbaPng = (
    width: number,
    height: number,
    options: { readonly transparentAt?: { readonly x: number; readonly y: number } } = {}
): Buffer => {
    const pixelBytes = 4;
    const rows: Buffer[] = [];
    let previous: Buffer | null = null;
    for (let y = 0; y < height; y += 1) {
        const row = Buffer.alloc(width * pixelBytes);
        for (let x = 0; x < width; x += 1) {
            const offset = x * pixelBytes;
            row[offset] = (x * 7 + y * 3) & 0xff;
            row[offset + 1] = (x * 11) & 0xff;
            row[offset + 2] = (y * 13) & 0xff;
            row[offset + 3] = options.transparentAt?.x === x && options.transparentAt.y === y ? 0x80 : 0xff;
        }
        rows.push(filterRow(row, previous, y % 5, pixelBytes));
        previous = row;
    }
    return Buffer.concat([
        PNG_SIGNATURE,
        ihdr(width, height, 6),
        pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
};

/** A baseline JPEG header claiming `width×height`, padded to `totalBytes` */
export const paddedJpeg = (width: number, height: number, totalBytes: number, fill = 3): Buffer => {
    const frame = Buffer.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
        (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
        0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ]);
    return Buffer.concat([frame, Buffer.alloc(Math.max(0, totalBytes - frame.length), fill)]);
};

/** An extended (VP8X) WebP header with the alpha flag set, padded to `totalBytes` */
export const alphaWebp = (width: number, height: number, totalBytes: number): Buffer => {
    const header = Buffer.alloc(30);
    header.write('RIFF', 0, 'ascii');
    header.writeUInt32LE(Math.max(0, totalBytes - 8), 4);
    header.write('WEBP', 8, 'ascii');
    header.write('VP8X', 12, 'ascii');
    header.writeUInt32LE(10, 16);
    header[20] = 0x10;
    header.writeUIntLE(width - 1, 24, 3);
    header.writeUIntLE(height - 1, 27, 3);
    return Buffer.concat([header, Buffer.alloc(Math.max(0, totalBytes - header.length))]);
};

/** A GIF header claiming `width×height`, padded to `totalBytes` */
export const paddedGif = (width: number, height: number, totalBytes: number): Buffer => {
    const header = Buffer.alloc(10);
    header.write('GIF89a', 0, 'ascii');
    header.writeUInt16LE(width, 6);
    header.writeUInt16LE(height, 8);
    return Buffer.concat([header, Buffer.alloc(Math.max(0, totalBytes - header.length))]);
};
