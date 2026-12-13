/**
 * The bot and tgs-converter must agree on what `/resize-image`, `/normalize-video`
 * and `/frame` accept (audit P2-6). The sidecar is a separate image built from
 * `tgs-converter/server.mjs`; nothing at runtime checks that its limits still
 * match the bot's, so this file reads the server source as text and compares:
 *
 * - the `/resize-image` side and quality bounds with `src/config/model-media.ts`
 *   (and every value the bot can send stays inside them);
 * - the still formats the sidecar accepts with the magic-byte sniffer: HEIC,
 *   HEIF, AVIF, BMP, TIFF and GIF are never sent to `/resize-image`;
 * - the GIF still chain (GIF → mp4 → `/frame`) with the endpoints' MIME sets,
 *   input cap and frame size.
 *
 * No database. A local stub plays the sidecar for the platform shrinker.
 *
 * Run: npx tsx scripts/offline/model-image-sidecar-contract.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createFakeResizer } from './support/fake-resizer.mts';
import { startStubServer } from './support/stub-server.mts';
import { alphaWebp, paddedGif, paddedJpeg, paddedPng } from './support/synthetic-images.mts';

// tgs-client snapshots the sidecar URL at import
const sidecar = await startStubServer();
process.env.TGS_CONVERTER_URL = sidecar.url;

const {
    MODEL_IMAGE_DEFAULTS,
    SIDECAR_MAX_QUALITY,
    SIDECAR_MAX_SIDE,
    SIDECAR_MIN_QUALITY,
    SIDECAR_MIN_SIDE,
    readModelImageConfig,
} = await import('../../src/config/model-media.js');
const { RESIZE_IMAGE_DEFAULT_MAX_SIDE, RESIZE_IMAGE_DEFAULT_QUALITY } = await import('../../src/services/tgs-client.js');
const { maxSideForBudget, planModelImage } = await import('../../src/services/model-image/model-image-plan.js');
const { GIF_STILL_MAX_INPUT_BYTES, createModelImageDeriver } = await import(
    '../../src/services/model-image/model-image-deriver.js'
);
const { setModelImageDeriverForTests, shrinkImageForPlatform } = await import(
    '../../src/services/model-image/model-image-service.js'
);
const { sniffImageMime, sniffMediaMime } = await import('../../src/ai/image-generation/image-mime.js');

const SERVER_SOURCE = readFileSync(fileURLToPath(new URL('../../tgs-converter/server.mjs', import.meta.url)), 'utf8');

/** `const NAME = 123;` or `= 20 * 1024 * 1024`; throws when the server no longer declares it that way */
const serverInteger = (name: string): number => {
    const declaration = new RegExp(`const ${name} = ([0-9][0-9_ *]*);`).exec(SERVER_SOURCE);
    if (declaration?.[1] === undefined) {
        throw new Error(`tgs-converter/server.mjs no longer declares \`const ${name} = <number>;\``);
    }
    return declaration[1]
        .split('*')
        .map((factor) => Number(factor.trim().replaceAll('_', '')))
        .reduce((product, factor) => product * factor, 1);
};

/** The fallback of `positiveIntegerEnv('NAME', <fallback>, <maximum>)` */
const serverEnvDefault = (name: string): number => {
    const declaration = new RegExp(`positiveIntegerEnv\\('${name}', ([0-9 *]+),`).exec(SERVER_SOURCE);
    if (declaration?.[1] === undefined) {
        throw new Error(`tgs-converter/server.mjs no longer reads ${name} through positiveIntegerEnv`);
    }
    return declaration[1]
        .split('*')
        .map((factor) => Number(factor.trim()))
        .reduce((product, factor) => product * factor, 1);
};

/** The string members of `const NAME = new Set([...])` */
const serverStringSet = (name: string): Set<string> => {
    const declaration = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(SERVER_SOURCE);
    if (declaration?.[1] === undefined) throw new Error(`tgs-converter/server.mjs no longer declares the set ${name}`);
    return new Set([...declaration[1].matchAll(/'([^']+)'/g)].map((member) => member[1] ?? ''));
};

/** The format names `sniffStillByteFormat` returns, i.e. what /resize-image and /crop accept */
const serverStillFormats = (): Set<string> => {
    const start = SERVER_SOURCE.indexOf('const sniffStillByteFormat = ');
    const end = SERVER_SOURCE.indexOf('};', start);
    if (start === -1 || end === -1) throw new Error('tgs-converter/server.mjs no longer has sniffStillByteFormat');
    const body = SERVER_SOURCE.slice(start, end);
    return new Set([...body.matchAll(/return '([a-z]+)'/g)].map((match) => match[1] ?? ''));
};

// ---- headers of formats the bot must not send to /resize-image ----

const PAD_TO = 900_000;

const padded = (head: Buffer): Buffer => Buffer.concat([head, Buffer.alloc(Math.max(0, PAD_TO - head.length), 9)]);

/** An ISO-BMFF `ftyp` box with the given major brand (heic, mif1, avif) */
const isoBmff = (brand: string): Buffer => {
    const box = Buffer.alloc(24);
    box.writeUInt32BE(24, 0);
    box.write('ftyp', 4, 'ascii');
    box.write(brand, 8, 'ascii');
    box.write('mif1', 16, 'ascii');
    box.write(brand, 20, 'ascii');
    return padded(box);
};

/** A BITMAPINFOHEADER bitmap claiming 4000×3000 */
const bmp = (): Buffer => {
    const header = Buffer.alloc(54);
    header.write('BM', 0, 'ascii');
    header.writeUInt32LE(PAD_TO, 2);
    header.writeUInt32LE(54, 10);
    header.writeUInt32LE(40, 14);
    header.writeInt32LE(4000, 18);
    header.writeInt32LE(3000, 22);
    return padded(header);
};

const tiff = (): Buffer => padded(Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]));

const UNSUPPORTED: ReadonlyArray<readonly [string, Buffer]> = [
    ['HEIC', isoBmff('heic')],
    ['HEIF', isoBmff('mif1')],
    ['AVIF', isoBmff('avif')],
    ['BMP', bmp()],
    ['TIFF', tiff()],
];

const cases: CaseResult[] = [];

cases.push(
    await runCase('/resize-image bounds in server.mjs match src/config/model-media.ts', () => {
        expect(serverInteger('RESIZE_MIN_SIDE') === SIDECAR_MIN_SIDE, `min side ${serverInteger('RESIZE_MIN_SIDE')} = ${SIDECAR_MIN_SIDE}`);
        expect(serverInteger('RESIZE_MAX_SIDE') === SIDECAR_MAX_SIDE, `max side ${serverInteger('RESIZE_MAX_SIDE')} = ${SIDECAR_MAX_SIDE}`);
        expect(
            serverInteger('RESIZE_MIN_QUALITY') === SIDECAR_MIN_QUALITY,
            `min quality ${serverInteger('RESIZE_MIN_QUALITY')} = ${SIDECAR_MIN_QUALITY}`
        );
        expect(
            serverInteger('RESIZE_MAX_QUALITY') === SIDECAR_MAX_QUALITY,
            `max quality ${serverInteger('RESIZE_MAX_QUALITY')} = ${SIDECAR_MAX_QUALITY}`
        );
        let missing = '';
        try {
            serverInteger('RESIZE_NO_SUCH_BOUND');
        } catch (error) {
            missing = error instanceof Error ? error.message : String(error);
        }
        expect(missing.includes('RESIZE_NO_SUCH_BOUND'), 'a renamed constant fails loudly instead of passing');
    })
);

const withinSide = (side: number): boolean => side >= SIDECAR_MIN_SIDE && side <= SIDECAR_MAX_SIDE;
const withinQuality = (quality: number): boolean => quality >= SIDECAR_MIN_QUALITY && quality <= SIDECAR_MAX_QUALITY;

cases.push(
    await runCase('every side and quality the bot can send is one the sidecar accepts', () => {
        expect(
            withinSide(serverInteger('RESIZE_DEFAULT_MAX_SIDE')) && withinQuality(serverInteger('RESIZE_DEFAULT_QUALITY')),
            'the server defaults sit inside its own bounds'
        );
        expect(
            withinSide(RESIZE_IMAGE_DEFAULT_MAX_SIDE) && withinQuality(RESIZE_IMAGE_DEFAULT_QUALITY),
            `tgs-client defaults ${RESIZE_IMAGE_DEFAULT_MAX_SIDE}/${RESIZE_IMAGE_DEFAULT_QUALITY} are accepted`
        );
        expect(
            withinSide(MODEL_IMAGE_DEFAULTS.maxSide) && withinQuality(MODEL_IMAGE_DEFAULTS.quality),
            'the derivative defaults are accepted'
        );
        for (const [side, quality] of [
            ['1', '1'],
            ['99999', '100'],
            ['-5', '-5'],
            ['2049', '96'],
        ] as const) {
            const config = readModelImageConfig({ MODEL_IMAGE_MAX_SIDE: side, MODEL_IMAGE_QUALITY: quality });
            expect(
                withinSide(config.maxSide) && withinQuality(config.quality),
                `MODEL_IMAGE_MAX_SIDE=${side} / QUALITY=${quality} clamp to ${config.maxSide}/${config.quality}`
            );
        }
        const sizes = [
            { width: 100, height: 100 },
            { width: 1080, height: 8000 },
            { width: 100, height: 9000 },
            { width: 8000, height: 8000 },
            { width: 20000, height: 300 },
            { width: 3000, height: 2000 },
        ];
        for (const size of sizes) {
            for (const budget of [SIDECAR_MIN_SIDE, MODEL_IMAGE_DEFAULTS.maxSide, SIDECAR_MAX_SIDE]) {
                const side = maxSideForBudget(size, budget, 6 * 1024 * 1024);
                expect(side === null || withinSide(side), `budget ${budget} for ${size.width}×${size.height} → ${side}`);
            }
        }
    })
);

cases.push(
    await runCase('the platform shrinker clamps its side to the sidecar bounds', async () => {
        const requested: string[] = [];
        sidecar.handle((request, response) => {
            requested.push(new URL(request.url ?? '/', sidecar.url).searchParams.get('maxSide') ?? '');
            request.resume();
            request.on('end', () => {
                response.writeHead(200, { 'Content-Type': 'image/jpeg' });
                response.end(paddedJpeg(256, 256, 1024));
            });
        });
        setModelImageDeriverForTests(createModelImageDeriver({ config: MODEL_IMAGE_DEFAULTS, resize: createFakeResizer().resize }));
        try {
            const large = await shrinkImageForPlatform(paddedPng(9000, 4000, 4000), 8000);
            const tiny = await shrinkImageForPlatform(paddedPng(9000, 4000, 4000), 100);
            expect(large !== null && tiny !== null, 'both answered');
            expect(
                requested[0] === String(SIDECAR_MAX_SIDE) && requested[1] === String(SIDECAR_MIN_SIDE),
                `sent ${requested.join(', ')}`
            );
        } finally {
            sidecar.reset();
            setModelImageDeriverForTests(null);
        }
    })
);

cases.push(
    await runCase('the still formats the sidecar accepts are exactly what the sniffer calls a still', () => {
        const formats = serverStillFormats();
        expect(
            formats.size === 3 && formats.has('png') && formats.has('jpeg') && formats.has('webp'),
            `sidecar still formats: ${[...formats].join(', ')}`
        );
        expect(sniffImageMime(paddedPng(800, 600, 2000)) === 'image/png', 'PNG');
        expect(sniffImageMime(paddedJpeg(800, 600, 2000)) === 'image/jpeg', 'JPEG');
        expect(sniffImageMime(alphaWebp(800, 600, 2000)) === 'image/webp', 'WebP');
        const gif = paddedGif(800, 600, 2000);
        expect(sniffImageMime(gif) === null && sniffMediaMime(gif) === 'image/gif', 'GIF is media, not a still');
        for (const [label, bytes] of UNSUPPORTED) {
            expect(sniffImageMime(bytes) === null && sniffMediaMime(bytes) === null, `${label} is neither`);
        }
    })
);

cases.push(
    await runCase('HEIC, HEIF, AVIF, BMP, TIFF and GIF never reach /resize-image', async () => {
        const config = { maxSide: MODEL_IMAGE_DEFAULTS.maxSide, quality: MODEL_IMAGE_DEFAULTS.quality, minBytes: 0 };
        for (const [label, bytes] of UNSUPPORTED) {
            const plan = planModelImage(bytes, config);
            expect(plan.action === 'keep' && plan.reason === 'unsupported', `${label}: plan keeps it as unsupported`);
        }
        const gifPlan = planModelImage(paddedGif(4000, 3000, PAD_TO), config);
        expect(gifPlan.action === 'keep' && gifPlan.reason === 'animated', 'GIF: plan keeps it as animated');

        const resizer = createFakeResizer();
        const deriver = createModelImageDeriver({ config: { ...MODEL_IMAGE_DEFAULTS, minBytes: 0 }, resize: resizer.resize });
        for (const [label, bytes] of UNSUPPORTED) {
            const outcome = await deriver.derive(bytes, { allowGifStill: true });
            expect(outcome.kind === 'original' && outcome.reason === 'unsupported', `${label}: original bytes`);
        }
        const gif = await deriver.derive(paddedGif(4000, 3000, PAD_TO), { allowGifStill: true });
        expect(gif.kind === 'original' && gif.reason === 'animated', 'GIF without a still maker: original bytes');
        expect(resizer.calls.length === 0, `no sidecar call at all (got ${resizer.calls.length})`);
    })
);

cases.push(
    await runCase('the GIF still chain fits the sidecar: GIF in /normalize-video, mp4 in /frame, the frame within budget', () => {
        expect(serverStringSet('NORMALIZE_VIDEO_MIMES').has('image/gif'), '/normalize-video takes image/gif');
        expect(serverStringSet('FRAME_VIDEO_MIMES').has('video/mp4'), '/frame takes the mp4 it returns');
        expect(
            GIF_STILL_MAX_INPUT_BYTES <= serverEnvDefault('NORMALIZE_MAX_INPUT_BYTES'),
            `the bot sends GIFs up to ${GIF_STILL_MAX_INPUT_BYTES}B; the sidecar takes ${serverEnvDefault('NORMALIZE_MAX_INPUT_BYTES')}B`
        );
        const frameSide = serverInteger('MAX_FRAME_DIMENSION');
        expect(
            frameSide <= MODEL_IMAGE_DEFAULTS.maxSide,
            `a ${frameSide}px frame fits the default ${MODEL_IMAGE_DEFAULTS.maxSide}² pixel budget`
        );
    })
);

await sidecar.close();
reportResults(cases);
