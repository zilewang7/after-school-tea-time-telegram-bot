/**
 * A stand-in for tgs-converter's `/resize-image`: answers with a padded JPEG
 * header of the size the real sidecar would produce, records every call and
 * how many ran at once. A failure can be scripted per call.
 *
 * `createFakeGifStill` stands in for the GIF → mp4 → `/frame` chain the same
 * way: a small JPEG per call, or a scripted failure.
 */
import type { ImageResizeOutcome } from '../../../src/services/tgs-client.js';
import type { GifStillMaker, ImageResizer } from '../../../src/services/model-image/model-image-deriver.js';
import { readImageSizeOfBytes } from '../../../src/shared/image-size.js';
import { paddedJpeg } from './synthetic-images.mts';

export interface FakeResizerCall {
    readonly maxSide: number;
    readonly quality: number;
    readonly inputBytes: number;
}

export interface FakeResizer {
    readonly resize: ImageResizer;
    readonly calls: FakeResizerCall[];
    /** Most calls running at the same time so far */
    readonly peakConcurrency: () => number;
    /** Resolves once no call is running */
    readonly idle: () => Promise<void>;
}

export interface FakeResizerOptions {
    /** Each call takes this long (abortable) */
    readonly delayMs?: number;
    /** A failure for this call (1-based), or null to answer normally */
    readonly failWith?: (callNumber: number) => ImageResizeOutcome | null;
    /** Bytes of every answer; small by default so it is always smaller than the input */
    readonly outputBytes?: number;
}

const wait = (ms: number, signal: AbortSignal | undefined): Promise<boolean> =>
    new Promise((resolve) => {
        if (signal?.aborted === true) {
            resolve(false);
            return;
        }
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve(false);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve(true);
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });

export const createFakeResizer = (options: FakeResizerOptions = {}): FakeResizer => {
    const calls: FakeResizerCall[] = [];
    let running = 0;
    let peak = 0;
    const idleWaiters: Array<() => void> = [];

    const resize: ImageResizer = async (data, resizeOptions) => {
        calls.push({ maxSide: resizeOptions.maxSide, quality: resizeOptions.quality, inputBytes: data.length });
        const callNumber = calls.length;
        running += 1;
        peak = Math.max(peak, running);
        try {
            if (options.delayMs !== undefined) {
                const finished = await wait(options.delayMs, resizeOptions.signal);
                if (!finished) return { ok: false, reason: 'aborted' };
            }
            const failure = options.failWith?.(callNumber) ?? null;
            if (failure !== null) return failure;
            const source = readImageSizeOfBytes(data) ?? { width: resizeOptions.maxSide, height: resizeOptions.maxSide };
            const longSide = Math.max(source.width, source.height);
            const ratio = longSide > resizeOptions.maxSide ? resizeOptions.maxSide / longSide : 1;
            const output = {
                width: Math.max(1, Math.round(source.width * ratio)),
                height: Math.max(1, Math.round(source.height * ratio)),
            };
            return {
                ok: true,
                data: paddedJpeg(output.width, output.height, options.outputBytes ?? 4096, callNumber & 0xff),
                mimeType: 'image/jpeg',
                sourceWidth: source.width,
                sourceHeight: source.height,
                outputWidth: output.width,
                outputHeight: output.height,
            };
        } finally {
            running -= 1;
            if (running === 0) idleWaiters.splice(0).forEach((notify) => notify());
        }
    };

    return {
        resize,
        calls,
        peakConcurrency: () => peak,
        idle: () => (running === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve))),
    };
};

export interface FakeGifStill {
    readonly make: GifStillMaker;
    /** Input byte length of every call */
    readonly calls: number[];
}

export interface FakeGifStillOptions {
    /** Each call takes this long (abortable) */
    readonly delayMs?: number;
    /** What a call answers instead of a JPEG (null = failure), by 1-based call number */
    readonly answerWith?: (callNumber: number) => Buffer | null | undefined;
}

/** The first frame of a 480×270 GIF, as the sidecar's mp4 frame would come back */
export const FAKE_GIF_STILL_SIZE = { width: 480, height: 270 } as const;

export const createFakeGifStill = (options: FakeGifStillOptions = {}): FakeGifStill => {
    const calls: number[] = [];
    const make: GifStillMaker = async (data, makeOptions) => {
        calls.push(data.length);
        const callNumber = calls.length;
        if (options.delayMs !== undefined) {
            const finished = await wait(options.delayMs, makeOptions.signal);
            if (!finished) return null;
        }
        const scripted = options.answerWith?.(callNumber);
        if (scripted !== undefined) return scripted;
        return paddedJpeg(FAKE_GIF_STILL_SIZE.width, FAKE_GIF_STILL_SIZE.height, 3000, 0x40 + (callNumber & 0x3f));
    };
    return { make, calls };
};
