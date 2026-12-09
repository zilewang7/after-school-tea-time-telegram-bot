import type {
    ActionBarSnapshot,
    ActionButtonHandle,
    ActionButtonSpec,
    HostActionsBridge,
} from './types';

interface ActionStackEntry {
    readonly id: symbol;
    spec: ActionButtonSpec | null;
}

export interface ActionBarControllerHooks {
    readonly primaryNative: boolean;
    readonly secondaryNative: boolean;
    readonly syncPrimary?: (spec: ActionButtonSpec | null) => void;
    readonly syncSecondary?: (spec: ActionButtonSpec | null) => void;
}

/**
 * Single-stack arbitrator for MainButton (primary) and SecondaryButton (secondary).
 * Base slots (`setPrimary`/`setSecondary`) sit beneath pushed handles (`pushPrimary`/`pushSecondary`).
 * Popping a handle cleanly restores the previous entry's state.
 */
export const createActionBarController = (hooks: ActionBarControllerHooks): HostActionsBridge => {
    let basePrimary: ActionButtonSpec | null = null;
    let baseSecondary: ActionButtonSpec | null = null;
    const primaryStack: ActionStackEntry[] = [];
    const secondaryStack: ActionStackEntry[] = [];

    const listeners = new Set<() => void>();

    const resolveActive = (
        stack: readonly ActionStackEntry[],
        base: ActionButtonSpec | null
    ): ActionButtonSpec | null => {
        if (stack.length > 0) {
            const top = stack[stack.length - 1];
            return top === undefined ? base : top.spec;
        }
        return base;
    };

    let snapshot: ActionBarSnapshot = {
        primary: null,
        secondary: null,
        primaryNative: hooks.primaryNative,
        secondaryNative: hooks.secondaryNative,
    };

    const syncAndNotify = (): void => {
        const nextPrimary = resolveActive(primaryStack, basePrimary);
        // SecondaryButton only ever appears paired with a visible MainButton (design §4.1 #3)
        const nextSecondary = nextPrimary === null ? null : resolveActive(secondaryStack, baseSecondary);

        const primaryChanged = nextPrimary !== snapshot.primary;
        const secondaryChanged = nextSecondary !== snapshot.secondary;
        if (!primaryChanged && !secondaryChanged) return;

        snapshot = {
            primary: nextPrimary,
            secondary: nextSecondary,
            primaryNative: hooks.primaryNative,
            secondaryNative: hooks.secondaryNative,
        };

        if (primaryChanged) {
            try {
                hooks.syncPrimary?.(nextPrimary);
            } catch {
                // Keep snapshot consistent if host SDK throws
            }
        }
        if (secondaryChanged) {
            try {
                hooks.syncSecondary?.(nextSecondary);
            } catch {
                // Keep snapshot consistent if host SDK throws
            }
        }

        for (const listener of listeners) listener();
    };

    const pushSlot = (stack: ActionStackEntry[], initialSpec: ActionButtonSpec): ActionButtonHandle => {
        const entry: ActionStackEntry = { id: Symbol('action-button'), spec: initialSpec };
        stack.push(entry);
        syncAndNotify();

        let popped = false;
        return {
            update: (nextSpec: ActionButtonSpec | null) => {
                if (popped) return;
                entry.spec = nextSpec;
                syncAndNotify();
            },
            pop: () => {
                if (popped) return;
                popped = true;
                const index = stack.findIndex((item) => item.id === entry.id);
                if (index !== -1) {
                    stack.splice(index, 1);
                    syncAndNotify();
                }
            },
        };
    };

    return {
        pushPrimary: (spec: ActionButtonSpec): ActionButtonHandle => pushSlot(primaryStack, spec),
        pushSecondary: (spec: ActionButtonSpec): ActionButtonHandle => pushSlot(secondaryStack, spec),
        setPrimary: (spec: ActionButtonSpec | null): void => {
            basePrimary = spec;
            syncAndNotify();
        },
        setSecondary: (spec: ActionButtonSpec | null): void => {
            baseSecondary = spec;
            syncAndNotify();
        },
        getSnapshot: (): ActionBarSnapshot => snapshot,
        subscribe: (listener: () => void): (() => void) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
};
