/**
 * Offline cases for the no-cost rounds after the tool budget (audit P2-25):
 * - the notice lists TIME_FREE_TOOL_NAMES ∩ the tools this turn declares, in
 *   declaration order (notepad and schedule_task included, an undeclared
 *   product tool never named);
 * - a declared tool the no-cost round filters out is refused as "time ran
 *   out", the hand-off round refuses everything but leave_handoff the same
 *   way, and a name the turn never declared still gets "Unknown tool".
 *
 * Run: npx tsx scripts/offline/free-round-notice.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { createFakeVertex, sseReply, type RecordedRequest, type ScriptedReply } from './support/fake-vertex.mts';
import type { StreamChunk, UnifiedMessage } from '../../src/ai/types.js';
import type { ToolCall, ToolHandler, ToolResult } from '../../src/ai/tools/index.js';

delete process.env.GEMINI_CLIENT_TOOLS;

const {
    createToolUsageTally,
    createTurnTools,
    filterTurnTools,
    freeRoundRefusalOf,
    freeToolsOf,
    FREE_TOOL_ROUNDS_MAX,
    handoffRoundRefusalOf,
    runToolLoop,
    runToolRound,
    TOOL_LOOP_DEADLINE_MS,
    toolRoundNotice,
} = await import('../../src/ai/tools/index.js');
const { GeminiPlatform } = await import('../../src/ai/platforms/gemini-platform.js');

const json = (value: unknown): string => JSON.stringify(value);

const results: CaseResult[] = [];

// ---------------------------------------------------------------------------
// Fake tools
// ---------------------------------------------------------------------------

const executions: string[] = [];
let afterChargedCall: (() => void) | null = null;

const okResult = (content: string): ToolResult => ({ content, isError: false, images: [], record: null });

const emptySchema = { type: 'object', properties: {} };

const chargedTool = (name: string): ToolHandler => ({
    definition: { name, description: `The ${name} tool`, inputSchema: emptySchema },
    execute: async () => {
        executions.push(name);
        afterChargedCall?.();
        return okResult(`${name} done`);
    },
});

const freeTool = (name: string): ToolHandler => ({
    definition: { name, description: `The ${name} tool`, inputSchema: emptySchema },
    execute: async () => {
        executions.push(name);
        return okResult(`${name} done`);
    },
});

const call = (name: string, id = `call_${name}`): ToolCall => ({ id, name, argumentsJson: '{}' });

const drain = async <T, R>(
    generator: AsyncGenerator<T, R, void>
): Promise<{ readonly items: T[]; readonly returned: R }> => {
    const items: T[] = [];
    for (;;) {
        const next = await generator.next();
        if (next.done === true) return { items, returned: next.value };
        items.push(next.value);
    }
};

const quietly = async <T,>(body: () => Promise<T>): Promise<T> => {
    const original = { log: console.log, warn: console.warn };
    console.log = () => undefined;
    console.warn = () => undefined;
    try {
        return await body();
    } finally {
        Object.assign(console, original);
    }
};

// ---------------------------------------------------------------------------
// The notice and the refusals
// ---------------------------------------------------------------------------

results.push(
    await runCase('the no-cost notice lists only the declared no-cost tools, in declaration order', () => {
        const notice = toolRoundNotice(4, false, true, false, ['send_file', 'notepad', 'schedule_task']);
        expect(
            notice.includes('只能再调用不产生开销的工具（send_file / notepad / schedule_task），之后必须文字收尾。'),
            `the declared tools are listed (got ${notice})`
        );
        expect(
            !notice.includes('generate_image') && !notice.includes('send_widget') && !notice.includes('react_to_message'),
            'a no-cost tool the turn does not declare is never named'
        );
        const bare = toolRoundNotice(4, false, true);
        expect(
            bare.includes('只能再调用不产生开销的工具，之后必须文字收尾。') && !bare.includes('（'),
            `with no names the notice has no list (got ${bare})`
        );
        expect(
            toolRoundNotice(4, false, false, false, ['send_file']) === '[工具轮次] 本次回复已调用工具 4 次。',
            'a normal round lists nothing'
        );
        expect(
            toolRoundNotice(4, false, false, true, ['send_file']).includes('leave_handoff') &&
                !toolRoundNotice(4, false, false, true, ['send_file']).includes('send_file'),
            'the hand-off notice names leave_handoff only'
        );
    })
);

results.push(
    await runCase('refusal texts say why the call did not run', () => {
        const refusal = freeRoundRefusalOf('lookup', ['notepad', 'send_file']);
        expect(
            refusal.startsWith('工具 lookup 未执行：本次回复的工具时间已用完') &&
                refusal.includes('（notepad / send_file）') &&
                !refusal.includes('Unknown tool'),
            `the no-cost refusal (got ${refusal})`
        );
        const handoff = handoffRoundRefusalOf('send_file');
        expect(
            handoff.startsWith('工具 send_file 未执行') && handoff.includes('只能调用 leave_handoff'),
            `the hand-off refusal (got ${handoff})`
        );
    })
);

results.push(
    await runCase('filterTurnTools: declared-but-filtered is refused, undeclared stays unknown', async () => {
        executions.length = 0;
        const tools = createTurnTools([chargedTool('lookup'), freeTool('notepad')]);
        const filtered = filterTurnTools(tools, (name) => name === 'notepad', (name) => `refused ${name}`);
        expect(json(filtered.definitions.map((definition) => definition.name)) === '["notepad"]', 'only the kept tool is offered');

        const refused = await filtered.execute(call('lookup'));
        expect(refused.isError && refused.content === 'refused lookup', `a declared, filtered tool is refused (got ${refused.content})`);
        const unknown = await filtered.execute(call('ghost'));
        expect(unknown.isError && unknown.content === 'Unknown tool ghost', `an undeclared name is unknown (got ${unknown.content})`);
        const kept = await quietly(() => filtered.execute(call('notepad')));
        expect(!kept.isError && kept.content === 'notepad done', 'the kept tool runs');
        expect(json(executions) === '["notepad"]', `the filtered handler never ran (got ${json(executions)})`);

        // Without refusalOf, every filtered name keeps the old unknown-tool text
        const legacy = filterTurnTools(tools, (name) => name === 'notepad');
        const legacyRefused = await legacy.execute(call('lookup'));
        expect(legacyRefused.content === 'Unknown tool lookup', `no refusalOf: unknown as before (got ${legacyRefused.content})`);
    })
);

results.push(
    await runCase('freeToolsOf: a refused call shows no status and is not tallied', async () => {
        executions.length = 0;
        const tools = createTurnTools([chargedTool('lookup'), freeTool('notepad'), freeTool('schedule_task')]);
        const free = freeToolsOf(tools);
        expect(
            json(free.definitions.map((definition) => definition.name)) === '["notepad","schedule_task"]',
            'notepad and schedule_task are no-cost tools'
        );
        const tally = createToolUsageTally();
        const { items, returned } = await quietly(() =>
            drain(runToolRound(free, [call('lookup'), call('notepad'), call('ghost')], tally))
        );
        const [lookup, notepad, ghost] = returned;
        expect(
            lookup?.result.isError === true &&
                lookup.result.content === freeRoundRefusalOf('lookup', ['notepad', 'schedule_task']),
            `the charged call is refused as out of time (got ${lookup?.result.content})`
        );
        expect(notepad?.result.isError === false, 'the no-cost call runs');
        expect(ghost?.result.content === 'Unknown tool ghost', `an undeclared call stays unknown (got ${ghost?.result.content})`);
        expect(json(tally.snapshot()) === '[{"name":"notepad","count":1}]', `only the call that ran is tallied (got ${json(tally.snapshot())})`);
        const statuses = items.filter((chunk) => chunk.type === 'status' && chunk.status !== undefined);
        expect(statuses.length === 1, `one status line, for notepad (got ${json(statuses)})`);
        expect(json(executions) === '["notepad"]', `the charged handler never ran (got ${json(executions)})`);
    })
);

results.push(
    await runCase('runToolLoop past the budget: declared no-cost tools listed, charged call refused', async () => {
        executions.length = 0;
        const tools = createTurnTools([
            chargedTool('lookup'),
            freeTool('notepad'),
            freeTool('send_file'),
            freeTool('schedule_task'),
        ]);
        const appended: string[][] = [];
        let round = 0;
        await quietly(() =>
            drain(
                runToolLoop({
                    tools,
                    // A spent budget from the start: round 1 is already a no-cost round
                    deadlineMs: 0,
                    logPrefix: '[offline]',
                    sendRound: async () => {
                        round += 1;
                        return round === 1
                            ? { chunks: [], toolCalls: [call('lookup', 'c1'), call('notepad', 'c2'), call('ghost', 'c3')] }
                            : { chunks: [{ type: 'text', content: 'Done.' }], toolCalls: [] };
                    },
                    appendRound: (_round, executedCalls) => {
                        appended.push(executedCalls.map((executed) => executed.result.content));
                    },
                })
            )
        );
        const [lookup, notepad, ghost] = appended[0] ?? [];
        expect(
            lookup?.startsWith('工具 lookup 未执行：本次回复的工具时间已用完') === true,
            `lookup is refused as out of time (got ${lookup})`
        );
        expect(ghost?.startsWith('Unknown tool ghost') === true, `ghost stays unknown (got ${ghost})`);
        expect(
            [lookup, notepad, ghost].every((content) =>
                content?.includes('只能再调用不产生开销的工具（notepad / send_file / schedule_task）')
            ),
            `every result carries the notice with the declared no-cost tools (got ${json(appended)})`
        );
        expect(json(executions) === '["notepad"]', `only notepad ran (got ${json(executions)})`);
    })
);

// ---------------------------------------------------------------------------
// Gemini: the no-cost rounds and the hand-off round
// ---------------------------------------------------------------------------

const vertex = createFakeVertex();

class QuietGeminiPlatform extends GeminiPlatform {
    protected override sleep(_ms: number, signal?: AbortSignal): Promise<void> {
        return signal?.aborted ? Promise.reject(new Error('Aborted')) : Promise.resolve();
    }
}

const platform = new QuietGeminiPlatform({ client: vertex.client, random: () => 0.5 });

const USAGE = { promptTokenCount: 100, candidatesTokenCount: 7, totalTokenCount: 107 };

const signature = (label: string): string => Buffer.from(`signature-${label}`).toString('base64');

const callRound = (name: string, label: string): ScriptedReply =>
    sseReply([
        {
            candidates: [
                {
                    content: {
                        role: 'model',
                        parts: [{ functionCall: { id: `call_${label}`, name, args: {} }, thoughtSignature: signature(label) }],
                    },
                    finishReason: 'STOP',
                },
            ],
            usageMetadata: USAGE,
            modelVersion: 'offline-model',
        },
    ]);

const answerRound = (text: string): ScriptedReply =>
    sseReply([
        {
            candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
            usageMetadata: USAGE,
            modelVersion: 'offline-model',
        },
    ]);

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Every functionResponse.response of a request, in order */
const responsesOf = (request: RecordedRequest | undefined): Record<string, unknown>[] =>
    asArray(asRecord(request?.body).contents)
        .map(asRecord)
        .flatMap((content) => asArray(content.parts))
        .map(asRecord)
        .filter((part) => part.functionResponse !== undefined)
        .map((part) => asRecord(asRecord(part.functionResponse).response));

const textOfResponse = (response: Record<string, unknown> | undefined): string =>
    typeof response?.output === 'string' ? response.output : typeof response?.error === 'string' ? response.error : '';

const userTurn = (text: string): UnifiedMessage[] => [{ role: 'user', content: [{ type: 'text', text }] }];

results.push(
    await runCase('Gemini hand-off round: a declared tool other than leave_handoff is refused, not unknown', async () => {
        const realNow = Date.now;
        let offsetMs = 0;
        Date.now = () => realNow() + offsetMs;
        executions.length = 0;
        // The first charged call uses the whole tool budget up
        afterChargedCall = () => {
            offsetMs += TOOL_LOOP_DEADLINE_MS + 1_000;
        };
        try {
            vertex.reset([
                callRound('lookup_a', 'r1'),
                ...Array.from({ length: FREE_TOOL_ROUNDS_MAX }, (_unused, index) => callRound('send_file', `free${index}`)),
                // The hand-off round declares only leave_handoff; the model still calls send_file
                callRound('send_file', 'handoff'),
                answerRound('Wrapped up.'),
            ]);
            const tools = createTurnTools([chargedTool('lookup_a'), freeTool('send_file'), freeTool('leave_handoff')]);
            const chunks: StreamChunk[] = [];
            await quietly(async () => {
                const stream = await platform.sendMessage(userTurn('Finish the task.'), {
                    model: 'gemini-3.8-flash',
                    systemPrompt: 'offline system prompt',
                    maxRetries: 1,
                    tools,
                });
                for await (const chunk of stream) chunks.push(chunk);
            });
            const requests = vertex.requests;
            expect(requests.length === FREE_TOOL_ROUNDS_MAX + 3, `round 1, the no-cost rounds, the hand-off round and the answer (got ${requests.length})`);

            const freeResponses = responsesOf(requests[1]);
            expect(
                textOfResponse(freeResponses[0]).includes('只能再调用不产生开销的工具（send_file / leave_handoff）'),
                `the no-cost notice lists the declared no-cost tools (got ${textOfResponse(freeResponses[0])})`
            );
            const finalResponses = responsesOf(requests.at(-1));
            const handoffAnswer = finalResponses.at(-1);
            expect(
                typeof handoffAnswer?.error === 'string' &&
                    handoffAnswer.error.startsWith(handoffRoundRefusalOf('send_file')) &&
                    !handoffAnswer.error.includes('Unknown tool'),
                `the hand-off round refuses send_file with the hand-off text (got ${json(handoffAnswer)})`
            );
            expect(
                executions.filter((name) => name === 'send_file').length === FREE_TOOL_ROUNDS_MAX,
                `send_file ran in the no-cost rounds only (got ${json(executions)})`
            );
            const text = chunks
                .filter((chunk) => chunk.type === 'text')
                .map((chunk) => chunk.content ?? '')
                .join('');
            expect(text === 'Wrapped up.', `the reply answers (got ${json(text)})`);
        } finally {
            Date.now = realNow;
            afterChargedCall = null;
        }
    })
);

reportResults(results);
