/**
 * Shared `?theme=dark|light` and non-leaking Mini App footer link helpers for
 * SSR fast pages (`/t/`, `/g/`, `/x/`, Phase 3 Slice 3C).
 *
 * `/g/` and `/x/` store pre-rendered HTML in SQLite so Telegram's crawler
 * always sees the same bytes. Applying `?theme=` and the Mini App return link
 * at response time ensures both newly rendered and previously stored pages
 * honor `?theme=dark|light` without mutating stored rows.
 */
import { escapeHtml } from '../telegram/formatters/markdown-html.js';

export type SsrPageTheme = 'dark' | 'light';

export const parseSsrPageTheme = (raw: string | undefined): SsrPageTheme | undefined => {
    if (raw === 'dark' || raw === 'light') return raw;
    return undefined;
};

const LEGACY_THEME_OVERRIDE_STYLE = [
    ':root[data-theme="dark"]{color-scheme:dark;--bg:#0f1216;--card:#1b2027;--text:#e9edf1;--muted:#96a0aa;--line:#2c333d;--accent:#6aa9ef;--danger:#ff7b72;}',
    ':root[data-theme="light"]{color-scheme:light;--bg:#f2f3f5;--card:#ffffff;--text:#1a1a1a;--muted:#707579;--line:#e4e6e8;--accent:#2f7bd9;--danger:#c0392b;}',
].join('');

const MINIAPP_FOOTER_STYLE =
    '.footer{display:flex;flex-wrap:wrap;align-items:center;gap:12px;justify-content:space-between;}.miniapp{display:inline-block;padding:6px 12px;border-radius:999px;background:var(--accent);color:#fff;text-decoration:none;font-size:13px;font-weight:600;}';

/** Apply `?theme=dark|light` cleanly to either newly rendered or legacy cached SSR HTML. */
export const applySsrThemeToHtml = (html: string, theme: SsrPageTheme | undefined): string => {
    if (theme === undefined) return html;
    let out = html;
    if (out.includes('<html lang="zh-CN">')) {
        out = out.replace('<html lang="zh-CN">', `<html lang="zh-CN" data-theme="${theme}">`);
    } else if (!out.includes('data-theme=')) {
        out = out.replace(/<html\b([^>]*)>/i, `<html$1 data-theme="${theme}">`);
    }
    if (!out.includes(':root[data-theme="dark"]')) {
        out = out.replace('</style>', `${LEGACY_THEME_OVERRIDE_STYLE}</style>`);
    }
    return out;
};

/** Inject a non-leaking Mini App deep link into the SSR page footer when configured. */
export const applySsrMiniAppFooterLink = (html: string, deepLink: string | null): string => {
    if (deepLink === null || deepLink === '' || html.includes('class="miniapp"')) return html;
    let out = html;
    if (!out.includes('.miniapp{') && !out.includes('.miniapp {')) {
        out = out.replace('</style>', `${MINIAPP_FOOTER_STYLE}</style>`);
    }
    const anchor = `<a class="miniapp" href="${escapeHtml(deepLink)}" target="_blank" rel="noopener noreferrer">在 Telegram 查看完整回复</a>`;
    return out.replace('</footer>', `${anchor}</footer>`);
};
