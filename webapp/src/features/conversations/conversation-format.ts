import { match } from 'ts-pattern';
import {
    THINKING_EFFORT_DEFAULT_LABEL,
    THINKING_EFFORT_OFF,
    THINKING_EFFORT_OFF_LABEL,
    thinkingEffortLabel,
    type CapabilityEvent,
    type ErrorKind,
    type ModelPricingFlag,
    type PricingFlag,
    type ReplyMetric,
    type ReplyOutcome,
    type ReplyPhase,
} from '../../contracts';
import type { BadgeTone } from '../../ui';

const COUNT_FORMAT = new Intl.NumberFormat('zh-CN');

export const formatCount = (value: number): string => COUNT_FORMAT.format(value);

/** Dollars formatted at the precision the amount deserves: $1.84, $0.012, $0.0004. */
export const formatUsd = (value: number | null): string => {
    if (value === null) return '—';
    if (value === 0) return '$0';
    if (value < 0.01) return `$${value.toFixed(4)}`;
    if (value < 1) return `$${value.toFixed(3)}`;
    return `$${value.toFixed(2)}`;
};

export const formatPriceTableVersion = (version: string): string =>
    version === 'seed' ? '内置' : version;

export const formatPercentRatio = (ratio: number | null, digits = 1): string =>
    ratio === null ? '—' : `${(ratio * 100).toFixed(digits)}%`;

export const formatMs = (ms: number | null): string => {
    if (ms === null) return '—';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes}m ${seconds}s`;
};

export const formatElapsed = (ms: number): string => formatMs(Math.max(0, ms));

export const formatTokens = (value: number | null): string => {
    if (value === null) return '—';
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
    if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
    return String(value);
};

export const formatCharsPerSecond = (value: number | null): string =>
    value === null ? '—' : `${value.toFixed(1)} 字/秒`;

export const errorKindLabel = (kind: ErrorKind | null): string =>
    match(kind)
        .returnType<string>()
        .with(null, () => '未知')
        .with('rate_limit', () => '限流 429')
        .with('timeout', () => '超时')
        .with('network', () => '网络')
        .with('upstream', () => '上游错误')
        .with('content_filter', () => '内容风控')
        .with('pre_request', () => '请求前失败')
        .with('other', () => '其他')
        .exhaustive();

export const outcomeLabel = (outcome: ReplyOutcome): string =>
    match(outcome)
        .returnType<string>()
        .with('ok', () => '正常')
        .with('error', () => '错误')
        .with('stopped', () => '已停止')
        .with('empty', () => '空回复')
        .exhaustive();

export const pricingLabel = (pricing: PricingFlag | ModelPricingFlag): string =>
    match(pricing)
        .returnType<string>()
        .with('priced', () => '已定价')
        .with('subscription', () => '订阅')
        .with('unpriced', () => '未定价')
        .with('no_usage', () => '无用量')
        .with('partial', () => '部分定价')
        .exhaustive();

export const pricingNoteOf = (
    pricing: PricingFlag | ModelPricingFlag,
    priorityAtStandardPrice: boolean
): string =>
    priorityAtStandardPrice
        ? `${pricingLabel(pricing)} · Priority 轮按标准价估算`
        : pricingLabel(pricing);

export const replyPhaseLabel = (phase: ReplyPhase): string =>
    match(phase)
        .returnType<string>()
        .with('preparing', () => '准备中')
        .with('waiting', () => '等待响应')
        .with('streaming', () => '生成中')
        .exhaustive();

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
    gemini: 'Gemini',
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    deepseek: 'DeepSeek',
    grok: 'Grok',
};

export const platformLabel = (platform: string): string => PLATFORM_LABELS[platform] ?? platform;

const thinkingEffortAuditValue = (value: string | null): string => {
    if (value === null) return THINKING_EFFORT_DEFAULT_LABEL;
    if (value === THINKING_EFFORT_OFF) return THINKING_EFFORT_OFF_LABEL;
    return thinkingEffortLabel(value);
};

export type ThinkingEffortMetricFields = Pick<
    ReplyMetric,
    'thinkingEffortRequested' | 'thinkingEffortSent' | 'thinkingEffortFallback'
>;

/** Formats what the chat requested, what was sent, and any resolver clamping chain. */
export const thinkingEffortTextOf = (metric: ThinkingEffortMetricFields): string => {
    const { thinkingEffortRequested: requested, thinkingEffortSent: sent, thinkingEffortFallback: fallback } = metric;
    if (requested === null && sent === null && fallback === null) return '未记录';
    const fallbackText = fallback === null ? '' : `，裁剪 ${fallback.split('->').join('→')}`;
    const sentText =
        sent === null
            ? ''
            : sent === THINKING_EFFORT_OFF
              ? ` / ${THINKING_EFFORT_OFF_LABEL}`
              : ` / 实际 显式${thinkingEffortLabel(sent)}`;
    if (requested === null) return `跟随厂商默认${sentText}${fallbackText}`;
    if (requested === THINKING_EFFORT_OFF && (sent === null || sent === THINKING_EFFORT_OFF)) {
        return sent === null
            ? `${THINKING_EFFORT_OFF_LABEL}（未显式发送）${fallbackText}`
            : `${THINKING_EFFORT_OFF_LABEL}${fallbackText}`;
    }
    const requestedText = `请求 ${thinkingEffortAuditValue(requested)}`;
    return `${requestedText}${sent === null ? '（未显式发送）' : sentText}${fallbackText}`;
};

export interface CapabilityEventBadgeView {
    readonly tone: BadgeTone;
    readonly label: string;
}

/** Maps all 6 ReplyMetric CapabilityEvent kinds to human-readable Chinese diagnostic pills. */
export const capabilityEventViewOf = (event: CapabilityEvent): CapabilityEventBadgeView =>
    match(event)
        .returnType<CapabilityEventBadgeView>()
        .with({ kind: 'effort_rejected' }, ({ effort, fallback }) => ({
            tone: 'warning',
            label: `思考档位被拒：${effort}${fallback !== undefined && fallback !== null && fallback !== '' ? ` → 降级为 ${fallback}` : ''}`,
        }))
        .with({ kind: 'thinking_budget_fallback' }, ({ from }) => ({
            tone: 'warning',
            label: `思考预算回退${from !== undefined && from !== null && from !== '' ? `（原 ${from}）` : ''}`,
        }))
        .with({ kind: 'tools_rejected' }, () => ({
            tone: 'danger',
            label: '模型拒绝工具声明（本轮无工具）',
        }))
        .with({ kind: 'media_rejected' }, ({ modality }) => ({
            tone: 'warning',
            label: `媒体输入被拒${modality !== undefined && modality !== null && modality !== '' ? `（${modality}）` : ''}`,
        }))
        .with({ kind: 'max_tokens_downgraded' }, ({ from, to }) => ({
            tone: 'warning',
            label: `最大输出上限降级：${formatCount(from)} → ${formatCount(to)}`,
        }))
        .with({ kind: 'output_truncated' }, ({ reason, limit }) => {
            const detailParts: string[] = [];
            if (reason !== undefined && reason !== null && reason !== '') detailParts.push(reason);
            if (limit !== undefined && limit !== null) detailParts.push(`上限 ${formatCount(limit)}`);
            const suffix = detailParts.length > 0 ? `（${detailParts.join('，')}）` : '';
            return {
                tone: 'warning',
                label: `输出被截断${suffix}`,
            };
        })
        .exhaustive();

/** Counts diagnostic anomalies/resumes on a ReplyMetric so headers can surface alert pills. */
export const diagnosticsSummaryOf = (
    metrics: ReplyMetric
): {
    readonly alertCount: number;
    readonly hasWarning: boolean;
    readonly badges: readonly { readonly tone: BadgeTone; readonly text: string }[];
} => {
    const badges: { readonly tone: BadgeTone; readonly text: string }[] = [];
    if (metrics.capabilityEvents.length > 0) {
        badges.push({ tone: 'warning', text: `${metrics.capabilityEvents.length} 项降级` });
    }
    if (metrics.resumedRounds !== null && metrics.resumedRounds > 0) {
        badges.push({ tone: 'accent', text: `续跑 ${metrics.resumedRounds} 轮` });
    }
    if (metrics.checkpointRounds !== null && metrics.checkpointRounds > 0) {
        badges.push({ tone: 'warning', text: `断点 ${metrics.checkpointRounds} 轮` });
    }
    if (metrics.roundRetries !== null && metrics.roundRetries > 0) {
        badges.push({ tone: 'warning', text: `重试 ${metrics.roundRetries} 次` });
    }
    return {
        alertCount:
            metrics.capabilityEvents.length +
            (metrics.resumedRounds !== null && metrics.resumedRounds > 0 ? 1 : 0) +
            (metrics.checkpointRounds !== null && metrics.checkpointRounds > 0 ? 1 : 0) +
            (metrics.roundRetries !== null && metrics.roundRetries > 0 ? 1 : 0),
        hasWarning:
            metrics.capabilityEvents.length > 0 ||
            (metrics.checkpointRounds !== null && metrics.checkpointRounds > 0) ||
            (metrics.roundRetries !== null && metrics.roundRetries > 0),
        badges,
    };
};

/** Parses a signed integer chatId (e.g. -100123456) from route params. */
export const parseChatIdParam = (raw: string | undefined): number | null => {
    if (raw === undefined || !/^-?\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : null;
};

/** Parses a positive integer message/root ID from route params. */
export const parsePositiveIntParam = (raw: string | undefined): number | null => {
    if (raw === undefined || !/^\d+$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

/** Copies text via Clipboard API with a textarea fallback for older embedded WebViews. */
export const copyTextToClipboard = async (text: string): Promise<boolean> => {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to execCommand fallback
        }
    }
    if (typeof document === 'undefined' || document.body === null) return false;
    try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        textarea.style.pointerEvents = 'none';
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand('copy');
        document.body.removeChild(textarea);
        return copied;
    } catch {
        return false;
    }
};
