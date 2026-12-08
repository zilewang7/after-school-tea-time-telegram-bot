import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { describeReadError, isPanelApiError } from '../../api';
import type { MeResponse } from '../../contracts';
import {
    useHostBottomBarColor,
    useHostHaptics,
    useHostSettingsAction,
} from '../../host';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import { opsQueryKeys } from './ops-api';
import {
    loadingCenter,
    page,
    subnav,
    subnavLink,
    subnavLinkActive,
} from './ops-shared.module.css';

interface OpsNavLinkItem {
    readonly to: string;
    readonly label: string;
    readonly matchPaths: readonly string[];
}

const OPS_SUBNAV_ITEMS: readonly OpsNavLinkItem[] = [
    { to: '/ops/status', label: '运行状态', matchPaths: ['/ops', '/ops/status'] },
    { to: '/ops/stats', label: '全站统计', matchPaths: ['/ops/stats'] },
    { to: '/ops/issues', label: '问题分诊', matchPaths: ['/ops/issues'] },
    { to: '/ops/tasks', label: '全站任务', matchPaths: ['/ops/tasks'] },
    { to: '/ops/settings', label: '全局治理', matchPaths: ['/ops/settings'] },
    {
        to: '/ops/settings/model-catalog',
        label: '模型目录',
        matchPaths: ['/ops/settings/model-catalog', '/ops/catalog'],
    },
    {
        to: '/ops/settings/audit',
        label: '全局审计',
        matchPaths: ['/ops/settings/audit', '/ops/audit'],
    },
];

const isOpsSubnavActive = (pathname: string, item: OpsNavLinkItem): boolean =>
    item.matchPaths.some((prefix) => pathname === prefix || (prefix === '/ops/issues' && pathname.startsWith('/ops/issues/')));

/** Quick top navigation bar linking all owner ops subviews across mobile and desktop. */
export const OpsSubnav = () => {
    const location = useLocation();
    const haptics = useHostHaptics();

    const handleSelect = useCallback(() => {
        haptics.selection();
    }, [haptics]);

    return (
        <nav aria-label="运维舱导航" className={subnav}>
            {OPS_SUBNAV_ITEMS.map((item) => {
                const active = isOpsSubnavActive(location.pathname, item);
                return (
                    <Link
                        key={item.to}
                        to={item.to}
                        aria-current={active ? 'page' : undefined}
                        className={joinClassNames(subnavLink, active && subnavLinkActive)}
                        onClick={handleSelect}
                    >
                        {item.label}
                    </Link>
                );
            })}
        </nav>
    );
};

export interface OpsOwnerGuardProps {
    readonly children: (me: MeResponse) => ReactNode;
    readonly showSubnav?: boolean;
}

/**
 * Enforces `isOwner === true` across all `/ops/*` pages, syncs Telegram bottom bar
 * chrome color (`>= 7.10`), and wires Telegram SettingsButton (`>= 7.0`) -> `/ops/settings`.
 */
export const OpsOwnerGuard = ({ children, showSubnav = true }: OpsOwnerGuardProps) => {
    const api = usePanelApi();
    const location = useLocation();
    const navigate = useNavigate();

    useHostBottomBarColor('secondary_bg_color');

    const settingsHandler = useMemo(() => {
        if (location.pathname === '/ops/settings') return null;
        return () => {
            void navigate('/ops/settings');
        };
    }, [location.pathname, navigate]);
    useHostSettingsAction(settingsHandler);

    const meQuery = useQuery({
        queryKey: opsQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
        // Keep session-wide /api/me cached without scheduling a 5-min GC timer on unmount
        gcTime: Number.POSITIVE_INFINITY,
    });

    const handleRetry = useCallback(() => {
        void meQuery.refetch();
    }, [meQuery]);

    const handleGoHome = useCallback(() => {
        void navigate('/');
    }, [navigate]);

    if (meQuery.isPending) {
        return (
            <div className={page}>
                <Card>
                    <div className={loadingCenter}>
                        <Spinner size="sm" label="正在验证机主权限" />
                        <span>正在加载运维舱…</span>
                    </div>
                </Card>
            </div>
        );
    }

    if (meQuery.isError) {
        const message = isPanelApiError(meQuery.error)
            ? describeReadError(meQuery.error)
            : '无法获取账号信息';
        return (
            <div className={page}>
                <Card>
                    <ErrorState
                        title="无法进入运维舱"
                        message={message}
                        retrying={meQuery.isFetching}
                        onRetry={handleRetry}
                    />
                </Card>
            </div>
        );
    }

    if (!meQuery.data.isOwner) {
        return (
            <div className={page}>
                <Card>
                    <EmptyState
                        title="仅机主可以访问运维舱"
                        description="当前账号没有运维舱权限，请返回首页管理聊天或提交反馈。"
                        action={
                            <Button variant="secondary" size="sm" onClick={handleGoHome}>
                                返回首页
                            </Button>
                        }
                    />
                </Card>
            </div>
        );
    }

    return (
        <div className={page}>
            {showSubnav ? <OpsSubnav /> : null}
            {children(meQuery.data)}
        </div>
    );
};
