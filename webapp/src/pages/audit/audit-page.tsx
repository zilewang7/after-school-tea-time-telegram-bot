import { useCallback } from 'react';
import type { ApiResult, AuditEntry } from '../../api';
import { useMe } from '../../context/me-context';
import { useApi } from '../../context/panel-context';
import type { CursorListPage } from '../../hooks/cursor-list-state';
import { useCursorList } from '../../hooks/use-cursor-list';
import { AuditList } from './audit-list';

interface AuditPageProps {
    // null = all settings changes (owner only)
    chatId: number | null;
    // Which chat (or "all") the list covers
    subtitle: string;
}

const auditEntryKey = (entry: AuditEntry): number => entry.id;

export const AuditPage = ({ chatId, subtitle }: AuditPageProps) => {
    const api = useApi();
    const { me } = useMe();
    const fetchPage = useCallback(
        async (
            targetChatId: number | null,
            beforeId: number | null,
            signal: AbortSignal
        ): Promise<ApiResult<CursorListPage<AuditEntry, number | null>>> => {
            const result = await api.getAudit({ chatId: targetChatId, beforeId }, signal);
            if (!result.ok) return result;
            return {
                ok: true,
                data: {
                    items: result.data.entries,
                    nextCursor: result.data.nextBeforeId,
                    meta: undefined,
                },
            };
        },
        [api]
    );
    const { state, loadMore, retry } = useCursorList<AuditEntry, number | null, number | null>({
        initialParams: chatId,
        initialCursor: null,
        fetchPage,
        itemKey: auditEntryKey,
    });

    return (
        <>
            <header className="page-header">
                <h1>{chatId === null ? '全部设置改动' : '设置改动'}</h1>
                <p className="hint">{subtitle}</p>
            </header>
            <section className="section">
                <AuditList
                    chatId={chatId}
                    state={state}
                    chats={me.chats}
                    onLoadMore={loadMore}
                    onRetry={retry}
                />
            </section>
        </>
    );
};
