#!/usr/bin/env node
/**
 * Watch the Hub large-media lane: gs:// media the bot sends through
 * GEMINI_LARGE_MEDIA_API_KEY are read from our bucket by whichever upstream
 * GCP project the Hub routes to, and each project has its own AiPlatform
 * service agent. gcs-egress-guard.mjs cannot see those reads; this probe is
 * the only watch on that lane.
 *
 * The probe asks the Hub to open a throwaway object (a dummy name under media/
 * costs nothing -- an unauthorised project answers 403 and names its service
 * agent, an authorised one answers 404). A service agent without access is
 * alerted by SMS (once per new set of agents) and logged; it is NOT granted
 * unless GUARD_AUTO_GRANT=1. Granting bucket access to whatever project the
 * Hub routes to was removed on purpose on 2026-10-16; the owner decides each
 * grant (`node scripts/guard/gcs-share.mjs grant --sa <SA>`).
 *
 * The target is resolved exactly like the bot (gemini-platform.ts): the lane
 * exists only when GEMINI_API_URL and GEMINI_LARGE_MEDIA_API_KEY are both set,
 * and goes to GEMINI_LARGE_MEDIA_API_URL ?? GEMINI_API_URL. Without the lane
 * the script exits 0 and probes nothing. Both request modes are probed,
 * because they route to different candidate sets: the bot streams
 * (streamGenerateContent) while a non-streaming probe can land elsewhere.
 *
 *   node scripts/guard/gcs-share-watch.mjs [--dry-run] [--force] [--json]
 *
 * Env:
 *   GUARD_AUTO_GRANT=1          grant read access to new service agents and SMS
 *                               the grant; any other value or unset = alert only
 *   GUARD_WATCH_INTERVAL_MIN=30 throttle between probes
 *   GUARD_PROBE_MODEL=gemini-3.1-pro-preview
 */
import { config as loadDotenv } from 'dotenv';
import {
    AlertDeliveryError,
    DEFAULT_PREFIX,
    DEFAULT_ROLE,
    REVOKE_HINT,
    SA_PATTERN,
    deliverAlert,
    envNumber,
    errorMessage,
    grantServiceAgent,
    isDirectRun,
    readState,
    requireCredentials,
    sendAlert,
    updateState,
} from './lib.mjs';

/**
 * @typedef {import('./lib.mjs').GuardState} GuardState
 * @typedef {{ kind: 'needs-grant', serviceAgent: string, detail: string }
 *   | { kind: 'hub-error' | 'gs-unsupported' | 'hub-unavailable' | 'unknown', detail: string }
 *   | { kind: 'authorised', detail?: undefined }
 * } SingleProbeClassification
 * @typedef {SingleProbeClassification & { streaming: boolean }} SingleProbeResult
 * @typedef {{ kind: 'needs-grant', serviceAgents: string[], results: SingleProbeResult[] }
 *   | { kind: 'authorised', detail?: undefined, results: SingleProbeResult[] }
 *   | { kind: 'gs-unsupported' | 'hub-unavailable' | 'unknown', detail: string, results: SingleProbeResult[] }
 * } ProbeResult
 * @typedef {{ base: string, key: string, bucket: string }} ProbeTarget
 * @typedef {{ kind: 'lane', base: string, key: string } | { kind: 'no-lane', reason: string }} LargeMediaLane
 */

/**
 * Where the bot sends gs:// media, with the same env precedence as the
 * GeminiPlatform constructor. Never falls back to HUB_GEMINI_* or
 * GEMINI_API_KEY: that would probe a channel the bot does not use.
 * @param {Record<string, string | undefined>} env
 * @returns {LargeMediaLane}
 */
export const resolveLargeMediaLane = (env) => {
    const apiUrl = env.GEMINI_API_URL;
    if (!apiUrl) {
        return { kind: 'no-lane', reason: 'GEMINI_API_URL is unset, so the bot sends gs:// media to its own Vertex project' };
    }
    const key = env.GEMINI_LARGE_MEDIA_API_KEY;
    if (!key) {
        return { kind: 'no-lane', reason: 'GEMINI_LARGE_MEDIA_API_KEY is unset, so the bot has no Hub large-media lane' };
    }
    return { kind: 'lane', base: env.GEMINI_LARGE_MEDIA_API_URL ?? apiUrl, key };
};

/**
 * @param {{ base: string, key: string }} lane
 * @returns {ProbeTarget}
 */
const probeTarget = ({ base, key }) => {
    const bucket = process.env.GCS_BUCKET;
    if (!bucket) throw new Error('GCS_BUCKET is required');
    return { base, key, bucket };
};

/**
 * @param {number} status
 * @param {string} text
 * @returns {SingleProbeClassification}
 */
const classify = (status, text) => {
    if (text.trimStart().startsWith('<')) return { kind: 'hub-error', detail: `HTTP ${status} (HTML)` };
    const serviceAgent = SA_PATTERN.exec(text)?.[0];
    if (serviceAgent) return { kind: 'needs-grant', serviceAgent, detail: text.slice(0, 200) };
    // Non-Vertex channels (AI Studio style) reject gs:// references outright: the
    // probe key is not bound to a Vertex pool, so large media would break.
    if (/Google Cloud Storage files directly is not supported/i.test(text)) {
        return { kind: 'gs-unsupported', detail: 'channel cannot serve gs:// media' };
    }
    // "No such object" means the permission check passed and only the dummy name
    // was missing -- i.e. this channel is already covered.
    if (/not found|no such object|does not exist/i.test(text)) return { kind: 'authorised' };
    if (/marketplace budget/.test(text)) return { kind: 'hub-unavailable', detail: 'marketplace budget exhausted' };
    if (/requires billing/.test(text)) return { kind: 'hub-unavailable', detail: 'channel without billing' };
    return { kind: 'unknown', detail: text.slice(0, 200) };
};

/**
 * @param {ProbeTarget & { streaming: boolean, probeModel: string }} options
 * @returns {Promise<SingleProbeResult>}
 */
const probeOnce = async ({ base, key, bucket, streaming, probeModel }) => {
    const body = JSON.stringify({
        contents: [
            {
                role: 'user',
                parts: [
                    { text: 'hi' },
                    { fileData: { mimeType: 'video/mp4', fileUri: `gs://${bucket}/media/__guard_probe_nonexistent.mp4` } },
                ],
            },
        ],
    });
    const suffix = streaming ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const response = await fetch(`${base}/v1beta/models/${probeModel}:${suffix}`, {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
        body,
    });
    const text = await response.text();
    return { ...classify(response.status, text), streaming };
};

/**
 * @param {ProbeTarget} target
 * @param {string} probeModel
 * @returns {Promise<ProbeResult>}
 */
const probe = async (target, probeModel) => {
    /** @type {SingleProbeResult[]} */
    const results = [];
    // Sequential on purpose: the first probe may already identify an un-granted
    // project, and the second only matters for the mode that was missed.
    for (const streaming of [true, false]) results.push(await probeOnce({ ...target, streaming, probeModel }));

    /** @type {Set<string>} */
    const discoveredSet = new Set();
    for (const entry of results) {
        if (entry.kind === 'needs-grant') discoveredSet.add(entry.serviceAgent);
    }
    const discovered = [...discoveredSet];
    if (discovered.length > 0) return { kind: 'needs-grant', serviceAgents: discovered, results };
    if (results.every((entry) => entry.kind === 'authorised')) return { kind: 'authorised', results };
    if (results.every((entry) => entry.kind === 'gs-unsupported')) {
        return { kind: 'gs-unsupported', detail: 'the probed key is not bound to a Vertex pool', results };
    }
    if (results.every((entry) => entry.kind === 'hub-unavailable' || entry.kind === 'hub-error')) {
        return {
            kind: 'hub-unavailable',
            detail: results.map((entry) => entry.detail ?? '').filter(Boolean).join('; '),
            results,
        };
    }
    return {
        kind: 'unknown',
        detail: results
            .map((entry) => `${entry.streaming ? 'stream' : 'plain'}:${entry.kind}${entry.detail ? ` (${entry.detail})` : ''}`)
            .join('; '),
        results,
    };
};

/**
 * Merge share-watch fields into the state file as it is now, and into the
 * run's copy. A probe and an alert take a while: writing the whole copy read
 * at the start would drop cooldowns the egress guard wrote meanwhile.
 * @param {GuardState} state
 * @param {import('./lib.mjs').ShareWatchState} changes
 * @returns {void}
 */
const recordShareWatch = (state, changes) => {
    state.shareWatch = { ...state.shareWatch, ...changes };
    updateState((current) => ({ ...current, shareWatch: { ...current.shareWatch, ...changes } }));
};

/**
 * Alert only when the probe enters a degraded state, not on every run.
 * @param {GuardState} state
 * @param {Exclude<ProbeResult, { kind: 'needs-grant' }>} result
 * @param {{ dryRun: boolean, asJson: boolean, alert: typeof sendAlert }} options
 * @returns {Promise<void>}
 */
const reportDegraded = async (state, result, { dryRun, asJson, alert }) => {
    const isAlertKind = result.kind === 'gs-unsupported' || result.kind === 'unknown';
    const alertDue = isAlertKind && state.shareWatch?.lastKind !== result.kind;
    if (dryRun) {
        if (alertDue && !asJson) console.log(`[dry-run] would alert: k-on-bot 大文件通道异常 (${result.kind})`);
        return;
    }
    if (alertDue) {
        await deliverAlert(
            alert,
            'k-on-bot 大文件通道异常',
            [
                '共享授权巡检发现 gs:// 大文件链路可能不可用：',
                `状态 ${result.kind}${result.detail ? ` — ${result.detail}` : ''}`,
                '检查 .env 的 GEMINI_LARGE_MEDIA_API_KEY 是否指向 Vertex 类渠道的 key。',
            ].join('\n')
        );
    }
    // Recorded after the alert went out, so a failed alert is retried next run
    recordShareWatch(state, { lastKind: result.kind });
};

/**
 * Alert-only path: name the service agents that lack access, once per new set.
 * @param {GuardState} state
 * @param {string[]} serviceAgents
 * @param {{ dryRun: boolean, asJson: boolean, alert: typeof sendAlert }} options
 * @returns {Promise<void>}
 */
const reportNeedsGrant = async (state, serviceAgents, { dryRun, asJson, alert }) => {
    const listed = serviceAgents.join('\n');
    if (!asJson) console.log(`probe: service agent(s) without bucket access; auto-grant is off (GUARD_AUTO_GRANT=1 enables it)\n${listed}`);
    const alreadyAlerted = new Set(state.shareWatch?.lastKind === 'needs-grant' ? (state.shareWatch.pendingServiceAgents ?? []) : []);
    const isNew = serviceAgents.some((serviceAgent) => !alreadyAlerted.has(serviceAgent));
    if (dryRun) {
        if (isNew && !asJson) console.log('[dry-run] would alert: k-on-bot 大文件需要授权新项目');
        return;
    }
    if (isNew) {
        await deliverAlert(
            alert,
            'k-on-bot 大文件需要授权新项目',
            [
                'hub 上游项目没有桶读权限，gs:// 大文件会失败或回退到自有 Vertex（自动授权已关闭）：',
                listed,
                '确认是可信项目后手动授权：cd ~/dockers/k-on-bot && node scripts/guard/gcs-share.mjs grant --sa <SA>',
            ].join('\n')
        );
    }
    // Recorded after the alert went out, so a failed alert is retried next run
    recordShareWatch(state, { lastKind: 'needs-grant', pendingServiceAgents: serviceAgents });
};

/**
 * @param {{
 *   dryRun: boolean,
 *   force: boolean,
 *   asJson: boolean,
 *   grant?: typeof grantServiceAgent,
 *   alert?: typeof sendAlert,
 * }} options
 * @returns {Promise<void>}
 */
export const runShareWatch = async ({ dryRun, force, asJson, grant = grantServiceAgent, alert = sendAlert }) => {
    // Granting is opt-in: the owner decided on 2026-10-16 not to auto-grant
    const autoGrant = process.env.GUARD_AUTO_GRANT === '1';
    const intervalMinutes = envNumber('GUARD_WATCH_INTERVAL_MIN', 30);
    const probeModel = process.env.GUARD_PROBE_MODEL ?? 'gemini-3.1-pro-preview';

    const lane = resolveLargeMediaLane(process.env);
    if (lane.kind === 'no-lane') {
        if (asJson) console.log(JSON.stringify({ kind: 'no-lane', detail: lane.reason }));
        else console.log(`nothing to watch: ${lane.reason}`);
        return;
    }
    const target = probeTarget(lane);
    requireCredentials();

    const state = readState();
    const lastRunAt = state.shareWatch?.lastRunAt ?? 0;
    const elapsedMinutes = (Date.now() - lastRunAt) / 60000;
    if (!force && elapsedMinutes < intervalMinutes) {
        if (!asJson) console.log(`skipped: last probe ${elapsedMinutes.toFixed(1)} min ago (< ${intervalMinutes} min)`);
        return;
    }
    if (!dryRun) recordShareWatch(state, { lastRunAt: Date.now() });

    const result = await probe(target, probeModel);
    if (asJson) console.log(JSON.stringify(result));

    if (result.kind !== 'needs-grant') {
        if (!asJson) console.log(`probe: ${result.kind}${result.detail ? ` (${result.detail})` : ''}`);
        await reportDegraded(state, result, { dryRun, asJson, alert });
        return;
    }

    const { serviceAgents } = result;
    if (!autoGrant) {
        await reportNeedsGrant(state, serviceAgents, { dryRun, asJson, alert });
        return;
    }

    /** @type {string[]} */
    const granted = [];
    for (const serviceAgent of serviceAgents) {
        const { changed } = await grant({ serviceAccount: serviceAgent, prefix: DEFAULT_PREFIX, dryRun });
        if (!asJson) console.log(changed ? `granted ${serviceAgent}` : `already granted ${serviceAgent} (waiting for IAM to propagate)`);
        if (changed && !dryRun) granted.push(serviceAgent);
    }
    if (granted.length === 0 || dryRun) return;

    await deliverAlert(
        alert,
        'k-on-bot 已自动授权新的 hub 上游项目',
        [
            '为保持 >20MB 大文件可用，已给新的上游项目开通桶只读权限：',
            granted.join('\n'),
            `角色 ${DEFAULT_ROLE}（仅 objects.get，不可枚举），限 ${DEFAULT_PREFIX} 前缀。`,
            `全部撤销：${REVOKE_HINT}`,
        ].join('\n')
    );
};

if (isDirectRun(import.meta.url)) {
    loadDotenv();
    const flags = new Set(process.argv.slice(2));
    const dryRun = flags.has('--dry-run');
    const force = flags.has('--force');
    const asJson = flags.has('--json');

    runShareWatch({ dryRun, force, asJson }).catch(async (error) => {
        const message = errorMessage(error);
        console.error(`share watch failed: ${message}`);
        if (error instanceof AlertDeliveryError) {
            // The channel that just failed would fail again
            console.error('alert delivery failed; not re-alerting through the same channel');
        } else if (!dryRun) {
            try {
                await sendAlert('k-on-bot 共享授权巡检异常', `巡检脚本运行失败：${message}`);
            } catch (nested) {
                console.error(`could not alert: ${errorMessage(nested)}`);
            }
        }
        process.exit(1);
    });
}
