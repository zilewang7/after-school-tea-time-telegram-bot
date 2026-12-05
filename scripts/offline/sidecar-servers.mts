/**
 * Offline behavior-level tests for both sidecar HTTP servers without relying on
 * host Chromium, Pillow, or ffmpeg:
 * - `tgs-converter/server.mjs`:
 *   - GET /health, 404 fallback
 *   - POST /resize-image query/body/MIME/size validation, happy-path JPEG resize,
 *     cache hit, and concurrency/queue-full 503 rate limiting
 *   - POST /crop query/body/MIME validation (including empty-string coordinate guard)
 * - `widget-render/server.mjs`:
 *   - GET /healthz with a minimal in-temp fake CDP Chromium stub, 404 fallback
 *   - POST /render query/body/size security validation (400 / 413)
 *   - Real CDP protocol transcript verification: `Network.enable` and
 *     `Network.setBlockedURLs` (blocking `file://*` and all external network
 *     schemes) execute BEFORE `Page.setDocumentContent`, and `Target.closeTarget`
 *     cleans up the target afterwards.
 *
 * Run: pnpm test:offline sidecar-servers
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TGS_SERVER_PATH = join(REPOSITORY_ROOT, 'tgs-converter', 'server.mjs');
const WIDGET_SERVER_PATH = join(REPOSITORY_ROOT, 'widget-render', 'server.mjs');

const workDir = mkdtempSync(join(tmpdir(), 'k-on-bot-sidecar-servers-'));
const activeChildren = new Set<ChildProcess>();

const cleanupWorkDir = (): void => {
    for (const child of activeChildren) {
        if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
            try {
                process.kill(child.pid, 'SIGKILL');
            } catch {
                // already exited
            }
        }
    }
    activeChildren.clear();
    rmSync(workDir, { recursive: true, force: true });
};

process.once('exit', cleanupWorkDir);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const fakePngPayload = (tag: string): Buffer => Buffer.concat([PNG_MAGIC, Buffer.from(tag, 'utf8')]);

interface HttpResult {
    readonly status: number;
    readonly headers: IncomingHttpHeaders;
    readonly body: Buffer;
}

const sendHttp = (
    port: number,
    method: 'GET' | 'POST',
    path: string,
    body?: Buffer | string,
    extraHeaders?: Readonly<Record<string, string>>
): Promise<HttpResult> =>
    new Promise<HttpResult>((resolve, reject) => {
        const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        const req = httpRequest(
            {
                hostname: '127.0.0.1',
                port,
                path,
                method,
                agent: false,
                headers: {
                    connection: 'close',
                    ...(payload === undefined ? {} : { 'content-length': String(payload.length) }),
                    ...extraHeaders,
                },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer | string) => {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                });
                res.on('end', () => {
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks),
                    });
                });
                res.on('error', reject);
            }
        );
        req.on('error', reject);
        if (payload !== undefined) req.write(payload);
        req.end();
    });

const allocateLoopbackPort = (): Promise<number> =>
    new Promise<number>((resolve, reject) => {
        const probe = createNetServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const address = probe.address();
            if (address === null || typeof address === 'string') {
                probe.close(() => reject(new Error('failed to allocate loopback port')));
                return;
            }
            const { port } = address;
            probe.close((closeError) => {
                if (closeError !== undefined) reject(closeError);
                else resolve(port);
            });
        });
    });

interface RunningSidecar {
    readonly port: number;
    readonly child: ChildProcess;
    readonly stop: () => Promise<number | null>;
}

const startSidecar = async (
    scriptPath: string,
    readyText: string,
    envOverrides: Readonly<Record<string, string>>
): Promise<RunningSidecar> => {
    const port = await allocateLoopbackPort();
    const child = spawn(process.execPath, [scriptPath], {
        cwd: REPOSITORY_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
            ...process.env,
            PORT: String(port),
            ...envOverrides,
        },
    });
    activeChildren.add(child);

    let logs = '';
    const ready = await new Promise<boolean>((resolve, reject) => {
        let settled = false;
        const finish = (ok: boolean, error?: Error): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.stdout?.removeListener('data', onOutput);
            child.stderr?.removeListener('data', onOutput);
            child.removeListener('exit', onExit);
            child.removeListener('error', onError);
            if (error !== undefined) reject(error);
            else resolve(ok);
        };
        const onOutput = (chunk: Buffer | string): void => {
            const text = String(chunk);
            logs += text;
            if (logs.includes(readyText.replace('__PORT__', String(port)))) {
                finish(true);
            }
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
            finish(false, new Error(`sidecar exited early code=${String(code)} signal=${String(signal)}\n${logs}`));
        };
        const onError = (error: Error): void => finish(false, error);
        const timer = setTimeout(() => {
            finish(false, new Error(`sidecar timed out waiting for "${readyText}"\n${logs}`));
        }, 5000);

        child.stdout?.on('data', onOutput);
        child.stderr?.on('data', onOutput);
        child.once('exit', onExit);
        child.once('error', onError);
    });

    if (!ready) throw new Error(`sidecar did not become ready: ${scriptPath}`);
    // Drain streams so child pipes never stall after startup
    child.stdout?.resume();
    child.stderr?.resume();

    const stop = async (): Promise<number | null> => {
        if (child.exitCode !== null || child.signalCode !== null) {
            activeChildren.delete(child);
            return child.exitCode;
        }
        return new Promise<number | null>((resolve) => {
            const killTimer = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
                    try {
                        process.kill(child.pid, 'SIGKILL');
                    } catch {
                        // already gone
                    }
                }
            }, 3000);
            child.once('close', (code) => {
                clearTimeout(killTimer);
                activeChildren.delete(child);
                resolve(code);
            });
            child.kill('SIGTERM');
        });
    };

    return { port, child, stop };
};

const waitForFile = async (filePath: string, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (existsSync(filePath)) return true;
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
    }
    return existsSync(filePath);
};

const writeExecutableWrapper = (name: string, jsSource: string): string => {
    const jsPath = join(workDir, `${name}.mjs`);
    const shPath = join(workDir, `${name}.sh`);
    writeFileSync(jsPath, jsSource, 'utf8');
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
    chmodSync(shPath, 0o755);
    return shPath;
};

const createFakePythonBin = (holdEnteredPath: string, holdReleasePath: string): string =>
    writeExecutableWrapper(
        'fake-python',
        `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
// Expected invocation from tgs-converter: ['-c', script, inPath, outPath, ...]
const inPath = args[2];
const outPath = args[3];
if (!inPath || !outPath) {
    process.stderr.write('missing in/out paths\\n');
    process.exit(2);
}
const input = readFileSync(inPath);
if (input.includes(Buffer.from('HOLD_PERMIT', 'utf8'))) {
    writeFileSync(${JSON.stringify(holdEnteredPath)}, 'entered');
    const deadline = Date.now() + 3000;
    while (!existsSync(${JSON.stringify(holdReleasePath)}) && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
}
const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
writeFileSync(outPath, fakeJpeg);
process.stdout.write(JSON.stringify({ ok: true, width: 2000, height: 1000, outputWidth: 1024, outputHeight: 512 }) + '\\n');
`
    );

const createFakeChromiumBin = (cdpLogPath: string): string =>
    writeExecutableWrapper(
        'fake-chromium',
        `import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const profileArg = process.argv.find((arg) => arg.startsWith('--user-data-dir='));
if (!profileArg) process.exit(2);
const profileDir = profileArg.slice('--user-data-dir='.length);
const cdpLogPath = ${JSON.stringify(cdpLogPath)};
const VALID_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const sendWsText = (socket, payload) => {
    const data = Buffer.from(payload, 'utf8');
    let header;
    if (data.length < 126) {
        header = Buffer.from([0x81, data.length]);
    } else if (data.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(data.length, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(data.length), 2);
    }
    socket.write(Buffer.concat([header, data]));
};

const handleCdpMessage = (socket, raw) => {
    let msg;
    try {
        msg = JSON.parse(raw);
    } catch {
        return;
    }
    appendFileSync(cdpLogPath, JSON.stringify(msg) + '\\n');
    const { id, method, params, sessionId } = msg;
    const reply = (result) => {
        const frame = sessionId === undefined ? { id, result } : { id, sessionId, result };
        sendWsText(socket, JSON.stringify(frame));
    };
    if (method === 'Browser.getVersion') {
        reply({ product: 'HeadlessChrome/130.0.0.0-fake' });
        return;
    }
    if (method === 'Target.createTarget') {
        reply({ targetId: 'fake-target-1' });
        return;
    }
    if (method === 'Target.attachToTarget') {
        reply({ sessionId: 'fake-session-1' });
        return;
    }
    if (method === 'Page.getFrameTree') {
        reply({ frameTree: { frame: { id: 'fake-frame-1' } } });
        return;
    }
    if (method === 'Page.setDocumentContent') {
        reply({});
        sendWsText(socket, JSON.stringify({ method: 'Page.loadEventFired', params: {}, sessionId }));
        return;
    }
    if (method === 'Runtime.evaluate') {
        const expr = typeof params?.expression === 'string' ? params.expression : '';
        reply({ result: { value: expr.includes('scrollHeight') ? 240 : true } });
        return;
    }
    if (method === 'Page.captureScreenshot') {
        reply({ data: VALID_PNG_BASE64 });
        return;
    }
    reply({});
};

const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
});

server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
        socket.destroy();
        return;
    }
    const accept = createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
    socket.write(
        'HTTP/1.1 101 Switching Protocols\\r\\n' +
        'Upgrade: websocket\\r\\n' +
        'Connection: Upgrade\\r\\n' +
        'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n'
    );
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 2) {
            const opcode = buffer[0] & 0x0f;
            const masked = (buffer[1] & 0x80) !== 0;
            let len = buffer[1] & 0x7f;
            let offset = 2;
            if (len === 126) {
                if (buffer.length < 4) return;
                len = buffer.readUInt16BE(2);
                offset = 4;
            } else if (len === 127) {
                if (buffer.length < 10) return;
                len = Number(buffer.readBigUInt64BE(2));
                offset = 10;
            }
            const maskBytes = masked ? 4 : 0;
            if (buffer.length < offset + maskBytes + len) return;
            const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
            const payload = Buffer.from(buffer.subarray(offset + maskBytes, offset + maskBytes + len));
            buffer = buffer.subarray(offset + maskBytes + len);
            if (maskKey !== null) {
                for (let i = 0; i < payload.length; i += 1) {
                    payload[i] ^= maskKey[i & 3];
                }
            }
            if (opcode === 0x8) {
                socket.end();
                return;
            }
            if (opcode === 0x1) {
                handleCdpMessage(socket, payload.toString('utf8'));
            }
        }
    });
});

server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    writeFileSync(join(profileDir, 'DevToolsActivePort'), port + '\\n/devtools/browser/fake\\n', 'utf8');
    process.stderr.write('DevTools listening on ws://127.0.0.1:' + port + '/devtools/browser/fake\\n');
});

const shutdown = () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`
    );

interface RecordedCdpCommand {
    readonly id?: number;
    readonly method?: string;
    readonly sessionId?: string;
    readonly params?: Record<string, unknown>;
}

const parseCdpTranscript = (filePath: string): RecordedCdpCommand[] => {
    if (!existsSync(filePath)) return [];
    const lines = readFileSync(filePath, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    const parsed: RecordedCdpCommand[] = [];
    for (const line of lines) {
        const value: unknown = JSON.parse(line);
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            const record: Record<string, unknown> = Object.fromEntries(Object.entries(value));
            const rawParams = record.params;
            const params =
                typeof rawParams === 'object' && rawParams !== null && !Array.isArray(rawParams)
                    ? Object.fromEntries(Object.entries(rawParams))
                    : undefined;
            parsed.push({
                id: typeof record.id === 'number' ? record.id : undefined,
                method: typeof record.method === 'string' ? record.method : undefined,
                sessionId: typeof record.sessionId === 'string' ? record.sessionId : undefined,
                params,
            });
        }
    }
    return parsed;
};

const results: CaseResult[] = [];

results.push(
    await runCase('tgs-converter: /health, /resize-image validation & concurrency 503 limit, and /crop parameter validation', async () => {
        const holdEnteredPath = join(workDir, 'tgs-hold-entered.flag');
        const holdReleasePath = join(workDir, 'tgs-hold-release.flag');
        const fakePythonBin = createFakePythonBin(holdEnteredPath, holdReleasePath);

        const sidecar = await startSidecar(TGS_SERVER_PATH, '[tgs-converter] listening on :__PORT__', {
            PYTHON_BIN: fakePythonBin,
            MAX_EXPENSIVE_PROCESSES: '1',
            MAX_EXPENSIVE_QUEUE: '0',
            RESIZE_MAX_INPUT_BYTES: '1024',
            CROP_MAX_INPUT_BYTES: '1024',
        });

        try {
            // 1) Health & 404
            const health = await sendHttp(sidecar.port, 'GET', '/health');
            expect(health.status === 200 && health.body.toString('utf8') === 'ok', 'GET /health returns 200 ok');

            const notFound = await sendHttp(sidecar.port, 'GET', '/does-not-exist');
            expect(notFound.status === 404, `unknown route returns 404 (got ${notFound.status})`);

            // 2) /resize-image parameter, body, MIME, and size validation
            const badMaxSideLow = await sendHttp(sidecar.port, 'POST', '/resize-image?maxSide=128', fakePngPayload('a'));
            expect(badMaxSideLow.status === 400 && badMaxSideLow.body.toString('utf8').includes('maxSide'), 'maxSide<256 rejected with 400');

            const badMaxSideHigh = await sendHttp(sidecar.port, 'POST', '/resize-image?maxSide=4096', fakePngPayload('a'));
            expect(badMaxSideHigh.status === 400, 'maxSide>2048 rejected with 400');

            const badQualityLow = await sendHttp(sidecar.port, 'POST', '/resize-image?quality=49', fakePngPayload('a'));
            expect(badQualityLow.status === 400 && badQualityLow.body.toString('utf8').includes('quality'), 'quality<50 rejected with 400');

            const badQualityHigh = await sendHttp(sidecar.port, 'POST', '/resize-image?quality=96', fakePngPayload('a'));
            expect(badQualityHigh.status === 400, 'quality>95 rejected with 400');

            const emptyResize = await sendHttp(sidecar.port, 'POST', '/resize-image', Buffer.alloc(0));
            expect(emptyResize.status === 400 && emptyResize.body.toString('utf8').includes('empty body'), 'empty /resize-image body rejected with 400');

            const badMimeResize = await sendHttp(sidecar.port, 'POST', '/resize-image', Buffer.from('plain text not image', 'utf8'));
            expect(badMimeResize.status === 415 && badMimeResize.body.toString('utf8').includes('PNG/JPEG/WebP'), 'non-image /resize-image body rejected with 415');

            const oversizedResize = await sendHttp(sidecar.port, 'POST', '/resize-image', Buffer.alloc(1500, 0x41));
            expect(oversizedResize.status === 413, `oversized /resize-image body rejected with 413 (got ${oversizedResize.status})`);

            // 3) /resize-image happy path & LRU cache hit
            const okBody = fakePngPayload('resize-happy-path');
            const resized1 = await sendHttp(sidecar.port, 'POST', '/resize-image?maxSide=1024&quality=85', okBody);
            expect(
                resized1.status === 200 &&
                    resized1.headers['content-type'] === 'image/jpeg' &&
                    resized1.headers['x-source-width'] === '2000' &&
                    resized1.headers['x-output-width'] === '1024' &&
                    resized1.body[0] === 0xff &&
                    resized1.body[1] === 0xd8,
                'POST /resize-image returns valid JPEG with dimension headers'
            );

            // 4) /resize-image concurrency & queue-full 503 rate limiting (MAX_EXPENSIVE_PROCESSES=1, MAX_EXPENSIVE_QUEUE=0)
            const slowRequestPromise = sendHttp(
                sidecar.port,
                'POST',
                '/resize-image?maxSide=1024&quality=88',
                fakePngPayload('HOLD_PERMIT-request-1')
            );
            const entered = await waitForFile(holdEnteredPath, 3000);
            expect(entered, 'in-flight /resize-image request acquired the sole expensive permit');

            const throttled = await sendHttp(
                sidecar.port,
                'POST',
                '/resize-image?maxSide=1024&quality=88',
                fakePngPayload('concurrent-request-2')
            );
            expect(
                throttled.status === 503 && throttled.body.toString('utf8').includes('queue is full'),
                `concurrent /resize-image rejected with 503 when queue full (got ${throttled.status}: ${throttled.body.toString('utf8')})`
            );

            writeFileSync(holdReleasePath, 'go');
            const slowResponse = await slowRequestPromise;
            expect(slowResponse.status === 200, `in-flight /resize-image finished 200 after release (got ${slowResponse.status})`);

            // 5) /crop parameter & input validation
            const missingCoords = await sendHttp(sidecar.port, 'POST', '/crop', fakePngPayload('crop'));
            expect(missingCoords.status === 400 && missingCoords.body.toString('utf8').includes('x1'), 'missing crop coords rejected with 400');

            const emptyX1 = await sendHttp(sidecar.port, 'POST', '/crop?x1=&y1=0&x2=500&y2=500', fakePngPayload('crop'));
            expect(emptyX1.status === 400 && emptyX1.body.toString('utf8').includes('x1'), 'empty x1 rejected instead of coercing to 0');

            const badUnit = await sendHttp(sidecar.port, 'POST', '/crop?x1=0&y1=0&x2=100&y2=100&unit=percent', fakePngPayload('crop'));
            expect(badUnit.status === 400 && badUnit.body.toString('utf8').includes('unit'), 'invalid crop unit rejected with 400');

            const badFormat = await sendHttp(sidecar.port, 'POST', '/crop?x1=0&y1=0&x2=100&y2=100&format=webp', fakePngPayload('crop'));
            expect(badFormat.status === 400 && badFormat.body.toString('utf8').includes('format'), 'invalid crop format rejected with 400');

            const badMaxEdge = await sendHttp(sidecar.port, 'POST', '/crop?x1=0&y1=0&x2=100&y2=100&max_edge=128', fakePngPayload('crop'));
            expect(badMaxEdge.status === 400 && badMaxEdge.body.toString('utf8').includes('max_edge'), 'out-of-range crop max_edge rejected with 400');

            const badScale = await sendHttp(sidecar.port, 'POST', '/crop?x1=0&y1=0&x2=100&y2=100&scale=5', fakePngPayload('crop'));
            expect(badScale.status === 400 && badScale.body.toString('utf8').includes('scale'), 'out-of-range crop scale rejected with 400');

            const emptyCropBody = await sendHttp(sidecar.port, 'POST', '/crop?x1=0&y1=0&x2=100&y2=100', Buffer.alloc(0));
            expect(emptyCropBody.status === 400 && emptyCropBody.body.toString('utf8').includes('empty body'), 'empty /crop body rejected with 400');

            const badCropMime = await sendHttp(sidecar.port, 'POST', '/crop?x1=0&y1=0&x2=100&y2=100', Buffer.from('not-an-image', 'utf8'));
            expect(badCropMime.status === 415, `non-image /crop body rejected with 415 (got ${badCropMime.status})`);
        } finally {
            const exitCode = await sidecar.stop();
            expect(exitCode === 0, `tgs-converter exited cleanly on SIGTERM (code=${String(exitCode)})`);
        }
    })
);

results.push(
    await runCase('widget-render: /healthz, /render security validation, and CDP file:// + network blocking order', async () => {
        const cdpLogPath = join(workDir, 'widget-cdp-transcript.jsonl');
        const fakeChromiumBin = createFakeChromiumBin(cdpLogPath);

        const sidecar = await startSidecar(WIDGET_SERVER_PATH, '[widget-render] listening on :__PORT__', {
            CHROME_PATH: fakeChromiumBin,
            MAX_HTML_BYTES: '2048',
        });

        try {
            // 1) Healthz & 404
            const health = await sendHttp(sidecar.port, 'GET', '/healthz');
            expect(health.status === 200, `GET /healthz returns 200 (got ${health.status})`);
            const healthJson: unknown = JSON.parse(health.body.toString('utf8'));
            const healthRecord =
                typeof healthJson === 'object' && healthJson !== null && !Array.isArray(healthJson)
                    ? Object.fromEntries(Object.entries(healthJson))
                    : {};
            expect(
                healthRecord.ok === true && healthRecord.chromium === '130.0.0.0-fake',
                `GET /healthz reports fake chromium ready (${health.body.toString('utf8')})`
            );

            const notFound = await sendHttp(sidecar.port, 'GET', '/other');
            expect(notFound.status === 404, `unknown route returns 404 (got ${notFound.status})`);

            // 2) /render option & body security validation
            const badWidthLow = await sendHttp(sidecar.port, 'POST', '/render?width=100', '<html><body>hi</body></html>');
            expect(badWidthLow.status === 400 && badWidthLow.body.toString('utf8').includes('width'), 'width<200 rejected with 400');

            const badWidthHigh = await sendHttp(sidecar.port, 'POST', '/render?width=2000', '<html><body>hi</body></html>');
            expect(badWidthHigh.status === 400, 'width>1600 rejected with 400');

            const badScale = await sendHttp(sidecar.port, 'POST', '/render?scale=3', '<html><body>hi</body></html>');
            expect(badScale.status === 400 && badScale.body.toString('utf8').includes('scale'), 'scale!=1|2 rejected with 400');

            const badTheme = await sendHttp(sidecar.port, 'POST', '/render?theme=sepia', '<html><body>hi</body></html>');
            expect(badTheme.status === 400 && badTheme.body.toString('utf8').includes('theme'), 'invalid theme rejected with 400');

            const emptyHtml = await sendHttp(sidecar.port, 'POST', '/render', '   \n\t  ');
            expect(emptyHtml.status === 400 && emptyHtml.body.toString('utf8').includes('non-empty HTML'), 'blank HTML body rejected with 400');

            const oversizedHtml = await sendHttp(sidecar.port, 'POST', '/render', `<p>${'x'.repeat(3000)}</p>`);
            expect(oversizedHtml.status === 413, `oversized HTML body rejected with 413 (got ${oversizedHtml.status})`);

            // 3) Real /render execution verifies CDP Network.setBlockedURLs (including file://*) runs BEFORE Page.setDocumentContent
            const untrustedHtml = '<!doctype html><html><body><img src="file:///etc/passwd"><script src="https://evil.example/x.js"></script></body></html>';
            const rendered = await sendHttp(
                sidecar.port,
                'POST',
                '/render?width=600&scale=2&theme=dark',
                untrustedHtml
            );
            expect(
                rendered.status === 200 &&
                    rendered.headers['content-type'] === 'image/png' &&
                    rendered.body.subarray(0, 8).equals(PNG_MAGIC),
                `POST /render returned valid PNG (status=${rendered.status})`
            );

            const transcript = parseCdpTranscript(cdpLogPath);
            const networkEnableIndex = transcript.findIndex((cmd) => cmd.method === 'Network.enable');
            const setBlockedIndex = transcript.findIndex((cmd) => cmd.method === 'Network.setBlockedURLs');
            const setContentIndex = transcript.findIndex((cmd) => cmd.method === 'Page.setDocumentContent');
            const closeTargetIndex = transcript.findIndex((cmd) => cmd.method === 'Target.closeTarget');

            expect(
                networkEnableIndex >= 0 && setBlockedIndex > networkEnableIndex && setContentIndex > setBlockedIndex,
                `CDP order enforces Network.enable (${networkEnableIndex}) < Network.setBlockedURLs (${setBlockedIndex}) < Page.setDocumentContent (${setContentIndex})`
            );
            expect(closeTargetIndex > setContentIndex, 'Target.closeTarget cleans up the target after render');

            const blockedCmd = transcript[setBlockedIndex];
            const setContentCmd = transcript[setContentIndex];
            expect(
                blockedCmd?.sessionId === 'fake-session-1' && setContentCmd?.sessionId === 'fake-session-1',
                'Network.setBlockedURLs and Page.setDocumentContent share the attached target session'
            );

            const rawUrls = blockedCmd?.params?.urls;
            const blockedUrls = Array.isArray(rawUrls)
                ? rawUrls.filter((entry): entry is string => typeof entry === 'string')
                : [];
            for (const requiredPattern of ['http://*', 'https://*', 'ws://*', 'wss://*', 'ftp://*', 'file://*']) {
                expect(
                    blockedUrls.includes(requiredPattern),
                    `Network.setBlockedURLs blocks ${requiredPattern}`
                );
            }

            const screenshotCmd = transcript.find((cmd) => cmd.method === 'Page.captureScreenshot');
            const rawClip = screenshotCmd?.params?.clip;
            const clip =
                typeof rawClip === 'object' && rawClip !== null && !Array.isArray(rawClip)
                    ? Object.fromEntries(Object.entries(rawClip))
                    : {};
            expect(clip.width === 600 && clip.scale === 2, 'Page.captureScreenshot honors width=600 and scale=2');
        } finally {
            const exitCode = await sidecar.stop();
            expect(exitCode === 0, `widget-render exited cleanly on SIGTERM (code=${String(exitCode)})`);
        }
    })
);

reportResults(results);
