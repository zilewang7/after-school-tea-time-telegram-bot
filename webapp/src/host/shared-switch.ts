/**
 * Ref-counted switch for shared host locks (closing confirmation, vertical swipe lock).
 * Activates on 0 -> 1, deactivates on 1 -> 0, and every release handle is idempotent.
 */
export interface RefCountedSwitch {
    readonly acquire: () => () => void;
    readonly getCount: () => number;
}

export const createRefCountedSwitch = (turnOn: () => void, turnOff: () => void): RefCountedSwitch => {
    let holders = 0;

    return {
        acquire: (): (() => void) => {
            holders += 1;
            if (holders === 1) {
                try {
                    turnOn();
                } catch {
                    // Host call failures must never break caller lifecycle
                }
            }
            let released = false;
            return () => {
                if (released) return;
                released = true;
                holders = Math.max(0, holders - 1);
                if (holders === 0) {
                    try {
                        turnOff();
                    } catch {
                        // Best-effort cleanup on last release
                    }
                }
            };
        },
        getCount: (): number => holders,
    };
};
