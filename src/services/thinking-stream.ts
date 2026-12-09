/**
 * The live thinking stream of a reply being generated (design §5.2).
 *
 * It starts on the first thinking chunk, before the version id (and therefore the
 * token) exists, which is why the key is the attempt — chat id, first message id
 * and 1-based version id — and not the token. The fast page polls it while the
 * reply runs; the version's stored `thinkingText` takes over once the process has
 * restarted (design §5.3).
 *
 * One instance is the whole process (the panel runs in the bot process); the
 * factory exists so offline cases can drive a deterministic clock and caps.
 */
import { THINKING_MAX_CHARS, THINKING_TRUNCATION_MARK } from '../shared/thinking-limits.js';

/** The live thinking of one attempt (in memory only; design §5.2) */
export interface ThinkingStreamEntry {
    text: string;
    /** The 200k-character cap was hit; `text` ends with the truncation mark */
    truncated: boolean;
    done: boolean;
    /** ms epoch of `finish`; null while generating */
    finishedAt: number | null;
    /** ms epoch of the last append / finish */
    updatedAt: number;
}

/** The full thinking of one reply; the bot stores the same cap on the version */
export const THINKING_STREAM_MAX_LENGTH = THINKING_MAX_CHARS;

/** Appended once when the cap is hit; the page shows it as part of the text */
export { THINKING_TRUNCATION_MARK };

/** Entries are dropped this long after their last append (design: 2 hours) */
const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;

/** Above this many tracked attempts, stale ones are swept on append */
const SWEEP_THRESHOLD = 500;

export interface ThinkingStreamOptions {
    /** Clock in ms (default Date.now) */
    now?: () => number;
    maxLength?: number;
    truncationMark?: string;
    ttlMs?: number;
}

export type ThinkingStreamUpdate =
    | { readonly kind: 'chunk'; readonly offset: number; readonly delta: string; readonly truncated: boolean }
    | { readonly kind: 'done'; readonly offset: number; readonly truncated: boolean };

export type ThinkingStreamListener = (update: ThinkingStreamUpdate) => void;

export interface ThinkingStream {
    /** Keep one thinking chunk of an attempt; no-op once finished or truncated */
    append(key: string, chunk: string): void;
    /** Mark the attempt's thinking as ended (finalize / stop / error all call it) */
    finish(key: string): void;
    /** The entry of one attempt; null once it never existed or expired */
    read(key: string): ThinkingStreamEntry | null;
    /** Subscribe to live chunk and finish notifications for one attempt key */
    subscribe(key: string, listener: ThinkingStreamListener): () => void;
    /** Drop expired entries; returns how many were removed */
    sweep(): number;
    size(): number;
}

const newEntry = (chunk: string, at: number, maxLength: number, truncationMark: string): ThinkingStreamEntry => {
    if (chunk.length <= maxLength) {
        return { text: chunk, truncated: false, done: false, finishedAt: null, updatedAt: at };
    }
    return {
        text: chunk.slice(0, maxLength) + truncationMark,
        truncated: true,
        done: false,
        finishedAt: null,
        updatedAt: at,
    };
};

export const createThinkingStream = (options: ThinkingStreamOptions = {}): ThinkingStream => {
    const clock = options.now ?? Date.now;
    const maxLength = options.maxLength ?? THINKING_STREAM_MAX_LENGTH;
    const truncationMark = options.truncationMark ?? THINKING_TRUNCATION_MARK;
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    const entries = new Map<string, ThinkingStreamEntry>();
    const listenersByKey = new Map<string, Set<ThinkingStreamListener>>();

    const notify = (key: string, update: ThinkingStreamUpdate): void => {
        const listeners = listenersByKey.get(key);
        if (listeners === undefined || listeners.size === 0) return;
        for (const listener of Array.from(listeners)) {
            try {
                listener(update);
            } catch {
                // One bad subscriber never blocks other readers or the reply path
            }
        }
    };

    const subscribe = (key: string, listener: ThinkingStreamListener): (() => void) => {
        const listeners = listenersByKey.get(key) ?? new Set<ThinkingStreamListener>();
        listeners.add(listener);
        listenersByKey.set(key, listeners);
        return () => {
            const set = listenersByKey.get(key);
            if (set === undefined) return;
            set.delete(listener);
            if (set.size === 0) listenersByKey.delete(key);
        };
    };

    const isExpired = (entry: ThinkingStreamEntry, at: number): boolean => at - entry.updatedAt >= ttlMs;

    const sweep = (): number => {
        const at = clock();
        let removed = 0;
        for (const [key, entry] of entries) {
            if (!isExpired(entry, at)) continue;
            entries.delete(key);
            removed += 1;
        }
        return removed;
    };

    const read = (key: string): ThinkingStreamEntry | null => {
        const entry = entries.get(key);
        if (entry === undefined) return null;
        if (isExpired(entry, clock())) {
            entries.delete(key);
            return null;
        }
        return entry;
    };

    const append = (key: string, chunk: string): void => {
        if (chunk === '') return;
        if (entries.size > SWEEP_THRESHOLD) sweep();
        const at = clock();
        const existing = entries.get(key);
        if (existing === undefined) {
            const created = newEntry(chunk, at, maxLength, truncationMark);
            entries.set(key, created);
            notify(key, { kind: 'chunk', offset: 0, delta: created.text, truncated: created.truncated });
            return;
        }
        // The thinking has ended (or was cut): later chunks are not part of it
        if (existing.done || existing.truncated) return;
        const prevLength = existing.text.length;
        const remaining = maxLength - prevLength;
        let delta: string;
        if (chunk.length <= remaining) {
            delta = chunk;
            existing.text += delta;
        } else {
            delta = chunk.slice(0, Math.max(0, remaining)) + truncationMark;
            existing.text += delta;
            existing.truncated = true;
        }
        existing.updatedAt = at;
        notify(key, { kind: 'chunk', offset: prevLength, delta, truncated: existing.truncated });
    };

    const finish = (key: string): void => {
        const at = clock();
        const existing = entries.get(key);
        if (existing === undefined) {
            // A reply that produced no thinking still ends, so the page can say so
            entries.set(key, { text: '', truncated: false, done: true, finishedAt: at, updatedAt: at });
            notify(key, { kind: 'done', offset: 0, truncated: false });
            return;
        }
        existing.done = true;
        existing.finishedAt = at;
        existing.updatedAt = at;
        notify(key, { kind: 'done', offset: existing.text.length, truncated: existing.truncated });
    };

    return { append, finish, read, subscribe, sweep, size: () => entries.size };
};

/** The process-wide stream; the bot appends, the panel routes read */
export const thinkingStream = createThinkingStream();
