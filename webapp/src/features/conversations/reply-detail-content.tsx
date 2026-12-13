import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import {
    countToolUsageCalls,
    type ReplyAttachment,
    type ReplyDetail,
    type ReplyVersion,
    type SourceView,
} from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi, usePanelRealtime } from '../../query';
import { useLiveResource, type RealtimeManager } from '../../realtime';
import { formatBytes, formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import { CollapsiblePanel } from './collapsible-panel';
import {
    conversationQueryKeys,
    describeReadFailureMessage,
    fetchReplyDetail,
} from './conversation-api';
import {
    copyTextToClipboard,
    diagnosticsSummaryOf,
    formatElapsed,
    formatUsd,
    pricingNoteOf,
} from './conversation-format';
import {
    detailInlineLink,
    errorText,
    headerBadges,
    hintText,
    inlineRow,
    loadingRow,
    monoText,
} from './conversations.module.css';
import { ExternalLink } from './external-link';
import { LiveModeBadge } from './live-mode-badge';
import { MarkdownTextView } from './markdown-text-view';
import { MediaAttachmentView } from './media-attachment';
import {
    compactList,
    quickActionPill,
    quickActionPillNeutral,
    quickActionRow,
    replyStack,
    resumableNotice,
    skeletonLine,
    skeletonLineShort,
    skeletonStack,
    streamingBanner,
    versionChip,
    versionChipActive,
    versionPicker,
} from './reply-detail.module.css';
import { ReplyMetricsPanel } from './reply-metrics-panel';
import { hasToolRecords, ReplyToolsPanel } from './reply-tools-panel';
import { ReplyTraceWaterfall } from './reply-trace-waterfall';
import { RichAnswerView } from './rich-answer-view';
import { ShareBar } from './share-bar';
import type { ShareTarget } from './share-helpers';
import { WidgetView } from './widget-view';

const THINKING_SUMMARY_CHARS = 10_000;
const LIVE_REPLY_POLL_INTERVAL_MS = 3_000;
const LIVE_REPLY_MAX_POLL_INTERVAL_MS = 15_000;

const attachmentLabelOf = (kind: ReplyAttachment['kind']): string =>
    match(kind)
        .with('image', () => '图片')
        .with('sticker', () => '贴纸')
        .with('file', () => '文件')
        .with('widget', () => '组件')
        .exhaustive();

const listedAttachmentsOf = (version: ReplyVersion): ReplyAttachment[] =>
    version.attachments.filter((attachment) => attachment.kind !== 'widget');

const attachmentsTextOf = (attachments: readonly ReplyAttachment[]): string =>
    attachments
        .map(
            (attachment) =>
                `${attachmentLabelOf(attachment.kind)} · ${attachment.mimeType ?? '类型未知'} · ${formatBytes(attachment.sizeBytes)}`
        )
        .join('\n');

const publicSourcesOf = (version: ReplyVersion): SourceView[] => {
    const seen = new Set<string>();
    const sources: SourceView[] = [];
    for (const search of version.tools.searches) {
        for (const source of search.sources) {
            if (seen.has(source.uri)) continue;
            seen.add(source.uri);
            sources.push(source);
        }
    }
    for (const source of version.tools.sources) {
        if (seen.has(source.uri)) continue;
        seen.add(source.uri);
        sources.push(source);
    }
    return sources;
};

interface ReplyVersionBodyProps {
    readonly version: ReplyVersion;
    readonly focusWidget: boolean;
    readonly isOwner: boolean;
}

const ReplyVersionBody = ({ version, focusWidget, isOwner }: ReplyVersionBodyProps) => {
    const attachments = useMemo(() => listedAttachmentsOf(version), [version]);
    const attachmentsText = useMemo(() => attachmentsTextOf(attachments), [attachments]);
    const publicSources = useMemo(() => publicSourcesOf(version), [version]);
    const widgetHasImage = useMemo(
        () =>
            version.attachments.some(
                (attachment) => attachment.kind === 'widget' && attachment.hasImage === true
            ),
        [version.attachments]
    );
    const thinkingLength = useMemo(
        () => (version.thinkingText === null ? 0 : Array.from(version.thinkingText).length),
        [version.thinkingText]
    );
    // load_skill:<name> entries label a counted call, so the total skips them
    const toolCallCount = useMemo(
        () => countToolUsageCalls(version.tools.toolUsage),
        [version.tools.toolUsage]
    );
    const hasRichSnapshot =
        version.richAnswerMarkdown !== undefined && version.richAnswerMarkdown.trim() !== '';

    return (
        <>
            {hasRichSnapshot ? (
                <RichAnswerView
                    markdown={version.richAnswerMarkdown ?? ''}
                    media={version.media}
                    fallbackText={version.text}
                />
            ) : version.text === '' ? (
                <p className={hintText}>这一版没有正文</p>
            ) : (
                <MarkdownTextView text={version.text} foldLines={14} foldChars={1200} />
            )}

            {!hasRichSnapshot
                ? version.media.map((media) => <MediaAttachmentView key={media.url} media={media} />)
                : null}

            {version.thinkingText !== null && version.thinkingText !== '' ? (
                <CollapsiblePanel
                    title="思考"
                    summary={thinkingLength >= THINKING_SUMMARY_CHARS ? '已截断' : `${thinkingLength} 字`}
                >
                    <MarkdownTextView text={version.thinkingText} foldLines={20} foldChars={2000} />
                </CollapsiblePanel>
            ) : null}

            {isOwner && hasToolRecords(version.tools) ? (
                <CollapsiblePanel
                    title="工具调用"
                    summary={`${toolCallCount} 次调用`}
                >
                    <ReplyToolsPanel tools={version.tools} />
                </CollapsiblePanel>
            ) : null}

            {!isOwner && publicSources.length > 0 ? (
                <CollapsiblePanel title="来源" summary={`${publicSources.length} 条`}>
                    <ul className={compactList}>
                        {publicSources.map((source) => (
                            <li key={source.uri}>
                                <ExternalLink href={source.uri}>
                                    {source.title ?? source.uri}
                                </ExternalLink>
                            </li>
                        ))}
                    </ul>
                </CollapsiblePanel>
            ) : null}

            {version.widget !== undefined ? (
                <WidgetView widget={version.widget} hasImage={widgetHasImage} autoFocus={focusWidget} />
            ) : null}

            {version.media.length === 0 && attachments.length > 0 ? (
                <CollapsiblePanel title="附件" summary={`${attachments.length} 个`}>
                    <p className={hintText}>{attachmentsText}</p>
                </CollapsiblePanel>
            ) : null}

            {version.errorMessage !== null ? (
                <p className={errorText}>⚠ {version.errorMessage}</p>
            ) : null}
            {version.wasStoppedByUser ? (
                <p className={hintText}>
                    这一版被用户停止（若未保留断点，请在 Telegram 原消息下方点「重试」重新生成）
                </p>
            ) : null}
            {isOwner && version.hasModelParts ? (
                <p className={hintText}>含模型签名 part（不回放）</p>
            ) : null}
        </>
    );
};

export interface ReplyDetailContentProps {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly chatName: string;
    readonly isOwner: boolean;
    /** Whether the current viewer is a member of this chat (workspace links are member-only). */
    readonly member?: boolean;
    readonly focusWidget?: boolean;
    readonly showParentConversationLink?: boolean;
    /** `'trace'` renders focused timing waterfall & tool trace for Desktop D-Workbench's Trace tab. */
    readonly paneMode?: 'full' | 'trace';
    readonly realtimeManager?: RealtimeManager;
}

/**
 * Full Reply Detail experience shared by standalone `/c/:chatId/replies/:firstMessageId`
 * and Desktop `D-Workbench` Master-Detail right pane.
 *
 * Fixes Bug #4: subscribes via `useLiveResource` whenever `reply.generating === true`,
 * automatically polling until terminal state and preserving manual version selection.
 */
export const ReplyDetailContent = ({
    chatId,
    firstMessageId,
    chatName,
    isOwner,
    member = false,
    focusWidget = false,
    showParentConversationLink = true,
    paneMode = 'full',
    realtimeManager,
}: ReplyDetailContentProps) => {
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();
    const sharedRealtimeManager = usePanelRealtime();
    const manager = realtimeManager ?? sharedRealtimeManager;

    const queryKey = useMemo(
        () => conversationQueryKeys.replyDetail(chatId, firstMessageId),
        [chatId, firstMessageId]
    );

    const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
    const [manuallyPinned, setManuallyPinned] = useState(false);
    const [readyNewVersion, setReadyNewVersion] = useState<number | null>(null);
    const [copiedBody, setCopiedBody] = useState(false);

    // Track generating -> terminal transition for completion feedback and version sync
    const wasGeneratingRef = useRef(false);
    const [elapsedSeconds, setElapsedSeconds] = useState(0);

    const applyFreshReply = useCallback(
        (fresh: ReplyDetail) => {
            const latestVersionNumber = fresh.currentVersion ?? fresh.versionCount;
            if (wasGeneratingRef.current && !fresh.generating) {
                const latestVersion = fresh.versions[latestVersionNumber - 1];
                const hadError =
                    latestVersion?.errorMessage !== null && latestVersion?.errorMessage !== undefined;
                host.ui.haptic.notify(hadError ? 'error' : 'success');
                if (manuallyPinned && selectedVersion !== null && latestVersionNumber > selectedVersion) {
                    setReadyNewVersion(latestVersionNumber);
                } else if (latestVersionNumber >= 1) {
                    setSelectedVersion(latestVersionNumber);
                    setReadyNewVersion(null);
                }
            }
            wasGeneratingRef.current = fresh.generating;
        },
        [host, manuallyPinned, selectedVersion]
    );

    const replyQuery = useQuery({
        queryKey,
        queryFn: async ({ signal }) => {
            const fresh = await fetchReplyDetail(api, chatId, firstMessageId, signal);
            applyFreshReply(fresh);
            return fresh;
        },
    });

    const reply = replyQuery.data ?? null;
    const isGenerating = reply?.generating === true;

    useEffect(() => {
        if (!isGenerating) return undefined;
        const startedAt = Date.now();
        const timer = setInterval(() => {
            setElapsedSeconds(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
        }, 1000);
        return () => clearInterval(timer);
    }, [isGenerating]);

    // Bug #4 Fix: subscribe via useLiveResource while reply.generating === true
    const handleLivePoll = useCallback(
        async (signal: AbortSignal) => {
            const fresh = await fetchReplyDetail(api, chatId, firstMessageId, signal);
            queryClient.setQueryData(queryKey, fresh);
            applyFreshReply(fresh);
        },
        [api, chatId, firstMessageId, queryClient, queryKey, applyFreshReply]
    );

    const handleLiveEvent = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey });
    }, [queryClient, queryKey]);

    const live = useLiveResource({
        manager,
        topic: 'reply',
        chatId,
        enabled: isGenerating,
        pollIntervalMs: LIVE_REPLY_POLL_INTERVAL_MS,
        maxPollIntervalMs: LIVE_REPLY_MAX_POLL_INTERVAL_MS,
        immediatePoll: false,
        onPoll: handleLivePoll,
        onEvent: handleLiveEvent,
        onSyncRequired: handleLiveEvent,
    });

    const effectiveSelected = useMemo(() => {
        if (reply === null || reply.versions.length === 0) return null;
        if (selectedVersion !== null && selectedVersion >= 1 && selectedVersion <= reply.versions.length) {
            return selectedVersion;
        }
        const fallback = reply.currentVersion ?? reply.versions.length;
        return fallback >= 1 && fallback <= reply.versions.length ? fallback : reply.versions.length;
    }, [reply, selectedVersion]);

    const version = useMemo(
        () => (reply === null || effectiveSelected === null ? null : (reply.versions[effectiveSelected - 1] ?? null)),
        [reply, effectiveSelected]
    );

    const versionNumbers = useMemo(
        () => (reply === null ? [] : reply.versions.map((_item, index) => index + 1)),
        [reply]
    );

    const handleSelectVersion = useCallback(
        (num: number) => {
            host.ui.haptic.selection();
            setSelectedVersion(num);
            const latest = reply?.currentVersion ?? reply?.versionCount ?? num;
            setManuallyPinned(num !== latest);
            if (readyNewVersion === num) {
                setReadyNewVersion(null);
            }
            setCopiedBody(false);
        },
        [host, reply, readyNewVersion]
    );

    const handleCopyBody = useCallback(() => {
        if (version === null) return;
        const textToCopy = version.text !== '' ? version.text : (version.richAnswerMarkdown ?? '');
        if (textToCopy === '') return;
        void copyTextToClipboard(textToCopy).then((ok) => {
            if (!ok) return;
            host.ui.haptic.impact('light');
            setCopiedBody(true);
        });
    }, [version, host]);

    const shareTarget = useMemo<ShareTarget | null>(
        () =>
            version === null
                ? null
                : { kind: 'reply', chatId, firstMessageId, versionId: version.versionId },
        [chatId, firstMessageId, version]
    );

    const metricsDiagnostics = useMemo(
        () => (version?.metrics !== null && version?.metrics !== undefined ? diagnosticsSummaryOf(version.metrics) : null),
        [version]
    );

    const handleRetry = useCallback(() => {
        void replyQuery.refetch();
    }, [replyQuery]);

    if (replyQuery.isPending) {
        return (
            <div className={loadingRow}>
                <Spinner size="sm" label="加载回复详情" />
                <span>正在加载回复详情…</span>
            </div>
        );
    }

    if (replyQuery.isError || reply === null) {
        return (
            <ErrorState
                title="无法加载回复详情"
                message={describeReadFailureMessage(replyQuery.error)}
                onRetry={handleRetry}
                retrying={replyQuery.isFetching}
            />
        );
    }

    // Desktop D-Workbench Trace tab: Owner-only timing waterfall + tool call log
    if (paneMode === 'trace') {
        if (!isOwner) {
            return (
                <div className={replyStack}>
                    <Card>
                        <EmptyState
                            title="耗时追踪仅机主可见"
                            description="底层耗时瀑布图、工具调用与运行时诊断仅向机主开放。"
                        />
                    </Card>
                    <Link
                        className={detailInlineLink}
                        to={`/c/${chatId}/replies/${firstMessageId}`}
                    >
                        打开完整回复详情 ›
                    </Link>
                </div>
            );
        }
        return (
            <div className={replyStack}>
                {version === null ? (
                    <EmptyState title="暂无可追踪的回复版本" />
                ) : (
                    <>
                        {version.metrics !== null ? (
                            <Card>
                                <ReplyTraceWaterfall metrics={version.metrics} tools={version.tools} />
                            </Card>
                        ) : (
                            <Card>
                                <EmptyState
                                    title="无耗时指标"
                                    description="这一版没有写入 reply_metrics 记录，无法绘制耗时瀑布图。"
                                />
                            </Card>
                        )}

                        {hasToolRecords(version.tools) ? (
                            <Card>
                                <div className={replyStack}>
                                    <strong>工具调用明细</strong>
                                    <ReplyToolsPanel tools={version.tools} />
                                </div>
                            </Card>
                        ) : null}

                        <Link
                            className={detailInlineLink}
                            to={`/c/${chatId}/replies/${firstMessageId}`}
                        >
                            打开完整回复详情 ›
                        </Link>
                    </>
                )}
            </div>
        );
    }

    const hasCheckpoint =
        version?.metrics !== null &&
        version?.metrics !== undefined &&
        version.metrics.checkpointRounds !== null &&
        version.metrics.checkpointRounds > 0;

    return (
        <div className={replyStack}>
            {reply.generating ? (
                <div className={streamingBanner} role="status" aria-live="polite">
                    <div className={headerBadges}>
                        <Badge tone="warning" pulse>
                            正在生成中 · 实时更新
                        </Badge>
                        <LiveModeBadge mode={live.mode} />
                        {elapsedSeconds > 0 ? (
                            <span className={joinClassNames(hintText, monoText)}>
                                已等待 {formatElapsed(elapsedSeconds * 1000)}
                            </span>
                        ) : null}
                    </div>
                    <Button variant="secondary" size="sm" onClick={live.refreshNow}>
                        立即刷新
                    </Button>
                </div>
            ) : null}

            {reply.versions.length === 0 ? (
                <Card>
                    {reply.generating ? (
                        <div className={skeletonStack} aria-label="等待流式内容">
                            <p className={hintText}>回复正在生成中，内容落盘后会自动展示…</p>
                            <div className={skeletonLine} />
                            <div className={joinClassNames(skeletonLine, skeletonLineShort)} />
                        </div>
                    ) : (
                        <EmptyState title="这条回复没有留下版本" />
                    )}
                </Card>
            ) : (
                <>
                    <Card>
                        <div className={replyStack}>
                            <div className={versionPicker} role="tablist" aria-label="回复版本">
                                {versionNumbers.map((num) => {
                                    const active = num === effectiveSelected;
                                    const isCurrent = num === reply.currentVersion;
                                    return (
                                        <button
                                            key={num}
                                            type="button"
                                            role="tab"
                                            aria-selected={active}
                                            className={joinClassNames(versionChip, active && versionChipActive)}
                                            onClick={() => handleSelectVersion(num)}
                                        >
                                            <span>v{num}</span>
                                            {isCurrent ? <span>*</span> : null}
                                        </button>
                                    );
                                })}
                                {readyNewVersion !== null ? (
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                        onClick={() => handleSelectVersion(readyNewVersion)}
                                    >
                                        新版本 v{readyNewVersion} 已就绪
                                    </Button>
                                ) : null}
                            </div>

                            {version !== null ? (
                                <>
                                    <div className={headerBadges}>
                                        <Badge tone="accent">
                                            <span className={monoText}>{version.model ?? '模型未知'}</span>
                                        </Badge>
                                        <Badge tone="neutral">
                                            <span className={monoText}>{formatDateTime(version.createdAt)}</span>
                                        </Badge>
                                        {isOwner && reply.commandType !== null ? (
                                            <Badge tone="neutral">
                                                <span className={monoText}>{reply.commandType}</span>
                                            </Badge>
                                        ) : null}
                                        {!isOwner && version.metrics !== null ? (
                                            <Badge tone="neutral">
                                                <span className={monoText}>
                                                    估算 {formatUsd(version.metrics.costUsd)}
                                                    {version.metrics.imageGenerations > 0
                                                        ? `（含生图 ${formatUsd(version.metrics.imageCostUsd)}）`
                                                        : ''}
                                                    {' · '}
                                                    {pricingNoteOf(
                                                        version.metrics.pricing,
                                                        version.metrics.priorityAtStandardPrice
                                                    )}
                                                </span>
                                            </Badge>
                                        ) : null}
                                        {version.wasStoppedByUser ? <Badge tone="warning">已停止</Badge> : null}
                                        {hasCheckpoint ? (
                                            <Badge tone="accent">
                                                断点 {version.metrics?.checkpointRounds} 轮 · 去 TG 继续
                                            </Badge>
                                        ) : null}
                                    </div>

                                    {!isOwner && hasCheckpoint ? (
                                        <div className={resumableNotice} role="status">
                                            <span>
                                                已保存 {version.metrics?.checkpointRounds} 轮断点：在 Telegram 原消息下方点「继续」即可续写。
                                            </span>
                                        </div>
                                    ) : null}

                                    {shareTarget !== null ? (
                                        <ShareBar
                                            key={version.versionId}
                                            target={shareTarget}
                                            chatName={chatName}
                                            versionLabel={effectiveSelected}
                                            confirmMessage={null}
                                        />
                                    ) : null}

                                    {isOwner && version.metrics !== null ? (
                                        <ReplyTraceWaterfall metrics={version.metrics} tools={version.tools} />
                                    ) : null}

                                    {isOwner ? (
                                        version.metrics === null ? (
                                            <p className={hintText}>
                                                这一版没有指标（生成于指标上线之前，或指标写入失败）
                                            </p>
                                        ) : (
                                            <CollapsiblePanel
                                                title="回复指标与运行时诊断"
                                                badges={metricsDiagnostics?.badges ?? []}
                                                defaultOpen={(metricsDiagnostics?.alertCount ?? 0) > 0}
                                            >
                                                <ReplyMetricsPanel metrics={version.metrics} />
                                            </CollapsiblePanel>
                                        )
                                    ) : null}
                                </>
                            ) : null}
                        </div>
                    </Card>

                    {version !== null ? (
                        <Card>
                            <div className={replyStack}>
                                <div className={inlineRow}>
                                    <strong>正文</strong>
                                    {version.text !== '' ||
                                    (version.richAnswerMarkdown !== undefined &&
                                        version.richAnswerMarkdown !== '') ? (
                                        <Button variant="ghost" size="sm" onClick={handleCopyBody}>
                                            {copiedBody ? '已复制正文' : '复制正文'}
                                        </Button>
                                    ) : null}
                                </div>
                                <ReplyVersionBody
                                    version={version}
                                    focusWidget={focusWidget}
                                    isOwner={isOwner}
                                />
                                {member && reply.rootId !== null ? (
                                    <div className={quickActionRow}>
                                        <Link
                                            className={joinClassNames(quickActionPill, quickActionPillNeutral)}
                                            to={`/c/${chatId}/conv/${reply.rootId}/workspace`}
                                        >
                                            打开本树工作区
                                        </Link>
                                    </div>
                                ) : null}
                            </div>
                        </Card>
                    ) : null}
                </>
            )}

            {showParentConversationLink && reply.rootId !== null ? (
                <Card padding="sm">
                    <Link
                        className={detailInlineLink}
                        to={`/c/${chatId}/conv/${reply.rootId}`}
                    >
                        查看所在会话 #{reply.rootId} ›
                    </Link>
                </Card>
            ) : null}
        </div>
    );
};
