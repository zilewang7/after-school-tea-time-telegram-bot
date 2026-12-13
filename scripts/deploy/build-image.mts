/**
 * Prebuilds the immutable `k-on-bot` runtime image from a clean `git archive`
 * of a verified commit while the live production container keeps running.
 *
 *   pnpm deploy:build          build from origin/master (default)
 *   pnpm deploy:build <ref>    build from a specific verified local commit/ref
 *
 * Steps:
 * 1. Resolve the target commit locally and verify its tree passed `pnpm verify`.
 * 2. Inspect the running `k-on-bot` container to capture its current image ID.
 * 3. Export a clean build context via `git archive` into a temporary directory.
 * 4. Build with BuildKit (`BUILD_COMMIT=<short>`, `NO_PROXY=registry.npmjs.org`,
 *    label `k-on-bot.verified-tree=<tree of the commit>`) and tag
 *    `k-on-bot:latest` and `k-on-bot:<short>`.
 * 5. Verify the built image's OCI revision label, verified-tree label and
 *    `/app/k-on-bot/dist/BUILD_COMMIT`.
 * 6. If the live container is running a different image ID that deploy:build tagged for the
 *    commit it claims, tag it `k-on-bot:rollback`; a hand-built image never becomes the target.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCTION_CONTAINER } from '../lib/production.mts';
import { decideRollbackTag, shortImageId } from './provenance.mts';
import {
    hasPassedVerify,
    IMAGE_REVISION_LABEL,
    mergeNoProxy,
    PRODUCTION_IMAGE_LATEST,
    PRODUCTION_IMAGE_ROLLBACK,
    readImageId,
    readImageRevision,
    readImageVerifiedTree,
    runCommand,
    shortCommit,
    treeOfCommit,
    VERIFIED_TREE_LABEL,
    versionImageTag,
} from './image.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_TARGET_REF = 'origin/master';
const NPM_REGISTRY_HOST = 'registry.npmjs.org';
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'] as const;

const parseTargetRef = (argv: readonly string[]): string | null => {
    const args = argv.slice(2);
    if (args.length === 0) return DEFAULT_TARGET_REF;
    if (args.length === 1 && args[0] !== undefined && !args[0].startsWith('-')) return args[0];
    console.error('usage: pnpm deploy:build [ref]');
    return null;
};

interface RunningContainerImage {
    imageId: string;
    revision: string | null;
}

const readRunningContainerImage = (): RunningContainerImage | null => {
    const inspected = runCommand('docker', ['inspect', '-f', '{{.State.Running}} {{.Image}}', PRODUCTION_CONTAINER]);
    if (!inspected.ok) return null;
    const [running, imageId] = inspected.output.split(/\s+/);
    if (running !== 'true' || !imageId) return null;
    return { imageId, revision: readImageRevision(imageId).revision };
};

const exportCleanArchive = (commit: string, contextDir: string): boolean => {
    const archiveFile = join(contextDir, '.git-archive.tar');
    const archived = runCommand('git', ['archive', '--format=tar', '--output', archiveFile, commit], REPOSITORY_ROOT);
    if (!archived.ok) {
        console.error(`failed to export git archive for ${shortCommit(commit)}: ${archived.stderr}`);
        return false;
    }
    const extracted = runCommand('tar', ['-xf', archiveFile, '-C', contextDir]);
    unlinkSync(archiveFile);
    if (!extracted.ok) {
        console.error(`failed to extract git archive: ${extracted.stderr}`);
        return false;
    }
    if (!existsSync(join(contextDir, 'Dockerfile'))) {
        console.error('exported archive does not contain a Dockerfile');
        return false;
    }
    return true;
};

const buildProxyArgs = (): string[] => {
    const args: string[] = [];
    for (const key of PROXY_ENV_KEYS) {
        const value = process.env[key];
        if (value !== undefined && value !== '') {
            args.push('--build-arg', `${key}=${value}`);
        }
    }
    // On this host npm/pnpm must reach registry.npmjs.org directly to avoid proxy timeouts
    const mergedUpper = mergeNoProxy(process.env.NO_PROXY ?? process.env.no_proxy, NPM_REGISTRY_HOST);
    const mergedLower = mergeNoProxy(process.env.no_proxy ?? process.env.NO_PROXY, NPM_REGISTRY_HOST);
    args.push('--build-arg', `NO_PROXY=${mergedUpper}`, '--build-arg', `no_proxy=${mergedLower}`);
    return args;
};

const formatSizeMb = (imageRef: string): string => {
    const sizeOutcome = runCommand('docker', ['image', 'inspect', '-f', '{{.Size}}', imageRef]);
    const bytes = Number(sizeOutcome.output);
    return sizeOutcome.ok && Number.isFinite(bytes) && bytes > 0 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : 'unknown size';
};

const main = (): number => {
    const targetRef = parseTargetRef(process.argv);
    if (targetRef === null) return 2;

    const resolved = runCommand('git', ['rev-parse', '--verify', `${targetRef}^{commit}`], REPOSITORY_ROOT);
    if (!resolved.ok || !/^[0-9a-f]{40}$/.test(resolved.output)) {
        console.error(`target \`${targetRef}\` does not resolve to a local commit; fetch or push first`);
        return 1;
    }
    const commit = resolved.output;
    const short = shortCommit(commit);
    const versionTag = versionImageTag(short);
    const tree = treeOfCommit(REPOSITORY_ROOT, commit);

    if (tree === null || !hasPassedVerify(REPOSITORY_ROOT, commit)) {
        console.error(`${short} (${targetRef}) has not passed \`pnpm verify\`; run \`pnpm verify\` on this commit first`);
        return 1;
    }

    const running = readRunningContainerImage();
    const contextDir = mkdtempSync(join(tmpdir(), 'k-on-bot-build-'));
    try {
        console.log(`export   ${short} (${targetRef}) -> clean archive`);
        if (!exportCleanArchive(commit, contextDir)) return 1;

        console.log(`build    ${PRODUCTION_IMAGE_LATEST}, ${versionTag}`);
        const buildArgs = [
            'build',
            '--build-arg',
            `BUILD_COMMIT=${short}`,
            // deploy:check matches this against the verified-trees record
            '--label',
            `${VERIFIED_TREE_LABEL}=${tree}`,
            ...buildProxyArgs(),
            '-t',
            PRODUCTION_IMAGE_LATEST,
            '-t',
            versionTag,
            contextDir,
        ];
        const buildOutcome = spawnSync('docker', buildArgs, {
            cwd: contextDir,
            stdio: 'inherit',
            env: { ...process.env, DOCKER_BUILDKIT: '1' },
        });
        if (buildOutcome.status !== 0) {
            console.error(`docker build failed for ${short}`);
            return buildOutcome.status ?? 1;
        }
    } finally {
        rmSync(contextDir, { recursive: true, force: true });
    }

    const revisionInfo = readImageRevision(versionTag);
    if (revisionInfo.revision !== short) {
        console.error(
            `built image label ${IMAGE_REVISION_LABEL} is ${revisionInfo.revision ?? 'missing'}, expected ${short}`
        );
        return 1;
    }

    const builtTree = readImageVerifiedTree(versionTag);
    if (builtTree !== tree) {
        console.error(`built image label ${VERIFIED_TREE_LABEL} is ${builtTree ?? 'missing'}, expected ${tree}`);
        return 1;
    }

    const commitFileOutcome = runCommand('docker', [
        'run',
        '--rm',
        '--entrypoint',
        'cat',
        versionTag,
        '/app/k-on-bot/dist/BUILD_COMMIT',
    ]);
    if (!commitFileOutcome.ok || commitFileOutcome.output !== short) {
        console.error(
            `built image /app/k-on-bot/dist/BUILD_COMMIT is ${commitFileOutcome.output || 'unreadable'}, expected ${short}`
        );
        return 1;
    }

    const builtImageId = readImageId(versionTag);
    const runningRevision = running?.revision ?? null;
    const rollback = decideRollbackTag({
        runningImageId: running?.imageId ?? null,
        runningRevision,
        runningVersionTagImageId: runningRevision === null ? null : readImageId(versionImageTag(runningRevision)),
        builtImageId,
    });
    if (rollback.kind === 'tag') {
        const tagged = runCommand('docker', ['tag', rollback.imageId, PRODUCTION_IMAGE_ROLLBACK]);
        if (!tagged.ok) {
            console.error(`warning: failed to tag ${PRODUCTION_IMAGE_ROLLBACK}: ${tagged.stderr}`);
        } else {
            const labelNote = runningRevision === null ? '' : ` (${runningRevision})`;
            console.log(`rollback ${PRODUCTION_IMAGE_ROLLBACK} -> ${rollback.imageId.slice(0, 19)}${labelNote}`);
        }
    } else {
        const current = readImageId(PRODUCTION_IMAGE_ROLLBACK);
        console.log(
            `rollback ${PRODUCTION_IMAGE_ROLLBACK} stays at ${current === null ? 'nothing' : shortImageId(current)}: ${rollback.reason}`
        );
    }

    console.log(`verified ${versionTag} (${formatSizeMb(versionTag)}, revision=${short})`);
    console.log('\nnext: pnpm deploy:check && docker compose up -d --no-build k-on-bot && pnpm deploy:check --wait');
    return 0;
};

process.exitCode = main();
