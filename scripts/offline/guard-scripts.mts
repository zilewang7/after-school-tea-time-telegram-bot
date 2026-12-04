/**
 * Offline cases for the host guard scripts (`scripts/guard/*.mjs`):
 * - `gcs-share.mjs` CLI argument parsing (boolean flags before subcommand,
 *   missing values for value flags, unknown flags).
 * - `--dry-run` safety across `gcs-share-watch.mjs`, `gcs-egress-guard.mjs`,
 *   and `argon-watch.mjs`: zero state file writes and zero alert webhook calls.
 * - `argon-watch.mjs` thought-only SSE exclusion and top-level failure alert.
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
import { startStubServer } from './support/stub-server.mts';
import { CliUsageError, parseArgs } from '../guard/gcs-share.mjs';
import { runEgressGuard } from '../guard/gcs-egress-guard.mjs';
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
                    GEMINI_LARGE_MEDIA_API_URL: upstreamStub.url,
                    GEMINI_LARGE_MEDIA_API_KEY: 'test-key',
                    SHOUTRRR_ALERT_URL: alertStub.url,
                },
                workDirDegraded
            );
            expect(degradedOutcome.code === 0, `degraded --dry-run exits 0 (stderr: ${degradedOutcome.stderr})`);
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

            const workDirNoAuto = mkdtempSync(join(tempDir, 'share-watch-noauto-'));
            const statePathNoAuto = join(workDirNoAuto, 'tmp', 'gcs-guard-state.json');
            const noAutoOutcome = await runGuardProcess(
                'gcs-share-watch.mjs',
                ['--dry-run', '--force'],
                {
                    GOOGLE_APPLICATION_CREDENTIALS: dummySaPath,
                    GCS_BUCKET: 'test-bucket',
                    GEMINI_LARGE_MEDIA_API_URL: upstreamStub.url,
                    GEMINI_LARGE_MEDIA_API_KEY: 'test-key',
                    SHOUTRRR_ALERT_URL: alertStub.url,
                    GUARD_AUTO_GRANT: '0',
                },
                workDirNoAuto
            );
            expect(noAutoOutcome.code === 0, `needs-grant --dry-run exits 0 (stderr: ${noAutoOutcome.stderr})`);
            expect(!existsSync(statePathNoAuto), 'needs-grant --dry-run does not create state file');
            expect(alertRequests.length === 0, 'needs-grant --dry-run with GUARD_AUTO_GRANT=0 sends zero alerts');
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
    await Promise.all([alertStub.close(), upstreamStub.close()]);
}

reportResults(results);
