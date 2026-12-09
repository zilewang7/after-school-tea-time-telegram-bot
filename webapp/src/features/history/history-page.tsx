import {
    useCallback,
    useEffect,
    useMemo,
    useState,
    type ChangeEvent,
    type FormEvent,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import {
    HISTORY_PANEL_SEARCH_DEFAULT_LIMIT,
    type HistorySearchHitView,
    type HistorySenderView,
} from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner, Toggle } from '../../ui';
import {
    describeHistoryReadError,
    fetchHistoryStats,
    findHistorySenders,
    historyQueryKeys,
    isHistoryDisabledError,
    searchHistoryArchive,
    type HistorySearchParams,
} from './history-api';
import { HistoryAroundPanel } from './history-around-panel';
import { HistoryHighlight } from './history-highlight';
import { HistorySqlPanel } from './history-sql-panel';
import {
    breadcrumb,
    coverageMono,
    dateRow,
    errorText,
    fieldGroup,
    fieldLabel,
    filterActions,
    filterPanel,
    hintText,
    historyPage,
    hitActions,
    hitBadges,
    hitBody,
    hitCard,
    hitCardSelected,
    hitFooter,
    hitHeader,
    hitList,
    hitSender,
    hitSenderGroup,
    hitTime,
    inlineLink,
    loadMoreRow,
    loadingRow,
    modeTab,
    modeTabActive,
    modeTabOwner,
    modeTabs,
    pageHeader,
    pageHeaderLeft,
    pageTitle,
    quickRangePill,
    quickRangePillActive,
    quickRangeRow,
    resultsCount,
    resultsHeader,
    resultsPane,
    scopePillChat,
    senderCandidates,
    senderChip,
    senderSelected,
    statsMetaGroup,
    statsStrip,
    textInput,
    titleRow,
    workbenchGrid,
    workbenchGridWithAround,
} from './history.module.css';

const CHAT_ID_PATTERN = /^-?\d+$/;
const SENDER_DEBOUNCE_MS = 280;

type QuickRangeKey = 'all' | '7d' | '30d' | '90d';

const QUICK_RANGE_OPTIONS: readonly { readonly key: QuickRangeKey; readonly label: string; readonly days: number | null }[] = [
    { key: 'all', label: '不限时间', days: null },
    { key: '7d', label: '近 7 天', days: 7 },
    { key: '30d', label: '近 30 天', days: 30 },
    { key: '90d', label: '近 90 天', days: 90 },
];

const toLocalDateInputValue = (date: Date): string => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

type HistoryMode = 'search' | 'sql';

const parseChatId = (raw: string | undefined): number | null => {
    if (raw === undefined || !CHAT_ID_PATTERN.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
};

const dateInputToStartSeconds = (value: string): number | null => {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Date.parse(`${trimmed}T00:00:00`);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
};

const dateInputToEndSeconds = (value: string): number | null => {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Date.parse(`${trimmed}T23:59:59`);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
};

export interface HistoryPageProps {
    readonly chatId?: number;
}

/**
 * Luoxu group chat history archive search workbench (`/c/:chatId/history`).
 *
 * Decision 3A compliance:
 * - Non-Owner users never see the `includeDeleted` toggle or SQL mode tab and
 *   never send `includeDeleted=1`.
 * - Search highlights render structured segments (zero raw HTML).
 * - External Telegram message jumps go through `HostBridge.navigation.openUrl`.
 */
export const HistoryPage = ({ chatId: chatIdProp }: HistoryPageProps = {}) => {
    const params = useParams();
    const api = usePanelApi();
    const host = useHost();

    const chatId = useMemo(
        () => chatIdProp ?? parseChatId(params['chatId']),
        [chatIdProp, params]
    );
    const safeChatId = chatId ?? 0;

    const [mode, setMode] = useState<HistoryMode>('search');
    const [queryInput, setQueryInput] = useState('');
    const [senderInput, setSenderInput] = useState('');
    const [debouncedSenderQuery, setDebouncedSenderQuery] = useState('');
    const [selectedSender, setSelectedSender] = useState<HistorySenderView | null>(null);
    const [startDate, setStartDate] = useState('');
    const [endDate, setEndDate] = useState('');
    const [activeQuickRange, setActiveQuickRange] = useState<QuickRangeKey>('all');
    const [ocrOnly, setOcrOnly] = useState(false);
    const [includeDeleted, setIncludeDeleted] = useState(false);

    const [appliedFilters, setAppliedFilters] = useState<HistorySearchParams>({
        limit: HISTORY_PANEL_SEARCH_DEFAULT_LIMIT,
    });
    const [extraHits, setExtraHits] = useState<readonly HistorySearchHitView[]>([]);
    const [nextEndOverride, setNextEndOverride] = useState<number | null | undefined>(undefined);
    const [hasMoreOverride, setHasMoreOverride] = useState<boolean | undefined>(undefined);
    const [loadingMore, setLoadingMore] = useState(false);
    const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
    const [aroundAnchorId, setAroundAnchorId] = useState<number | null>(null);

    useEffect(() => {
        const trimmed = senderInput.trim();
        if (trimmed === '') return;
        const timer = setTimeout(() => {
            setDebouncedSenderQuery(trimmed);
        }, SENDER_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [senderInput]);

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const statsQuery = useQuery({
        queryKey: historyQueryKeys.stats(safeChatId),
        enabled: chatId !== null,
        retry: false,
        queryFn: ({ signal }) => fetchHistoryStats(api, safeChatId, signal),
    });

    const isOwner = meQuery.data?.isOwner === true || statsQuery.data?.canRunSql === true;
    const canIncludeDeleted =
        isOwner && (statsQuery.data?.canIncludeDeleted ?? meQuery.data?.isOwner === true);
    const canRunSql =
        isOwner && (statsQuery.data?.canRunSql ?? meQuery.data?.isOwner === true);
    const effectiveMode: HistoryMode = canRunSql ? mode : 'search';
    const effectiveIncludeDeleted = canIncludeDeleted && includeDeleted;

    const historyGateBlocked = statsQuery.isError && isHistoryDisabledError(statsQuery.error);

    const effectiveSearchParams = useMemo<HistorySearchParams>(
        () => ({
            ...appliedFilters,
            includeDeleted: canIncludeDeleted ? appliedFilters.includeDeleted === true : false,
        }),
        [appliedFilters, canIncludeDeleted]
    );

    const searchQuery = useQuery({
        queryKey: historyQueryKeys.search(safeChatId, effectiveSearchParams),
        enabled: chatId !== null && effectiveMode === 'search' && !historyGateBlocked,
        retry: false,
        queryFn: ({ signal }) => searchHistoryArchive(api, safeChatId, effectiveSearchParams, signal),
    });

    const sendersQuery = useQuery({
        queryKey: historyQueryKeys.senders(safeChatId, debouncedSenderQuery),
        enabled:
            chatId !== null &&
            !historyGateBlocked &&
            selectedSender === null &&
            debouncedSenderQuery.length >= 1,
        retry: false,
        queryFn: ({ signal }) => findHistorySenders(api, safeChatId, debouncedSenderQuery, signal),
    });

    const allHits = useMemo<readonly HistorySearchHitView[]>(() => {
        const firstPage = searchQuery.data?.hits ?? [];
        if (extraHits.length === 0) return firstPage;
        const seen = new Set(firstPage.map((hit) => hit.messageId));
        const merged = [...firstPage];
        for (const hit of extraHits) {
            if (seen.has(hit.messageId)) continue;
            seen.add(hit.messageId);
            merged.push(hit);
        }
        return merged;
    }, [searchQuery.data, extraHits]);

    const effectiveHasMore = hasMoreOverride ?? searchQuery.data?.hasMore ?? false;
    const effectiveNextEnd =
        nextEndOverride !== undefined
            ? nextEndOverride
            : (searchQuery.data?.nextEndTimestamp ?? null);

    const applySearchFilters = useCallback(
        (overrides?: {
            readonly ocrOnly?: boolean;
            readonly includeDeleted?: boolean;
            readonly senderId?: number | null;
            readonly startDate?: string;
            readonly endDate?: string;
        }) => {
            const nextOcr = overrides?.ocrOnly ?? ocrOnly;
            const nextDeleted = canIncludeDeleted ? (overrides?.includeDeleted ?? includeDeleted) : false;
            const nextSenderId =
                overrides !== undefined && 'senderId' in overrides
                    ? overrides.senderId
                    : (selectedSender?.uid ?? null);
            const nextStart = overrides?.startDate ?? startDate;
            const nextEnd = overrides?.endDate ?? endDate;

            setExtraHits([]);
            setNextEndOverride(undefined);
            setHasMoreOverride(undefined);
            setLoadMoreError(null);
            setAppliedFilters({
                q: queryInput.trim() === '' ? undefined : queryInput.trim(),
                senderId: nextSenderId,
                start: dateInputToStartSeconds(nextStart),
                end: dateInputToEndSeconds(nextEnd),
                ocrOnly: nextOcr,
                includeDeleted: nextDeleted,
                limit: HISTORY_PANEL_SEARCH_DEFAULT_LIMIT,
            });
        },
        [canIncludeDeleted, endDate, includeDeleted, ocrOnly, queryInput, selectedSender, startDate]
    );

    const handleSelectQuickRange = useCallback(
        (key: QuickRangeKey, days: number | null) => {
            host.ui.haptic.selection();
            setActiveQuickRange(key);
            if (days === null) {
                setStartDate('');
                setEndDate('');
                applySearchFilters({ startDate: '', endDate: '' });
                return;
            }
            const now = new Date();
            const start = new Date(now.getTime() - days * 86_400_000);
            const nextStart = toLocalDateInputValue(start);
            const nextEnd = toLocalDateInputValue(now);
            setStartDate(nextStart);
            setEndDate(nextEnd);
            applySearchFilters({ startDate: nextStart, endDate: nextEnd });
        },
        [applySearchFilters, host]
    );

    const handleSearchSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            host.ui.haptic.impact('light');
            applySearchFilters();
        },
        [applySearchFilters, host]
    );

    const handleResetFilters = useCallback(() => {
        host.ui.haptic.selection();
        setQueryInput('');
        setSenderInput('');
        setDebouncedSenderQuery('');
        setSelectedSender(null);
        setStartDate('');
        setEndDate('');
        setActiveQuickRange('all');
        setOcrOnly(false);
        setIncludeDeleted(false);
        setExtraHits([]);
        setNextEndOverride(undefined);
        setHasMoreOverride(undefined);
        setLoadMoreError(null);
        setAroundAnchorId(null);
        setAppliedFilters({ limit: HISTORY_PANEL_SEARCH_DEFAULT_LIMIT });
    }, [host]);

    const handleSelectSender = useCallback(
        (sender: HistorySenderView) => {
            host.ui.haptic.selection();
            setSelectedSender(sender);
            setSenderInput('');
            setDebouncedSenderQuery('');
            applySearchFilters({ senderId: sender.uid });
        },
        [applySearchFilters, host]
    );

    const handleClearSender = useCallback(() => {
        host.ui.haptic.selection();
        setSelectedSender(null);
        applySearchFilters({ senderId: null });
    }, [applySearchFilters, host]);

    const handleOcrChange = useCallback(
        (checked: boolean) => {
            host.ui.haptic.selection();
            setOcrOnly(checked);
            applySearchFilters({ ocrOnly: checked });
        },
        [applySearchFilters, host]
    );

    const handleIncludeDeletedChange = useCallback(
        (checked: boolean) => {
            if (!canIncludeDeleted) return;
            host.ui.haptic.selection();
            setIncludeDeleted(checked);
            applySearchFilters({ includeDeleted: checked });
        },
        [applySearchFilters, canIncludeDeleted, host]
    );

    const handleLoadMore = useCallback(() => {
        if (chatId === null || loadingMore || effectiveNextEnd === null) return;
        setLoadingMore(true);
        setLoadMoreError(null);
        host.ui.haptic.impact('light');
        void searchHistoryArchive(api, chatId, {
            ...effectiveSearchParams,
            end: effectiveNextEnd,
        })
            .then((page) => {
                setExtraHits((current) => [...current, ...page.hits]);
                setHasMoreOverride(page.hasMore);
                setNextEndOverride(page.nextEndTimestamp);
            })
            .catch((error: unknown) => {
                setLoadMoreError(describeHistoryReadError(error));
            })
            .finally(() => {
                setLoadingMore(false);
            });
    }, [api, chatId, effectiveNextEnd, effectiveSearchParams, host, loadingMore]);

    const handleOpenTelegram = useCallback(
        (url: string | null) => {
            if (url === null) return;
            host.ui.haptic.impact('light');
            host.navigation.openUrl(url);
        },
        [host]
    );

    const handleToggleAround = useCallback(
        (messageId: number) => {
            host.ui.haptic.selection();
            setAroundAnchorId((current) => (current === messageId ? null : messageId));
        },
        [host]
    );

    const handleCloseAround = useCallback(() => setAroundAnchorId(null), []);

    const handleQueryChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setQueryInput(event.target.value);
    }, []);

    const handleSenderInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        const nextValue = event.target.value;
        setSenderInput(nextValue);
        if (nextValue.trim() === '') {
            setDebouncedSenderQuery('');
        }
    }, []);

    const handleStartDateChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setStartDate(event.target.value);
        setActiveQuickRange('all');
    }, []);

    const handleEndDateChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setEndDate(event.target.value);
        setActiveQuickRange('all');
    }, []);

    const handleRetrySearch = useCallback(() => {
        void searchQuery.refetch();
    }, [searchQuery]);

    if (chatId === null) {
        return <EmptyState title="无效的聊天地址" description="请从群能力中枢进入历史归档检索。" />;
    }

    const stats = statsQuery.data ?? null;
    const chatTitle = stats?.groupName ?? `聊天 ${chatId}`;

    return (
        <section className={historyPage} aria-label="群聊历史归档检索工作台">
            <header className={pageHeader}>
                <div className={pageHeaderLeft}>
                    <Link to={`/c/${chatId}/hub`} className={breadcrumb}>
                        {chatTitle} › 能力
                    </Link>
                    <div className={titleRow}>
                        <h2 className={pageTitle}>历史归档检索</h2>
                        <span className={scopePillChat}>群级 · 仅成员</span>
                    </div>
                    <p className={coverageMono}>
                        {stats !== null && stats.indexed
                            ? `Luoxu 已索引 ${stats.messages.toLocaleString()} 条${stats.firstTimestamp !== null ? ` · ${formatDateTime(stats.firstTimestamp)} 起` : ''}`
                            : 'Luoxu 免 token 全文与 OCR 归档检索'}
                    </p>
                </div>

                {canRunSql ? (
                    <div className={modeTabs} role="tablist" aria-label="检索模式">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={effectiveMode === 'search'}
                            className={joinClassNames(
                                modeTab,
                                effectiveMode === 'search' && modeTabActive
                            )}
                            onClick={() => {
                                host.ui.haptic.selection();
                                setMode('search');
                            }}
                        >
                            全文检索
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={effectiveMode === 'sql'}
                            className={joinClassNames(
                                modeTab,
                                effectiveMode !== 'sql' && modeTabOwner,
                                effectiveMode === 'sql' && modeTabActive
                            )}
                            onClick={() => {
                                host.ui.haptic.selection();
                                setMode('sql');
                            }}
                        >
                            只读 SQL · 机主
                        </button>
                    </div>
                ) : null}
            </header>

            {/* Archive coverage strip */}
            {stats !== null ? (
                <Card variant="subtle" padding="sm">
                    <div className={statsStrip}>
                        <div className={statsMetaGroup}>
                            <Badge tone={stats.indexed ? 'success' : 'neutral'}>
                                {stats.indexed ? 'Luoxu 已索引' : '未索引'}
                            </Badge>
                            {stats.indexed ? (
                                <span>共 {stats.messages.toLocaleString()} 条归档消息</span>
                            ) : (
                                <span>当前群尚未在 Luoxu 中建有归档索引</span>
                            )}
                        </div>
                        {stats.firstTimestamp !== null && stats.lastTimestamp !== null ? (
                            <span>
                                覆盖 {formatDateTime(stats.firstTimestamp)} ～{' '}
                                {formatDateTime(stats.lastTimestamp)}
                            </span>
                        ) : null}
                    </div>
                </Card>
            ) : null}

            {historyGateBlocked ? (
                <Card variant="outlined" padding="md">
                    <EmptyState
                        title="本聊天未开启历史归档检索"
                        description="仅群成员且在工具设置中开启「历史归档」后可使用免 token 检索。观察者身份不支持读取群历史正文。"
                        action={
                            <Link
                                to={`/c/${chatId}/settings/tools`}
                                className={inlineLink}
                            >
                                前往工具矩阵查看设置 ›
                            </Link>
                        }
                    />
                </Card>
            ) : effectiveMode === 'sql' && canRunSql ? (
                <HistorySqlPanel chatId={chatId} />
            ) : (
                <div
                    className={joinClassNames(
                        workbenchGrid,
                        aroundAnchorId !== null && workbenchGridWithAround
                    )}
                >
                    {/* Left Filter Panel */}
                    <Card variant="default" padding="md">
                        <form className={filterPanel} onSubmit={handleSearchSubmit}>
                            <div className={fieldGroup}>
                                <label className={fieldLabel} htmlFor="history-keyword-input">
                                    关键词（支持 PGroonga 语法）
                                </label>
                                <input
                                    id="history-keyword-input"
                                    type="search"
                                    className={textInput}
                                    value={queryInput}
                                    onChange={handleQueryChange}
                                    placeholder="输入关键词，例如 docker* 或 关键词A OR 关键词B"
                                />
                            </div>

                            <div className={fieldGroup}>
                                <label className={fieldLabel} htmlFor="history-sender-input">
                                    发言人筛选
                                </label>
                                {selectedSender !== null ? (
                                    <div className={senderSelected}>
                                        <span>
                                            {selectedSender.name} (UID {selectedSender.uid})
                                        </span>
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            type="button"
                                            onClick={handleClearSender}
                                        >
                                            清除
                                        </Button>
                                    </div>
                                ) : (
                                    <>
                                        <input
                                            id="history-sender-input"
                                            type="search"
                                            className={textInput}
                                            value={senderInput}
                                            onChange={handleSenderInputChange}
                                            placeholder="输入昵称联想发言人…"
                                        />
                                        {sendersQuery.isFetching ? (
                                            <span className={hintText}>正在匹配发言人…</span>
                                        ) : null}
                                        {sendersQuery.data !== undefined &&
                                        sendersQuery.data.senders.length > 0 ? (
                                            <div
                                                className={senderCandidates}
                                                role="group"
                                                aria-label="发言人候选"
                                            >
                                                {sendersQuery.data.senders
                                                    .slice(0, 8)
                                                    .map((candidate) => (
                                                        <button
                                                            key={candidate.uid}
                                                            type="button"
                                                            className={senderChip}
                                                            onClick={() =>
                                                                handleSelectSender(candidate)
                                                            }
                                                        >
                                                            {candidate.name}
                                                        </button>
                                                    ))}
                                            </div>
                                        ) : null}
                                    </>
                                )}
                            </div>

                            <div className={fieldGroup}>
                                <span className={fieldLabel}>快捷时间范围</span>
                                <div className={quickRangeRow} role="group" aria-label="快捷时间范围">
                                    {QUICK_RANGE_OPTIONS.map((option) => {
                                        const active = activeQuickRange === option.key;
                                        return (
                                            <button
                                                key={option.key}
                                                type="button"
                                                className={joinClassNames(
                                                    quickRangePill,
                                                    active && quickRangePillActive
                                                )}
                                                onClick={() =>
                                                    handleSelectQuickRange(option.key, option.days)
                                                }
                                            >
                                                {option.label}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>

                            <div className={dateRow}>
                                <div className={fieldGroup}>
                                    <label className={fieldLabel} htmlFor="history-start-date">
                                        开始日期
                                    </label>
                                    <input
                                        id="history-start-date"
                                        type="date"
                                        className={textInput}
                                        value={startDate}
                                        onChange={handleStartDateChange}
                                    />
                                </div>
                                <div className={fieldGroup}>
                                    <label className={fieldLabel} htmlFor="history-end-date">
                                        结束日期
                                    </label>
                                    <input
                                        id="history-end-date"
                                        type="date"
                                        className={textInput}
                                        value={endDate}
                                        onChange={handleEndDateChange}
                                    />
                                </div>
                            </div>

                            <Toggle
                                checked={ocrOnly}
                                onChange={handleOcrChange}
                                label="仅看含图 / OCR"
                                description="过滤包含图片或 OCR 识别文本的消息"
                            />

                            {canIncludeDeleted ? (
                                <Toggle
                                    checked={includeDeleted}
                                    onChange={handleIncludeDeletedChange}
                                    label="含已删消息（机主）"
                                    description="仅机主可查看归档中已标记删除的记录"
                                />
                            ) : null}

                            <div className={filterActions}>
                                <Button
                                    variant="primary"
                                    size="sm"
                                    type="submit"
                                    loading={searchQuery.isFetching && !loadingMore}
                                >
                                    检索归档
                                </Button>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    type="button"
                                    onClick={handleResetFilters}
                                >
                                    重置条件
                                </Button>
                            </div>
                        </form>
                    </Card>

                    {/* Middle Results Stream */}
                    <div className={resultsPane} aria-label="检索结果列表">
                        <div className={resultsHeader}>
                            <p className={resultsCount}>
                                {searchQuery.isPending
                                    ? '正在检索归档…'
                                    : `已展示 ${allHits.length} 条命中${effectiveHasMore ? '（还有更早消息）' : ''}`}
                            </p>
                            {canIncludeDeleted && effectiveIncludeDeleted ? (
                                <Badge tone="warning">含已删消息</Badge>
                            ) : null}
                        </div>

                        {searchQuery.isPending ? (
                            <div className={loadingRow}>
                                <Spinner size="sm" label="检索历史消息" />
                                <span>正在检索 Luoxu 归档…</span>
                            </div>
                        ) : searchQuery.isError ? (
                            <ErrorState
                                title="历史检索失败"
                                message={describeHistoryReadError(searchQuery.error)}
                                onRetry={handleRetrySearch}
                                retrying={searchQuery.isFetching}
                            />
                        ) : allHits.length === 0 ? (
                            <EmptyState
                                title="没有找到匹配的历史消息"
                                description="尝试缩短关键词、放宽日期范围，或英文单词加 * 前缀匹配（如 dock*）。"
                            />
                        ) : (
                            <>
                                <ol className={hitList}>
                                    {allHits.map((hit) => {
                                        const isSelected = aroundAnchorId === hit.messageId;
                                        return (
                                            <li key={hit.messageId}>
                                                <Card
                                                    variant={isSelected ? 'outlined' : 'default'}
                                                    padding="md"
                                                    className={
                                                        isSelected ? hitCardSelected : undefined
                                                    }
                                                >
                                                    <div className={hitCard}>
                                                        <div className={hitHeader}>
                                                            <div className={hitSenderGroup}>
                                                                <span className={hitSender}>
                                                                    {hit.fromName || '未知成员'}
                                                                </span>
                                                                <span className={hitTime}>
                                                                    #{hit.messageId}
                                                                </span>
                                                            </div>
                                                            <span className={hitTime}>
                                                                {formatDateTime(hit.timestamp)}
                                                            </span>
                                                        </div>

                                                        <p className={hitBody}>
                                                            <HistoryHighlight
                                                                segments={hit.segments}
                                                            />
                                                        </p>

                                                        <div className={hitFooter}>
                                                            <div className={hitBadges}>
                                                                {hit.hasOcr ? (
                                                                    <Badge tone="accent">
                                                                        含图 / OCR
                                                                    </Badge>
                                                                ) : null}
                                                                {hit.editedAt !== null ? (
                                                                    <Badge tone="neutral">
                                                                        已编辑
                                                                    </Badge>
                                                                ) : null}
                                                                {canIncludeDeleted &&
                                                                hit.deletedAt !== undefined &&
                                                                hit.deletedAt !== null ? (
                                                                    <Badge tone="danger">
                                                                        已删除
                                                                    </Badge>
                                                                ) : null}
                                                            </div>
                                                            <div className={hitActions}>
                                                                <Button
                                                                    variant={
                                                                        isSelected
                                                                            ? 'primary'
                                                                            : 'secondary'
                                                                    }
                                                                    size="sm"
                                                                    onClick={() =>
                                                                        handleToggleAround(
                                                                            hit.messageId
                                                                        )
                                                                    }
                                                                >
                                                                    {isSelected
                                                                        ? '收起上下文'
                                                                        : '展开上下文'}
                                                                </Button>
                                                                {hit.telegramUrl !== null ? (
                                                                    <Button
                                                                        variant="ghost"
                                                                        size="sm"
                                                                        onClick={() =>
                                                                            handleOpenTelegram(
                                                                                hit.telegramUrl
                                                                            )
                                                                        }
                                                                    >
                                                                        跳转原消息 ↗
                                                                    </Button>
                                                                ) : null}
                                                            </div>
                                                        </div>
                                                    </div>
                                                </Card>
                                            </li>
                                        );
                                    })}
                                </ol>

                                {loadMoreError !== null ? (
                                    <p className={errorText} role="alert">
                                        {loadMoreError}
                                    </p>
                                ) : null}

                                {effectiveHasMore && effectiveNextEnd !== null ? (
                                    <div className={loadMoreRow}>
                                        <Button
                                            variant="secondary"
                                            size="sm"
                                            loading={loadingMore}
                                            disabled={loadingMore}
                                            onClick={handleLoadMore}
                                        >
                                            加载更早消息
                                        </Button>
                                    </div>
                                ) : null}
                            </>
                        )}
                    </div>

                    {/* Right Around Context Expansion Panel */}
                    {aroundAnchorId !== null ? (
                        <HistoryAroundPanel
                            chatId={chatId}
                            anchorMessageId={aroundAnchorId}
                            includeDeleted={effectiveIncludeDeleted}
                            isOwner={canIncludeDeleted}
                            onClose={handleCloseAround}
                            onSelectAnchor={setAroundAnchorId}
                        />
                    ) : null}
                </div>
            )}
        </section>
    );
};
