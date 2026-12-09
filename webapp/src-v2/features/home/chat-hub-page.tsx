import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import {
    THINKING_EFFORT_DEFAULT_LABEL,
    THINKING_EFFORT_OFF,
    THINKING_EFFORT_OFF_LABEL,
    thinkingEffortLabel,
    type HistoryStatsResponse,
} from '../../contracts';
import { panelQueryKeys, usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Badge, Card, SectionHeader } from '../../ui';
import {
    cardBigValue,
    cardBigValueMuted,
    cardDescription,
    cardHeader,
    cardIcon,
    cardInner,
    cardLink,
    cardMetric,
    cardTile,
    cardTileDisabled,
    cardTileJb,
    cardTitle,
    cardToolShortcut,
    cardTopRow,
    cardTopRowJb,
    cardTopRowMuted,
    grid,
    hubContainer,
    pipelineBar,
    pipelineHero,
    pipelineHeroAction,
    pipelineHeroHead,
    pipelineHeroTitle,
    pipelineSegModel,
    pipelineSegOutput,
    pipelineSegTools,
    pipelineSegTrigger,
    pipelineSummary,
    quickLinkPill,
    quickLinksCard,
    quickLinksRow,
    quickLinksTitle,
    scopePill,
    scopePillMuted,
    scopePillTree,
    statusBadges,
    summaryHint,
    summaryLabel,
    summaryLink,
    summaryStrip,
    summaryValue,
} from './chat-hub-page.module.css';

const CHAT_ID_PATTERN = /^-?\d+$/;

const parseChatId = (raw: string | undefined): number | null => {
    if (raw === undefined || !CHAT_ID_PATTERN.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
};

type HubCardKind = 'default' | 'disabled' | 'jb';

interface HubCapabilityCardView {
    readonly key: string;
    readonly title: string;
    readonly scopeLabel: string;
    readonly bigValue: string;
    readonly description: string;
    readonly metricText: string | null;
    readonly to: string;
    readonly kind: HubCardKind;
    readonly iconPath: string;
    readonly enableToolsLink: boolean;
}

const HUB_ICON_PATHS = {
    studio: 'M3 5h18v14H3zM8 10a1 1 0 100-2M21 16l-5-5-9 8',
    history: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
    notepad: 'M6 3h12v18H6zM9 8h6M9 12h6M9 16h3',
    tasks: 'M4 5h16v15H4zM4 10h16M9 3v4M15 3v4',
    shares: 'M12 15V3M7 8l5-5 5 5M5 13v7h14v-7',
    jailbreak: 'M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z',
} as const;

const formatThinkingSummary = (effort: string | null | undefined): string => {
    if (effort === undefined || effort === null) return THINKING_EFFORT_DEFAULT_LABEL;
    if (effort === THINKING_EFFORT_OFF) return THINKING_EFFORT_OFF_LABEL;
    return thinkingEffortLabel(effort);
};

export interface ChatHubPageProps {
    readonly chatId?: number;
}

/**
 * Chat capability hub (`/c/:chatId/hub`) matching Direction-A `Hub.dc.html`:
 * Capability Pipeline hero strip, live KPI summary row, 2-col (mobile) / 3-col (desktop)
 * 6-card capability matrix with explicit scope tags, and direct workbench shortcuts.
 */
export const ChatHubPage = ({ chatId: chatIdProp }: ChatHubPageProps = {}) => {
    const { chatId: rawChatId } = useParams();
    const numericChatId = useMemo(
        () => chatIdProp ?? parseChatId(rawChatId),
        [chatIdProp, rawChatId]
    );
    const resolvedChatId = numericChatId !== null ? String(numericChatId) : (rawChatId ?? 'unknown');
    const api = usePanelApi();

    const safeChatId = numericChatId ?? 0;

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(safeChatId),
        queryFn: ({ signal }) => api.getChatDetail(safeChatId, signal),
        enabled: numericChatId !== null,
        retry: false,
    });

    const tasksQuery = useQuery({
        queryKey: panelQueryKeys.chatScheduledTasks(safeChatId, 'active'),
        queryFn: ({ signal }) => api.getChatScheduledTasks(safeChatId, 'active', signal),
        enabled: numericChatId !== null,
        retry: false,
    });

    const conversationsQuery = useQuery({
        queryKey: [...panelQueryKeys.chatConversations(safeChatId), 'summary'] as const,
        queryFn: ({ signal }) => api.getConversations(safeChatId, null, signal),
        enabled: numericChatId !== null,
        retry: false,
    });

    const openIssuesFilter = useMemo(
        () => ({ chatId: safeChatId, status: 'open' as const, limit: 1 }),
        [safeChatId]
    );

    const openIssuesQuery = useQuery({
        queryKey: [...panelQueryKeys.issues(openIssuesFilter), 'summary'] as const,
        queryFn: ({ signal }) => api.getIssues(openIssuesFilter, signal),
        enabled: numericChatId !== null,
        retry: false,
    });

    const detail = detailQuery.data;
    const tasksData = tasksQuery.data;
    const conversationsData = conversationsQuery.data;
    const openIssuesData = openIssuesQuery.data;

    const toolEnabledByKey = useMemo(() => {
        const map = new Map<string, boolean>();
        if (detail !== undefined) {
            for (const entry of detail.tools) {
                map.set(entry.key, entry.enabled);
            }
        }
        return map;
    }, [detail]);

    const isMember = detail?.chat.access === 'member';
    const historyToolEnabled = toolEnabledByKey.get('history') === true;

    const historyStatsQuery = useQuery({
        queryKey: ['panel', 'chats', safeChatId, 'history', 'stats'] as const,
        queryFn: ({ signal }) =>
            api.requestJson<HistoryStatsResponse>({
                method: 'GET',
                path: `/api/chats/${safeChatId}/history/stats`,
                signal,
            }),
        enabled: numericChatId !== null && isMember && historyToolEnabled,
        retry: false,
    });

    const historyStats = historyStatsQuery.data;

    const toolStats = useMemo(() => {
        if (detail === undefined) return null;
        let enabled = 0;
        let blocked = 0;
        let overrides = 0;
        for (const entry of detail.tools) {
            if (entry.enabled) enabled += 1;
            if (entry.blocked) blocked += 1;
            if (entry.override !== null) overrides += 1;
        }
        return { enabled, total: detail.tools.length, blocked, overrides };
    }, [detail]);

    const latestConversationRootId = conversationsData?.conversations[0]?.rootId ?? null;
    const workspaceToolEnabled = toolEnabledByKey.get('workspace');

    const capabilityCards = useMemo<readonly HubCapabilityCardView[]>(() => {
        const imageEnabled = toolEnabledByKey.get('image');
        const historyEnabled = toolEnabledByKey.get('history');
        const notepad = detail?.notepadSummary;
        const settingsLocked = detail?.settings.settingsLocked === true;

        const notepadDisabled = notepad !== undefined && !notepad.toolEnabled;
        const notepadBigValue =
            notepad === undefined
                ? '备忘'
                : notepadDisabled
                  ? '未开启'
                  : `${notepad.count}/${notepad.maxEntries}`;
        const notepadStateHint =
            notepad === undefined
                ? '群长期备忘条目与审计恢复'
                : notepadDisabled
                  ? '小本本工具关着 · 前往工具矩阵开启'
                  : `置顶 ${notepad.pinnedCount} · ${notepad.readOnly ? '模型只读' : '模型可写'}${settingsLocked ? ' · 成员已锁' : ''}`;

        const schedulerToolEnabled = toolEnabledByKey.get('scheduler');
        const effectiveTasksCount = tasksData?.activeCount ?? detail?.activeTasksCount;
        const effectiveTasksEnabled = tasksData?.enabled ?? schedulerToolEnabled;
        const tasksDisabled = effectiveTasksEnabled === false;

        const tasksBigValue =
            effectiveTasksEnabled === undefined && effectiveTasksCount === undefined
                ? '调度'
                : effectiveTasksEnabled === false
                  ? '未开启'
                  : (effectiveTasksCount ?? 0) > 0
                    ? `${effectiveTasksCount ?? 0} 待执行`
                    : '空闲';

        const tasksMetric =
            tasksData !== undefined
                ? tasksData.enabled
                    ? `配额 ${tasksData.activeCount}/${tasksData.maxPerChat}${tasksData.chatTimezone !== undefined ? ` · ${tasksData.chatTimezone}` : ''}`
                    : '定时任务工具未开启 · 已有任务照常运行'
                : effectiveTasksEnabled === false
                  ? '前往工具矩阵开启定时任务'
                  : effectiveTasksCount !== undefined
                    ? `当前待执行 ${effectiveTasksCount} 条`
                    : null;

        const historyDisabled = historyEnabled === false;
        const historyBigValue =
            historyEnabled === undefined
                ? '归档'
                : !historyEnabled
                  ? '未开启'
                  : detail?.chat.access === 'observer'
                    ? '仅成员'
                    : historyStats !== undefined
                      ? historyStats.indexed
                          ? historyStats.messages.toLocaleString()
                          : '未索引'
                      : '已开启';

        const historyMetric =
            historyDisabled
                ? '历史检索工具关着 · 去工具矩阵开启'
                : detail?.chat.access === 'observer'
                  ? '观察者不可读取群历史正文'
                  : historyStats !== undefined && historyStats.indexed
                    ? 'Luoxu 已索引 · 免 token 全文与 OCR'
                    : 'Luoxu 免 token 全文与 OCR 检索';

        const studioDisabled = imageEnabled === false;

        return [
            {
                key: 'studio',
                title: '视觉工坊',
                scopeLabel: '群级',
                bigValue:
                    imageEnabled === undefined ? '创作' : imageEnabled ? '生图已开' : '未开启',
                description: '/pic 与 /vid 参数创作及本群作品画廊',
                metricText: studioDisabled ? '生图工具未开启' : '参数表单与群画廊复用',
                to: `/c/${resolvedChatId}/studio`,
                kind: studioDisabled ? 'disabled' : 'default',
                iconPath: HUB_ICON_PATHS.studio,
                enableToolsLink: studioDisabled,
            },
            {
                key: 'history',
                title: '历史归档',
                scopeLabel: '群级',
                bigValue: historyBigValue,
                description: 'Luoxu 免 token 全文、发言人、OCR 与上下文',
                metricText: historyMetric,
                to: `/c/${resolvedChatId}/history`,
                kind: historyDisabled ? 'disabled' : 'default',
                iconPath: HUB_ICON_PATHS.history,
                enableToolsLink: historyDisabled,
            },
            {
                key: 'notepad',
                title: '小本本',
                scopeLabel: '群级',
                bigValue: notepadBigValue,
                description: notepadStateHint,
                metricText:
                    notepad !== undefined
                        ? `共 ${notepad.count} 条 · 置顶 ${notepad.pinnedCount} 条`
                        : null,
                to: `/c/${resolvedChatId}/notepad`,
                kind: notepadDisabled ? 'disabled' : 'default',
                iconPath: HUB_ICON_PATHS.notepad,
                enableToolsLink: notepadDisabled,
            },
            {
                key: 'tasks',
                title: '定时任务',
                scopeLabel: '群级',
                bigValue: tasksBigValue,
                description: '一次性提醒、周期调度与 Cron 任务管理',
                metricText: tasksMetric,
                to: `/c/${resolvedChatId}/tasks`,
                kind: tasksDisabled ? 'disabled' : 'default',
                iconPath: HUB_ICON_PATHS.tasks,
                enableToolsLink: tasksDisabled,
            },
            {
                key: 'shares',
                title: '本群分享',
                scopeLabel: '群级',
                bigValue: '分享中心',
                description: '本群公开分享链接浏览统计与一键撤销',
                metricText: '防外泄管控与快速复制链接',
                to: `/c/${resolvedChatId}/shares`,
                kind: 'default',
                iconPath: HUB_ICON_PATHS.shares,
                enableToolsLink: false,
            },
            {
                key: 'jailbreak',
                title: '破甲会话',
                scopeLabel: '树级索引',
                bigValue: '/jb 树级',
                description: '/jb 绑在单棵对话树上（7 天滑动 TTL），这里只是索引',
                metricText: '查看策略模板与单树状态',
                to: `/c/${resolvedChatId}/jailbreak`,
                kind: 'jb',
                iconPath: HUB_ICON_PATHS.jailbreak,
                enableToolsLink: false,
            },
        ];
    }, [detail, historyStats, resolvedChatId, tasksData, toolEnabledByKey]);

    const conversationCountText = useMemo(() => {
        if (conversationsData === undefined) return '—';
        const count = conversationsData.conversations.length;
        return conversationsData.nextBefore !== null ? `${count}+` : String(count);
    }, [conversationsData]);

    const openIssuesCountText =
        openIssuesData === undefined ? '—' : String(openIssuesData.matched);

    const replies7dText =
        detail === undefined ? '—' : detail.summary === null ? '0' : String(detail.summary.replies);

    const historyStripValue = useMemo(() => {
        if (detail === undefined) return '—';
        if (detail.chat.access === 'observer') return '仅成员';
        if (!historyToolEnabled) return '未开启';
        if (historyStats === undefined) return '已开启';
        return historyStats.indexed ? historyStats.messages.toLocaleString() : '未索引';
    }, [detail, historyStats, historyToolEnabled]);

    const pipelineLine = useMemo(() => {
        if (detail === undefined || toolStats === null) {
            return `聊天 ${resolvedChatId} · 正在加载能力管线状态…`;
        }
        const parts = [
            detail.effectiveModel,
            `思考 ${formatThinkingSummary(detail.settings.thinkingEffort)}`,
            `工具 ${toolStats.enabled}/${toolStats.total} 开`,
        ];
        if (toolStats.blocked > 0) parts.push(`${toolStats.blocked} 受限`);
        if (toolStats.overrides > 0) parts.push(`${toolStats.overrides} 个覆写`);
        return parts.join(' · ');
    }, [detail, resolvedChatId, toolStats]);

    const chatTitle = detail?.chat.title ?? `聊天 ${resolvedChatId}`;

    return (
        <section className={hubContainer} aria-label="群能力中枢">
            <SectionHeader
                title="能力"
                subtitle={chatTitle}
                action={
                    detail !== undefined ? (
                        <div className={statusBadges}>
                            {detail.settings.paused ? <Badge tone="warning">已暂停</Badge> : null}
                            {detail.settings.settingsLocked ? <Badge tone="danger">已锁定</Badge> : null}
                            {detail.chat.access === 'observer' ? (
                                <Badge tone="neutral">只读观察</Badge>
                            ) : null}
                        </div>
                    ) : null
                }
            />

            {/* Capability Pipeline Hero Card (Hub.dc.html) */}
            <Link to={`/c/${resolvedChatId}/settings`} className={pipelineHero}>
                <div className={pipelineHeroHead}>
                    <span className={scopePill}>群级</span>
                    <h3 className={pipelineHeroTitle}>能力管线</h3>
                    <span className={pipelineHeroAction}>配置 ›</span>
                </div>
                <div className={pipelineBar} aria-hidden="true">
                    <span className={pipelineSegTrigger} />
                    <span className={pipelineSegModel} />
                    <span className={pipelineSegTools} />
                    <span className={pipelineSegOutput} />
                </div>
                <p className={pipelineSummary}>{pipelineLine}</p>
            </Link>

            {/* Live overview counts strip */}
            <div className={summaryStrip} aria-label="本群实时摘要">
                <Link to={`/c/${resolvedChatId}/conv`} className={summaryLink}>
                    <span className={summaryLabel}>近期会话与文件</span>
                    <span className={summaryValue}>{conversationCountText}</span>
                    <span className={summaryHint}>7日回复 {replies7dText} 条</span>
                </Link>

                <Link to={`/c/${resolvedChatId}/history`} className={summaryLink}>
                    <span className={summaryLabel}>历史归档</span>
                    <span className={summaryValue}>{historyStripValue}</span>
                    <span className={summaryHint}>
                        {historyToolEnabled ? 'Luoxu 全文与 OCR 检索 ›' : '可在工具矩阵开启'}
                    </span>
                </Link>

                <Link to={`/c/${resolvedChatId}/tasks`} className={summaryLink}>
                    <span className={summaryLabel}>待执行任务</span>
                    <span className={summaryValue}>
                        {tasksData !== undefined
                            ? String(tasksData.activeCount)
                            : detail?.activeTasksCount !== undefined
                              ? String(detail.activeTasksCount)
                              : '—'}
                    </span>
                    <span className={summaryHint}>
                        {tasksData === undefined
                            ? detail?.activeTasksCount !== undefined
                                ? '提醒与周期调度 ›'
                                : '定时提醒与周期调度'
                            : tasksData.enabled
                              ? `上限 ${tasksData.maxPerChat} 条`
                              : '工具未开启'}
                    </span>
                </Link>

                <Link to={`/c/${resolvedChatId}/issues`} className={summaryLink}>
                    <span className={summaryLabel}>待处理反馈</span>
                    <span className={summaryValue}>{openIssuesCountText}</span>
                    <span className={summaryHint}>查看与提交反馈 ›</span>
                </Link>
            </div>

            {/* 6-Card Capability Matrix (Direction-A Hub grid, zero nested anchors) */}
            <div className={grid}>
                {capabilityCards.map((item) => {
                    const isJb = item.kind === 'jb';
                    const isDisabled = item.kind === 'disabled';
                    return (
                        <article
                            key={item.key}
                            className={joinClassNames(
                                cardTile,
                                isDisabled && cardTileDisabled,
                                isJb && cardTileJb
                            )}
                        >
                            <div className={cardInner}>
                                <Link to={item.to} className={cardLink}>
                                    <div
                                        className={joinClassNames(
                                            cardTopRow,
                                            isJb && cardTopRowJb,
                                            isDisabled && cardTopRowMuted
                                        )}
                                    >
                                        <svg
                                            className={cardIcon}
                                            viewBox="0 0 24 24"
                                            fill="none"
                                            stroke="currentColor"
                                            strokeWidth={1.8}
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                            aria-hidden="true"
                                        >
                                            <path d={item.iconPath} />
                                        </svg>
                                        <span
                                            className={joinClassNames(
                                                scopePill,
                                                isJb && scopePillTree,
                                                isDisabled && scopePillMuted
                                            )}
                                            style={{ marginLeft: 'auto' }}
                                        >
                                            {item.scopeLabel}
                                        </span>
                                    </div>
                                    <div className={cardHeader}>
                                        <h3 className={cardTitle}>{item.title}</h3>
                                    </div>
                                    <p
                                        className={joinClassNames(
                                            cardBigValue,
                                            isDisabled && cardBigValueMuted
                                        )}
                                    >
                                        {item.bigValue}
                                    </p>
                                    <p className={cardDescription}>{item.description}</p>
                                    {item.metricText !== null ? (
                                        <p className={cardMetric}>{item.metricText}</p>
                                    ) : null}
                                </Link>
                                {item.enableToolsLink ? (
                                    <Link
                                        to={`/c/${resolvedChatId}/settings/tools`}
                                        className={cardToolShortcut}
                                    >
                                        去工具矩阵开启 ›
                                    </Link>
                                ) : null}
                            </div>
                        </article>
                    );
                })}
            </div>

            {/* Quick config, workspace & stats shortcuts */}
            <Card variant="subtle" padding="md">
                <div className={quickLinksCard}>
                    <p className={quickLinksTitle}>快捷直达</p>
                    <div className={quickLinksRow}>
                        <Link to={`/c/${resolvedChatId}/conv`} className={quickLinkPill}>
                            会话树
                        </Link>
                        {isMember && latestConversationRootId !== null ? (
                            <Link
                                to={`/c/${resolvedChatId}/conv/${latestConversationRootId}/workspace`}
                                className={quickLinkPill}
                            >
                                工作区文件 (#{latestConversationRootId})
                                {workspaceToolEnabled === false ? ' · 未开工具' : ''}
                            </Link>
                        ) : null}
                        <Link to={`/c/${resolvedChatId}/settings`} className={quickLinkPill}>
                            基础设置
                        </Link>
                        <Link to={`/c/${resolvedChatId}/settings/tools`} className={quickLinkPill}>
                            工具矩阵
                            {toolStats !== null ? ` (${toolStats.enabled}/${toolStats.total})` : ''}
                        </Link>
                        <Link to={`/c/${resolvedChatId}/settings/audit`} className={quickLinkPill}>
                            改动审计
                        </Link>
                        <Link to={`/c/${resolvedChatId}/stats`} className={quickLinkPill}>
                            群统计
                        </Link>
                        <Link to={`/c/${resolvedChatId}/issues`} className={quickLinkPill}>
                            群反馈 ({openIssuesCountText})
                        </Link>
                    </div>
                </div>
            </Card>
        </section>
    );
};
