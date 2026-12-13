/**
 * Offline cases for recording which skill a reply loaded (audit P2-23):
 * load_skill returns the names it newly loaded as usageDetails, the tool
 * round counts them as `load_skill:<name>` next to `load_skill`, and every
 * place that totals calls (the Tools block, reply_metrics.toolCalls) leaves
 * the detail entries out while the usage line still shows them.
 *
 * Run: npx tsx scripts/offline/skill-usage-detail.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import type { AgentToolUsage } from '../../src/ai/types.js';
import type { ToolCall, ToolHandler, ToolResult } from '../../src/ai/tools/index.js';
import type { SkillEntry } from '../../src/reply/skills/skill-types.js';

const { createToolUsageTally, createTurnTools, runToolLoop, runToolRound } = await import(
    '../../src/ai/tools/index.js'
);
const { createLoadSkillTool, createSkillToolState } = await import('../../src/reply/tools/load-skill-tool.js');
const { countToolUsageCalls, isToolUsageDetailName, toolUsageDetailName, TOOL_USAGE_DETAIL_SEPARATOR } = await import(
    '../../src/shared/contracts/index.js'
);
const { buildToolLogDocument, toolLogStatsOf } = await import('../../src/telegram/formatters/tool-log-document.js');
const { createReplyMetricsDraft, recordResumedRounds } = await import('../../src/services/reply-metrics-draft.js');
const { buildReplyMetricInput } = await import('../../src/services/reply-metric-record.js');

const json = (value: unknown): string => JSON.stringify(value);

const results: CaseResult[] = [];

const skillOf = (name: string): SkillEntry => ({
    name,
    description: `The ${name} skill`,
    body: `Body of ${name}.`,
    version: '1',
    requiredTools: [],
    anyTools: [],
    requiredFlags: [],
    scope: 'all',
    ownerOnly: false,
    source: 'repo',
});

const SKILLS = [skillOf('history-sql'), skillOf('widget-a2ui')];

const loadSkillCall = (names: readonly string[], id: string): ToolCall => ({
    id,
    name: 'load_skill',
    argumentsJson: JSON.stringify({ names }),
});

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

const drain = async <T, R>(generator: AsyncGenerator<T, R, void>): Promise<R> => {
    for (;;) {
        const next = await generator.next();
        if (next.done === true) return next.value;
    }
};

const signal = (): AbortSignal => new AbortController().signal;

results.push(
    await runCase('load_skill reports only the names it newly loaded', async () => {
        const tool = createLoadSkillTool({ state: createSkillToolState(), availableSkills: SKILLS });
        const first = await tool.execute({ names: ['history-sql', 'missing-skill'] }, signal());
        expect(!first.isError && json(first.usageDetails) === '["history-sql"]', `a missing name adds no detail (got ${json(first.usageDetails)})`);

        const second = await tool.execute({ names: ['history-sql', 'widget-a2ui'] }, signal());
        expect(
            !second.isError && json(second.usageDetails) === '["widget-a2ui"]',
            `an already-loaded skill adds no detail (got ${json(second.usageDetails)})`
        );

        const repeat = await tool.execute({ names: ['widget-a2ui'] }, signal());
        expect(!repeat.isError && repeat.usageDetails === undefined, `a pure repeat has no details (got ${json(repeat.usageDetails)})`);

        const failed = await tool.execute({ names: ['missing-skill'] }, signal());
        expect(failed.isError && failed.usageDetails === undefined, 'a failed load has no details');
    })
);

results.push(
    await runCase('the tool round counts load_skill:<name> next to load_skill, before the checkpoint hook', async () => {
        const tools = createTurnTools([createLoadSkillTool({ state: createSkillToolState(), availableSkills: SKILLS })]);
        const tally = createToolUsageTally();
        const seenByHook: AgentToolUsage[][] = [];
        await quietly(() =>
            drain(
                runToolRound(
                    tools,
                    [
                        loadSkillCall(['history-sql'], 'c1'),
                        loadSkillCall(['history-sql'], 'c2'),
                        loadSkillCall(['missing-skill'], 'c3'),
                        loadSkillCall(['widget-a2ui'], 'c4'),
                    ],
                    tally,
                    undefined,
                    { onCallExecuted: () => seenByHook.push(tally.snapshot()) }
                )
            )
        );
        expect(
            json(tally.snapshot()) ===
                json([
                    { name: 'load_skill', count: 4, failed: 1 },
                    { name: 'load_skill:history-sql', count: 1 },
                    { name: 'load_skill:widget-a2ui', count: 1 },
                ]),
            `one detail per newly loaded skill, none for a repeat or a failure (got ${json(tally.snapshot())})`
        );
        expect(
            json(seenByHook[0]) === json([{ name: 'load_skill', count: 1 }, { name: 'load_skill:history-sql', count: 1 }]),
            `a checkpoint taken after the call already holds its detail (got ${json(seenByHook[0])})`
        );
        expect(countToolUsageCalls(tally.snapshot()) === 4, 'the call total leaves the details out');
    })
);

results.push(
    await runCase('details of a failed or unoffered call are never counted', async () => {
        const claimsDetails = (isError: boolean): ToolHandler => ({
            definition: { name: 'odd_tool', description: 'odd', inputSchema: { type: 'object' } },
            execute: async (): Promise<ToolResult> => ({
                content: isError ? 'failed' : 'ok',
                isError,
                images: [],
                record: null,
                usageDetails: ['label'],
            }),
        });
        const failedTally = createToolUsageTally();
        await quietly(() =>
            drain(runToolRound(createTurnTools([claimsDetails(true)]), [{ id: 'x', name: 'odd_tool', argumentsJson: '{}' }], failedTally))
        );
        expect(
            json(failedTally.snapshot()) === '[{"name":"odd_tool","count":1,"failed":1}]',
            `a failed call keeps its details out (got ${json(failedTally.snapshot())})`
        );

        const unofferedTally = createToolUsageTally();
        await quietly(() =>
            drain(runToolRound(createTurnTools([]), [{ id: 'y', name: 'odd_tool', argumentsJson: '{}' }], unofferedTally))
        );
        expect(unofferedTally.snapshot().length === 0, 'a call the turn does not offer is not counted at all');
    })
);

results.push(
    await runCase('the done chunk of a tool loop carries the detail entries', async () => {
        const tools = createTurnTools([createLoadSkillTool({ state: createSkillToolState(), availableSkills: SKILLS })]);
        let round = 0;
        let doneUsage: readonly AgentToolUsage[] | undefined;
        await quietly(async () => {
            for await (const chunk of runToolLoop({
                tools,
                logPrefix: '[offline]',
                sendRound: async () => {
                    round += 1;
                    return round === 1
                        ? { chunks: [], toolCalls: [loadSkillCall(['history-sql'], 'c1')] }
                        : { chunks: [{ type: 'text', content: 'Done.' }], toolCalls: [] };
                },
                appendRound: () => undefined,
            })) {
                if (chunk.type === 'done') doneUsage = chunk.agentStats?.toolUsage;
            }
        });
        expect(
            json(doneUsage) === json([{ name: 'load_skill', count: 1 }, { name: 'load_skill:history-sql', count: 1 }]),
            `agentStats.toolUsage names the skill (got ${json(doneUsage)})`
        );
    })
);

results.push(
    await runCase('detail names: the separator is unambiguous', () => {
        expect(toolUsageDetailName('load_skill', 'history-sql') === 'load_skill:history-sql', 'tool:detail');
        expect(TOOL_USAGE_DETAIL_SEPARATOR === ':', 'the separator is a colon');
        expect(isToolUsageDetailName('load_skill:history-sql'), 'a detail entry is recognised');
        expect(
            !isToolUsageDetailName('load_skill') && !isToolUsageDetailName('searxng_web_search') && !isToolUsageDetailName('resolve-library-id'),
            'tool names (built-in, MCP-renamed) never look like details'
        );
        expect(
            countToolUsageCalls([
                { name: 'history', count: 3 },
                { name: 'load_skill', count: 2 },
                { name: 'load_skill:history-sql', count: 1 },
                { name: 'load_skill:widget-a2ui', count: 1 },
            ]) === 5,
            'the total counts calls, not details'
        );
    })
);

const USAGE_WITH_DETAILS: AgentToolUsage[] = [
    { name: 'history', count: 2, failed: 1 },
    { name: 'load_skill', count: 1 },
    { name: 'load_skill:history-sql', count: 1 },
];

results.push(
    await runCase('the Tools block total skips details, its usage line still lists them', () => {
        const document = buildToolLogDocument({ toolUsage: USAGE_WITH_DETAILS }, []);
        expect(document.totalCalls === 3, `three calls, not four (got ${document.totalCalls})`);
        expect(document.failedCount === 1, 'failures are unchanged');
        expect(document.usageLine.includes('load_skill:history-sql'), `the usage line names the skill (got ${document.usageLine})`);
        expect(json(toolLogStatsOf(document)) === json({ totalCalls: 3, failedCount: 1 }), 'the folded link message counts the same');
    })
);

results.push(
    await runCase('reply_metrics: toolCalls skips details, toolUsage keeps them, a resume baseline subtracts them', () => {
        const metrics = createReplyMetricsDraft({ model: 'gemini-3.8-flash', commandType: 'chat', triggerUserId: null });
        const source = {
            chatId: -1006610000002,
            userMessageId: 10,
            firstMessageId: 11,
            model: 'gemini-3.8-flash',
            isRetry: false,
            textBuffer: '好的',
            deliveredImages: [],
            agentStats: { toolUsage: USAGE_WITH_DETAILS },
            metrics,
        };
        const attempt = {
            versionId: 1,
            errorMessage: undefined,
            errorKind: undefined,
            wasStoppedByUser: false,
            finishedAt: new Date(),
        };
        const input = buildReplyMetricInput(source, attempt);
        expect(input.toolCalls === 3 && input.toolFailures === 1, `toolCalls 3, failures 1 (got ${input.toolCalls}/${input.toolFailures})`);
        expect(
            input.toolUsage.some((entry) => entry.name === 'load_skill:history-sql' && entry.count === 1),
            `the stored toolUsage names the skill (got ${json(input.toolUsage)})`
        );

        // A resumed attempt: the kept rounds already loaded history-sql
        recordResumedRounds(metrics, 1, [
            { name: 'load_skill', count: 1 },
            { name: 'load_skill:history-sql', count: 1 },
        ]);
        const resumed = buildReplyMetricInput(
            {
                ...source,
                agentStats: {
                    toolUsage: [
                        { name: 'load_skill', count: 2 },
                        { name: 'load_skill:history-sql', count: 1 },
                        { name: 'load_skill:widget-a2ui', count: 1 },
                    ],
                },
            },
            attempt
        );
        expect(
            resumed.toolCalls === 1 &&
                json(resumed.toolUsage.map((entry) => entry.name)) === '["load_skill","load_skill:widget-a2ui"]',
            `only this attempt's load and skill count (got ${resumed.toolCalls}, ${json(resumed.toolUsage)})`
        );
    })
);

reportResults(results);
