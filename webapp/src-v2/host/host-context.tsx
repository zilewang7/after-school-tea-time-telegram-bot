import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createHostBridge } from './create-host-bridge';
import type {
    ActionBarSnapshot,
    BackButtonSnapshot,
    HostBridge,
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

/** Provides a HostBridge instance to the v2 tree and coordinates theme sync & lifecycle ready(). */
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
