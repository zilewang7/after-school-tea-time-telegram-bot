/**
 * Core runtime infrastructure and shared feature switches (Layers 1 & 2).
 *
 * Every reader reads `process.env` lazily so offline tests can change values
 * across cases without stale import-time snapshots.
 */

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

export const getTimeZone = (fallback = DEFAULT_TIME_ZONE): string => process.env.TZ || fallback;

export const getBotProxy = (): string | undefined => process.env.BOT_PROXY;

export const getLocalApiRoot = (): string | undefined => process.env.TG_LOCAL_API_ROOT;

export const getLocalApiRootTrimmed = (): string | undefined => process.env.TG_LOCAL_API_ROOT?.trim();

export const getDbPathEnv = (): string | undefined => process.env.DB_PATH;

export const getLuoxuPreviewUrl = (): string | undefined => process.env.LUOXU_PREVIEW_URL;

export const getWebappPublicUrlRaw = (): string | undefined => process.env.WEBAPP_PUBLIC_URL;

/** The panel's public origin without a trailing slash; '' when not configured. */
export const getWebappPublicUrl = (): string =>
    (process.env.WEBAPP_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');

export const getWebappBotShortName = (fallback = 'panel'): string =>
    (process.env.WEBAPP_BOT_SHORT_NAME ?? '').trim() || fallback;

export const getWebappPortRaw = (): string | undefined => process.env.WEBAPP_PORT;

export const getWebappShareSecret = (): string | undefined => process.env.WEBAPP_SHARE_SECRET;

export const isShareEnabled = (): boolean => process.env.SHARE_ENABLED !== '0';

export const isShareContextExpandEnabled = (): boolean =>
    process.env.SHARE_CONTEXT_EXPAND !== '0' && isShareEnabled();

export const isThinkingLinkFlagEnabled = (): boolean => (process.env.THINKING_LINK ?? '').trim() !== '0';

export const isSearchLinkFlagEnabled = (): boolean => (process.env.SEARCH_LINK ?? '').trim() !== '0';

export const isToolLogLinkFlagEnabled = (): boolean => (process.env.TOOL_LOG_LINK ?? '').trim() !== '0';

export const getSkillsDir = (): string | undefined => {
    const trimmed = process.env.SKILLS_DIR?.trim();
    return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

export const getDefaultModelEnv = (): string | undefined => process.env.DEFAULT_MODEL;

export type PanelUiVersion = 'v1' | 'v2';

/** Default Mini App UI variant (`PANEL_UI_DEFAULT`); falls back to `'v1'` when unset or invalid. */
export const getPanelUiDefault = (): PanelUiVersion => {
    const raw = process.env.PANEL_UI_DEFAULT?.trim();
    return raw === 'v2' ? 'v2' : 'v1';
};

/** Circuit breaker for panel SSE streams (`PANEL_SSE_ENABLED=0` disables SSE cleanly). */
export const isPanelSseEnabled = (): boolean => (process.env.PANEL_SSE_ENABLED ?? '').trim() !== '0';
