import { useCallback } from 'react';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import { useHostHaptics } from '../../host';
import { joinClassNames } from '../../shared';
import type { HealthView } from './studio-format';
import type { StudioTab } from './studio-form-state';
import {
    breadcrumb,
    header,
    headerMain,
    healthBad,
    healthDot,
    healthOk,
    healthPill,
    healthUnknown,
    mobileOnlyTab,
    pageTitle,
    scopePill,
    tab as tabClass,
    tabActive,
    tabList,
    titleRow,
} from './studio.module.css';

export interface StudioHeaderProps {
    readonly chatId: number;
    readonly chatTitle: string;
    readonly health: HealthView | null;
}

const healthToneClass = (tone: HealthView['tone']): string =>
    match(tone)
        .with('ok', () => healthOk)
        .with('bad', () => healthBad)
        .with('unknown', () => healthUnknown)
        .exhaustive();

export const StudioHeader = ({ chatId, chatTitle, health }: StudioHeaderProps) => (
    <header className={header}>
        <div className={headerMain}>
            <Link to={`/c/${chatId}/hub`} className={breadcrumb}>
                {chatTitle} › 能力
            </Link>
            <div className={titleRow}>
                <h2 className={pageTitle}>视觉工坊</h2>
                <span className={scopePill}>群级</span>
            </div>
        </div>
        {health !== null ? (
            <span
                className={joinClassNames(healthPill, healthToneClass(health.tone))}
                title={health.detail ?? undefined}
                role="status"
                data-testid="studio-health-pill"
            >
                <span className={healthDot} aria-hidden="true" />
                {health.label}
            </span>
        ) : null}
    </header>
);

const TABS: readonly { readonly value: StudioTab; readonly label: string }[] = [
    { value: 'pic', label: '画图 /pic' },
    { value: 'vid', label: '视频 /vid' },
    { value: 'gallery', label: '群画廊' },
];

interface TabButtonProps {
    readonly value: StudioTab;
    readonly label: string;
    readonly active: boolean;
    readonly onSelect: (value: StudioTab) => void;
}

const TabButton = ({ value, label, active, onSelect }: TabButtonProps) => {
    const handleClick = useCallback(() => {
        onSelect(value);
    }, [onSelect, value]);
    return (
        <button
            type="button"
            role="tab"
            aria-selected={active}
            // The desktop workbench always shows the gallery beside the form
            className={joinClassNames(tabClass, active && tabActive, value === 'gallery' && mobileOnlyTab)}
            onClick={handleClick}
        >
            {label}
        </button>
    );
};

export interface StudioTabsProps {
    readonly active: StudioTab;
    readonly onSelect: (value: StudioTab) => void;
}

export const StudioTabs = ({ active, onSelect }: StudioTabsProps) => {
    const haptics = useHostHaptics();
    const handleSelect = useCallback(
        (value: StudioTab) => {
            haptics.selection();
            onSelect(value);
        },
        [haptics, onSelect]
    );
    return (
        <div className={tabList} role="tablist" aria-label="视觉工坊">
            {TABS.map((item) => (
                <TabButton
                    key={item.value}
                    value={item.value}
                    label={item.label}
                    active={item.value === active}
                    onSelect={handleSelect}
                />
            ))}
        </div>
    );
};
