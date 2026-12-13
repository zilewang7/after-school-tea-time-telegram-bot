/**
 * Offline cases for the one boolean env parser (audit P2-8): every switch of
 * src/config and the custom emoji / luoxu cache services accepts
 * 1/true/yes/on and 0/false/no/off in any case, anything else keeps the
 * reader's default, the env-object readers (ops diagnostics, tool config)
 * agree with the process.env getters, and TEST_INSTANCE stays strict.
 *
 * Run: pnpm test:offline env-flag
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const { envFlag, envFlagOf, parseEnvFlag } = await import('../../src/config/env-flag.js');
const tuning = await import('../../src/config/tuning.js');
const { readToolConfig } = await import('../../src/config/tool-config.js');
const { readRenderConfig } = await import('../../src/config/render-config.js');
const { readReverseSearchConfig } = await import('../../src/config/reverse-search-config.js');
const runtime = await import('../../src/config/runtime.js');
const { shareCommandEnabled } = await import('../../src/config/share-command.js');
const { isFormatLegendEnabled } = await import('../../src/config/prompt-disclosure.js');
const { webLoginEnabled } = await import('../../src/config/web-login.js');
const { isTestInstance } = await import('../../src/config/instance.js');
const { readOpsConfigSummary, readOpsExternalEndpoints } = await import('../../src/config/ops-diagnostics.js');
const { readModelImageConfig } = await import('../../src/config/model-media.js');
const { createLuoxuResponseCache, isLuoxuCacheEnabled } = await import('../../src/services/luoxu-response-cache.js');
const { buildCustomEmojiContextPlan } = await import('../../src/services/custom-emoji-context-service.js');
const { startCustomEmojiRecovery } = await import('../../src/services/custom-emoji-service.js');

type CustomEmojiBotClient = import('../../src/services/custom-emoji-service.js').CustomEmojiBotClient;

const ON_SPELLINGS = ['1', 'true', 'TRUE', ' Yes ', 'on', 'On'] as const;
const OFF_SPELLINGS = ['0', 'false', 'False', ' no ', 'off', 'OFF'] as const;
const UNRECOGNISED = [undefined, '', '   ', '2', 'enabled', 'disable', 'y', 'n'] as const;

/** Runs `body` with process.env patched; undefined deletes a key */
const withEnv = async (patch: Readonly<Record<string, string | undefined>>, body: () => void | Promise<void>): Promise<void> => {
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(patch)) {
        saved.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await body();
    } finally {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const results: CaseResult[] = [];

results.push(
    await runCase('parseEnvFlag: on and off spellings in any case, everything else keeps the default', () => {
        for (const raw of ON_SPELLINGS) {
            expect(parseEnvFlag(raw, false), `${JSON.stringify(raw)} is on even with default off`);
        }
        for (const raw of OFF_SPELLINGS) {
            expect(!parseEnvFlag(raw, true), `${JSON.stringify(raw)} is off even with default on`);
        }
        for (const raw of UNRECOGNISED) {
            expect(parseEnvFlag(raw, true), `${JSON.stringify(raw)} keeps default on`);
            expect(!parseEnvFlag(raw, false), `${JSON.stringify(raw)} keeps default off`);
        }
        expect(envFlagOf({ SOME_FLAG: 'no' }, 'SOME_FLAG', true) === false, 'envFlagOf reads the given object');
        expect(envFlagOf({}, 'SOME_FLAG', true), 'envFlagOf: a missing key is the default');
    })
);

results.push(
    await runCase('envFlag reads process.env per call; tuning.ts re-exports the same function', async () => {
        expect(tuning.envFlag === envFlag, 'tuning.envFlag is the env-flag.ts function');
        await withEnv({ OFFLINE_ENV_FLAG_PROBE: 'off' }, () => {
            expect(!envFlag('OFFLINE_ENV_FLAG_PROBE', true), 'off is read');
            process.env.OFFLINE_ENV_FLAG_PROBE = 'Yes';
            expect(envFlag('OFFLINE_ENV_FLAG_PROBE', false), 'a later change is read on the next call');
        });
        for (const raw of OFF_SPELLINGS) {
            await withEnv({ GEMINI_VERTEX_FALLBACK: raw, GEMINI_IMAGE_USE_VERTEX: undefined }, () => {
                expect(!tuning.isGeminiVertexFallbackEnabled(), `GEMINI_VERTEX_FALLBACK=${raw} stays off (P1 behaviour)`);
                expect(!tuning.getGeminiImageUseVertex(), 'GEMINI_IMAGE_USE_VERTEX unset stays off');
            });
        }
        for (const raw of OFF_SPELLINGS) {
            await withEnv({ CUSTOM_EMOJI_ENABLED: raw }, () => {
                expect(!tuning.isCustomEmojiEnabled(), `CUSTOM_EMOJI_ENABLED=${raw} turns custom emoji off`);
            });
        }
        for (const raw of UNRECOGNISED) {
            await withEnv({ CUSTOM_EMOJI_ENABLED: raw }, () => {
                expect(tuning.isCustomEmojiEnabled(), `CUSTOM_EMOJI_ENABLED=${JSON.stringify(raw)} keeps it on`);
            });
        }
    })
);

const DEFAULT_ON_TOOL_KEYS = {
    GEMINI_CLIENT_TOOLS: 'geminiClientTools',
    IMAGE_TOOLS: 'imageTools',
    IMAGE_SEARCH_GROUNDING: 'imageSearchGrounding',
    IMAGE_REVERSE_SEARCH: 'imageReverseSearch',
    STICKER_TOOLS: 'stickerTools',
    FILE_TOOLS: 'fileTools',
    HISTORY_TOOLS: 'historyTools',
    HARNESS_ISSUES: 'harnessIssues',
    WIDGET_READY_CHECK: 'widgetReadyCheck',
    SHARE_ENABLED: 'shareEnabled',
} as const;

const DEFAULT_OFF_TOOL_KEYS = {
    OWNER_SMS_ALLOW_TEST: 'ownerSmsAllowTest',
    WIDGET_ALLOW_HTML: 'widgetAllowHtml',
    WIDGET_GROUP_FALLBACK: 'widgetGroupFallback',
} as const;

results.push(
    await runCase('readToolConfig: word forms switch both ways, unknown values keep each default', () => {
        const defaults = readToolConfig({});
        for (const [key, field] of Object.entries(DEFAULT_ON_TOOL_KEYS)) {
            expect(defaults[field], `${key} is on by default`);
            for (const raw of OFF_SPELLINGS) {
                expect(!readToolConfig({ [key]: raw })[field], `${key}=${raw} turns ${field} off`);
            }
            expect(readToolConfig({ [key]: 'maybe' })[field], `${key}=maybe keeps ${field} on`);
        }
        for (const [key, field] of Object.entries(DEFAULT_OFF_TOOL_KEYS)) {
            expect(!defaults[field], `${key} is off by default`);
            for (const raw of ON_SPELLINGS) {
                expect(readToolConfig({ [key]: raw })[field], `${key}=${raw} turns ${field} on`);
            }
            expect(!readToolConfig({ [key]: 'maybe' })[field], `${key}=maybe keeps ${field} off`);
        }
    })
);

results.push(
    await runCase('render and reverse-search readers use the same parser', () => {
        expect(readRenderConfig({}).groundingCitations, 'citations on by default');
        expect(!readRenderConfig({ GROUNDING_CITATIONS: 'off' }).groundingCitations, 'GROUNDING_CITATIONS=off');
        expect(!readRenderConfig({ GROUNDING_CITATIONS: '0' }).groundingCitations, 'GROUNDING_CITATIONS=0 still works');
        expect(readReverseSearchConfig({}).sauceNaoEnabled, 'SauceNAO on by default');
        expect(
            !readReverseSearchConfig({ IMAGE_REVERSE_SEARCH_SAUCENAO: 'No' }).sauceNaoEnabled,
            'IMAGE_REVERSE_SEARCH_SAUCENAO=No'
        );
        expect(
            readReverseSearchConfig({ IMAGE_REVERSE_SEARCH_SAUCENAO: 'later' }).sauceNaoEnabled,
            'an unknown value keeps SauceNAO on'
        );
    })
);

results.push(
    await runCase('process.env switches: share, links, panel SSE, format legend, web login', async () => {
        const cleared = {
            SHARE_ENABLED: undefined,
            SHARE_CONTEXT_EXPAND: undefined,
            SHARE_COMMAND: undefined,
            THINKING_LINK: undefined,
            SEARCH_LINK: undefined,
            TOOL_LOG_LINK: undefined,
            PANEL_SSE_ENABLED: undefined,
            PROMPT_FORMAT_LEGEND: undefined,
            WEB_LOGIN: undefined,
            WEBAPP_PUBLIC_URL: 'https://panel.example.test',
        };
        await withEnv(cleared, () => {
            expect(runtime.isShareEnabled() && runtime.isShareContextExpandEnabled(), 'share on by default');
            expect(shareCommandEnabled(), 'share commands on with a public URL');
            expect(
                runtime.isThinkingLinkFlagEnabled() && runtime.isSearchLinkFlagEnabled() && runtime.isToolLogLinkFlagEnabled(),
                'link flags on by default'
            );
            expect(runtime.isPanelSseEnabled() && isFormatLegendEnabled() && webLoginEnabled(), 'other switches on');
        });
        await withEnv({ ...cleared, SHARE_ENABLED: 'false' }, () => {
            expect(!runtime.isShareEnabled(), 'SHARE_ENABLED=false turns sharing off');
            expect(!runtime.isShareContextExpandEnabled(), 'context expansion follows sharing');
            expect(!shareCommandEnabled(), 'share commands follow sharing');
            expect(!readToolConfig().shareEnabled, 'the tool config reads the same value');
        });
        await withEnv({ ...cleared, SHARE_CONTEXT_EXPAND: 'off', SHARE_COMMAND: 'no' }, () => {
            expect(runtime.isShareEnabled(), 'sharing itself stays on');
            expect(!runtime.isShareContextExpandEnabled(), 'SHARE_CONTEXT_EXPAND=off');
            expect(!shareCommandEnabled(), 'SHARE_COMMAND=no');
        });
        await withEnv(
            {
                ...cleared,
                THINKING_LINK: ' OFF ',
                SEARCH_LINK: 'false',
                TOOL_LOG_LINK: 'no',
                PANEL_SSE_ENABLED: 'off',
                PROMPT_FORMAT_LEGEND: 'False',
                WEB_LOGIN: 'off',
            },
            () => {
                expect(!runtime.isThinkingLinkFlagEnabled(), 'THINKING_LINK=" OFF "');
                expect(!runtime.isSearchLinkFlagEnabled(), 'SEARCH_LINK=false');
                expect(!runtime.isToolLogLinkFlagEnabled(), 'TOOL_LOG_LINK=no');
                expect(!runtime.isPanelSseEnabled(), 'PANEL_SSE_ENABLED=off');
                expect(!isFormatLegendEnabled(), 'PROMPT_FORMAT_LEGEND=False');
                expect(!webLoginEnabled(), 'WEB_LOGIN=off');
            }
        );
    })
);

results.push(
    await runCase('ops diagnostics: the env-object branch agrees with the process.env getters', async () => {
        const patch = {
            WEB_LOGIN: 'no',
            THINKING_LINK: 'Off',
            SEARCH_LINK: 'yes',
            TOOL_LOG_LINK: 'false',
            IMAGE_TOOLS: 'off',
            WIDGET_ALLOW_HTML: 'true',
            WEBAPP_PUBLIC_URL: 'https://panel.example.test',
            ALLOWED_CHAT_IDS: undefined,
        };
        await withEnv(patch, () => {
            const viaGetters = readOpsConfigSummary();
            const viaObject = readOpsConfigSummary({ ...process.env });
            const pick = (summary: typeof viaGetters) => ({
                webLoginEnabled: summary.instance.webLoginEnabled,
                thinkingLinkEnabled: summary.instance.thinkingLinkEnabled,
                searchLinkEnabled: summary.instance.searchLinkEnabled,
                toolLogLinkEnabled: summary.instance.toolLogLinkEnabled,
                testInstance: summary.instance.testInstance,
                features: summary.features,
            });
            const getterJson = JSON.stringify(pick(viaGetters));
            expect(getterJson === JSON.stringify(pick(viaObject)), `both branches agree (got ${getterJson})`);
            expect(
                !viaGetters.instance.webLoginEnabled &&
                    !viaGetters.instance.thinkingLinkEnabled &&
                    viaGetters.instance.searchLinkEnabled &&
                    !viaGetters.instance.toolLogLinkEnabled,
                `the word forms took effect (got ${getterJson})`
            );
            expect(!viaGetters.features.imageTools && viaGetters.features.widgetAllowHtml, 'tool features follow');
        });
        expect(readOpsExternalEndpoints({ IMAGE_TOOLS: 'false' }).searxngBaseUrl === '', 'IMAGE_TOOLS=false hides SearXNG');
        expect(
            readOpsExternalEndpoints({ IMAGE_TOOLS: 'maybe' }).searxngBaseUrl === 'http://searxng:8080',
            'an unknown IMAGE_TOOLS keeps the default SearXNG probe'
        );
    })
);

results.push(
    await runCase('TEST_INSTANCE stays strict: only "1" marks the test instance', async () => {
        for (const raw of ['true', 'yes', 'on', ' 1', 'TRUE']) {
            await withEnv({ TEST_INSTANCE: raw }, () => {
                expect(!isTestInstance(), `TEST_INSTANCE=${JSON.stringify(raw)} is not the test instance`);
            });
            expect(
                !readOpsConfigSummary({ TEST_INSTANCE: raw }).instance.testInstance,
                `ops summary: ${JSON.stringify(raw)} is not the test instance`
            );
            expect(
                readOpsExternalEndpoints({ TEST_INSTANCE: raw }).gcsPrefix === 'media/',
                `GCS prefix stays production for ${JSON.stringify(raw)}`
            );
        }
        await withEnv({ TEST_INSTANCE: '1' }, () => {
            expect(isTestInstance(), 'TEST_INSTANCE=1 is the test instance');
        });
        expect(readOpsExternalEndpoints({ TEST_INSTANCE: '1' }).gcsPrefix === 'test-media/', '1 isolates the GCS prefix');
    })
);

results.push(
    await runCase('model image derivatives: one parser, new name first, legacy name as fallback', () => {
        expect(readModelImageConfig({}).enabled, 'on by default');
        expect(!readModelImageConfig({ MODEL_IMAGE_DERIVATIVES: 'no' }).enabled, 'MODEL_IMAGE_DERIVATIVES=no');
        expect(!readModelImageConfig({ MODEL_IMAGE_DERIVATIVES: ' OFF ' }).enabled, 'blanks and case are ignored');
        expect(readModelImageConfig({ MODEL_IMAGE_DERIVATIVES: 'later' }).enabled, 'an unknown value keeps the default');
        expect(
            readModelImageConfig({ MODEL_IMAGE_DERIVATIVES: 'yes', GEMINI_HUB_COMPRESS_IMAGES: 'off' }).enabled,
            'the new name wins over the legacy one'
        );
        expect(
            !readModelImageConfig({ MODEL_IMAGE_DERIVATIVES: '  ', GEMINI_HUB_COMPRESS_IMAGES: 'false' }).enabled,
            'a blank new name falls back to the legacy switch'
        );
    })
);

results.push(
    await runCase('services: custom emoji and the luoxu cache honour the off spellings', async () => {
        await withEnv({ CUSTOM_EMOJI_ENABLED: 'false' }, async () => {
            const plan = await buildCustomEmojiContextPlan(-100123, [1, 2, 3], true);
            expect(plan.annotations.size === 0 && plan.atlasParts.length === 0, 'an off switch builds no atlas');
            // Switched off, the recovery neither calls the bot nor schedules its timer
            let botCalls = 0;
            const bot: CustomEmojiBotClient = {
                api: {
                    getFile: async () => {
                        botCalls += 1;
                        return {};
                    },
                    getCustomEmojiStickers: async () => {
                        botCalls += 1;
                        return [];
                    },
                },
            };
            const originalSetInterval = globalThis.setInterval;
            let intervalsStarted = 0;
            globalThis.setInterval = Object.assign(
                (...args: Parameters<typeof setInterval>) => {
                    intervalsStarted += 1;
                    return originalSetInterval(...args);
                },
                originalSetInterval
            );
            try {
                startCustomEmojiRecovery(bot);
            } finally {
                globalThis.setInterval = originalSetInterval;
            }
            expect(intervalsStarted === 0 && botCalls === 0, `no recovery timer and no bot call (got ${intervalsStarted}/${botCalls})`);
        });

        for (const raw of OFF_SPELLINGS) {
            await withEnv({ LUOXU_CACHE: raw }, () => {
                expect(!isLuoxuCacheEnabled(), `LUOXU_CACHE=${raw} turns the cache off`);
            });
        }
        await withEnv({ LUOXU_CACHE: 'sometimes' }, () => {
            expect(isLuoxuCacheEnabled(), 'an unknown value keeps the cache on');
        });

        const cache = createLuoxuResponseCache(() => 1_000);
        let loads = 0;
        const load = async (): Promise<number> => {
            loads += 1;
            return loads;
        };
        await withEnv({ LUOXU_CACHE: 'off' }, async () => {
            await cache.cachedJson('ns', 'key', 60_000, 10, load);
            await cache.cachedJson('ns', 'key', 60_000, 10, load);
            expect(loads === 2, `LUOXU_CACHE=off loads every time (got ${loads})`);
        });
        await withEnv({ LUOXU_CACHE: undefined }, async () => {
            await cache.cachedJson('ns', 'key', 60_000, 10, load);
            await cache.cachedJson('ns', 'key', 60_000, 10, load);
            expect(loads === 3, `unset caches the second read (got ${loads})`);
        });
    })
);

reportResults(results);
