/**
 * Pure thinking-page link protocol (L0): switch, URL builders, attempt key and
 * token-to-ref helpers shared by telegram formatters, services and panel routes.
 *
 * The env is read per call rather than once at import: offline cases set it
 * before invoking, and production injects it through compose.
 */
import { isThinkingLinkFlagEnabled } from '../config/runtime.js';
import { encodeStartParam } from './contracts/start-param.js';
import { miniAppDirectLink, webappPublicUrl } from './public-url.js';
import { isShareToken } from './share-token.js';

/** The two entries the bot points its message at */
export interface ThinkingLinkRef {
    token: string;
    /** Mini App Direct Link; the message's visible text links here */
    miniAppUrl: string;
    /** Plain SSR page; the link preview opens here */
    fastPageUrl: string;
}

/** The attempt a live stream entry belongs to; it is known before any token exists */
export interface ThinkingAttemptInput {
    chatId: number;
    firstMessageId: number;
    versionId: number;
}

/** On unless `THINKING_LINK` is exactly `0`, and only meaningful with a public URL */
export const thinkingLinkEnabled = (): boolean =>
    isThinkingLinkFlagEnabled() && webappPublicUrl() !== '';

/** The public path of one fast page */
export const thinkingFastPagePath = (token: string): string => `/t/${token}`;

/** The absolute public URL of one fast page; relative when WEBAPP_PUBLIC_URL is unset */
export const thinkingFastPageUrl = (token: string): string =>
    `${webappPublicUrl()}${thinkingFastPagePath(token)}`;

/** The Mini App page path; the webapp routes this itself, no public origin involved */
export const thinkingMiniAppPath = (token: string): string => `/think/${token}`;

/** `t.me/<bot>/<panel>?startapp=t<token>`; null when BOT_USER_NAME is not configured */
export const thinkingMiniAppDeepLink = (token: string): string | null =>
    miniAppDirectLink(encodeStartParam({ kind: 'thinking', token }));

/** The token of one of our own fast-page URLs (absolute or relative); null for anything else */
export const thinkingTokenOfUrl = (url: string): string | null => {
    const lastSegment = url.split('/').at(-1) ?? '';
    return isShareToken(lastSegment) ? lastSegment : null;
};

/**
 * The ref of a token, or null when it cannot be a working link. Without a public
 * URL the whole feature is off; without BOT_USER_NAME the text link falls back to
 * the fast page, so the message is still tappable.
 */
export const thinkingLinkRefOfToken = (token: string): ThinkingLinkRef | null => {
    if (!isShareToken(token) || webappPublicUrl() === '') return null;
    const fastPageUrl = thinkingFastPageUrl(token);
    const miniAppUrl = thinkingMiniAppDeepLink(token) ?? fastPageUrl;
    return { token, miniAppUrl, fastPageUrl };
};

/** The live-stream key of one reply version (`chatId:firstMessageId:versionId`) */
export const thinkingAttemptKeyOf = (input: ThinkingAttemptInput): string =>
    `${input.chatId}:${input.firstMessageId}:${input.versionId}`;

/** The link a stored version replays on retry / version switch; null for old versions */
export const thinkingLinkRefOfVersion = (version: { thinkingLinkToken?: string }): ThinkingLinkRef | null => {
    const token = version.thinkingLinkToken;
    if (token === undefined || token === '') return null;
    return thinkingLinkRefOfToken(token);
};
