import { isPanelSseTopic, type PanelSseEnvelope, type PanelSseTopic } from '../contracts';
import type { SseEventFrame, SseFrame } from './realtime-types';

const RETRY_DIGITS_PATTERN = /^\d{1,8}$/;
const DEFAULT_SHUTDOWN_RETRY_MS = 3_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export interface SseFrameParser {
    /** Feed a decoded UTF-8 text chunk and emit any completed frames. */
    readonly push: (chunk: string) => SseFrame[];
    /** Flush any pending event buffered before EOF. */
    readonly flush: () => SseFrame[];
}

/**
 * Incremental WHATWG Server-Sent Events parser.
 * Handles chunk splits mid-line, CRLF/LF/CR endings, multi-line `data:`,
 * `event:`, `id:`, `retry:`, and `: ping` comment heartbeats.
 */
export const createSseFrameParser = (): SseFrameParser => {
    let buffer = '';
    let eventName = 'message';
    let dataLines: string[] = [];
    let eventId: string | null = null;
    let retryMs: number | null = null;
    let hasFields = false;

    const resetEvent = (): void => {
        eventName = 'message';
        dataLines = [];
        eventId = null;
        retryMs = null;
        hasFields = false;
    };

    const flushEvent = (out: SseFrame[]): void => {
        if (!hasFields && dataLines.length === 0) return;
        out.push({
            kind: 'event',
            event: eventName === '' ? 'message' : eventName,
            data: dataLines.join('\n'),
            id: eventId,
            retryMs,
        });
        resetEvent();
    };

    const processLine = (rawLine: string, out: SseFrame[]): void => {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (line === '') {
            flushEvent(out);
            return;
        }
        if (line.startsWith(':')) {
            out.push({ kind: 'comment', comment: line.slice(1).trim() });
            return;
        }
        const colonIndex = line.indexOf(':');
        const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
        let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
        if (value.startsWith(' ')) value = value.slice(1);

        if (field === 'event') {
            eventName = value;
            hasFields = true;
        } else if (field === 'data') {
            dataLines.push(value);
            hasFields = true;
        } else if (field === 'id') {
            if (!value.includes('\0')) {
                eventId = value;
                hasFields = true;
            }
        } else if (field === 'retry') {
            if (RETRY_DIGITS_PATTERN.test(value)) {
                retryMs = Number(value);
                hasFields = true;
            }
        }
    };

    return {
        push: (chunk: string): SseFrame[] => {
            const out: SseFrame[] = [];
            buffer += chunk;
            let newlineIndex = buffer.indexOf('\n');
            while (newlineIndex !== -1) {
                const line = buffer.slice(0, newlineIndex);
                buffer = buffer.slice(newlineIndex + 1);
                processLine(line, out);
                newlineIndex = buffer.indexOf('\n');
            }
            return out;
        },
        flush: (): SseFrame[] => {
            const out: SseFrame[] = [];
            if (buffer.length > 0) {
                processLine(buffer, out);
                buffer = '';
            }
            flushEvent(out);
            return out;
        },
    };
};

/** Parse an SSE event frame's JSON data into a typed PanelSseEnvelope, or null if invalid. */
export const parseSseEnvelope = (frame: SseEventFrame): PanelSseEnvelope | null => {
    if (frame.data.trim() === '') return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(frame.data);
    } catch {
        return null;
    }
    if (!isRecord(parsed)) return null;
    const id = typeof parsed['id'] === 'string' ? parsed['id'] : frame.id;
    const topic = parsed['topic'];
    const type = typeof parsed['type'] === 'string' ? parsed['type'] : frame.event;
    const at = parsed['at'];
    const chatId = parsed['chatId'];
    if (
        id === null ||
        id === '' ||
        typeof topic !== 'string' ||
        !isPanelSseTopic(topic) ||
        type === '' ||
        typeof at !== 'string'
    ) {
        return null;
    }
    if (chatId !== null && chatId !== undefined && typeof chatId !== 'number') {
        return null;
    }
    return {
        id,
        topic,
        type,
        at,
        chatId: typeof chatId === 'number' ? chatId : null,
        payload: parsed['payload'],
    };
};

/** Extract `{ retryAfterMs }` from a `server.shutdown` event payload. */
export const parseServerShutdownRetryMs = (data: string, fallbackMs = DEFAULT_SHUTDOWN_RETRY_MS): number => {
    if (data.trim() === '') return fallbackMs;
    try {
        const parsed: unknown = JSON.parse(data);
        if (isRecord(parsed)) {
            const candidate = parsed['retryAfterMs'];
            if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
                return candidate;
            }
        }
    } catch {
        // Ignore malformed payload and fall back to default
    }
    return fallbackMs;
};

/** Topics named by a `sync.required` payload, or null when every subscriber should refresh. */
export const parseSyncRequiredTopics = (data: string): readonly PanelSseTopic[] | null => {
    try {
        const parsed: unknown = JSON.parse(data);
        const topics = isRecord(parsed) ? parsed['topics'] : null;
        if (Array.isArray(topics) && topics.length > 0) {
            return topics.filter((topic): topic is PanelSseTopic => typeof topic === 'string' && isPanelSseTopic(topic));
        }
    } catch {
        // Malformed payload: refresh everything
    }
    return null;
};
