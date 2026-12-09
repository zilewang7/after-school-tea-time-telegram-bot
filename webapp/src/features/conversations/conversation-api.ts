import { match } from 'ts-pattern';
import {
    CONVERSATION_PAGE_LIMIT_DEFAULT,
    type ChatActiveRepliesResponse,
    type ConversationListResponse,
    type ConversationTreeResponse,
    type ConversationWorkspaceResponse,
    type ExcludedMessageResponse,
    type ExclusionBatchAction,
    type ExclusionBatchResponse,
    type IncludedMessageResponse,
    type LinkSpliceResponse,
    type ModelView,
    type ReplyDetail,
    type ShareCreateRequest,
    type ShareKind,
    type ShareLookupResponse,
    type ShareResponse,
    type ShareRevokeResponse,
    type StatsResponse,
    type WorkspaceFileDeleteResponse,
    type WorkspaceFilePreviewResponse,
} from '../../contracts';
import {
    describeReadError,
    describeWriteError,
    isPanelApiError,
    type PanelApiClient,
    type TextDownloadResult,
    type WriteFailureView,
} from '../../api';
import { panelQueryKeys } from '../../query';

export type ConversationExportFormat = 'md' | 'json';

export interface ModelViewQuery {
    readonly at: number | null;
    readonly asModel: string | null;
}

export interface ShareQuery {
    readonly kind: ShareKind;
    readonly chatId: number;
    readonly firstMessageId: number | null;
    readonly rootId: number | null;
    readonly versionId: number | null;
}

/** Feature-local query keys extending the shared panelQueryKeys hierarchy. */
export const conversationQueryKeys = {
    list: (chatId: number) => panelQueryKeys.chatConversations(chatId),
    tree: (chatId: number, rootId: number) => panelQueryKeys.conversationTree(chatId, rootId),
    replyDetail: (chatId: number, firstMessageId: number) =>
        panelQueryKeys.replyDetail(chatId, firstMessageId),
    activeReplies: (chatId: number) => panelQueryKeys.chatActiveReplies(chatId),
    stats: (chatId: number, rootId: number) =>
        ['panel', 'chats', chatId, 'conversations', rootId, 'stats'] as const,
    modelView: (chatId: number, rootId: number, query: ModelViewQuery) =>
        ['panel', 'chats', chatId, 'conversations', rootId, 'model-view', query] as const,
    workspace: (chatId: number, rootId: number) =>
        ['panel', 'chats', chatId, 'conversations', rootId, 'workspace'] as const,
    workspaceFile: (chatId: number, rootId: number, path: string) =>
        ['panel', 'chats', chatId, 'conversations', rootId, 'workspace', 'file', path] as const,
    share: (query: ShareQuery) => ['panel', 'shares', query] as const,
} as const;

const buildConversationsPath = (chatId: number, before: string | null): string => {
    const params = new URLSearchParams();
    params.set('limit', String(CONVERSATION_PAGE_LIMIT_DEFAULT));
    if (before !== null) params.set('before', before);
    return `/api/chats/${chatId}/conversations?${params.toString()}`;
};

const buildModelViewPath = (chatId: number, rootId: number, query: ModelViewQuery): string => {
    const params = new URLSearchParams();
    if (query.at !== null) params.set('at', String(query.at));
    if (query.asModel !== null) params.set('asModel', query.asModel);
    const qs = params.toString();
    return `/api/chats/${chatId}/conversations/${rootId}/model-view${qs === '' ? '' : `?${qs}`}`;
};

const buildShareQueryPath = (query: ShareQuery): string => {
    const params = new URLSearchParams();
    params.set('kind', query.kind);
    params.set('chatId', String(query.chatId));
    if (query.firstMessageId !== null) params.set('firstMessageId', String(query.firstMessageId));
    if (query.rootId !== null) params.set('rootId', String(query.rootId));
    if (query.versionId !== null) params.set('versionId', String(query.versionId));
    return `/api/shares?${params.toString()}`;
};

export const fetchConversationsPage = (
    api: PanelApiClient,
    chatId: number,
    before: string | null,
    signal?: AbortSignal
): Promise<ConversationListResponse> =>
    api.requestJson<ConversationListResponse>({
        method: 'GET',
        path: buildConversationsPath(chatId, before),
        signal,
    });

export const fetchConversationTree = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    signal?: AbortSignal
): Promise<ConversationTreeResponse> => api.getConversationTree(chatId, rootId, signal);

export const fetchReplyDetail = (
    api: PanelApiClient,
    chatId: number,
    firstMessageId: number,
    signal?: AbortSignal
): Promise<ReplyDetail> => api.getReplyDetail(chatId, firstMessageId, signal);

export const fetchChatActiveReplies = (
    api: PanelApiClient,
    chatId: number,
    signal?: AbortSignal
): Promise<ChatActiveRepliesResponse> => api.getChatActiveReplies(chatId, signal);

export const fetchConversationStats = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    signal?: AbortSignal
): Promise<StatsResponse> =>
    api.requestJson<StatsResponse>({
        method: 'GET',
        path: `/api/chats/${chatId}/conversations/${rootId}/stats`,
        signal,
    });

export const fetchModelView = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    query: ModelViewQuery,
    signal?: AbortSignal
): Promise<ModelView> =>
    api.requestJson<ModelView>({
        method: 'GET',
        path: buildModelViewPath(chatId, rootId, query),
        signal,
    });

export const setMessageExclusion = (
    api: PanelApiClient,
    chatId: number,
    messageId: number,
    excluded: boolean,
    rootId: number,
    signal?: AbortSignal
): Promise<ExcludedMessageResponse | IncludedMessageResponse> => {
    const params = new URLSearchParams({ rootId: String(rootId) });
    const path = `/api/chats/${chatId}/messages/${messageId}/exclusion?${params.toString()}`;
    return excluded
        ? api.requestJson<ExcludedMessageResponse>({ method: 'PUT', path, signal })
        : api.requestJson<IncludedMessageResponse>({ method: 'DELETE', path, signal });
};

export const batchMessageExclusion = (
    api: PanelApiClient,
    chatId: number,
    action: ExclusionBatchAction,
    messageIds: readonly number[],
    rootId: number,
    signal?: AbortSignal
): Promise<ExclusionBatchResponse> =>
    api.requestJson<ExclusionBatchResponse>({
        method: 'POST',
        path: `/api/chats/${chatId}/exclusions`,
        body: { action, messageIds, rootId },
        signal,
    });

export const spliceConversationLinks = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    links: readonly string[],
    signal?: AbortSignal
): Promise<LinkSpliceResponse> =>
    api.requestJson<LinkSpliceResponse>({
        method: 'POST',
        path: `/api/chats/${chatId}/conversations/${rootId}/links`,
        body: { links },
        signal,
    });

export const exportConversationFile = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    format: ConversationExportFormat,
    signal?: AbortSignal
): Promise<TextDownloadResult> =>
    api.requestText({
        method: 'GET',
        path: `/api/chats/${chatId}/conversations/${rootId}/export?format=${format}`,
        signal,
    });

export const fetchShareLink = (
    api: PanelApiClient,
    query: ShareQuery,
    signal?: AbortSignal
): Promise<ShareLookupResponse> =>
    api.requestJson<ShareLookupResponse>({
        method: 'GET',
        path: buildShareQueryPath(query),
        signal,
    });

export const createShareLink = (
    api: PanelApiClient,
    input: ShareCreateRequest,
    signal?: AbortSignal
): Promise<ShareResponse> =>
    api.requestJson<ShareResponse>({
        method: 'POST',
        path: '/api/shares',
        body: input,
        signal,
    });

export const revokeShareLink = (
    api: PanelApiClient,
    token: string,
    signal?: AbortSignal
): Promise<ShareRevokeResponse> =>
    api.requestJson<ShareRevokeResponse>({
        method: 'POST',
        path: `/api/shares/${encodeURIComponent(token)}/revoke`,
        signal,
    });

export const fetchConversationWorkspace = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    signal?: AbortSignal
): Promise<ConversationWorkspaceResponse> =>
    api.requestJson<ConversationWorkspaceResponse>({
        method: 'GET',
        path: `/api/chats/${chatId}/conversations/${rootId}/workspace`,
        signal,
    });

export const fetchWorkspaceFilePreview = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    path: string,
    signal?: AbortSignal
): Promise<WorkspaceFilePreviewResponse> => {
    const params = new URLSearchParams({ path });
    return api.requestJson<WorkspaceFilePreviewResponse>({
        method: 'GET',
        path: `/api/chats/${chatId}/conversations/${rootId}/workspace/file?${params.toString()}`,
        signal,
    });
};

export const deleteConversationWorkspaceFile = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    path: string,
    signal?: AbortSignal
): Promise<WorkspaceFileDeleteResponse> => {
    const params = new URLSearchParams({ path });
    return api.requestJson<WorkspaceFileDeleteResponse>({
        method: 'DELETE',
        path: `/api/chats/${chatId}/conversations/${rootId}/workspace/file?${params.toString()}`,
        signal,
    });
};

export const describeReadFailureMessage = (error: unknown): string => {
    if (isPanelApiError(error)) return describeReadError(error);
    if (error instanceof Error && error.message !== '') return error.message;
    return '加载失败，请稍后重试';
};

export const describeWriteFailureMessage = (error: unknown): WriteFailureView => {
    if (isPanelApiError(error)) return describeWriteError(error);
    if (error instanceof Error && error.message !== '') {
        return { message: error.message, suggestRefresh: false };
    }
    return { message: '操作失败，请稍后重试', suggestRefresh: false };
};

export const describeExportFailureMessage = (error: unknown): string => {
    if (isPanelApiError(error) && error.kind === 'http' && error.status === 413) {
        return '对话内容超过 5 MB 导出上限，无法直接导出';
    }
    return describeReadFailureMessage(error);
};

export const describeSpliceFailureMessage = (error: unknown): WriteFailureView => {
    if (isPanelApiError(error) && error.kind === 'http') {
        return match(error.status)
            .with(400, () => ({
                message: error.serverMessage ?? '请检查链接格式（每行一条本聊天的 t.me 链接）',
                suggestRefresh: false,
            }))
            .with(403, () => ({
                message: error.serverMessage ?? '仅本聊天成员可拼接对话',
                suggestRefresh: false,
            }))
            .with(404, () => ({
                message: error.serverMessage ?? '目标会话不存在或已被删除',
                suggestRefresh: true,
            }))
            .otherwise(() => describeWriteError(error));
    }
    return describeWriteFailureMessage(error);
};
