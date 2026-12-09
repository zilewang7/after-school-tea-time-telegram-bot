import { match, P } from 'ts-pattern';
import { describeWriteError, isPanelApiError } from '../../api';

/** `/login?code=<CODE>`: the copyable login URL `/web` sends */
export const LOGIN_CODE_PARAM = 'code';

/** Crockford Base32 plus the separators people type; anything else is not a code */
const LOGIN_CODE_PATTERN = /^[0-9A-Za-z\s-]{4,32}$/;

/** The code carried by the URL, uppercased; null when absent or not code-shaped */
export const readLoginLinkCode = (searchParams: URLSearchParams): string | null => {
    const raw = searchParams.get(LOGIN_CODE_PARAM)?.trim() ?? '';
    return LOGIN_CODE_PATTERN.test(raw) ? raw.toUpperCase() : null;
};

/** The same query without the code (keeps `next` and anything else) */
export const searchWithoutLoginCode = (searchParams: URLSearchParams): URLSearchParams => {
    const next = new URLSearchParams(searchParams);
    next.delete(LOGIN_CODE_PARAM);
    return next;
};

interface BrowserLocationLike {
    readonly location: { readonly href: string };
    readonly history: {
        readonly state: unknown;
        replaceState: (state: unknown, unused: string, url: string) => void;
    };
}

/**
 * Drop `code` from the address bar right away so the credential does not stay
 * in browser history or leak through a Referer header. The history state is
 * kept, so the router's own entry is not disturbed.
 */
export const stripLoginCodeFromBrowserUrl = (browser: BrowserLocationLike): boolean => {
    const url = new URL(browser.location.href);
    if (!url.searchParams.has(LOGIN_CODE_PARAM)) return false;
    url.searchParams.delete(LOGIN_CODE_PARAM);
    browser.history.replaceState(browser.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    return true;
};

const INVALID_CODE_HINT = '请在 Bot 私聊重新发送 /web 获取新的身份码后再试。';

/** User-facing text for a failed login; `fromLink` names the login link as the source */
export const describeLoginError = (error: unknown, fromLink: boolean): string => {
    if (!isPanelApiError(error)) return '登录失败，请检查身份码后重试';
    return match(error)
        .with({ kind: 'http', status: 401 }, () =>
            fromLink ? `登录链接中的身份码无效或已过期。${INVALID_CODE_HINT}` : `身份码无效或已过期。${INVALID_CODE_HINT}`
        )
        .with({ kind: 'http', status: 429 }, () => '尝试太频繁，请稍后再试')
        .with({ kind: 'http', status: P.union(403, 404) }, () => '网页登录未启用，请直接在 Telegram 客户端中打开面板。')
        .otherwise(() => describeWriteError(error).message);
};
