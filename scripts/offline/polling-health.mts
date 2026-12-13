/**
 * Offline cases for long-polling health and the Hub breakers in /api/health
 * (audit 2026-12-12 P2-34 and P2-11 b): the polling state module and its
 * error classes, what GET /api/health reports (states only, never a host, a
 * key or an error text; the breakers stay null until Gemini is first used
 * and the probe never builds the platform), and the pure checks behind
 * `deploy:check --wait` (keep asking while the target build is `starting`,
 * fail on `error`/`stopped`, let an older build without the field through).
 *
 * Run: pnpm test:offline polling-health
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrammyError, HttpError } from 'grammy';
import { Hono } from 'hono';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { parseLiveHealth, type LiveHealth, type LivePolling } from '../lib/production.mts';
import { describePolling, isReleaseSettled, judgePolling, pollingReleaseProblem } from '../deploy/polling-health.mts';

const pollingStatus = await import('../../src/services/polling-status.js');
const { registerHealthRoute } = await import('../../src/panel/routes/health.js');
const { getPlatform, peekGeminiHubCircuits } = await import('../../src/ai/platform-factory.js');

type PanelEnv = import('../../src/panel/context.js').PanelEnv;

const tempDirectory = mkdtempSync(join(tmpdir(), 'k-on-bot-polling-health-'));
process.once('exit', () => rmSync(tempDirectory, { recursive: true, force: true }));

const TARGET = 'abc1234def5678abc1234def5678abc1234def56';
const HUB_HOST = 'hub.offline.invalid';
const HUB_KEY = 'offline-hub-secret-key';
const PROXY_SECRET = 'proxy.internal.invalid:8888/bot123:SECRET';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const healthApp = (): Hono<PanelEnv> => {
    const app = new Hono<PanelEnv>();
    registerHealthRoute(app, { startedAt: new Date('2026-12-13T00:00:00.000Z'), version: 'abc1234' });
    return app;
};

const readHealth = async (app: Hono<PanelEnv>): Promise<{ readonly body: Record<string, unknown>; readonly text: string }> => {
    const response = await app.request('/api/health');
    const text = await response.text();
    const body: unknown = JSON.parse(text);
    if (!isRecord(body)) throw new Error(`health is not an object: ${text}`);
    return { body, text };
};

/** The platform constructor logs its endpoints and the SDK warns about the key; neither matters here */
const quietly = <T,>(body: () => T): T => {
    const { log, warn, info, debug } = console;
    const silent = (): void => undefined;
    Object.assign(console, { log: silent, warn: silent, info: silent, debug: silent });
    try {
        return body();
    } finally {
        Object.assign(console, { log, warn, info, debug });
    }
};

const polling = (state: LivePolling['state'], errorClass: string | null = null): LivePolling => ({
    state,
    since: '2026-12-13T00:00:05.000Z',
    errorClass,
});

const liveOf = (version: string | null, livePolling: LivePolling | null): LiveHealth => ({
    version,
    startedAt: '2026-12-13T00:00:00.000Z',
    resumableReplies: 0,
    polling: livePolling,
});

const cases: Array<{ readonly name: string; readonly body: () => void | Promise<void> }> = [
    {
        name: 'polling status: starting at import, then each edge with its own time; the error keeps only its class',
        body: () => {
            const initial = pollingStatus.getPollingStatus();
            expect(initial.state === 'starting' && initial.lastErrorClass === null, `starts as starting (got ${JSON.stringify(initial)})`);
            expect(!Number.isNaN(Date.parse(initial.since)), 'since is a time');

            pollingStatus.markPollingStarting(new Date('2026-12-13T00:00:01.000Z'));
            pollingStatus.markPollingRunning(new Date('2026-12-13T00:00:02.000Z'));
            const running = pollingStatus.getPollingStatus();
            expect(
                running.state === 'running' && running.since === '2026-12-13T00:00:02.000Z',
                `running since the onStart time (got ${JSON.stringify(running)})`
            );

            const conflict = new GrammyError(
                'Call to getUpdates failed!',
                { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' },
                'getUpdates',
                {}
            );
            pollingStatus.markPollingFailed(conflict, new Date('2026-12-13T00:00:03.000Z'));
            const failed = pollingStatus.getPollingStatus();
            expect(
                failed.state === 'error' && failed.lastErrorClass === 'GrammyError 409' && failed.since === '2026-12-13T00:00:03.000Z',
                `409 is an error with its class (got ${JSON.stringify(failed)})`
            );
            expect(!JSON.stringify(failed).includes('Conflict'), 'the description is not kept');

            pollingStatus.markPollingStopped(new Date('2026-12-13T00:00:04.000Z'));
            const stopped = pollingStatus.getPollingStatus();
            expect(stopped.state === 'stopped' && stopped.lastErrorClass === 'GrammyError 409', `the last error class stays (got ${JSON.stringify(stopped)})`);
        },
    },
    {
        name: 'error class: Telegram code, network error, odd names and non-errors; never the message',
        body: () => {
            const revoked = new GrammyError('Call to getMe failed!', { ok: false, error_code: 401, description: 'Unauthorized' }, 'getMe', {});
            expect(pollingStatus.pollingErrorClassOf(revoked) === 'GrammyError 401', '401 keeps its code');
            const network = new HttpError(`Network request for 'getMe' failed! ${PROXY_SECRET}`, new Error(PROXY_SECRET));
            expect(pollingStatus.pollingErrorClassOf(network) === 'HttpError', 'a network failure is HttpError, without its text');
            const renamed = Object.assign(new Error('x'), { name: `Bad name ${PROXY_SECRET}` });
            expect(pollingStatus.pollingErrorClassOf(renamed) === 'Error', 'a name that is not an identifier reads as Error');
            expect(pollingStatus.pollingErrorClassOf(new TypeError('boom')) === 'TypeError', 'a plain error keeps its name');
            expect(pollingStatus.pollingErrorClassOf(PROXY_SECRET) === 'NonError', 'a thrown string is NonError');
            expect(pollingStatus.pollingErrorClassOf(undefined) === 'NonError', 'undefined is NonError');
        },
    },
    {
        name: 'GET /api/health reports polling as it moves, and a failure by class only',
        body: async () => {
            const app = healthApp();
            pollingStatus.markPollingStarting(new Date('2026-12-13T00:01:00.000Z'));
            const starting = await readHealth(app);
            expect(
                starting.body.polling === 'starting' &&
                    starting.body.pollingSince === '2026-12-13T00:01:00.000Z' &&
                    starting.body.version === 'abc1234',
                `starting (got ${starting.text})`
            );

            pollingStatus.markPollingRunning(new Date('2026-12-13T00:01:02.000Z'));
            const running = await readHealth(app);
            expect(running.body.polling === 'running' && running.body.pollingSince === '2026-12-13T00:01:02.000Z', `read per request (got ${running.text})`);

            pollingStatus.markPollingFailed(new HttpError(`Network request failed ${PROXY_SECRET}`, new Error(PROXY_SECRET)));
            const failed = await readHealth(app);
            expect(failed.body.polling === 'error' && failed.body.pollingErrorClass === 'HttpError', `error with its class (got ${failed.text})`);
            expect(!failed.text.includes('proxy.internal') && !failed.text.includes('SECRET'), 'no host or token in the body');
            expect(failed.body.ok === true, 'health itself stays ok: the panel still answers');
        },
    },
    {
        name: 'GET /api/health: Hub breakers are null before Gemini is used, then lane states only',
        body: async () => {
            const app = healthApp();
            const before = await readHealth(app);
            expect(before.body.hubCircuits === null, `null before the first Gemini use (got ${before.text})`);
            expect(peekGeminiHubCircuits() === null, 'the probe did not build the platform');

            const serviceAccount = join(tempDirectory, 'offline-sa.json');
            writeFileSync(serviceAccount, JSON.stringify({ type: 'service_account', project_id: 'offline-project' }));
            process.env.GEMINI_API_URL = `https://${HUB_HOST}`;
            process.env.GEMINI_API_KEY = HUB_KEY;
            process.env.GOOGLE_CLOUD_PROJECT = 'offline-project';
            process.env.GOOGLE_APPLICATION_CREDENTIALS = serviceAccount;
            for (const key of ['GEMINI_VERTEX_FALLBACK', 'GEMINI_HUB_SECONDARY_API_KEY', 'GEMINI_LARGE_MEDIA_API_KEY', 'GEMINI_IMAGE_API_KEY', 'GEMINI_IMAGE_API_URL', 'GEMINI_IMAGE_USE_VERTEX', 'OPENCODE_GO_API_KEY']) {
                delete process.env[key];
            }
            quietly(() => getPlatform('gemini-offline-model'));

            const after = await readHealth(app);
            const circuits = after.body.hubCircuits;
            expect(Array.isArray(circuits) && circuits.length > 0, `breakers reported once the platform exists (got ${after.text})`);
            const list: unknown[] = Array.isArray(circuits) ? circuits : [];
            const lanes = list.map((circuit) => (isRecord(circuit) ? circuit.lane : undefined));
            expect(lanes.includes('hub'), `the Hub lane is listed (got ${JSON.stringify(lanes)})`);
            const allowedKeys = 'consecutiveFailures,lane,nextProbeAt,openedAt,state';
            expect(
                list.every((circuit) => isRecord(circuit) && Object.keys(circuit).sort().join(',') === allowedKeys),
                `each breaker carries only ${allowedKeys}`
            );
            expect(
                list.every((circuit) => isRecord(circuit) && circuit.state === 'closed' && circuit.openedAt === null && circuit.consecutiveFailures === 0),
                'a fresh platform has every breaker closed'
            );
            expect(
                !after.text.includes(HUB_HOST) && !after.text.includes(HUB_KEY) && !after.text.includes('offline-project'),
                'no endpoint, key or project in the body'
            );
        },
    },
    {
        name: 'parseLiveHealth: the polling fields, a build without them, an unknown state, and garbage',
        body: () => {
            const full = parseLiveHealth(
                JSON.stringify({
                    ok: true,
                    version: 'abc1234',
                    startedAt: '2026-12-13T00:00:00.000Z',
                    resumableReplies: 2,
                    polling: 'error',
                    pollingSince: '2026-12-13T00:00:09.000Z',
                    pollingErrorClass: 'GrammyError 409',
                    hubCircuits: null,
                })
            );
            expect(
                full?.polling?.state === 'error' &&
                    full.polling.since === '2026-12-13T00:00:09.000Z' &&
                    full.polling.errorClass === 'GrammyError 409' &&
                    full.resumableReplies === 2,
                `every field read (got ${JSON.stringify(full)})`
            );
            const older = parseLiveHealth(JSON.stringify({ ok: true, version: 'abc1234', startedAt: '2026-12-13T00:00:00.000Z', resumableReplies: 0 }));
            expect(older !== null && older.polling === null && older.version === 'abc1234', `an older build: polling null (got ${JSON.stringify(older)})`);
            const unknown = parseLiveHealth(JSON.stringify({ version: 'abc1234', polling: 'degraded' }));
            expect(
                unknown?.polling?.state === 'unrecognized' && unknown.polling.since === null && unknown.polling.errorClass === null,
                `an unknown state is unrecognized (got ${JSON.stringify(unknown)})`
            );
            expect(parseLiveHealth('<html>502</html>') === null, 'not JSON: null');
            expect(parseLiveHealth('[1,2]') === null, 'not an object: null');
            expect(parseLiveHealth('') === null, 'empty: null');
        },
    },
    {
        name: 'judgePolling and pollingReleaseProblem: running and older builds pass, starting times out, error and stopped fail clearly',
        body: () => {
            expect(judgePolling(polling('running')).kind === 'running', 'running');
            expect(pollingReleaseProblem(polling('running'), 12) === null, 'running: no problem');
            expect(judgePolling(null).kind === 'unreported', 'no field: unreported');
            expect(pollingReleaseProblem(null, 12) === null, 'an older build is not held against the release');

            const starting = pollingReleaseProblem(polling('starting'), 300);
            expect(starting?.includes('did not start within 300s') === true && starting.includes('2026-12-13T00:00:05.000Z'), `timeout (got ${String(starting)})`);

            const conflict = pollingReleaseProblem(polling('error', 'GrammyError 409'), 4);
            expect(
                conflict?.includes('long polling is error') === true && conflict.includes('GrammyError 409') && conflict.includes('same token'),
                `409 says what it usually means (got ${String(conflict)})`
            );
            const revoked = pollingReleaseProblem(polling('error', 'GrammyError 401'), 4);
            expect(revoked?.includes('rejected the bot token') === true, `401 hint (got ${String(revoked)})`);
            const network = pollingReleaseProblem(polling('error', 'HttpError'), 4);
            expect(network?.includes(': HttpError;') === true, `an unhinted class is named as is (got ${String(network)})`);
            const stopped = pollingReleaseProblem(polling('stopped'), 4);
            expect(stopped?.includes('long polling is stopped') === true, `stopped fails (got ${String(stopped)})`);
            const unrecognized = pollingReleaseProblem(polling('unrecognized'), 4);
            expect(unrecognized?.includes('does not know') === true, `unknown state fails (got ${String(unrecognized)})`);

            expect(describePolling(null) === 'polling=not reported', 'describe: not reported');
            expect(
                describePolling(polling('error', 'GrammyError 409')) === 'polling=error since 2026-12-13T00:00:05.000Z (GrammyError 409)',
                `describe: error (got ${describePolling(polling('error', 'GrammyError 409'))})`
            );
        },
    },
    {
        name: 'isReleaseSettled: keeps waiting while the target build is starting, stops otherwise',
        body: () => {
            const settled = (containerStatus: string, live: LiveHealth | null): boolean => isReleaseSettled({ containerStatus, live, target: TARGET });
            expect(!settled('running', null), 'not answering: wait');
            expect(!settled('restarting', liveOf('abc1234', polling('running'))), 'container not running: wait');
            expect(!settled('running', liveOf('abc1234', polling('starting'))), 'target build starting: wait');
            expect(settled('running', liveOf('abc1234', polling('running'))), 'target build running: done');
            expect(settled('running', liveOf('abc1234', polling('error', 'GrammyError 409'))), 'target build error: stop and report');
            expect(settled('running', liveOf('abc1234', polling('stopped'))), 'target build stopped: stop and report');
            expect(settled('running', liveOf('abc1234', null)), 'an older build without the field: done');
            expect(settled('running', liveOf('0ff1ce0', polling('starting'))), 'another build: nothing to wait for (the version is reported)');
            expect(settled('running', liveOf(null, polling('starting'))), 'an unknown version: nothing to wait for');
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
