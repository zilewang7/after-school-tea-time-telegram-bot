import {
    AUDIT_PANEL_PAGE_SIZE,
    CONVERSATION_PAGE_LIMIT_DEFAULT,
    ISSUE_PAGE_LIMIT_DEFAULT,
    PANEL_CONTRACT_VERSION,
    PANEL_CONTRACT_VERSION_HEADER,
    SHARE_LIST_LIMIT_DEFAULT,
    type AddendumPreviewRequest,
    type AddendumPreviewResponse,
    type AuditResponse,
    type CancelScheduledTaskResponse,
    type CatalogReferenceResponse,
    type ChatActiveRepliesResponse,
    type ChatDetailResponse,
    type ChatMembersResponse,
    type ChatPromptTemplateListResponse,
    type ChatScheduledTasksResponse,
    type ChatSettingsPatch,
    type ChatSettingsResponse,
    type ChatSummary,
    type ConversationListResponse,
    type ConversationTreeResponse,
    type GlobalSettingsPatch,
    type GlobalSettingsResponse,
    type HealthResponse,
    type IssueCreateRequest,
    type IssueListResponse,
    type IssuePatch,
    type IssueResponse,
    type MeResponse,
    type ModelCatalogRefreshResponse,
    type ModelCatalogResponse,
    type NotepadAuditResponse,
    type NotepadListResponse,
    type OpsScheduledTasksResponse,
    type OpsConfigSummaryResponse,
    type OpsDependenciesResponse,
    type OpsStopActiveReplyResponse,
    type OpsWidgetProbeRequest,
    type OpsWidgetProbeResponse,
    type PromptTemplateCreateRequest,
    type PromptTemplateDeleteResponse,
    type PromptTemplateDetailResponse,
    type PromptTemplateListResponse,
    type PromptTemplatePatch,
    type ReplyDetail,
    type ScheduleMode,
    type ScheduleStatusFilter,
    type ScheduledTaskCreateRequest,
    type ScheduledTaskCreateResponse,
    type ScheduledTaskPatchRequest,
    type ScheduledTaskPatchResponse,
    type ScheduledTaskPreviewRequest,
    type ScheduledTaskPreviewResponse,
    type ShareBatchRevokeResponse,
    type ShareListResponse,
    type ShareRevokeResponse,
    type StatsRangeKey,
    type StatsResponse,
    type StatusResponse,
    type WebConfigResponse,
    type WebLoginResponse,
    type WebSessionListResponse,
    type WebSessionRevokeOthersResponse,
    type WebSessionRevokeResponse,
} from '../contracts';
import {
    createAbortedApiError,
    createNetworkApiError,
    parseContractVersionHeader,
    readResponseAsApiError,
} from './api-error';
import type {
    AuditListQuery,
    FetchLike,
    IssueListQuery,
    NotepadListQuery,
    PanelApiClientOptions,
    PanelRequestOptions,
    PanelStreamOptions,
    PatchChatSettingsOptions,
    ShareListQuery,
    TextDownloadResult,
} from './api-types';
import { EtagCache, formatWeakEtagFromIso } from './etag';
import { recordServerDate } from './server-clock';

const UTF8_FILE_NAME_PATTERN = /filename\*=UTF-8''([^;]+)/i;
const PLAIN_FILE_NAME_PATTERN = /filename="?([^";]+)"?/i;

const isAbortFailure = (error: unknown, signal?: AbortSignal): boolean => {
    if (signal?.aborted === true) return true;
    return error instanceof Error && error.name === 'AbortError';
};

const fileNameOf = (header: string | null): string | null => {
    if (header === null) return null;
    const encoded = UTF8_FILE_NAME_PATTERN.exec(header)?.[1];
    if (encoded !== undefined) {
        try {
            return decodeURIComponent(encoded);
        } catch {
            return encoded;
        }
    }
    return PLAIN_FILE_NAME_PATTERN.exec(header)?.[1] ?? null;
};

const normalizeBaseUrl = (baseUrl: string | undefined): string => {
    if (baseUrl === undefined || baseUrl === '') return '';
    return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
};

const buildAuditPath = ({ chatId, beforeId, limit }: AuditListQuery): string => {
    const params = new URLSearchParams();
    if (chatId !== null) params.set('chatId', String(chatId));
    params.set('limit', String(limit ?? AUDIT_PANEL_PAGE_SIZE));
    if (beforeId !== null) params.set('beforeId', String(beforeId));
    return `/api/audit?${params.toString()}`;
};

const buildIssueListPath = (query: IssueListQuery): string => {
    const params = new URLSearchParams();
    if (query.status !== undefined && query.status !== null) params.set('status', query.status);
    if (query.kind !== undefined && query.kind !== null) params.set('kind', query.kind);
    if (query.severity !== undefined && query.severity !== null) params.set('severity', query.severity);
    if (query.source !== undefined && query.source !== null) params.set('source', query.source);
    if (query.chatId !== undefined && query.chatId !== null) params.set('chatId', String(query.chatId));
    const trimmedKeyword = query.q?.trim() ?? '';
    if (trimmedKeyword !== '') params.set('q', trimmedKeyword);
    params.set('limit', String(query.limit ?? ISSUE_PAGE_LIMIT_DEFAULT));
    if (query.offset !== undefined && query.offset > 0) params.set('offset', String(query.offset));
    return `/api/issues?${params.toString()}`;
};

const buildNotepadPath = (chatId: number, query?: NotepadListQuery): string => {
    const params = new URLSearchParams();
    const trimmedQuery = query?.query?.trim() ?? '';
    const trimmedTag = query?.tag?.trim() ?? '';
    if (trimmedQuery !== '') params.set('query', trimmedQuery);
    if (trimmedTag !== '') params.set('tag', trimmedTag);
    const qs = params.toString();
    return `/api/chats/${chatId}/notepad${qs === '' ? '' : `?${qs}`}`;
};

const buildStatsPath = (chatId: number | null, range: StatsRangeKey): string => {
    const params = new URLSearchParams();
    if (chatId !== null) params.set('chatId', String(chatId));
    params.set('range', range);
    return `/api/stats?${params.toString()}`;
};

const buildConversationsPath = (chatId: number, before: string | null): string => {
    const params = new URLSearchParams();
    params.set('limit', String(CONVERSATION_PAGE_LIMIT_DEFAULT));
    if (before !== null) params.set('before', before);
    return `/api/chats/${chatId}/conversations?${params.toString()}`;
};

const buildSharesListPath = (query: ShareListQuery): string => {
    const params = new URLSearchParams();
    params.set('scope', query.scope);
    if (query.chatId !== undefined && query.chatId !== null) params.set('chatId', String(query.chatId));
    if (query.status !== undefined) params.set('status', query.status);
    if (query.kind !== undefined && query.kind !== null) params.set('kind', query.kind);
    if (query.beforeId !== undefined && query.beforeId !== null) params.set('beforeId', String(query.beforeId));
    params.set('limit', String(query.limit ?? SHARE_LIST_LIMIT_DEFAULT));
    return `/api/shares/list?${params.toString()}`;
};

/**
 * Unified typed HTTP client for the v2 Mini App.
 *
 * Security invariants:
 * - Telegram initData is ONLY sent via `X-Init-Data` header, never in URL query strings.
 * - Browser sessions use `credentials: 'same-origin'` (`kob_web` Cookie).
 */
export class PanelApiClient {
    private readonly baseUrl: string;
    private readonly getInitData: () => string | null;
    private readonly fetchImpl: FetchLike;
    private readonly onContractVersion?: (serverVersion: number) => void;
    private readonly onServerDate?: (dateHeader: string) => void;
    private readonly etagCacheEnabled: boolean;
    private readonly etagCache = new EtagCache();
    private lastContractVersion: number | null = null;

    constructor(options: PanelApiClientOptions = {}) {
        this.baseUrl = normalizeBaseUrl(options.baseUrl);
        this.getInitData = options.getInitData ?? (() => null);
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
        this.onContractVersion = options.onContractVersion;
        this.onServerDate = options.onServerDate;
        this.etagCacheEnabled = options.etagCacheEnabled ?? true;
    }

    /** Latest `X-Panel-Contract-Version` reported by the backend, or null if not yet seen. */
    getLastContractVersion(): number | null {
        return this.lastContractVersion;
    }

    /** True once the backend reports a schema version different from `PANEL_CONTRACT_VERSION`. */
    isContractVersionMismatch(): boolean {
        return this.lastContractVersion !== null && this.lastContractVersion !== PANEL_CONTRACT_VERSION;
    }

    clearEtagCache(): void {
        this.etagCache.clear();
    }

    resolveUrl(path: string): string {
        return `${this.baseUrl}${path}`;
    }

    /** Build request headers for authenticated or public calls; initData stays strictly in headers. */
    buildHeaders(options: {
        readonly accept: string;
        readonly hasJsonBody: boolean;
        readonly isPublic?: boolean;
        readonly ifMatch?: string;
        readonly ifNoneMatch?: string;
        readonly extraHeaders?: Readonly<Record<string, string>>;
    }): Record<string, string> {
        const headers: Record<string, string> = {
            ...options.extraHeaders,
            Accept: options.accept,
        };
        if (options.hasJsonBody) {
            headers['Content-Type'] = 'application/json';
        }
        if (options.ifMatch !== undefined && options.ifMatch !== '') {
            headers['If-Match'] = options.ifMatch;
        }
        if (options.ifNoneMatch !== undefined && options.ifNoneMatch !== '') {
            headers['If-None-Match'] = options.ifNoneMatch;
        }
        if (options.isPublic !== true) {
            const initData = this.getInitData()?.trim() ?? '';
            if (initData !== '') {
                headers['X-Init-Data'] = initData;
            }
        }
        return headers;
    }

    private observeResponseHeaders(response: Response): void {
        const dateHeader = response.headers.get('Date');
        if (dateHeader !== null) {
            recordServerDate(dateHeader);
            this.onServerDate?.(dateHeader);
        }
        const contractVersion = parseContractVersionHeader(response.headers.get(PANEL_CONTRACT_VERSION_HEADER));
        if (contractVersion !== null) {
            this.lastContractVersion = contractVersion;
            this.onContractVersion?.(contractVersion);
        }
    }

    private async performFetch(
        path: string,
        init: RequestInit,
        signal?: AbortSignal
    ): Promise<Response> {
        if (signal?.aborted === true) {
            throw createAbortedApiError(signal.reason);
        }
        try {
            return await this.fetchImpl(this.resolveUrl(path), {
                ...init,
                credentials: 'same-origin',
                signal,
            });
        } catch (error) {
            if (isAbortFailure(error, signal)) {
                throw createAbortedApiError(error);
            }
            throw createNetworkApiError(error);
        }
    }

    /** Send a JSON API request and return the parsed response body or throw PanelApiError. */
    async requestJson<T>(options: PanelRequestOptions): Promise<T> {
        const canUseEtag = this.etagCacheEnabled && options.method === 'GET' && options.useEtagCache === true;
        const cached = canUseEtag ? this.etagCache.get(options.path) : undefined;
        const headers = this.buildHeaders({
            accept: 'application/json',
            hasJsonBody: options.body !== undefined,
            isPublic: options.public,
            ifMatch: options.ifMatch,
            ifNoneMatch: cached?.etag,
            extraHeaders: options.headers,
        });

        const response = await this.performFetch(
            options.path,
            {
                method: options.method,
                headers,
                body: options.body === undefined ? undefined : JSON.stringify(options.body),
                cache: 'no-store',
            },
            options.signal
        );
        this.observeResponseHeaders(response);

        if (response.status === 304 && cached !== undefined) {
            const data: T = JSON.parse(cached.rawJson);
            return data;
        }
        if (!response.ok) {
            throw await readResponseAsApiError(response);
        }

        if (canUseEtag) {
            let rawText: string;
            try {
                rawText = await response.text();
            } catch (error) {
                if (isAbortFailure(error, options.signal)) throw createAbortedApiError(error);
                throw createNetworkApiError(error);
            }
            let parsed: T;
            try {
                parsed = JSON.parse(rawText);
            } catch (error) {
                throw createNetworkApiError(error);
            }
            const etag = response.headers.get('ETag');
            if (etag !== null && etag !== '') {
                this.etagCache.set(options.path, etag, rawText);
            }
            return parsed;
        }

        try {
            const data: T = await response.json();
            return data;
        } catch (error) {
            if (isAbortFailure(error, options.signal)) throw createAbortedApiError(error);
            throw createNetworkApiError(error);
        }
    }

    /** Download a text attachment (e.g. conversation export). */
    async requestText(options: PanelRequestOptions): Promise<TextDownloadResult> {
        const headers = this.buildHeaders({
            accept: 'text/markdown, application/json;q=0.9, */*;q=0.8',
            hasJsonBody: options.body !== undefined,
            isPublic: options.public,
            ifMatch: options.ifMatch,
            extraHeaders: options.headers,
        });
        const response = await this.performFetch(
            options.path,
            {
                method: options.method,
                headers,
                body: options.body === undefined ? undefined : JSON.stringify(options.body),
                cache: 'no-store',
            },
            options.signal
        );
        this.observeResponseHeaders(response);
        if (!response.ok) {
            throw await readResponseAsApiError(response);
        }
        try {
            return {
                text: await response.text(),
                fileName: fileNameOf(response.headers.get('Content-Disposition')),
                contentType: response.headers.get('Content-Type'),
            };
        } catch (error) {
            if (isAbortFailure(error, options.signal)) throw createAbortedApiError(error);
            throw createNetworkApiError(error);
        }
    }

    /**
     * Open a streaming SSE response via fetch + ReadableStream.
     * Sends X-Init-Data in headers (never URL query) and supports Last-Event-ID.
     */
    async openEventStream(path: string, options: PanelStreamOptions = {}): Promise<Response> {
        const extraHeaders: Record<string, string> = { ...options.headers };
        if (options.lastEventId !== undefined && options.lastEventId !== null && options.lastEventId !== '') {
            extraHeaders['Last-Event-ID'] = options.lastEventId;
        }
        const headers = this.buildHeaders({
            accept: 'text/event-stream',
            hasJsonBody: false,
            isPublic: false,
            extraHeaders,
        });
        const response = await this.performFetch(
            path,
            {
                method: 'GET',
                headers,
                cache: 'no-store',
            },
            options.signal
        );
        this.observeResponseHeaders(response);
        return response;
    }

    // ---- Core Phase 1 typed endpoint wrappers -----------------------------

    getHealth(signal?: AbortSignal): Promise<HealthResponse> {
        return this.requestJson<HealthResponse>({ method: 'GET', path: '/api/health', signal, public: true });
    }

    getWebConfig(signal?: AbortSignal): Promise<WebConfigResponse> {
        return this.requestJson<WebConfigResponse>({
            method: 'GET',
            path: '/api/public/web-config',
            signal,
            public: true,
        });
    }

    webLogin(code: string, signal?: AbortSignal): Promise<WebLoginResponse> {
        return this.requestJson<WebLoginResponse>({
            method: 'POST',
            path: '/api/auth/code',
            body: { code },
            signal,
            public: true,
        });
    }

    webLogout(signal?: AbortSignal): Promise<{ ok: boolean }> {
        return this.requestJson<{ ok: boolean }>({ method: 'POST', path: '/api/auth/logout', signal });
    }

    getMe(signal?: AbortSignal): Promise<MeResponse> {
        return this.requestJson<MeResponse>({ method: 'GET', path: '/api/me', signal });
    }

    /** Convenience wrapper returning the accessible chat list from GET /api/me. */
    async listChats(signal?: AbortSignal): Promise<ChatSummary[]> {
        const me = await this.getMe(signal);
        return me.chats;
    }

    getStatus(signal?: AbortSignal): Promise<StatusResponse> {
        return this.requestJson<StatusResponse>({ method: 'GET', path: '/api/status', signal });
    }

    getChatActiveReplies(chatId: number, signal?: AbortSignal): Promise<ChatActiveRepliesResponse> {
        return this.requestJson<ChatActiveRepliesResponse>({
            method: 'GET',
            path: `/api/chats/${chatId}/active-replies`,
            signal,
        });
    }

    getChatDetail(chatId: number, signal?: AbortSignal): Promise<ChatDetailResponse> {
        return this.requestJson<ChatDetailResponse>({ method: 'GET', path: `/api/chats/${chatId}`, signal });
    }

    patchChatSettings(
        chatId: number,
        patch: ChatSettingsPatch,
        options: PatchChatSettingsOptions = {}
    ): Promise<ChatSettingsResponse> {
        const derivedIfMatch =
            options.ifMatch ??
            (patch.expectedUpdatedAt !== undefined ? (formatWeakEtagFromIso(patch.expectedUpdatedAt) ?? undefined) : undefined);
        return this.requestJson<ChatSettingsResponse>({
            method: 'PATCH',
            path: `/api/chats/${chatId}/settings`,
            body: patch,
            ifMatch: derivedIfMatch,
            signal: options.signal,
        });
    }

    previewAddendum(
        chatId: number,
        draft: AddendumPreviewRequest,
        signal?: AbortSignal
    ): Promise<AddendumPreviewResponse> {
        return this.requestJson<AddendumPreviewResponse>({
            method: 'POST',
            path: `/api/chats/${chatId}/settings/preview`,
            body: draft,
            signal,
        });
    }

    getGlobalSettings(signal?: AbortSignal): Promise<GlobalSettingsResponse> {
        return this.requestJson<GlobalSettingsResponse>({ method: 'GET', path: '/api/global', signal });
    }

    patchGlobalSettings(patch: GlobalSettingsPatch, signal?: AbortSignal): Promise<GlobalSettingsResponse> {
        return this.requestJson<GlobalSettingsResponse>({
            method: 'PATCH',
            path: '/api/global',
            body: patch,
            signal,
        });
    }

    getAudit(query: AuditListQuery, signal?: AbortSignal): Promise<AuditResponse> {
        return this.requestJson<AuditResponse>({ method: 'GET', path: buildAuditPath(query), signal });
    }

    getModelCatalog(includeDisabled: boolean, signal?: AbortSignal): Promise<ModelCatalogResponse> {
        return this.requestJson<ModelCatalogResponse>({
            method: 'GET',
            path: includeDisabled ? '/api/model-catalog?includeDisabled=1' : '/api/model-catalog',
            signal,
            useEtagCache: true,
        });
    }

    refreshModelCatalog(options: { dryRun?: boolean } = {}, signal?: AbortSignal): Promise<ModelCatalogRefreshResponse> {
        return this.requestJson<ModelCatalogRefreshResponse>({
            method: 'POST',
            path: '/api/model-catalog/refresh',
            body: options,
            signal,
        });
    }

    getStats(chatId: number | null, range: StatsRangeKey, signal?: AbortSignal): Promise<StatsResponse> {
        return this.requestJson<StatsResponse>({
            method: 'GET',
            path: buildStatsPath(chatId, range),
            signal,
            useEtagCache: true,
        });
    }

    getIssues(query: IssueListQuery = {}, signal?: AbortSignal): Promise<IssueListResponse> {
        return this.requestJson<IssueListResponse>({ method: 'GET', path: buildIssueListPath(query), signal });
    }

    getIssue(issueId: number, signal?: AbortSignal): Promise<IssueResponse> {
        return this.requestJson<IssueResponse>({ method: 'GET', path: `/api/issues/${issueId}`, signal });
    }

    createIssue(input: IssueCreateRequest, signal?: AbortSignal): Promise<IssueResponse> {
        return this.requestJson<IssueResponse>({ method: 'POST', path: '/api/issues', body: input, signal });
    }

    patchIssue(issueId: number, patch: IssuePatch, signal?: AbortSignal): Promise<IssueResponse> {
        return this.requestJson<IssueResponse>({
            method: 'PATCH',
            path: `/api/issues/${issueId}`,
            body: patch,
            signal,
        });
    }

    getConversations(chatId: number, before: string | null, signal?: AbortSignal): Promise<ConversationListResponse> {
        return this.requestJson<ConversationListResponse>({
            method: 'GET',
            path: buildConversationsPath(chatId, before),
            signal,
        });
    }

    getConversationTree(chatId: number, rootId: number, signal?: AbortSignal): Promise<ConversationTreeResponse> {
        return this.requestJson<ConversationTreeResponse>({
            method: 'GET',
            path: `/api/chats/${chatId}/conversations/${rootId}`,
            signal,
        });
    }

    getReplyDetail(chatId: number, firstMessageId: number, signal?: AbortSignal): Promise<ReplyDetail> {
        return this.requestJson<ReplyDetail>({
            method: 'GET',
            path: `/api/chats/${chatId}/replies/${firstMessageId}`,
            signal,
        });
    }

    getNotepad(chatId: number, query?: NotepadListQuery, signal?: AbortSignal): Promise<NotepadListResponse> {
        return this.requestJson<NotepadListResponse>({
            method: 'GET',
            path: buildNotepadPath(chatId, query),
            signal,
        });
    }

    getNotepadAudit(chatId: number, beforeId: number | null, signal?: AbortSignal): Promise<NotepadAuditResponse> {
        const params = new URLSearchParams();
        params.set('limit', String(AUDIT_PANEL_PAGE_SIZE));
        if (beforeId !== null) params.set('beforeId', String(beforeId));
        return this.requestJson<NotepadAuditResponse>({
            method: 'GET',
            path: `/api/chats/${chatId}/notepad/audit?${params.toString()}`,
            signal,
        });
    }

    getChatScheduledTasks(
        chatId: number,
        status: ScheduleStatusFilter = 'active',
        signal?: AbortSignal
    ): Promise<ChatScheduledTasksResponse> {
        return this.requestJson<ChatScheduledTasksResponse>({
            method: 'GET',
            path: `/api/chats/${chatId}/scheduled-tasks?status=${encodeURIComponent(status)}`,
            signal,
        });
    }

    createChatScheduledTask(
        chatId: number,
        input: ScheduledTaskCreateRequest,
        signal?: AbortSignal
    ): Promise<ScheduledTaskCreateResponse> {
        return this.requestJson<ScheduledTaskCreateResponse>({
            method: 'POST',
            path: `/api/chats/${chatId}/scheduled-tasks`,
            body: input,
            signal,
        });
    }

    patchChatScheduledTask(
        chatId: number,
        taskId: number,
        patch: ScheduledTaskPatchRequest,
        options: { readonly ifMatch?: string; readonly signal?: AbortSignal } = {}
    ): Promise<ScheduledTaskPatchResponse> {
        const derivedIfMatch =
            options.ifMatch ??
            (patch.expectedUpdatedAt !== undefined
                ? (formatWeakEtagFromIso(patch.expectedUpdatedAt) ?? undefined)
                : undefined);
        return this.requestJson<ScheduledTaskPatchResponse>({
            method: 'PATCH',
            path: `/api/chats/${chatId}/scheduled-tasks/${taskId}`,
            body: patch,
            ifMatch: derivedIfMatch,
            signal: options.signal,
        });
    }

    previewChatScheduledTask(
        chatId: number,
        input: ScheduledTaskPreviewRequest,
        signal?: AbortSignal
    ): Promise<ScheduledTaskPreviewResponse> {
        return this.requestJson<ScheduledTaskPreviewResponse>({
            method: 'POST',
            path: `/api/chats/${chatId}/scheduled-tasks/preview`,
            body: input,
            signal,
        });
    }

    getChatMembers(
        chatId: number,
        query: { readonly q?: string; readonly limit?: number } = {},
        signal?: AbortSignal
    ): Promise<ChatMembersResponse> {
        const params = new URLSearchParams();
        const trimmed = query.q?.trim() ?? '';
        if (trimmed !== '') params.set('q', trimmed);
        if (query.limit !== undefined) params.set('limit', String(query.limit));
        const qs = params.toString();
        return this.requestJson<ChatMembersResponse>({
            method: 'GET',
            path: `/api/chats/${chatId}/members${qs === '' ? '' : `?${qs}`}`,
            signal,
        });
    }

    getOpsScheduledTasks(
        query: {
            readonly status?: ScheduleStatusFilter;
            readonly chatId?: number | null;
            readonly mode?: ScheduleMode | null;
            readonly beforeId?: number | null;
            readonly limit?: number;
        } = {},
        signal?: AbortSignal
    ): Promise<OpsScheduledTasksResponse> {
        const params = new URLSearchParams();
        if (query.status !== undefined) params.set('status', query.status);
        if (query.chatId !== undefined && query.chatId !== null) params.set('chatId', String(query.chatId));
        if (query.mode !== undefined && query.mode !== null) params.set('mode', query.mode);
        if (query.beforeId !== undefined && query.beforeId !== null) params.set('beforeId', String(query.beforeId));
        if (query.limit !== undefined) params.set('limit', String(query.limit));
        const qs = params.toString();
        return this.requestJson<OpsScheduledTasksResponse>({
            method: 'GET',
            path: `/api/ops/tasks${qs === '' ? '' : `?${qs}`}`,
            signal,
        });
    }

    cancelChatScheduledTask(chatId: number, taskId: number, signal?: AbortSignal): Promise<CancelScheduledTaskResponse> {
        return this.requestJson<CancelScheduledTaskResponse>({
            method: 'DELETE',
            path: `/api/chats/${chatId}/scheduled-tasks/${taskId}`,
            signal,
        });
    }

    getPromptTemplates(signal?: AbortSignal): Promise<PromptTemplateListResponse> {
        return this.requestJson<PromptTemplateListResponse>({
            method: 'GET',
            path: '/api/prompt-templates',
            signal,
        });
    }

    getPromptTemplate(templateId: number, signal?: AbortSignal): Promise<PromptTemplateDetailResponse> {
        return this.requestJson<PromptTemplateDetailResponse>({
            method: 'GET',
            path: `/api/prompt-templates/${templateId}`,
            signal,
        });
    }

    createPromptTemplate(
        input: PromptTemplateCreateRequest,
        signal?: AbortSignal
    ): Promise<PromptTemplateDetailResponse> {
        return this.requestJson<PromptTemplateDetailResponse>({
            method: 'POST',
            path: '/api/prompt-templates',
            body: input,
            signal,
        });
    }

    patchPromptTemplate(
        templateId: number,
        patch: PromptTemplatePatch,
        signal?: AbortSignal
    ): Promise<PromptTemplateDetailResponse> {
        return this.requestJson<PromptTemplateDetailResponse>({
            method: 'PATCH',
            path: `/api/prompt-templates/${templateId}`,
            body: patch,
            signal,
        });
    }

    deletePromptTemplate(templateId: number, signal?: AbortSignal): Promise<PromptTemplateDeleteResponse> {
        return this.requestJson<PromptTemplateDeleteResponse>({
            method: 'DELETE',
            path: `/api/prompt-templates/${templateId}`,
            signal,
        });
    }

    getChatPromptTemplates(chatId: number, signal?: AbortSignal): Promise<ChatPromptTemplateListResponse> {
        return this.requestJson<ChatPromptTemplateListResponse>({
            method: 'GET',
            path: `/api/chats/${chatId}/prompt-templates`,
            signal,
        });
    }

    // ---- Batch 2B: Shares Center, Multi-device Web Sessions, Reference Catalog ----

    listShares(query: ShareListQuery, signal?: AbortSignal): Promise<ShareListResponse> {
        return this.requestJson<ShareListResponse>({
            method: 'GET',
            path: buildSharesListPath(query),
            signal,
        });
    }

    revokeShare(token: string, signal?: AbortSignal): Promise<ShareRevokeResponse> {
        return this.requestJson<ShareRevokeResponse>({
            method: 'POST',
            path: `/api/shares/${encodeURIComponent(token)}/revoke`,
            signal,
        });
    }

    batchRevokeShares(tokens: readonly string[], signal?: AbortSignal): Promise<ShareBatchRevokeResponse> {
        return this.requestJson<ShareBatchRevokeResponse>({
            method: 'POST',
            path: '/api/shares/batch-revoke',
            body: { tokens },
            signal,
        });
    }

    getWebSessions(signal?: AbortSignal): Promise<WebSessionListResponse> {
        return this.requestJson<WebSessionListResponse>({
            method: 'GET',
            path: '/api/auth/sessions',
            signal,
        });
    }

    revokeWebSession(sessionId: string, signal?: AbortSignal): Promise<WebSessionRevokeResponse> {
        return this.requestJson<WebSessionRevokeResponse>({
            method: 'DELETE',
            path: `/api/auth/sessions/${encodeURIComponent(sessionId)}`,
            signal,
        });
    }

    revokeOtherWebSessions(signal?: AbortSignal): Promise<WebSessionRevokeOthersResponse> {
        return this.requestJson<WebSessionRevokeOthersResponse>({
            method: 'DELETE',
            path: '/api/auth/sessions/others',
            signal,
        });
    }

    getCatalogReference(signal?: AbortSignal): Promise<CatalogReferenceResponse> {
        return this.requestJson<CatalogReferenceResponse>({
            method: 'GET',
            path: '/api/catalog/reference',
            signal,
        });
    }
    // ---- Batch 2D: Ops Diagnostics & Decision 4A Active Reply Stop ----

    getOpsDependencies(
        options: { readonly refresh?: boolean; readonly signal?: AbortSignal } = {}
    ): Promise<OpsDependenciesResponse> {
        const path = options.refresh === true ? '/api/ops/dependencies?refresh=1' : '/api/ops/dependencies';
        return this.requestJson<OpsDependenciesResponse>({
            method: 'GET',
            path,
            signal: options.signal,
        });
    }

    getOpsConfigSummary(signal?: AbortSignal): Promise<OpsConfigSummaryResponse> {
        return this.requestJson<OpsConfigSummaryResponse>({
            method: 'GET',
            path: '/api/ops/config-summary',
            signal,
        });
    }

    runOpsWidgetProbe(
        input: OpsWidgetProbeRequest = {},
        signal?: AbortSignal
    ): Promise<OpsWidgetProbeResponse> {
        return this.requestJson<OpsWidgetProbeResponse>({
            method: 'POST',
            path: '/api/ops/widget-probe',
            body: input,
            signal,
        });
    }

    stopActiveReply(
        chatId: number,
        firstMessageId: number,
        signal?: AbortSignal
    ): Promise<OpsStopActiveReplyResponse> {
        return this.requestJson<OpsStopActiveReplyResponse>({
            method: 'POST',
            path: `/api/ops/active-replies/${chatId}/${firstMessageId}/stop`,
            signal,
        });
    }
}

export const createPanelApiClient = (options: PanelApiClientOptions = {}): PanelApiClient =>
    new PanelApiClient(options);
