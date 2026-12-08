import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import { useHost, useHostTheme, type ThemePreference } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Badge, Button, Card, ErrorState, SectionHeader, Spinner } from '../../ui';
import { userDisplayName } from './chat-helpers';
import {
    badgeRow,
    factItem,
    factLabel,
    factValue,
    factsGrid,
    filterChip,
    filterChipActive,
    loadingBox,
    noticeError,
    page,
    profileHeader,
    profileIdentity,
    quickLink,
    quickList,
    sectionTitle,
    stack,
    subtitle,
    themeOptions,
    title,
} from './home.module.css';

interface ThemeOptionItem {
    readonly value: ThemePreference;
    readonly label: string;
}

const THEME_OPTIONS: readonly ThemeOptionItem[] = [
    { value: 'system', label: '跟随系统' },
    { value: 'light', label: '浅色' },
    { value: 'dark', label: '深色' },
];

/**
 * `/account`: personal center aggregating user identity, theme preference,
 * quick navigation, and Fail-Closed Web logout (solving the owner topbar logout gap).
 */
export const AccountPage = () => {
    const host = useHost();
    const theme = useHostTheme();
    const api = usePanelApi();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [logoutError, setLogoutError] = useState<string | null>(null);

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const healthQuery = useQuery({
        queryKey: panelQueryKeys.health(),
        queryFn: ({ signal }) => api.getHealth(signal),
        retry: false,
    });

    const logoutMutation = useMutation({
        mutationFn: () => api.webLogout(),
        onSuccess: () => {
            host.ui.haptic.notify('success');
            queryClient.clear();
            void navigate('/login', { replace: true });
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setLogoutError(isPanelApiError(error) ? describeWriteError(error).message : '退出登录失败，请稍后重试');
        },
    });

    const handleSelectTheme = useCallback(
        (next: ThemePreference) => {
            host.ui.haptic.selection();
            host.theme.setPreference(next);
        },
        [host]
    );

    const handleLogout = useCallback(() => {
        if (logoutMutation.isPending) return;
        setLogoutError(null);
        void host.ui
            .confirm({
                level: 'L2',
                intent: 'destructive',
                title: '退出当前 Web 登录',
                message: '退出后需要在 Bot 私聊重新获取身份码才能再次登录浏览器面板。',
                confirmLabel: '退出登录',
                cancelLabel: '取消',
            })
            .then((result) => {
                if (!result.confirmed) return;
                logoutMutation.mutate();
            });
    }, [host, logoutMutation]);

    const handleRetry = useCallback(() => {
        void meQuery.refetch();
    }, [meQuery]);

    const quickEntries = useMemo(() => {
        const isOwner = meQuery.data?.isOwner === true;
        return [
            { to: '/shares', label: '我的分享' },
            { to: '/account/sessions', label: '已登录设备' },
            { to: '/catalog', label: '技能与贴纸图鉴' },
            { to: '/templates', label: '提示词模板' },
            { to: '/issues', label: '问题反馈' },
            { to: '/tools', label: '剪贴板工具' },
            ...(isOwner ? [{ to: '/ops/status', label: '机主运维舱' }] : []),
        ];
    }, [meQuery.data?.isOwner]);

    if (meQuery.isPending) {
        return (
            <div className={loadingBox}>
                <Spinner size="sm" label="正在加载账号信息" />
                <span>正在加载账号信息…</span>
            </div>
        );
    }

    if (meQuery.isError) {
        const message = isPanelApiError(meQuery.error) ? describeReadError(meQuery.error) : '加载账号信息失败';
        return <ErrorState title="无法加载账号信息" message={message} onRetry={handleRetry} />;
    }

    const me = meQuery.data;
    const displayName = userDisplayName(me.user);
    const showWebLogout = me.authenticatedBy === 'web' || host.env.kind === 'browser';

    return (
        <div className={page} data-testid="account-page">
            <SectionHeader title="我的与偏好" subtitle="账号信息、界面外观与会话安全" />

            <Card>
                <div className={stack}>
                    <div className={profileHeader}>
                        <div className={profileIdentity}>
                            <h2 className={title}>{displayName}</h2>
                            {me.user.username !== null ? (
                                <p className={subtitle}>@{me.user.username}</p>
                            ) : null}
                        </div>
                        <div className={badgeRow}>
                            <Badge tone={me.isOwner ? 'accent' : 'neutral'}>
                                {me.isOwner ? '机主 Owner' : '成员'}
                            </Badge>
                            <Badge tone="neutral">
                                {me.authenticatedBy === 'web' ? '浏览器 Web 会话' : 'Telegram Mini App'}
                            </Badge>
                        </div>
                    </div>

                    <dl className={factsGrid}>
                        <div className={factItem}>
                            <dt className={factLabel}>Telegram 用户 ID</dt>
                            <dd className={factValue}>{me.user.id}</dd>
                        </div>
                        <div className={factItem}>
                            <dt className={factLabel}>可访问聊天数</dt>
                            <dd className={factValue}>{me.chats.length} 个</dd>
                        </div>
                        <div className={factItem}>
                            <dt className={factLabel}>全局默认模型</dt>
                            <dd className={factValue}>{me.globalDefaultModel}</dd>
                        </div>
                        {healthQuery.data?.version !== undefined && healthQuery.data.version !== null ? (
                            <div className={factItem}>
                                <dt className={factLabel}>服务端版本</dt>
                                <dd className={factValue}>{healthQuery.data.version.slice(0, 7)}</dd>
                            </div>
                        ) : null}
                    </dl>
                </div>
            </Card>

            <Card>
                <div className={stack}>
                    <h3 className={sectionTitle}>外观与主题</h3>
                    {theme.canOverride ? (
                        <>
                            <p className={subtitle}>
                                当前实际配色：{theme.colorScheme === 'dark' ? '深色' : '浅色'}。
                            </p>
                            <div className={themeOptions} role="radiogroup" aria-label="主题偏好">
                                {THEME_OPTIONS.map((option) => (
                                    <button
                                        key={option.value}
                                        type="button"
                                        role="radio"
                                        aria-checked={theme.preference === option.value}
                                        className={joinClassNames(
                                            filterChip,
                                            theme.preference === option.value && filterChipActive
                                        )}
                                        onClick={() => handleSelectTheme(option.value)}
                                    >
                                        {option.label}
                                    </button>
                                ))}
                            </div>
                        </>
                    ) : (
                        <p className={subtitle}>
                            当前配色为「{theme.colorScheme === 'dark' ? '深色' : '浅色'}」，自动跟随 Telegram 客户端主题。
                        </p>
                    )}
                </div>
            </Card>

            <Card>
                <div className={stack}>
                    <h3 className={sectionTitle}>常用入口</h3>
                    <ul className={quickList}>
                        {quickEntries.map((entry) => (
                            <li key={entry.to}>
                                <Link to={entry.to} className={quickLink}>
                                    <span>{entry.label}</span>
                                    <span aria-hidden="true">›</span>
                                </Link>
                            </li>
                        ))}
                    </ul>
                </div>
            </Card>

            {showWebLogout ? (
                <Card variant="outlined">
                    <div className={stack}>
                        <h3 className={sectionTitle}>浏览器会话</h3>
                        <p className={subtitle}>
                            退出后会立即清除当前浏览器的登录 Cookie（不会影响 Telegram 客户端中的 Mini App）。
                        </p>
                        <Button
                            variant="danger"
                            loading={logoutMutation.isPending}
                            onClick={handleLogout}
                        >
                            {logoutMutation.isPending ? '正在退出…' : '退出当前 Web 登录'}
                        </Button>
                        {logoutError !== null ? (
                            <p role="alert" className={noticeError}>
                                {logoutError}
                            </p>
                        ) : null}
                    </div>
                </Card>
            ) : null}
        </div>
    );
};
