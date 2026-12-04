/**
 * Offline unit cases for `src/config/media-store-config.ts` and
 * `src/services/media-blob-store.ts`:
 * - path derivation from `DB_PATH` vs explicit `MEDIA_BLOB_DIR`
 * - deterministic two-level sharding for keys with colons/special chars
 * - path traversal & NUL-byte rejection
 * - atomic write, read, stat, HTTP 206 inclusive Range stream, idempotent delete
 * - orphan `.bin` and `.tmp-*` sweeping with age & active-set protection
 *
 * Run: pnpm test:offline media-blob-store
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer as readStreamToBuffer } from 'node:stream/consumers';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const {
    DEFAULT_MEDIA_BLOB_MAX_BYTES,
    isMediaExternalWriteEnabled,
    mediaBlobMaxBytes,
    resolveMediaBlobDir,
} = await import('../../src/config/media-store-config.js');
const {
    blobRelativePathForKey,
    deleteBlob,
    openBlobReadStream,
    readBlobBytes,
    resolveSafeBlobPath,
    statBlobSize,
    sweepOrphanBlobs,
    writeBlobBytes,
} = await import('../../src/services/media-blob-store.js');

const tempRoot = mkdtempSync(path.join(tmpdir(), 'k-on-bot-media-blob-store-'));
process.once('exit', () => {
    rmSync(tempRoot, { recursive: true, force: true });
});

const withEnv = async (
    overrides: Readonly<Record<string, string | undefined>>,
    body: () => Promise<void>
): Promise<void> => {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        previous.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await body();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const results: CaseResult[] = [];

results.push(
    await runCase('media-store-config derives `<dbDir>/<dbName>.blobs` from DB_PATH and honors explicit overrides', async () => {
        const fakeDb = path.join(tempRoot, 'sub', 'database.sqlite');
        await withEnv(
            {
                DB_PATH: fakeDb,
                MEDIA_BLOB_DIR: undefined,
                MEDIA_EXTERNAL_WRITE: undefined,
                MEDIA_BLOB_MAX_BYTES: undefined,
            },
            async () => {
                expect(
                    resolveMediaBlobDir() === path.join(tempRoot, 'sub', 'database.blobs'),
                    `derives sibling .blobs dir (got ${resolveMediaBlobDir()})`
                );
                expect(
                    isMediaExternalWriteEnabled() === false,
                    'MEDIA_EXTERNAL_WRITE defaults to false in Batch A1'
                );
                expect(
                    mediaBlobMaxBytes() === DEFAULT_MEDIA_BLOB_MAX_BYTES,
                    'mediaBlobMaxBytes defaults to 2 GiB'
                );
            }
        );

        const explicitDir = path.join(tempRoot, 'custom-blobs');
        await withEnv(
            {
                MEDIA_BLOB_DIR: explicitDir,
                MEDIA_EXTERNAL_WRITE: 'true',
                MEDIA_BLOB_MAX_BYTES: '1048576',
            },
            async () => {
                expect(resolveMediaBlobDir() === path.resolve(explicitDir), 'MEDIA_BLOB_DIR overrides DB_PATH');
                expect(isMediaExternalWriteEnabled() === true, 'MEDIA_EXTERNAL_WRITE=true enables external writes');
                expect(mediaBlobMaxBytes() === 1048576, 'MEDIA_BLOB_MAX_BYTES parses positive integer');
            }
        );

        await withEnv({ MEDIA_EXTERNAL_WRITE: '0', MEDIA_BLOB_MAX_BYTES: 'not-a-number' }, async () => {
            expect(isMediaExternalWriteEnabled() === false, 'MEDIA_EXTERNAL_WRITE=0 disables external writes');
            expect(mediaBlobMaxBytes() === DEFAULT_MEDIA_BLOB_MAX_BYTES, 'invalid budget falls back to default');
        });
    })
);

results.push(
    await runCase('blobRelativePathForKey shards safely and resolveSafeBlobPath blocks traversal', async () => {
        const rel = blobRelativePathForKey('out:sha256:abc/../../weird:key');
        expect(
            /^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f]{64}\.bin$/.test(rel),
            `sharded relative POSIX path (got ${rel})`
        );

        const root = path.join(tempRoot, 'safe-root');
        const resolved = resolveSafeBlobPath(rel, root);
        expect(resolved.startsWith(`${path.resolve(root)}${path.sep}`), 'valid relPath stays under root');

        const rejectedInputs = ['', '/etc/passwd', '../escape.bin', 'aa/../../escape.bin', 'aa/bb/\0bad.bin'];
        for (const bad of rejectedInputs) {
            let threw = false;
            try {
                resolveSafeBlobPath(bad, root);
            } catch {
                threw = true;
            }
            expect(threw, `rejected unsafe path ${JSON.stringify(bad)}`);
        }
    })
);

results.push(
    await runCase('writeBlobBytes, readBlobBytes, statBlobSize, Range stream and deleteBlob work end to end', async () => {
        const root = path.join(tempRoot, 'io-root');
        const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz', 'utf8');
        const written = await writeBlobBytes('tg-file-unique-1', payload, root);

        expect(written.sizeBytes === payload.length, 'written size matches buffer length');
        expect((await statBlobSize(written.relPath, root)) === payload.length, 'statBlobSize matches');

        const readBack = await readBlobBytes(written.relPath, root);
        expect(readBack !== null && readBack.equals(payload), 'readBlobBytes returns identical bytes');

        // Inclusive HTTP Range [10..15] -> 'abcdef'
        const rangeStream = await openBlobReadStream(written.relPath, { start: 10, end: 15 }, root);
        expect(rangeStream !== null, 'openBlobReadStream returns stream for existing blob');
        const slice = rangeStream !== null ? await readStreamToBuffer(rangeStream) : Buffer.alloc(0);
        expect(slice.toString('utf8') === 'abcdef', `Range stream returned exact slice (got ${slice.toString('utf8')})`);

        const removedFirst = await deleteBlob(written.relPath, root);
        const removedSecond = await deleteBlob(written.relPath, root);
        expect(removedFirst === true && removedSecond === false, 'deleteBlob is idempotent');
        expect((await readBlobBytes(written.relPath, root)) === null, 'deleted blob returns null');
        expect((await openBlobReadStream(written.relPath, undefined, root)) === null, 'deleted blob stream returns null');
    })
);

results.push(
    await runCase('sweepOrphanBlobs removes stale unreferenced .bin and .tmp-* while keeping active and recent files', async () => {
        const root = path.join(tempRoot, 'sweep-root');
        const active = await writeBlobBytes('active-key', Buffer.from('active-data'), root);
        const staleOrphan = await writeBlobBytes('stale-orphan-key', Buffer.from('stale-orphan'), root);
        const freshOrphan = await writeBlobBytes('fresh-orphan-key', Buffer.from('fresh-orphan'), root);

        const tmpDir = path.join(root, 'aa', 'bb');
        await mkdir(tmpDir, { recursive: true });
        const staleTmp = path.join(tmpDir, '.tmp-999-stale');
        const freshTmp = path.join(tmpDir, '.tmp-999-fresh');
        await writeFile(staleTmp, Buffer.from('partial-stale'));
        await writeFile(freshTmp, Buffer.from('partial-fresh'));

        const nowMs = Date.now();
        const oldDate = new Date(nowMs - 2 * 60 * 60 * 1000); // 2 hours ago
        await utimes(active.absPath, oldDate, oldDate);
        await utimes(staleOrphan.absPath, oldDate, oldDate);
        await utimes(staleTmp, oldDate, oldDate);

        const sweep = await sweepOrphanBlobs(new Set([active.relPath]), 60 * 60 * 1000, root, nowMs);
        expect(sweep.removedBlobs === 1, `removed 1 stale orphan .bin (got ${sweep.removedBlobs})`);
        expect(sweep.removedTemps === 1, `removed 1 stale .tmp-* (got ${sweep.removedTemps})`);
        expect(sweep.freedBytes > 0, 'reported freed bytes');

        expect((await readBlobBytes(active.relPath, root)) !== null, 'active blob survived even when old');
        expect((await readBlobBytes(staleOrphan.relPath, root)) === null, 'stale orphan blob was removed');
        expect((await readBlobBytes(freshOrphan.relPath, root)) !== null, 'fresh orphan blob survived minAge window');
        expect((await statBlobSize('aa/bb/.tmp-999-stale', root)) === null, 'stale temp file was removed');
        expect((await statBlobSize('aa/bb/.tmp-999-fresh', root)) !== null, 'fresh temp file survived');
    })
);

reportResults(results);
