import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
    HISTORY_PANEL_SQL_DEFAULT_LIMIT,
    HISTORY_PANEL_SQL_MAX_LIMIT,
    type HistorySqlResponse,
    type HistorySqlScope,
} from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { Badge, Button, Card, EmptyState } from '../../ui';
import { describeHistorySqlError, runHistorySql } from './history-api';
import {
    errorText,
    fieldGroup,
    fieldLabel,
    hintText,
    sqlControls,
    sqlPanel,
    sqlPresets,
    sqlSelect,
    sqlTable,
    sqlTableWrap,
    sqlTextarea,
} from './history.module.css';

interface SqlPreset {
    readonly label: string;
    readonly sql: string;
}

const SQL_PRESETS: readonly SqlPreset[] = [
    {
        label: '最近 20 条消息',
        sql: 'SELECT id, from_name, t, left(text, 120) AS snippet FROM messages ORDER BY t DESC LIMIT 20',
    },
    {
        label: '活跃发言人 Top 15',
        sql: 'SELECT from_id, max(from_name) AS name, count(*) AS cnt FROM messages GROUP BY from_id ORDER BY cnt DESC LIMIT 15',
    },
    {
        label: '已删除消息 Top 20',
        sql: 'SELECT id, from_name, t, deleted, left(text, 100) AS snippet FROM messages WHERE deleted IS NOT NULL ORDER BY deleted DESC LIMIT 20',
    },
];

const formatCellValue = (value: unknown): string => {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
};

export interface HistorySqlPanelProps {
    readonly chatId: number;
}

/** Owner-only controlled read-only SQL workbench for Luoxu archive views (Decision 3A). */
export const HistorySqlPanel = ({ chatId }: HistorySqlPanelProps) => {
    const api = usePanelApi();
    const host = useHost();

    const [sql, setSql] = useState(SQL_PRESETS[0]?.sql ?? '');
    const [scope, setScope] = useState<HistorySqlScope>('chat');
    const [limit, setLimit] = useState<number>(HISTORY_PANEL_SQL_DEFAULT_LIMIT);
    const [result, setResult] = useState<HistorySqlResponse | null>(null);
    const [failure, setFailure] = useState<string | null>(null);

    useEffect(() => host.lifecycle.holdVerticalSwipeLock(), [host]);

    const sqlMutation = useMutation({
        mutationFn: () => runHistorySql(api, chatId, { sql: sql.trim(), scope, limit }),
        onSuccess: (data) => {
            setResult(data);
            setFailure(null);
            host.ui.haptic.notify('success');
        },
        onError: (error) => {
            setFailure(describeHistorySqlError(error));
            host.ui.haptic.notify('error');
        },
    });

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            if (sql.trim() === '' || sqlMutation.isPending) return;
            host.ui.haptic.impact('medium');
            sqlMutation.mutate();
        },
        [sql, sqlMutation, host]
    );

    const handleSqlChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setSql(event.target.value);
    }, []);

    const handleScopeChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        setScope(event.target.value === 'all' ? 'all' : 'chat');
    }, []);

    const handleLimitChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        const parsed = Number.parseInt(event.target.value, 10);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= HISTORY_PANEL_SQL_MAX_LIMIT) {
            setLimit(parsed);
        }
    }, []);

    return (
        <div className={sqlPanel} aria-label="机主只读 SQL 查询工作台">
            <Card variant="default" padding="md">
                <form className={sqlPanel} onSubmit={handleSubmit}>
                    <div className={sqlControls}>
                        <Badge tone="warning">机主专属 · 受控只读 SQL</Badge>
                        <label>
                            <span className={fieldLabel}>范围 </span>
                            <select
                                className={sqlSelect}
                                aria-label="SQL 查询范围"
                                value={scope}
                                onChange={handleScopeChange}
                            >
                                <option value="chat">仅当前群</option>
                                <option value="all">全部已归档群</option>
                            </select>
                        </label>
                        <label>
                            <span className={fieldLabel}>行数上限 </span>
                            <select
                                className={sqlSelect}
                                aria-label="SQL 返回行数上限"
                                value={String(limit)}
                                onChange={handleLimitChange}
                            >
                                <option value="20">20 行</option>
                                <option value="50">50 行</option>
                                <option value="100">100 行</option>
                                <option value="200">200 行</option>
                            </select>
                        </label>
                    </div>

                    <div className={sqlPresets}>
                        <span className={hintText}>快捷模板：</span>
                        {SQL_PRESETS.map((preset) => (
                            <Button
                                key={preset.label}
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={() => setSql(preset.sql)}
                            >
                                {preset.label}
                            </Button>
                        ))}
                    </div>

                    <div className={fieldGroup}>
                        <label className={fieldLabel} htmlFor="history-sql-input">
                            SQL 语句（只读事务，8s 超时，上限 4000 字）
                        </label>
                        <textarea
                            id="history-sql-input"
                            className={sqlTextarea}
                            value={sql}
                            onChange={handleSqlChange}
                            placeholder="SELECT id, from_name, t, text FROM messages ORDER BY t DESC LIMIT 20"
                            spellCheck={false}
                        />
                    </div>

                    <div className={sqlControls}>
                        <Button
                            variant="primary"
                            size="sm"
                            type="submit"
                            loading={sqlMutation.isPending}
                            disabled={sql.trim() === '' || sqlMutation.isPending}
                        >
                            执行只读查询
                        </Button>
                        <span className={hintText}>独立限流 10 次 / 分钟</span>
                    </div>

                    {failure !== null ? (
                        <p className={errorText} role="alert">
                            {failure}
                        </p>
                    ) : null}
                </form>
            </Card>

            {result !== null ? (
                <Card variant="default" padding="md">
                    <div className={sqlPanel}>
                        <div className={sqlControls}>
                            <Badge tone="success">{result.rows.length} 行</Badge>
                            <span className={hintText}>耗时 {result.elapsedMs} ms</span>
                            {result.truncated ? (
                                <Badge tone="warning">结果已按上限截断</Badge>
                            ) : null}
                        </div>

                        {result.rows.length === 0 ? (
                            <EmptyState title="查询结果为空" />
                        ) : (
                            <div className={sqlTableWrap}>
                                <table className={sqlTable}>
                                    <thead>
                                        <tr>
                                            {result.columns.map((column) => (
                                                <th key={column}>{column}</th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {result.rows.map((row, rowIndex) => (
                                            <tr key={rowIndex}>
                                                {row.map((cell, cellIndex) => (
                                                    <td key={cellIndex}>
                                                        {formatCellValue(cell)}
                                                    </td>
                                                ))}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                </Card>
            ) : null}
        </div>
    );
};
