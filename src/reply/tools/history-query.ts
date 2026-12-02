/**
 * Execution and rendering for `history(action="query")`: controlled read-only
 * SQL queries against luoxu's PostgreSQL + PGroonga archive views.
 *
 * Rows that include `msgid` (and `group_id` or the current chat's channel id)
 * are automatically registered into `HistoryState` so subsequent `read` or
 * `fetch_image` calls can reference them via `hN`.
 */
import type { ToolResult } from '../../ai/tools/tool-types.js';
import {
    HISTORY_SQL_DEFAULT_LIMIT,
    HISTORY_SQL_QUERY_TIMEOUT_MS,
    type HistorySqlQueryOutcome,
} from '../../services/luoxu-history-service.js';
import { parseHistoryQueryArgs } from './history-args.js';
import { truncateChars, withNotice } from './history-text.js';
import { historyToolError, historyToolSuccess } from './history-tool-result.js';
import {
    contextNumbersOf,
    describeFailure,
    isOwner,
    type HistoryToolOptions,
} from './history-tool-shared.js';
import { traceParts, traceQuote } from './tool-trace.js';

const MAX_QUERY_OUTPUT_CHARS = 16_000;
const MAX_CELL_RENDER_CHARS = 400;
const MAX_TRACE_SQL_CHARS = 40;

const escapeHtml = (text: string): string =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const positiveIntOf = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
        const parsed = Number.parseInt(value.trim(), 10);
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
    return null;
};

const timestampSecondsOf = (value: unknown): number => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
    }
    if (typeof value === 'string' && value.trim()) {
        const ms = Date.parse(value);
        if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
    }
    return 0;
};

const findColumnIndex = (columns: readonly string[], candidates: readonly string[]): number => {
    const lower = columns.map((col) => col.toLowerCase());
    for (const candidate of candidates) {
        const idx = lower.indexOf(candidate);
        if (idx >= 0) return idx;
    }
    return -1;
};

const registerRowRefs = (
    options: HistoryToolOptions,
    outcome: HistorySqlQueryOutcome,
    scope: 'chat' | 'all'
): readonly (string | null)[] => {
    const msgIdIdx = findColumnIndex(outcome.columns, ['msgid', 'message_id']);
    if (msgIdIdx < 0) return outcome.rows.map(() => null);
    const groupIdIdx = findColumnIndex(outcome.columns, ['group_id', 'channel_id']);
    const fallbackChannel = scope === 'chat' ? options.channelId : null;
    if (groupIdIdx < 0 && fallbackChannel === null) return outcome.rows.map(() => null);

    const fromUserIdx = findColumnIndex(outcome.columns, ['from_user', 'from_id']);
    const fromNameIdx = findColumnIndex(outcome.columns, ['from_user_name', 'from_name']);
    const textIdx = findColumnIndex(outcome.columns, ['text']);
    const createdAtIdx = findColumnIndex(outcome.columns, ['created_at']);
    const replyToIdx = findColumnIndex(outcome.columns, ['in_reply_to']);
    const contextNumbers = contextNumbersOf(options.context);

    return outcome.rows.map((row) => {
        const messageId = positiveIntOf(row[msgIdIdx]);
        const channelId = groupIdIdx >= 0 ? positiveIntOf(row[groupIdIdx]) : fallbackChannel;
        if (messageId === null || channelId === null) return null;

        const fromId = fromUserIdx >= 0 ? positiveIntOf(row[fromUserIdx]) : null;
        const fromNameRaw = fromNameIdx >= 0 ? row[fromNameIdx] : null;
        const fromName = typeof fromNameRaw === 'string' && fromNameRaw.trim() ? fromNameRaw.trim() : '佚名';
        const textRaw = textIdx >= 0 ? row[textIdx] : null;
        const text = typeof textRaw === 'string' ? textRaw : '';
        const timestamp = createdAtIdx >= 0 ? timestampSecondsOf(row[createdAtIdx]) : 0;
        const replyToId = replyToIdx >= 0 ? positiveIntOf(row[replyToIdx]) : null;

        const entry = options.state.remember({
            channelId,
            messageId,
            timestamp,
            fromId,
            fromName,
            fromIsBot: fromId !== null && fromId === options.botUserId,
            fromSelf: fromId !== null && fromId === options.botUserId,
            indexedHtml: text ? escapeHtml(text) : '',
            ...(replyToId !== null ? { replyToId } : {}),
        });
        const contextNumber = channelId === options.channelId ? contextNumbers.get(messageId) : undefined;
        return contextNumber !== undefined ? `h${entry.h}(#${contextNumber})` : `h${entry.h}`;
    });
};

const formatCell = (value: unknown): string => {
    let raw: string;
    if (value === null || value === undefined) {
        raw = 'NULL';
    } else if (typeof value === 'string') {
        raw = value;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
        raw = String(value);
    } else {
        try {
            raw = JSON.stringify(value);
        } catch {
            raw = String(value);
        }
    }
    const singleLine = raw.replace(/\r?\n/g, ' ↵ ').replace(/\|/g, '\\|');
    return truncateChars(singleLine, MAX_CELL_RENDER_CHARS).text;
};

const renderQueryResult = (
    outcome: HistorySqlQueryOutcome,
    refs: readonly (string | null)[],
    scopeLabel: string,
    limit: number
): string => {
    const header = withNotice(
        `历史 SQL 查询（范围=${scopeLabel}，${outcome.rows.length} 行${outcome.truncated ? '，已达上限截断' : ''}，${outcome.elapsedMs}ms）：`
    );
    if (outcome.rows.length === 0) {
        return `${header}\n（无匹配行）`;
    }

    const hasRefs = refs.some((ref) => ref !== null);
    const displayColumns = hasRefs ? ['ref', ...outcome.columns] : [...outcome.columns];
    const headerLine = `| ${displayColumns.map((col) => formatCell(col)).join(' | ')} |`;
    const sepLine = `| ${displayColumns.map(() => '---').join(' | ')} |`;

    const lines: string[] = [header, headerLine, sepLine];
    let usedChars = lines.reduce((sum, line) => sum + line.length + 1, 0);
    let rendered = 0;

    for (let i = 0; i < outcome.rows.length; i += 1) {
        const row = outcome.rows[i] ?? [];
        const cells = hasRefs ? [refs[i] ?? '', ...row.map(formatCell)] : row.map(formatCell);
        const line = `| ${cells.join(' | ')} |`;
        if (usedChars + line.length + 1 > MAX_QUERY_OUTPUT_CHARS) {
            break;
        }
        lines.push(line);
        usedChars += line.length + 1;
        rendered += 1;
    }

    const notes: string[] = [];
    if (rendered < outcome.rows.length) {
        notes.push(`（其余 ${outcome.rows.length - rendered} 行因长度预算省略，请缩小 SELECT 列或调低 limit）`);
    }
    if (outcome.truncated) {
        notes.push(`（结果已达 limit=${limit} 上限截断，如需更多请加过滤条件或 OFFSET 分页）`);
    }
    if (hasRefs) {
        notes.push('（ref 列的 hN 可直接用于 history(action="read") 读全文或 fetch_image 看原图）');
    }
    if (notes.length > 0) lines.push(notes.join(' '));
    return lines.join('\n');
};

const compactSqlForTrace = (sql: string): string => {
    const oneLine = sql.replace(/\s+/g, ' ').trim();
    return truncateChars(oneLine, MAX_TRACE_SQL_CHARS).text;
};

export const executeHistoryQuery = async (
    options: HistoryToolOptions,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal
): Promise<ToolResult> => {
    const defaultScope: 'chat' | 'all' = options.channelId === null ? 'all' : 'chat';
    const parsed = parseHistoryQueryArgs(args, defaultScope);
    if (!parsed.ok) return historyToolError(parsed.error);
    const queryArgs = parsed.value;

    const traceArgument = traceParts(
        'query',
        traceQuote(compactSqlForTrace(queryArgs.sql)),
        queryArgs.limit === HISTORY_SQL_DEFAULT_LIMIT ? null : `limit=${queryArgs.limit}`,
        queryArgs.scope === 'all' && defaultScope !== 'all' ? '全部群' : null
    );

    if (queryArgs.scope === 'all' && !isOwner(options)) {
        return historyToolError('跨群 SQL 查询仅机主可用。');
    }
    if (queryArgs.scope === 'chat' && options.channelId === null) {
        return historyToolError('当前是私聊，没有本群归档；scope 只能用 all。');
    }
    if (!options.service.query) {
        return historyToolError('当前归档服务不支持 SQL 查询。');
    }

    let outcome: HistorySqlQueryOutcome;
    try {
        outcome = await options.service.query({
            sql: queryArgs.sql,
            scope: queryArgs.scope,
            channelId: queryArgs.scope === 'all' ? null : options.channelId,
            limit: queryArgs.limit,
            timeoutMs: HISTORY_SQL_QUERY_TIMEOUT_MS,
            signal,
        });
    } catch (error) {
        return historyToolError(describeFailure(error), { argument: traceArgument, result: '失败' });
    }

    const scopeLabel = queryArgs.scope === 'all' ? '全部归档群' : '本群';
    const refs = registerRowRefs(options, outcome, queryArgs.scope);
    const text = renderQueryResult(outcome, refs, scopeLabel, queryArgs.limit);
    return historyToolSuccess(text, {
        argument: traceArgument,
        result: `${outcome.rows.length}${outcome.truncated ? '+' : ''} 行 · ${outcome.elapsedMs}ms`,
    });
};
