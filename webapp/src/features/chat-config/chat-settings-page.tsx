import { useCallback, useMemo } from 'react';
import { Link, useParams } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import { formatDateTime } from '../../shared';
import { Badge, ErrorState, SectionHeader, Spinner } from '../../ui';
import { useChatConfigQueries } from './chat-config-hooks';
import { chatLabelOf, parseChatIdParam } from './chat-config-utils';
import { ChatSettingsForm } from './chat-settings-form';
import {
    badgesRow,
    loadingBox,
    page,
    pipelineBreadcrumb,
    pipelineHeader,
    pipelineHeaderRow,
    pipelinePageTitle,
    pipelineRoleMeta,
    scopeBadgeChat,
} from './chat-config.module.css';

const EMPTY_MODELS: readonly string[] = [];
const EMPTY_TEMPLATES: readonly [] = [];

/** Per-chat Capability Pipeline page (/c/:chatId/settings) with 5 stages, 4-domain tool grid, and sticky Diff bar. */
export const ChatSettingsPage = () => {
    const { chatId: rawChatId } = useParams();
    const chatId = useMemo(() => parseChatIdParam(rawChatId), [rawChatId]);
    const { meQuery, detailQuery, templatesQuery, catalogQuery, toolStatsQuery } = useChatConfigQueries(chatId, {
        includeCatalog: true,
        includeToolStats: true,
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
            <section className={page} aria-label="能力管线">
                <ErrorState title="无效的聊天 ID" message={`无法解析聊天标识：${rawChatId ?? '空'}`} />
            </section>
        );
    }

    if (detailQuery.isPending || meQuery.isPending) {
        return (
            <section className={page} aria-label="能力管线">
                <SectionHeader title="能力管线" subtitle={`聊天 ${chatId}`} />
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载能力管线" />
                    <span>正在加载配置…</span>
                </div>
            </section>
        );
    }

    if (detailQuery.isError || meQuery.isError || detailQuery.data === undefined || meQuery.data === undefined) {
        const error = detailQuery.error ?? meQuery.error;
        const message = isPanelApiError(error) ? describeReadError(error) : '加载聊天配置失败';
        return (
            <section className={page} aria-label="能力管线">
                <SectionHeader title="能力管线" subtitle={`聊天 ${chatId}`} />
                <ErrorState message={message} onRetry={handleReloadAll} />
            </section>
        );
    }

    const detail = detailQuery.data;
    const me = meQuery.data;
    const chatTitle = chatLabelOf(detail.chat);
    const latestAudit = detail.recentAudit[0];

    const roleLabel =
        detail.chat.access === 'observer'
            ? '观察者'
            : me.isOwner
              ? '机主'
              : detail.settings.settingsLocked
                ? '成员 · 已锁定'
                : '成员';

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
        <section className={page} aria-label="能力管线">
            <header className={pipelineHeader}>
                <Link to={`/c/${chatId}/conv`} className={pipelineBreadcrumb}>
                    {chatTitle} › 设置与治理
                </Link>
                <div className={pipelineHeaderRow}>
                    <h1 className={pipelinePageTitle}>能力管线</h1>
                    <span className={scopeBadgeChat}>群级</span>
                    <div className={badgesRow}>
                        {detail.settings.paused ? <Badge tone="warning">已暂停</Badge> : null}
                        {detail.settings.settingsLocked ? <Badge tone="warning">已锁定</Badge> : null}
                    </div>
                    <span className={pipelineRoleMeta}>
                        {roleLabel}
                        {latestAudit !== undefined
                            ? ` · 上次修改 ${latestAudit.actorName} ${formatDateTime(latestAudit.createdAt).slice(5)}`
                            : ''}
                    </span>
                </div>
            </header>

            <ChatSettingsForm
                key={`${chatId}:${detail.settings.updatedAt}`}
                chatId={chatId}
                detail={detail}
                models={me.models.length > 0 ? me.models : EMPTY_MODELS}
                templatesStatus={templatesStatus}
                templatesError={templatesError}
                templates={templatesQuery.data?.templates ?? EMPTY_TEMPLATES}
                catalogModels={catalogQuery.data?.models}
                toolStats7d={toolStatsQuery.data?.tools}
                viewerId={me.user.id}
                isOwner={me.isOwner}
                onReloadAll={handleReloadAll}
                onReloadTemplates={handleReloadTemplates}
            />
        </section>
    );
};
