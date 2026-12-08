import { isSafeCssColor, isSafeThemeCssVarName } from '../shared';
import {
    WIDGET_THEME_MESSAGE_TYPE,
    type BottomBarColor,
    type ColorScheme,
    type ThemePreference,
    type ThemeSnapshot,
    type WidgetFrameTarget,
    type WidgetThemeMessage,
} from './types';

const SEMANTIC_BOTTOM_BAR_COLORS: ReadonlySet<string> = new Set([
    'bg_color',
    'secondary_bg_color',
    'bottom_bar_bg_color',
]);

/** Validates semantic Telegram bottom bar color keys or safe hex color strings. */
export const isSafeBottomBarColor = (value: string): value is BottomBarColor => {
    const trimmed = value.trim();
    if (SEMANTIC_BOTTOM_BAR_COLORS.has(trimmed)) return true;
    return trimmed.startsWith('#') && isSafeCssColor(trimmed);
};

/** Default Telegram-compatible CSS theme variables per color scheme (aligned with widget-page.ts). */
export const DEFAULT_THEME_VARS: Readonly<Record<ColorScheme, Readonly<Record<string, string>>>> = {
    light: {
        '--tg-theme-bg-color': '#ffffff',
        '--tg-theme-secondary-bg-color': '#f1f1f1',
        '--tg-theme-text-color': '#111111',
        '--tg-theme-hint-color': '#707579',
        '--tg-theme-link-color': '#2678b6',
        '--tg-theme-button-color': '#3390ec',
        '--tg-theme-button-text-color': '#ffffff',
        '--tg-theme-header-bg-color': '#ffffff',
        '--tg-theme-accent-text-color': '#168acd',
        '--tg-theme-section-bg-color': '#ffffff',
        '--tg-theme-section-header-text-color': '#707579',
        '--tg-theme-subtitle-text-color': '#707579',
        '--tg-theme-destructive-text-color': '#e53935',
        '--tg-theme-bottom-bar-bg-color': '#f1f1f1',
    },
    dark: {
        '--tg-theme-bg-color': '#17212b',
        '--tg-theme-secondary-bg-color': '#232e3c',
        '--tg-theme-text-color': '#f5f5f5',
        '--tg-theme-hint-color': '#708499',
        '--tg-theme-link-color': '#6ab3f3',
        '--tg-theme-button-color': '#5288c1',
        '--tg-theme-button-text-color': '#ffffff',
        '--tg-theme-header-bg-color': '#17212b',
        '--tg-theme-accent-text-color': '#6ab3f3',
        '--tg-theme-section-bg-color': '#232e3c',
        '--tg-theme-section-header-text-color': '#708499',
        '--tg-theme-subtitle-text-color': '#708499',
        '--tg-theme-destructive-text-color': '#ff6b6b',
        '--tg-theme-bottom-bar-bg-color': '#232e3c',
    },
};

/** Parses a persisted preference string into a valid ThemePreference (defaults to 'system'). */
export const parseThemePreference = (raw: string | null | undefined): ThemePreference => {
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
    return 'system';
};

/** Converts Telegram snake_case themeParams into sanitized `--tg-theme-*` CSS variables. */
export const normalizeTelegramThemeParams = (
    colorScheme: ColorScheme,
    themeParams: Readonly<Record<string, string>>
): Readonly<Record<string, string>> => {
    const merged: Record<string, string> = { ...DEFAULT_THEME_VARS[colorScheme] };
    for (const [rawKey, rawValue] of Object.entries(themeParams)) {
        const cssKey = `--tg-theme-${rawKey.replaceAll('_', '-')}`;
        const trimmedValue = rawValue.trim();
        if (isSafeThemeCssVarName(cssKey) && isSafeCssColor(trimmedValue)) {
            merged[cssKey] = trimmedValue;
        }
    }
    return merged;
};

/** Filters a themeVars record down to strictly whitelisted CSS variable names and color values. */
export const sanitizeThemeVars = (vars: Readonly<Record<string, string>>): Readonly<Record<string, string>> => {
    const safe: Record<string, string> = {};
    for (const [key, value] of Object.entries(vars)) {
        if (isSafeThemeCssVarName(key) && isSafeCssColor(value)) {
            safe[key] = value.trim();
        }
    }
    return safe;
};

/** Structural equality check so useSyncExternalStore keeps stable snapshot references. */
export const isThemeSnapshotEqual = (left: ThemeSnapshot, right: ThemeSnapshot): boolean => {
    if (
        left.colorScheme !== right.colorScheme ||
        left.preference !== right.preference ||
        left.canOverride !== right.canOverride ||
        left.source !== right.source
    ) {
        return false;
    }
    const leftKeys = Object.keys(left.themeVars);
    const rightKeys = Object.keys(right.themeVars);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
        if (left.themeVars[key] !== right.themeVars[key]) return false;
    }
    return true;
};

/** Applies a ThemeSnapshot to `:root` CSS variables, `data-color-scheme`, and `<meta name="theme-color">`. */
export const applyThemeSnapshotToDocument = (
    snapshot: ThemeSnapshot,
    doc: Document | null | undefined,
    previousKeys: Set<string>
): void => {
    if (doc === null || doc === undefined) return;
    const root = doc.documentElement;
    if (root === null || root === undefined) return;

    const nextKeys = new Set<string>();
    for (const [key, value] of Object.entries(snapshot.themeVars)) {
        if (!isSafeThemeCssVarName(key)) continue;
        root.style.setProperty(key, value);
        nextKeys.add(key);
    }
    for (const oldKey of previousKeys) {
        if (!nextKeys.has(oldKey)) {
            root.style.removeProperty(oldKey);
        }
    }
    previousKeys.clear();
    for (const key of nextKeys) previousKeys.add(key);

    root.style.colorScheme = snapshot.colorScheme;
    root.dataset.colorScheme = snapshot.colorScheme;

    const themeColor =
        snapshot.themeVars['--tg-theme-secondary-bg-color'] ??
        snapshot.themeVars['--tg-theme-header-bg-color'] ??
        snapshot.themeVars['--tg-theme-bg-color'];
    if (themeColor !== undefined) {
        const meta = doc.querySelector('meta[name="theme-color"]');
        if (meta !== null) {
            meta.setAttribute('content', themeColor);
        }
    }
};

/** Builds the Widget iframe postMessage payload using the unified M2 `theme` key. */
export const buildWidgetThemeMessage = (snapshot: ThemeSnapshot): WidgetThemeMessage => ({
    type: WIDGET_THEME_MESSAGE_TYPE,
    theme: snapshot.colorScheme,
    themeVars: sanitizeThemeVars(snapshot.themeVars),
});

/** Sends the current ThemeSnapshot to a Widget iframe via postMessage. */
export const postWidgetThemeMessage = (
    snapshot: ThemeSnapshot,
    iframe: WidgetFrameTarget | null,
    targetOrigin = '*'
): boolean => {
    const contentWindow = iframe?.contentWindow ?? null;
    if (contentWindow === null) return false;
    try {
        contentWindow.postMessage(buildWidgetThemeMessage(snapshot), targetOrigin);
        return true;
    } catch {
        return false;
    }
};
