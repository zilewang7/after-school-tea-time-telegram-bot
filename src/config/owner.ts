/**
 * The bot owner's identity as a number. Only a plain digit string counts;
 * anything else means "no owner" (an authorization decision never guesses at a
 * malformed id). Read lazily from `process.env` so offline tests can change it
 * between cases.
 */

const PLAIN_DIGITS = /^\d+$/;

/** null when OWNER_USER_ID is unset or not a plain number */
export const getOwnerUserId = (): number | null => {
    const raw = process.env.OWNER_USER_ID?.trim() ?? '';
    if (raw === '' || !PLAIN_DIGITS.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : null;
};

export const isOwnerUser = (userId: number): boolean => {
    const ownerUserId = getOwnerUserId();
    return ownerUserId !== null && ownerUserId === userId;
};
