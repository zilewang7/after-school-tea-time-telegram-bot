/**
 * Scripted Gemini HTTP stubs for the Hub routing tests: a stub answers each
 * request with the next queued responder (or its default), and records what
 * it received.
 */
import type { ServerResponse } from 'node:http';
import { GoogleGenAI } from '@google/genai';
import { startStubServer, type StubServer } from './stub-server.mts';
import type { StreamChunk, UnifiedMessage } from '../../../src/ai/types.js';

export interface StubRequest {
    readonly path: string;
    readonly query: string;
    readonly body: string;
    /** Request headers, names lower-cased as node delivers them */
    readonly headers: Readonly<Record<string, string>>;
}

export type StubResponder = (request: StubRequest, response: ServerResponse) => void;

export interface ScriptedStub {
    readonly server: StubServer;
    readonly received: StubRequest[];
    setQueue: (responders: readonly StubResponder[]) => void;
    setDefault: (responder: StubResponder) => void;
}

export const PIXEL_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

export const jsonEvent = (parts: readonly unknown[], finishReason = 'STOP'): string =>
    JSON.stringify({
        candidates: [{ content: { role: 'model', parts }, finishReason }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
    });

export const sseText = (text: string, headers: Record<string, string> = {}): StubResponder =>
    (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', ...headers });
        res.end(`data: ${jsonEvent([{ text }])}

`);
    };

export const sseParts = (parts: readonly unknown[], finishReason = 'STOP'): StubResponder =>
    (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${jsonEvent(parts, finishReason)}

`);
    };

/**
 * Sends one SSE event per part list, then cuts the connection: a stream that
 * breaks mid-reply. The socket is destroyed, so nothing is left open.
 */
export const sseBreakAfter = (events: ReadonlyArray<readonly unknown[]>): StubResponder =>
    (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const parts of events) {
            res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] })}

`);
        }
        // Let the events reach the client before the cut
        setTimeout(() => res.destroy(), 20);
    };

export const sseEmpty = (): StubResponder =>
    (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('');
    };

export const sseHang = (delayMs: number): StubResponder =>
    (req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const timer = setTimeout(() => {
            if (!res.writableEnded) {
                res.end(`data: ${jsonEvent([{ text: `late:${req.path}` }])}

`);
            }
        }, delayMs);
        res.on('close', () => clearTimeout(timer));
    };

export const httpError = (status: number, message: string, statusText = 'ERROR'): StubResponder =>
    (_req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: status, message, status: statusText } }));
    };

export const startScriptedStub = async (defaultResponder: StubResponder): Promise<ScriptedStub> => {
    const server = await startStubServer();
    const received: StubRequest[] = [];
    let queue: StubResponder[] = [];
    let fallbackResponder = defaultResponder;

    server.handle((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
            const url = new URL(request.url ?? '/', server.url);
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(request.headers)) {
                if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
            }
            const entry: StubRequest = {
                path: url.pathname,
                query: url.search,
                body: Buffer.concat(chunks).toString('utf8'),
                headers,
            };
            received.push(entry);
            const responder = queue.shift() ?? fallbackResponder;
            responder(entry, response);
        });
    });

    return {
        server,
        received,
        setQueue: (responders) => {
            queue = [...responders];
        },
        setDefault: (responder) => {
            fallbackResponder = responder;
        },
    };
};

export const makeHubClient = (stub: ScriptedStub): GoogleGenAI =>
    new GoogleGenAI({
        apiKey: 'offline-hub-key',
        vertexai: false,
        apiVersion: 'v1beta',
        httpOptions: { baseUrl: stub.server.url },
    });

export const makeVertexClient = (stub: ScriptedStub): GoogleGenAI =>
    new GoogleGenAI({
        apiKey: 'offline-vertex-key',
        vertexai: true,
        httpOptions: { baseUrl: stub.server.url },
    });

export const userMessages = (text: string): UnifiedMessage[] => [
    { role: 'user', content: [{ type: 'text', text }] },
];

export const largeMediaMessages = (): UnifiedMessage[] => [
    {
        role: 'user',
        content: [
            { type: 'text', text: 'Analyze this large video.' },
            { type: 'media', fileUri: 'gs://tg-bot-large-files/sample.mp4', mimeType: 'video/mp4' },
        ],
    },
];

export const quietRun = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const orig = { log: console.log, warn: console.warn, error: console.error };
    const noop = (): void => {};
    console.log = noop;
    console.warn = noop;
    console.error = noop;
    try {
        return await fn();
    } finally {
        console.log = orig.log;
        console.warn = orig.warn;
        console.error = orig.error;
    }
};

export const collectText = async (stream: AsyncIterable<StreamChunk>): Promise<{ text: string; chunks: StreamChunk[] }> => {
    const chunks: StreamChunk[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    const text = chunks
        .filter((chunk) => chunk.type === 'text')
        .map((chunk) => chunk.content ?? '')
        .join('');
    return { text, chunks };
};

export const withEnv = async <T,>(
    overrides: Readonly<Record<string, string | undefined>>,
    fn: () => Promise<T>
): Promise<T> => {
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        return await fn();
    } finally {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

