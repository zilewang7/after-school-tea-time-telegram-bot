import { useCallback, useMemo } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { match } from 'ts-pattern';
import { describeReadError, isPanelApiError } from '../../api';
import type { NotepadAuditEntryView } from '../../contracts';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatDateTime, isRecord } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import {
    auditDetails,
    auditList,
    auditMeta,
    auditRow,
    auditSummary,
    buttonRow,
    contentBlock,
    hint,
    loadingBox,
    stack,
} from './notepad.module.css';

const initialBeforeId = (): number | null => null;

const auditActionLabel = (key: string): string =>
    match(key)
        .with('notepad_upsert', () => '写入条目')
        .with('notepad_delete', () => '删除条目')
        .with('notepad_clear', () => '清空全部')
        .with('notepad_restore', () => '恢复快照')
        .otherwise(() => key);

const formatSnapshotText = (raw: string | null): string => {
    if (raw === null) return '（无）';
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return raw;
    }
    if (!isRecord(parsed)) return raw;
    const keyVal = parsed['key'];
    const titleVal = parsed['title'];
    if (typeof keyVal === 'string' && typeof titleVal === 'string') {
        const pinned = parsed['pinned'] === true ? ' [置顶]' : '';
        const content = typeof parsed['content'] === 'string' ? `\n${parsed['content']}` : '';
        return `[${keyVal}] ${titleVal}${pinned}${content}`;
    }
    const countVal = parsed['count'];
    if (typeof countVal === 'number') {
        const rawKeys = parsed['keys'];
        const keys = Array.isArray(rawKeys)
            ? rawKeys.filter((item): item is string => typeof item === 'string')
            : [];
        return keys.length > 0 ? `共 ${countVal} 条：${keys.join('、')}` : `共 ${countVal} 条`;
    }
    return raw;
};

export interface NotepadAuditPanelProps {
    readonly chatId: number;
    readonly enabled: boolean;
    readonly writable: boolean;
    readonly restoringAuditId: number | null;
    readonly onRestore: (entry: NotepadAuditEntryView) => void;
}

/**
 * Lazy-loaded notepad audit timeline with `beforeId` cursor pagination (Bug #6 fix).
 * Only issues network requests when `enabled === true`.
 */
export const NotepadAuditPanel = ({
    chatId,
    enabled,
    writable,
    restoringAuditId,
    onRestore,
}: NotepadAuditPanelProps) => {
    const api = usePanelApi();

    const auditQuery = useInfiniteQuery({
        queryKey: panelQueryKeys.chatNotepadAudit(chatId),
        queryFn: ({ pageParam, signal }) => api.getNotepadAudit(chatId, pageParam, signal),
        initialPageParam: initialBeforeId(),
        getNextPageParam: (lastPage) => lastPage.nextBeforeId,
        enabled,
    });

    const entries = useMemo(
        () => auditQuery.data?.pages.flatMap((pageData) => pageData.entries) ?? [],
        [auditQuery.data]
    );

    const handleLoadMore = useCallback(() => {
        if (!auditQuery.hasNextPage || auditQuery.isFetchingNextPage) return;
        void auditQuery.fetchNextPage();
    }, [auditQuery]);

    const handleRetry = useCallback(() => {
        void auditQuery.refetch();
    }, [auditQuery]);

    if (!enabled) return null;

    return (
        <Card variant="default" padding="md">
            <div className={stack}>
                <div className={auditMeta}>
                    <strong>改动记录与快照恢复</strong>
                    <Button
                        variant="ghost"
                        size="sm"
                        loading={auditQuery.isRefetching}
                        onClick={handleRetry}
                    >
                        刷新
                    </Button>
                </div>

                {auditQuery.isPending ? (
                    <div className={loadingBox}>
                        <Spinner size="sm" label="加载小本本审计" />
                        <span>正在加载改动记录…</span>
                    </div>
                ) : auditQuery.isError ? (
                    <ErrorState
                        message={
                            isPanelApiError(auditQuery.error)
                                ? describeReadError(auditQuery.error)
                                : '加载改动记录失败'
                        }
                        onRetry={handleRetry}
                    />
                ) : entries.length === 0 ? (
                    <EmptyState title="暂无改动记录" description="小本本的新增、编辑、删除与清空均会留痕。" />
                ) : (
                    <>
                        <ul className={auditList}>
                            {entries.map((entry) => (
                                <li key={entry.id} className={auditRow}>
                                    <div className={auditMeta}>
                                        <span>
                                            <strong>{entry.actorName}</strong> ·{' '}
                                            <Badge tone="neutral">{auditActionLabel(entry.key)}</Badge>
                                        </span>
                                        <span>{formatDateTime(entry.createdAt)}</span>
                                    </div>

                                    <details className={auditDetails}>
                                        <summary className={auditSummary}>查看改前 / 改后快照</summary>
                                        <div className={stack}>
                                            <p className={hint}>改前</p>
                                            <pre className={contentBlock}>
                                                {formatSnapshotText(entry.oldValue)}
                                            </pre>
                                            <p className={hint}>改后</p>
                                            <pre className={contentBlock}>
                                                {formatSnapshotText(entry.newValue)}
                                            </pre>
                                        </div>
                                    </details>

                                    {writable && entry.restorable ? (
                                        <div className={buttonRow}>
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                loading={restoringAuditId === entry.id}
                                                disabled={restoringAuditId !== null && restoringAuditId !== entry.id}
                                                onClick={() => onRestore(entry)}
                                            >
                                                恢复改前快照
                                            </Button>
                                        </div>
                                    ) : null}
                                </li>
                            ))}
                        </ul>

                        {auditQuery.hasNextPage ? (
                            <div className={buttonRow}>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    loading={auditQuery.isFetchingNextPage}
                                    onClick={handleLoadMore}
                                >
                                    加载更早改动（已加载 {entries.length} 条）
                                </Button>
                            </div>
                        ) : (
                            <p className={hint}>已显示全部 {entries.length} 条改动记录</p>
                        )}
                    </>
                )}
            </div>
        </Card>
    );
};
