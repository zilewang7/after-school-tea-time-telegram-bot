import { useMemo } from 'react';
import { Link, useParams } from 'react-router';
import { Badge, Card, SectionHeader, type BadgeTone } from '../../ui';
import {
    cardDescription,
    cardHeader,
    cardInner,
    cardLink,
    cardTitle,
    grid,
    hubContainer,
} from './chat-hub-page.module.css';

interface HubCapabilityItem {
    readonly key: string;
    readonly title: string;
    readonly description: string;
    readonly statusLabel: string;
    readonly tone: BadgeTone;
    readonly segment: string;
}

const HUB_CAPABILITIES: readonly HubCapabilityItem[] = [
    {
        key: 'studio',
        title: '视觉工坊',
        description: '/pic 与 /vid 参数创作及本群作品画廊',
        statusLabel: '创作',
        tone: 'accent',
        segment: 'studio',
    },
    {
        key: 'history',
        title: '历史归档',
        description: 'Luoxu 免 token 全文与 OCR 检索',
        statusLabel: '归档',
        tone: 'neutral',
        segment: 'history',
    },
    {
        key: 'notepad',
        title: '小本本',
        description: '群长期备忘条目与审计记录',
        statusLabel: '备忘',
        tone: 'success',
        segment: 'notepad',
    },
    {
        key: 'tasks',
        title: '定时任务',
        description: '提醒与周期调度任务管理',
        statusLabel: '调度',
        tone: 'warning',
        segment: 'tasks',
    },
    {
        key: 'shares',
        title: '本群分享',
        description: '公开链接浏览统计与一键撤销',
        statusLabel: '分享',
        tone: 'neutral',
        segment: 'shares',
    },
    {
        key: 'jailbreak',
        title: '破甲会话',
        description: '/jb 策略会话列表与剩余 TTL',
        statusLabel: '策略',
        tone: 'danger',
        segment: 'jailbreak',
    },
];

/** Chat capability hub (/c/:chatId/hub) presenting the 2-column capability matrix (Decision 5A). */
export const ChatHubPage = () => {
    const { chatId } = useParams();
    const resolvedChatId = chatId ?? 'unknown';

    const capabilityCards = useMemo(
        () =>
            HUB_CAPABILITIES.map((item) => ({
                ...item,
                to: `/c/${resolvedChatId}/${item.segment}`,
            })),
        [resolvedChatId]
    );

    return (
        <section className={hubContainer} aria-label="群能力中枢">
            <SectionHeader
                title="群能力中枢"
                subtitle={`聊天 ${resolvedChatId} · 选择工作台`}
            />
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
                            </div>
                        </Card>
                    </Link>
                ))}
            </div>
        </section>
    );
};
