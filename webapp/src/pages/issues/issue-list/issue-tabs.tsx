import { Link } from 'react-router';
import { useChatScope } from '../../../context/chat-scope-context';
import { useMe } from '../../../context/me-context';
import { chatIssueNewPath, ISSUE_NEW_CHAT_PICKER_PATH } from '../../../routing/paths';
import { IssueFilterBar } from './issue-filter-bar';
import { IssueListView } from './issue-list-view';
import { useIssueList } from './use-issue-list';

/** /c/:chatId/issues: this chat's issues, and the way to file one */
export const ChatIssuesTab = () => {
    const { me } = useMe();
    const { chatId } = useChatScope();
    const { state, setFilters, loadMore, retry } = useIssueList(chatId);

    return (
        <section className="section">
            <div className="filter-bar-with-action">
                <IssueFilterBar
                    filters={state.params}
                    stats={state.data?.meta.stats ?? null}
                    chats={null}
                    onChange={setFilters}
                />
                {/* A plain link: the MainButton is reserved for submitting the form */}
                <Link className="link-action" to={chatIssueNewPath(chatId)}>
                    {me.isOwner ? '提 issue' : '提交反馈'}
                </Link>
            </div>
            <IssueListView state={state} showChat={false} isOwner={me.isOwner} onLoadMore={loadMore} onRetry={retry} />
        </section>
    );
};

/** /issues and /ops/issues: every issue this user may see, across chats */
export const HomeIssuesTab = () => {
    const { me } = useMe();
    const { state, setFilters, loadMore, retry } = useIssueList(null);

    return (
        <section className="section">
            <div className="filter-bar-with-action">
                <IssueFilterBar
                    filters={state.params}
                    stats={state.data?.meta.stats ?? null}
                    chats={me.chats}
                    onChange={setFilters}
                />
                {/* The form needs a chat, so this link asks which one first */}
                <Link className="link-action" to={ISSUE_NEW_CHAT_PICKER_PATH}>
                    {me.isOwner ? '提 issue' : '提交反馈'}
                </Link>
            </div>
            <IssueListView state={state} showChat isOwner={me.isOwner} onLoadMore={loadMore} onRetry={retry} />
        </section>
    );
};
