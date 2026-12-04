import { describeReadFailure } from '../../../api';
import { ErrorView, LoadingView } from '../../../components/status-views';
import { IssueRow } from './issue-row';
import type { IssueListState } from './use-issue-list';

interface IssueListViewProps {
    state: IssueListState;
    showChat: boolean;
    isOwner: boolean;
    onLoadMore: () => void;
    onRetry: () => void;
}

/**
 * The rows with 「加载更多」. While new filters load, the old rows stay dimmed
 * instead of a loading flash; a failed first page replaces them with the error.
 */
export const IssueListView = ({ state, showChat, isOwner, onLoadMore, onRetry }: IssueListViewProps) => {
    const { data, request, failure } = state;
    if (failure !== null && (data === null || failure.kind === 'first')) {
        return <ErrorView failure={failure.failure} onRetry={onRetry} />;
    }
    if (data === null) return <LoadingView />;

    const refreshing = request?.kind === 'first';
    const loadingMore = request?.kind === 'next';
    const emptyText = isOwner
        ? data.params.openOnly
            ? '没有未关闭的 issue'
            : '没有 issue'
        : data.params.openOnly
          ? '还没有未处理的反馈'
          : '还没有反馈记录';
    return (
        <div className={refreshing ? 'issue-list refreshing' : 'issue-list'} aria-busy={refreshing}>
            {data.items.length === 0 ? (
                <p className="placeholder">{emptyText}</p>
            ) : (
                <ul className="list">
                    {data.items.map((issue) => (
                        <IssueRow key={issue.id} issue={issue} showChat={showChat} />
                    ))}
                </ul>
            )}
            {failure?.kind === 'next' && (
                <div className="save-failure">
                    <p className="error-text">{describeReadFailure(failure.failure)}</p>
                    <button type="button" className="button secondary" onClick={onRetry}>
                        重试
                    </button>
                </div>
            )}
            {failure === null && !refreshing && data.nextCursor !== null && (
                <button type="button" className="button secondary" disabled={loadingMore} onClick={onLoadMore}>
                    {loadingMore ? '加载中…' : '加载更多'}
                </button>
            )}
        </div>
    );
};
