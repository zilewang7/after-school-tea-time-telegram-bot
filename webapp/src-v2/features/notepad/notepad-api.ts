import type { PanelApiClient } from '../../api';
import type { NotepadEntryResponse, NotepadQuotaView, NotepadUpsertBody } from '../../contracts';

export interface NotepadUpdatePayload {
    readonly title: string;
    readonly content: string;
    readonly tags?: readonly string[];
    readonly pinned?: boolean;
    readonly expiresInDays?: number | null;
    readonly expectedVersion?: number;
}

export interface NotepadDeleteResponse {
    readonly deletedKey: string;
    readonly quota: NotepadQuotaView;
}

export interface NotepadClearResponse {
    readonly clearedCount: number;
    readonly quota: NotepadQuotaView;
}

/** POST /api/chats/:chatId/notepad */
export const createNotepadEntry = (
    api: PanelApiClient,
    chatId: number,
    body: NotepadUpsertBody,
    signal?: AbortSignal
): Promise<NotepadEntryResponse> =>
    api.requestJson<NotepadEntryResponse>({
        method: 'POST',
        path: `/api/chats/${chatId}/notepad`,
        body,
        signal,
    });

/** PUT /api/chats/:chatId/notepad/:key */
export const updateNotepadEntry = (
    api: PanelApiClient,
    chatId: number,
    key: string,
    body: NotepadUpdatePayload,
    signal?: AbortSignal
): Promise<NotepadEntryResponse> =>
    api.requestJson<NotepadEntryResponse>({
        method: 'PUT',
        path: `/api/chats/${chatId}/notepad/${encodeURIComponent(key)}`,
        body,
        signal,
    });

/** DELETE /api/chats/:chatId/notepad/:key */
export const deleteNotepadEntry = (
    api: PanelApiClient,
    chatId: number,
    key: string,
    signal?: AbortSignal
): Promise<NotepadDeleteResponse> =>
    api.requestJson<NotepadDeleteResponse>({
        method: 'DELETE',
        path: `/api/chats/${chatId}/notepad/${encodeURIComponent(key)}`,
        signal,
    });

/** DELETE /api/chats/:chatId/notepad */
export const clearNotepadEntries = (
    api: PanelApiClient,
    chatId: number,
    signal?: AbortSignal
): Promise<NotepadClearResponse> =>
    api.requestJson<NotepadClearResponse>({
        method: 'DELETE',
        path: `/api/chats/${chatId}/notepad`,
        signal,
    });

/** POST /api/chats/:chatId/notepad/restore/:auditId */
export const restoreNotepadAudit = (
    api: PanelApiClient,
    chatId: number,
    auditId: number,
    signal?: AbortSignal
): Promise<NotepadEntryResponse> =>
    api.requestJson<NotepadEntryResponse>({
        method: 'POST',
        path: `/api/chats/${chatId}/notepad/restore/${auditId}`,
        signal,
    });
