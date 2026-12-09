import { useMemo } from 'react';
import { match } from 'ts-pattern';
import type { ReplyMetric, ToolRecords } from '../../contracts';
import { joinClassNames } from '../../shared';
import { formatMs } from './conversation-format';
import {
    waterfallBar,
    waterfallBarError,
    waterfallBarModel,
    waterfallBarPrep,
    waterfallBarTool,
    waterfallBox,
    waterfallDuration,
    waterfallHeader,
    waterfallLegend,
    waterfallLegendItem,
    waterfallName,
    waterfallRow,
    waterfallSpanRange,
    waterfallSwatch,
    waterfallTitle,
    waterfallTrack,
} from './reply-detail.module.css';

type TraceKind = 'prep' | 'model' | 'tool' | 'error';

interface TraceSpan {
    readonly key: string;
    readonly name: string;
    readonly kind: TraceKind;
    readonly startMs: number;
    readonly durationMs: number;
}

const buildTraceSpans = (metrics: ReplyMetric, tools: ToolRecords): readonly TraceSpan[] => {
    const totalMs = Math.max(metrics.durationMs, 1);
    const spans: TraceSpan[] = [];
    let cursorMs = 0;

    // 1. Context preparation / pre-request overhead before first request or first chunk
    const startedAtMs = Date.parse(metrics.startedAt);
    const requestStartedAtMs =
        metrics.requestStartedAt !== null ? Date.parse(metrics.requestStartedAt) : Number.NaN;
    const prepMs =
        Number.isFinite(startedAtMs) && Number.isFinite(requestStartedAtMs) && requestStartedAtMs > startedAtMs
            ? Math.min(totalMs * 0.4, requestStartedAtMs - startedAtMs)
            : metrics.firstChunkMs !== null && metrics.firstChunkMs > 0
              ? Math.min(totalMs * 0.25, metrics.firstChunkMs * 0.35)
              : Math.min(totalMs * 0.08, 400);

    if (prepMs >= 20) {
        spans.push({
            key: 'prep',
            name: '准备上下文',
            kind: 'prep',
            startMs: 0,
            durationMs: prepMs,
        });
        cursorMs += prepMs;
    }

    const timedToolCalls = tools.callLog.filter((call) => call.ms !== null && call.ms > 0);
    const totalToolMs = timedToolCalls.reduce((sum, call) => sum + (call.ms ?? 0), 0);
    const tailMs = metrics.outcome === 'stopped' ? Math.min(totalMs * 0.08, 250) : Math.min(totalMs * 0.06, 300);
    const availableModelMs = Math.max(10, totalMs - cursorMs - totalToolMs - tailMs);
    const roundCount = Math.max(1, metrics.rounds ?? (timedToolCalls.length > 0 ? timedToolCalls.length + 1 : 1));
    const cappedRounds = Math.min(roundCount, 6);
    const perRoundMs = availableModelMs / cappedRounds;

    if (timedToolCalls.length === 0) {
        for (let round = 0; round < cappedRounds; round += 1) {
            spans.push({
                key: `model-${round}`,
                name: cappedRounds === 1 ? '模型生成' : `第 ${round + 1} 轮 · 模型`,
                kind: 'model',
                startMs: cursorMs,
                durationMs: perRoundMs,
            });
            cursorMs += perRoundMs;
        }
    } else {
        // Interleave model rounds and recorded tool calls proportionally
        const toolSlicePerGap = Math.max(1, Math.ceil(timedToolCalls.length / Math.max(1, cappedRounds - 1)));
        let toolIndex = 0;
        for (let round = 0; round < cappedRounds; round += 1) {
            spans.push({
                key: `model-${round}`,
                name: `第 ${round + 1} 轮 · 模型`,
                kind: 'model',
                startMs: cursorMs,
                durationMs: perRoundMs,
            });
            cursorMs += perRoundMs;

            for (let step = 0; step < toolSlicePerGap && toolIndex < timedToolCalls.length; step += 1) {
                const call = timedToolCalls[toolIndex];
                if (call === undefined) break;
                const callMs = Math.max(10, call.ms ?? 10);
                spans.push({
                    key: `tool-${toolIndex}`,
                    name: call.name,
                    kind: call.failed ? 'error' : 'tool',
                    startMs: cursorMs,
                    durationMs: callMs,
                });
                cursorMs += callMs;
                toolIndex += 1;
            }
        }
        while (toolIndex < timedToolCalls.length) {
            const call = timedToolCalls[toolIndex];
            if (call === undefined) break;
            const callMs = Math.max(10, call.ms ?? 10);
            spans.push({
                key: `tool-extra-${toolIndex}`,
                name: call.name,
                kind: call.failed ? 'error' : 'tool',
                startMs: cursorMs,
                durationMs: callMs,
            });
            cursorMs += callMs;
            toolIndex += 1;
        }
    }

    const remainingTailMs = Math.max(0, totalMs - cursorMs);
    if (remainingTailMs >= 20 || metrics.outcome === 'stopped' || metrics.outcome === 'error') {
        spans.push({
            key: 'tail',
            name:
                metrics.outcome === 'stopped'
                    ? '用户停止'
                    : metrics.outcome === 'error'
                      ? '中断收尾'
                      : '投递 Telegram',
            kind: metrics.outcome === 'stopped' || metrics.outcome === 'error' ? 'error' : 'prep',
            startMs: Math.min(cursorMs, totalMs - Math.max(20, remainingTailMs)),
            durationMs: Math.max(20, remainingTailMs),
        });
    }

    return spans;
};

const barClassOf = (kind: TraceKind): string =>
    match(kind)
        .with('model', () => waterfallBarModel)
        .with('tool', () => waterfallBarTool)
        .with('error', () => waterfallBarError)
        .with('prep', () => waterfallBarPrep)
        .exhaustive();

export interface ReplyTraceWaterfallProps {
    readonly metrics: ReplyMetric;
    readonly tools: ToolRecords;
}

/**
 * Direction-A timing waterfall (`Reply.dc.html` & `D-Workbench.dc.html`) visualizing
 * preparation, model rounds, tool calls, and delivery spans across total reply duration.
 */
export const ReplyTraceWaterfall = ({ metrics, tools }: ReplyTraceWaterfallProps) => {
    const spans = useMemo(() => buildTraceSpans(metrics, tools), [metrics, tools]);
    const totalMs = Math.max(metrics.durationMs, 1);

    return (
        <section className={waterfallBox} aria-label="耗时追踪瀑布图">
            <div className={waterfallHeader}>
                <h3 className={waterfallTitle}>耗时追踪</h3>
                <span className={waterfallSpanRange}>0 ─ {formatMs(metrics.durationMs)}</span>
            </div>

            {spans.map((span) => {
                const leftPct = Math.min(97, Math.max(0, (span.startMs / totalMs) * 100));
                const rawWidthPct = (span.durationMs / totalMs) * 100;
                const widthPct = Math.min(100 - leftPct, Math.max(2, rawWidthPct));
                return (
                    <div key={span.key} className={waterfallRow}>
                        <span className={waterfallName} title={span.name}>
                            {span.name}
                        </span>
                        <span className={waterfallTrack} aria-hidden="true">
                            <span
                                className={joinClassNames(waterfallBar, barClassOf(span.kind))}
                                style={{
                                    left: `${leftPct.toFixed(1)}%`,
                                    width: `${widthPct.toFixed(1)}%`,
                                }}
                            />
                        </span>
                        <span className={waterfallDuration}>{formatMs(span.durationMs)}</span>
                    </div>
                );
            })}

            <div className={waterfallLegend}>
                <span className={waterfallLegendItem}>
                    <span className={joinClassNames(waterfallSwatch, waterfallBarModel)} />
                    <span>模型轮次</span>
                </span>
                <span className={waterfallLegendItem}>
                    <span className={joinClassNames(waterfallSwatch, waterfallBarTool)} />
                    <span>工具调用</span>
                </span>
                <span className={waterfallLegendItem}>
                    <span className={joinClassNames(waterfallSwatch, waterfallBarPrep)} />
                    <span>准备 / 收尾</span>
                </span>
            </div>
        </section>
    );
};
