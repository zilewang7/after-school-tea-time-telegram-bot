/** Kept as `kob:v2:` so preferences saved on devices and in CloudStorage stay readable. */
export const CLOUD_STORAGE_KEY_PREFIX = 'kob:v2:' as const;
/** Telegram CloudStorage enforces 4096 bytes per value; keep headroom safe. */
export const CLOUD_STORAGE_MAX_BYTES = 4096;

export type CloudStorageKey = `${typeof CLOUD_STORAGE_KEY_PREFIX}${string}`;

/** Design §4.3: the only keys allowed to leave the device via Telegram CloudStorage. */
export const CLOUD_SYNC_KEYS = [
    'kob:v2:stats-range',
    'kob:v2:pinned-chats',
    'kob:v2:tools-md-pref',
    'kob:v2:tool-groups-collapsed',
    'kob:v2:conv-view-mode',
    'kob:v2:last-route',
] as const;

export type CloudSyncKey = (typeof CLOUD_SYNC_KEYS)[number];

/** Upper bound for the `{ v, t }` envelope JSON stored per synced key (half of Telegram's 4096 limit). */
export const CLOUD_ENVELOPE_MAX_BYTES = 2048;

const TELEGRAM_CLOUD_KEY_UNSAFE_CHARS = /[^A-Za-z0-9_-]/g;

const SAFE_THEME_CSS_VAR_PATTERN = /^--tg-theme-[a-z-]+$/;
const SAFE_CSS_COLOR_PATTERN = /^(?:#[0-9a-fA-F]{3,8}|rgba?\([\d.,\s%]+\))$/;
const TELEGRAM_WEB_URL_PATTERN = /^https?:\/\/(?:www\.)?t\.me(?:\/|\?|$)/i;
const TELEGRAM_SCHEME_PATTERN = /^tg:\/\//i;
const HTTP_URL_PATTERN = /^https?:\/\//i;

/** Parses a dotted numeric version string like `7.10` into numeric parts. */
const parseVersionParts = (version: string): number[] | null => {
    const trimmed = version.trim();
    if (trimmed === '') return null;
    const rawParts = trimmed.split('.');
    const parts: number[] = [];
    for (const part of rawParts) {
        if (!/^\d+$/.test(part)) return null;
        parts.push(Number(part));
    }
    return parts;
};

/** Compares two dotted numeric versions: -1 if a < b, 0 if equal, 1 if a > b, null if invalid. */
export const compareVersion = (left: string, right: string): -1 | 0 | 1 | null => {
    const leftParts = parseVersionParts(left);
    const rightParts = parseVersionParts(right);
    if (leftParts === null || rightParts === null) return null;
    const length = Math.max(leftParts.length, rightParts.length);
    for (let index = 0; index < length; index += 1) {
        const a = leftParts[index] ?? 0;
        const b = rightParts[index] ?? 0;
        if (a < b) return -1;
        if (a > b) return 1;
    }
    return 0;
};

/** Returns true when `current` is a valid version >= `minimum`. */
export const isVersionAtLeast = (current: string | null | undefined, minimum: string): boolean => {
    if (typeof current !== 'string') return false;
    const result = compareVersion(current, minimum);
    return result !== null && result >= 0;
};

/** Checks whether a URL targets Telegram (`https://t.me/...`, `http://t.me/...`, or `tg://...`). */
export const isTelegramUrl = (url: string): boolean => {
    const trimmed = url.trim();
    return TELEGRAM_SCHEME_PATTERN.test(trimmed) || TELEGRAM_WEB_URL_PATTERN.test(trimmed);
};

/** Checks whether a URL uses an allowed http(s) scheme. */
export const isSafeHttpUrl = (url: string): boolean => HTTP_URL_PATTERN.test(url.trim());

/** Checks whether a URL is safe to open externally (http/https/tg). */
export const isSafeExternalUrl = (url: string): boolean => isTelegramUrl(url) || isSafeHttpUrl(url);

/** Whitelist check for `--tg-theme-*` CSS custom property names. */
export const isSafeThemeCssVarName = (name: string): boolean => SAFE_THEME_CSS_VAR_PATTERN.test(name);

/** Whitelist check for hex / rgb() / rgba() CSS color values (blocks CSS injection). */
export const isSafeCssColor = (value: string): boolean => SAFE_CSS_COLOR_PATTERN.test(value.trim());

/** Computes UTF-8 byte length of a string without relying on Node Buffer. */
export const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;

/** Validates that a key conforms to the non-sensitive `kob:v2:*` CloudStorage allowlist. */
export const isCloudStorageKey = (key: string): key is CloudStorageKey =>
    key.startsWith(CLOUD_STORAGE_KEY_PREFIX) && key.length > CLOUD_STORAGE_KEY_PREFIX.length;

/** True only for keys on the §4.3 CloudStorage whitelist; other `kob:v2:*` keys stay local-only. */
export const isCloudSyncKey = (key: string): key is CloudSyncKey => CLOUD_SYNC_KEYS.some((item) => item === key);

/**
 * Maps a logical `kob:v2:*` key to a Telegram-safe CloudStorage key.
 * Telegram accepts only `A-Z a-z 0-9 _ -` (1-128 chars), so `:` would fail with KEY_INVALID.
 */
export const toTelegramCloudKey = (key: string): string =>
    key.replace(TELEGRAM_CLOUD_KEY_UNSAFE_CHARS, '_').slice(0, 128);
