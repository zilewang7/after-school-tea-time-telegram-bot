import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import type { IssueKind, IssueSeverity, IssueSource, IssueStatus, IssueSummary } from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import {
    ISSUE_KEYWORD_MAX,
    ISSUE_KIND_OPTIONS,
    ISSUE_SEVERITY_OPTIONS,
    ISSUE_SOURCE_OPTIONS,
    ISSUE_STATUS_OPTIONS,
    issueChatTitleOf,
    issueCreatorLabel,
    issueKindLabel,
    issueSeverityLabel,
    issueSeverityTone,
    issueStatusLabel,
    issueStatusTone,
} from './issue-helpers';
import {
    actionLink,
    badgeRow,
    chip,
    chipActive,
    filterLabel,
    filterRow,
    headerActions,
    input,
    issueCard,
    issueCardSelected,
    issueLink,
    issueList,
    issueRowTop,
    loadingBox,
    metaText,
    monoId,
    scopeBadgeChat,
    scopeBadgeGlobal,
    scopeBadgeOwner,
    searchRow,
    secondaryLink,
    select,
    stack,
    statsSummary,
} from './issues.module.css';

const KEYWORD_DEBOUNCE_MS = 300;

export type IssueListScope = 'global' | 'chat' | 'ops';

export interface IssueListPanelProps {
    readonly scope: IssueListScope;
    /** Pinned chatId for chat-scoped lists (/c/:chatId/issues). */
    readonly scopeChatId?: number | null;
    readonly selectedIssueId?: number | null;
    readonly onSelectIssue?: (issueId: number) => void;
    /** Target URL for the "提交反馈" CTA button, or null to hide. */
    readonly newIssueHref?: string | null;
    readonly title?: string;
    readonly subtitle?: string;
}

const useDebouncedKeyword = (raw: string): string => {
    const [debounced, setDebounced] = useState(raw);
    useEffect(() => {
        const timer = window.setTimeout(() => setDebounced(raw), KEYWORD_DEBOUNCE_MS);
        return () => window.clearTimeout(timer);
    }, [raw]);
    return debounced;
};

/**
 * Reusable issue list supporting backend `q` keyword search, `severity`, `status`,
 * `kind`, `source`, and `chatId` filters plus offset pagination.
 * Designed for reuse across Global (/issues), Chat (/c/:chatId/issues), and Ops (/ops/issues).
 */
export const IssueListPanel = ({
    scope,
    scopeChatId = null,
    selectedIssueId = null,
    onSelectIssue,
    newIssueHref = '/issues/new',
    title,
    subtitle,
}: IssueListPanelProps) => {
    const host = useHost();
    const api = usePanelApi();

    const [keywordInput, setKeywordInput] = useState('');
    const [status, setStatus] = useState<IssueStatus | null>('open');
    const [severity, setSeverity] = useState<IssueSeverity | null>(null);
    const [kind, setKind] = useState<IssueKind | null>(null);
    const [source, setSource] = useState<IssueSource | null>(null);
    const [selectedChatId, setSelectedChatId] = useState<number | null>(null);

    const debouncedKeyword = useDebouncedKeyword(keywordInput.trim().slice(0, ISSUE_KEYWORD_MAX));
    const effectiveChatId = scope === 'chat' ? scopeChatId : selectedChatId;

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const queryFilter = useMemo(
        () => ({
            status,
            kind,
            severity,
            source: scope === 'chat' ? null : source,
            chatId: effectiveChatId,
            q: debouncedKeyword === '' ? null : debouncedKeyword,
        }),
        [debouncedKeyword, effectiveChatId, kind, scope, severity, source, status]
    );

    const issuesQuery = useInfiniteQuery({
        queryKey: panelQueryKeys.issues(queryFilter),
        initialPageParam: 0,
        queryFn: ({ pageParam, signal }) =>
            api.getIssues(
                {
                    ...queryFilter,
                    offset: pageParam,
                },
                signal
            ),
        getNextPageParam: (lastPage) => lastPage.nextOffset ?? undefined,
    });

    const items = useMemo<readonly IssueSummary[]>(
        () => issuesQuery.data?.pages.flatMap((page) => page.issues) ?? [],
        [issuesQuery.data?.pages]
    );
    const firstPage = issuesQuery.data?.pages[0];
    const matchedCount = firstPage?.matched ?? 0;
    const stats = firstPage?.stats ?? null;

    const handleKeywordChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setKeywordInput(event.target.value.slice(0, ISSUE_KEYWORD_MAX));
    }, []);

    const handleChatSelectChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        const raw = event.target.value;
        setSelectedChatId(raw === '' ? null : Number(raw));
    }, []);

    const handleResetFilters = useCallback(() => {
        setKeywordInput('');
        setStatus('open');
        setSeverity(null);
        setKind(null);
        setSource(null);
        setSelectedChatId(null);
    }, []);

    const handleRetry = useCallback(() => {
        void issuesQuery.refetch();
    }, [issuesQuery]);

    const handleFetchNext = useCallback(() => {
        void issuesQuery.fetchNextPage();
    }, [issuesQuery]);

    const isOwner = meQuery.data?.isOwner === true;
    const availableChats = useMemo(() => meQuery.data?.chats ?? [], [meQuery.data?.chats]);
    const showChatColumn = scope !== 'chat';
    const resolvedTitle = title ?? (scope === 'chat' ? '本群反馈' : scope === 'ops' ? '全站问题分诊' : '问题反馈');
    const resolvedSubtitle =
        subtitle ??
        (isOwner ? '支持按关键词、严重度、状态、类型与来源筛选全部 issue' : '查看并提交你所在聊天的反馈与问题记录');

    const scopeBadgeClass =
        scope === 'chat' ? scopeBadgeChat : scope === 'ops' ? scopeBadgeOwner : scopeBadgeGlobal;
    const scopeBadgeText = scope === 'chat' ? '群级' : scope === 'ops' ? '仅机主' : '全局';

    return (
        <div className={stack} data-testid={`issue-list-panel-${scope}`}>
            <SectionHeader
                title={resolvedTitle}
                subtitle={resolvedSubtitle}
                action={
                    <div className={headerActions}>
                        <span className={scopeBadgeClass}>{scopeBadgeText}</span>
                        {newIssueHref !== null ? (
                            <Link to={newIssueHref} className={actionLink}>
                                提交反馈
                            </Link>
                        ) : null}
                    </div>
                }
            />

            <Card padding="sm">
                <div className={stack}>
                    <div className={searchRow}>
                        <input
                            type="search"
                            className={input}
                            value={keywordInput}
                            maxLength={ISSUE_KEYWORD_MAX}
                            placeholder="搜索标题、正文、备注或工具名（服务端 q 检索）"
                            aria-label="搜索反馈关键词"
                            onChange={handleKeywordChange}
                        />
                        {keywordInput !== '' ? (
                            <Button variant="ghost" size="sm" onClick={() => setKeywordInput('')}>
                                清空
                            </Button>
                        ) : null}
                    </div>

                    <div className={filterRow} role="group" aria-label="按严重度筛选">
                        <span className={filterLabel}>严重度</span>
                        <button
                            type="button"
                            aria-pressed={severity === null}
                            className={joinClassNames(chip, severity === null && chipActive)}
                            onClick={() => {
                                host.ui.haptic.selection();
                                setSeverity(null);
                            }}
                        >
                            全部
                        </button>
                        {ISSUE_SEVERITY_OPTIONS.map((opt) => (
                            <button
                                key={opt.value}
                                type="button"
                                aria-pressed={severity === opt.value}
                                className={joinClassNames(chip, severity === opt.value && chipActive)}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setSeverity(opt.value);
                                }}
                            >
                                {opt.label}
                            </button>
                        ))}
                    </div>

                    <div className={filterRow} role="group" aria-label="按状态筛选">
                        <span className={filterLabel}>状态</span>
                        <button
                            type="button"
                            aria-pressed={status === null}
                            className={joinClassNames(chip, status === null && chipActive)}
                            onClick={() => {
                                host.ui.haptic.selection();
                                setStatus(null);
                            }}
                        >
                            全部{stats !== null ? ` (${stats.total})` : ''}
                        </button>
                        {ISSUE_STATUS_OPTIONS.map((opt) => (
                            <button
                                key={opt.value}
                                type="button"
                                aria-pressed={status === opt.value}
                                className={joinClassNames(chip, status === opt.value && chipActive)}
                                onClick={() => {
                                    host.ui.haptic.selection();
                                    setStatus(opt.value);
                                }}
                            >
                                {opt.label}
                                {stats !== null ? ` (${stats.byStatus[opt.value]})` : ''}
                            </button>
                        ))}
                    </div>

                    <div className={filterRow}>
                        <span className={filterLabel}>类型</span>
                        <button
                            type="button"
                            aria-pressed={kind === null}
                            className={joinClassNames(chip, kind === null && chipActive)}
                            onClick={() => setKind(null)}
                        >
                            全部
                        </button>
                        {ISSUE_KIND_OPTIONS.map((opt) => (
                            <button
                                key={opt.value}
                                type="button"
                                aria-pressed={kind === opt.value}
                                className={joinClassNames(chip, kind === opt.value && chipActive)}
                                onClick={() => setKind(opt.value)}
                            >
                                {opt.label}
                            </button>
                        ))}

                        {scope !== 'chat' ? (
                            <>
                                <span className={filterLabel}>来源</span>
                                <select
                                    aria-label="按来源筛选"
                                    className={select}
                                    value={source ?? ''}
                                    onChange={(event) => {
                                        const val = event.target.value;
                                        setSource(val === 'model' || val === 'user' ? val : null);
                                    }}
                                >
                                    <option value="">全部来源</option>
                                    {ISSUE_SOURCE_OPTIONS.map((opt) => (
                                        <option key={opt.value} value={opt.value}>
                                            {opt.label}
                                        </option>
                                    ))}
                                </select>
                            </>
                        ) : null}

                        {scope !== 'chat' && availableChats.length > 0 ? (
                            <select
                                aria-label="按聊天筛选"
                                className={select}
                                value={selectedChatId === null ? '' : String(selectedChatId)}
                                onChange={handleChatSelectChange}
                            >
                                <option value="">全部聊天</option>
                                {availableChats.map((chat) => (
                                    <option key={chat.chatId} value={chat.chatId}>
                                        {chat.title ?? `聊天 ${chat.chatId}`}
                                    </option>
                                ))}
                            </select>
                        ) : null}
                    </div>
                </div>
            </Card>

            {stats !== null ? (
                <div className={statsSummary}>
                    <span>
                        匹配 {matchedCount} 条 · 全部 {stats.total} 条（未处理 {stats.byStatus.open}）
                    </span>
                    {issuesQuery.isFetching && !issuesQuery.isPending ? <span>更新中…</span> : null}
                </div>
            ) : null}

            {issuesQuery.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="sm" label="正在加载反馈列表" />
                    <span>正在加载反馈列表…</span>
                </div>
            ) : issuesQuery.isError ? (
                <ErrorState
                    title="无法加载反馈列表"
                    message={
                        isPanelApiError(issuesQuery.error) ? describeReadError(issuesQuery.error) : '加载反馈列表失败'
                    }
                    onRetry={handleRetry}
                />
            ) : items.length === 0 ? (
                <Card>
                    <EmptyState
                        title="没有符合条件的反馈"
                        description="请调整关键词或筛选条件，或提交一条新的问题反馈。"
                        action={
                            <Button variant="secondary" size="sm" onClick={handleResetFilters}>
                                重置筛选
                            </Button>
                        }
                    />
                </Card>
            ) : (
                <>
                    <ul className={issueList}>
                        {items.map((issue) => {
                            const isSelected = selectedIssueId === issue.id;
                            return (
                                <li
                                    key={issue.id}
                                    className={joinClassNames(issueCard, isSelected && issueCardSelected)}
                                >
                                    <div className={issueRowTop}>
                                        <Link to={`/issues/${issue.id}`} className={issueLink}>
                                            <span className={monoId}>#{issue.id}</span> {issue.title}
                                        </Link>
                                        {onSelectIssue !== undefined ? (
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                onClick={() => onSelectIssue(issue.id)}
                                            >
                                                预览
                                            </Button>
                                        ) : null}
                                    </div>
                                    <div className={badgeRow}>
                                        <Badge tone={issueStatusTone(issue.status)}>
                                            {issueStatusLabel(issue.status)}
                                        </Badge>
                                        <Badge tone="neutral">{issueKindLabel(issue.kind)}</Badge>
                                        {issue.severity !== null ? (
                                            <Badge tone={issueSeverityTone(issue.severity)}>
                                                严重度：{issueSeverityLabel(issue.severity)}
                                            </Badge>
                                        ) : null}
                                        {issue.toolName !== null ? (
                                            <Badge tone="neutral">
                                                <span className={monoId}>{issue.toolName}</span>
                                            </Badge>
                                        ) : null}
                                        {issue.hasNote ? <Badge tone="accent">含处理备注</Badge> : null}
                                    </div>
                                    <p className={metaText}>
                                        {issueCreatorLabel(issue)} · {formatDateTime(issue.createdAt)}
                                        {showChatColumn && issue.chat !== null
                                            ? ` · ${issueChatTitleOf(issue.chat)}`
                                            : ''}
                                    </p>
                                </li>
                            );
                        })}
                    </ul>

                    {issuesQuery.hasNextPage ? (
                        <Button
                            variant="secondary"
                            fullWidth
                            loading={issuesQuery.isFetchingNextPage}
                            onClick={handleFetchNext}
                        >
                            {issuesQuery.isFetchingNextPage ? '加载更多中…' : '加载更多'}
                        </Button>
                    ) : null}
                </>
            )}

            {selectedIssueId !== null ? (
                <div>
                    <Link to={`/issues/${selectedIssueId}`} className={secondaryLink}>
                        在独立页面打开 #{selectedIssueId} ›
                    </Link>
                </div>
            ) : null}
        </div>
    );
};
