/**
 * Offline cases for stop-signal process tree detection and deploy image helpers.
 *
 * Covers both the direct-node runtime image (`docker-init`/`tini` -> `node dist/index.js`
 * or PID 1 `node dist/index.js`) and the legacy pm2 container so pre-upgrade
 * `deploy:check` runs do not false-fail.
 *
 * Run: pnpm test:offline stop-signal
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { mergeNoProxy } from '../deploy/image.mts';
import { parseProcessList, stopSignalProblem } from '../deploy/stop-signal.mts';

const results: CaseResult[] = [];

results.push(
    await runCase('direct node under docker-init passes', () => {
        const processes = parseProcessList([
            'PID   PPID  COMMAND',
            '  1      0  /sbin/docker-init -- node dist/index.js',
            '  7      1  node dist/index.js',
            ' 19      0  ps -o pid,ppid,args',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem === undefined, `expected undefined, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('direct node under docker-init passes with BusyBox {node-MainThread} prefix', () => {
        const processes = parseProcessList([
            'PID   PPID  COMMAND',
            '    1     0 /sbin/docker-init -- docker-entrypoint.sh node dist/index.js',
            '    7     1 {node-MainThread} node dist/index.js',
            '   15     0 ps -o pid,ppid,args',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem === undefined, `expected undefined, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('direct node under tini passes', () => {
        const processes = parseProcessList([
            'PID   PPID  ARGS',
            '  1      0  /sbin/tini -- node /app/k-on-bot/dist/index.js',
            '  8      1  /usr/local/bin/node /app/k-on-bot/dist/index.js',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem === undefined, `expected undefined, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('direct node as PID 1 passes', () => {
        const processes = parseProcessList([
            'PID   PPID  COMMAND',
            '  1      0  node dist/index.js',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem === undefined, `expected undefined, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('legacy pm2-runtime under docker-init passes even with child node dist/index.js', () => {
        const processes = parseProcessList([
            'PID   PPID  COMMAND',
            '  1      0  /sbin/docker-init -- /bin/bash /app/k-on-bot/build.sh',
            '  7      1  node /usr/local/bin/pm2-runtime start scripts/deploy/pm2.config.cjs',
            ' 24      7  node /app/k-on-bot/dist/index.js',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem === undefined, `expected undefined, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('legacy pm2-runtime as PID 1 passes', () => {
        const processes = parseProcessList([
            'PID   PPID  COMMAND',
            '  1      0  pm2-runtime start scripts/deploy/pm2.config.cjs',
            ' 18      1  node /app/k-on-bot/dist/index.js',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem === undefined, `expected undefined, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('shell as PID 1 is flagged', () => {
        const processes = parseProcessList([
            'PID   PPID  COMMAND',
            '  1      0  /bin/bash /app/k-on-bot/build.sh',
            ' 15      1  node dist/index.js',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem !== undefined && problem.includes('/bin/bash'), `expected shell PID 1 error, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('shell sitting between docker-init and node is flagged', () => {
        const processes = parseProcessList([
            'PID   PPID  COMMAND',
            '  1      0  /sbin/docker-init -- /bin/sh -c node dist/index.js',
            '  7      1  /bin/sh -c node dist/index.js',
            '  8      7  node dist/index.js',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem !== undefined && problem.includes('/bin/sh'), `expected intermediary shell error, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('shell sitting between docker-init and pm2-runtime is flagged', () => {
        const processes = parseProcessList([
            'PID   PPID  COMMAND',
            '  1      0  /sbin/docker-init -- /bin/bash start.sh',
            '  7      1  /bin/bash start.sh',
            ' 12      7  pm2-runtime start scripts/deploy/pm2.config.cjs',
        ].join('\n'));
        const problem = stopSignalProblem(processes);
        expect(problem !== undefined && problem.includes('/bin/bash'), `expected intermediary shell error, got: ${String(problem)}`);
    })
);

results.push(
    await runCase('empty or missing bot process list is flagged', () => {
        expect(stopSignalProblem([]) !== undefined, 'empty list should report a problem');
        const initOnly = parseProcessList('  1  0  /sbin/docker-init -- node dist/index.js\n');
        expect(stopSignalProblem(initOnly) !== undefined, 'docker-init alone must not match node dist/index.js');
    })
);

results.push(
    await runCase('mergeNoProxy adds registry host without duplicating it', () => {
        expect(mergeNoProxy(undefined, 'registry.npmjs.org') === 'registry.npmjs.org', 'empty NO_PROXY');
        expect(mergeNoProxy('localhost,127.0.0.1', 'registry.npmjs.org') === 'localhost,127.0.0.1,registry.npmjs.org', 'appends missing host');
        expect(mergeNoProxy('localhost,REGISTRY.NPMJS.ORG', 'registry.npmjs.org') === 'localhost,REGISTRY.NPMJS.ORG', 'preserves existing host case-insensitively');
    })
);

reportResults(results);
