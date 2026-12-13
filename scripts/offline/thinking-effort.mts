/**
 * Offline cases for the runtime thinking-level resolution (thinking-effort
 * design 2026-1113-1742 §3.2/§3.4): the matrix a chat setting × model produces,
 * the code fallback that keeps an unknown model's request byte-identical, the
 * PlatformConfig fragment and reply_metrics facts the request builder returns,
 * and the continue-time consistency check.
 *
 * Run: pnpm test:offline thinking-effort
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

type ModelCatalogCapabilities = import('../../src/config/model-capabilities.js').ModelCatalogCapabilities;
type ResumeRequestFacts = import('../../src/reply/resume/reply-checkpoint.js').ResumeRequestFacts;
type ThinkingEffortValue = import('../../src/services/thinking-effort-values.js').ThinkingEffortValue;

const { capabilitySeedOf } = await import('../../src/config/model-capability-seed.js');
const { MODEL_EFFORTS } = await import('../../src/config/model-capabilities.js');
const { seedModelCatalogEntries, setModelCatalog } = await import('../../src/config/model-catalog.js');
const { codePolicyDefaultEffortOf, defaultEffortShownOf, geminiDefaultEffortOverrideOf, resolveThinkingEffort } = await import(
    '../../src/ai/thinking-effort.js'
);
const { nextLowerEffort } = await import('../../src/ai/platforms/thinking-effort-wire.js');
const { thinkingRequestOf } = await import('../../src/reply/thinking-request.js');
const { resolveRuntimeTraits } = await import('../../src/ai/model-traits.js');
const {
    modelCapabilitiesChangedNoticeOf,
    MODEL_CAPABILITIES_CHANGED_NOTICE,
    thinkingEffortChangeOf,
    thinkingEffortRefusalNoticeOf,
    THINKING_EFFORT_CHANGED_NOTICE,
    THINKING_EFFORT_DATA_CHANGED_NOTICE,
} = await import('../../src/reply/resume/resume-facts.js');

/** The menu rows the catalog starts with, plus a toggle-only synthetic model */
const TOGGLE_ONLY_MODEL = 'deepseek-toggle-only';
const deepseekSeed = seedModelCatalogEntries().find((entry) => entry.id === 'deepseek-flash');
if (deepseekSeed === undefined) throw new Error('the seed lost deepseek-flash');
const toggleOnlyEntry = {
    ...deepseekSeed,
    id: TOGGLE_ONLY_MODEL,
    label: 'DeepSeek Toggle Only',
    capabilities: {
        ...deepseekSeed.capabilities,
        reasoning: {
            ...(deepseekSeed.capabilities.reasoning ?? { supported: true, toggle: true, efforts: [], defaultEffort: null, defaultEnabled: true }),
            efforts: [],
            defaultEffort: null,
            toggle: true,
            defaultEnabled: true,
        },
    },
};
const BASE_CATALOG = [...seedModelCatalogEntries(), toggleOnlyEntry];
setModelCatalog(BASE_CATALOG);

const resolvedJson = (model: string, requested: string | null): string => {
    const resolved = resolveThinkingEffort(model, requested);
    return JSON.stringify({
        mode: resolved.mode,
        value: resolved.value,
        clamped: resolved.clamped,
        source: resolved.source,
    });
};

const expectResolution = (
    model: string,
    requested: string | null,
    expected: { mode: string; value: string | null; clamped: boolean; source: string }
): void => {
    const actual = resolvedJson(model, requested);
    const wanted = JSON.stringify(expected);
    expect(actual === wanted, `${model} / ${String(requested)}: ${actual} == ${wanted}`);
};

const requestJson = (model: string, requested: string | null): string => {
    const request = thinkingRequestOf(model, requested);
    return JSON.stringify({ platform: request.platform, facts: request.facts });
};

const results: CaseResult[] = [];
const SOURCES = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-argon', 'deepseek-flash', TOGGLE_ONLY_MODEL, 'gpt-6-luna'] as const;

results.push(
    await runCase('the menu models resolve from their data, not from code', async () => {
        for (const model of SOURCES) {
            const resolved = resolveThinkingEffort(model, null);
            expect(resolved.source === 'model-default', `${model}: a menu model has data (got ${resolved.source})`);
            expect(resolved.mode === 'default' && resolved.value === null, `${model}: no setting overrides nothing`);
        }
        for (const model of ['gemini-3.8-flash', 'gemini-nano-banana-2.1']) {
            expect(resolveThinkingEffort(model, null).source !== 'code', `${model}: the seed counts as data`);
        }
        // The relay-only image id has no reasoning section at all: nothing to resolve
        expect(
            resolveThinkingEffort('gpt-image-2.5-dev', 'high').source === 'code',
            'a model without a reasoning section falls back to code'
        );
    })
);

results.push(
    await runCase('the matrix: default setting, graded value, clamp and toggle', async () => {
        // A model with a full ladder keeps a supported value as-is
        expectResolution('gemini-4-hydrogen', null, { mode: 'default', value: null, clamped: false, source: 'model-default' });
        expectResolution('gemini-4-hydrogen', 'low', { mode: 'explicit', value: 'low', clamped: false, source: 'chat' });
        expectResolution('gemini-4-hydrogen', 'xhigh', { mode: 'explicit', value: 'xhigh', clamped: false, source: 'chat' });
        // Neon shares Hydrogen's four-level ladder and HIGH default
        expectResolution('gemini-4-neon', 'xhigh', { mode: 'explicit', value: 'xhigh', clamped: false, source: 'chat' });
        expectResolution('gpt-6-luna', 'none', { mode: 'explicit', value: 'none', clamped: false, source: 'chat' });
        expectResolution('gpt-6-luna', 'medium', { mode: 'explicit', value: 'medium', clamped: false, source: 'chat' });
        // A value above the model's ceiling clamps down to its top level
        expectResolution('gemini-4-argon', 'xhigh', { mode: 'explicit', value: 'high', clamped: true, source: 'chat' });
        expectResolution('gemini-4-hydrogen', 'max', { mode: 'explicit', value: 'xhigh', clamped: true, source: 'chat' });
        expectResolution('gemini-4-neon', 'max', { mode: 'explicit', value: 'xhigh', clamped: true, source: 'chat' });
        // A value below the model's floor clamps up to its lowest level
        expectResolution('gemini-4-hydrogen', 'minimal', { mode: 'explicit', value: 'low', clamped: true, source: 'chat' });
        expectResolution('gemini-4-neon', 'minimal', { mode: 'explicit', value: 'low', clamped: true, source: 'chat' });
        expectResolution('gemini-4-argon', 'none', { mode: 'explicit', value: 'low', clamped: true, source: 'chat' });
        // A gap in the ladder clamps to the highest supported level below it
        expectResolution('deepseek-flash', 'medium', { mode: 'explicit', value: 'low', clamped: true, source: 'chat' });
        expectResolution('deepseek-flash', 'max', { mode: 'explicit', value: 'max', clamped: false, source: 'chat' });
    })
);

results.push(
    await runCase('off: only a toggle model switches thinking off', async () => {
        expectResolution('deepseek-flash', 'off', { mode: 'off', value: null, clamped: false, source: 'chat' });
        expectResolution(TOGGLE_ONLY_MODEL, 'off', { mode: 'off', value: null, clamped: false, source: 'chat' });
        expectResolution('gemini-4-hydrogen', 'off', {
            mode: 'default',
            value: null,
            clamped: false,
            source: 'model-default',
        });
        expectResolution('gemini-4-neon', 'off', {
            mode: 'default',
            value: null,
            clamped: false,
            source: 'model-default',
        });
        expectResolution('gpt-6-luna', 'off', { mode: 'default', value: null, clamped: false, source: 'model-default' });
    })
);

results.push(
    await runCase('a toggle-only model ignores a graded setting instead of guessing a level', async () => {
        expectResolution(TOGGLE_ONLY_MODEL, 'xhigh', {
            mode: 'default',
            value: null,
            clamped: false,
            source: 'model-default',
        });
        expectResolution(TOGGLE_ONLY_MODEL, 'low', { mode: 'default', value: null, clamped: false, source: 'model-default' });
        // An invalid stored value (a hand-edited row) is not sent
        expectResolution('gemini-4-hydrogen', 'turbo', {
            mode: 'default',
            value: null,
            clamped: false,
            source: 'model-default',
        });
    })
);

results.push(
    await runCase('unknown models fall back to code: the platform keeps today\'s request', async () => {
        for (const requested of [null, 'off', 'xhigh', 'low', 'turbo']) {
            expectResolution('no-such-model', requested, {
                mode: 'default',
                value: null,
                clamped: false,
                source: 'code',
            });
            const request = thinkingRequestOf('no-such-model', requested);
            expect(
                JSON.stringify(request.platform) === '{}',
                `no-such-model / ${String(requested)}: no platform field (got ${JSON.stringify(request.platform)})`
            );
            expect(
                request.facts.requested === requested && request.facts.sent === null && request.facts.fallback === null,
                'the facts keep the request and send nothing explicit'
            );
        }
        // A model whose capabilities exist but whose reasoning section is unknown
        // is treated the same way: no data, no field.
        const hydrogen = capabilitySeedOf('gemini-4-hydrogen');
        if (hydrogen === null) throw new Error('no hydrogen seed');
        const withoutReasoning: ModelCatalogCapabilities = { ...hydrogen, reasoning: undefined };
        setModelCatalog(
            seedModelCatalogEntries().map((entry) =>
                entry.id === 'gemini-4-hydrogen' ? { ...entry, capabilities: withoutReasoning } : entry
            )
        );
        expectResolution('gemini-4-hydrogen', 'xhigh', { mode: 'default', value: null, clamped: false, source: 'code' });
        setModelCatalog(BASE_CATALOG);
    })
);

results.push(
    await runCase('the request fragment and the metrics facts share one resolution', async () => {
        expect(
            requestJson('gemini-4-hydrogen', null) ===
                JSON.stringify({
                    platform: { thinkingEffort: { mode: 'default', value: null } },
                    facts: { requested: null, sent: null, fallback: null },
                }),
            `default: the platform is told not to override the vendor default (got ${requestJson('gemini-4-hydrogen', null)})`
        );
        expect(
            requestJson('gemini-4-hydrogen', 'xhigh') ===
                JSON.stringify({
                    platform: { thinkingEffort: { mode: 'explicit', value: 'xhigh' } },
                    facts: { requested: 'xhigh', sent: 'xhigh', fallback: null },
                }),
            `explicit (got ${requestJson('gemini-4-hydrogen', 'xhigh')})`
        );
        expect(
            requestJson('gemini-4-neon', 'xhigh') ===
                JSON.stringify({
                    platform: { thinkingEffort: { mode: 'explicit', value: 'xhigh' } },
                    facts: { requested: 'xhigh', sent: 'xhigh', fallback: null },
                }),
            `neon sends XHIGH as asked (got ${requestJson('gemini-4-neon', 'xhigh')})`
        );
        expect(
            requestJson('gemini-4-argon', 'xhigh') ===
                JSON.stringify({
                    platform: { thinkingEffort: { mode: 'explicit', value: 'high' } },
                    facts: { requested: 'xhigh', sent: 'high', fallback: 'xhigh->high' },
                }),
            `clamp records the chain (got ${requestJson('gemini-4-argon', 'xhigh')})`
        );
        expect(
            requestJson('deepseek-flash', 'off') ===
                JSON.stringify({
                    platform: { thinkingEffort: { mode: 'off', value: null } },
                    facts: { requested: 'off', sent: 'off', fallback: null },
                }),
            `off (got ${requestJson('deepseek-flash', 'off')})`
        );
        expect(
            requestJson('gemini-4-hydrogen', 'off') ===
                JSON.stringify({
                    platform: { thinkingEffort: { mode: 'default', value: null } },
                    facts: { requested: 'off', sent: null, fallback: null },
                }),
            `off on a non-toggle model asks for the vendor default (got ${requestJson('gemini-4-hydrogen', 'off')})`
        );
        expect(
            requestJson(TOGGLE_ONLY_MODEL, 'xhigh') ===
                JSON.stringify({
                    platform: { thinkingEffort: { mode: 'default', value: null } },
                    facts: { requested: 'xhigh', sent: null, fallback: null },
                }),
            `a graded setting on a toggle-only model is not sent (got ${requestJson(TOGGLE_ONLY_MODEL, 'xhigh')})`
        );
        expect(
            requestJson('no-such-model', 'xhigh') ===
                JSON.stringify({
                    platform: {},
                    facts: { requested: 'xhigh', sent: null, fallback: null },
                }),
            `an unknown model's request is unchanged (got ${requestJson('no-such-model', 'xhigh')})`
        );
    })
);

results.push(
    await runCase('the continue check names what changed: the chat setting or the model data', async () => {
        const requestFactsOf = (thinkingEffort: ThinkingEffortValue | null, sent: string | null): ResumeRequestFacts => ({
            model: 'gemini-4-hydrogen',
            systemPrompt: 'prompt',
            toolDefinitionsJson: '[]',
            thinkingEffort,
            thinkingEffortSent: sent,
        });
        const changeOf = (setting: ThinkingEffortValue | null, request: ResumeRequestFacts) =>
            thinkingEffortChangeOf({ thinkingEffort: setting }, request);
        const noticeOf = (setting: ThinkingEffortValue | null, request: ResumeRequestFacts) =>
            thinkingEffortRefusalNoticeOf({ thinkingEffort: setting }, request);

        expect(changeOf('high', requestFactsOf('high', 'high')) === null, 'the same setting may continue');
        expect(noticeOf('high', requestFactsOf('high', 'high')) === null, 'no notice for the same request shape');
        expect(changeOf(null, requestFactsOf(null, null)) === null, 'no setting on both sides may continue');
        expect(noticeOf(null, requestFactsOf(null, null)) === null, 'and no notice either');

        expect(
            changeOf('xhigh', requestFactsOf('high', 'high')) === 'setting-changed',
            'a changed graded setting is the chat setting'
        );
        expect(
            noticeOf('xhigh', requestFactsOf('high', 'high')) === THINKING_EFFORT_CHANGED_NOTICE,
            'it gets the change-it-back notice'
        );
        expect(
            changeOf('off', requestFactsOf(null, null)) === 'setting-changed',
            'turning thinking off is the chat setting'
        );
        expect(
            changeOf(null, requestFactsOf('off', 'off')) === 'setting-changed',
            'turning thinking back on is the chat setting'
        );

        // Same stored setting, but the model's data now resolves to another level
        expect(
            changeOf('xhigh', requestFactsOf('xhigh', 'high')) === 'model-data-changed',
            'a resolved level that changed since the interrupt is the model data'
        );
        expect(
            noticeOf('xhigh', requestFactsOf('xhigh', 'high')) === THINKING_EFFORT_DATA_CHANGED_NOTICE,
            'it gets the retry-only notice instead of asking to change the setting back'
        );
        expect(
            changeOf('high', requestFactsOf('high', 'xhigh')) === 'model-data-changed',
            'a drift in either direction is the model data'
        );

        expect(
            THINKING_EFFORT_CHANGED_NOTICE.includes('思考档位已修改') && THINKING_EFFORT_CHANGED_NOTICE.includes('重试'),
            `the setting notice asks to restore the setting or retry (got ${THINKING_EFFORT_CHANGED_NOTICE})`
        );
        expect(
            THINKING_EFFORT_DATA_CHANGED_NOTICE.includes('模型的思考档位数据已变化') &&
                THINKING_EFFORT_DATA_CHANGED_NOTICE.includes('点重试可继续'),
            `the data notice only offers a retry (got ${THINKING_EFFORT_DATA_CHANGED_NOTICE})`
        );
    })
);

results.push(
    await runCase('codePolicyDefaultEffortOf and nextLowerEffort match platform rules and MODEL_EFFORTS', async () => {
        const expected: Readonly<Record<string, string | null>> = {
            'gemini-4-hydrogen': 'xhigh',
            'gemini-4-neon': 'xhigh',
            'gemini-4-carbon': 'high',
            'gemini-3.8-flash': null,
            'gpt-6-luna': 'xhigh',
            'gpt-6-chat': null,
            'o3-mini': 'xhigh',
            'gpt-4.1': null,
            'grok-4.20-multi-agent-0309': 'high',
            'grok-4.7': null,
            'claude-sonnet-5-5': null,
            'deepseek-flash': null,
        };
        for (const [model, want] of Object.entries(expected)) {
            const got = codePolicyDefaultEffortOf(model);
            expect(got === want, `${model}: codePolicyDefaultEffortOf=${String(got)} == ${String(want)}`);
        }

        for (let index = 0; index < MODEL_EFFORTS.length; index += 1) {
            const current = MODEL_EFFORTS[index];
            const lower = index === 0 ? null : (MODEL_EFFORTS[index - 1] ?? null);
            if (current !== undefined) {
                expect(nextLowerEffort(current) === lower, `nextLowerEffort(${current}) == ${String(lower)}`);
            }
        }
        expect(nextLowerEffort('unknown') === null, 'unknown effort has no lower step');

        // Capability-staleness check on resume detects outputTokens drift (even when systemPrompt/tools match)
        const baseTraits = resolveRuntimeTraits('claude-sonnet-5-5');
        const baseRequest: ResumeRequestFacts = {
            model: 'claude-sonnet-5-5',
            systemPrompt: 'prompt',
            toolDefinitionsJson: '[]',
            thinkingEffort: null,
            thinkingEffortSent: null,
            imageInput: baseTraits.imageInput.value,
            mediaInput: baseTraits.mediaInput.value,
            outputTokens: baseTraits.outputTokens.value,
        };
        expect(
            modelCapabilitiesChangedNoticeOf(baseTraits, baseRequest) === null,
            'matching capabilities allow resume'
        );
        expect(
            modelCapabilitiesChangedNoticeOf(baseTraits, { ...baseRequest, outputTokens: 64_000 }) ===
                MODEL_CAPABILITIES_CHANGED_NOTICE,
            'changed outputTokens refuses resume with capabilities notice'
        );
        expect(
            modelCapabilitiesChangedNoticeOf(baseTraits, { ...baseRequest, mediaInput: true }) ===
                MODEL_CAPABILITIES_CHANGED_NOTICE,
            'changed mediaInput refuses resume with capabilities notice'
        );
    })
);

/** Runs `body` with GEMINI_DEFAULT_THINKING_EFFORT set (undefined = unset), then restores it */
const withDefaultEffortEnv = async (value: string | undefined, body: () => void | Promise<void>): Promise<void> => {
    const saved = process.env.GEMINI_DEFAULT_THINKING_EFFORT;
    if (value === undefined) delete process.env.GEMINI_DEFAULT_THINKING_EFFORT;
    else process.env.GEMINI_DEFAULT_THINKING_EFFORT = value;
    try {
        await body();
    } finally {
        if (saved === undefined) delete process.env.GEMINI_DEFAULT_THINKING_EFFORT;
        else process.env.GEMINI_DEFAULT_THINKING_EFFORT = saved;
    }
};

results.push(
    await runCase('GEMINI_DEFAULT_THINKING_EFFORT: only Gemini text models that offer the value (P2-7)', async () => {
        // A Gemini id with no catalog row and no seed: no efforts to check against
        const NO_DATA_GEMINI = 'gemini-4-mystery';
        expect(resolveRuntimeTraits('gemini-nano-banana-3').imageOutput.value, 'nano-banana-3 is an image-output model');
        expect(resolveRuntimeTraits(NO_DATA_GEMINI).reasoning.value === null, `${NO_DATA_GEMINI} has no reasoning data`);

        await withDefaultEffortEnv('medium', () => {
            // Text models that offer medium: both paths take the override
            expect(codePolicyDefaultEffortOf('gemini-4-hydrogen') === 'medium', 'code policy: hydrogen medium');
            expect(codePolicyDefaultEffortOf('gemini-4-carbon') === 'medium', 'code policy: carbon medium');
            expectResolution('gemini-4-hydrogen', null, { mode: 'explicit', value: 'medium', clamped: false, source: 'model-default' });
            // An image model offers medium too, but keeps its own automatic budget
            expect(codePolicyDefaultEffortOf('gemini-nano-banana-3') === null, 'code policy: nano-banana-3 sends no level');
            expect(codePolicyDefaultEffortOf('gemini-nano-banana-2.1') === null, 'code policy: nano-banana-2.1 sends no level');
            expectResolution('gemini-nano-banana-2.1', null, { mode: 'default', value: null, clamped: false, source: 'model-default' });
            // No data: nothing proves the model takes a level; the legacy rule stands
            expect(codePolicyDefaultEffortOf(NO_DATA_GEMINI) === 'high', `code policy: ${NO_DATA_GEMINI} keeps the Gemini 4 HIGH rule`);
            expect(codePolicyDefaultEffortOf('gemini-2.5-pro') === null, 'code policy: an old model keeps the automatic budget');
            // Another platform never reads it
            expect(codePolicyDefaultEffortOf('gpt-6-luna') === 'xhigh', 'code policy: OpenAI unchanged');
            expectResolution('gpt-6-luna', null, { mode: 'default', value: null, clamped: false, source: 'model-default' });
            // An explicit chat setting still wins
            expectResolution('gemini-4-hydrogen', 'low', { mode: 'explicit', value: 'low', clamped: false, source: 'chat' });
        });

        await withDefaultEffortEnv('minimal', () => {
            // Hydrogen does not offer minimal: the legacy policy and the vendor default stand
            expect(codePolicyDefaultEffortOf('gemini-4-hydrogen') === 'xhigh', 'code policy: hydrogen keeps XHIGH');
            expectResolution('gemini-4-hydrogen', null, { mode: 'default', value: null, clamped: false, source: 'model-default' });
            // nano-banana offers minimal, but an image model never takes the override
            expect(codePolicyDefaultEffortOf('gemini-nano-banana-3') === null, 'code policy: nano-banana-3 still sends no level');
            expect(geminiDefaultEffortOverrideOf('gemini-nano-banana-3') === null, 'the gate refuses the image model');
        });

        await withDefaultEffortEnv('xhigh', () => {
            expect(codePolicyDefaultEffortOf('gemini-4-hydrogen') === 'xhigh', 'hydrogen offers xhigh');
            // Carbon tops out at high: no XHIGH that would cost a 400 first
            expect(codePolicyDefaultEffortOf('gemini-4-carbon') === 'high', 'code policy: carbon keeps HIGH');
            expectResolution('gemini-4-carbon', null, { mode: 'default', value: null, clamped: false, source: 'model-default' });
        });

        await withDefaultEffortEnv('turbo', () => {
            expect(geminiDefaultEffortOverrideOf('gemini-4-hydrogen') === null, 'an unknown env value is ignored');
            expect(codePolicyDefaultEffortOf('gemini-4-hydrogen') === 'xhigh', 'and the legacy policy stands');
        });

        // Traits handed in by a caller are the ones the gate reads
        await withDefaultEffortEnv('medium', () => {
            const hydrogenTraits = resolveRuntimeTraits('gemini-4-hydrogen');
            const asImageModel = { ...hydrogenTraits, imageOutput: { ...hydrogenTraits.imageOutput, value: true } };
            expect(geminiDefaultEffortOverrideOf('gemini-4-hydrogen', asImageModel) === null, 'injected image traits refuse');
            expect(codePolicyDefaultEffortOf('gemini-4-hydrogen', asImageModel) === 'xhigh', 'and fall back to the legacy rule');
            expect(codePolicyDefaultEffortOf('gemini-4-hydrogen', hydrogenTraits) === 'medium', 'real traits take it');
        });
    })
);

results.push(
    await runCase('defaultEffortShownOf names what a null setting sends (menu and panel share it)', async () => {
        await withDefaultEffortEnv(undefined, () => {
            expect(defaultEffortShownOf('gemini-4-hydrogen') === 'high', 'unset: the vendor default');
            expect(defaultEffortShownOf('gemini-4-mystery') === 'high', 'no data: the code policy');
            expect(defaultEffortShownOf('gpt-6-mystery') === 'xhigh', 'no data on OpenAI: the code policy');
            expect(defaultEffortShownOf('gpt-9-mystery') === null, 'no data and no policy: the model decides');
            expect(defaultEffortShownOf(TOGGLE_ONLY_MODEL) === null, 'a toggle-only model has no graded default');
        });
        await withDefaultEffortEnv('low', () => {
            expect(defaultEffortShownOf('gemini-4-hydrogen') === 'low', 'hydrogen shows the override');
            expect(defaultEffortShownOf('gemini-4-carbon') === 'low', 'carbon shows the override');
            expect(defaultEffortShownOf('gemini-nano-banana-3') === 'medium', 'nano-banana shows its vendor default');
            expect(defaultEffortShownOf('gemini-4-mystery') === 'high', 'no data: the legacy code policy');
            expect(defaultEffortShownOf('gpt-6-luna') === 'medium', 'OpenAI shows its own vendor default');
            // The display and the request agree for every model with data
            for (const model of ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-nano-banana-3', 'gpt-6-luna']) {
                const resolved = resolveThinkingEffort(model, null);
                const shown = defaultEffortShownOf(model);
                const consistent =
                    resolved.mode === 'explicit'
                        ? resolved.value === shown
                        : shown === (resolveRuntimeTraits(model).reasoning.value?.defaultEffort ?? null);
                expect(consistent, `${model}: shown ${String(shown)} matches ${resolved.mode}/${String(resolved.value)}`);
            }
        });
    })
);

reportResults(results);
