import { describeReadFailure } from '../../api';
import type { AuditEntry, ChatSummary } from '../../api';
import { AuditEntryItem } from '../../components/audit-entry-item';
import { ErrorView, LoadingView } from '../../components/status-views';
import { auditScopeLabel } from '../../format';
import type { CursorListState } from '../../hooks/cursor-list-state';

export type AuditListState = CursorListState<AuditEntry, number | null, number | null>;

interface AuditListProps {
    // null = global view, where each entry also shows its scope
    chatId: number | null;
    state: AuditListState;
    chats: readonly ChatSummary[];
    onLoadMore: () => void;
    onRetry: () => void;
}

export const AuditList = ({ chatId, state, chats, onLoadMore, onRetry }: AuditListProps) => {
    const { data, request, failure } = state;
    if (failure !== null && (data === null || failure.kind === 'first')) {
        return <ErrorView failure={failure.failure} onRetry={onRetry} />;
    }
    if (data === null) return <LoadingView />;

    const loadingMore = request?.kind === 'next';
    if (data.items.length === 0) return <p className="placeholder">还没有设置改动</p>;
    return (
        <>
            <ul className="list">
                {data.items.map((entry) => (
                    <AuditEntryItem
                        key={entry.id}
                        entry={entry}
                        scopeLabel={chatId === null ? auditScopeLabel(entry.scope, chats) : null}
                        showChange
                    />
                ))}
            </ul>
            {failure?.kind === 'next' && (
                <div className="save-failure">
                    <p className="error-text">{describeReadFailure(failure.failure)}</p>
                    <button type="button" className="button secondary" onClick={onRetry}>
                        重试
                    </button>
                </div>
            )}
            {failure === null && data.nextCursor !== null && (
                <button type="button" className="button secondary" disabled={loadingMore} onClick={onLoadMore}>
                    {loadingMore ? '加载中…' : '加载更多'}
                </button>
            )}
        </>
    );
};
