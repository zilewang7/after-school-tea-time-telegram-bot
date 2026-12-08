import { useCallback, useMemo, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router';
import { match } from 'ts-pattern';
import { describeReadError, isPanelApiError } from '../../api';
import { AUDIT_PANEL_PAGE_SIZE, type AuditEntry } from '../../contracts';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatDateTime, formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import { auditKeyLabel, chatLabelOf, formatAuditValue, parseChatIdParam } from './chat-config-utils';
import {
    auditActor,
    auditDetails,
    auditDetailsSummary,
    auditHeader,
    auditInlineDiff,
    auditItem,
    auditList,
    auditTime,
    buttonRow,
    chip,
    chipActive,
    chipGroup,
    codeBlock,
    hint,
    loadingBox,
    page,
    stack,
} from './chat-config.module.css';

type AuditCategory = 'all' | 'model' | 'prompt' | 'tools' | 'governance';

const AUDIT_CATEGORY_OPTIONS: readonly { readonly value: AuditCategory; readonly label: string }[] = [
    { value: 'all', label: '全部' },
    { value: 'model', label: '模型与思考' },
    { value: 'prompt', label: '提示词与模板' },
    { value: 'tools', label: '工具开关' },
    { value: 'governance', label: '治理与开关' },
];

const INLINE_DIFF_MAX_CHARS = 40;
const initialBeforeId = (): number | null => null;

const fitsInline = (value: string): boolean => value.length <= INLINE_DIFF_MAX_CHARS && !value.includes('\n');

const matchesAuditCategory = (entry: AuditEntry, category: AuditCategory): boolean =>
    match(category)
        .with('all', () => true)
        .with('model', () => entry.key === 'model' || entry.key === 'thinkingEffort' || entry.key === 'geminiPriority')
        .with(
            'prompt',
            () =>
                entry.key === 'promptAddendum' ||
                entry.key === 'promptTemplateIds' ||
                entry.key === 'promptTemplatesAuto'
        )
        .with('tools', () => entry.key === 'toolOverrides')
        .with(
            'governance',
            () =>
                entry.key === 'paused' ||
                entry.key === 'settingsLocked' ||
                entry.key === 'richReplies' ||
                entry.key === 'notepadReadOnly'
        )
        .exhaustive();

const AuditEntryCard = ({ entry }: { readonly entry: AuditEntry }) => {
    const oldText = useMemo(() => formatAuditValue(entry.key, entry.oldValue), [entry.key, entry.oldValue]);
    const newText = useMemo(() => formatAuditValue(entry.key, entry.newValue), [entry.key, entry.newValue]);
    const inline = fitsInline(oldText) && fitsInline(newText);

    return (
        <li className={auditItem}>
            <div className={auditHeader}>
                <span>
                    <span className={auditActor}>{entry.actorName}</span> · 改了{' '}
                    <Badge tone="neutral">{auditKeyLabel(entry.key)}</Badge>
                </span>
                <span className={auditTime} title={formatDateTime(entry.createdAt)}>
                    {formatDateTime(entry.createdAt)}（{formatRelativeTime(entry.createdAt)}）
                </span>
            </div>

            {inline ? (
                <p className={auditInlineDiff}>
                    {oldText} → {newText}
                </p>
            ) : (
                <details className={auditDetails}>
                    <summary className={auditDetailsSummary}>查看改前 / 改后详情</summary>
                    <div className={stack}>
                        <p className={hint}>改前</p>
                        <pre className={codeBlock}>{oldText}</pre>
                        <p className={hint}>改后</p>
                        <pre className={codeBlock}>{newText}</pre>
                    </div>
                </details>
            )}
        </li>
    );
};

/** Per-chat settings audit log view (/c/:chatId/settings/audit) with beforeId cursor pagination. */
export const ChatAuditPage = () => {
    const { chatId: rawChatId } = useParams();
    const api = usePanelApi();
    const chatId = useMemo(() => parseChatIdParam(rawChatId), [rawChatId]);
    const [category, setCategory] = useState<AuditCategory>('all');

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(chatId ?? 0),
        queryFn: ({ signal }) => api.getChatDetail(chatId ?? 0, signal),
        enabled: chatId !== null,
    });

    const auditQuery = useInfiniteQuery({
        queryKey: panelQueryKeys.audit(chatId ?? 0),
        queryFn: ({ pageParam, signal }) =>
            api.getAudit(
                {
                    chatId: chatId ?? 0,
                    beforeId: pageParam,
                    limit: AUDIT_PANEL_PAGE_SIZE,
                },
                signal
            ),
        initialPageParam: initialBeforeId(),
        getNextPageParam: (lastPage) => lastPage.nextBeforeId,
        enabled: chatId !== null,
    });

    const allEntries = useMemo(
        () => auditQuery.data?.pages.flatMap((pageData) => pageData.entries) ?? [],
        [auditQuery.data]
    );

    const visibleEntries = useMemo(
        () => allEntries.filter((entry) => matchesAuditCategory(entry, category)),
        [allEntries, category]
    );

    const handleRefresh = useCallback(() => {
        void auditQuery.refetch();
    }, [auditQuery]);

    const handleLoadMore = useCallback(() => {
        if (!auditQuery.hasNextPage || auditQuery.isFetchingNextPage) return;
        void auditQuery.fetchNextPage();
    }, [auditQuery]);

    if (chatId === null) {
        return (
            <section className={page} aria-label="设置改动审计">
                <ErrorState title="无效的聊天 ID" message={`无法解析聊天标识：${rawChatId ?? '空'}`} />
            </section>
        );
    }

    const subtitle =
        detailQuery.data !== undefined ? chatLabelOf(detailQuery.data.chat) : `聊天 ${chatId}`;

    return (
        <section className={page} aria-label="设置改动审计">
            <SectionHeader
                title="设置改动审计"
                subtitle={subtitle}
                action={
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={auditQuery.isRefetching}
                        onClick={handleRefresh}
                    >
                        刷新
                    </Button>
                }
            />

            <div className={chipGroup} role="radiogroup" aria-label="按字段分类筛选">
                {AUDIT_CATEGORY_OPTIONS.map((option) => {
                    const active = category === option.value;
                    return (
                        <button
                            key={option.value}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={joinClassNames(chip, active && chipActive)}
                            onClick={() => setCategory(option.value)}
                        >
                            {option.label}
                        </button>
                    );
                })}
            </div>

            {auditQuery.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载审计日志" />
                    <span>正在加载设置改动记录…</span>
                </div>
            ) : auditQuery.isError ? (
                <ErrorState
                    message={
                        isPanelApiError(auditQuery.error)
                            ? describeReadError(auditQuery.error)
                            : '加载设置审计日志失败'
                    }
                    onRetry={handleRefresh}
                />
            ) : visibleEntries.length === 0 ? (
                <EmptyState
                    title={allEntries.length === 0 ? '还没有设置改动记录' : '当前分类下没有匹配记录'}
                    description={
                        allEntries.length === 0
                            ? '每次修改模型、提示词、工具开关或锁定时都会在这里留痕。'
                            : '尝试切换到「全部」或加载更早记录。'
                    }
                />
            ) : (
                <>
                    <ul className={auditList}>
                        {visibleEntries.map((entry) => (
                            <AuditEntryCard key={entry.id} entry={entry} />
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
                                加载更早记录（已加载 {allEntries.length} 条）
                            </Button>
                        </div>
                    ) : (
                        <p className={hint}>已显示全部 {allEntries.length} 条记录</p>
                    )}
                </>
            )}
        </section>
    );
};
