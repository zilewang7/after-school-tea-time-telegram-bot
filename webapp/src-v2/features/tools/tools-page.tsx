import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { channelPlanOf } from '../../../tools-core/platform-channel';
import { isPanelApiError } from '../../api';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { Badge, Card } from '../../ui';
import { DirectionSwitch, type ToolDirection } from './direction-switch';
import { HomeScreenEntry } from './home-screen-entry';
import { ForwardPanel } from './md-entities/forward-panel';
import { ReversePanel } from './md-entities/reverse-panel';
import { PlatformHint } from './platform-hint';
import {
    catalogLink,
    guestBanner,
    guestLink,
    hint,
    introHeader,
    introText,
    introTitleRow,
    page,
    pageTitle,
} from './tools.module.css';
import { usePlatformInfo } from './use-platform-info';

/**
 * `/tools`: public allowlisted Markdown <-> Telegram entities clipboard converter.
 * Reuses `webapp/tools-core` inside the lazy `feature-tools` chunk, holds vertical
 * swipe lock to avoid accidental Mini App dismissal while editing, and silently probes `/api/me`.
 */
export const ToolsPage = () => {
    const host = useHost();
    const api = usePanelApi();
    const [direction, setDirection] = useState<ToolDirection>('forward');
    const platformInfo = usePlatformInfo();

    // Prevent Telegram swipe-down close while interacting with editors or preview bubbles
    useEffect(() => host.lifecycle.holdVerticalSwipeLock(), [host]);

    // Silent auth probe: never blocks /tools, seamlessly upgrades shell when authenticated
    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
        retry: false,
    });

    const isUnauthenticatedGuest =
        meQuery.isError && isPanelApiError(meQuery.error) && meQuery.error.isUnauthorized();

    const plan = useMemo(
        () => channelPlanOf(platformInfo.platform, platformInfo.htmlSupported),
        [platformInfo.platform, platformInfo.htmlSupported]
    );

    const handleDirectionChange = useCallback(
        (next: ToolDirection) => {
            host.ui.haptic.selection();
            setDirection(next);
        },
        [host]
    );

    return (
        <div className={page} data-testid="tools-page">
            <header className={introHeader}>
                <div className={introText}>
                    <div className={introTitleRow}>
                        <h2 className={pageTitle}>剪贴板转换</h2>
                        <Badge tone="success">免登可用</Badge>
                    </div>
                    <p className={hint}>Markdown 与 Telegram 富文本互相转换；支持智能分段复制、本机草稿与 Bot API JSON 导出。</p>
                </div>
                <Link to="/catalog" className={catalogLink}>
                    技能与贴纸图鉴 ›
                </Link>
            </header>

            {isUnauthenticatedGuest ? (
                <Card variant="subtle" padding="sm">
                    <div className={guestBanner}>
                        <span className={hint}>当前为免登访客模式，可直接使用全部本地转换功能。</span>
                        <Link to="/login?next=%2Ftools" className={guestLink}>
                            登录面板
                        </Link>
                    </div>
                </Card>
            ) : null}

            <DirectionSwitch value={direction} onChange={handleDirectionChange} />
            <PlatformHint info={platformInfo} plan={plan} />

            {/* Keep both panels mounted so switching direction preserves user text */}
            <div hidden={direction !== 'forward'}>
                <ForwardPanel plan={plan} />
            </div>
            <div hidden={direction !== 'reverse'}>
                <ReversePanel plan={plan} readSupported={platformInfo.clipboardReadSupported} />
            </div>

            <p className={hint}>
                剪贴板内容不会离开设备。iOS 首次粘贴可能弹系统授权提示；Android 13+ 会显示剪贴板预览，属系统行为。
            </p>

            <HomeScreenEntry />
        </div>
    );
};
