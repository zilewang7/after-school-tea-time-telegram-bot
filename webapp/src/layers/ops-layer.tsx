import { Suspense, useMemo } from 'react';
import type { ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router';
import { LoadingView } from '../components/status-views';
import { TabBar } from '../components/tab-bar';
import { useMe } from '../context/me-context';
import { userDisplayName } from '../format';
import { HOME_PATH, OPS_ROOT_PATH, OPS_STATUS_PATH, opsTabPath, pathSegmentsOf } from '../routing/paths';
import { tabAtLayerPath } from '../routing/tab-choice';
import { OPS_TABS } from '../tabs/ops-tabs';
import { tabBarItemsOf } from '../tabs/tab-bar-items';
import { TabLayerContext } from '../tabs/tab-layer-context';
import type { TabLayerValue } from '../tabs/tab-layer-context';
import type { TabVisibility } from '../tabs/tab-types';

// "/ops/<tab>": the tab segment comes right after "ops"
const OPS_LAYER_PREFIX_LENGTH = 1;

/** Owner-only guard for `/ops` drill-downs (audit, model catalog) */
export const OpsOwnerGuard = ({ children }: { children: ReactNode }) => {
    const { me } = useMe();
    if (!me.isOwner) return <Navigate replace to={HOME_PATH} />;
    return <>{children}</>;
};

/** `/ops` index lands on the live status tab */
export const OpsIndexRedirect = () => <Navigate replace to={OPS_STATUS_PATH} />;

/** Owner ops cockpit layer: distinct header, 4 ops tabs, and tab outlet */
export const OpsLayer = () => {
    const { me } = useMe();
    const { pathname } = useLocation();

    const visibility = useMemo<TabVisibility>(() => ({ isOwner: me.isOwner, access: null }), [me.isOwner]);
    const tabItems = useMemo(() => tabBarItemsOf(OPS_TABS, visibility, opsTabPath), [visibility]);
    const activeTab = useMemo(
        () => tabAtLayerPath(OPS_TABS, pathSegmentsOf(pathname).slice(OPS_LAYER_PREFIX_LENGTH)),
        [pathname]
    );
    const layerValue = useMemo<TabLayerValue>(() => ({ visibility, rootPath: OPS_ROOT_PATH }), [visibility]);

    if (!me.isOwner) return <Navigate replace to={HOME_PATH} />;

    return (
        <TabLayerContext.Provider value={layerValue}>
            <header className="layer-header ops-header">
                <h1>运维舱</h1>
                <p className="hint">{userDisplayName(me.user)} · 机主</p>
            </header>
            <TabBar items={tabItems} activeId={activeTab?.id ?? null} />
            <Suspense fallback={<LoadingView />}>
                <Outlet />
            </Suspense>
        </TabLayerContext.Provider>
    );
};
