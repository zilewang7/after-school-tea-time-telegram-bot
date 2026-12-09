import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { serverNowMs } from '../../api';
import type { ReplyWidget } from '../../contracts';
import {
    useHost,
    useHostTheme,
    WIDGET_READY_MESSAGE_TYPE,
    type ColorScheme,
} from '../../host';
import { getBooleanProperty, isRecord } from '../../shared';
import { Badge } from '../../ui';
import { errorText, headerBadges, hintText } from './conversations.module.css';
import { ExternalLink } from './external-link';
import { widgetCard, widgetFallback, widgetFrame } from './reply-detail.module.css';

export const DEFAULT_WIDGET_HEIGHT = 480;
export const MAX_WIDGET_HEIGHT = 1600;
const MIN_WIDGET_HEIGHT = 120;
const HEIGHT_MESSAGE_TYPE = 'k-on-bot:widget-height';

export const widgetFrameUrlOf = (viewUrl: string, colorScheme: ColorScheme): string => {
    const separator = viewUrl.includes('?') ? '&' : '?';
    return `${viewUrl}${separator}theme=${colorScheme}`;
};

const clampWidgetHeight = (height: number): number =>
    Math.min(MAX_WIDGET_HEIGHT, Math.max(MIN_WIDGET_HEIGHT, Math.ceil(height)));

const readHeightMessage = (data: unknown): number | null => {
    if (!isRecord(data) || data['type'] !== HEIGHT_MESSAGE_TYPE) return null;
    const rawHeight = data['height'];
    return typeof rawHeight === 'number' && Number.isFinite(rawHeight) ? rawHeight : null;
};

interface WidgetReadySignal {
    readonly supportsThemeSync: boolean;
}

const readReadyMessage = (data: unknown): WidgetReadySignal | null => {
    if (!isRecord(data) || data['type'] !== WIDGET_READY_MESSAGE_TYPE) return null;
    // Default supportsThemeSync to true for v1 handshakes that omit the boolean
    const supportsThemeSync = getBooleanProperty(data, 'supportsThemeSync') ?? true;
    return { supportsThemeSync };
};

export interface WidgetViewProps {
    readonly widget: ReplyWidget;
    readonly hasImage: boolean;
    readonly autoFocus?: boolean;
}

/**
 * Sandboxed widget iframe (`sandbox="allow-scripts"`, never `allow-same-origin`)
 * with Bug #5 bidirectional `postMessage` theme handshake:
 * - Initial `src` locks the first theme in a ref to prevent reload flicker.
 * - On `k-on-bot:widget-ready` and on every subsequent panel theme change, sends
 *   `{ type: 'k-on-bot:widget-theme', theme, themeVars }` via `HostBridge.theme.syncWidgetFrame`.
 * - Only falls back to `?theme=` reload when a widget explicitly reports `supportsThemeSync: false`.
 */
export const WidgetView = ({ widget, hasImage, autoFocus = false }: WidgetViewProps) => {
    const host = useHost();
    const theme = useHostTheme();

    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const cardRef = useRef<HTMLDivElement | null>(null);
    const scrolledRef = useRef(false);
    const readyRef = useRef(false);
    const supportsThemeSyncRef = useRef(true);

    // Lock the initial URL theme via useState initializer so live switches use zero-flicker postMessage
    const [initialTheme] = useState<ColorScheme>(() => theme.colorScheme);
    const [fallbackUrlReload, setFallbackUrlReload] = useState(false);
    const [height, setHeight] = useState(DEFAULT_WIDGET_HEIGHT);
    const [reported, setReported] = useState(false);
    const [failed, setFailed] = useState(false);

    const expired = useMemo(() => {
        const expiresAtMs = Date.parse(widget.expiresAt);
        return Number.isFinite(expiresAtMs) && expiresAtMs <= serverNowMs();
    }, [widget.expiresAt]);

    const srcTheme: ColorScheme = fallbackUrlReload && !expired ? theme.colorScheme : initialTheme;

    const frameUrl = useMemo(
        () => widgetFrameUrlOf(widget.viewUrl, srcTheme),
        [widget.viewUrl, srcTheme]
    );

    const modeLabel = widget.mode === 'a2ui' ? 'A2UI' : 'HTML';

    // Listen for height reports and `k-on-bot:widget-ready` strictly from this iframe's window
    useEffect(() => {
        const handleMessage = (event: MessageEvent<unknown>) => {
            const frame = iframeRef.current;
            if (frame === null || event.source !== frame.contentWindow) return;

            const reportedHeight = readHeightMessage(event.data);
            if (reportedHeight !== null) {
                setHeight(clampWidgetHeight(reportedHeight));
                setReported(true);
                return;
            }

            const readySignal = readReadyMessage(event.data);
            if (readySignal !== null) {
                readyRef.current = true;
                supportsThemeSyncRef.current = readySignal.supportsThemeSync;
                if (readySignal.supportsThemeSync) {
                    host.theme.syncWidgetFrame(frame);
                } else {
                    setFallbackUrlReload(true);
                }
            }
        };

        window.addEventListener('message', handleMessage);
        return () => window.removeEventListener('message', handleMessage);
    }, [host]);

    // Sync theme changes to the iframe via postMessage (zero flicker)
    useEffect(() => {
        const frame = iframeRef.current;
        if (frame === null || !supportsThemeSyncRef.current) return;
        host.theme.syncWidgetFrame(frame);
    }, [host, theme.colorScheme, theme.themeVars]);

    // Scroll into view once when navigated with `?focus=widget`
    useEffect(() => {
        if (!autoFocus || !reported || scrolledRef.current) return;
        scrolledRef.current = true;
        cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, [autoFocus, reported]);

    const handleFrameLoad = useCallback(() => {
        if (supportsThemeSyncRef.current) {
            host.theme.syncWidgetFrame(iframeRef.current);
        }
    }, [host]);

    const handleError = useCallback(() => setFailed(true), []);

    const frameFailed = failed || expired;

    return (
        <div className={widgetCard} ref={cardRef}>
            <div className={headerBadges}>
                <Badge tone="accent">卡片</Badge>
                <Badge tone="neutral">{modeLabel}</Badge>
                {widget.deliveredAs === 'link' ? <Badge tone="neutral">群聊链接</Badge> : null}
            </div>

            {frameFailed ? (
                <div className={widgetFallback}>
                    <p className={errorText}>
                        {expired ? '卡片链接已过期，刷新页面后再看' : '卡片加载失败'}
                    </p>
                    {!expired && hasImage ? (
                        <ExternalLink href={widget.imageUrl}>查看渲染图</ExternalLink>
                    ) : null}
                </div>
            ) : (
                <iframe
                    ref={iframeRef}
                    className={widgetFrame}
                    title="回复卡片"
                    src={frameUrl}
                    sandbox="allow-scripts"
                    loading="lazy"
                    height={height}
                    onLoad={handleFrameLoad}
                    onError={handleError}
                />
            )}

            {!frameFailed && hasImage ? (
                <p className={hintText}>
                    <ExternalLink href={widget.imageUrl}>查看渲染图</ExternalLink>
                </p>
            ) : null}
        </div>
    );
};
