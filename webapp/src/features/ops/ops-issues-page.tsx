import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import {
    HARNESS_ISSUE_KINDS,
    HARNESS_ISSUE_SEVERITIES,
    HARNESS_ISSUE_SOURCES,
    HARNESS_ISSUE_STATUSES,
    ISSUE_PAGE_LIMIT_DEFAULT,
    type IssueDetail,
    type IssueKind,
    type IssueSeverity,
    type IssueSource,
    type IssueStatus,
    type IssueSummary,
} from '../../contracts';
import { useHost, useHostHaptics } from '../../host';
import { usePanelApi, type IssueQueryKeyFilter } from '../../query';
import { formatRelativeTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import { opsQueryKeys } from './ops-api';
import {
    formatIssueKindLabel,
    formatIssueSeverityLabel,
    formatIssueSourceLabel,
    formatIssueStatusLabel,
    formatOpsChatLabel,
    formatOpsCount,
    issueSeverityTone,
    issueStatusTone,
} from './ops-format';
import { OpsIssueDetailPanel } from './ops-issue-detail-panel';
import { OpsOwnerGuard } from './ops-owner-guard';
import {
    badgeRow,
    chip,
    chipActive,
    chipBar,
    cockpitCrumb,
    cockpitHeader,
    cockpitHeaderActions,
    cockpitHeaderLeft,
    cockpitTitle,
    cockpitTitleRow,
    dimmed,
    filterBar,
    hintText,
    input,
    itemTitle,
    list,
    listItemButton,
    listItemSelected,
    loadingCenter,
    masterDetail,
    monoText,
    rowBetween,
    scopeBadgeOwner,
    select,
    stack,
} from './ops-shared.module.css';

const KEYWORD_DEBOUNCE_MS = 300;

const useDebouncedText = (value: string, delayMs: number): string => {
    const [debounced, setDebounced] = useState(value);
    useEffect(() => {
        const timer = window.setTimeout(() => {
            setDebounced(value);
        }, delayMs);
        return () => {
            window.clearTimeout(timer);
        };
    }, [delayMs, value]);
    return debounced;
};

type SeverityFilter = IssueSeverity | 'all';
type StatusFilter = IssueStatus | 'all';
type SourceFilter = IssueSource | 'all';
type KindFilter = IssueKind | 'all';

const OpsIssuesContent = ({ initialIssueId }: { readonly initialIssueId?: number | null }) => {
    const api = usePanelApi();
    const host = useHost();
    const haptics = useHostHaptics();
    const queryClient = useQueryClient();

    const [keywordInput, setKeywordInput] = useState('');
    const debouncedKeyword = useDebouncedText(keywordInput.trim(), KEYWORD_DEBOUNCE_MS);
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('open');
    const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('all');
    const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
    const [kindFilter, setKindFilter] = useState<KindFilter>('all');
    const [pageLimit, setPageLimit] = useState<number>(ISSUE_PAGE_LIMIT_DEFAULT);
    const [selectedIssueId, setSelectedIssueId] = useState<number | null>(initialIssueId ?? null);

    // Push BackButton interceptor when an issue detail is open on mobile so Back closes detail first
    useEffect(() => {
        if (selectedIssueId === null || !host.env.isMobile) return undefined;
        return host.navigation.pushBackInterceptor(() => {
            setSelectedIssueId(null);
            return true;
        });
    }, [host.env.isMobile, host.navigation, selectedIssueId]);

    const queryFilter = useMemo<IssueQueryKeyFilter>(
        () => ({
            status: statusFilter === 'all' ? null : statusFilter,
            severity: severityFilter === 'all' ? null : severityFilter,
            source: sourceFilter === 'all' ? null : sourceFilter,
            kind: kindFilter === 'all' ? null : kindFilter,
            q: debouncedKeyword === '' ? null : debouncedKeyword,
            limit: pageLimit,
            offset: 0,
        }),
        [debouncedKeyword, kindFilter, pageLimit, severityFilter, sourceFilter, statusFilter]
    );

    const issuesQuery = useQuery({
        queryKey: opsQueryKeys.issues(queryFilter),
        queryFn: ({ signal }) => api.getIssues(queryFilter, signal),
        placeholderData: keepPreviousData,
    });

    const handleKeywordChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setKeywordInput(event.target.value);
        setPageLimit(ISSUE_PAGE_LIMIT_DEFAULT);
    }, []);

    const handleStatusSelect = useCallback(
        (next: StatusFilter) => {
            haptics.selection();
            setStatusFilter(next);
            setPageLimit(ISSUE_PAGE_LIMIT_DEFAULT);
        },
        [haptics]
    );

    const handleSeverityChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            const raw = event.target.value;
            haptics.selection();
            if (raw === 'high' || raw === 'medium' || raw === 'low') {
                setSeverityFilter(raw);
            } else {
                setSeverityFilter('all');
            }
            setPageLimit(ISSUE_PAGE_LIMIT_DEFAULT);
        },
        [haptics]
    );

    const handleSourceChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            const raw = event.target.value;
            haptics.selection();
            if (raw === 'model' || raw === 'user') {
                setSourceFilter(raw);
            } else {
                setSourceFilter('all');
            }
            setPageLimit(ISSUE_PAGE_LIMIT_DEFAULT);
        },
        [haptics]
    );

    const handleKindChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            const raw = event.target.value;
            haptics.selection();
            if (raw === 'bug' || raw === 'improvement' || raw === 'feature') {
                setKindFilter(raw);
            } else {
                setKindFilter('all');
            }
            setPageLimit(ISSUE_PAGE_LIMIT_DEFAULT);
        },
        [haptics]
    );

    const handleClearFilters = useCallback(() => {
        haptics.impact('light');
        setKeywordInput('');
        setStatusFilter('all');
        setSeverityFilter('all');
        setSourceFilter('all');
        setKindFilter('all');
        setPageLimit(ISSUE_PAGE_LIMIT_DEFAULT);
    }, [haptics]);

    const handleLoadMore = useCallback(() => {
        haptics.impact('light');
        setPageLimit((prev) => prev + ISSUE_PAGE_LIMIT_DEFAULT);
    }, [haptics]);

    const handleSelectIssue = useCallback(
        (issue: IssueSummary) => {
            haptics.selection();
            setSelectedIssueId(issue.id);
        },
        [haptics]
    );

    const handleIssueUpdated = useCallback(
        (_updated: IssueDetail) => {
            void queryClient.invalidateQueries({ queryKey: ['panel', 'issues'] });
        },
        [queryClient]
    );

    const handleRefresh = useCallback(() => {
        haptics.impact('light');
        void issuesQuery.refetch();
    }, [haptics, issuesQuery]);

    const data = issuesQuery.data;
    const activeIssueId = useMemo(() => {
        if (selectedIssueId !== null) return selectedIssueId;
        if (!host.env.isMobile && data !== undefined && data.issues.length > 0) {
            return data.issues[0]?.id ?? null;
        }
        return null;
    }, [data, host.env.isMobile, selectedIssueId]);

    const hasActiveFilters =
        keywordInput.trim() !== '' ||
        statusFilter !== 'all' ||
        severityFilter !== 'all' ||
        sourceFilter !== 'all' ||
        kindFilter !== 'all';

    return (
        <div className={stack}>
            <header className={cockpitHeader}>
                <div className={cockpitHeaderLeft}>
                    <Link to="/ops/status" className={cockpitCrumb}>
                        运维舱 › Issue 分诊
                    </Link>
                    <div className={cockpitTitleRow}>
                        <h1 className={cockpitTitle}>全站 Issue 分诊台</h1>
                        <span className={scopeBadgeOwner}>全局 · 仅机主</span>
                    </div>
                </div>
                <div className={cockpitHeaderActions}>
                    {hasActiveFilters ? (
                        <Button variant="ghost" size="sm" onClick={handleClearFilters}>
                            重置筛选
                        </Button>
                    ) : null}
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={issuesQuery.isFetching}
                        onClick={handleRefresh}
                    >
                        刷新
                    </Button>
                </div>
            </header>

            <Card>
                <div className={stack}>
                    <p className={hintText}>支持关键词 q、严重度 severity、状态、来源与类型多维检索</p>

                    <div className={chipBar} role="group" aria-label="按状态筛选">
                        <button
                            type="button"
                            aria-pressed={statusFilter === 'all'}
                            className={joinClassNames(chip, statusFilter === 'all' && chipActive)}
                            onClick={() => handleStatusSelect('all')}
                        >
                            全部{data !== undefined ? ` (${formatOpsCount(data.stats.total)})` : ''}
                        </button>
                        {HARNESS_ISSUE_STATUSES.map((st) => {
                            const count = data?.stats.byStatus[st];
                            return (
                                <button
                                    key={st}
                                    type="button"
                                    aria-pressed={statusFilter === st}
                                    className={joinClassNames(chip, statusFilter === st && chipActive)}
                                    onClick={() => handleStatusSelect(st)}
                                >
                                    {formatIssueStatusLabel(st)}
                                    {count !== undefined ? ` (${formatOpsCount(count)})` : ''}
                                </button>
                            );
                        })}
                    </div>

                    <div className={filterBar}>
                        <input
                            type="search"
                            aria-label="关键词搜索"
                            className={input}
                            value={keywordInput}
                            placeholder="搜索标题、正文、工具名或备注 (q)…"
                            onChange={handleKeywordChange}
                        />
                        <select
                            aria-label="按严重度筛选"
                            className={select}
                            value={severityFilter}
                            onChange={handleSeverityChange}
                        >
                            <option value="all">严重度：全部</option>
                            {HARNESS_ISSUE_SEVERITIES.map((sev) => (
                                <option key={sev} value={sev}>
                                    严重度：{formatIssueSeverityLabel(sev)}
                                </option>
                            ))}
                        </select>
                        <select
                            aria-label="按来源筛选"
                            className={select}
                            value={sourceFilter}
                            onChange={handleSourceChange}
                        >
                            <option value="all">来源：全部</option>
                            {HARNESS_ISSUE_SOURCES.map((src) => (
                                <option key={src} value={src}>
                                    来源：{formatIssueSourceLabel(src)}
                                </option>
                            ))}
                        </select>
                        <select
                            aria-label="按类型筛选"
                            className={select}
                            value={kindFilter}
                            onChange={handleKindChange}
                        >
                            <option value="all">类型：全部</option>
                            {HARNESS_ISSUE_KINDS.map((kind) => (
                                <option key={kind} value={kind}>
                                    类型：{formatIssueKindLabel(kind)}
                                </option>
                            ))}
                        </select>
                    </div>
                </div>
            </Card>

            {issuesQuery.isPending && data === undefined ? (
                <Card>
                    <div className={loadingCenter}>
                        <Spinner size="sm" label="正在加载问题列表" />
                        <span>正在检索问题记录…</span>
                    </div>
                </Card>
            ) : issuesQuery.isError && data === undefined ? (
                <Card>
                    <ErrorState
                        title="问题列表加载失败"
                        message={
                            isPanelApiError(issuesQuery.error)
                                ? describeReadError(issuesQuery.error)
                                : '无法加载问题列表'
                        }
                        retrying={issuesQuery.isFetching}
                        onRetry={handleRefresh}
                    />
                </Card>
            ) : data !== undefined ? (
                <div className={joinClassNames(masterDetail, issuesQuery.isPlaceholderData && dimmed)}>
                    <Card>
                        <div className={stack}>
                            <div className={rowBetween}>
                                <span className={hintText}>
                                    命中 {formatOpsCount(data.matched)} 条 · 已展示 {formatOpsCount(data.issues.length)} 条
                                </span>
                            </div>

                            {data.issues.length === 0 ? (
                                <EmptyState
                                    title="没有匹配的问题"
                                    description="可以调整关键词或切换状态/严重度筛选条件。"
                                    action={
                                        hasActiveFilters ? (
                                            <Button variant="secondary" size="sm" onClick={handleClearFilters}>
                                                查看全部问题
                                            </Button>
                                        ) : undefined
                                    }
                                />
                            ) : (
                                <>
                                    <ul className={list}>
                                        {data.issues.map((item) => {
                                            const selected = activeIssueId === item.id;
                                            return (
                                                <li key={item.id}>
                                                    <button
                                                        type="button"
                                                        aria-pressed={selected}
                                                        className={joinClassNames(
                                                            listItemButton,
                                                            selected && listItemSelected
                                                        )}
                                                        onClick={() => handleSelectIssue(item)}
                                                    >
                                                        <div className={rowBetween}>
                                                            <span className={itemTitle}>
                                                                #{item.id} {item.title}
                                                            </span>
                                                            <Badge tone={issueStatusTone(item.status)}>
                                                                {formatIssueStatusLabel(item.status)}
                                                            </Badge>
                                                        </div>
                                                        <div className={badgeRow}>
                                                            {item.severity !== null ? (
                                                                <Badge tone={issueSeverityTone(item.severity)}>
                                                                    {formatIssueSeverityLabel(item.severity)}
                                                                </Badge>
                                                            ) : null}
                                                            <Badge tone="neutral">{formatIssueKindLabel(item.kind)}</Badge>
                                                            <Badge tone="neutral">
                                                                {formatIssueSourceLabel(item.source)}
                                                            </Badge>
                                                            {item.toolName !== null ? (
                                                                <Badge tone="accent">
                                                                    <span className={monoText}>{item.toolName}</span>
                                                                </Badge>
                                                            ) : null}
                                                            {item.hasNote ? <Badge tone="success">有备注</Badge> : null}
                                                        </div>
                                                        <p className={hintText}>
                                                            {item.chat !== null ? `${formatOpsChatLabel(item.chat)} · ` : ''}
                                                            {item.createdBy !== null ? `${item.createdBy.name} · ` : ''}
                                                            {formatRelativeTime(item.createdAt)}
                                                        </p>
                                                    </button>
                                                </li>
                                            );
                                        })}
                                    </ul>

                                    {data.nextOffset !== null ? (
                                        <Button
                                            variant="secondary"
                                            size="sm"
                                            fullWidth
                                            loading={issuesQuery.isFetching}
                                            onClick={handleLoadMore}
                                        >
                                            加载更多（剩余 {formatOpsCount(Math.max(0, data.matched - data.issues.length))} 条）
                                        </Button>
                                    ) : null}
                                </>
                            )}
                        </div>
                    </Card>

                    {activeIssueId !== null ? (
                        <OpsIssueDetailPanel
                            issueId={activeIssueId}
                            onIssueUpdated={handleIssueUpdated}
                            onClose={selectedIssueId !== null ? () => setSelectedIssueId(null) : undefined}
                        />
                    ) : (
                        <Card>
                            <EmptyState
                                title="选择一条问题进行分诊"
                                description="点击左侧任意问题即可查看完整正文、切换状态并撰写处理备注。"
                            />
                        </Card>
                    )}
                </div>
            ) : null}
        </div>
    );
};

export interface OpsIssuesPageProps {
    readonly initialIssueId?: number | null;
    readonly showSubnav?: boolean;
}

/** `/ops/issues`: owner global issue triage workbench with q + severity + status filtering. */
export const OpsIssuesPage = ({ initialIssueId = null, showSubnav = true }: OpsIssuesPageProps = {}) => (
    <OpsOwnerGuard showSubnav={showSubnav}>
        {() => <OpsIssuesContent initialIssueId={initialIssueId} />}
    </OpsOwnerGuard>
);
