/**
 * Offline cases for the host guard scripts (`scripts/guard/*.mjs`):
 * - `gcs-share.mjs` CLI argument parsing (boolean flags before subcommand,
 *   missing values for value flags, unknown flags).
 * - `--dry-run` safety across `gcs-share-watch.mjs`, `gcs-egress-guard.mjs`,
 *   and `argon-watch.mjs`: zero state file writes and zero alert webhook calls.
 * - `argon-watch.mjs` thought-only SSE exclusion and top-level failure alert.
 * - `gcs-share-watch.mjs` probes the same large-media lane as the bot, exits
 *   without probing when there is none, and grants only with GUARD_AUTO_GRANT=1.
 *
 * Every test runs in an isolated temporary directory against local HTTP stubs
 * and never touches host state files, real credentials, or external alert URLs.
 *
 * Run: pnpm test:offline guard-scripts
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { startStubServer, type StubServer } from './support/stub-server.mts';
import { CliUsageError, parseArgs } from '../guard/gcs-share.mjs';
import { runEgressGuard } from '../guard/gcs-egress-guard.mjs';
import { resolveLargeMediaLane, runShareWatch } from '../guard/gcs-share-watch.mjs';
import { extractVisibleAnswerText } from '../guard/argon-watch.mjs';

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

const recordAlerts = (): string[] => {
    const alertRequests: string[] = [];
    alertStub.handle((request, response) => {
        void readRequestBody(request).then((body) => {
            alertRequests.push(body);
            response.writeHead(200, { 'content-type': 'text/plain' });
            response.end('ok');
        });
    });
    return alertRequests;
};

/** Runs `body` with these env values (undefined = unset) and console.log silenced, then restores both */
const withEnvAndQuietLog = async (
    values: Record<string, string | undefined>,
    body: (logged: string[]) => Promise<void>
): Promise<void> => {
    const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    const originalLog = console.log;
    const logged: string[] = [];
    console.log = (...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
    };
    try {
        for (const [key, value] of Object.entries(values)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await body(logged);
    } finally {
        console.log = originalLog;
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
