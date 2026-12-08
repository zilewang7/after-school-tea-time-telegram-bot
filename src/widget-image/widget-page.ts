/**
 * Widget page wrapper: turns a widget HTML fragment into a complete document
 * for the renderer sidecar and for the Mini App iframe.
 *
 * The fragment comes from the A2UI compiler or from the model (HTML mode) and
 * assumes it is dropped inside a Telegram bubble: it reads `--tg-theme-*`
 * variables and expects the viewport width to be the bubble width. This module
 * supplies both, plus an optional height reporter so the iframe can size
 * itself to the content.
 */

export type WidgetTheme = 'light' | 'dark';

export interface WidgetDocumentOptions {
    /** Colour scheme; light when unset */
    readonly theme?: WidgetTheme;
    /** Inject the postMessage height reporter (Mini App iframe only) */
    readonly reportHeight?: boolean;
}

/**
 * Telegram theme values per colour scheme. Widgets style themselves with these
 * variables, so a light widget stays readable in dark mode.
 */
const THEME_VARIABLES: Readonly<Record<WidgetTheme, Readonly<Record<string, string>>>> = {
    light: {
        '--tg-theme-bg-color': '#ffffff',
        '--tg-theme-secondary-bg-color': '#f1f1f1',
        '--tg-theme-text-color': '#111111',
        '--tg-theme-hint-color': '#707579',
        '--tg-theme-link-color': '#2678b6',
        '--tg-theme-button-color': '#3390ec',
        '--tg-theme-button-text-color': '#ffffff',
        '--tg-theme-header-bg-color': '#ffffff',
        '--tg-theme-accent-text-color': '#168acd',
        '--tg-theme-section-bg-color': '#ffffff',
        '--tg-theme-section-header-text-color': '#707579',
        '--tg-theme-subtitle-text-color': '#707579',
        '--tg-theme-destructive-text-color': '#e53935',
    },
    dark: {
        '--tg-theme-bg-color': '#17212b',
        '--tg-theme-secondary-bg-color': '#232e3c',
        '--tg-theme-text-color': '#f5f5f5',
        '--tg-theme-hint-color': '#708499',
        '--tg-theme-link-color': '#6ab3f3',
        '--tg-theme-button-color': '#5288c1',
        '--tg-theme-button-text-color': '#ffffff',
        '--tg-theme-header-bg-color': '#17212b',
        '--tg-theme-accent-text-color': '#6ab3f3',
        '--tg-theme-section-bg-color': '#232e3c',
        '--tg-theme-section-header-text-color': '#708499',
        '--tg-theme-subtitle-text-color': '#708499',
        '--tg-theme-destructive-text-color': '#ff6b6b',
    },
};

/** A document already wrapped by a caller (e.g. the share card) is left alone */
const COMPLETE_DOCUMENT_PATTERN = /^\s*(?:<!doctype\s+html|<html[\s>])/i;

export const isCompleteHtmlDocument = (html: string): boolean => COMPLETE_DOCUMENT_PATTERN.test(html);

const themeVariablesCss = (theme: WidgetTheme): string =>
    Object.entries(THEME_VARIABLES[theme])
        .map(([name, value]) => `${name}:${value}`)
        .join(';');

/**
 * Base rules for the wrapper. The body must not set a width: the renderer's
 * viewport is the bubble width, and a content-box width would overflow it.
 */
const baseCss = (theme: WidgetTheme): string =>
    [
        '*,*::before,*::after{box-sizing:border-box}',
        'html,body{margin:0;padding:0}',
        `html{color-scheme:${theme}}`,
        'body{background:var(--tg-theme-bg-color);color:var(--tg-theme-text-color);',
        'font:15px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans CJK SC","Noto Sans SC",sans-serif;',
        '-webkit-font-smoothing:antialiased;overflow-wrap:break-word}',
        'img,svg,canvas{max-width:100%}',
    ].join('');

const SERIALIZED_THEME_PALETTES = JSON.stringify(THEME_VARIABLES);

/**
 * Mini App iframe bridge: reports content height (`k-on-bot:widget-height`),
 * announces readiness (`k-on-bot:widget-ready`), and listens for dynamic theme
 * updates (`k-on-bot:widget-theme`) from the parent window.
 *
 * Injected into `<head>` before widget markup and scripts so a widget script
 * that throws cannot disable resizing or theme synchronization.
 */
const WIDGET_BRIDGE_SCRIPT = `(function () {
    if (window.parent === window) return;
    var THEME_PALETTES = ${SERIALIZED_THEME_PALETTES};
    var THEME_VAR_NAME = /^--tg-theme-[a-z-]+$/;
    var THEME_VAR_VALUE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\\(\\s*[\\d.,\\s%/]+\\s*\\))$/;
    var lastHeight = 0;
    function measure() {
        var body = document.body;
        if (!body) return 0;
        return Math.ceil(Math.max(body.getBoundingClientRect().height, body.scrollHeight, 1));
    }
    function postToParent(payload) {
        try {
            window.parent.postMessage(payload, '*');
        } catch (error) {
            // a hostile parent origin only means no bridge traffic
        }
    }
    function report() {
        var height = measure();
        if (height <= 0 || height === lastHeight) return;
        lastHeight = height;
        postToParent({ type: 'k-on-bot:widget-height', height: height });
    }
    function applyTheme(theme, themeVars) {
        var root = document.documentElement;
        if (!root) return;
        var palette = THEME_PALETTES[theme];
        if (!palette) return;
        root.style.colorScheme = theme;
        var keys = Object.keys(palette);
        for (var i = 0; i < keys.length; i += 1) {
            var key = keys[i];
            root.style.setProperty(key, palette[key]);
        }
        if (themeVars && typeof themeVars === 'object' && !Array.isArray(themeVars)) {
            var overrideKeys = Object.keys(themeVars);
            for (var j = 0; j < overrideKeys.length; j += 1) {
                var name = overrideKeys[j];
                var raw = themeVars[name];
                if (typeof raw !== 'string') continue;
                var value = raw.trim();
                if (THEME_VAR_NAME.test(name) && THEME_VAR_VALUE.test(value)) {
                    root.style.setProperty(name, value);
                }
            }
        }
        report();
    }
    function onMessage(event) {
        if (!event || event.source !== window.parent) return;
        var data = event.data;
        if (!data || typeof data !== 'object' || data.type !== 'k-on-bot:widget-theme') return;
        if (data.theme !== 'light' && data.theme !== 'dark') return;
        applyTheme(data.theme, data.themeVars);
    }
    window.addEventListener('message', onMessage);
    postToParent({ type: 'k-on-bot:widget-ready', version: 1, supportsThemeSync: true });
    function watch() {
        report();
        if (typeof ResizeObserver === 'function' && document.body) {
            new ResizeObserver(report).observe(document.body);
        }
    }
    window.addEventListener('load', report);
    window.addEventListener('resize', report);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);
    else watch();
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(report);
    // Late layout shifts (async images, animations) settle within a few seconds
    var polls = 0;
    var timer = setInterval(function () {
        report();
        polls += 1;
        if (polls >= 20) clearInterval(timer);
    }, 250);
})();`;

/**
 * The fragment styles its own body with the padding a Telegram bubble would
 * otherwise provide. Our iframes and renders draw the frame themselves, so that
 * padding shows up as a white band around the card: strip it. Appended after
 * the fragment so it wins over the fragment's own body rules.
 */
const EDGE_TO_EDGE_CSS = 'html,body{margin:0!important;padding:0!important}';

const resolveTheme = (theme: WidgetTheme | undefined): WidgetTheme => (theme === 'dark' ? 'dark' : 'light');

/**
 * Wrap a widget fragment into a complete document. A complete document is
 * returned unchanged, so callers can pass either kind.
 */
export const widgetDocument = (html: string, options: WidgetDocumentOptions = {}): string => {
    if (isCompleteHtmlDocument(html)) return html;

    const theme = resolveTheme(options.theme);
    const style = `:root{${themeVariablesCss(theme)}}${baseCss(theme)}`;
    const reporter = options.reportHeight === true ? `<script>${WIDGET_BRIDGE_SCRIPT}</script>` : '';
    return (
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        `<style>${style}</style>${reporter}</head><body>${html}<style>${EDGE_TO_EDGE_CSS}</style></body></html>`
    );
};
