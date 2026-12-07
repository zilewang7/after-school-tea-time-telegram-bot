import { useMemo } from 'react';
import type { NotepadSummaryView } from '../../api';
import { NavListItem } from '../../components/nav-list-item';
import { chatNotepadPath } from '../../routing/paths';

interface NotepadSummaryRowProps {
    chatId: number;
    summary: NotepadSummaryView;
}

/** 「小本本 · N/M 条 … ›」, opening the per-chat notepad governance page */
export const NotepadSummaryRow = ({ chatId, summary }: NotepadSummaryRowProps) => {
    const label = useMemo(() => {
        const parts = [`${summary.count}/${summary.maxEntries} 条`];
        if (summary.pinnedCount > 0) parts.push(`${summary.pinnedCount} 条置顶`);
        if (summary.readOnly) parts.push('只读');
        else if (!summary.toolEnabled) parts.push('工具未开');
        return `小本本 · ${parts.join(' · ')}`;
    }, [summary]);

    return (
        <section className="section">
            <ul className="list">
                <NavListItem to={chatNotepadPath(chatId)} label={label} />
            </ul>
        </section>
    );
};
