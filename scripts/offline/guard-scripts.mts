/**
 * Offline cases for the host guard scripts (`scripts/guard/*.mjs`):
 * - `gcs-share.mjs` CLI argument parsing (boolean flags before subcommand,
 *   missing values for value flags, unknown flags).
 * - `--dry-run` safety across `gcs-share-watch.mjs`, `gcs-egress-guard.mjs`,
 *   and `argon-watch.mjs`: zero state file writes and zero alert webhook calls.
 * - `argon-watch.mjs` thought-only SSE exclusion and top-level failure alert.
 * - `gcs-share-watch.mjs` probes the same large-media lane as the bot, exits
 *   without probing when there is none, and grants only with GUARD_AUTO_GRANT=1.
 * - `gcs-egress-guard.mjs` Monitoring API attempts: 500 is retried, 403 is not,
 *   an HTTP 200 body that is not a JSON object fails loudly (`{}` is 0 bytes),
 *   a hanging endpoint times out per attempt.
 * - Alert cooldowns start only after delivery: a webhook failure leaves the
 *   window cooldowns and lastErrorAt unset, is never re-alerted through the
 *   same channel, and a degraded share-watch alert is retried next run.
 *
 * Every test runs in an isolated temporary directory against local HTTP stubs
 * and never touches host state files, real credentials, or external alert URLs.
 *
 * Run: pnpm test:offline guard-scripts
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { startStubServer, type StubServer } from './support/stub-server.mts';
import { CliUsageError, parseArgs } from '../guard/gcs-share.mjs';
import { MonitoringApiError, reportGuardFailure, runEgressGuard } from '../guard/gcs-egress-guard.mjs';
import { resolveLargeMediaLane, runShareWatch } from '../guard/gcs-share-watch.mjs';
import { extractVisibleAnswerText } from '../guard/argon-watch.mjs';
import { AlertDeliveryError, readState } from '../guard/lib.mjs';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const GUARD_DIR = join(REPOSITORY_ROOT, 'scripts', 'guard');

const tempDir = mkdtempSync(join(tmpdir(), 'k-on-bot-guard-scripts-'));
process.once('exit', () => rmSync(tempDir, { recursive: true, force: true }));

const dummySaPath = join(tempDir, 'dummy-sa.json');
writeFileSync(dummySaPath, '{}', 'utf8');

interface CommandOutcome {
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
}

const runGuardProcess = (
    scriptName: string,
    args: readonly string[],
    env: Record<string, string>,
    cwd: string
): Promise<CommandOutcome> =>
    new Promise((resolve) => {
        execFile(
            process.execPath,
            [join(GUARD_DIR, scriptName), ...args],
            {
                cwd,
                env: {
                    PATH: process.env.PATH ?? '',
                    HOME: cwd,
                    ...env,
                },
                timeout: 15_000,
            },
            (error, stdout, stderr) => {
                if (error === null) {
                    resolve({ code: 0, stdout, stderr });
                    return;
                }
                const exitCode = typeof error.code === 'number' ? error.code : 1;
                resolve({ code: exitCode, stdout, stderr });
            }
        );
    });

const readRequestBody = async (request: import('node:http').IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    return Buffer.concat(chunks).toString('utf8');
};

const alertStub = await startStubServer();
const upstreamStub = await startStubServer();
// Stands in for hosts the share watch must never probe
const decoyStub = await startStubServer();

const SERVICE_AGENT = 'service-999888777666@gcp-sa-aiplatform.iam.gserviceaccount.com';

/** Records each upstream request's path and API key, then answers with `answer` */
const recordUpstream = (
    stub: StubServer,
    answer: { status: number; message: string }
): Array<{ path: string; apiKey: string }> => {
    const requests: Array<{ path: string; apiKey: string }> = [];
    stub.handle((request, response) => {
        const apiKey = request.headers['x-goog-api-key'];
        requests.push({ path: request.url ?? '', apiKey: typeof apiKey === 'string' ? apiKey : '' });
        response.writeHead(answer.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: answer.message } }));
    });
    return requests;
};

/** Records each alert body; the webhook answers `alertStatus.current` (200 unless a case changes it) */
const recordAlerts = (alertStatus: { current: number } = { current: 200 }): string[] => {
    const alertRequests: string[] = [];
    alertStub.handle((request, response) => {
        void readRequestBody(request).then((body) => {
            alertRequests.push(body);
            response.writeHead(alertStatus.current, { 'content-type': 'text/plain' });
            response.end(alertStatus.current === 200 ? 'ok' : 'webhook down');
        });
    });
    return alertRequests;
};

/** Runs `body` with these env values (undefined = unset) and console log/warn/error captured, then restores all */
const withEnvAndQuietLog = async (
    values: Record<string, string | undefined>,
    body: (logged: string[]) => Promise<void>
): Promise<void> => {
    const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    const logged: string[] = [];
    const capture = (...args: unknown[]) => {
        const line = args.map(String).join(' ');
        // Harness assertion lines still reach the per-file log
        if (line.startsWith('    ✓ ')) originalLog(line);
        else logged.push(line);
    };
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    try {
        for (const [key, value] of Object.entries(values)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await body(logged);
    } finally {
        console.log = originalLog;
        console.warn = originalWarn;
        console.error = originalError;
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

type GrantServiceAgent = NonNullable<Parameters<typeof runShareWatch>[0]['grant']>;
type GrantOptions = Parameters<GrantServiceAgent>[0];

/** A grant that records its calls instead of touching bucket IAM */
const spyGrant = (): { calls: GrantOptions[]; grant: GrantServiceAgent } => {
    const calls: GrantOptions[] = [];
    const grant: GrantServiceAgent = async (options) => {
        calls.push(options);
        return {
            changed: true,
            binding: { role: options.role ?? 'roles/storage.legacyObjectReader', members: [`serviceAccount:${options.serviceAccount}`] },
        };
    };
    return { calls, grant };
};

/** Env of a production-like Hub large-media lane pointed at the upstream stub */
const laneEnv = (stateFile: string): Record<string, string | undefined> => ({
    GOOGLE_APPLICATION_CREDENTIALS: dummySaPath,
    GCS_BUCKET: 'test-bucket',
    GEMINI_API_URL: upstreamStub.url,
    GEMINI_API_KEY: 'primary-key',
    GEMINI_LARGE_MEDIA_API_URL: undefined,
    GEMINI_LARGE_MEDIA_API_KEY: 'large-media-key',
    HUB_GEMINI_API_URL: decoyStub.url,
    HUB_GEMINI_API_KEY: 'legacy-hub-key',
    SHOUTRRR_ALERT_URL: alertStub.url,
    GCS_GUARD_STATE_FILE: stateFile,
    GUARD_AUTO_GRANT: undefined,
});

/** Env of an egress guard run against the upstream stub, with fast retries */
const egressEnv = (stateFile: string): Record<string, string | undefined> => ({
    GOOGLE_APPLICATION_CREDENTIALS: dummySaPath,
    GCS_BUCKET: 'test-bucket',
    GOOGLE_CLOUD_PROJECT: 'test-project',
    SHOUTRRR_ALERT_URL: alertStub.url,
    GCS_GUARD_STATE_FILE: stateFile,
    GUARD_MONITORING_RETRY_DELAY_MS: '10',
    GUARD_MONITORING_TIMEOUT_MS: undefined,
});

const runEgressAgainstStub = (): Promise<void> =>
    runEgressGuard({
        dryRun: false,
        testAlert: false,
        getAccessToken: async () => 'stub-token',
        monitoringBase: upstreamStub.url,
    });

/** A Monitoring timeSeries.list body whose single series reports `bytes` */
const egressBody = (bytes: number): string =>
    JSON.stringify({ timeSeries: [{ points: [{ value: { int64Value: String(bytes) } }] }] });

interface MonitoringAnswer {
    readonly status: number;
    readonly body: string;
    readonly contentType?: string;
}

/** Answers Monitoring requests with `answers` in order (the last one repeats) and counts them */
const scriptMonitoring = (answers: readonly MonitoringAnswer[]): { count: number } => {
    const counter = { count: 0 };
    upstreamStub.handle((_request, response) => {
        const answer = answers[Math.min(counter.count, answers.length - 1)] ?? { status: 503, body: 'no answer scripted' };
        counter.count += 1;
        response.writeHead(answer.status, { 'content-type': answer.contentType ?? 'application/json' });
        response.end(answer.body);
    });
    return counter;
};

const rejectionOf = async (operation: Promise<unknown>): Promise<unknown> => {
    try {
        await operation;
    } catch (error) {
        return error;
    }
    return undefined;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const TEN_GIGABYTES = 10 * 1024 ** 3;
const ERROR_COOLDOWN_MS = 12 * 3600 * 1000;

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('gcs-share parseArgs keeps subcommand after boolean flags', () => {
            const parsed = parseArgs(['--dry-run', 'revoke']);
            expect(parsed.command === 'revoke', 'revoke subcommand is preserved after --dry-run');
            expect(parsed.dryRun === true, 'dryRun flag is true');
            expect(parsed.sa === undefined, 'sa remains undefined');

            const grant = parseArgs([
                '--no-condition',
                '--dry-run',
                'grant',
                '--sa',
                'service-123@gcp-sa-aiplatform.iam.gserviceaccount.com',
                '--prefix=custom/',
            ]);
            expect(grant.command === 'grant', 'grant subcommand is preserved');
            expect(grant.noCondition === true, 'noCondition is true');
            expect(grant.dryRun === true, 'dryRun is true');
            expect(grant.sa === 'service-123@gcp-sa-aiplatform.iam.gserviceaccount.com', 'sa value is captured');
            expect(grant.prefix === 'custom/', 'inline --prefix= value is captured');

            const defaults = parseArgs([]);
            expect(defaults.command === 'status', 'empty argv defaults to status');
            expect(defaults.dryRun === false && defaults.noCondition === false, 'boolean flags default to false');
        })
    );

    results.push(
        await runCase('gcs-share parseArgs rejects missing flag values and unknown flags cleanly', async () => {
            const invalidCases: ReadonlyArray<readonly [string[], string]> = [
                [['grant', '--sa'], 'missing value for --sa'],
                [['grant', '--sa', '--dry-run'], 'missing value for --sa'],
                [['grant', '--sa='], 'missing value for --sa'],
                [['grant', '--prefix'], 'missing value for --prefix'],
                [['grant', '--role'], 'missing value for --role'],
                [['--dry-run=yes', 'revoke'], 'does not take a value'],
                [['--unknown-flag'], 'unknown flag'],
            ];

            for (const [argv, expectedText] of invalidCases) {
                let thrown: unknown;
                try {
                    parseArgs(argv);
                } catch (error) {
                    thrown = error;
                }
                expect(thrown instanceof CliUsageError, `${argv.join(' ')} throws CliUsageError`);
                expect(
                    thrown instanceof Error && thrown.message.includes(expectedText),
                    `${argv.join(' ')} message mentions "${expectedText}"`
                );
            }

            const cliOutcome = await runGuardProcess('gcs-share.mjs', ['grant', '--sa'], {}, tempDir);
            expect(cliOutcome.code === 2, 'CLI exits with usage code 2 when --sa is missing its value');
            expect(cliOutcome.stderr.includes('missing value for --sa'), 'stderr reports the missing --sa value');
        })
    );

    results.push(
        await runCase('gcs-share-watch --dry-run writes zero state and sends zero alerts on degraded or needs-grant probes', async () => {
            const alertRequests: string[] = [];
            alertStub.handle((request, response) => {
                void readRequestBody(request).then((body) => {
                    alertRequests.push(body);
                    response.writeHead(200, { 'content-type': 'text/plain' });
                    response.end('ok');
                });
            });

            // 1. Degraded gs-unsupported response
            upstreamStub.handle((_request, response) => {
                response.writeHead(400, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: { message: 'Google Cloud Storage files directly is not supported' } }));
            });

            const workDirDegraded = mkdtempSync(join(tempDir, 'share-watch-degraded-'));
            const statePathDegraded = join(workDirDegraded, 'tmp', 'gcs-guard-state.json');
            const degradedOutcome = await runGuardProcess(
                'gcs-share-watch.mjs',
                ['--dry-run', '--force'],
                {
                    GOOGLE_APPLICATION_CREDENTIALS: dummySaPath,
                    GCS_BUCKET: 'test-bucket',
                    GEMINI_API_URL: upstreamStub.url,
                    GEMINI_LARGE_MEDIA_API_KEY: 'test-key',
                    SHOUTRRR_ALERT_URL: alertStub.url,
                },
                workDirDegraded
            );
            expect(degradedOutcome.code === 0, `degraded --dry-run exits 0 (stderr: ${degradedOutcome.stderr})`);
            expect(degradedOutcome.stdout.includes('probe: gs-unsupported'), 'degraded --dry-run really probed the lane');
            expect(!existsSync(statePathDegraded), 'degraded --dry-run does not create state file');
            expect(alertRequests.length === 0, 'degraded --dry-run sends zero alerts');

            // 2. needs-grant response with GUARD_AUTO_GRANT=0
            upstreamStub.handle((_request, response) => {
                response.writeHead(403, { 'content-type': 'application/json' });
                response.end(
                    JSON.stringify({
                        error: {
                            message:
                                'service-999888777666@gcp-sa-aiplatform.iam.gserviceaccount.com does not have storage.objects.get access',
                        },
                    })
                );
            });

            const decoyRequests = recordUpstream(decoyStub, { status: 500, message: 'decoy' });
            const workDirNoAuto = mkdtempSync(join(tempDir, 'share-watch-noauto-'));
            const statePathNoAuto = join(workDirNoAuto, 'tmp', 'gcs-guard-state.json');
            const noAutoOutcome = await runGuardProcess(
                'gcs-share-watch.mjs',
                ['--dry-run', '--force'],
                {
                    GOOGLE_APPLICATION_CREDENTIALS: dummySaPath,
                    GCS_BUCKET: 'test-bucket',
                    GEMINI_API_URL: decoyStub.url,
                    GEMINI_LARGE_MEDIA_API_URL: upstreamStub.url,
                    GEMINI_LARGE_MEDIA_API_KEY: 'test-key',
                    SHOUTRRR_ALERT_URL: alertStub.url,
                    GUARD_AUTO_GRANT: '0',
                },
                workDirNoAuto
            );
            expect(noAutoOutcome.code === 0, `needs-grant --dry-run exits 0 (stderr: ${noAutoOutcome.stderr})`);
            expect(
                noAutoOutcome.stdout.includes('service-999888777666@gcp-sa-aiplatform.iam.gserviceaccount.com'),
                'needs-grant --dry-run logs the service agent it found'
            );
            expect(!existsSync(statePathNoAuto), 'needs-grant --dry-run does not create state file');
            expect(alertRequests.length === 0, 'needs-grant --dry-run with GUARD_AUTO_GRANT=0 sends zero alerts');
            expect(decoyRequests.length === 0, 'GEMINI_LARGE_MEDIA_API_URL wins over GEMINI_API_URL');
            alertStub.reset();
            upstreamStub.reset();
            decoyStub.reset();
        })
    );

    results.push(
        await runCase('gcs-share-watch resolves the large-media lane with the bot env precedence', async () => {
            const noUrl = resolveLargeMediaLane({ GEMINI_LARGE_MEDIA_API_KEY: 'lm', GEMINI_LARGE_MEDIA_API_URL: 'https://origin' });
            expect(noUrl.kind === 'no-lane', 'no GEMINI_API_URL: the bot sends gs:// media to its own Vertex, no lane');

            const legacyOnly = resolveLargeMediaLane({
                GEMINI_API_URL: 'https://hub',
                GEMINI_API_KEY: 'primary',
                HUB_GEMINI_API_URL: 'https://legacy',
                HUB_GEMINI_API_KEY: 'legacy',
            });
            expect(legacyOnly.kind === 'no-lane', 'never falls back to HUB_GEMINI_API_KEY or GEMINI_API_KEY');

            const emptyKey = resolveLargeMediaLane({ GEMINI_API_URL: 'https://hub', GEMINI_LARGE_MEDIA_API_KEY: '' });
            expect(emptyKey.kind === 'no-lane', 'an empty GEMINI_LARGE_MEDIA_API_KEY counts as unset, as in the bot');

            const primaryHost = resolveLargeMediaLane({
                GEMINI_API_URL: 'https://hub',
                HUB_GEMINI_API_URL: 'https://legacy',
                GEMINI_LARGE_MEDIA_API_KEY: 'lm',
            });
            expect(
                primaryHost.kind === 'lane' && primaryHost.base === 'https://hub' && primaryHost.key === 'lm',
                'without GEMINI_LARGE_MEDIA_API_URL the lane uses GEMINI_API_URL, never HUB_GEMINI_API_URL'
            );

            const originHost = resolveLargeMediaLane({
                GEMINI_API_URL: 'https://hub',
                GEMINI_LARGE_MEDIA_API_URL: 'https://origin',
                GEMINI_LARGE_MEDIA_API_KEY: 'lm',
            });
            expect(originHost.kind === 'lane' && originHost.base === 'https://origin', 'GEMINI_LARGE_MEDIA_API_URL wins');

            // End to end: the probe reaches GEMINI_API_URL with the large-media key only
            const upstreamRequests = recordUpstream(upstreamStub, { status: 404, message: 'No such object: test-bucket/media/x' });
            const decoyRequests = recordUpstream(decoyStub, { status: 500, message: 'decoy' });
            const workDir = mkdtempSync(join(tempDir, 'share-watch-target-'));
            const outcome = await runGuardProcess(
                'gcs-share-watch.mjs',
                ['--dry-run', '--force', '--json'],
                {
                    GOOGLE_APPLICATION_CREDENTIALS: dummySaPath,
                    GCS_BUCKET: 'test-bucket',
                    GEMINI_API_URL: upstreamStub.url,
                    GEMINI_API_KEY: 'primary-key',
                    GEMINI_LARGE_MEDIA_API_KEY: 'large-media-key',
                    HUB_GEMINI_API_URL: decoyStub.url,
                    HUB_GEMINI_API_KEY: 'legacy-hub-key',
                    SHOUTRRR_ALERT_URL: alertStub.url,
                },
                workDir
            );
            expect(outcome.code === 0, `probe exits 0 (stderr: ${outcome.stderr})`);
            expect(outcome.stdout.includes('"kind":"authorised"'), 'probe reports the lane as authorised');
            expect(upstreamRequests.length === 2, `both request modes probe GEMINI_API_URL (got ${upstreamRequests.length})`);
            expect(
                upstreamRequests.every((entry) => entry.apiKey === 'large-media-key'),
                'every probe carries GEMINI_LARGE_MEDIA_API_KEY'
            );
            expect(
                upstreamRequests.some((entry) => entry.path.includes(':streamGenerateContent')) &&
                    upstreamRequests.some((entry) => entry.path.includes(':generateContent')),
                'streaming and plain modes are both probed'
            );
            expect(decoyRequests.length === 0, 'HUB_GEMINI_API_URL is never probed');
            upstreamStub.reset();
            decoyStub.reset();
        })
    );

    results.push(
        await runCase('gcs-share-watch exits 0 without probing when GEMINI_LARGE_MEDIA_API_KEY is unset', async () => {
            const alertRequests = recordAlerts();
            const upstreamRequests = recordUpstream(upstreamStub, { status: 403, message: `${SERVICE_AGENT} denied` });
            const decoyRequests = recordUpstream(decoyStub, { status: 403, message: `${SERVICE_AGENT} denied` });
            const workDir = mkdtempSync(join(tempDir, 'share-watch-no-lane-'));
            const outcome = await runGuardProcess(
                'gcs-share-watch.mjs',
                ['--force'],
                {
                    GOOGLE_APPLICATION_CREDENTIALS: dummySaPath,
                    GCS_BUCKET: 'test-bucket',
                    GEMINI_API_URL: upstreamStub.url,
                    GEMINI_API_KEY: 'primary-key',
                    HUB_GEMINI_API_URL: decoyStub.url,
                    HUB_GEMINI_API_KEY: 'legacy-hub-key',
                    SHOUTRRR_ALERT_URL: alertStub.url,
                    GUARD_AUTO_GRANT: '1',
                },
                workDir
            );
            expect(outcome.code === 0, `exits 0 (stderr: ${outcome.stderr})`);
            expect(
                outcome.stdout.includes('nothing to watch') && outcome.stdout.includes('GEMINI_LARGE_MEDIA_API_KEY'),
                'says why there is nothing to watch'
            );
            expect(upstreamRequests.length === 0 && decoyRequests.length === 0, 'probes nothing');
            expect(alertRequests.length === 0, 'sends no alert');
            expect(!existsSync(join(workDir, 'tmp', 'gcs-guard-state.json')), 'writes no state');
            alertStub.reset();
            upstreamStub.reset();
            decoyStub.reset();
        })
    );

    results.push(
        await runCase('gcs-share-watch only alerts by default: no grant, one alert per new service agent', async () => {
            const alertRequests = recordAlerts();
            recordUpstream(upstreamStub, { status: 403, message: `${SERVICE_AGENT} does not have storage.objects.get access` });
            const stateFile = join(mkdtempSync(join(tempDir, 'share-watch-alert-only-')), 'state.json');
            const spy = spyGrant();

            await withEnvAndQuietLog(laneEnv(stateFile), async (logged) => {
                await runShareWatch({ dryRun: false, force: true, asJson: false, grant: spy.grant });
                expect(spy.calls.length === 0, 'unset GUARD_AUTO_GRANT does not grant');
                expect(alertRequests.length === 1, `one alert is sent (got ${alertRequests.length})`);
                expect(alertRequests[0]?.includes(SERVICE_AGENT) === true, 'the alert names the service agent');
                expect(logged.some((line) => line.includes(SERVICE_AGENT)), 'the service agent is logged');
                expect(readFileSync(stateFile, 'utf8').includes(SERVICE_AGENT), 'the alerted service agent is recorded');

                await runShareWatch({ dryRun: false, force: true, asJson: false, grant: spy.grant });
                expect(alertRequests.length === 1, 'the same service agent is not alerted again');

                for (const value of ['0', 'true', 'yes']) {
                    process.env.GUARD_AUTO_GRANT = value;
                    await runShareWatch({ dryRun: false, force: true, asJson: false, grant: spy.grant });
                    expect(spy.calls.length === 0, `GUARD_AUTO_GRANT=${value} does not grant`);
                }
            });
            alertStub.reset();
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('gcs-share-watch keeps the egress cooldowns written while it probed and alerted', async () => {
            const alertRequests = recordAlerts();
            const stateFile = join(mkdtempSync(join(tempDir, 'share-watch-merge-')), 'state.json');
            const egressCooldown = { lastSentAt: 1_700_000_000_000, count: 2 };
            upstreamStub.handle((_request, response) => {
                // The egress guard records a sent alert (its read-merge-write) while the probe is out
                writeFileSync(stateFile, JSON.stringify({ ...readState(stateFile), alerts: { '1h': egressCooldown } }), 'utf8');
                response.writeHead(403, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: { message: `${SERVICE_AGENT} does not have storage.objects.get access` } }));
            });

            await withEnvAndQuietLog(laneEnv(stateFile), async () => {
                await runShareWatch({ dryRun: false, force: true, asJson: false, grant: spyGrant().grant });
            });
            const state = readState(stateFile);
            expect(alertRequests.length === 1, `the needs-grant alert went out (got ${alertRequests.length})`);
            expect(state.alerts?.['1h']?.count === 2, `the egress cooldown survives the share watch write (got ${JSON.stringify(state.alerts)})`);
            expect(state.shareWatch?.lastKind === 'needs-grant', 'the share watch records its own kind');
            expect(state.shareWatch?.pendingServiceAgents?.includes(SERVICE_AGENT) === true, 'and the alerted service agent');
            expect(typeof state.shareWatch?.lastRunAt === 'number', 'lastRunAt, written before the probe, is kept');
            alertStub.reset();
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('gcs-share-watch grants with GUARD_AUTO_GRANT=1 and announces the grant', async () => {
            const alertRequests = recordAlerts();
            recordUpstream(upstreamStub, { status: 403, message: `${SERVICE_AGENT} does not have storage.objects.get access` });
            const stateFile = join(mkdtempSync(join(tempDir, 'share-watch-auto-grant-')), 'state.json');
            const spy = spyGrant();

            await withEnvAndQuietLog({ ...laneEnv(stateFile), GUARD_AUTO_GRANT: '1' }, async () => {
                await runShareWatch({ dryRun: false, force: true, asJson: false, grant: spy.grant });
            });
            expect(spy.calls.length === 1, `grants once (got ${spy.calls.length})`);
            expect(spy.calls[0]?.serviceAccount === SERVICE_AGENT, 'grants the service agent the probe found');
            expect(spy.calls[0]?.prefix === 'media/' && spy.calls[0]?.dryRun === false, 'grants under media/ for real');
            expect(alertRequests.length === 1, 'one alert announces the grant');
            expect(alertRequests[0]?.includes('已自动授权') === true, 'the alert says access was granted');
            alertStub.reset();
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('gcs-egress-guard --dry-run writes zero state and sends zero alerts when thresholds are exceeded', async () => {
            const alertRequests: string[] = [];
            alertStub.handle((request, response) => {
                void readRequestBody(request).then((body) => {
                    alertRequests.push(body);
                    response.writeHead(200, { 'content-type': 'text/plain' });
                    response.end('ok');
                });
            });

            // 10 GiB exceeds all default windows (1GB, 2GB, 5GB)
            const tenGigabytes = String(10 * 1024 ** 3);
            upstreamStub.handle((_request, response) => {
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(
                    JSON.stringify({
                        timeSeries: [{ points: [{ value: { int64Value: tenGigabytes } }] }],
                    })
                );
            });

            const stateFile = join(tempDir, 'egress-dry-run-state.json');
            const savedEnv = {
                GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
                GCS_BUCKET: process.env.GCS_BUCKET,
                GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
                SHOUTRRR_ALERT_URL: process.env.SHOUTRRR_ALERT_URL,
                GCS_GUARD_STATE_FILE: process.env.GCS_GUARD_STATE_FILE,
            };

            const originalLog = console.log;
            const logged: string[] = [];
            console.log = (...args: unknown[]) => {
                logged.push(args.map(String).join(' '));
            };

            try {
                process.env.GOOGLE_APPLICATION_CREDENTIALS = dummySaPath;
                process.env.GCS_BUCKET = 'test-bucket';
                process.env.GOOGLE_CLOUD_PROJECT = 'test-project';
                process.env.SHOUTRRR_ALERT_URL = alertStub.url;
                process.env.GCS_GUARD_STATE_FILE = stateFile;

                await runEgressGuard({
                    dryRun: true,
                    testAlert: false,
                    getAccessToken: async () => 'stub-token',
                    monitoringBase: upstreamStub.url,
                });

                expect(!existsSync(stateFile), 'egress --dry-run does not create state file when over threshold');
                expect(alertRequests.length === 0, 'egress --dry-run sends zero alerts');
                expect(
                    logged.some((line) => line.includes('[dry-run] would alert:')),
                    'egress --dry-run logs what it would alert'
                );

                // Pre-existing state must remain untouched as well
                const initialContent = JSON.stringify({ alerts: { '10min': { lastSentAt: 1, count: 2 } } });
                writeFileSync(stateFile, initialContent, 'utf8');
                await runEgressGuard({
                    dryRun: true,
                    testAlert: false,
                    getAccessToken: async () => 'stub-token',
                    monitoringBase: upstreamStub.url,
                });
                expect(readFileSync(stateFile, 'utf8') === initialContent, 'egress --dry-run preserves existing state file verbatim');
                expect(alertRequests.length === 0, 'egress --dry-run still sends zero alerts');
            } finally {
                console.log = originalLog;
                for (const [key, value] of Object.entries(savedEnv)) {
                    if (value === undefined) delete process.env[key];
                    else process.env[key] = value;
                }
                alertStub.reset();
                upstreamStub.reset();
            }
        })
    );

    results.push(
        await runCase('egress guard retries a Monitoring 500 then succeeds', async () => {
            const monitoring = scriptMonitoring([
                { status: 500, body: 'backend error', contentType: 'text/plain' },
                { status: 200, body: egressBody(1024 ** 2) },
            ]);
            const stateFile = join(mkdtempSync(join(tempDir, 'egress-retry-')), 'state.json');
            await withEnvAndQuietLog(egressEnv(stateFile), async (logged) => {
                await runEgressAgainstStub();
                expect(monitoring.count === 4, `one retry for the first window, one request per other window (got ${monitoring.count})`);
                expect(
                    logged.some((line) => line.includes('attempt 1/3 failed') && line.includes('HTTP 500')),
                    'the retried 500 is logged'
                );
                expect(
                    logged.some((line) => line.includes('egress 10min 0.00GB/1GB | 1h 0.00GB/2GB | 24h 0.00GB/5GB')),
                    'all three windows are measured after the retry'
                );
            });
            expect(!existsSync(stateFile), 'below every threshold nothing is written');
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('egress guard does not retry a 403 or an API error object', async () => {
            const stateFile = join(mkdtempSync(join(tempDir, 'egress-403-')), 'state.json');
            await withEnvAndQuietLog(egressEnv(stateFile), async () => {
                const forbidden = scriptMonitoring([{ status: 403, body: JSON.stringify({ error: { message: 'Permission denied' } }) }]);
                const forbiddenError = await rejectionOf(runEgressAgainstStub());
                expect(forbiddenError instanceof MonitoringApiError && !forbiddenError.retryable, '403 is a non-retryable MonitoringApiError');
                expect(errorText(forbiddenError).includes('HTTP 403'), `the error names the status (${errorText(forbiddenError)})`);
                expect(forbidden.count === 1, `403 is requested once (got ${forbidden.count})`);

                const apiError = scriptMonitoring([{ status: 200, body: JSON.stringify({ error: { message: 'quota exceeded' } }) }]);
                const apiErrorThrown = await rejectionOf(runEgressAgainstStub());
                expect(apiErrorThrown instanceof MonitoringApiError && !apiErrorThrown.retryable, 'an API error object is not retried');
                expect(errorText(apiErrorThrown).includes('quota exceeded'), 'the API error message is kept');
                expect(apiError.count === 1, `an API error object is requested once (got ${apiError.count})`);
            });
            expect(!existsSync(stateFile), 'a run that failed writes no state');
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('egress guard: an HTTP 200 non-JSON body fails loudly while {} counts as 0', async () => {
            const stateFile = join(mkdtempSync(join(tempDir, 'egress-non-json-')), 'state.json');
            await withEnvAndQuietLog(egressEnv(stateFile), async (logged) => {
                const html = scriptMonitoring([{ status: 200, body: '<html>proxy login</html>', contentType: 'text/html' }]);
                const htmlError = await rejectionOf(runEgressAgainstStub());
                expect(htmlError instanceof MonitoringApiError, 'a 200 HTML body is a MonitoringApiError, not 0 bytes');
                expect(errorText(htmlError).includes('non-JSON'), `the error says the body was not JSON (${errorText(htmlError)})`);
                expect(errorText(htmlError).includes('all 3 attempts failed'), 'it was retried before failing');
                expect(html.count === 3, `the non-JSON body is retried up to 3 attempts (got ${html.count})`);
                expect(!logged.some((line) => line.includes('egress 10min')), 'no measurement is printed for a non-JSON body');

                const truncated = scriptMonitoring([{ status: 200, body: '' }]);
                const truncatedError = await rejectionOf(runEgressAgainstStub());
                expect(errorText(truncatedError).includes('non-JSON'), 'an empty 200 body fails the same way');
                expect(truncated.count === 3, `the empty body is retried (got ${truncated.count})`);

                const recovered = scriptMonitoring([
                    { status: 200, body: '<html>blip</html>', contentType: 'text/html' },
                    { status: 200, body: '{}' },
                ]);
                await runEgressAgainstStub();
                expect(recovered.count === 4, `one non-JSON blip is retried, then each window succeeds (got ${recovered.count})`);
                expect(
                    logged.some((line) => line.includes('egress 10min 0.00GB/1GB | 1h 0.00GB/2GB | 24h 0.00GB/5GB')),
                    'a valid {} counts as 0 bytes in every window'
                );
            });
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('egress guard: a hanging Monitoring endpoint times out per attempt', async () => {
            const stuckResponses: ServerResponse[] = [];
            const stateFile = join(mkdtempSync(join(tempDir, 'egress-timeout-')), 'state.json');
            try {
                await withEnvAndQuietLog({ ...egressEnv(stateFile), GUARD_MONITORING_TIMEOUT_MS: '100' }, async (logged) => {
                    let headerHangs = 0;
                    upstreamStub.handle((_request, response) => {
                        headerHangs += 1;
                        stuckResponses.push(response);
                    });
                    const headerStartedAt = Date.now();
                    const headerError = await rejectionOf(runEgressAgainstStub());
                    const headerElapsedMs = Date.now() - headerStartedAt;
                    expect(headerError instanceof MonitoringApiError, 'a hang becomes a MonitoringApiError');
                    expect(
                        errorText(headerError).includes('timed out after 100ms') && errorText(headerError).includes('all 3 attempts failed'),
                        `the error reports the timeout after retrying (${errorText(headerError)})`
                    );
                    expect(headerHangs === 3, `every attempt is sent and timed out (got ${headerHangs})`);
                    expect(headerElapsedMs < 2500, `each attempt has its own 100ms bound (took ${headerElapsedMs}ms)`);
                    expect(logged.some((line) => line.includes('attempt 2/3 failed') && line.includes('timed out')), 'the timeouts are logged');

                    // Headers arrive but the body never ends: the bound covers the body read too
                    let bodyHangs = 0;
                    upstreamStub.handle((_request, response) => {
                        bodyHangs += 1;
                        stuckResponses.push(response);
                        response.writeHead(200, { 'content-type': 'application/json' });
                        response.write('{"timeSeries": [');
                    });
                    const bodyStartedAt = Date.now();
                    const bodyError = await rejectionOf(runEgressAgainstStub());
                    const bodyElapsedMs = Date.now() - bodyStartedAt;
                    expect(errorText(bodyError).includes('timed out after 100ms'), `a stalled body times out (${errorText(bodyError)})`);
                    expect(bodyHangs === 3, `the stalled body is retried (got ${bodyHangs})`);
                    expect(bodyElapsedMs < 2500, `the stalled body is bounded per attempt (took ${bodyElapsedMs}ms)`);
                });
            } finally {
                for (const response of stuckResponses) response.destroy();
                upstreamStub.reset();
            }
        })
    );

    results.push(
        await runCase('egress alert webhook 500 leaves the window cooldown unset; the next run sends and records count=1', async () => {
            const alertStatus = { current: 500 };
            const alertRequests = recordAlerts(alertStatus);
            scriptMonitoring([{ status: 200, body: egressBody(TEN_GIGABYTES) }]);
            const stateFile = join(mkdtempSync(join(tempDir, 'egress-webhook-500-')), 'state.json');
            await withEnvAndQuietLog(egressEnv(stateFile), async (logged) => {
                const deliveryError = await rejectionOf(runEgressAgainstStub());
                expect(deliveryError instanceof AlertDeliveryError, `a webhook 500 is an AlertDeliveryError (${errorText(deliveryError)})`);
                expect(alertRequests.length === 1, `the egress alert was attempted once (got ${alertRequests.length})`);
                expect(Object.keys(readState(stateFile).alerts ?? {}).length === 0, 'no window cooldown is written for an alert that failed');

                await reportGuardFailure(deliveryError, { dryRun: false });
                expect(alertRequests.length === 1, 'a delivery failure is not re-alerted through the same webhook');
                const afterFailure = readState(stateFile);
                expect(afterFailure.lastErrorAt === undefined, 'a delivery failure does not consume the guard-failure cooldown');
                expect(typeof afterFailure.lastDeliveryFailureAt === 'number', 'the delivery failure is recorded on its own');
                expect(Object.keys(afterFailure.alerts ?? {}).length === 0, 'the window cooldowns stay unset');
                expect(logged.some((line) => line.includes('not re-alerting')), 'the handler says why it does not alert');

                alertStatus.current = 200;
                await runEgressAgainstStub();
                expect(alertRequests.length === 2, 'the next run sends the egress alert');
                expect(alertRequests[1]?.includes('第 1 次') === true, 'the failed attempt did not count as a sent alert');
                const afterSend = readState(stateFile);
                expect(
                    ['10min', '1h', '24h'].every((key) => afterSend.alerts?.[key]?.count === 1),
                    'every window records count=1 after the delivered alert'
                );
                expect(
                    afterSend.lastDeliveryFailureAt === afterFailure.lastDeliveryFailureAt,
                    'writing the window cooldowns keeps the other state fields'
                );

                await runEgressAgainstStub();
                expect(alertRequests.length === 2, 'inside the window cooldown nothing is sent again');
            });
            alertStub.reset();
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('reportGuardFailure: lastErrorAt starts only after delivery; a delivery failure does not consume it', async () => {
            const alertStatus = { current: 500 };
            const alertRequests = recordAlerts(alertStatus);
            const stateFile = join(mkdtempSync(join(tempDir, 'egress-error-cooldown-')), 'state.json');
            await withEnvAndQuietLog(egressEnv(stateFile), async () => {
                scriptMonitoring([{ status: 200, body: '<html>proxy error</html>', contentType: 'text/html' }]);
                const monitoringError = await rejectionOf(runEgressAgainstStub());
                expect(monitoringError instanceof MonitoringApiError, 'the run fails with a MonitoringApiError');

                await reportGuardFailure(monitoringError, { dryRun: true });
                expect(alertRequests.length === 0 && !existsSync(stateFile), '--dry-run: no alert and no state');

                await reportGuardFailure(monitoringError, { dryRun: false });
                expect(alertRequests.length === 1, 'the guard-failure alert was attempted');
                const afterFailedDelivery = readState(stateFile);
                expect(afterFailedDelivery.lastErrorAt === undefined, 'a failed delivery does not start the 12 h cooldown');
                expect(typeof afterFailedDelivery.lastDeliveryFailureAt === 'number', 'the failed delivery is recorded');

                alertStatus.current = 200;
                await reportGuardFailure(monitoringError, { dryRun: false });
                expect(alertRequests.length === 2, 'the next failure is alerted once the webhook works');
                expect(alertRequests[1]?.includes('non-JSON') === true, 'the alert carries the Monitoring error');
                const lastErrorAt = readState(stateFile).lastErrorAt;
                expect(typeof lastErrorAt === 'number', 'lastErrorAt is written after the alert went out');

                await reportGuardFailure(monitoringError, { dryRun: false });
                expect(alertRequests.length === 2, 'inside the 12 h cooldown nothing is sent');

                await reportGuardFailure(monitoringError, { dryRun: false, now: (lastErrorAt ?? 0) + ERROR_COOLDOWN_MS + 1 });
                expect(alertRequests.length === 3, 'after the cooldown the failure is alerted again');
            });
            alertStub.reset();
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('gcs-share-watch: a failed degraded alert is retried on the next run', async () => {
            upstreamStub.handle((_request, response) => {
                response.writeHead(400, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: { message: 'Google Cloud Storage files directly is not supported' } }));
            });
            const stateFile = join(mkdtempSync(join(tempDir, 'share-watch-degraded-retry-')), 'state.json');
            let alertCalls = 0;
            const flakyAlert = async (): Promise<void> => {
                alertCalls += 1;
                if (alertCalls === 1) throw new Error('webhook down');
            };
            const spy = spyGrant();
            await withEnvAndQuietLog(laneEnv(stateFile), async () => {
                const firstError = await rejectionOf(
                    runShareWatch({ dryRun: false, force: true, asJson: false, grant: spy.grant, alert: flakyAlert })
                );
                expect(firstError instanceof AlertDeliveryError, 'a sender failure is classified as an alert delivery failure');
                expect(readState(stateFile).shareWatch?.lastKind === undefined, 'the degraded kind is not recorded when its alert failed');

                await runShareWatch({ dryRun: false, force: true, asJson: false, grant: spy.grant, alert: flakyAlert });
                expect(alertCalls === 2, `the next run alerts again (got ${alertCalls})`);
                expect(readState(stateFile).shareWatch?.lastKind === 'gs-unsupported', 'the degraded kind is recorded after delivery');

                await runShareWatch({ dryRun: false, force: true, asJson: false, grant: spy.grant, alert: flakyAlert });
                expect(alertCalls === 2, 'the same degraded kind is not alerted twice');
            });
            expect(spy.calls.length === 0, 'a degraded probe never grants');
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('gcs-share-watch does not re-alert through a webhook that just failed', async () => {
            const alertRequests = recordAlerts({ current: 500 });
            upstreamStub.handle((_request, response) => {
                response.writeHead(400, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ error: { message: 'Google Cloud Storage files directly is not supported' } }));
            });
            const workDir = mkdtempSync(join(tempDir, 'share-watch-webhook-500-'));
            const outcome = await runGuardProcess(
                'gcs-share-watch.mjs',
                ['--force'],
                {
                    GOOGLE_APPLICATION_CREDENTIALS: dummySaPath,
                    GCS_BUCKET: 'test-bucket',
                    GEMINI_API_URL: upstreamStub.url,
                    GEMINI_LARGE_MEDIA_API_KEY: 'test-key',
                    SHOUTRRR_ALERT_URL: alertStub.url,
                },
                workDir
            );
            expect(outcome.code === 1, `a failed alert makes the run exit 1 (code ${outcome.code})`);
            expect(alertRequests.length === 1, `only the degraded alert was attempted (got ${alertRequests.length})`);
            expect(outcome.stderr.includes('not re-alerting'), `stderr says why no failure alert followed (${outcome.stderr})`);
            const state = readState(join(workDir, 'tmp', 'gcs-guard-state.json'));
            expect(
                state.shareWatch?.lastKind === undefined && typeof state.shareWatch?.lastRunAt === 'number',
                'the probe throttle is recorded but the degraded kind is not'
            );
            alertStub.reset();
            upstreamStub.reset();
        })
    );

    results.push(
        await runCase('argon-watch excludes thought-only SSE payloads, respects --dry-run, and alerts on uncaught failure', async () => {
            const thoughtOnlySse = [
                `data: ${JSON.stringify({
                    candidates: [{ content: { parts: [{ text: 'internal reasoning...', thought: true }] } }],
                })}`,
                '',
                'data: [DONE]',
                '',
            ].join('\n');
            expect(extractVisibleAnswerText(thoughtOnlySse) === '', 'thought-only SSE yields empty visible text');

            const thoughtAndAnswerSse = [
                `data: ${JSON.stringify({
                    candidates: [{ content: { parts: [{ text: 'step 1', thought: true }] } }],
                })}`,
                `data: ${JSON.stringify({
                    candidates: [{ content: { parts: [{ text: 'ok', thought: false }] } }],
                })}`,
                '',
            ].join('\n');
            expect(extractVisibleAnswerText(thoughtAndAnswerSse) === 'ok', 'mixed SSE extracts only non-thought text');

            const alertRequests: string[] = [];
            alertStub.handle((request, response) => {
                void readRequestBody(request).then((body) => {
                    alertRequests.push(body);
                    response.writeHead(200, { 'content-type': 'text/plain' });
                    response.end('ok');
                });
            });

            // 1. Thought-only SSE under --dry-run must be classified as 'empty', with 0 writes & 0 alerts
            upstreamStub.handle((_request, response) => {
                response.writeHead(200, { 'content-type': 'text/event-stream' });
                response.end(thoughtOnlySse);
            });
            const argonStateFile = join(tempDir, 'argon-dry-run-state.json');
            const thoughtOutcome = await runGuardProcess(
                'argon-watch.mjs',
                ['--dry-run', '--force', '--json'],
                {
                    OPENCODE_GO_API_URL: upstreamStub.url,
                    OPENCODE_GO_API_KEY: 'test-key',
                    ARGON_WATCH_STATE_FILE: argonStateFile,
                    SHOUTRRR_ALERT_URL: alertStub.url,
                },
                tempDir
            );
            expect(thoughtOutcome.code === 0, `thought-only --dry-run exits 0 (stderr: ${thoughtOutcome.stderr})`);
            const parsedThought: unknown = JSON.parse(thoughtOutcome.stdout.trim());
            const thoughtVerdict =
                typeof parsedThought === 'object' &&
                parsedThought !== null &&
                'probe' in parsedThought &&
                typeof parsedThought.probe === 'object' &&
                parsedThought.probe !== null &&
                'verdict' in parsedThought.probe
                    ? parsedThought.probe.verdict
                    : undefined;
            expect(thoughtVerdict === 'empty', 'thought-only SSE is reported as empty, not available');
            expect(!existsSync(argonStateFile), 'argon-watch --dry-run does not create state file');
            expect(alertRequests.length === 0, 'argon-watch --dry-run sends zero alerts');

            // 2. Top-level crash under --dry-run sends 0 alerts
            const dryCrashOutcome = await runGuardProcess(
                'argon-watch.mjs',
                ['--dry-run', '--force'],
                {
                    OPENCODE_GO_API_URL: upstreamStub.url,
                    ARGON_WATCH_STATE_FILE: argonStateFile,
                    SHOUTRRR_ALERT_URL: alertStub.url,
                },
                tempDir
            );
            expect(dryCrashOutcome.code === 1, 'missing API key exits 1');
            expect(alertRequests.length === 0, 'missing API key under --dry-run sends zero alerts');

            // 3. Top-level crash WITHOUT --dry-run triggers the top-level .catch() alert
            const realCrashOutcome = await runGuardProcess(
                'argon-watch.mjs',
                ['--force'],
                {
                    OPENCODE_GO_API_URL: upstreamStub.url,
                    ARGON_WATCH_STATE_FILE: argonStateFile,
                    SHOUTRRR_ALERT_URL: alertStub.url,
                },
                tempDir
            );
            expect(realCrashOutcome.code === 1, 'missing API key without --dry-run exits 1');
            expect(alertRequests.length === 1, 'top-level .catch() sends exactly one alert on uncaught failure');
            expect(
                alertRequests[0]?.includes('argon') === true,
                'top-level failure alert mentions argon'
            );

            alertStub.reset();
            upstreamStub.reset();
        })
    );
} finally {
    await Promise.all([alertStub.close(), upstreamStub.close(), decoyStub.close()]);
}

reportResults(results);
