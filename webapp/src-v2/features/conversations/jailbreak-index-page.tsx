import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { panelQueryKeys, usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Card, EmptyState, ErrorState, Spinner } from '../../ui';
import { describeReadFailureMessage } from './conversation-api';
import { parseChatIdParam } from './conversation-format';
import {
    breadcrumbLink,
    headerTitleGroup,
    hintText,
    inlineRow,
    jbBanner,
    jbBannerHint,
    jbBannerMono,
    jbBannerTitle,
    jbLink,
    jbPolicyList,
    jbPolicyPill,
    loadingRow,
    pageStack,
    pageTitle,
    scopeTag,
    scopeTagTree,
    topHeader,
} from './conversations.module.css';

export interface JailbreakIndexPageProps {
    readonly chatId?: number;
}

/**
 * Per-chat `/jb` tree-level index page (`/c/:chatId/jailbreak`) matching `Jb.dc.html`.
 * Reinforces domain truth: `/jb` is tree-level `(chatId, rootMessageId)` with 7-day sliding TTL,
 * never a chat-level toggle. Lists enabled `policy:*` templates available to this chat.
 */
export const JailbreakIndexPage = ({ chatId: chatIdProp }: JailbreakIndexPageProps = {}) => {
    const params = useParams();
    const api = usePanelApi();
    const chatId = chatIdProp ?? parseChatIdParam(params['chatId']);
    const safeChatId = chatId ?? 0;

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(safeChatId),
        enabled: chatId !== null,
        queryFn: ({ signal }) => api.getChatDetail(safeChatId, signal),
        retry: false,
    });

    const templatesQuery = useQuery({
        queryKey: ['panel', 'chats', safeChatId, 'prompt-templates'] as const,
        enabled: chatId !== null,
        queryFn: ({ signal }) => api.getChatPromptTemplates(safeChatId, signal),
        retry: false,
    });

    const policyTemplates = useMemo(
        () =>
            (templatesQuery.data?.templates ?? []).filter(
                (template) => template.name.startsWith('policy:') && template.enabled
            ),
        [templatesQuery.data]
    );

    if (chatId === null) {
        return <EmptyState title="无效的聊天地址" description="请从群能力中枢进入破甲会话索引。" />;
    }

    const chatTitle = detailQuery.data?.chat.title ?? `聊天 ${chatId}`;

    return (
        <section className={pageStack} aria-label="破甲会话索引">
            <header className={topHeader}>
                <div className={headerTitleGroup}>
                    <Link to={`/c/${chatId}/hub`} className={breadcrumbLink}>
                        {chatTitle} › 能力
                    </Link>
                    <div className={inlineRow}>
                        <h2 className={pageTitle}>破甲会话</h2>
                        <span className={joinClassNames(scopeTag, scopeTagTree)}>树级 · 本群索引</span>
                    </div>
                </div>
            </header>

            <Card variant="default" padding="md">
                <div className={pageStack}>
                    <div className={jbBanner}>
                        <span className={jbBannerTitle}>每条 /jb 只作用于单棵对话树</span>
                        <span className={jbBannerMono}>(chatId, rootMessageId) · 7 天滑动 TTL</span>
                    </div>
                    <p className={jbBannerHint}>
                        单独发 <code className={jbBannerMono}>/jb [policy:名] [model:模型] 提示词</code>{' '}
                        会以这条消息为根开新树；回复某条消息发，则切换那条消息所在的树。7 天无人对话自动失效，有新回复时自动续满 7 天，不影响兄弟树和其他群。
                    </p>
                    <div className={inlineRow}>
                        <Link to={`/c/${chatId}/conv`} className={jbLink} style={{ marginLeft: 0 }}>
                            浏览本群对话树 ›
                        </Link>
                    </div>
                </div>
            </Card>

            <Card variant="default" padding="md">
                <div className={pageStack}>
                    <div className={inlineRow} style={{ justifyContent: 'space-between' }}>
                        <strong>可用策略模板（{policyTemplates.length}）</strong>
                        <Link to="/templates" className={jbLink}>
                            管理模板 ›
                        </Link>
                    </div>

                    {templatesQuery.isPending ? (
                        <div className={loadingRow}>
                            <Spinner size="sm" label="加载策略模板" />
                            <span>正在加载可用策略模板…</span>
                        </div>
                    ) : templatesQuery.isError ? (
                        <ErrorState
                            title="无法加载策略模板"
                            message={describeReadFailureMessage(templatesQuery.error)}
                            onRetry={() => void templatesQuery.refetch()}
                        />
                    ) : policyTemplates.length === 0 ? (
                        <EmptyState
                            title="暂无已启用的 policy: 策略模板"
                            description="在「提示词模板」中创建名称以 policy: 开头并启用的模板后，即可配合 /jb 使用。"
                        />
                    ) : (
                        <div className={jbPolicyList}>
                            {policyTemplates.map((template) => (
                                <span key={template.id} className={jbPolicyPill}>
                                    {template.name}
                                </span>
                            ))}
                        </div>
                    )}

                    <p className={hintText}>
                        策略即名称以 <code className={jbBannerMono}>policy:</code>{' '}
                        开头且已启用的提示词模板；不指定时默认选用第一个可用策略。
                    </p>
                </div>
            </Card>
        </section>
    );
};
