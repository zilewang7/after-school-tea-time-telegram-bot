import type { CloudStorageKey } from '../shared';

export type HostKind = 'telegram' | 'browser';
export type ColorScheme = 'light' | 'dark';

export type HostPlatform =
    | 'ios'
    | 'android'
    | 'tdesktop'
    | 'macos'
    | 'weba'
    | 'webk'
    | 'web'
    | 'browser-mobile'
    | 'browser-desktop'
    | 'unknown';

export interface HostEnvInfo {
    readonly kind: HostKind;
    readonly platform: HostPlatform;
    /** Bot API version string e.g. '8.0', or null in standalone browser */
    readonly apiVersion: string | null;
    readonly isMobile: boolean;
    readonly isFullscreen: boolean;
}

export type HostAuthMode = 'init-data' | 'cookie' | 'anonymous';

export interface HostAuthContext {
    /** 'init-data' inside Telegram, 'cookie' in authenticated browser, 'anonymous' on public /tools */
    readonly mode: HostAuthMode;
    readonly getInitData: () => string;
    readonly startParam: string | null;
    /** Extracted from initDataUnsafe (preserved for localization/context) */
    readonly languageCode: string | null;
    readonly chatType: string | null;
    readonly chatInstance: string | null;
}

/** Immutable capability flags probed once at bootstrap. */
export interface HostCapabilities {
    readonly nativeBackButton: boolean;       // TG >= 6.1
    readonly nativeMainButton: boolean;       // TG >= 6.0
    readonly nativeSecondaryButton: boolean;  // TG >= 7.10
    readonly nativeSettingsButton: boolean;   // TG >= 7.0
    readonly nativePopup: boolean;            // TG >= 6.2
    readonly haptics: boolean;                // TG >= 6.1
    readonly closingConfirmation: boolean;    // TG >= 6.2
    readonly verticalSwipeLock: boolean;      // TG >= 7.7
    readonly openTelegramLink: boolean;       // TG >= 6.1
    readonly openExternalLink: boolean;       // TG >= 6.0 / Browser
    readonly nativeDownloadFile: boolean;     // TG >= 8.0
    readonly nativeShareMessage: boolean;     // TG >= 8.0
    readonly cloudStorage: boolean;           // TG >= 6.9
    readonly homeScreenShortcut: boolean;     // TG >= 8.0
    readonly bottomBarColor: boolean;         // TG >= 7.10
}

export type ThemePreference = 'system' | 'light' | 'dark';
export type ThemeSource = 'telegram' | 'media-query' | 'user-override';

export const THEME_PREFERENCE_STORAGE_KEY = 'kob:theme-preference' as const;
export const WIDGET_THEME_MESSAGE_TYPE = 'k-on-bot:widget-theme' as const;
export const WIDGET_READY_MESSAGE_TYPE = 'k-on-bot:widget-ready' as const;

export interface ThemeSnapshot {
    readonly colorScheme: ColorScheme;
    readonly preference: ThemePreference;
    /** Browser = true (user can switch system/light/dark), Telegram = false (follows host) */
    readonly canOverride: boolean;
    readonly source: ThemeSource;
    /** Effective --tg-theme-* key-value map applied to :root and forwarded to Widget iframe */
    readonly themeVars: Readonly<Record<string, string>>;
}

export interface WidgetThemeMessage {
    readonly type: typeof WIDGET_THEME_MESSAGE_TYPE;
    /** Unified M2 key name for Widget iframe sync */
    readonly theme: ColorScheme;
    readonly themeVars?: Readonly<Record<string, string>>;
}

/** Structural iframe target compatible with DOM HTMLIFrameElement and happy-dom test iframes. */
export interface WidgetFrameTarget {
    readonly contentWindow: {
        readonly postMessage: (message: unknown, targetOrigin: string) => void;
    } | null;
}

export type ConfirmLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type ConfirmIntent = 'default' | 'destructive';

export interface ConfirmTypedGuard {
    /** Exact short phrase user must type for L3 bulk/irreversible actions */
    readonly expected: string;
    readonly label: string;
    readonly placeholder: string;
}

export interface ConfirmRequest {
    readonly title: string;
    readonly message: string;
    /** Explicit action verb <= 20 chars (fits TG showPopup button width) */
    readonly confirmLabel: string;
    readonly cancelLabel?: string;
    /** 'destructive' renders red native button (TG >= 6.2 showPopup) or red modal CTA */
    readonly intent?: ConfirmIntent;
    /** Risk tier from L0 to L3 */
    readonly level?: ConfirmLevel;
    /** Optional L3 typed-confirmation guard; when present, always routes to in-app dialog */
    readonly typedGuard?: ConfirmTypedGuard;
}

export type ConfirmVia = 'telegram-popup' | 'app-dialog' | 'window-confirm' | 'aborted';

export interface ConfirmResult {
    readonly confirmed: boolean;
    readonly via: ConfirmVia;
}

/** Custom in-app confirm dialog renderer registered by UI/AppShell (<ConfirmHost />). */
export type ConfirmDialogRenderer = (request: ConfirmRequest) => Promise<boolean>;

export type ToastTone = 'neutral' | 'info' | 'success' | 'warning' | 'error';

export interface ToastAction {
    readonly label: string;
    readonly onClick: () => void;
}

export interface ToastRequest {
    readonly message: string;
    readonly tone?: ToastTone;
    readonly durationMs?: number;
    readonly action?: ToastAction;
}

export type ToastRenderer = (request: ToastRequest) => void;

/**
 * Back interceptor callback pushed onto the LIFO stack.
 * Returning `false` declines handling and falls through to the next interceptor.
 * Returning `true` or `undefined` (`void`) marks the back action as handled.
 */
export type BackInterceptor = () => boolean | void;

export interface BackButtonSnapshot {
    readonly visible: boolean;
    readonly native: boolean;
    readonly trigger: () => void;
}

export interface SettingsButtonSpec {
    readonly visible: boolean;
    readonly onClick: () => void;
}

export interface SettingsButtonSnapshot {
    readonly visible: boolean;
    readonly native: boolean;
    readonly trigger: () => void;
}

export interface OpenUrlOptions {
    readonly tryInstantView?: boolean;
}

export type OpenUrlResult = 'telegram' | 'external' | 'window' | 'blocked';

export interface ActionButtonConfig {
    readonly text: string;
    readonly enabled?: boolean;
    readonly loading?: boolean;
    readonly tone?: 'primary' | 'destructive' | 'secondary';
    /** Used by SecondaryButton (TG >= 7.10) and Web ActionBar */
    readonly position?: 'left' | 'right' | 'top' | 'bottom';
    readonly onClick: () => void;
}

export type ActionButtonSpec = ActionButtonConfig;

export interface ActionButtonHandle {
    readonly update: (spec: ActionButtonSpec | null) => void;
    readonly pop: () => void;
}

export interface ActionBarSnapshot {
    readonly primary: ActionButtonSpec | null;
    readonly secondary: ActionButtonSpec | null;
    /** True when the host renders them natively; false means Web/old-TG ActionBar renders them in DOM */
    readonly primaryNative: boolean;
    readonly secondaryNative: boolean;
}

export type DownloadRequest =
    | { readonly kind: 'signed-url'; readonly url: string; readonly fileName: string }
    | { readonly kind: 'text-blob'; readonly text: string; readonly fileName: string; readonly mimeType: string };

export type DownloadOutcome =
    | { readonly status: 'started'; readonly method: 'telegram-native' | 'browser-blob' | 'browser-link' }
    | { readonly status: 'cancelled' }
    | { readonly status: 'failed'; readonly fallbackCopyRecommended: boolean };

export type ShareMessageOutcome = 'shared' | 'cancelled' | 'unsupported';
export type ShareOpenResult = 'telegram' | 'window';
export type HomeScreenStatus = 'unsupported' | 'unknown' | 'added' | 'missed';

export type HapticNotificationType = 'success' | 'warning' | 'error';
export type HapticImpactStyle = 'light' | 'medium' | 'heavy' | 'rigid' | 'soft';

export interface HostHaptics {
    readonly notify: (type: HapticNotificationType) => void;
    readonly impact: (style: HapticImpactStyle) => void;
    readonly selection: () => void;
}

export interface HostStorage {
    /** Synchronous best-effort local cache (safe try/catch around localStorage) */
    readonly readLocal: (key: string) => string | null;
    readonly writeLocal: (key: string, value: string) => void;
    readonly removeLocal: (key: string) => void;
    /** Cross-device preference sync (strictly allowlisted `kob:v2:*` non-sensitive keys) */
    readonly readCloud: (key: CloudStorageKey) => Promise<string | null>;
    readonly writeCloud: (key: CloudStorageKey, value: string) => Promise<boolean>;
    readonly removeCloud: (key: CloudStorageKey) => Promise<boolean>;
}

export interface HostLifecycleBridge {
    readonly ready: () => void;
    readonly expand: () => void;
    readonly close: () => void;
    /** Ref-counted lock; TG uses enableClosingConfirmation, Browser attaches beforeunload */
    readonly holdClosingConfirmation: () => () => void;
    /** Ref-counted lock; TG >= 7.7 disables swipe-to-close, Browser is no-op */
    readonly holdVerticalSwipeLock: () => () => void;
}

export interface HostThemeBridge {
    readonly getSnapshot: () => ThemeSnapshot;
    readonly subscribe: (listener: () => void) => () => void;
    readonly startSync: () => () => void;
    /** Browser /web supports 'system' | 'light' | 'dark' override; Telegram is no-op */
    readonly setPreference: (preference: ThemePreference) => void;
    readonly applyToDocument: (doc?: Document) => void;
    /** Posts `{ type: 'k-on-bot:widget-theme', theme, themeVars }` to a Widget iframe */
    readonly syncWidgetFrame: (iframe: WidgetFrameTarget | null, targetOrigin?: string) => boolean;
}

export interface HostNavigationBridge {
    /** Layered LIFO intercept stack (e.g. open Dialog/Sheet pops before route navigation) */
    readonly pushBackInterceptor: (interceptor: BackInterceptor) => () => void;
    readonly setRouteBackHandler: (handler: (() => void) | null) => void;
    readonly triggerBack: () => boolean;
    readonly getBackSnapshot: () => BackButtonSnapshot;
    readonly subscribeBack: (listener: () => void) => () => void;
    readonly setSettingsHandler: (handler: (() => void) | null) => void;
    readonly setSettingsButton: (spec: SettingsButtonSpec | (() => void) | null) => void;
    readonly getSettingsSnapshot: () => SettingsButtonSnapshot;
    readonly subscribeSettings: (listener: () => void) => () => void;
    /** Auto-routes t.me/ & tg:// to openTelegramLink, https:// to openLink / window.open */
    readonly openUrl: (url: string, options?: OpenUrlOptions) => OpenUrlResult;
}

export interface HostActionsBridge {
    readonly pushPrimary: (spec: ActionButtonSpec) => ActionButtonHandle;
    readonly pushSecondary: (spec: ActionButtonSpec) => ActionButtonHandle;
    readonly setPrimary: (spec: ActionButtonSpec | null) => void;
    readonly setSecondary: (spec: ActionButtonSpec | null) => void;
    readonly getSnapshot: () => ActionBarSnapshot;
    readonly subscribe: (listener: () => void) => () => void;
}

export interface HostUiBridge {
    readonly confirm: (request: ConfirmRequest) => Promise<ConfirmResult>;
    readonly registerConfirmRenderer: (renderer: ConfirmDialogRenderer) => () => void;
    readonly alert: (message: string, title?: string) => Promise<void>;
    readonly toast: (request: ToastRequest | string) => void;
    readonly registerToastRenderer: (renderer: ToastRenderer) => () => void;
    readonly haptic: HostHaptics;
}

export interface HostFilesBridge {
    readonly download: (request: DownloadRequest) => Promise<DownloadOutcome>;
}

export interface HostSharingBridge {
    readonly sharePreparedMessage: (preparedMessageId: string) => Promise<ShareMessageOutcome>;
    readonly openShareUrl: (shareUrl: string) => ShareOpenResult;
}

export interface HostHomeScreenBridge {
    readonly checkStatus: () => Promise<HomeScreenStatus>;
    readonly add: () => void;
}

export interface HostBridge {
    readonly env: HostEnvInfo;
    readonly auth: HostAuthContext;
    readonly capabilities: HostCapabilities;
    readonly lifecycle: HostLifecycleBridge;
    readonly theme: HostThemeBridge;
    readonly navigation: HostNavigationBridge;
    readonly actions: HostActionsBridge;
    readonly ui: HostUiBridge;
    readonly files: HostFilesBridge;
    readonly sharing: HostSharingBridge;
    readonly storage: HostStorage;
    readonly homeScreen: HostHomeScreenBridge;
}

export interface HostBridgeOptions {
    /** Override window object (useful in isolated tests or iframes) */
    readonly window?: Window | null;
    /** Override document object */
    readonly document?: Document | null;
    /** Browser auth mode hint ('cookie' vs 'anonymous'); ignored in Telegram */
    readonly browserAuthMode?: 'cookie' | 'anonymous';
}
