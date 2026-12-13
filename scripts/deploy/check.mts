/**
 * Read-only checks around a release. Nothing here restarts or changes anything.
 *
 *   pnpm deploy:check          before a release: image provenance, verification, in-flight replies, stop signal
 *   pnpm deploy:check --wait   after a release: wait for the new container to answer /api/health
 *                              and for its long polling to run
 *
 * A release prebuilds the immutable runtime image (`pnpm deploy:build`) while
 * the live container keeps running, then recreates the container via
 * `docker compose up -d --no-build k-on-bot`. Because stopping the container
 * interrupts any reply currently being generated, the pre-check looks for
 * replies in progress, verifies that `origin/master` passed `pnpm verify` and
 * matches local `k-on-bot:latest`, and checks whether `docker stop` reaches
 * the bot cleanly.
 *
 * Labels alone can be forged by a hand build, so both modes also require the
 * image to be the one `deploy:build` tagged `k-on-bot:<short>` with a verified
 * tree label (`provenance.mts`): `k-on-bot:latest` for the target before a
 * release, and the running container for the commit it claims in both modes.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PRODUCTION_CONTAINER, queryProduction, readLiveHealth } from '../lib/production.mts';
import {
    hasPassedVerify,
    isCommitKnownLocally,
    PRODUCTION_IMAGE_LATEST,
    readContainerImageId,
    readImageId,
    readImageRevision,
    readImageVerifiedTree,
    readVerifiedTrees,
    runCommand,
    shortCommit,
    treeOfCommit,
    versionImageTag,
} from './image.mts';
import { describePolling, isReleaseSettled, judgePolling, pollingReleaseProblem } from './polling-health.mts';
import { assessImageProvenance, shortImageId, type ProvenanceVerdict } from './provenance.mts';
import { ageSecondsOf } from './reply-age.mts';
import { stopSignalProblem } from './stop-signal.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RELEASE_BRANCH = 'master';
/**
 * A streaming reply moves its row's updatedAt forward every minute or so (the
 * heartbeat; the longest gap is a silent stretch of the model, at most 15
 * minutes), so a processing row untouched for longer is a leftover
 */
const REPLY_MAX_AGE_MS = 25 * 60 * 1000;
const WAIT_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 2000;
const COMMIT_PATTERN = /^[0-9a-f]{4,40}$/;

/** The commit pushed to origin/master: asked from the remote, not from the local ref */
const readTargetCommit = (): string | null => {
    const remote = runCommand('git', ['ls-remote', 'origin', `refs/heads/${RELEASE_BRANCH}`], REPOSITORY_ROOT);
    const commit = remote.output.split(/\s+/)[0] ?? '';
    return remote.ok && /^[0-9a-f]{40}$/.test(commit) ? commit : null;
};

const countCommits = (range: string): number | null => {
    const counted = runCommand('git', ['rev-list', '--count', range], REPOSITORY_ROOT);
    return counted.ok ? Number(counted.output) : null;
};

interface ReplyInProgress {
    chatId: unknown;
    messageId: unknown;
    ageSeconds: number;
}

const readRepliesInProgress = (): ReplyInProgress[] =>
    queryProduction(
        "SELECT chatId, messageId, updatedAt FROM bot_responses WHERE buttonState = 'processing' ORDER BY updatedAt DESC"
    ).map((row) => ({ chatId: row.chatId, messageId: row.messageId, ageSeconds: ageSecondsOf(row.updatedAt) }));

/** Reads the docker and git facts about one image and judges its provenance */
const assessImage = (
    subject: string,
    imageId: string,
    commitShort: string,
    missingLabel: 'problem' | 'warning'
): ProvenanceVerdict =>
    assessImageProvenance({
        subject,
        commitShort,
        imageId,
        versionTagImageId: readImageId(versionImageTag(commitShort)),
        verifiedTree: readImageVerifiedTree(imageId),
        expectedTree: treeOfCommit(REPOSITORY_ROOT, commitShort),
        verifiedTrees: readVerifiedTrees(REPOSITORY_ROOT),
        missingLabel,
    });

const printNotes = (notes: readonly string[]): void => {
    for (const note of notes) console.log(`         note: ${note}`);
};

/**
 * Is the production container running the image `deploy:build` made for the
 * commit it claims? `claimedCommit` falls back to the image's revision label.
 * Images released before the verified-tree label existed lack it: a warning.
 */
const checkRunningImage = (claimedCommit: string | null): string[] => {
    const runningImageId = readContainerImageId(PRODUCTION_CONTAINER);
    if (runningImageId === null) {
        console.log(`running  container \`${PRODUCTION_CONTAINER}\` not found`);
        return [];
    }
    const claimed = claimedCommit ?? readImageRevision(runningImageId).revision;
    console.log(`running  ${shortImageId(runningImageId)}  (${claimed ?? 'names no commit'})`);
    if (claimed === null) {
        return [
            `the running container \`${PRODUCTION_CONTAINER}\` (${shortImageId(runningImageId)}) names no commit; what is live cannot be traced to git`,
        ];
    }
    const verdict = assessImage(`the running container \`${PRODUCTION_CONTAINER}\``, runningImageId, claimed, 'warning');
    printNotes(verdict.warnings);
    return [...verdict.problems];
};

/** Prints the state before a release; returns the reasons not to release now */
const checkBefore = (target: string): string[] => {
    const reasons: string[] = [];
    const targetShort = shortCommit(target);
    const live = readLiveHealth();
    console.log(`live     ${live?.version ?? 'not answering'}${live?.startedAt ? `  (started ${live.startedAt})` : ''}`);
    // Informational: a release restarts polling either way
    if (live !== null) console.log(`         ${describePolling(live.polling)}`);
    console.log(`target   ${targetShort}  origin/${RELEASE_BRANCH}`);

    if (live?.version && target.startsWith(live.version)) {
        console.log('         production already runs this commit; a release ships nothing new');
    } else if (live?.version && isCommitKnownLocally(REPOSITORY_ROOT, target)) {
        const pending = countCommits(`${live.version}..${target}`);
        if (pending !== null) console.log(`         ${pending} commits to ship`);
    }

    if (!isCommitKnownLocally(REPOSITORY_ROOT, target)) {
        reasons.push(`origin/${RELEASE_BRANCH} is at a commit this checkout does not have; fetch and verify it first`);
    } else if (!hasPassedVerify(REPOSITORY_ROOT, target)) {
        reasons.push(`${targetShort} has not passed \`pnpm verify\``);
    }

    const imageInfo = readImageRevision(PRODUCTION_IMAGE_LATEST);
    if (!imageInfo.exists) {
        console.log(`image    ${PRODUCTION_IMAGE_LATEST}  not built`);
        reasons.push(`local image \`${PRODUCTION_IMAGE_LATEST}\` not found; run \`pnpm deploy:build\` first`);
    } else if (imageInfo.revision !== targetShort) {
        console.log(`image    ${PRODUCTION_IMAGE_LATEST}  (${imageInfo.revision ?? 'no revision label'})`);
        reasons.push(
            `local image \`${PRODUCTION_IMAGE_LATEST}\` is built for ${imageInfo.revision ?? 'an unknown commit'}, not ${targetShort}; run \`pnpm deploy:build\` first`
        );
    } else {
        const latestId = readImageId(PRODUCTION_IMAGE_LATEST);
        console.log(`image    ${PRODUCTION_IMAGE_LATEST}  ${latestId === null ? '' : `${shortImageId(latestId)} `}(${imageInfo.revision})`);
        if (latestId !== null) {
            // What a release ships must carry the label: deploy:build, the step before this one, always sets it
            const verdict = assessImage(`local image \`${PRODUCTION_IMAGE_LATEST}\``, latestId, targetShort, 'problem');
            printNotes(verdict.warnings);
            reasons.push(...verdict.problems);
        }
    }

    const liveCommit = live?.version && COMMIT_PATTERN.test(live.version) ? live.version : null;
    const runningProblems = checkRunningImage(liveCommit);
    if (runningProblems.length > 0) {
        console.log(
            '         production runs code that cannot be traced to a verified commit; a release replaces it, but decide that knowingly'
        );
        reasons.push(...runningProblems);
    }

    const unpushed = isCommitKnownLocally(REPOSITORY_ROOT, target) ? countCommits(`${target}..${RELEASE_BRANCH}`) : null;
    if (unpushed !== null && unpushed > 0) {
        console.log(`         note: ${unpushed} local commits on ${RELEASE_BRANCH} are not pushed and will not ship`);
    }

    const replies = readRepliesInProgress();
    const recent = replies.filter((reply) => reply.ageSeconds * 1000 < REPLY_MAX_AGE_MS);
    console.log(
        `replies in progress: ${recent.length}${replies.length > recent.length ? ` (plus ${replies.length - recent.length} stale rows)` : ''}`
    );
    for (const reply of recent) {
        console.log(`         chat ${String(reply.chatId)} message ${String(reply.messageId)}, last update ${reply.ageSeconds}s ago`);
    }
    if (recent.length > 0) reasons.push('a reply is being generated; a release would cut it off');

    // Not a reason against a release: those replies fall back to "重试"
    if (live?.resumableReplies !== null && live?.resumableReplies !== undefined) {
        console.log(`resumable replies: ${live.resumableReplies} (kept in memory; a restart drops them, "重试" still works)`);
    }

    // Informational: verifies whether `docker stop` reaches the bot cleanly
    const stopProblem = stopSignalProblem();
    if (stopProblem === undefined) {
        console.log('stop     reaches the bot: it shuts down and closes the database');
    } else {
        console.log(`stop     does NOT reach the bot: ${stopProblem}`);
        console.log(
            '         a stop will hit SIGKILL after the grace period instead of checkpointing WAL cleanly; verify ./db-data/ mount before recreating'
        );
    }
    return reasons;
};

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const containerStartedAt = (): string =>
    runCommand('docker', ['inspect', '-f', '{{.State.StartedAt}}', PRODUCTION_CONTAINER]).output;

const containerStatus = (): string =>
    runCommand('docker', ['inspect', '-f', '{{.State.Status}}', PRODUCTION_CONTAINER]).output;

/**
 * Waits for the new container to answer /api/health and, on the target build,
 * for its long polling to leave `starting`; returns what went wrong, if anything
 */
const waitForRelease = async (target: string): Promise<string[]> => {
    const startedAt = containerStartedAt();
    const waitStartedAt = Date.now();
    const deadline = waitStartedAt + WAIT_TIMEOUT_MS;
    let live = readLiveHealth();
    let status = containerStatus();
    while (!isReleaseSettled({ containerStatus: status, live, target }) && Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
        status = containerStatus();
        live = status === 'running' ? readLiveHealth() : null;
    }

    const reasons: string[] = [];
    if (status !== 'running') {
        reasons.push(`container \`${PRODUCTION_CONTAINER}\` status is \`${status || 'unknown'}\`, expected \`running\``);
    }
    if (live === null) {
        const logs = spawnSync('docker', ['logs', '--tail', '30', PRODUCTION_CONTAINER], { encoding: 'utf8' });
        const recentLogs = `${logs.stdout ?? ''}${logs.stderr ?? ''}`.trim();
        if (recentLogs !== '') console.log(recentLogs);
        reasons.push('the bot is not answering /api/health');
        return reasons;
    }

    const secondsSinceStart = Math.round((Date.now() - Date.parse(startedAt)) / 1000);
    console.log(
        `live     ${live.version ?? 'unknown'}  (status=${status}, answering ${secondsSinceStart}s after the container started)`
    );
    console.log(`         ${describePolling(live.polling)}`);

    if (live.version === null || !target.startsWith(live.version)) {
        reasons.push(`production runs ${live.version ?? 'an unknown commit'}, not ${shortCommit(target)}`);
    } else {
        if (judgePolling(live.polling).kind === 'unreported') {
            console.log('         note: this build does not report long polling; it was not checked');
        }
        const pollingProblem = pollingReleaseProblem(live.polling, Math.round((Date.now() - waitStartedAt) / 1000));
        if (pollingProblem !== null) reasons.push(pollingProblem);
    }
    reasons.push(...checkRunningImage(shortCommit(target)));
    return reasons;
};

const target = readTargetCommit();
if (target === null) {
    console.error(`could not read origin/${RELEASE_BRANCH} from the remote`);
    process.exit(1);
}
const waiting = process.argv.includes('--wait');
const reasons = waiting ? await waitForRelease(target) : checkBefore(target);
if (reasons.length === 0) {
    console.log(waiting ? `\nreleased ${shortCommit(target)}` : '\nREADY: nothing stands in the way of a release');
} else {
    console.log(`\n${waiting ? 'RELEASE PROBLEM' : 'NOT READY'}:`);
    for (const reason of reasons) console.log(`  - ${reason}`);
    process.exitCode = 1;
}
