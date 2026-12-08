import { useMemo } from 'react';
import type { ToolCallLinkView, ToolCallView, ToolRecords } from '../../contracts';
import { joinClassNames } from '../../shared';
import { hintText } from './conversations.module.css';
import { ExternalLink } from './external-link';
import {
    compactList,
    searchBlock,
    toolCallFailed,
    toolCallRow,
    toolUsageLine,
} from './reply-detail.module.css';

export interface ReplyToolsPanelProps {
    readonly tools: ToolRecords;
}

const SLOW_CALL_MS = 3000;

const formatCallSeconds = (ms: number): string =>
    `${Math.max(0.1, Math.round(ms / 100) / 10).toFixed(1)}s`;

const callLineOf = (call: ToolCallView, index: number): string => {
    let line = `${index + 1}. ${call.name}`;
    if (call.argument !== null && call.argument !== '') line += `: ${call.argument}`;
    if (call.failed) {
        line += call.result === null || call.result === '' ? ' → 失败' : ` → 失败：${call.result}`;
    } else if (call.result !== null && call.result !== '') {
        line += ` → ${call.result}`;
    }
    if (call.ms !== null && call.ms >= SLOW_CALL_MS) line += ` · ${formatCallSeconds(call.ms)}`;
    return line;
};

interface LineSegment {
    readonly text: string;
    readonly url: string | null;
}

const segmentsOf = (line: string, links: readonly ToolCallLinkView[]): LineSegment[] => {
    const spans: { offset: number; length: number; url: string }[] = [];
    for (const link of links) {
        if (link.text === '') continue;
        for (let at = line.indexOf(link.text); at >= 0; at = line.indexOf(link.text, at + link.text.length)) {
            if (spans.some((span) => at < span.offset + span.length && span.offset < at + link.text.length)) {
                continue;
            }
            spans.push({ offset: at, length: link.text.length, url: link.url });
        }
    }
    if (spans.length === 0) return [{ text: line, url: null }];
    spans.sort((left, right) => left.offset - right.offset);
    const segments: LineSegment[] = [];
    let cursor = 0;
    for (const span of spans) {
        if (span.offset > cursor) segments.push({ text: line.slice(cursor, span.offset), url: null });
        segments.push({ text: line.slice(span.offset, span.offset + span.length), url: span.url });
        cursor = span.offset + span.length;
    }
    if (cursor < line.length) segments.push({ text: line.slice(cursor), url: null });
    return segments;
};

export const hasToolRecords = (tools: ToolRecords): boolean =>
    tools.toolUsage.length > 0 ||
    tools.calls.length > 0 ||
    tools.callLog.length > 0 ||
    tools.toolCallsTruncated > 0 ||
    tools.sources.length > 0 ||
    tools.searches.length > 0 ||
    tools.codeInterpreter.length > 0;

/** Renders one reply version's tool call log, search grounding, and code interpreter traces. */
export const ReplyToolsPanel = ({ tools }: ReplyToolsPanelProps) => {
    const usageLine = useMemo(
        () =>
            tools.toolUsage
                .map((tool) => `${tool.name} ×${tool.count}${tool.failed > 0 ? `（${tool.failed} 次失败）` : ''}`)
                .join(' · '),
        [tools.toolUsage]
    );

    const callRows = useMemo(
        () =>
            tools.callLog.map((call, index) => ({
                key: `${index}-${call.name}`,
                segments: segmentsOf(callLineOf(call, index), call.links),
                failed: call.failed,
            })),
        [tools.callLog]
    );

    if (!hasToolRecords(tools)) return null;

    return (
        <>
            {tools.mode !== null ? <p className={hintText}>模式 {tools.mode}</p> : null}
            {usageLine !== '' ? <p className={toolUsageLine}>{usageLine}</p> : null}

            {callRows.length > 0 ? (
                <ol className={compactList}>
                    {callRows.map((row) => (
                        <li
                            key={row.key}
                            className={joinClassNames(toolCallRow, row.failed && toolCallFailed)}
                        >
                            {row.segments.map((segment, index) =>
                                segment.url === null ? (
                                    <span key={`${row.key}-${index}`}>{segment.text}</span>
                                ) : (
                                    <ExternalLink key={`${row.key}-${index}`} href={segment.url}>
                                        {segment.text}
                                    </ExternalLink>
                                )
                            )}
                        </li>
                    ))}
                </ol>
            ) : null}

            {callRows.length === 0 && tools.calls.length > 0 ? (
                <ul className={compactList}>
                    {tools.calls.map((call, index) => (
                        <li key={`${index}-${call}`} className={toolCallRow}>
                            {call}
                        </li>
                    ))}
                </ul>
            ) : null}

            {tools.toolCallsTruncated > 0 ? (
                <p className={hintText}>…另有 {tools.toolCallsTruncated} 次调用未记录</p>
            ) : null}

            {tools.searches.map((search, index) => (
                <div key={`search-${index}`} className={searchBlock}>
                    {search.queries.length > 0 ? (
                        <p className={hintText}>搜索：{search.queries.join(' | ')}</p>
                    ) : null}
                    {search.imageQueries.length > 0 ? (
                        <p className={hintText}>图片搜索：{search.imageQueries.join(' | ')}</p>
                    ) : null}
                    {search.sources.length > 0 ? (
                        <ul className={compactList}>
                            {search.sources.map((source) => (
                                <li key={source.uri}>
                                    <ExternalLink href={source.uri}>
                                        {source.title ?? source.uri}
                                    </ExternalLink>
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            ))}

            {tools.sources.length > 0 ? (
                <ul className={compactList}>
                    {tools.sources.map((source) => (
                        <li key={source.uri}>
                            <ExternalLink href={source.uri}>{source.title ?? source.uri}</ExternalLink>
                        </li>
                    ))}
                </ul>
            ) : null}

            {tools.codeInterpreter.map((line, index) => (
                <p key={`code-${index}`} className={hintText}>
                    {line}
                </p>
            ))}
        </>
    );
};
