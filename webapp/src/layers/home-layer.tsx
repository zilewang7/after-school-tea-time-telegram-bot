import { Suspense, useCallback, useMemo, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { LoadingView } from '../components/status-views';
import { TabBar } from '../components/tab-bar';
import { useMe } from '../context/me-context';
import { useApi } from '../context/panel-context';
import { userDisplayName } from '../format';
import { useConfirm } from '../hooks/use-telegram-feedback';
import { HOME_PATH, OPS_ROOT_PATH, homeTabPath, pathSegmentsOf } from '../routing/paths';
import { tabAtLayerPath } from '../routing/tab-choice';
import { HOME_TABS } from '../tabs/home-tabs';
import { tabBarItemsOf } from '../tabs/tab-bar-items';
import { TabLayerContext } from '../tabs/tab-layer-context';
import type { TabLayerValue } from '../tabs/tab-layer-context';
import type { TabVisibility } from '../tabs/tab-types';

const WEB_LOGOUT_CONFIRM = '退出当前浏览器登录？退出后需要重新获取身份码登录。';

/** The home layer's tab pages: title, role action (ops cockpit or web logout), sticky tab bar, then the active tab */
export const HomeLayer = () => {
    const { me } = useMe();
    const api = useApi();
    const confirm = useConfirm();
    const { pathname } = useLocation();
    const [loggingOut, setLoggingOut] = useState(false);

    const visibility = useMemo<TabVisibility>(() => ({ isOwner: me.isOwner, access: null }), [me.isOwner]);
    const tabItems = useMemo(() => tabBarItemsOf(HOME_TABS, visibility, homeTabPath), [visibility]);
    const activeTab = useMemo(() => tabAtLayerPath(HOME_TABS, pathSegmentsOf(pathname)), [pathname]);
    const layerValue = useMemo<TabLayerValue>(() => ({ visibility, rootPath: HOME_PATH }), [visibility]);

    const handleWebLogout = useCallback(() => {
        if (loggingOut) return;
        void confirm(WEB_LOGOUT_CONFIRM).then((confirmed) => {
            if (!confirmed) return;
            setLoggingOut(true);
            void api.webLogout().then((result) => {
                if (result.ok) {
                    window.location.reload();
                    return;
                }
                setLoggingOut(false);
            });
        });
    }, [api, confirm, loggingOut]);

    return (
        <TabLayerContext.Provider value={layerValue}>
            <header className="layer-header">
                <div className="layer-header-row">
                    <div>
                        <h1>控制面板</h1>
                        <p className="hint">
                            {userDisplayName(me.user)}
                            {me.isOwner ? ' · 机主' : ''}
                        </p>
                    </div>
                    {me.isOwner ? (
                        <Link className="ops-capsule" to={OPS_ROOT_PATH}>
                            运维舱 ›
                        </Link>
                    ) : (
                        me.authenticatedBy === 'web' && (
                            <button
                                type="button"
                                className="button secondary header-logout"
                                disabled={loggingOut}
                                onClick={handleWebLogout}
                            >
                                {loggingOut ? '退出中…' : '退出登录'}
                            </button>
                        )
                    )}
                </div>
            </header>
            <TabBar items={tabItems} activeId={activeTab?.id ?? null} />
            <Suspense fallback={<LoadingView />}>
                <Outlet />
            </Suspense>
        </TabLayerContext.Provider>
    );
};
