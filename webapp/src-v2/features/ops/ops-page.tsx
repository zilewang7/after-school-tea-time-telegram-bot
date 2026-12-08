import { useMemo } from 'react';
import { Link, useLocation } from 'react-router';
import { match } from 'ts-pattern';
import { Card, EmptyState } from '../../ui';
import { OpsAuditPage } from './ops-audit-page';
import { OpsIssuesPage } from './ops-issues-page';
import { OpsModelCatalogPage } from './ops-model-catalog-page';
import { OpsOwnerGuard } from './ops-owner-guard';
import { OpsSettingsPage } from './ops-settings-page';
import { itemLink } from './ops-shared.module.css';
import { OpsStatsPage } from './ops-stats-page';
import { OpsStatusPage } from './ops-status-page';

type OpsRouteTarget =
    | { readonly kind: 'status' }
    | { readonly kind: 'stats' }
    | { readonly kind: 'issues'; readonly issueId: number | null }
    | { readonly kind: 'settings' }
    | { readonly kind: 'audit' }
    | { readonly kind: 'model-catalog' }
    | { readonly kind: 'future'; readonly title: string; readonly description: string };

const normalizePath = (pathname: string): string => {
    if (pathname.length > 1 && pathname.endsWith('/')) {
        return pathname.slice(0, -1);
    }
    return pathname;
};

const OPS_ISSUE_DETAIL_RE = /^\/ops\/issues\/(\d+)$/;

/** Resolves any `/ops/*` pathname into its concrete owner cockpit subview. */
export const resolveOpsRouteTarget = (pathname: string): OpsRouteTarget => {
    const normalized = normalizePath(pathname);
    if (normalized === '/ops' || normalized === '/ops/status') {
        return { kind: 'status' };
    }
    if (normalized === '/ops/stats') {
        return { kind: 'stats' };
    }
    if (normalized === '/ops/issues') {
        return { kind: 'issues', issueId: null };
    }
    const issueMatch = OPS_ISSUE_DETAIL_RE.exec(normalized);
    if (issueMatch?.[1] !== undefined) {
        const parsedId = Number(issueMatch[1]);
        return { kind: 'issues', issueId: Number.isSafeInteger(parsedId) ? parsedId : null };
    }
    if (normalized === '/ops/settings') {
        return { kind: 'settings' };
    }
    if (normalized === '/ops/settings/audit' || normalized === '/ops/audit') {
        return { kind: 'audit' };
    }
    if (normalized === '/ops/settings/model-catalog' || normalized === '/ops/catalog') {
        return { kind: 'model-catalog' };
    }
    if (normalized === '/ops/shares') {
        return {
            kind: 'future',
            title: '全站分享监控（Phase 2 规划中）',
            description: '跨群公开分享监控与批量撤销将在 Phase 2 上线，当前可在个人分享页管理已创建的链接。',
        };
    }
    if (normalized === '/ops/tasks') {
        return {
            kind: 'future',
            title: '全站定时任务总览（Phase 2 规划中）',
            description: '跨群调度总览将在 Phase 2 上线；当前可在运行状态查看待执行任务数，或进入具体群聊查看任务列表。',
        };
    }
    return { kind: 'status' };
};

/**
 * Unified entry component mounted by `/ops/*` routes.
 * Dispatches cleanly to dedicated Ops subviews while every subview is also exported individually.
 */
export const OpsPage = () => {
    const location = useLocation();
    const target = useMemo(() => resolveOpsRouteTarget(location.pathname), [location.pathname]);

    return match(target)
        .with({ kind: 'status' }, () => <OpsStatusPage />)
        .with({ kind: 'stats' }, () => <OpsStatsPage />)
        .with({ kind: 'issues' }, ({ issueId }) => <OpsIssuesPage initialIssueId={issueId} />)
        .with({ kind: 'settings' }, () => <OpsSettingsPage />)
        .with({ kind: 'audit' }, () => <OpsAuditPage />)
        .with({ kind: 'model-catalog' }, () => <OpsModelCatalogPage />)
        .with({ kind: 'future' }, ({ title, description }) => (
            <OpsOwnerGuard>
                {() => (
                    <Card>
                        <EmptyState
                            title={title}
                            description={description}
                            action={
                                <Link className={itemLink} to="/ops/status">
                                    返回运行状态 ›
                                </Link>
                            }
                        />
                    </Card>
                )}
            </OpsOwnerGuard>
        ))
        .exhaustive();
};
