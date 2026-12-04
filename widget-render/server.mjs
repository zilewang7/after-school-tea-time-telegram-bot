/**
 * Headless Chromium PNG renderer for Telegram widget HTML.
 *
 * No npm dependencies: node's built-in WebSocket drives Chromium over the
 * DevTools protocol. One long-lived browser, two render slots, a bounded queue
 * and a per-image timeout; a crashed or wedged browser is killed and relaunched
 * by the next request.
 *
 * Endpoints:
 *   GET  /healthz                                    -> {ok, chromium, uptimeMs, ...}
 *   POST /render?width=600&scale=1&theme=light       -> image/png
 *        body = a complete HTML document (the bot side wraps widget fragments)
 *
 * The rendered document is untrusted. Every network scheme (including file://)
 * is blocked through the DevTools protocol before setting document content via
 * Page.setDocumentContent, so a page cannot call out from this container or
 * read local files (inline HTML/CSS/SVG, system fonts, and data: URIs keep
 * working).
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * @typedef {import('node:child_process').ChildProcess} ChildProcess
 * @typedef {import('node:http').IncomingMessage} IncomingMessage
 * @typedef {import('node:http').ServerResponse} ServerResponse
 * @typedef {'light' | 'dark'} RenderTheme
 * @typedef {{ width: number, scale: number, theme: RenderTheme }} RenderOptions
 * @typedef {{ cdp: CdpConnection, version: string }} BrowserHandle
 * @typedef {{ run: () => Promise<Buffer>, resolve: (png: Buffer) => void, reject: (error: unknown) => void }} RenderJob
 * @typedef {{ resolve: (result: Record<string, unknown>) => void, reject: (error: Error) => void, timer: NodeJS.Timeout, method: string }} PendingCdpRequest
 * @typedef {(params: Record<string, unknown>) => void} CdpEventHandler
 * @typedef {{ promise: Promise<Record<string, unknown>>, cancel: () => void }} CdpEventWaiter
 */

/**
 * Parse a positive integer env var, falling back when unset or invalid (e.g. NaN).
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
const parsePositiveIntEnv = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : fallback;
};

const CHROME_PATH = process.env.CHROME_PATH ?? '/usr/bin/chromium';
const PORT = parsePositiveIntEnv('PORT', 8099);

/** Telegram widget HTML is capped at 32 KB; the wrapper adds a little, 300 KB is generous */
const MAX_HTML_BYTES = parsePositiveIntEnv('MAX_HTML_BYTES', 300 * 1024);
const MAX_CONCURRENCY = 2;
const MAX_QUEUE = 16;
const RENDER_TIMEOUT_MS = parsePositiveIntEnv('RENDER_TIMEOUT_MS', 10_000);
const CDP_TIMEOUT_MS = 12_000;
const LAUNCH_TIMEOUT_MS = 15_000;

/** Telegram bubbles are 200-600 CSS px wide; 1200 is the share-card width */
const MIN_WIDTH = 200;
const MAX_WIDTH = 1600;
const MAX_SCALE = 2;
/** Tall enough for any widget; the screenshot is cropped to the body height */
const VIEWPORT_HEIGHT = 800;
const MAX_PAGE_HEIGHT = 4000;

const BLOCKED_URL_PATTERNS = ['http://*', 'https://*', 'ws://*', 'wss://*', 'ftp://*', 'file://*'];

const FONTS_READY_EXPRESSION =
    'document.fonts && document.fonts.ready ? document.fonts.ready.then(() => true) : true';
const PAGE_HEIGHT_EXPRESSION =
    'Math.ceil(Math.max(document.body ? document.body.getBoundingClientRect().height : 0, ' +
    'document.body ? document.body.scrollHeight : 0, 1))';

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const startedAt = Date.now();
/** Last Chromium stderr lines, surfaced by /healthz when launching fails
 * @type {string[]}
 */
const chromiumLog = [];
/** @type {ChildProcess | null} */
let chromiumProcess = null;
/** `{ cdp, version }` once the browser is up
 * @type {BrowserHandle | null}
 */
let browser = null;
/** In-flight launch, so concurrent requests share one browser
 * @type {Promise<BrowserHandle> | null}
 */
let browserLaunch = null;

/**
 * @param {unknown} error
 * @returns {string}
 */
const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

class HttpError extends Error {
    /**
     * @param {number} status
     * @param {string} message
     */
    constructor(status, message) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
    }
}

/**
 * @param {string} text
 * @returns {void}
 */
const recordChromiumLog = (text) => {
    const line = text.trim();
    if (line === '') return;
    chromiumLog.push(line.slice(0, 300));
    if (chromiumLog.length > 20) chromiumLog.shift();
};

/** One CDP websocket: request/response plus session-scoped events */
class CdpConnection {
    /** @type {WebSocket} */
    #socket;
    #nextId = 1;
    /** @type {Map<number, PendingCdpRequest>} */
    #pending = new Map();
    /** @type {Map<string, Set<CdpEventHandler>>} */
    #eventHandlers = new Map();
    /** @type {Set<(reason: string) => void>} */
    #eventWaiters = new Set();
    #closed = false;

    /** @param {WebSocket} socket */
    constructor(socket) {
        this.#socket = socket;
        socket.addEventListener('message', (event) => this.#dispatch(String(event.data)));
        socket.addEventListener('close', () => this.#shutdown('CDP connection closed'));
        socket.addEventListener('error', () => this.#shutdown('CDP connection error'));
    }

    /**
     * @param {string} url
     * @param {number} timeoutMs
     * @returns {Promise<CdpConnection>}
     */
    static async connect(url, timeoutMs) {
        const socket = new WebSocket(url);
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                socket.close();
                reject(new Error('CDP connect timed out'));
            }, timeoutMs);
            socket.addEventListener(
                'open',
                () => {
                    clearTimeout(timer);
                    resolve(undefined);
                },
                { once: true }
            );
            socket.addEventListener(
                'error',
                () => {
                    clearTimeout(timer);
                    reject(new Error('CDP connect failed'));
                },
                { once: true }
            );
        });
        return new CdpConnection(socket);
    }

    get closed() {
        return this.#closed;
    }

    /**
     * @param {string} method
     * @param {Record<string, unknown>} [params]
     * @param {string} [sessionId]
     * @param {number} [timeoutMs]
     * @returns {Promise<Record<string, unknown>>}
     */
    send(method, params = {}, sessionId, timeoutMs = CDP_TIMEOUT_MS) {
        if (this.#closed) return Promise.reject(new Error(`CDP closed, cannot send ${method}`));
        const id = this.#nextId;
        this.#nextId += 1;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            this.#pending.set(id, { resolve, reject, timer, method });
            const payload = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId };
            try {
                this.#socket.send(JSON.stringify(payload));
            } catch (error) {
                clearTimeout(timer);
                this.#pending.delete(id);
                reject(new Error(`CDP send failed: ${errorMessage(error)}`));
            }
        });
    }

    /**
     * Subscribe to an event; returns the unsubscribe function.
     * @param {string} method
     * @param {CdpEventHandler} handler
     * @param {string} [sessionId]
     * @returns {() => void}
     */
    onEvent(method, handler, sessionId) {
        const key = `${sessionId ?? ''}\u0000${method}`;
        const handlers = this.#eventHandlers.get(key) ?? new Set();
        handlers.add(handler);
        this.#eventHandlers.set(key, handlers);
        return () => {
            handlers.delete(handler);
            if (handlers.size === 0) this.#eventHandlers.delete(key);
        };
    }

    /**
     * Wait for a single CDP event, rejecting on timeout or connection shutdown.
     * Call `cancel()` in a finally block so an early error never leaves a
     * dangling timer or listener behind.
     *
     * @param {string} method
     * @param {string | undefined} sessionId
     * @param {number} timeoutMs
     * @returns {CdpEventWaiter}
     */
    waitForEvent(method, sessionId, timeoutMs) {
        if (this.#closed) {
            return {
                promise: Promise.reject(new Error(`CDP closed, cannot wait for ${method}`)),
                cancel: () => {},
            };
        }
        let settled = false;
        /** @type {NodeJS.Timeout | null} */
        let timer = null;
        /** @type {(() => void) | null} */
        let off = null;
        /** @type {((reason: string) => void) | null} */
        let onClose = null;

        const cleanup = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            if (off !== null) {
                const unsubscribe = off;
                off = null;
                unsubscribe();
            }
            if (onClose !== null) {
                this.#eventWaiters.delete(onClose);
                onClose = null;
            }
        };

        /** @type {Promise<Record<string, unknown>>} */
        const promise = new Promise((resolve, reject) => {
            /** @param {Record<string, unknown>} params */
            const resolveOnce = (params) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(params);
            };
            /** @param {Error} error */
            const rejectOnce = (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            };
            timer = setTimeout(() => rejectOnce(new Error(`timed out waiting for ${method}`)), timeoutMs);
            off = this.onEvent(method, resolveOnce, sessionId);
            onClose = (reason) => rejectOnce(new Error(`${reason} (waiting for ${method})`));
            this.#eventWaiters.add(onClose);
        });

        return {
            promise,
            cancel: () => {
                if (settled) return;
                settled = true;
                cleanup();
            },
        };
    }

    close() {
        if (this.#closed) return;
        this.#shutdown('CDP connection closed by client');
        try {
            this.#socket.close();
        } catch {
            // already gone
        }
    }

    /**
     * @param {string} raw
     * @returns {void}
     */
    #dispatch(raw) {
        /** @type {unknown} */
        let message;
        try {
            message = JSON.parse(raw);
        } catch {
            return;
        }
        if (!isRecord(message)) return;
        if (typeof message.id === 'number') {
            const pending = this.#pending.get(message.id);
            if (pending === undefined) return;
            this.#pending.delete(message.id);
            clearTimeout(pending.timer);
            if (isRecord(message.error)) {
                const msg = typeof message.error.message === 'string' ? message.error.message : JSON.stringify(message.error);
                pending.reject(new Error(`CDP ${pending.method}: ${msg}`));
            } else {
                pending.resolve(isRecord(message.result) ? message.result : {});
            }
            return;
        }
        if (typeof message.method !== 'string') return;
        const sessionKey = typeof message.sessionId === 'string' ? message.sessionId : '';
        const key = `${sessionKey}\u0000${message.method}`;
        const handlers = this.#eventHandlers.get(key);
        if (handlers === undefined) return;
        const params = isRecord(message.params) ? message.params : {};
        for (const handler of handlers) handler(params);
    }

    /**
     * @param {string} reason
     * @returns {void}
     */
    #shutdown(reason) {
        if (this.#closed) return;
        this.#closed = true;
        for (const pending of this.#pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error(`${reason} (${pending.method})`));
        }
        this.#pending.clear();
        const waiters = Array.from(this.#eventWaiters);
        this.#eventWaiters.clear();
        for (const wake of waiters) wake(reason);
        this.#eventHandlers.clear();
    }
}

/**
 * @param {string | null} dir
 * @returns {Promise<void>}
 */
const removeProfileDir = async (dir) => {
    if (dir === null) return;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
};

/**
 * @param {string} reason
 * @returns {Promise<void>}
 */
const stopChromium = async (reason) => {
    const connection = browser?.cdp ?? null;
    const process_ = chromiumProcess;
    browser = null;
    chromiumProcess = null;
    if (connection !== null) connection.close();
    if (process_ === null) return;
    if (process_.exitCode === null && process_.signalCode === null) {
        const exited = new Promise((resolve) => process_.once('exit', () => resolve(undefined)));
        process_.kill('SIGKILL');
        await Promise.race([exited, sleep(2000)]);
    }
    console.warn(`[widget-render] chromium stopped (${reason})`);
};

/** @returns {Promise<BrowserHandle>} */
const launchChromium = async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'widget-render-'));
    const process_ = spawn(
        CHROME_PATH,
        [
            '--headless=new',
            // No user namespaces inside the container, so Chromium cannot drop
            // its own sandbox; the sidecar has no secrets and no network route.
            '--no-sandbox',
            '--disable-gpu',
            '--disable-dev-shm-usage',
            '--hide-scrollbars',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-networking',
            '--disable-component-update',
            '--disable-sync',
            '--disable-extensions',
            '--force-color-profile=srgb',
            `--user-data-dir=${profileDir}`,
            '--remote-debugging-port=0',
            'about:blank',
        ],
        {
            stdio: ['ignore', 'ignore', 'pipe'],
            env: { ...process.env, HOME: profileDir },
        }
    );
    chromiumProcess = process_;
    /** @type {Error | null} */
    let spawnError = null;
    process_.on('error', (error) => {
        spawnError = error;
        recordChromiumLog(`spawn error: ${errorMessage(error)}`);
        if (chromiumProcess === process_) {
            chromiumProcess = null;
            browser = null;
        }
        void removeProfileDir(profileDir);
    });
    process_.stderr?.on('data', (chunk) => {
        const text = String(chunk);
        recordChromiumLog(text);
        if (text.includes('DevTools listening')) console.log('[widget-render] chromium is listening');
    });
    process_.on('exit', (code, signal) => {
        if (chromiumProcess === process_) {
            chromiumProcess = null;
            browser = null;
        }
        console.warn(`[widget-render] chromium exited code=${code} signal=${signal}`);
        void removeProfileDir(profileDir);
    });

    for (let attempt = 0; attempt < Math.ceil(LAUNCH_TIMEOUT_MS / 100); attempt += 1) {
        if (spawnError !== null) {
            throw new Error(`chromium failed to spawn: ${errorMessage(spawnError)}`);
        }
        if (process_.exitCode !== null || process_.signalCode !== null) {
            throw new Error(`chromium exited during launch (${process_.exitCode ?? process_.signalCode})`);
        }
        try {
            const raw = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
            const [port, path] = raw.trim().split('\n');
            if (port && path) {
                const cdp = await CdpConnection.connect(`ws://127.0.0.1:${port}${path}`, CDP_TIMEOUT_MS);
                const versionInfo = await cdp.send('Browser.getVersion');
                const product = typeof versionInfo.product === 'string' ? versionInfo.product : '';
                const version = product.includes('/') ? (product.split('/')[1] ?? 'unknown') : product || 'unknown';
                browser = { cdp, version };
                console.log(`[widget-render] chromium ${version} ready`);
                return browser;
            }
        } catch {
            // DevToolsActivePort is missing until the browser finishes starting
        }
        await sleep(100);
    }
    await stopChromium('launch timeout');
    throw new Error('chromium did not expose DevToolsActivePort');
};

/** @returns {Promise<BrowserHandle>} */
const ensureBrowser = async () => {
    if (browser !== null && !browser.cdp.closed) return browser;
    if (browserLaunch === null) {
        browserLaunch = (async () => {
            try {
                await stopChromium('relaunch');
                return await launchChromium();
            } finally {
                browserLaunch = null;
            }
        })();
    }
    return browserLaunch;
};

/**
 * @param {string} html
 * @param {RenderOptions} options
 * @returns {Promise<Buffer>}
 */
const renderPage = async (html, options) => {
    const { width, scale, theme } = options;
    const active = await ensureBrowser();
    const created = await active.cdp.send('Target.createTarget', { url: 'about:blank' });
    const targetId = typeof created.targetId === 'string' ? created.targetId : null;
    if (targetId === null) throw new Error('CDP Target.createTarget returned no targetId');
    try {
        const attached = await active.cdp.send('Target.attachToTarget', { targetId, flatten: true });
        const sessionId = typeof attached.sessionId === 'string' ? attached.sessionId : null;
        if (sessionId === null) throw new Error('CDP Target.attachToTarget returned no sessionId');

        await active.cdp.send('Page.enable', {}, sessionId);
        // The rendered document is untrusted (a model-written workspace draft is
        // not prechecked before preview): block every network scheme including
        // file:// so the page cannot reach the bot container or read local files.
        // Inline HTML/CSS/SVG, container fonts, and data: URIs keep working.
        await active.cdp.send('Network.enable', {}, sessionId);
        await active.cdp.send('Network.setBlockedURLs', { urls: BLOCKED_URL_PATTERNS }, sessionId);
        await active.cdp.send(
            'Emulation.setEmulatedMedia',
            { features: [{ name: 'prefers-color-scheme', value: theme }] },
            sessionId
        );
        await active.cdp.send(
            'Emulation.setDeviceMetricsOverride',
            { width, height: VIEWPORT_HEIGHT, deviceScaleFactor: 1, mobile: false },
            sessionId
        );

        const frameTreeResult = await active.cdp.send('Page.getFrameTree', {}, sessionId);
        const frameTree = isRecord(frameTreeResult.frameTree) ? frameTreeResult.frameTree : null;
        const mainFrame = frameTree !== null && isRecord(frameTree.frame) ? frameTree.frame : null;
        const frameId = mainFrame !== null && typeof mainFrame.id === 'string' ? mainFrame.id : null;
        if (frameId === null) throw new Error('CDP Page.getFrameTree returned no main frame id');

        const loaded = active.cdp.waitForEvent('Page.loadEventFired', sessionId, RENDER_TIMEOUT_MS);
        // Prevent unhandledRejection if CDP closes or setDocumentContent rejects before awaiting loaded.promise
        loaded.promise.catch(() => {});
        try {
            await active.cdp.send('Page.setDocumentContent', { frameId, html }, sessionId);
            await loaded.promise;
        } finally {
            loaded.cancel();
        }

        // Web fonts and images can settle after the load event
        await active.cdp.send(
            'Runtime.evaluate',
            { expression: FONTS_READY_EXPRESSION, awaitPromise: true },
            sessionId
        );
        await sleep(50);
        const measured = await active.cdp.send(
            'Runtime.evaluate',
            { expression: PAGE_HEIGHT_EXPRESSION, returnByValue: true },
            sessionId
        );
        const measuredResult = isRecord(measured.result) ? measured.result : null;
        const measuredHeight = Number(measuredResult?.value);
        const height = Math.min(
            MAX_PAGE_HEIGHT,
            Math.max(1, Math.ceil(Number.isFinite(measuredHeight) ? measuredHeight : 1))
        );
        const screenshot = await active.cdp.send(
            'Page.captureScreenshot',
            {
                format: 'png',
                clip: { x: 0, y: 0, width, height, scale },
                captureBeyondViewport: true,
            },
            sessionId
        );
        const encoded = typeof screenshot.data === 'string' ? screenshot.data : '';
        return Buffer.from(encoded, 'base64');
    } finally {
        await active.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
};

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @returns {Promise<T>}
 */
const withTimeout = async (promise, timeoutMs) => {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`render timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
};

/** @type {RenderJob[]} */
const queue = [];
let activeRenders = 0;

const drainQueue = () => {
    while (activeRenders < MAX_CONCURRENCY && queue.length > 0) {
        const job = queue.shift();
        if (job === undefined) break;
        activeRenders += 1;
        Promise.resolve()
            .then(job.run)
            .then(job.resolve, job.reject)
            .finally(() => {
                activeRenders -= 1;
                drainQueue();
            });
    }
};

/**
 * A wedged page (infinite script, never-ending layout) is cleared by killing the browser.
 * @param {string} html
 * @param {RenderOptions} options
 * @returns {Promise<Buffer>}
 */
const renderWithBudget = async (html, options) => {
    try {
        return await withTimeout(renderPage(html, options), RENDER_TIMEOUT_MS);
    } catch (error) {
        if (errorMessage(error).includes('render timed out')) {
            await stopChromium('render timeout');
        }
        throw error;
    }
};

/**
 * @param {string} html
 * @param {RenderOptions} options
 * @returns {Promise<Buffer>}
 */
const enqueueRender = (html, options) =>
    new Promise((resolve, reject) => {
        if (queue.length >= MAX_QUEUE) {
            reject(new HttpError(503, `render queue is full (${MAX_QUEUE})`));
            return;
        }
        queue.push({ run: () => renderWithBudget(html, options), resolve, reject });
        drainQueue();
    });

/**
 * @param {URLSearchParams} searchParams
 * @returns {RenderOptions}
 */
const parseRenderOptions = (searchParams) => {
    const width = Number.parseInt(searchParams.get('width') ?? '600', 10);
    if (!Number.isInteger(width) || width < MIN_WIDTH || width > MAX_WIDTH) {
        throw new HttpError(400, `width must be an integer in [${MIN_WIDTH}, ${MAX_WIDTH}]`);
    }
    const rawScale = searchParams.get('scale') ?? '1';
    if (rawScale !== '1' && rawScale !== String(MAX_SCALE)) {
        throw new HttpError(400, `scale must be 1 or ${MAX_SCALE}`);
    }
    const theme = (searchParams.get('theme') ?? 'light').trim().toLowerCase();
    if (theme !== 'light' && theme !== 'dark') {
        throw new HttpError(400, 'theme must be light or dark');
    }
    return { width, scale: Number.parseInt(rawScale, 10), theme };
};

/**
 * @param {IncomingMessage} request
 * @param {number} limitBytes
 * @returns {Promise<string>}
 */
const readBody = async (request, limitBytes) => {
    // Answer an obviously oversized upload before buffering any of it
    const declaredLength = Number(request.headers['content-length'] ?? Number.NaN);
    if (Number.isFinite(declaredLength) && declaredLength > limitBytes) {
        throw new HttpError(413, `body exceeds ${limitBytes} bytes`);
    }
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += buffer.length;
        if (size > limitBytes) throw new HttpError(413, `body exceeds ${limitBytes} bytes`);
        chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
};

/**
 * @param {ServerResponse} response
 * @param {number} status
 * @param {Record<string, unknown>} payload
 * @returns {void}
 */
const sendJson = (response, status, payload) => {
    const body = JSON.stringify(payload);
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
    });
    response.end(body);
};

/**
 * @param {IncomingMessage} _request
 * @param {ServerResponse} response
 * @returns {Promise<void>}
 */
const handleHealth = async (_request, response) => {
    try {
        const active = await ensureBrowser();
        sendJson(response, 200, {
            ok: true,
            chromium: active.version,
            uptimeMs: Date.now() - startedAt,
            activeRenders,
            queued: queue.length,
        });
    } catch (error) {
        sendJson(response, 503, {
            ok: false,
            error: errorMessage(error),
            chromiumLog: chromiumLog.slice(-5),
        });
    }
};

/**
 * @param {IncomingMessage} request
 * @param {ServerResponse} response
 * @param {URL} url
 * @returns {Promise<void>}
 */
const handleRender = async (request, response, url) => {
    const options = parseRenderOptions(url.searchParams);
    const html = await readBody(request, MAX_HTML_BYTES);
    if (html.trim() === '') throw new HttpError(400, 'body must be a non-empty HTML document');
    const startedRender = Date.now();
    const png = await enqueueRender(html, options);
    if (png.length === 0) throw new Error('chromium returned an empty screenshot');
    console.log(
        `[render] ${options.width}x${options.scale} theme=${options.theme} ` +
            `${Math.ceil(png.length / 1024)}KB in ${Date.now() - startedRender}ms`
    );
    response.writeHead(200, {
        'content-type': 'image/png',
        'content-length': png.length,
        'cache-control': 'no-store',
    });
    response.end(png);
};

/**
 * @param {IncomingMessage} request
 * @param {ServerResponse} response
 * @returns {Promise<void>}
 */
const handleRequest = async (request, response) => {
    try {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (request.method === 'GET' && url.pathname === '/healthz') {
            await handleHealth(request, response);
            return;
        }
        if (request.method === 'POST' && url.pathname === '/render') {
            await handleRender(request, response, url);
            return;
        }
        throw new HttpError(404, 'not found');
    } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;
        if (status >= 500) console.error('[render] failed:', errorMessage(error));
        if (response.headersSent) {
            response.destroy();
            return;
        }
        sendJson(response, status, { error: errorMessage(error) });
        // An oversized body is still streaming in; do not keep the socket alive
        if (status === 413) request.destroy();
    }
};

const server = createServer((request, response) => {
    void handleRequest(request, response);
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`[widget-render] listening on :${PORT} (chromium ${CHROME_PATH}, concurrency ${MAX_CONCURRENCY})`);
    // Warm the browser so the first real render is not a 1.6s cold start
    void ensureBrowser().catch((error) => console.warn('[widget-render] warmup failed:', errorMessage(error)));
});

const shutdown = async () => {
    server.close();
    await stopChromium('shutdown');
    process.exit(0);
};

process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
