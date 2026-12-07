import { useCallback } from 'react';
import { match } from 'ts-pattern';
import type { NotepadAuditResponse } from '../../api';
import { ErrorView, LoadingView } from '../../components/status-views';
import { auditKeyLabel, formatAuditValue, formatDateTime } from '../../format';
import type { ApiQuery } from '../../hooks/use-api-query';

interface NotepadAuditSectionProps {
    query: ApiQuery<NotepadAuditResponse>;
    writable: boolean;
    restoringId: number | null;
    onRestore: (auditId: number) => void;
}

/** Per-chat notepad change history with one-click snapshot restore */
export const NotepadAuditSection = ({
    query,
    writable,
    restoringId,
    onRestore,
}: NotepadAuditSectionProps) => {
    const handleRestore = useCallback(
        (auditId: number) => {
            onRestore(auditId);
        },
        [onRestore]
    );

    return (
        <section className="section">
            <h2 className="section-title">最近改动与恢复</h2>
            {match(query.state)
                .with({ status: 'loading' }, () => <LoadingView />)
                .with({ status: 'error' }, ({ failure }) => (
                    <ErrorView failure={failure} onRetry={query.reload} />
                ))
                .with({ status: 'success' }, ({ data }) =>
                    data.entries.length === 0 ? (
                        <p className="placeholder">暂无改动记录</p>
                    ) : (
                        <ul className="list">
                            {data.entries.map((entry) => (
                                <li key={entry.id} className="audit-entry">
                                    <p>
                                        {entry.actorName} · {formatDateTime(entry.createdAt)} ·{' '}
                                        {auditKeyLabel(entry.key)}
                                    </p>
                                    <details className="audit-change">
                                        <summary>查看改动</summary>
                                        <p className="hint">改前</p>
                                        <pre className="code-block">
                                            {formatAuditValue(entry.key, entry.oldValue)}
                                        </pre>
                                        <p className="hint">改后</p>
                                        <pre className="code-block">
                                            {formatAuditValue(entry.key, entry.newValue)}
                                        </pre>
                                    </details>
                                    {writable && entry.restorable && (
                                        <button
                                            type="button"
                                            className="button secondary"
                                            disabled={restoringId !== null}
                                            onClick={() => handleRestore(entry.id)}
                                        >
                                            {restoringId === entry.id ? '恢复中…' : '恢复改前快照'}
                                        </button>
                                    )}
                                </li>
                            ))}
                        </ul>
                    )
                )
                .exhaustive()}
        </section>
    );
};
