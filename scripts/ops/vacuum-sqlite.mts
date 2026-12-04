/**
 * Controlled maintenance-window SQLite VACUUM helper for reclaiming freelist
 * pages after legacy media externalization completes.
 *
 * Safety invariants (AGENTS.md #1):
 * - Defaults to `--dry-run`: inspects container state, WAL cleanliness, and
 *   prints the exact maintenance steps WITHOUT touching any SQLite file.
 * - `--execute` REFUSES to run unless the `k-on-bot` container is stopped and
 *   `database.sqlite-wal` is absent or 0 bytes (clean shutdown checkpointed).
 * - Creates a verified full copy backup (`<db>.pre-vacuum-<timestamp>.bak`)
 *   before running `VACUUM` + `PRAGMA integrity_check` via the repo's `sqlite3`.
 *
 * Usage:
 *   npx tsx scripts/ops/vacuum-sqlite.mts
 *   npx tsx scripts/ops/vacuum-sqlite.mts --db ./db-data/database.sqlite --execute
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import { PRODUCTION_CONTAINER } from '../lib/production.mts';

interface VacuumOptions {
    readonly dbPath: string;
    readonly execute: boolean;
    readonly skipContainerCheck: boolean;
}

const DEFAULT_DB_PATH = path.resolve('db-data/database.sqlite');

const usage = (): never => {
    console.error(
        'usage: npx tsx scripts/ops/vacuum-sqlite.mts [--db PATH] [--execute] [--skip-container-check]'
    );
    process.exit(2);
};

const parseOptions = (argv: readonly string[]): VacuumOptions => {
    let dbPath = DEFAULT_DB_PATH;
    let execute = false;
    let skipContainerCheck = false;
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index] ?? '';
        if (arg === '--db') {
            const raw = argv[(index += 1)];
            if (raw === undefined || raw === '') return usage();
            dbPath = path.resolve(raw);
        } else if (arg === '--execute') {
            execute = true;
        } else if (arg === '--skip-container-check') {
            skipContainerCheck = true;
        } else if (arg === '--dry-run') {
            execute = false;
        } else {
            usage();
        }
    }
    return { dbPath, execute, skipContainerCheck };
};

const formatMiB = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;

const isProductionContainerRunning = (): { readonly running: boolean; readonly detail: string } => {
    const inspect = spawnSync(
        'docker',
        ['inspect', '-f', '{{.State.Running}}', PRODUCTION_CONTAINER],
        { encoding: 'utf8' }
    );
    if (inspect.error) {
        return { running: true, detail: `docker inspect failed: ${inspect.error.message}` };
    }
    if (inspect.status !== 0) {
        // Container does not exist -> safely stopped
        return { running: false, detail: 'container not found' };
    }
    const output = inspect.stdout.trim();
    return { running: output === 'true', detail: `State.Running=${output}` };
};

const runVacuumOnStoppedDb = async (dbPath: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
        const database = new sqlite3.Database(dbPath, (openError) => {
            if (openError !== null) {
                reject(openError);
                return;
            }
            database.exec('VACUUM;', (vacuumError) => {
                if (vacuumError !== null) {
                    database.close(() => reject(vacuumError));
                    return;
                }
                database.get<Record<string, unknown>>('PRAGMA integrity_check;', (checkError, row) => {
                    database.close((closeError) => {
                        if (checkError !== null) reject(checkError);
                        else if (closeError !== null) reject(closeError);
                        else resolve(String(row?.integrity_check ?? 'unknown'));
                    });
                });
            });
        });
    });

const main = async (): Promise<void> => {
    const options = parseOptions(process.argv.slice(2));
    if (!existsSync(options.dbPath)) {
        console.error(`[vacuum] database file not found: ${options.dbPath}`);
        process.exit(1);
    }

    const beforeBytes = statSync(options.dbPath).size;
    const walPath = `${options.dbPath}-wal`;
    const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
    const container = options.skipContainerCheck
        ? { running: false, detail: 'skipped by flag' }
        : isProductionContainerRunning();

    console.log(`[vacuum] target: ${options.dbPath} (${formatMiB(beforeBytes)})`);
    console.log(`[vacuum] WAL sidecar: ${walBytes} bytes`);
    console.log(`[vacuum] ${PRODUCTION_CONTAINER} status: ${container.detail}`);

    if (!options.execute) {
        console.log('\n[vacuum] DRY-RUN only (no files touched). Maintenance-window runbook:');
        console.log('  1. pnpm deploy:check                          # confirm 0 replies in flight');
        console.log(`  2. docker stop ${PRODUCTION_CONTAINER}        # graceful stop + WAL checkpoint`);
        console.log(`  3. npx tsx scripts/ops/vacuum-sqlite.mts --db ${options.dbPath} --execute`);
        console.log(`  4. docker compose up -d --no-build ${PRODUCTION_CONTAINER} && pnpm deploy:check --wait`);
        return;
    }

    if (container.running) {
        console.error(
            `[vacuum] REFUSED: ${PRODUCTION_CONTAINER} is still running (${container.detail}). Stop it cleanly with \`docker stop ${PRODUCTION_CONTAINER}\` first.`
        );
        process.exit(1);
    }

    if (walBytes > 0) {
        console.error(
            `[vacuum] REFUSED: ${walPath} is non-empty (${walBytes} bytes). Restart and cleanly stop ${PRODUCTION_CONTAINER} so WAL checkpoints before VACUUM.`
        );
        process.exit(1);
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = `${options.dbPath}.pre-vacuum-${stamp}.bak`;
    console.log(`[vacuum] creating verified backup: ${backupPath}`);
    copyFileSync(options.dbPath, backupPath);
    const backupBytes = statSync(backupPath).size;
    if (backupBytes !== beforeBytes) {
        console.error(`[vacuum] backup size mismatch (${backupBytes} != ${beforeBytes}); aborting.`);
        process.exit(1);
    }

    const startedAt = Date.now();
    const integrity = await runVacuumOnStoppedDb(options.dbPath);
    const elapsedMs = Date.now() - startedAt;
    const afterBytes = statSync(options.dbPath).size;

    console.log(`[vacuum] PRAGMA integrity_check = ${integrity}`);
    console.log(
        `[vacuum] size: ${formatMiB(beforeBytes)} -> ${formatMiB(afterBytes)} (reclaimed ${formatMiB(beforeBytes - afterBytes)}) in ${elapsedMs}ms`
    );
    console.log(`[vacuum] rollback if needed: cp ${backupPath} ${options.dbPath}`);

    if (integrity !== 'ok') {
        console.error('[vacuum] integrity check failed! Restore backup immediately.');
        process.exit(1);
    }
};

await main();
