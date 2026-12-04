/**
 * Shared helpers for prebuilt Docker image deployment (`deploy:build` and
 * `deploy:check`). Pure utilities with no top-level side effects so tests and
 * scripts can import them safely.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const PRODUCTION_IMAGE = 'k-on-bot';
export const PRODUCTION_IMAGE_LATEST = `${PRODUCTION_IMAGE}:latest`;
export const PRODUCTION_IMAGE_ROLLBACK = `${PRODUCTION_IMAGE}:rollback`;
export const IMAGE_REVISION_LABEL = 'org.opencontainers.image.revision';
export const VERIFIED_TREES_FILE = 'k-on-bot-verified-trees';

export interface CommandOutcome {
    ok: boolean;
    output: string;
    stderr: string;
}

export const runCommand = (command: string, args: readonly string[], cwd?: string): CommandOutcome => {
    const outcome = spawnSync(command, [...args], { cwd, encoding: 'utf8' });
    return {
        ok: outcome.status === 0,
        output: `${outcome.stdout ?? ''}`.trim(),
        stderr: `${outcome.stderr ?? ''}`.trim(),
    };
};

export const shortCommit = (commit: string): string => commit.slice(0, 7);

export const isCommitKnownLocally = (repositoryRoot: string, commit: string): boolean =>
    runCommand('git', ['cat-file', '-e', `${commit}^{commit}`], repositoryRoot).ok;

/** Checks the verified-tree record written by `scripts/verify.mts` */
export const hasPassedVerify = (repositoryRoot: string, commit: string): boolean => {
    const tree = runCommand('git', ['rev-parse', `${commit}^{tree}`], repositoryRoot);
    const commonDir = runCommand('git', ['rev-parse', '--git-common-dir'], repositoryRoot);
    if (!tree.ok || !commonDir.ok) return false;
    const record = resolve(repositoryRoot, commonDir.output, VERIFIED_TREES_FILE);
    if (!existsSync(record)) return false;
    return readFileSync(record, 'utf8')
        .split('\n')
        .some((line) => line.startsWith(`${tree.output} `));
};

export interface ImageRevisionInfo {
    exists: boolean;
    revision: string | null;
}

const VALID_REVISION_PATTERN = /^[0-9a-f]{4,40}$/;

export const readImageRevision = (imageRef: string): ImageRevisionInfo => {
    const format = `{{index .Config.Labels "${IMAGE_REVISION_LABEL}"}}`;
    const outcome = runCommand('docker', ['image', 'inspect', '-f', format, imageRef]);
    if (!outcome.ok) return { exists: false, revision: null };
    const value = outcome.output.trim();
    if (!VALID_REVISION_PATTERN.test(value)) return { exists: true, revision: null };
    return { exists: true, revision: value };
};

export const readImageId = (imageRef: string): string | null => {
    const outcome = runCommand('docker', ['image', 'inspect', '-f', '{{.Id}}', imageRef]);
    return outcome.ok && outcome.output !== '' ? outcome.output : null;
};

/** Ensures `requiredHost` is present in a comma-separated NO_PROXY list */
export const mergeNoProxy = (existing: string | undefined, requiredHost: string): string => {
    const entries = (existing ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
    const lowerTarget = requiredHost.toLowerCase();
    if (entries.some((entry) => entry.toLowerCase() === lowerTarget)) return entries.join(',');
    return [...entries, requiredHost].join(',');
};
