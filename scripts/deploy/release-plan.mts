/**
 * Pure release state machine for `pnpm deploy:release`.
 *
 * Enforces the switchover invariant: the pre-release gate (`deploy:check`,
 * including the in-flight reply check) always runs immediately before
 * recreating the container, never cached from an earlier check. Already
 * completed `verify` and `build` stages are derived from git/docker state so a
 * gate failure (such as an in-flight reply) stops cleanly before switching and
 * resumes at the gate without redoing verify or build.
 */
import { shortCommit } from './image.mts';

export type ReleaseStage = 'verify' | 'build' | 'gate' | 'switch' | 'wait';
export type StageAction = 'run' | 'skip';

export interface ReleaseOptions {
    readonly resumeOnly: boolean;
    readonly forceBuild: boolean;
}

export type ParsedReleaseArgs =
    | { readonly ok: true; readonly options: ReleaseOptions }
    | { readonly ok: false; readonly error: string };

export const parseReleaseArgs = (argv: readonly string[]): ParsedReleaseArgs => {
    let resumeOnly = false;
    let forceBuild = false;
    for (const arg of argv.slice(2)) {
        if (arg === '--resume') {
            resumeOnly = true;
        } else if (arg === '--force-build') {
            forceBuild = true;
        } else {
            return {
                ok: false,
                error: `unknown option \`${arg}\`\nusage: pnpm deploy:release [--resume] [--force-build]`,
            };
        }
    }
    if (resumeOnly && forceBuild) {
        return {
            ok: false,
            error: '`--resume` cannot be combined with `--force-build`',
        };
    }
    return { ok: true, options: { resumeOnly, forceBuild } };
};

export interface ReleaseState {
    /** Full 40-char commit hash of origin/master */
    readonly targetCommit: string;
    /** Whether targetCommit exists in the local git object database */
    readonly targetKnownLocally: boolean;
    /** Full 40-char commit hash of local HEAD; null when unreadable */
    readonly headCommit: string | null;
    /** Whether targetCommit's tree is recorded in k-on-bot-verified-trees */
    readonly verified: boolean;
    /** Whether local k-on-bot:latest + k-on-bot:<short> already passes provenance for targetCommit */
    readonly imageReady: boolean;
    /** True when invoked with `--resume` (require verify + build already done) */
    readonly resumeOnly: boolean;
    /** True when invoked with `--force-build` (rebuild image even when imageReady) */
    readonly forceBuild: boolean;
}

export interface PlannedStep {
    readonly stage: ReleaseStage;
    readonly action: StageAction;
    readonly reason: string;
}

export type ReleasePlanResult =
    | { readonly ok: true; readonly steps: readonly PlannedStep[] }
    | { readonly ok: false; readonly error: string };

export const planRelease = (state: ReleaseState): ReleasePlanResult => {
    const short = shortCommit(state.targetCommit);

    if (state.resumeOnly && state.forceBuild) {
        return { ok: false, error: '`--resume` cannot be combined with `--force-build`' };
    }
    if (!state.targetKnownLocally) {
        return {
            ok: false,
            error: `origin/master (${short}) is not in this checkout; run \`git fetch origin\` first`,
        };
    }

    const steps: PlannedStep[] = [];

    if (state.verified) {
        steps.push({ stage: 'verify', action: 'skip', reason: `${short} already passed pnpm verify` });
    } else if (state.resumeOnly) {
        return {
            ok: false,
            error: `cannot resume: ${short} has not passed \`pnpm verify\`; run \`pnpm deploy:release\` first`,
        };
    } else if (state.headCommit !== state.targetCommit) {
        const headLabel = state.headCommit === null ? 'unknown' : shortCommit(state.headCommit);
        return {
            ok: false,
            error: `${short} has not passed \`pnpm verify\` and HEAD is ${headLabel}; check out and verify ${short} first`,
        };
    } else {
        steps.push({ stage: 'verify', action: 'run', reason: `${short} tree not yet verified` });
    }

    if (state.imageReady && !state.forceBuild) {
        steps.push({ stage: 'build', action: 'skip', reason: `k-on-bot:latest already matches verified ${short}` });
    } else if (state.resumeOnly) {
        return {
            ok: false,
            error: `cannot resume: local image \`k-on-bot:latest\` is not ready for ${short}; run \`pnpm deploy:release\` first`,
        };
    } else {
        steps.push({
            stage: 'build',
            action: 'run',
            reason: state.forceBuild ? `rebuilding image for ${short} (--force-build)` : `building image for ${short}`,
        });
    }

    // The pre-switch gate is never skipped: in-flight replies and provenance must be fresh at switchover.
    steps.push(
        { stage: 'gate', action: 'run', reason: 'check provenance, in-flight replies, and stop signal before switch' },
        { stage: 'switch', action: 'run', reason: 'recreate k-on-bot container from prebuilt image' },
        { stage: 'wait', action: 'run', reason: 'wait for /api/health and long polling on target commit' }
    );

    return { ok: true, steps };
};

export interface ReleaseExecutionResult {
    readonly ok: boolean;
    readonly completed: readonly ReleaseStage[];
    readonly skipped: readonly ReleaseStage[];
    readonly failedAt: ReleaseStage | null;
    /** True when verify + build succeeded and only the pre-switch gate blocked switchover */
    readonly resumable: boolean;
    /** True when the container was already switched and post-release health check failed */
    readonly needsRollbackHint: boolean;
}

export type StageRunner = (stage: ReleaseStage, step: PlannedStep) => boolean;

export const executeReleasePlan = (
    steps: readonly PlannedStep[],
    runStage: StageRunner
): ReleaseExecutionResult => {
    const completed: ReleaseStage[] = [];
    const skipped: ReleaseStage[] = [];

    for (const step of steps) {
        if (step.action === 'skip') {
            skipped.push(step.stage);
            continue;
        }
        const ok = runStage(step.stage, step);
        if (!ok) {
            return {
                ok: false,
                completed,
                skipped,
                failedAt: step.stage,
                resumable: step.stage === 'gate',
                needsRollbackHint: step.stage === 'wait',
            };
        }
        completed.push(step.stage);
    }

    return {
        ok: true,
        completed,
        skipped,
        failedAt: null,
        resumable: false,
        needsRollbackHint: false,
    };
};

export const formatCheckpointLine = (result: ReleaseExecutionResult): string => {
    const stages: readonly ReleaseStage[] = ['verify', 'build', 'gate', 'switch', 'wait'];
    const parts = stages.map((stage) => {
        if (result.failedAt === stage) return `${stage}=${stage === 'gate' ? 'blocked' : 'failed'}`;
        if (result.completed.includes(stage) || result.skipped.includes(stage)) return `${stage}=done`;
        return `${stage}=pending`;
    });
    return `checkpoint  ${parts.join('  ')}`;
};
