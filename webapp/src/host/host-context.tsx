import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type ReactNode,
} from 'react';
import type { CloudStorageKey } from '../shared';
import { createHostBridge } from './create-host-bridge';
import type {
    ActionBarSnapshot,
    ActionButtonHandle,
    ActionButtonSpec,
    BackButtonSnapshot,
    BottomBarColor,
    HomeScreenStatus,
    HostBridge,
    HostHaptics,
    OpenUrlOptions,
    OpenUrlResult,
    SettingsButtonSnapshot,
    ThemeSnapshot,
} from './types';

const HostContext = createContext<HostBridge | null>(null);

export interface HostProviderProps {
    readonly bridge?: HostBridge;
    /** Automatically start theme sync on mount (default: true). */
    readonly autoStartThemeSync?: boolean;
    /** Automatically call lifecycle.ready() on mount (default: true). */
    readonly autoReady?: boolean;
    readonly children: ReactNode;
}

/** Provides a HostBridge instance to the app tree and coordinates theme sync & lifecycle ready(). */
export const HostProvider = ({
    bridge,
    autoStartThemeSync = true,
    autoReady = true,
    children,
}: HostProviderProps) => {
    // Lazily create a default HostBridge once when the caller does not pass one
    const [defaultBridge] = useState<HostBridge | null>(() => (bridge === undefined ? createHostBridge() : null));
    const activeBridge = bridge ?? defaultBridge;

    useEffect(() => {
        if (activeBridge === null || !autoReady) return;
        activeBridge.lifecycle.ready();
    }, [activeBridge, autoReady]);

    useEffect(() => {
        if (activeBridge === null || !autoStartThemeSync) return;
        return activeBridge.theme.startSync();
    }, [activeBridge, autoStartThemeSync]);

    return <HostContext.Provider value={activeBridge}>{children}</HostContext.Provider>;
};

/** Returns the active HostBridge; throws if invoked outside <HostProvider>. */
export const useHost = (): HostBridge => {
    const bridge = useContext(HostContext);
    if (bridge === null) {
        throw new Error('useHost must be used within a <HostProvider>');
    }
    return bridge;
};

/** Subscribes reactively to HostBridge.theme via useSyncExternalStore. */
export const useHostTheme = (): ThemeSnapshot => {
    const host = useHost();
    return useSyncExternalStore(host.theme.subscribe, host.theme.getSnapshot, host.theme.getSnapshot);
};

/** Subscribes reactively to HostBridge.navigation BackButton state via useSyncExternalStore. */
export const useHostBackButton = (): BackButtonSnapshot => {
    const host = useHost();
    return useSyncExternalStore(
        host.navigation.subscribeBack,
        host.navigation.getBackSnapshot,
        host.navigation.getBackSnapshot
    );
};

/** Subscribes reactively to HostBridge.navigation SettingsButton state via useSyncExternalStore. */
export const useHostSettingsButton = (): SettingsButtonSnapshot => {
    const host = useHost();
    return useSyncExternalStore(
        host.navigation.subscribeSettings,
        host.navigation.getSettingsSnapshot,
        host.navigation.getSettingsSnapshot
    );
};

/** Subscribes reactively to HostBridge.actions MainButton/SecondaryButton state via useSyncExternalStore. */
export const useHostActions = (): ActionBarSnapshot => {
    const host = useHost();
    return useSyncExternalStore(host.actions.subscribe, host.actions.getSnapshot, host.actions.getSnapshot);
};

/** Applies a scoped Telegram bottom bar color override (>= 7.10) while mounted. */
export const useHostBottomBarColor = (color: BottomBarColor | null): void => {
    const host = useHost();
    useEffect(() => {
        if (color === null) return undefined;
        return host.theme.holdBottomBarColor(color);
    }, [color, host]);
};

/** Returns the host HapticFeedback facade (Telegram >= 6.1, no-op in browser). */
export const useHostHaptics = (): HostHaptics => {
    const host = useHost();
    return host.ui.haptic;
};

/** Returns a stable URL opener routing Telegram links natively and external links safely. */
export const useHostOpenUrl = (): ((url: string, options?: OpenUrlOptions) => OpenUrlResult) => {
    const host = useHost();
    return useCallback(
        (url: string, options?: OpenUrlOptions): OpenUrlResult => host.navigation.openUrl(url, options),
        [host]
    );
};

export interface HomeScreenShortcutState {
    /** `null` while the first Telegram status check is still in flight. */
    readonly status: HomeScreenStatus | null;
    readonly add: () => void;
}

/** Tracks the Bot API 8.0 home-screen shortcut status (`missed` means an entry may be offered). */
export const useHomeScreenShortcut = (): HomeScreenShortcutState => {
    const host = useHost();
    const supported = host.capabilities.homeScreenShortcut;
    const [checkedStatus, setCheckedStatus] = useState<HomeScreenStatus | null>(null);

    useEffect(() => {
        if (!supported) return undefined;
        let active = true;
        const apply = (status: HomeScreenStatus): void => {
            if (active) setCheckedStatus(status);
        };
        const unsubscribe = host.homeScreen.subscribe(apply);
        void host.homeScreen.checkStatus().then(apply);
        return () => {
            active = false;
            unsubscribe();
        };
    }, [host, supported]);

    const add = useCallback(() => {
        host.ui.haptic.impact('light');
        host.homeScreen.add();
    }, [host]);

    return useMemo(
        () => ({ status: supported ? checkedStatus : 'unsupported', add }),
        [add, checkedStatus, supported]
    );
};

/**
 * Plain-string preference backed by `host.storage`: first render reads localStorage synchronously,
 * then CloudStorage hydration (whitelisted keys, newer wins) may replace it once.
 */
export const useCloudPreference = (key: CloudStorageKey): readonly [string | null, (next: string) => void] => {
    const host = useHost();
    const [value, setValue] = useState<string | null>(() => host.storage.readLocal(key));

    useEffect(() => {
        let active = true;
        void host.storage.readCloud(key).then((hydrated) => {
            if (active && hydrated !== null) setValue(hydrated);
        });
        return () => {
            active = false;
        };
    }, [host, key]);

    const update = useCallback(
        (next: string) => {
            setValue(next);
            void host.storage.writeCloud(key, next);
        },
        [host, key]
    );

    return [value, update] as const;
};

/** Acquires a ref-counted closing confirmation guard while `active` is true. */
export const useHostClosingConfirmation = (active: boolean): void => {
    const host = useHost();
    useEffect(() => {
        if (!active) return undefined;
        return host.lifecycle.holdClosingConfirmation();
    }, [active, host]);
};

/** Acquires a ref-counted vertical swipe lock (TG >= 7.7) while `active` is true. */
export const useHostVerticalSwipeLock = (active: boolean): void => {
    const host = useHost();
    useEffect(() => {
        if (!active) return undefined;
        return host.lifecycle.holdVerticalSwipeLock();
    }, [active, host]);
};

/** Binds Telegram SettingsButton (>= 7.0) or browser settings action while mounted. */
export const useHostSettingsAction = (onClick: (() => void) | null): void => {
    const host = useHost();
    const active = onClick !== null;
    const handlerRef = useRef<(() => void) | null>(onClick);

    useEffect(() => {
        handlerRef.current = onClick;
    }, [onClick]);

    useEffect(() => {
        if (!active) {
            host.navigation.setSettingsButton(null);
            return undefined;
        }
        host.navigation.setSettingsButton({
            visible: true,
            onClick: () => {
                handlerRef.current?.();
            },
        });
        return () => {
            host.navigation.setSettingsButton(null);
        };
    }, [active, host]);
};

/**
 * Coordinates a paired MainButton (primary) and optional SecondaryButton (TG >= 7.10)
 * on the single-stack action arbitrator without re-pushing handles on inline callback changes.
 */
export const useHostActionButtons = (
    primary: ActionButtonSpec | null,
    secondary: ActionButtonSpec | null = null
): void => {
    const host = useHost();
    const primaryClickRef = useRef<(() => void) | null>(primary?.onClick ?? null);
    const secondaryClickRef = useRef<(() => void) | null>(secondary?.onClick ?? null);
    const primaryHandleRef = useRef<ActionButtonHandle | null>(null);
    const secondaryHandleRef = useRef<ActionButtonHandle | null>(null);

    const primaryText = primary?.text ?? null;
    const primaryEnabled = primary?.enabled;
    const primaryLoading = primary?.loading;
    const primaryTone = primary?.tone;
    const primaryPosition = primary?.position;

    // SecondaryButton is always paired with a visible Primary button (Part 3 §4.1 #3)
    const effectiveSecondary = primary !== null ? secondary : null;
    const secondaryText = effectiveSecondary?.text ?? null;
    const secondaryEnabled = effectiveSecondary?.enabled;
    const secondaryLoading = effectiveSecondary?.loading;
    const secondaryTone = effectiveSecondary?.tone;
    const secondaryPosition = effectiveSecondary?.position;

    useEffect(() => {
        primaryClickRef.current = primary?.onClick ?? null;
    }, [primary?.onClick]);

    useEffect(() => {
        secondaryClickRef.current = effectiveSecondary?.onClick ?? null;
    }, [effectiveSecondary?.onClick]);

    useEffect(() => {
        if (primaryText === null) {
            primaryHandleRef.current?.pop();
            primaryHandleRef.current = null;
            return undefined;
        }
        const spec: ActionButtonSpec = {
            text: primaryText,
            enabled: primaryEnabled,
            loading: primaryLoading,
            tone: primaryTone,
            position: primaryPosition,
            onClick: () => {
                primaryClickRef.current?.();
            },
        };
        if (primaryHandleRef.current === null) {
            primaryHandleRef.current = host.actions.pushPrimary(spec);
        } else {
            primaryHandleRef.current.update(spec);
        }
        return undefined;
    }, [host, primaryEnabled, primaryLoading, primaryPosition, primaryText, primaryTone]);

    useEffect(() => {
        if (secondaryText === null) {
            secondaryHandleRef.current?.pop();
            secondaryHandleRef.current = null;
            return undefined;
        }
        const spec: ActionButtonSpec = {
            text: secondaryText,
            enabled: secondaryEnabled,
            loading: secondaryLoading,
            tone: secondaryTone,
            position: secondaryPosition,
            onClick: () => {
                secondaryClickRef.current?.();
            },
        };
        if (secondaryHandleRef.current === null) {
            secondaryHandleRef.current = host.actions.pushSecondary(spec);
        } else {
            secondaryHandleRef.current.update(spec);
        }
        return undefined;
    }, [host, secondaryEnabled, secondaryLoading, secondaryPosition, secondaryText, secondaryTone]);

    useEffect(
        () => () => {
            secondaryHandleRef.current?.pop();
            secondaryHandleRef.current = null;
            primaryHandleRef.current?.pop();
            primaryHandleRef.current = null;
        },
        []
    );
};
