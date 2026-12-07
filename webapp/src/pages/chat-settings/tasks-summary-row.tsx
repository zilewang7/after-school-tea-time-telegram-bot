import { useCallback } from 'react';
import { NavListItem } from '../../components/nav-list-item';
import { useApi } from '../../context/panel-context';
import { useApiQuery } from '../../hooks/use-api-query';
import { chatTasksPath } from '../../routing/paths';

interface TasksSummaryRowProps {
    chatId: number;
}

/** 「定时任务 · N 条待执行 ›」 summary row under ChatSettingsView */
export const TasksSummaryRow = ({ chatId }: TasksSummaryRowProps) => {
    const api = useApi();
    const loadTasks = useCallback(
        (signal: AbortSignal) => api.getChatScheduledTasks(chatId, 'active', signal),
        [api, chatId]
    );
    const query = useApiQuery(loadTasks);

    const label =
        query.state.status === 'success'
            ? `定时任务 · ${query.state.data.activeCount} 条待执行`
            : '定时任务';

    return (
        <section className="section">
            <ul className="list">
                <NavListItem to={chatTasksPath(chatId)} label={label} />
            </ul>
        </section>
    );
};
