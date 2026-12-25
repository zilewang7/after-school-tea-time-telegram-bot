/**
 * Offline cases for `scripts/deploy/release-plan.mts`: ensures the pre-switch
 * gate (`deploy:check` / in-flight check) always runs immediately before
 * recreating the container, never proceeds to switch when blocked, and resumes
 * cleanly from the gate without redoing completed verify/build stages.
 *
 * Run: pnpm test:offline deploy-release
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    executeReleasePlan,
    formatCheckpointLine,
    parseReleaseArgs,
    planRelease,
    type ReleaseStage,
    type ReleaseState,
} from '../deploy/release-plan.mts';

const TARGET = '8167d5f0123456789abcdef0123456789abcdef0';
const OTHER = '592551b0123456789abcdef0123456789abcdef0';

const baseState: ReleaseState = {
    targetCommit: TARGET,
    targetKnownLocally: true,
    headCommit: TARGET,
    verified: false,
    imageReady: false,
    resumeOnly: false,
    forceBuild: false,
};

const results: CaseResult[] = [];

results.push(
    await runCase('fresh commit runs verify -> build -> gate -> switch -> wait in strict order', () => {
        const plan = planRelease(baseState);
        expect(plan.ok === true, 'plan succeeds for fresh target on HEAD');
        if (!plan.ok) return;

        const executed: ReleaseStage[] = [];
        const result = executeReleasePlan(plan.steps, (stage) => {
            executed.push(stage);
            return true;
        });

        expect(result.ok === true, 'release completes');
        expect(
            executed.join('>') === 'verify>build>gate>switch>wait',
            `exact order with gate right before switch, got: ${executed.join('>')}`
        );
        expect(result.skipped.length === 0, 'nothing skipped on fresh commit');
        expect(
            formatCheckpointLine(result) === 'checkpoint  verify=done  build=done  gate=done  switch=done  wait=done',
            formatCheckpointLine(result)
        );
    })
);

results.push(
    await runCase('in-flight gate failure blocks switchover and marks checkpoint resumable', () => {
        const plan = planRelease(baseState);
        expect(plan.ok === true, 'plan succeeds');
        if (!plan.ok) return;

        const executed: ReleaseStage[] = [];
        const result = executeReleasePlan(plan.steps, (stage) => {
            executed.push(stage);
            return stage !== 'gate';
        });

        expect(result.ok === false, 'release stops on gate failure');
        expect(result.failedAt === 'gate', `failedAt=gate, got ${String(result.failedAt)}`);
        expect(result.resumable === true, 'gate failure is resumable');
        expect(result.needsRollbackHint === false, 'container was not switched so no rollback hint');
        expect(
            executed.join('>') === 'verify>build>gate',
            `switch and wait must never run after gate fails, got: ${executed.join('>')}`
        );
        expect(
            formatCheckpointLine(result) === 'checkpoint  verify=done  build=done  gate=blocked  switch=pending  wait=pending',
            formatCheckpointLine(result)
        );
    })
);

results.push(
    await runCase('resuming after gate failure skips verify and build and re-runs gate before switch', () => {
        for (const resumeOnly of [true, false]) {
            const plan = planRelease({
                ...baseState,
                verified: true,
                imageReady: true,
                resumeOnly,
            });
            expect(plan.ok === true, `plan succeeds with resumeOnly=${String(resumeOnly)}`);
            if (!plan.ok) continue;

            const executed: ReleaseStage[] = [];
            const result = executeReleasePlan(plan.steps, (stage) => {
                executed.push(stage);
                return true;
            });

            expect(result.ok === true, 'resumed release succeeds');
            expect(result.skipped.join(',') === 'verify,build', `skipped verify,build, got ${result.skipped.join(',')}`);
            expect(executed.join('>') === 'gate>switch>wait', `executed gate>switch>wait, got ${executed.join('>')}`);
        }
    })
);

results.push(
    await runCase('--resume refuses to run when verify or build is missing', () => {
        const unverified = planRelease({ ...baseState, verified: false, imageReady: false, resumeOnly: true });
        expect(unverified.ok === false && unverified.error.includes('pnpm verify'), 'rejects unverified resume');

        const unbuilt = planRelease({ ...baseState, verified: true, imageReady: false, resumeOnly: true });
        expect(unbuilt.ok === false && unbuilt.error.includes('k-on-bot:latest'), 'rejects unbuilt resume');
    })
);

results.push(
    await runCase('--force-build rebuilds even when imageReady and still gates before switch', () => {
        const plan = planRelease({ ...baseState, verified: true, imageReady: true, forceBuild: true });
        expect(plan.ok === true, 'plan succeeds for --force-build');
        if (!plan.ok) return;

        const executed: ReleaseStage[] = [];
        const result = executeReleasePlan(plan.steps, (stage) => {
            executed.push(stage);
            return true;
        });

        expect(result.ok === true, 'force-build release succeeds');
        expect(result.skipped.join(',') === 'verify', 'still skips verify');
        expect(executed.join('>') === 'build>gate>switch>wait', `got ${executed.join('>')}`);
    })
);

results.push(
    await runCase('unverified target on different HEAD or unknown commit fails fast', () => {
        const wrongHead = planRelease({ ...baseState, headCommit: OTHER, verified: false });
        expect(wrongHead.ok === false && wrongHead.error.includes('HEAD is 592551b'), 'rejects wrong HEAD');

        const unknownCommit = planRelease({ ...baseState, targetKnownLocally: false });
        expect(unknownCommit.ok === false && unknownCommit.error.includes('git fetch origin'), 'rejects unknown commit');
    })
);

results.push(
    await runCase('wait failure after switch requests rollback instead of resume', () => {
        const plan = planRelease({ ...baseState, verified: true, imageReady: true, resumeOnly: true });
        expect(plan.ok === true, 'plan succeeds');
        if (!plan.ok) return;

        const result = executeReleasePlan(plan.steps, (stage) => stage !== 'wait');
        expect(result.ok === false, 'fails at wait');
        expect(result.failedAt === 'wait', 'failedAt=wait');
        expect(result.resumable === false, 'post-switch failure is not a gate resume');
        expect(result.needsRollbackHint === true, 'prints rollback hint');
        expect(
            formatCheckpointLine(result) === 'checkpoint  verify=done  build=done  gate=done  switch=done  wait=failed',
            formatCheckpointLine(result)
        );
    })
);

results.push(
    await runCase('parseReleaseArgs validates flags and rejects conflicting or unknown options', () => {
        const empty = parseReleaseArgs(['node', 'release.mts']);
        expect(empty.ok === true && !empty.options.resumeOnly && !empty.options.forceBuild, 'defaults');

        const resume = parseReleaseArgs(['node', 'release.mts', '--resume']);
        expect(resume.ok === true && resume.options.resumeOnly && !resume.options.forceBuild, '--resume');

        const force = parseReleaseArgs(['node', 'release.mts', '--force-build']);
        expect(force.ok === true && !force.options.resumeOnly && force.options.forceBuild, '--force-build');

        const conflict = parseReleaseArgs(['node', 'release.mts', '--resume', '--force-build']);
        expect(conflict.ok === false, 'rejects --resume + --force-build');

        const unknown = parseReleaseArgs(['node', 'release.mts', '--bogus']);
        expect(unknown.ok === false && unknown.error.includes('--bogus'), 'rejects unknown flag');
    })
);

reportResults(results);
