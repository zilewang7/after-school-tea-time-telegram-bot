import type { JailbreakSessionView } from '../../contracts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Domain default: `/jb` sessions live 7 days and every reply renews them. */
export const JAILBREAK_DEFAULT_TTL_HOURS = 7 * 24;
export const JAILBREAK_EXPIRING_SOON_MS = DAY_MS;
export const JAILBREAK_TEMPLATE_DISABLED_TEXT = '策略模板已停用：这棵树现在按默认提示词回复';
export const JAILBREAK_FOLLOW_CHAT_MODEL = '跟随群模型';

/** "剩 6 天 21 小时" / "剩 5 小时" / "剩 12 分钟" / "已到期". */
export const formatJailbreakRemaining = (remainingMs: number): string => {
    if (remainingMs <= 0) return '已到期';
    const days = Math.floor(remainingMs / DAY_MS);
    const hours = Math.floor((remainingMs % DAY_MS) / HOUR_MS);
    if (days > 0) return hours > 0 ? `剩 ${days} 天 ${hours} 小时` : `剩 ${days} 天`;
    if (hours > 0) return `剩 ${hours} 小时`;
    return `剩 ${Math.max(1, Math.floor(remainingMs / MINUTE_MS))} 分钟`;
};

/** Remaining share of the sliding TTL window, 0–100. */
export const jailbreakTtlPercent = (remainingMs: number, ttlHours: number): number => {
    const totalMs = ttlHours * HOUR_MS;
    if (totalMs <= 0) return 0;
    return Math.min(100, Math.max(0, Math.round((remainingMs / totalMs) * 100)));
};

export const isJailbreakExpiringSoon = (remainingMs: number): boolean =>
    remainingMs > 0 && remainingMs < JAILBREAK_EXPIRING_SOON_MS;

/** A disabled or deleted template has no name in the view; keep its id visible. */
export const jailbreakPolicyLabelOf = (session: JailbreakSessionView): string =>
    session.profileName ?? `模板 #${session.profileId}`;

export const jailbreakModelLabelOf = (model: string | null): string => model ?? JAILBREAK_FOLLOW_CHAT_MODEL;

/** "policy:debate · 跟随群模型 · Bob 开启" (Jb.dc.html meta line). */
export const jailbreakMetaLineOf = (session: JailbreakSessionView): string =>
    `${jailbreakPolicyLabelOf(session)} · ${jailbreakModelLabelOf(session.model)} · ${session.createdByName} 开启`;
