/**
 * Offline cases for `history(action="query")` and `HistoryService.query`.
 *
 * Run: npx tsx scripts/offline/history-query.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { createUnusedApi } from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';
import type { ContextIndex } from '../../src/reply/context-index.js';
import type {
    HistoryService,
    HistorySqlQueryOptions,
    HistorySqlQueryOutcome,
} from '../../src/services/luoxu-history-service.js';
import type { HistoryToolOptions } from '../../src/reply/tools/history-tool-shared.js';

for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GROK_API_KEY', 'MIMO_API_KEY']) {
    process.env[key] ||= 'offline-placeholder';
}

const { parseHistoryQueryArgs, HISTORY_SQL_MAX_CHARS, HISTORY_SQL_MAX_LIMIT } = await import(
    '../../src/reply/tools/history-args.js'
);
const { createHistoryState } = await import('../../src/reply/tools/history-state.js');
const { createHistoryTool } = await import('../../src/reply/tools/history-tool.js');
const { createHistoryService, HistoryRequestError } = await import('../../src/services/luoxu-history-service.js');
const { buildReplyToolContext } = await import('../../src/reply/tools/reply-tool-context.js');

const CHAT_ID = -1002311128579;
const CHANNEL_ID = 2311128579;
const OWNER_ID = 603421700;
const OTHER_USER_ID = 123456;
const BOT_ID = 6534005994;

const makeContext = (userId: number, chatId: number = CHAT_ID) => {
    const contextIndex: ContextIndex = new Map([
        [1, { number: 1, messageId: 9001, fromBot: false, images: [], imageCount: 0 }],
    ]);
    return buildReplyToolContext({
        chat:
            chatId > 0
                ? { id: chatId, type: 'private', first_name: 'Owner' }
                : { id: chatId, type: 'supergroup', title: '测试群' },
        triggerMessage: { messageId: 9001, userId, userName: 'Tester', text: null },
        contextIndex,
        signal: new AbortController().signal,
        api: createUnusedApi(),
    });
};

const makeStubService = (
    onQuery: (opts: HistorySqlQueryOptions) => Promise<HistorySqlQueryOutcome>
): HistoryService => ({
    search: async () => ({ groups: new Map(), hasMore: false, hits: [] }),
    findSenders: async () => [],
    messages: async () => [],
    stats: async () => ({ groups: [] }),
    images: async () => ({ images: [], media: null }),
    imageBytes: async () => null,
    query: onQuery,
});

const makeOptions = (
    onQuery: (opts: HistorySqlQueryOptions) => Promise<HistorySqlQueryOutcome>,
    overrides: Partial<HistoryToolOptions> = {}
): HistoryToolOptions => ({
    state: createHistoryState(),
    context: makeContext(OTHER_USER_ID),
    service: makeStubService(onQuery),
    channelId: CHANNEL_ID,
    ownerUserId: OWNER_ID,
    botUserId: BOT_ID,
    ...overrides,
});

const results: CaseResult[] = [];
const signal = new AbortController().signal;

results.push(
    await runCase('parseHistoryQueryArgs validates sql, limit and scope', () => {
        const empty = parseHistoryQueryArgs({});
        expect(empty.ok === false, 'empty sql rejected');

        const tooLong = parseHistoryQueryArgs({ sql: 'a'.repeat(HISTORY_SQL_MAX_CHARS + 1) });
        expect(tooLong.ok === false, 'too long sql rejected');

        const badLimit = parseHistoryQueryArgs({ sql: 'SELECT 1', limit: HISTORY_SQL_MAX_LIMIT + 1 });
        expect(badLimit.ok === false, 'over-cap limit rejected');

        const badScope = parseHistoryQueryArgs({ sql: 'SELECT 1', scope: 'global' });
        expect(badScope.ok === false, 'invalid scope rejected');

        const ok = parseHistoryQueryArgs({ sql: '  SELECT 1  ' }, 'chat');
        expect(ok.ok === true, 'valid query parses');
        if (ok.ok) {
            expect(ok.value.sql === 'SELECT 1', 'sql trimmed');
            expect(ok.value.limit === 50, 'default limit is 50');
            expect(ok.value.scope === 'chat', 'default scope preserved');
        }
    })
);

results.push(
    await runCase('history(action="query") rejects mixed search/read params and non-owner scope=all', async () => {
        let called = false;
        const tool = createHistoryTool(
            makeOptions(async () => {
                called = true;
                return { columns: [], rows: [], truncated: false, elapsedMs: 1 };
            })
        );

        const mixedSearch = await tool.execute({ action: 'query', sql: 'SELECT 1', sender: 'alice' }, signal);
        expect(mixedSearch.isError === true && mixedSearch.content.includes('混传'), 'rejects query + sender');

        const mixedRead = await tool.execute({ action: 'query', sql: 'SELECT 1', ids: ['h1'] }, signal);
        expect(mixedRead.isError === true && mixedRead.content.includes('混传'), 'rejects query + ids');

        const searchWithSql = await tool.execute({ action: 'search', sql: 'SELECT 1' }, signal);
        expect(searchWithSql.isError === true && searchWithSql.content.includes('混传'), 'rejects search + sql');

        const nonOwnerAll = await tool.execute({ action: 'query', sql: 'SELECT 1', scope: 'all' }, signal);
        expect(nonOwnerAll.isError === true && nonOwnerAll.content.includes('机主'), 'blocks non-owner scope=all');
        expect(!called, 'service never called on rejected args');
    })
);

results.push(
    await runCase('history(action="query") registers hN refs and renders markdown table', async () => {
        const state = createHistoryState();
        const captured: HistorySqlQueryOptions[] = [];
        const tool = createHistoryTool(
            makeOptions(
                async (opts) => {
                    captured.push(opts);
                    return {
                        columns: ['msgid', 'from_user', 'from_user_name', 'text', 'created_at'],
                        rows: [
                            [9001, OTHER_USER_ID, 'Alice', 'hello | world\nline2', '2026-12-01T10:00:00+08:00'],
                            [9002, BOT_ID, 'Bot', 'second message', '2026-12-01T10:05:00+08:00'],
                        ],
                        truncated: true,
                        elapsedMs: 18,
                    };
                },
                { state }
            )
        );

        const res = await tool.execute(
            {
                action: 'query',
                sql: 'SELECT msgid, from_user, from_user_name, text, created_at FROM messages',
                limit: 2,
            },
            signal
        );
        expect(res.isError === false, 'query succeeds');
        expect(
            captured.length === 1 && captured[0]?.scope === 'chat' && captured[0]?.channelId === CHANNEL_ID,
            'passes chat scope'
        );
        expect(res.content.includes('| ref | msgid |'), 'prepends ref column');
        expect(res.content.includes('h1(#1)'), 'annotates context message #1 alongside h1');
        expect(res.content.includes('h2'), 'assigns h2 for second row');
        expect(res.content.includes('hello \\| world ↵ line2'), 'escapes pipe and newline');
        expect(res.content.includes('已达 limit=2 上限截断'), 'shows truncation notice');

        const h1 = state.entryOf(1);
        const h2 = state.entryOf(2);
        expect(h1?.messageId === 9001 && h1?.channelId === CHANNEL_ID, 'h1 registered in HistoryState');
        expect(h2?.messageId === 9002 && h2?.fromSelf === true, 'h2 registered with fromSelf');
    })
);

results.push(
    await runCase('owner DM defaults scope to all and passes channelId=null', async () => {
        const captured: HistorySqlQueryOptions[] = [];
        const tool = createHistoryTool(
            makeOptions(
                async (opts) => {
                    captured.push(opts);
                    return { columns: ['cnt'], rows: [[42]], truncated: false, elapsedMs: 5 };
                },
                {
                    context: makeContext(OWNER_ID, OWNER_ID),
                    channelId: null,
                }
            )
        );

        const res = await tool.execute({ action: 'query', sql: 'SELECT count(*) AS cnt FROM tg_groups' }, signal);
        expect(res.isError === false, 'owner DM query succeeds');
        expect(captured[0]?.scope === 'all' && captured[0]?.channelId === null, 'uses scope=all and channelId=null');
        expect(res.content.includes('42'), 'renders aggregate result');
        expect(!res.content.includes('| ref |'), 'omits ref column when msgid is absent');
    })
);

results.push(
    await runCase('createHistoryService.query handles 200, 400 and 504 over HTTP', async () => {
        let mode: 'ok' | 'syntax' | 'timeout' = 'ok';
        const server = await startStubServer();
        server.handle((req, res) => {
            expect(req.method === 'POST' && req.url === '/luoxu/query', 'POSTs to /luoxu/query');
            if (mode === 'ok') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ columns: ['n'], rows: [[1]], truncated: false, elapsed_ms: 9 }));
                return;
            }
            if (mode === 'syntax') {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'syntax', detail: 'column "nope" does not exist' }));
                return;
            }
            res.writeHead(504, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'timeout', detail: '查询超过 3000ms 超时' }));
        });

        try {
            const svc = createHistoryService({ baseUrl: `${server.url}/luoxu` });
            expect(typeof svc.query === 'function', 'query method present');
            const out = await svc.query!({ sql: 'SELECT 1 AS n', scope: 'chat', channelId: CHANNEL_ID, limit: 10 });
            expect(out.rows.length === 1 && out.rows[0]?.[0] === 1 && out.elapsedMs === 9, 'parses 200 JSON');

            mode = 'syntax';
            let syntaxErr: unknown = null;
            try {
                await svc.query!({ sql: 'SELECT nope FROM messages', scope: 'chat', channelId: CHANNEL_ID });
            } catch (error) {
                syntaxErr = error;
            }
            expect(
                syntaxErr instanceof HistoryRequestError &&
                    syntaxErr.kind === 'bad-query' &&
                    syntaxErr.detail.includes('nope'),
                '400 maps to bad-query with PG detail'
            );

            mode = 'timeout';
            let timeoutErr: unknown = null;
            try {
                await svc.query!({ sql: 'SELECT pg_sleep(5)', scope: 'chat', channelId: CHANNEL_ID });
            } catch (error) {
                timeoutErr = error;
            }
            expect(
                timeoutErr instanceof HistoryRequestError &&
                    timeoutErr.kind === 'unavailable' &&
                    timeoutErr.detail.includes('3000ms'),
                '504 maps to unavailable timeout'
            );
        } finally {
            await server.close();
        }
    })
);

reportResults(results);
