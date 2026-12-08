import { useCallback, useMemo } from 'react';
import { Link, useParams } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import { formatDateTime } from '../../shared';
import { Badge, Card, ErrorState, SectionHeader, Spinner } from '../../ui';
import { useChatConfigQueries } from './chat-config-hooks';
import { auditKeyLabel, chatLabelOf, parseChatIdParam } from './chat-config-utils';
import { ChatSettingsForm } from './chat-settings-form';
import {
    badgesRow,
    desktopSplit,
    hint,
    loadingBox,
    navCardLink,
    navCardMeta,
    navCardTitle,
    page,
    stack,
} from './chat-config.module.css';

const EMPTY_MODELS: readonly string[] = [];
const EMPTY_TEMPLATES: readonly [] = [];

/** Per-chat settings page (/c/:chatId/settings) with real-time draft model recalculation and FIFO mutation queue. */
export const ChatSettingsPage = () => {
    const { chatId: rawChatId } = useParams();
    const chatId = useMemo(() => parseChatIdParam(rawChatId), [rawChatId]);
    const { meQuery, detailQuery, templatesQuery, catalogQuery } = useChatConfigQueries(chatId, {
        includeCatalog: true,
    });

    const handleReloadAll = useCallback(() => {
        void detailQuery.refetch();
        void templatesQuery.refetch();
    }, [detailQuery, templatesQuery]);

    const handleReloadTemplates = useCallback(() => {
        void templatesQuery.refetch();
    }, [templatesQuery]);

    if (chatId === null) {
        return (
            <section className={page} aria-label="聊天设置">
                <ErrorState title="无效的聊天 ID" message={`无法解析聊天标识：${rawChatId ?? '空'}`} />
            </section>
        );
    }

    if (detailQuery.isPending || meQuery.isPending) {
        return (
            <section className={page} aria-label="聊天设置">
                <SectionHeader title="聊天设置" subtitle={`聊天 ${chatId}`} />
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载聊天设置" />
                    <span>正在加载配置…</span>
                </div>
            </section>
        );
    }

    if (detailQuery.isError || meQuery.isError || detailQuery.data === undefined || meQuery.data === undefined) {
        const error = detailQuery.error ?? meQuery.error;
        const message = isPanelApiError(error) ? describeReadError(error) : '加载聊天配置失败';
        return (
            <section className={page} aria-label="聊天设置">
                <SectionHeader title="聊天设置" subtitle={`聊天 ${chatId}`} />
                <ErrorState message={message} onRetry={handleReloadAll} />
            </section>
        );
    }

    const detail = detailQuery.data;
    const me = meQuery.data;
    const chatTitle = chatLabelOf(detail.chat);
    const enabledToolsCount = detail.tools.filter((tool) => tool.enabled).length;
    const overriddenToolsCount = detail.tools.filter((tool) => tool.override !== null).length;
    const latestAudit = detail.recentAudit[0];

    const templatesStatus = templatesQuery.isPending
        ? 'loading'
        : templatesQuery.isError
          ? 'error'
          : 'success';
    const templatesError =
        templatesQuery.isError && isPanelApiError(templatesQuery.error)
            ? describeReadError(templatesQuery.error)
            : templatesQuery.isError
              ? '加载模板失败'
              : null;

    return (
        <section className={page} aria-label="聊天设置">
            <SectionHeader
                title="聊天设置"
                subtitle={chatTitle}
                action={
                    <div className={badgesRow}>
                        {detail.settings.paused ? <Badge tone="warning">已暂停</Badge> : null}
                        {detail.settings.settingsLocked ? <Badge tone="danger">已锁定</Badge> : null}
                        {detail.chat.access === 'observer' ? <Badge tone="neutral">只读观察</Badge> : null}
                    </div>
                }
            />

            <div className={desktopSplit}>
                <ChatSettingsForm
                    key={`${chatId}:${detail.settings.updatedAt}`}
                    chatId={chatId}
                    detail={detail}
                    models={me.models.length > 0 ? me.models : EMPTY_MODELS}
                    templatesStatus={templatesStatus}
                    templatesError={templatesError}
                    templates={templatesQuery.data?.templates ?? EMPTY_TEMPLATES}
                    catalogModels={catalogQuery.data?.models}
                    viewerId={me.user.id}
                    isOwner={me.isOwner}
                    onReloadAll={handleReloadAll}
                    onReloadTemplates={handleReloadTemplates}
                />

                <aside className={stack} aria-label="相关配置入口">
                    <Link to={`/c/${chatId}/settings/tools`} className={navCardLink}>
                        <div>
                            <p className={navCardTitle}>工具矩阵（{detail.tools.length} 组）</p>
                            <p className={navCardMeta}>
                                已开启 {enabledToolsCount}/{detail.tools.length} 组
                                {overriddenToolsCount > 0 ? ` · 面板覆盖 ${overriddenToolsCount} 项` : ' · 全部跟随环境'}
                            </p>
                        </div>
                        <span aria-hidden="true">›</span>
                    </Link>

                    <Link to={`/c/${chatId}/settings/audit`} className={navCardLink}>
                        <div>
                            <p className={navCardTitle}>设置改动审计</p>
                            <p className={navCardMeta}>
                                {latestAudit !== undefined
                                    ? `最近：${latestAudit.actorName} 改了${auditKeyLabel(latestAudit.key)}（${formatDateTime(latestAudit.createdAt)}）`
                                    : '查看本聊天全部配置历史'}
                            </p>
                        </div>
                        <span aria-hidden="true">›</span>
                    </Link>

                    <Card variant="subtle" padding="md">
                        <div className={stack}>
                            <p className={navCardTitle}>当前生效状态</p>
                            <p className={hint}>生效模型：{detail.effectiveModel}</p>
                            <p className={hint}>
                                上次更新：{formatDateTime(detail.settings.updatedAt)}
                            </p>
                        </div>
                    </Card>
                </aside>
            </div>
        </section>
    );
};
