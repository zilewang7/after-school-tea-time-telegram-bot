/** Checks whether an unknown value is a non-null plain/object record. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

/** Checks whether an unknown value is a non-empty string. */
export const isNonEmptyString = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0;

/** Checks whether an unknown value is a finite number. */
export const isFiniteNumber = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);

/** Checks whether an unknown value is callable. */
export const isCallable = (value: unknown): value is (...args: readonly unknown[]) => unknown =>
    typeof value === 'function';

/** Reads an own or inherited property from a record safely without type casts. */
export const getProperty = (target: object, key: string): unknown => Reflect.get(target, key);

/** Reads a string property from a record, or null when missing/non-string. */
export const getStringProperty = (target: object, key: string): string | null => {
    const value = Reflect.get(target, key);
    return typeof value === 'string' ? value : null;
};

/** Reads a non-empty string property from a record, or null when missing/empty. */
export const getNonEmptyStringProperty = (target: object, key: string): string | null => {
    const value = Reflect.get(target, key);
    return typeof value === 'string' && value.length > 0 ? value : null;
};

/** Reads a boolean property from a record, or null when missing/non-boolean. */
export const getBooleanProperty = (target: object, key: string): boolean | null => {
    const value = Reflect.get(target, key);
    return typeof value === 'boolean' ? value : null;
};
