/**
 * Local disk storage for externalized `media_cache` binary payloads.
 *
 * Files live under `<rootDir>/<h[0..2]>/<h[2..4]>/<sha256(fileUniqueId)>.bin`
 * so arbitrary Telegram `file_unique_id` values or prefixed keys (containing `:`)
 * are safe on every filesystem and never collide or traverse directories.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { resolveMediaBlobDir } from '../config/media-store-config.js';

/** Inclusive byte range for streaming reads, matching HTTP Range semantics. */
export interface BlobByteRange {
    readonly start: number;
    readonly end: number;
}

export interface WrittenBlob {
    readonly relPath: string;
    readonly absPath: string;
    readonly sizeBytes: number;
}

export interface OrphanSweepResult {
    readonly removedBlobs: number;
    readonly removedTemps: number;
    readonly freedBytes: number;
}

/** Default minimum age before an unreferenced blob or temp file is swept (1 hour). */
export const DEFAULT_ORPHAN_MIN_AGE_MS = 60 * 60 * 1000;

const isEnoent = (error: unknown): boolean =>
    typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

/** Deterministic two-level sharded POSIX relative path derived from `fileUniqueId`. */
export const blobRelativePathForKey = (fileUniqueId: string): string => {
    const hash = createHash('sha256').update(fileUniqueId).digest('hex');
    return `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}.bin`;
};

/**
 * Resolve a stored relative blob path inside `rootDir`, rejecting absolute paths,
 * NUL bytes, or any `..` traversal that escapes `rootDir`.
 */
export const resolveSafeBlobPath = (
    relPath: string,
    rootDir = resolveMediaBlobDir()
): string => {
    if (relPath === '' || relPath.includes('\0') || path.isAbsolute(relPath)) {
        throw new Error(`Invalid media blob relative path: ${relPath}`);
    }
    const normalizedRoot = path.resolve(rootDir);
    const resolved = path.resolve(normalizedRoot, relPath);
    const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
    if (!resolved.startsWith(prefix)) {
        throw new Error(`Media blob path escapes root directory: ${relPath}`);
    }
    return resolved;
};

/**
 * Atomically write `data` to the sharded path for `fileUniqueId`:
 * writes a sibling `.tmp-<pid>-<uuid>` file first, then atomically renames it
 * into place, cleaning up the temp file on any error.
 */
export const writeBlobBytes = async (
    fileUniqueId: string,
    data: Buffer,
    rootDir = resolveMediaBlobDir()
): Promise<WrittenBlob> => {
    const relPath = blobRelativePathForKey(fileUniqueId);
    const absPath = resolveSafeBlobPath(relPath, rootDir);
    const dir = path.dirname(absPath);
    await mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomUUID()}`);
    let renamed = false;
    try {
        await writeFile(tmpPath, data);
        await rename(tmpPath, absPath);
        renamed = true;
    } finally {
        if (!renamed) {
            await unlink(tmpPath).catch(() => {});
        }
    }
    return { relPath, absPath, sizeBytes: data.length };
};

/** Read a blob's bytes from disk. Returns `null` on `ENOENT`; throws on traversal. */
export const readBlobBytes = async (
    relPath: string,
    rootDir = resolveMediaBlobDir()
): Promise<Buffer | null> => {
    const absPath = resolveSafeBlobPath(relPath, rootDir);
    try {
        return await readFile(absPath);
    } catch (error) {
        if (isEnoent(error)) return null;
        throw error;
    }
};

/** Return the byte size of an on-disk blob, or `null` if missing (`ENOENT`). */
export const statBlobSize = async (
    relPath: string,
    rootDir = resolveMediaBlobDir()
): Promise<number | null> => {
    const absPath = resolveSafeBlobPath(relPath, rootDir);
    try {
        const info = await stat(absPath);
        return info.isFile() ? info.size : null;
    } catch (error) {
        if (isEnoent(error)) return null;
        throw error;
    }
};

/**
 * Open a readable file stream for an on-disk blob (optionally bounded to an
 * inclusive byte range for HTTP 206 streaming). Returns `null` if missing.
 */
export const openBlobReadStream = async (
    relPath: string,
    range?: BlobByteRange,
    rootDir = resolveMediaBlobDir()
): Promise<Readable | null> => {
    const absPath = resolveSafeBlobPath(relPath, rootDir);
    try {
        const info = await stat(absPath);
        if (!info.isFile()) return null;
    } catch (error) {
        if (isEnoent(error)) return null;
        throw error;
    }
    return range === undefined
        ? createReadStream(absPath)
        : createReadStream(absPath, { start: range.start, end: range.end });
};

/** Delete a blob from disk, silently ignoring `ENOENT`. Returns whether a file was deleted. */
export const deleteBlob = async (
    relPath: string,
    rootDir = resolveMediaBlobDir()
): Promise<boolean> => {
    const absPath = resolveSafeBlobPath(relPath, rootDir);
    try {
        await unlink(absPath);
        return true;
    } catch (error) {
        if (isEnoent(error)) return false;
        throw error;
    }
};

/**
 * Walk `rootDir` and unlink `.tmp-*` files and unreferenced `.bin` files older
 * than `minAgeMs`. Active shard directories are kept intact to avoid racing
 * with concurrent writers.
 */
export const sweepOrphanBlobs = async (
    activeRelPaths: ReadonlySet<string>,
    minAgeMs = DEFAULT_ORPHAN_MIN_AGE_MS,
    rootDir = resolveMediaBlobDir(),
    nowMs = Date.now()
): Promise<OrphanSweepResult> => {
    const normalizedRoot = path.resolve(rootDir);
    let removedBlobs = 0;
    let removedTemps = 0;
    let freedBytes = 0;

    const walk = async (currentDir: string): Promise<void> => {
        let entries;
        try {
            entries = await readdir(currentDir, { withFileTypes: true });
        } catch (error) {
            if (isEnoent(error)) return;
            throw error;
        }
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
                continue;
            }
            if (!entry.isFile()) continue;

            const isTemp = entry.name.startsWith('.tmp-');
            const isBin = entry.name.endsWith('.bin');
            if (!isTemp && !isBin) continue;

            const relPath = path.relative(normalizedRoot, fullPath).split(path.sep).join('/');
            if (isBin && activeRelPaths.has(relPath)) continue;

            let info;
            try {
                info = await stat(fullPath);
            } catch (error) {
                if (isEnoent(error)) continue;
                throw error;
            }
            if (nowMs - info.mtimeMs < minAgeMs) continue;

            try {
                await unlink(fullPath);
                freedBytes += info.size;
                if (isTemp) removedTemps += 1;
                else removedBlobs += 1;
            } catch (error) {
                if (!isEnoent(error)) throw error;
            }
        }
    };

    await walk(normalizedRoot);
    return { removedBlobs, removedTemps, freedBytes };
};

export interface MediaBlobStoreUsage {
    readonly files: number | null;
    readonly bytes: number | null;
}

const DEFAULT_MEASURE_TIMEOUT_MS = 2_000;

/**
 * Walks the local externalized media blob directory under a soft time budget
 * to compute file count and total byte size for ops diagnostics.
 * Returns `{ files: 0, bytes: 0 }` when the directory does not exist yet,
 * and `{ files: null, bytes: null }` if the scan exceeds its time budget or fails.
 */
export const measureMediaBlobStore = async (options?: {
    readonly rootDir?: string;
    readonly timeoutMs?: number;
}): Promise<MediaBlobStoreUsage> => {
    let normalizedRoot: string;
    try {
        normalizedRoot = path.resolve(options?.rootDir ?? resolveMediaBlobDir());
    } catch {
        return { files: null, bytes: null };
    }
    const deadline = Date.now() + (options?.timeoutMs ?? DEFAULT_MEASURE_TIMEOUT_MS);
    let files = 0;
    let bytes = 0;
    let aborted = false;

    const walk = async (currentDir: string): Promise<void> => {
        if (aborted || Date.now() > deadline) {
            aborted = true;
            return;
        }
        let entries;
        try {
            entries = await readdir(currentDir, { withFileTypes: true });
        } catch (error) {
            if (isEnoent(error)) return;
            throw error;
        }
        for (const entry of entries) {
            if (Date.now() > deadline) {
                aborted = true;
                return;
            }
            const fullPath = path.join(currentDir, entry.name);
            if (entry.isDirectory()) {
                await walk(fullPath);
                continue;
            }
            if (!entry.isFile()) continue;
            try {
                const info = await stat(fullPath);
                files += 1;
                bytes += info.size;
            } catch (error) {
                if (!isEnoent(error)) throw error;
            }
        }
    };

    try {
        await walk(normalizedRoot);
    } catch {
        return { files: null, bytes: null };
    }
    if (aborted) return { files: null, bytes: null };
    return { files, bytes };
};
