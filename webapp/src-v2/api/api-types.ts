import type {
    IssueKind,
    IssueSeverity,
    IssueSource,
    IssueStatus,
    PanelErrorCode,
    PanelErrorDetailCode,
    ShareKind,
    ShareListScope,
    ShareStatusFilter,
} from '../contracts';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export type PanelApiFailureKind = 'network' | 'unreachable' | 'http' | 'aborted';

/** Minimal error envelope kept compatible with early v2 stubs. */
export interface ApiErrorEnvelope {
    readonly status: number;
    readonly code: PanelErrorCode;
    readonly message: string;
}

export interface PanelApiErrorDetail {
    readonly kind: PanelApiFailureKind;
    readonly status: number | null;
    readonly code: PanelErrorCode | null;
    readonly detailCode: string | null;
    readonly knownDetailCode: PanelErrorDetailCode | null;
    readonly serverMessage: string | null;
    readonly currentUpdatedAt: string | null;
    readonly retryAfterSeconds: number | null;
    readonly contractVersion: number | null;
}

export interface PanelRequestOptions {
    readonly method: HttpMethod;
    readonly path: string;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
    /** Skip attaching X-Init-Data (used for unauthenticated public routes). */
    readonly public?: boolean;
    /** Optional If-Match header value for optimistic concurrency writes. */
    readonly ifMatch?: string;
    /** Opt-in conditional GET via If-None-Match / 304 Not Modified cache. */
    readonly useEtagCache?: boolean;
    /** Extra headers merged into the outgoing request (never overrides auth policy). */
    readonly headers?: Readonly<Record<string, string>>;
}

export interface PanelStreamOptions {
    readonly signal?: AbortSignal;
    readonly lastEventId?: string | null;
    readonly headers?: Readonly<Record<string, string>>;
}

export interface TextDownloadResult {
    readonly text: string;
    readonly fileName: string | null;
    readonly contentType: string | null;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface PanelApiClientOptions {
    /** Optional base URL prefix (default '' for same-origin relative /api paths). */
    readonly baseUrl?: string;
    /** Pluggable Telegram initData provider; non-empty values are sent only via X-Init-Data header. */
    readonly getInitData?: () => string | null;
    /** Custom fetch implementation for testing or non-browser environments. */
    readonly fetchImpl?: FetchLike;
    /** Called whenever a response carries X-Panel-Contract-Version. */
    readonly onContractVersion?: (serverVersion: number) => void;
    /** Called whenever a response carries a Date header. */
    readonly onServerDate?: (dateHeader: string) => void;
    /** Enable in-memory conditional GET (If-None-Match / 304) caching (default true). */
    readonly etagCacheEnabled?: boolean;
}

export interface AuditListQuery {
    /** null requests the owner-only global audit feed. */
    readonly chatId: number | null;
    readonly beforeId: number | null;
    readonly limit?: number;
}

export interface IssueListQuery {
    readonly status?: IssueStatus | null;
    readonly kind?: IssueKind | null;
    readonly severity?: IssueSeverity | null;
    readonly source?: IssueSource | null;
    readonly chatId?: number | null;
    readonly q?: string | null;
    readonly offset?: number;
    readonly limit?: number;
}

export interface NotepadListQuery {
    readonly query?: string;
    readonly tag?: string;
}

export interface ShareListQuery {
    readonly scope: ShareListScope;
    readonly chatId?: number | null;
    readonly status?: ShareStatusFilter;
    readonly kind?: ShareKind | null;
    readonly beforeId?: number | null;
    readonly limit?: number;
}

export interface PatchChatSettingsOptions {
    readonly signal?: AbortSignal;
    /** Explicit If-Match header; when omitted, auto-derived from patch.expectedUpdatedAt if valid ISO. */
    readonly ifMatch?: string;
}

export interface WriteFailureView {
    readonly message: string;
    readonly suggestRefresh: boolean;
}
