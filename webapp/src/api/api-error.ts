import { match, P } from 'ts-pattern';
import {
    PANEL_CONTRACT_VERSION_HEADER,
    parsePanelErrorCode,
    parsePanelErrorDetailCode,
    type PanelErrorCode,
    type PanelErrorDetailCode,
} from '../contracts';
import type { PanelApiErrorDetail, PanelApiFailureKind, WriteFailureView } from './api-types';

/** Proxy/origin statuses indicating the bot process is restarting or temporarily unreachable. */
export const UNREACHABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 520, 521, 522, 523, 530]);

const DELAY_SECONDS_PATTERN = /^\d{1,7}$/;
const CONTRACT_VERSION_PATTERN = /^\d{1,6}$/;
const REOPEN_PANEL_MESSAGE = '请关闭面板重新打开';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export interface ParsedPanelErrorBody {
    readonly code: PanelErrorCode | null;
    readonly message: string | null;
    readonly detailCode: string | null;
    readonly knownDetailCode: PanelErrorDetailCode | null;
    readonly currentUpdatedAt: string | null;
}

/** Parse `{ error: { code, message, detailCode?, currentUpdatedAt? } }` defensively without casts. */
export const parsePanelErrorBody = (raw: unknown): ParsedPanelErrorBody | null => {
    if (!isRecord(raw) || !isRecord(raw['error'])) return null;
    const errorObj = raw['error'];
    const rawCode = errorObj['code'];
    const rawMessage = errorObj['message'];
    const rawDetailCode = errorObj['detailCode'];
    const rawCurrentUpdatedAt = errorObj['currentUpdatedAt'];

    const code = typeof rawCode === 'string' ? parsePanelErrorCode(rawCode) : null;
    const message = typeof rawMessage === 'string' && rawMessage !== '' ? rawMessage : null;
    const detailCode = typeof rawDetailCode === 'string' && rawDetailCode !== '' ? rawDetailCode : null;
    const knownDetailCode = detailCode === null ? null : parsePanelErrorDetailCode(detailCode);
    const currentUpdatedAt =
        typeof rawCurrentUpdatedAt === 'string' && rawCurrentUpdatedAt !== '' ? rawCurrentUpdatedAt : null;

    return { code, message, detailCode, knownDetailCode, currentUpdatedAt };
};

export const parseRetryAfterSeconds = (header: string | null): number | null => {
    const value = header?.trim() ?? '';
    return DELAY_SECONDS_PATTERN.test(value) ? Number(value) : null;
};

export const parseContractVersionHeader = (header: string | null): number | null => {
    const value = header?.trim() ?? '';
    return CONTRACT_VERSION_PATTERN.test(value) ? Number(value) : null;
};

const defaultMessageForDetail = (detail: PanelApiErrorDetail): string => {
    if (detail.serverMessage !== null) return detail.serverMessage;
    return match(detail.kind)
        .with('aborted', () => 'Request aborted')
        .with('network', () => 'Network request failed')
        .with('unreachable', () => `Bot unreachable (HTTP ${detail.status ?? 503})`)
        .with('http', () => `Panel API error (HTTP ${detail.status ?? 500})`)
        .exhaustive();
};

/** Normalized error thrown by PanelApiClient for all HTTP, proxy, network, and abort failures. */
export class PanelApiError extends Error {
    readonly kind: PanelApiFailureKind;
    readonly status: number | null;
    readonly code: PanelErrorCode | null;
    readonly detailCode: string | null;
    readonly knownDetailCode: PanelErrorDetailCode | null;
    readonly serverMessage: string | null;
    readonly currentUpdatedAt: string | null;
    readonly retryAfterSeconds: number | null;
    readonly contractVersion: number | null;

    constructor(detail: PanelApiErrorDetail, cause?: unknown) {
        super(defaultMessageForDetail(detail), cause === undefined ? undefined : { cause });
        this.name = 'PanelApiError';
        this.kind = detail.kind;
        this.status = detail.status;
        this.code = detail.code;
        this.detailCode = detail.detailCode;
        this.knownDetailCode = detail.knownDetailCode;
        this.serverMessage = detail.serverMessage;
        this.currentUpdatedAt = detail.currentUpdatedAt;
        this.retryAfterSeconds = detail.retryAfterSeconds;
        this.contractVersion = detail.contractVersion;
    }

    isConflict(): boolean {
        return this.kind === 'http' && (this.status === 409 || this.code === 'conflict');
    }

    isUnauthorized(): boolean {
        return this.kind === 'http' && (this.status === 401 || this.code === 'unauthorized');
    }

    isUnreachable(): boolean {
        return this.kind === 'network' || this.kind === 'unreachable';
    }

    /** True for transient read failures (never true for 4xx client errors or aborts). */
    isRetryableRead(): boolean {
        if (this.kind === 'aborted') return false;
        if (this.kind === 'network' || this.kind === 'unreachable') return true;
        if (this.status === null) return false;
        return this.status >= 500;
    }
}

export const isPanelApiError = (error: unknown): error is PanelApiError => error instanceof PanelApiError;

export const createNetworkApiError = (cause?: unknown): PanelApiError =>
    new PanelApiError(
        {
            kind: 'network',
            status: null,
            code: null,
            detailCode: null,
            knownDetailCode: null,
            serverMessage: null,
            currentUpdatedAt: null,
            retryAfterSeconds: null,
            contractVersion: null,
        },
        cause
    );

export const createAbortedApiError = (cause?: unknown): PanelApiError =>
    new PanelApiError(
        {
            kind: 'aborted',
            status: null,
            code: null,
            detailCode: null,
            knownDetailCode: null,
            serverMessage: null,
            currentUpdatedAt: null,
            retryAfterSeconds: null,
            contractVersion: null,
        },
        cause
    );

export const readResponseAsApiError = async (response: Response): Promise<PanelApiError> => {
    let rawBody: unknown = null;
    try {
        rawBody = await response.json();
    } catch {
        rawBody = null;
    }
    const parsed = parsePanelErrorBody(rawBody);
    const contractVersion = parseContractVersionHeader(response.headers.get(PANEL_CONTRACT_VERSION_HEADER));
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('Retry-After'));
    const kind: PanelApiFailureKind = UNREACHABLE_STATUSES.has(response.status) ? 'unreachable' : 'http';

    return new PanelApiError({
        kind,
        status: response.status,
        code: parsed?.code ?? null,
        detailCode: parsed?.detailCode ?? null,
        knownDetailCode: parsed?.knownDetailCode ?? null,
        serverMessage: parsed?.message ?? null,
        currentUpdatedAt: parsed?.currentUpdatedAt ?? null,
        retryAfterSeconds,
        contractVersion,
    });
};

const httpFallback = (status: number | null, message: string | null): string =>
    message ?? (status === null ? '请求失败' : `出错了（HTTP ${status}）`);

/** User-facing Chinese text for a failed read. */
export const describeReadError = (error: PanelApiError): string =>
    match(error)
        .with({ kind: 'aborted' }, () => '请求已取消')
        .with({ kind: 'network' }, () => 'bot 不可达，请稍后再试')
        .with({ kind: 'unreachable' }, ({ serverMessage }) => serverMessage ?? 'bot 不可达，请稍后再试')
        .with({ kind: 'http', status: 401 }, () => REOPEN_PANEL_MESSAGE)
        .with({ kind: 'http', status: 403 }, ({ serverMessage }) => serverMessage ?? '没有权限查看')
        .with({ kind: 'http', status: 404 }, ({ serverMessage }) => serverMessage ?? '不存在或不可见')
        .with({ kind: 'http', status: 429 }, () => '操作太频繁，请稍后再试')
        .with({ kind: 'http' }, ({ status, serverMessage }) => httpFallback(status, serverMessage))
        .exhaustive();

/** User-facing Chinese text for a failed write (writes are never auto-retried). */
export const describeWriteError = (error: PanelApiError): WriteFailureView =>
    match(error)
        .with({ kind: 'aborted' }, () => ({ message: '操作已取消', suggestRefresh: false }))
        .with({ kind: 'network' }, { kind: 'unreachable', serverMessage: P.nullish }, () => ({
            message: '未确认是否已保存，请刷新后核对',
            suggestRefresh: true,
        }))
        .with({ kind: 'unreachable', serverMessage: P.string }, ({ serverMessage }) => ({
            message: serverMessage,
            suggestRefresh: false,
        }))
        .with({ kind: 'http', status: P.union(504, 524) }, { kind: 'http', code: 'timeout' }, () => ({
            message: '未确认是否已保存，请刷新后核对',
            suggestRefresh: true,
        }))
        .with({ kind: 'http', status: 401 }, () => ({ message: REOPEN_PANEL_MESSAGE, suggestRefresh: false }))
        .with({ kind: 'http', status: 409 }, () => ({
            message: '设置已被他人修改，已刷新最新配置',
            suggestRefresh: true,
        }))
        .with({ kind: 'http', code: 'locked' }, () => ({ message: '设置已被机主锁定', suggestRefresh: true }))
        .with({ kind: 'http', status: 413 }, () => ({ message: '内容太长，未保存', suggestRefresh: false }))
        .with({ kind: 'http', status: 429 }, () => ({ message: '操作太频繁，请稍后再试', suggestRefresh: false }))
        .with({ kind: 'http' }, ({ status, serverMessage }) => ({
            message: httpFallback(status, serverMessage),
            suggestRefresh: false,
        }))
        .exhaustive();
