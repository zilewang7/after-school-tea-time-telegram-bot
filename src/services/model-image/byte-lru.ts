/**
 * A least-recently-used map bounded by the bytes its values hold. A Map keeps
 * insertion order, so re-inserting on every read makes its first key the
 * least recently used one.
 */

export interface ByteLru<Value> {
    readonly get: (key: string) => Value | undefined;
    readonly set: (key: string, value: Value) => void;
    /** Bytes currently held */
    readonly size: () => number;
}

export const createByteLru = <Value>(
    maxBytes: number,
    costOf: (value: Value) => number
): ByteLru<Value> => {
    const entries = new Map<string, { readonly value: Value; readonly cost: number }>();
    let heldBytes = 0;

    const evictUntilWithin = (limit: number): void => {
        for (const [key, entry] of entries) {
            if (heldBytes <= limit) return;
            entries.delete(key);
            heldBytes -= entry.cost;
        }
    };

    return {
        get: (key) => {
            const entry = entries.get(key);
            if (entry === undefined) return undefined;
            entries.delete(key);
            entries.set(key, entry);
            return entry.value;
        },
        set: (key, value) => {
            const cost = costOf(value);
            // A value larger than the whole budget (or a zero budget) is not kept at all
            if (cost > maxBytes) return;
            const previous = entries.get(key);
            if (previous !== undefined) {
                entries.delete(key);
                heldBytes -= previous.cost;
            }
            evictUntilWithin(maxBytes - cost);
            entries.set(key, { value, cost });
            heldBytes += cost;
        },
        size: () => heldBytes,
    };
};
