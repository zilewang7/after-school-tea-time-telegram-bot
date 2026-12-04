/**
 * Bot identity configuration (Layer 1): token, numeric user id, display name,
 * and Telegram username. Every reader is lazy so offline tests that mutate
 * `process.env` before or after import observe the live value.
 */

export const getBotToken = (): string | undefined => process.env.BOT_TOKEN;

/** Parsed positive safe-integer BOT_USER_ID; null when unset or invalid. */
export const getBotUserId = (): number | null => {
    const raw = (process.env.BOT_USER_ID ?? '').trim();
    if (raw === '') return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

/** Raw numeric conversion of BOT_USER_ID (NaN when unset); matches legacy `Number(process.env.BOT_USER_ID)`. */
export const getBotUserIdNumber = (): number => Number(process.env.BOT_USER_ID);

/** Whether `userId` matches the configured BOT_USER_ID. */
export const isBotUserId = (userId: number | undefined): boolean => {
    const botId = getBotUserId();
    return botId !== null && userId === botId;
};

/** Display name used for stored bot rows (falls back when unset or empty). */
export const getBotName = (fallback = 'Bot'): string => process.env.BOT_NAME || fallback;

/** Display name preserving explicit empty strings (falls back only when undefined). */
export const getBotNameOrDefault = (fallback: string): string => process.env.BOT_NAME ?? fallback;

/** Trimmed bot username without leading/trailing spaces (empty string when unset). */
export const getBotUserName = (): string => (process.env.BOT_USER_NAME ?? '').trim();

/** Raw BOT_USER_NAME env value without trimming. */
export const getBotUserNameRaw = (): string | undefined => process.env.BOT_USER_NAME;

/** Trimmed bot username with any leading `@` stripped. */
export const getBotUserNameNormalized = (): string => getBotUserName().replace(/^@+/, '');
