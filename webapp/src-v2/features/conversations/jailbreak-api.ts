import { match } from 'ts-pattern';
import { describeWriteError, isPanelApiError, type PanelApiClient } from '../../api';
import type {
    ChatJailbreakSessionsResponse,
    DeleteJailbreakSessionResponse,
    UpsertJailbreakSessionRequest,
    UpsertJailbreakSessionResponse,
} from '../../contracts';

export const jailbreakQueryKeys = {
    sessions: (chatId: number) => ['panel', 'chats', chatId, 'jailbreak-sessions'] as const,
} as const;

/** `GET /api/chats/:chatId/jailbreak-sessions` (observers receive `rootExcerpt: null`, `canManage: false`). */
export const fetchJailbreakSessions = (
    api: PanelApiClient,
    chatId: number,
    signal?: AbortSignal
): Promise<ChatJailbreakSessionsResponse> =>
    api.requestJson<ChatJailbreakSessionsResponse>({
        method: 'GET',
        path: `/api/chats/${chatId}/jailbreak-sessions`,
        signal,
    });

/** `PUT /api/chats/:chatId/conversations/:rootId/jailbreak`; `model: null` follows the chat model. */
export const upsertJailbreakSession = (
    api: PanelApiClient,
    chatId: number,
    rootId: number,
    request: UpsertJailbreakSessionRequest
): Promise<UpsertJailbreakSessionResponse> =>
    api.requestJson<UpsertJailbreakSessionResponse>({
        method: 'PUT',
        path: `/api/chats/${chatId}/conversations/${rootId}/jailbreak`,
        body: request,
    });

/** `DELETE /api/chats/:chatId/conversations/:rootId/jailbreak`. */
export const deleteJailbreakSession = (
    api: PanelApiClient,
    chatId: number,
    rootId: number
): Promise<DeleteJailbreakSessionResponse> =>
    api.requestJson<DeleteJailbreakSessionResponse>({
        method: 'DELETE',
        path: `/api/chats/${chatId}/conversations/${rootId}/jailbreak`,
    });

/** Chinese failure text for `/jb` writes; `locked` / `forbidden` / `not_found` get domain wording. */
export const describeJailbreakWriteFailure = (error: unknown): string => {
    if (!isPanelApiError(error)) return error instanceof Error ? error.message : '操作失败';
    return match(error.code)
        .with('locked', () => '机主已锁定本群设置，暂时不能修改 /jb')
        .with('forbidden', () => '只有本群成员可以开启或关闭 /jb')
        .with('not_found', () => '策略模板不存在、已停用或无权使用，或这棵树已不存在')
        .with('invalid', () => error.serverMessage ?? '请求内容无效')
        .otherwise(() => describeWriteError(error).message);
};
