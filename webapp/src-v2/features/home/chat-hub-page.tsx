import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { panelQueryKeys, usePanelApi } from '../../query';
import { Badge, Card, SectionHeader, type BadgeTone } from '../../ui';
import {
    cardDescription,
    cardHeader,
    cardInner,
    cardLink,
    cardMetric,
    cardTitle,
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
}

/** Chat capability hub (/c/:chatId/hub) with live summary counts and 2-column capability matrix (Decision 5A). */
export const ChatHubPage = () => {
    const { chatId: rawChatId } = useParams();
    const resolvedChatId = rawChatId ?? 'unknown';
    const numericChatId = useMemo(() => parseChatId(rawChatId), [rawChatId]);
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

    const enabledToolsCount = useMemo(
        () => (detail === undefined ? null : detail.tools.filter((entry) => entry.enabled).length),
        [detail]
    );

    const capabilityCards = useMemo<readonly HubCapabilityCardView[]>(() => {
        const imageEnabled = toolEnabledByKey.get('image');
        const historyEnabled = toolEnabledByKey.get('history');
        const notepad = detail?.notepadSummary;

        const notepadBadge: { readonly label: string; readonly tone: BadgeTone } =
            notepad === undefined
                ? { label: '备忘', tone: 'success' }
                : !notepad.toolEnabled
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

        return [
            {
                key: 'studio',
                title: '视觉工坊',
                description: '/pic 与 /vid 参数创作及本群作品画廊',
                statusLabel:
                    imageEnabled === undefined ? '创作' : imageEnabled ? '生图已开' : '未开启',
                tone: imageEnabled === false ? 'neutral' : 'accent',
                metricText: imageEnabled === false ? '工具矩阵中可开启生图' : null,
                to: `/c/${resolvedChatId}/studio`,
            },
            {
                key: 'history',
                title: '历史归档',
                description: 'Luoxu 免 token 全文与 OCR 检索',
                statusLabel:
                    historyEnabled === undefined ? '归档' : historyEnabled ? '检索已开' : '未开启',
                tone: historyEnabled === true ? 'success' : 'neutral',
                metricText: historyEnabled === false ? '需开启历史检索工具' : null,
                to: `/c/${resolvedChatId}/history`,
            },
            {
                key: 'notepad',
                title: '小本本',
                description: '群长期备忘条目与审计记录',
                statusLabel: notepadBadge.label,
                tone: notepadBadge.tone,
                metricText: notepadMetric,
                to: `/c/${resolvedChatId}/notepad`,
            },
            {
                key: 'tasks',
                title: '定时任务',
                description: '提醒与周期调度任务管理',
                statusLabel: tasksBadge.label,
                tone: tasksBadge.tone,
                metricText: tasksMetric,
                to: `/c/${resolvedChatId}/tasks`,
            },
            {
                key: 'shares',
                title: '本群分享',
                description: '公开链接浏览统计与一键撤销',
                statusLabel: '分享',
                tone: 'neutral',
                metricText: null,
                to: `/c/${resolvedChatId}/shares`,
            },
            {
                key: 'jailbreak',
                title: '破甲会话',
                description: '/jb 策略会话列表与剩余 TTL',
                statusLabel: '策略',
                tone: 'danger',
                metricText: null,
                to: `/c/${resolvedChatId}/jailbreak`,
            },
        ];
    }, [detail, resolvedChatId, tasksData, toolEnabledByKey]);

    const conversationCountText = useMemo(() => {
        if (conversationsData === undefined) return '—';
        const count = conversationsData.conversations.length;
        return conversationsData.nextBefore !== null ? `${count}+` : String(count);
    }, [conversationsData]);

    const openIssuesCountText =
        openIssuesData === undefined ? '—' : String(openIssuesData.matched);

    const replies7dText =
        detail === undefined ? '—' : detail.summary === null ? '0' : String(detail.summary.replies);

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
                            {detail.chat.access === 'observer' ? <Badge tone="neutral">只读观察</Badge> : null}
                        </div>
                    ) : null
                }
            />

            {/* Live overview counts strip */}
            <div className={summaryStrip} aria-label="本群实时摘要">
                <Link to={`/c/${resolvedChatId}/conv`} className={summaryLink}>
                    <span className={summaryLabel}>近期会话</span>
                    <span className={summaryValue}>{conversationCountText}</span>
                    <span className={summaryHint}>7日回复 {replies7dText} 条</span>
                </Link>

                <Link to={`/c/${resolvedChatId}/issues`} className={summaryLink}>
                    <span className={summaryLabel}>待处理反馈</span>
                    <span className={summaryValue}>{openIssuesCountText}</span>
                    <span className={summaryHint}>查看与提交反馈 ›</span>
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

                <Link to={`/c/${resolvedChatId}/settings`} className={summaryLink}>
                    <span className={summaryLabel}>模型与工具</span>
                    <span className={summaryValue}>
                        {detail === undefined ? '—' : detail.effectiveModel}
                    </span>
                    <span className={summaryHint}>
                        {enabledToolsCount !== null && detail !== undefined
                            ? `已开 ${enabledToolsCount}/${detail.tools.length} 组工具`
                            : '基础配置与开关'}
                    </span>
                </Link>
            </div>

            {/* 6-Card Capability Matrix */}
            <div className={grid}>
                {capabilityCards.map((item) => (
                    <Link key={item.key} to={item.to} className={cardLink}>
                        <Card variant="default" padding="md">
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
                        </Card>
                    </Link>
                ))}
            </div>

            {/* Quick config & stats shortcuts */}
            <Card variant="subtle" padding="md">
                <div className={quickLinksCard}>
                    <p className={quickLinksTitle}>快捷直达</p>
                    <div className={quickLinksRow}>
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
                            设置审计
                        </Link>
                        <Link to={`/c/${resolvedChatId}/stats`} className={quickLinkPill}>
                            群统计
                        </Link>
                    </div>
                </div>
            </Card>
        </section>
    );
};
