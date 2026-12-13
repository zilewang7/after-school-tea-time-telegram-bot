/**
 * Telegram long-polling state, for GET /api/health and `deploy:check --wait`.
 *
 * The panel answers before polling begins, and grammY's bot.start() settles
 * only when polling ends: it resolves on bot.stop() and rejects when grammY
 * gives up (it rethrows 401 and 409, and retries every other getUpdates
 * error itself). The entry point reports each of those edges here, so a
 * revoked token or a second poller on the same token shows up as `error`
 * instead of a line in the log of a process that looks healthy.
 */
import { GrammyError } from 'grammy';
import type { PollingState } from '../shared/contracts/core/index.js';

export interface PollingStatus {
    readonly state: PollingState;
    /** When the current state began (ISO 8601) */
    readonly since: string;
    /**
     * The class of the last error, e.g. `GrammyError 409` or `HttpError`.
     * Never the message: it can carry a proxy host or the bot token's URL.
     */
    readonly lastErrorClass: string | null;
}

/** An error name worth reporting; anything else (empty, odd characters, very long) reads as `Error` */
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

let current: PollingStatus = { state: 'starting', since: new Date().toISOString(), lastErrorClass: null };

const moveTo = (state: PollingState, at: Date, lastErrorClass: string | null): void => {
    current = { state, since: at.toISOString(), lastErrorClass };
};

/** `GrammyError 409`, `HttpError`, ...: the kind of failure without any of its text */
export const pollingErrorClassOf = (error: unknown): string => {
    if (error instanceof GrammyError) return `GrammyError ${error.error_code}`;
    if (!(error instanceof Error)) return 'NonError';
    return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
};

export const getPollingStatus = (): PollingStatus => current;

/** bot.start() was called: getMe and deleteWebhook come before the first getUpdates */
export const markPollingStarting = (at: Date = new Date()): void => {
    moveTo('starting', at, current.lastErrorClass);
};

/** grammY's onStart: the bot is known and the first getUpdates is about to go out */
export const markPollingRunning = (at: Date = new Date()): void => {
    moveTo('running', at, current.lastErrorClass);
};

/** bot.start() resolved: bot.stop() ended polling */
export const markPollingStopped = (at: Date = new Date()): void => {
    moveTo('stopped', at, current.lastErrorClass);
};

/** bot.start() rejected, or startup failed before polling began; nothing restarts it */
export const markPollingFailed = (error: unknown, at: Date = new Date()): void => {
    moveTo('error', at, pollingErrorClassOf(error));
};
