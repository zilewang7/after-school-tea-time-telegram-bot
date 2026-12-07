import {
    AUDIT_PANEL_PAGE_SIZE,
    CONVERSATION_PAGE_LIMIT_DEFAULT,
    ISSUE_PAGE_LIMIT_DEFAULT,
} from '../../../src/shared/contracts/common.js';
import { createPublicRequester, createRequester, createTextRequester } from './client';
import type {
    AddendumPreviewRequest,
    AddendumPreviewResponse,
    AuditResponse,
    CancelScheduledTaskResponse,
    ChatActiveRepliesResponse,
    ChatDetailResponse,
    ChatPromptTemplateListResponse,
    ChatScheduledTasksResponse,
    ChatSettingsPatch,
    ChatSettingsResponse,
    ConversationListResponse,
    ConversationTreeResponse,
    ExcludedMessageResponse,
    ExclusionBatchAction,
    ExclusionBatchResponse,
    GlobalSettingsPatch,
    GlobalSettingsResponse,
    HealthResponse,
    IncludedMessageResponse,
    IssueCreateRequest,
    IssueKind,
    IssueListResponse,
    IssuePatch,
    IssueResponse,
    IssueSource,
    IssueStatus,
    LinkSpliceResponse,
    MeResponse,
    ModelCatalogRefreshResponse,
    ModelCatalogResponse,
    ModelView,
    NotepadAuditResponse,
    NotepadEntryResponse,
    NotepadListResponse,
    NotepadUpsertBody,
    PromptTemplateCreateRequest,
    PromptTemplateDeleteResponse,
    PromptTemplateDetailResponse,
    PromptTemplateListResponse,
    PromptTemplatePatch,
    ReplyDetail,
    ScheduleStatusFilter,
    ShareCreateRequest,
    ShareKind,
    ShareLookupResponse,
    ShareResponse,
    ShareRevokeResponse,
    StatsRangeKey,
    StatsResponse,
    StatusResponse,
    WebConfigResponse,
    WebLoginResponse,
} from './types';

export const AUDIT_PAGE_SIZE = AUDIT_PANEL_PAGE_SIZE;
const ISSUE_PAGE_SIZE = ISSUE_PAGE_LIMIT_DEFAULT;
/** Conversations per page, like the server's default */
export const CONVERSATION_PAGE_SIZE = CONVERSATION_PAGE_LIMIT_DEFAULT;

export interface AuditQuery {
    // null = global view (owner only)
    chatId: number | null;
    beforeId: number | null;
}

/** GET /api/issues filters; null leaves a filter out */
export interface IssueListQuery {
    status: IssueStatus | null;
    kind: IssueKind | null;
    source: IssueSource | null;
    chatId: number | null;
    offset: number;
}

/** GET …/model-view query; null leaves the default (the chat's model, the newest user message) */
export interface ModelViewQuery {
    at: number | null;
    asModel: string | null;
}

/** GET /api/shares query: exactly the target a share belongs to; null leaves a field out */
export interface ShareQuery {
    kind: ShareKind;
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
}

export type ExportFormat = 'md' | 'json';

const auditPath = ({ chatId, beforeId }: AuditQuery): string => {
    const params = new URLSearchParams();
    if (chatId !== null) params.set('chatId', String(chatId));
    params.set('limit', String(AUDIT_PAGE_SIZE));
    if (beforeId !== null) params.set('beforeId', String(beforeId));
    return `/api/audit?${params.toString()}`;
};

const issueListPath = ({ status, kind, source, chatId, offset }: IssueListQuery): string => {
    const params = new URLSearchParams();
    if (status !== null) params.set('status', status);
    if (kind !== null) params.set('kind', kind);
    if (source !== null) params.set('source', source);
    if (chatId !== null) params.set('chatId', String(chatId));
    params.set('limit', String(ISSUE_PAGE_SIZE));
    if (offset > 0) params.set('offset', String(offset));
    return `/api/issues?${params.toString()}`;
};

const chatPath = (chatId: number): string => `/api/chats/${chatId}`;

const chatNotepadPath = (
    chatId: number,
    options?: { query?: string; tag?: string }
): string => {
    const params = new URLSearchParams();
    if (options?.query && options.query.trim() !== '') params.set('query', options.query.trim());
    if (options?.tag && options.tag.trim() !== '') params.set('tag', options.tag.trim());
    const qs = params.toString();
    return `${chatPath(chatId)}/notepad${qs === '' ? '' : `?${qs}`}`;
};

const chatNotepadAuditPath = (chatId: number, beforeId: number | null): string => {
    const params = new URLSearchParams();
    params.set('limit', String(AUDIT_PAGE_SIZE));
    if (beforeId !== null) params.set('beforeId', String(beforeId));
    return `${chatPath(chatId)}/notepad/audit?${params.toString()}`;
};

/** The templates one chat may enable (its visibility rules are the server's) */
const chatPromptTemplatesPath = (chatId: number): string => `${chatPath(chatId)}/prompt-templates`;

const promptTemplatePath = (templateId: number): string => `/api/prompt-templates/${templateId}`;

const issueApiPath = (issueId: number): string => `/api/issues/${issueId}`;

const conversationListPath = (chatId: number, before: string | null): string => {
    const params = new URLSearchParams();
    params.set('limit', String(CONVERSATION_PAGE_SIZE));
    if (before !== null) params.set('before', before);
    return `${chatPath(chatId)}/conversations?${params.toString()}`;
};

const conversationPath = (chatId: number, rootId: number): string =>
    `${chatPath(chatId)}/conversations/${rootId}`;

const modelViewPath = (chatId: number, rootId: number, { at, asModel }: ModelViewQuery): string => {
    const params = new URLSearchParams();
    if (at !== null) params.set('at', String(at));
    if (asModel !== null) params.set('asModel', asModel);
    const query = params.toString();
    return `${conversationPath(chatId, rootId)}/model-view${query === '' ? '' : `?${query}`}`;
};

const replyPath = (chatId: number, firstMessageId: number): string =>
    `${chatPath(chatId)}/replies/${firstMessageId}`;

/**
 * One message's exclusion. `rootId` names the conversation the panel was
 * operating in: the in-chat receipt goes on that conversation, because a tree
 * can show messages spliced in from other conversations whose own roots have no
 * receipt.
 */
const exclusionPath = (chatId: number, messageId: number, rootId: number): string => {
    const params = new URLSearchParams({ rootId: String(rootId) });
    return `${chatPath(chatId)}/messages/${messageId}/exclusion?${params.toString()}`;
};

/** The batch endpoint: one write for a whole selection */
const exclusionsPath = (chatId: number): string => `${chatPath(chatId)}/exclusions`;

const exportPath = (chatId: number, rootId: number, format: ExportFormat): string =>
    `${conversationPath(chatId, rootId)}/export?format=${format}`;

const statsPath = (chatId: number | null, range: StatsRangeKey): string => {
    const params = new URLSearchParams();
    if (chatId !== null) params.set('chatId', String(chatId));
    params.set('range', range);
    return `/api/stats?${params.toString()}`;
};

const shareQueryPath = ({ kind, chatId, firstMessageId, rootId, versionId }: ShareQuery): string => {
    const params = new URLSearchParams();
    params.set('kind', kind);
    params.set('chatId', String(chatId));
    if (firstMessageId !== null) params.set('firstMessageId', String(firstMessageId));
    if (rootId !== null) params.set('rootId', String(rootId));
    if (versionId !== null) params.set('versionId', String(versionId));
    return `/api/shares?${params.toString()}`;
};

const shareRevokePath = (token: string): string => `/api/shares/${encodeURIComponent(token)}/revoke`;

export const createApi = (initData: string) => {
    const request = createRequester(initData);
    const requestText = createTextRequester(initData);
    // No initData: `/api/public/web-config` answers before the browser logs in
    const requestPublic = createPublicRequester();
    return {
        getHealth: (signal?: AbortSignal) => request<HealthResponse>({ method: 'GET', path: '/api/health', signal }),
        // Owner only; model catalog with normalized capabilities and reconciliation table
        getModelCatalog: (includeDisabled: boolean, signal?: AbortSignal) =>
            request<ModelCatalogResponse>({
                method: 'GET',
                path: includeDisabled ? '/api/model-catalog?includeDisabled=1' : '/api/model-catalog',
                signal,
            }),
        // Owner only; fetch upstream prices and capabilities and apply directly (or dry-run)
        refreshModelCatalog: (options?: { dryRun?: boolean }) =>
            request<ModelCatalogRefreshResponse>({
                method: 'POST',
                path: '/api/model-catalog/refresh',
                body: options ?? {},
            }),
        getWebConfig: (signal?: AbortSignal) =>
            requestPublic<WebConfigResponse>({ method: 'GET', path: '/api/public/web-config', signal }),
        // The login route creates the credential, so it carries none; the response sets the cookie
        webLogin: (code: string) => request<WebLoginResponse>({ method: 'POST', path: '/api/auth/code', body: { code } }),
        webLogout: () => request<{ ok: boolean }>({ method: 'POST', path: '/api/auth/logout' }),
        getMe: (signal?: AbortSignal) => request<MeResponse>({ method: 'GET', path: '/api/me', signal }),
        getChat: (chatId: number, signal?: AbortSignal) =>
            request<ChatDetailResponse>({ method: 'GET', path: chatPath(chatId), signal }),
        // Prompt templates (prompt-template design P4): panel users' shared addendum templates
        // The management list: the owner sees every template, everyone else their own
        getPromptTemplates: (signal?: AbortSignal) =>
            request<PromptTemplateListResponse>({ method: 'GET', path: '/api/prompt-templates', signal }),
        getPromptTemplate: (templateId: number, signal?: AbortSignal) =>
            request<PromptTemplateDetailResponse>({ method: 'GET', path: promptTemplatePath(templateId), signal }),
        // 201 on success; 400 on a validation error, 409 on a duplicate name
        createPromptTemplate: (input: PromptTemplateCreateRequest) =>
            request<PromptTemplateDetailResponse>({ method: 'POST', path: '/api/prompt-templates', body: input }),
        // Creator or owner only; any subset of the input, at least one key
        patchPromptTemplate: (templateId: number, patch: PromptTemplatePatch) =>
            request<PromptTemplateDetailResponse>({
                method: 'PATCH',
                path: promptTemplatePath(templateId),
                body: patch,
            }),
        // Creator or owner only
        deletePromptTemplate: (templateId: number) =>
            request<PromptTemplateDeleteResponse>({ method: 'DELETE', path: promptTemplatePath(templateId) }),
        patchChatSettings: (chatId: number, patch: ChatSettingsPatch) =>
            request<ChatSettingsResponse>({ method: 'PATCH', path: `${chatPath(chatId)}/settings`, body: patch }),
        getNotepad: (
            chatId: number,
            options?: { query?: string; tag?: string },
            signal?: AbortSignal
        ) =>
            request<NotepadListResponse>({
                method: 'GET',
                path: chatNotepadPath(chatId, options),
                signal,
            }),
        createNotepadEntry: (chatId: number, body: NotepadUpsertBody) =>
            request<NotepadEntryResponse>({
                method: 'POST',
                path: `${chatPath(chatId)}/notepad`,
                body,
            }),
        updateNotepadEntry: (
            chatId: number,
            key: string,
            body: Omit<NotepadUpsertBody, 'key'>
        ) =>
            request<NotepadEntryResponse>({
                method: 'PUT',
                path: `${chatPath(chatId)}/notepad/${encodeURIComponent(key)}`,
                body,
            }),
        deleteNotepadEntry: (chatId: number, key: string) =>
            request<{ deletedKey: string }>({
                method: 'DELETE',
                path: `${chatPath(chatId)}/notepad/${encodeURIComponent(key)}`,
            }),
        clearNotepad: (chatId: number) =>
            request<{ clearedCount: number }>({
                method: 'DELETE',
                path: `${chatPath(chatId)}/notepad`,
            }),
        getNotepadAudit: (chatId: number, beforeId: number | null, signal?: AbortSignal) =>
            request<NotepadAuditResponse>({
                method: 'GET',
                path: chatNotepadAuditPath(chatId, beforeId),
                signal,
            }),
        restoreNotepadAudit: (chatId: number, auditId: number) =>
            request<NotepadEntryResponse>({
                method: 'POST',
                path: `${chatPath(chatId)}/notepad/restore/${auditId}`,
            }),
        // Every key optional: an absent one previews the chat's current value
        previewAddendum: (chatId: number, draft: AddendumPreviewRequest) =>
            request<AddendumPreviewResponse>({
                method: 'POST',
                path: `${chatPath(chatId)}/settings/preview`,
                body: draft,
            }),
        // The templates this chat can enable; enabledInChat and autoMatchesViewerModel are the server's
        getChatPromptTemplates: (chatId: number, signal?: AbortSignal) =>
            request<ChatPromptTemplateListResponse>({ method: 'GET', path: chatPromptTemplatesPath(chatId), signal }),
        getGlobal: (signal?: AbortSignal) =>
            request<GlobalSettingsResponse>({ method: 'GET', path: '/api/global', signal }),
        // Only the keys that changed; the server writes all of them or none
        patchGlobal: (patch: GlobalSettingsPatch) =>
            request<GlobalSettingsResponse>({ method: 'PATCH', path: '/api/global', body: patch }),
        getAudit: (query: AuditQuery, signal?: AbortSignal) =>
            request<AuditResponse>({ method: 'GET', path: auditPath(query), signal }),
        getIssues: (query: IssueListQuery, signal?: AbortSignal) =>
            request<IssueListResponse>({ method: 'GET', path: issueListPath(query), signal }),
        getIssue: (issueId: number, signal?: AbortSignal) =>
            request<IssueResponse>({ method: 'GET', path: issueApiPath(issueId), signal }),
        // 201 on success; 429 with Retry-After past 5 issues per user per hour
        createIssue: (input: IssueCreateRequest) =>
            request<IssueResponse>({ method: 'POST', path: '/api/issues', body: input }),
        // Owner only
        patchIssue: (issueId: number, patch: IssuePatch) =>
            request<IssueResponse>({ method: 'PATCH', path: issueApiPath(issueId), body: patch }),

        // Conversations (phase 2)
        getConversations: (chatId: number, before: string | null, signal?: AbortSignal) =>
            request<ConversationListResponse>({
                method: 'GET',
                path: conversationListPath(chatId, before),
                signal,
            }),
        getConversationTree: (chatId: number, rootId: number, signal?: AbortSignal) =>
            request<ConversationTreeResponse>({
                method: 'GET',
                path: conversationPath(chatId, rootId),
                signal,
            }),
        // The conversation tab's statistics: the tree's whole life, no range picker
        getConversationStats: (chatId: number, rootId: number, signal?: AbortSignal) =>
            request<StatsResponse>({
                method: 'GET',
                path: `${conversationPath(chatId, rootId)}/stats`,
                signal,
            }),
        // Members only; 403 for observers
        getModelView: (chatId: number, rootId: number, query: ModelViewQuery, signal?: AbortSignal) =>
            request<ModelView>({ method: 'GET', path: modelViewPath(chatId, rootId, query), signal }),
        getReply: (chatId: number, firstMessageId: number, signal?: AbortSignal) =>
            request<ReplyDetail>({ method: 'GET', path: replyPath(chatId, firstMessageId), signal }),
        // Members only; idempotent, so a repeat answers 200 too. rootId is the
        // conversation the panel operates in (the receipt's target)
        setExclusion: (chatId: number, messageId: number, excluded: boolean, rootId: number) =>
            excluded
                ? request<ExcludedMessageResponse>({
                      method: 'PUT',
                      path: exclusionPath(chatId, messageId, rootId),
                  })
                : request<IncludedMessageResponse>({
                      method: 'DELETE',
                      path: exclusionPath(chatId, messageId, rootId),
                  }),
        // Members only; 1–100 ids in one transaction, the answer says what each id became
        batchExclusion: (chatId: number, action: ExclusionBatchAction, messageIds: readonly number[], rootId: number) =>
            request<ExclusionBatchResponse>({
                method: 'POST',
                path: exclusionsPath(chatId),
                body: { action, messageIds, rootId },
            }),
        // Members only; 1–20 links, a rootId that is not a root is 404
        spliceConversation: (chatId: number, rootId: number, links: readonly string[]) =>
            request<LinkSpliceResponse>({
                method: 'POST',
                path: `${conversationPath(chatId, rootId)}/links`,
                body: { links },
            }),
        // Members only; the body is the exported file (5 MB cap)
        exportConversation: (chatId: number, rootId: number, format: ExportFormat) =>
            requestText({ method: 'GET', path: exportPath(chatId, rootId, format) }),

        // Statistics and live status (phase 3)
        // chatId null = every chat (owner only)
        getStats: (chatId: number | null, range: StatsRangeKey, signal?: AbortSignal) =>
            request<StatsResponse>({ method: 'GET', path: statsPath(chatId, range), signal }),
        getStatus: (signal?: AbortSignal) =>
            request<StatusResponse>({ method: 'GET', path: '/api/status', signal }),
        getChatActiveReplies: (chatId: number, signal?: AbortSignal) =>
            request<ChatActiveRepliesResponse>({
                method: 'GET',
                path: `${chatPath(chatId)}/active-replies`,
                signal,
            }),

        // Shares (phase 5): public pages for one reply or one conversation
        // Idempotent: an active link for the same target is returned as is
        createShare: (input: ShareCreateRequest) =>
            request<ShareResponse>({ method: 'POST', path: '/api/shares', body: input }),
        getShare: (query: ShareQuery, signal?: AbortSignal) =>
            request<ShareLookupResponse>({ method: 'GET', path: shareQueryPath(query), signal }),
        // The creator or the owner only
        revokeShare: (token: string) =>
            request<ShareRevokeResponse>({ method: 'POST', path: shareRevokePath(token) }),

        // Scheduled tasks (per-chat list & cancel)
        getChatScheduledTasks: (
            chatId: number,
            status: ScheduleStatusFilter = 'active',
            signal?: AbortSignal
        ) =>
            request<ChatScheduledTasksResponse>({
                method: 'GET',
                path: `${chatPath(chatId)}/scheduled-tasks?status=${encodeURIComponent(status)}`,
                signal,
            }),
        cancelChatScheduledTask: (chatId: number, taskId: number) =>
            request<CancelScheduledTaskResponse>({
                method: 'DELETE',
                path: `${chatPath(chatId)}/scheduled-tasks/${taskId}`,
            }),
    };
};

export type PanelApi = ReturnType<typeof createApi>;
