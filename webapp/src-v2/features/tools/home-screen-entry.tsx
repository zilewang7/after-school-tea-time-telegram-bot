import { useHomeScreenShortcut } from '../../host';
import { Button, Card } from '../../ui';
import { guestBanner, hint } from './tools.module.css';

/**
 * Light "添加到手机桌面" footer entry (design §4.1 #12): shown only when Telegram (Bot API >= 8.0)
 * reports `missed`; hidden while checking, once added, or when unsupported. Never a popup.
 */
export const HomeScreenEntry = () => {
    const shortcut = useHomeScreenShortcut();
    if (shortcut.status !== 'missed') return null;
    return (
        <Card variant="subtle" padding="sm">
            <div className={guestBanner} data-testid="home-screen-entry">
                <span className={hint}>常用这个工具？可以把它放到手机桌面，一点就开。</span>
                <Button variant="secondary" size="sm" onClick={shortcut.add}>
                    添加到手机桌面
                </Button>
            </div>
        </Card>
    );
};
