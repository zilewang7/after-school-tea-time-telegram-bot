/**
 * Resumable, gate-enforced release runner for `k-on-bot`.
 *
 *   pnpm deploy:release                verify (if needed) -> build (if needed) -> gate -> switch -> wait
 *   pnpm deploy:release --resume       resume at the switchover gate without redoing verify or build
 *   pnpm deploy:release --force-build  rebuild the image even if k-on-bot:latest already matches target
 *
 * The pre-switch gate (`pnpm deploy:check`, including the in-flight reply
 * check) always runs immediately before `docker compose up -d --no-build k-on-bot`.
 * If a reply is in flight, the command stops cleanly without touching the live
 * container and can be resumed at the gate with `pnpm deploy:release --resume`.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PRODUCTION_CONTAINER } from '../lib/production.mts';
import {
    hasPassedVerify,
    isCommitKnownLocally,
    PRODUCTION_IMAGE_LATEST,
    PRODUCTION_IMAGE_ROLLBACK,
    readImageId,
    readImageRevision,
    readImageVerifiedTree,
    readVerifiedTrees,
    runCommand,
    shortCommit,
    treeOfCommit,
    versionImageTag,
} from './image.mts';
import { assessImageProvenance } from './provenance.mts';
import {
    executeReleasePlan,
    formatCheckpointLine,
    parseReleaseArgs,
    planRelease,
    type ReleaseStage,
} from './release-plan.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RELEASE_BRANCH = 'master';
const COMMIT_40_PATTERN = /^[0-9a-f]{40}$/;

const readRemoteTargetCommit = (): string | null => {
    const remote = runCommand('git', ['ls-remote', 'origin', `refs/heads/${RELEASE_BRANCH}`], REPOSITORY_ROOT);
    const commit = remote.output.split(/\s+/)[0] ?? '';
    return remote.ok && COMMIT_40_PATTERN.test(commit) ? commit : null;
};

const readHeadCommit = (): string | null => {
    const head = runCommand('git', ['rev-parse', '--verify', 'HEAD^{commit}'], REPOSITORY_ROOT);
    return head.ok && COMMIT_40_PATTERN.test(head.output) ? head.output : null;
};

/** True when local `k-on-bot:latest` is already a traceable `deploy:build` image for `target` */
const isTargetImageReady = (target: string): boolean => {
    const targetShort = shortCommit(target);
    const revisionInfo = readImageRevision(PRODUCTION_IMAGE_LATEST);
    if (!revisionInfo.exists || revisionInfo.revision !== targetShort) return false;
    const latestId = readImageId(PRODUCTION_IMAGE_LATEST);
    if (latestId === null) return false;
    const verdict = assessImageProvenance({
        subject: `local image \`${PRODUCTION_IMAGE_LATEST}\``,
        commitShort: targetShort,
        imageId: latestId,
        versionTagImageId: readImageId(versionImageTag(targetShort)),
        verifiedTree: readImageVerifiedTree(latestId),
        expectedTree: treeOfCommit(REPOSITORY_ROOT, target),
        verifiedTrees: readVerifiedTrees(REPOSITORY_ROOT),
        missingLabel: 'problem',
    });
    return verdict.problems.length === 0;
};

const runInherited = (command: string, args: readonly string[]): boolean => {
    const outcome = spawnSync(command, [...args], {
        cwd: REPOSITORY_ROOT,
        stdio: 'inherit',
    });
    if (outcome.error) {
        console.error(`failed to spawn ${command}: ${outcome.error.message}`);
        return false;
    }
    return outcome.status === 0;
};

const runStageCommand = (stage: ReleaseStage): boolean => {
    switch (stage) {
        case 'verify':
            return runInherited('pnpm', ['verify']);
        case 'build':
            return runInherited('pnpm', ['deploy:build']);
        case 'gate':
            return runInherited('pnpm', ['deploy:check']);
        case 'switch':
            return runInherited('docker', ['compose', 'up', '-d', '--no-build', PRODUCTION_CONTAINER]);
        case 'wait':
            return runInherited('pnpm', ['deploy:check', '--wait']);
    }
};

const main = (): number => {
    const parsed = parseReleaseArgs(process.argv);
    if (!parsed.ok) {
        console.error(parsed.error);
        return 2;
    }

    const target = readRemoteTargetCommit();
    if (target === null) {
        console.error(`could not read origin/${RELEASE_BRANCH} from the remote`);
        return 1;
    }

    const targetKnownLocally = isCommitKnownLocally(REPOSITORY_ROOT, target);
    const verified = targetKnownLocally && hasPassedVerify(REPOSITORY_ROOT, target);
    const imageReady = verified && isTargetImageReady(target);

    const plan = planRelease({
        targetCommit: target,
        targetKnownLocally,
        headCommit: readHeadCommit(),
        verified,
        imageReady,
        resumeOnly: parsed.options.resumeOnly,
        forceBuild: parsed.options.forceBuild,
    });
    if (!plan.ok) {
        console.error(plan.error);
        return 1;
    }

    console.log(`release     ${shortCommit(target)}  origin/${RELEASE_BRANCH}`);
    for (const step of plan.steps) {
        if (step.action === 'skip') {
            console.log(`skip        ${step.stage.padEnd(7)} ${step.reason}`);
        }
    }

    const result = executeReleasePlan(plan.steps, (stage, step) => {
        console.log(`\n==> ${stage}: ${step.reason}`);
        return runStageCommand(stage);
    });

    if (result.ok) {
        console.log(`\n${formatCheckpointLine(result)}`);
        return 0;
    }

    console.error(`\n${formatCheckpointLine(result)}`);
    if (result.resumable) {
        console.error('paused      live container was not touched; re-run once in-flight replies clear:');
        console.error('resume      pnpm deploy:release --resume');
    } else if (result.needsRollbackHint) {
        console.error(
            `rollback    docker tag ${PRODUCTION_IMAGE_ROLLBACK} ${PRODUCTION_IMAGE_LATEST} && docker compose up -d --no-build ${PRODUCTION_CONTAINER} && pnpm deploy:check --wait`
        );
    }
    return 1;
};

process.exitCode = main();
