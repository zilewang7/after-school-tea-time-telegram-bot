import { useCallback, useEffect, useState } from 'react';
import { useHost, type HomeScreenStatus } from '../../host';
import { Button } from '../../ui';
import { banner, bannerInfo } from './ops-shared.module.css';

/**
 * Light "添加到手机桌面" entry (design §4.1 row 12): only where Telegram supports home screen
 * shortcuts and reports the app as not yet added.
 */
export const OpsHomeScreenEntry = () => {
    const host = useHost();
    const supported = host.capabilities.homeScreenShortcut;
    const [status, setStatus] = useState<HomeScreenStatus | null>(null);
    const [requested, setRequested] = useState(false);

    useEffect(() => {
        if (!supported) return undefined;
        let active = true;
        host.homeScreen
            .checkStatus()
            .then((next) => {
                if (active) setStatus(next);
            })
            .catch(() => {
                // Unknown status: keep the entry hidden
            });
        return () => {
            active = false;
        };
    }, [host, supported]);

    const handleAdd = useCallback(() => {
        host.ui.haptic.impact('light');
        host.homeScreen.add();
        setRequested(true);
    }, [host]);

    if (!supported || status !== 'missed' || requested) return null;

    return (
        <div role="note" className={`${banner} ${bannerInfo}`}>
            <span>把运维舱放到手机桌面，随时一键查看在途回复与依赖状态。</span>
            <Button variant="secondary" size="sm" onClick={handleAdd}>
                添加到手机桌面
            </Button>
        </div>
    );
};
