import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import type { HistoryStatsResponse } from '../../contracts';
import { panelQueryKeys, usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Badge, Card, SectionHeader, type BadgeTone } from '../../ui';
import {
    cardDescription,
    cardHeader,
    cardInner,
    cardLink,
    cardMetric,
    cardTile,
    cardTileDisabled,
    cardTitle,
    cardToolShortcut,
    grid,
    hubContainer,
    quickLinkPill,
    quickLinksCard,
    quickLinksRow,
    quickLinksTitle,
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

interface HubCapabilityCardView {
    readonly key: string;
    readonly title: string;
    readonly description: string;
    readonly statusLabel: string;
    readonly tone: BadgeTone;
    readonly metricText: string | null;
    readonly to: string;
    readonly disabled: boolean;
    readonly enableToolsLink: boolean;
}

export interface ChatHubPageProps {
    readonly chatId?: number;
}

/**
 * Chat capability hub (`/c/:chatId/hub`) with live summary strip, 6-card
 * Phase 2/3 capability matrix (Decision 5A), and direct workbench shortcuts.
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
        queryKey: panelQueryKeys.chatConversations(safeChatId),
        queryFn: ({ signal }) => api.getConversations(safeChatId, null, signal),
        enabled: numericChatId !== null,
        retry: false,
    });

    const openIssuesFilter = useMemo(
        () => ({ chatId: safeChatId, status: 'open' as const, limit: 1 }),
        [safeChatId]
    );

    const openIssuesQuery = useQuery({
        queryKey: panelQueryKeys.issues(openIssuesFilter),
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

    const enabledToolsCount = useMemo(
        () => (detail === undefined ? null : detail.tools.filter((entry) => entry.enabled).length),
        [detail]
    );

    const latestConversationRootId = conversationsData?.conversations[0]?.rootId ?? null;
    const workspaceToolEnabled = toolEnabledByKey.get('workspace');

    const capabilityCards = useMemo<readonly HubCapabilityCardView[]>(() => {
        const imageEnabled = toolEnabledByKey.get('image');
        const historyEnabled = toolEnabledByKey.get('history');
        const notepad = detail?.notepadSummary;

        const notepadDisabled = notepad !== undefined && !notepad.toolEnabled;
        const notepadBadge: { readonly label: string; readonly tone: BadgeTone } =
            notepad === undefined
                ? { label: '备忘', tone: 'success' }
                : notepadDisabled
                  ? { label: '未开启', tone: 'neutral' }
                  : notepad.readOnly
                    ? { label: '模型只读', tone: 'warning' }
                    : { label: `${notepad.count}/${notepad.maxEntries}`, tone: 'success' };

        const notepadMetric =
            notepad === undefined
                ? null
                : `共 ${notepad.count} 条 · 置顶 ${notepad.pinnedCount} 条`;

        const schedulerToolEnabled = toolEnabledByKey.get('scheduler');
        const effectiveTasksCount = tasksData?.activeCount ?? detail?.activeTasksCount;
        const effectiveTasksEnabled = tasksData?.enabled ?? schedulerToolEnabled;
        const tasksDisabled = effectiveTasksEnabled === false;

        const tasksBadge: { readonly label: string; readonly tone: BadgeTone } =
            effectiveTasksEnabled === undefined && effectiveTasksCount === undefined
                ? { label: '调度', tone: 'warning' }
                : effectiveTasksEnabled === false
                  ? { label: '未开启', tone: 'neutral' }
                  : (effectiveTasksCount ?? 0) > 0
                    ? { label: `${effectiveTasksCount ?? 0} 待执行`, tone: 'accent' }
                    : { label: '空闲', tone: 'success' };

        const tasksMetric =
            tasksData !== undefined
                ? tasksData.enabled
                    ? `配额 ${tasksData.activeCount}/${tasksData.maxPerChat}`
                    : '前往设置开启定时任务工具'
                : effectiveTasksEnabled === false
                  ? '前往设置开启定时任务工具'
                  : effectiveTasksCount !== undefined
                    ? `当前待执行 ${effectiveTasksCount} 条`
                    : null;

        const historyDisabled = historyEnabled === false;
        const historyStatusLabel =
            historyEnabled === undefined
                ? '归档'
                : !historyEnabled
                  ? '未开启'
                  : detail?.chat.access === 'observer'
                    ? '仅成员'
                    : historyStats !== undefined
                      ? historyStats.indexed
                          ? '已索引'
                          : '未索引'
                      : '检索已开';

        const historyMetric =
            historyDisabled
                ? '需在工具矩阵开启历史检索'
                : detail?.chat.access === 'observer'
                  ? '观察者不可读取群历史正文'
                  : historyStats !== undefined && historyStats.indexed
                    ? `已归档 ${historyStats.messages.toLocaleString()} 条消息`
                    : null;

        const studioDisabled = imageEnabled === false;

        return [
            {
                key: 'history',
                title: '历史归档',
                description: 'Luoxu 免 token 全文、发言人、OCR 与上下文检索',
                statusLabel: historyStatusLabel,
                tone:
                    historyEnabled === true && detail?.chat.access !== 'observer'
                        ? 'success'
                        : 'neutral',
                metricText: historyMetric,
                to: `/c/${resolvedChatId}/history`,
                disabled: historyDisabled,
                enableToolsLink: historyDisabled,
            },
            {
                key: 'tasks',
                title: '定时任务',
                description: '一次性提醒、周期调度与 cron 任务管理',
                statusLabel: tasksBadge.label,
                tone: tasksBadge.tone,
                metricText: tasksMetric,
                to: `/c/${resolvedChatId}/tasks`,
                disabled: tasksDisabled,
                enableToolsLink: tasksDisabled,
            },
            {
                key: 'notepad',
                title: '小本本',
                description: '群长期备忘条目、标签筛选与审计恢复',
                statusLabel: notepadBadge.label,
                tone: notepadBadge.tone,
                metricText: notepadMetric,
                to: `/c/${resolvedChatId}/notepad`,
                disabled: notepadDisabled,
                enableToolsLink: notepadDisabled,
            },
            {
                key: 'shares',
                title: '本群分享',
                description: '本群公开分享链接浏览统计与一键撤销',
                statusLabel: '分享中心',
                tone: 'accent',
                metricText: '防外泄管控与快速复制链接',
                to: `/c/${resolvedChatId}/shares`,
                disabled: false,
                enableToolsLink: false,
            },
            {
                key: 'studio',
                title: '视觉工坊',
                description: '/pic 与 /vid 参数创作及本群作品画廊',
                statusLabel:
                    imageEnabled === undefined ? '创作' : imageEnabled ? '生图已开' : '未开启',
                tone: studioDisabled ? 'neutral' : 'accent',
                metricText: studioDisabled ? '生图工具未开启' : null,
                to: `/c/${resolvedChatId}/studio`,
                disabled: studioDisabled,
                enableToolsLink: studioDisabled,
            },
            {
                key: 'jailbreak',
                title: '破甲会话',
                description: '/jb 策略会话列表与剩余 TTL',
                statusLabel: '策略',
                tone: 'danger',
                metricText: null,
                to: `/c/${resolvedChatId}/jailbreak`,
                disabled: false,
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

    const subtitle =
        detail !== undefined
            ? `${detail.chat.title ?? `聊天 ${resolvedChatId}`} · 模型 ${detail.effectiveModel}`
            : `聊天 ${resolvedChatId} · 选择工作台`;

    return (
        <section className={hubContainer} aria-label="群能力中枢">
            <SectionHeader
                title="群能力中枢"
                subtitle={subtitle}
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

            {/* 6-Card Capability Matrix */}
            <div className={grid}>
                {capabilityCards.map((item) => (
                    <Card
                        key={item.key}
                        variant="default"
                        padding="md"
                        className={joinClassNames(cardTile, item.disabled && cardTileDisabled)}
                    >
                        <div className={cardInner}>
                            <Link to={item.to} className={cardLink}>
                                <div className={cardInner}>
                                    <div className={cardHeader}>
                                        <h3 className={cardTitle}>{item.title}</h3>
                                        <Badge tone={item.tone}>{item.statusLabel}</Badge>
                                    </div>
                                    <p className={cardDescription}>{item.description}</p>
                                    {item.metricText !== null ? (
                                        <p className={cardMetric}>{item.metricText}</p>
                                    ) : null}
                                </div>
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
                    </Card>
                ))}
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
                            {enabledToolsCount !== null && detail !== undefined
                                ? ` (${enabledToolsCount}/${detail.tools.length})`
                                : ''}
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
