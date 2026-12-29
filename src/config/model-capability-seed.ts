/**
 * Code seed of the model capability metadata (thinking-effort design
 * 2026-1113-1742 §1.5, appendix A): the 17 in-use/reference ids as checked on
 * 2026-11-13 against models.dev and the official docs (gemini-4-neon was added
 * on 2026-11-19 when it replaced gemini-4-argon in the menu).
 *
 * The 13 menu ids seed `model_catalog` rows on a fresh database; the two image
 * ids and `gemini-3.8-flash` have no row yet, but the traits resolver answers
 * for them by id. The watcher may propose changes to the fields upstream
 * asserts; `toolsMixing`/`nativeTools` are local knowledge and never proposed.
 * `reasoning.defaultEffort` is the vendor default (display/clamp base only).
 */
import type {
    ModelApiName,
    ModelCatalogApiCapabilities,
    ModelCatalogApis,
    ModelCatalogCapabilities,
    ModelCatalogKind,
    ModelCatalogModalities,
    ModelCatalogNativeTools,
    ModelCatalogReasoning,
    ModelCapabilitySource,
    ModelCatalogConfidence,
    ModelEffort,
    ModelToolsMixing,
} from './model-capabilities.js';

const PROVENANCE = {
    source: 'code',
    checkedOn: '2026-11-13',
    confidence: 'high',
} satisfies {
    readonly source: ModelCapabilitySource;
    readonly checkedOn: string;
    readonly confidence: ModelCatalogConfidence;
};

const TEXT_IMAGE_PDF: ModelCatalogModalities = { input: ['text', 'image', 'pdf'], output: ['text'] };
const GEMINI_MODALITIES: ModelCatalogModalities = {
    input: ['text', 'image', 'audio', 'video', 'pdf'],
    output: ['text'],
};
const NANO_BANANA_MODALITIES: ModelCatalogModalities = {
    // Video input removed per S6: the image-output route does not accept video input
    input: ['text', 'image', 'pdf'],
    output: ['text', 'image'],
};
const DEEPSEEK_MODALITIES: ModelCatalogModalities = { input: ['text', 'image'], output: ['text'] };
const MUSE_EMBER_MODALITIES: ModelCatalogModalities = {
    input: ['text', 'image', 'video', 'pdf'],
    output: ['text'],
};
const KIMI_MODALITIES: ModelCatalogModalities = {
    input: ['text', 'image', 'video'],
    output: ['text'],
};

const EFFORTS_NONE_TO_MAX: readonly ModelEffort[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORTS_LOW_TO_MAX: readonly ModelEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORTS_GEMINI_HELIUM: readonly ModelEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const EFFORTS_GEMINI4: readonly ModelEffort[] = ['low', 'medium', 'high', 'xhigh'];
const EFFORTS_GEMINI_MEDIUM: readonly ModelEffort[] = ['low', 'medium', 'high'];
const EFFORTS_NANO_BANANA: readonly ModelEffort[] = ['minimal', 'medium', 'high'];
const EFFORTS_DEEPSEEK: readonly ModelEffort[] = ['low', 'high', 'max'];
const EFFORTS_GROK: readonly ModelEffort[] = ['low', 'medium', 'high', 'xhigh'];
const EFFORTS_MINIMAL_TO_MAX: readonly ModelEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const OPENAI_APIS: readonly ModelApiName[] = ['responses', 'chat-completions'];
const ANTHROPIC_APIS: readonly ModelApiName[] = ['messages', 'chat-completions'];
const GEMINI_APIS: readonly ModelApiName[] = ['generate-content'];
const DEEPSEEK_APIS: readonly ModelApiName[] = ['chat-completions', 'messages'];
const GROK_APIS: readonly ModelApiName[] = ['responses', 'chat-completions'];
const GROK_MULTI_AGENT_APIS: readonly ModelApiName[] = ['responses'];
const MUSE_EMBER_APIS: readonly ModelApiName[] = ['responses'];
const KIMI_APIS: readonly ModelApiName[] = ['chat-completions'];

interface ReasoningSeed {
    readonly efforts: readonly ModelEffort[];
    /** Vendor default effort; null = no graded default (toggle-only model) */
    readonly defaultEffort: ModelEffort | null;
    readonly toggle?: boolean;
    readonly defaultEnabled?: boolean | null;
}

const reasoningOf = (seed: ReasoningSeed, checkedOn?: string): ModelCatalogReasoning => ({
    ...PROVENANCE,
    ...(checkedOn === undefined ? {} : { checkedOn }),
    supported: true,
    toggle: seed.toggle ?? false,
    efforts: seed.efforts,
    defaultEffort: seed.defaultEffort,
    defaultEnabled: seed.defaultEnabled ?? null,
});

type MutableApis = { -readonly [Key in ModelApiName]?: ModelCatalogApiCapabilities };

/** The per-API subset models.dev provider TOMLs describe: the API exists, its flags follow the model */
const apisOf = (
    names: readonly ModelApiName[],
    options: { readonly tools?: boolean; readonly structuredOutput?: boolean } = {}
): ModelCatalogApis => {
    const flags: ModelCatalogApiCapabilities = {
        reasoning: true,
        tools: options.tools ?? true,
        structuredOutput: options.structuredOutput ?? true,
    };
    const apis: MutableApis = {};
    for (const name of names) apis[name] = flags;
    return apis;
};

interface CapabilitySeed {
    readonly kind: ModelCatalogKind;
    readonly vision: boolean;
    readonly imageOutput?: boolean;
    readonly tools: boolean;
    readonly contextTokens: number | null;
    readonly outputTokens: number | null;
    readonly modalities?: ModelCatalogModalities;
    readonly reasoningSeed?: ReasoningSeed;
    readonly apis?: ModelCatalogApis;
    readonly toolsMixing?: ModelToolsMixing;
    readonly nativeTools?: ModelCatalogNativeTools;
    /** The day this id was checked; defaults to the 2026-11-13 snapshot */
    readonly checkedOn?: string;
}

const capabilityOf = (seed: CapabilitySeed): ModelCatalogCapabilities => ({
    ...PROVENANCE,
    ...(seed.checkedOn === undefined ? {} : { checkedOn: seed.checkedOn }),
    schema: 1,
    kind: seed.kind,
    vision: seed.vision,
    imageOutput: seed.imageOutput ?? false,
    tools: seed.tools,
    reasoningEffort: seed.reasoningSeed?.efforts ?? [],
    contextTokens: seed.contextTokens,
    outputTokens: seed.outputTokens,
    ...(seed.modalities === undefined ? {} : { modalities: seed.modalities }),
    ...(seed.reasoningSeed === undefined ? {} : { reasoning: reasoningOf(seed.reasoningSeed, seed.checkedOn) }),
    ...(seed.apis === undefined ? {} : { apis: seed.apis }),
    ...(seed.toolsMixing === undefined ? {} : { toolsMixing: seed.toolsMixing }),
    ...(seed.nativeTools === undefined ? {} : { nativeTools: seed.nativeTools }),
});

const MODEL_CAPABILITY_SEEDS: Readonly<Record<string, ModelCatalogCapabilities>> = {
    'gpt-6-luna': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_050_000,
        outputTokens: 128_000,
        modalities: TEXT_IMAGE_PDF,
        reasoningSeed: { efforts: EFFORTS_NONE_TO_MAX, defaultEffort: 'medium' },
        apis: apisOf(OPENAI_APIS),
    }),
    'gpt-6-sol': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_050_000,
        outputTokens: 128_000,
        modalities: TEXT_IMAGE_PDF,
        reasoningSeed: { efforts: EFFORTS_NONE_TO_MAX, defaultEffort: 'medium' },
        apis: apisOf(OPENAI_APIS),
    }),
    'gpt-6-astra': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_050_000,
        outputTokens: 128_000,
        modalities: TEXT_IMAGE_PDF,
        reasoningSeed: { efforts: EFFORTS_LOW_TO_MAX, defaultEffort: 'medium' },
        apis: apisOf(OPENAI_APIS),
    }),
    'claude-sonnet-5-5': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_000_000,
        outputTokens: 128_000,
        modalities: TEXT_IMAGE_PDF,
        reasoningSeed: { efforts: EFFORTS_LOW_TO_MAX, defaultEffort: 'high' },
        apis: apisOf(ANTHROPIC_APIS),
    }),
    'claude-opus-5-5': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_000_000,
        outputTokens: 128_000,
        modalities: TEXT_IMAGE_PDF,
        reasoningSeed: { efforts: EFFORTS_LOW_TO_MAX, defaultEffort: 'medium' },
        apis: apisOf(ANTHROPIC_APIS),
    }),
    'gemini-helium': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 65_536,
        modalities: GEMINI_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_GEMINI_HELIUM, defaultEffort: 'high' },
        apis: apisOf(GEMINI_APIS),
        toolsMixing: 'allowed',
        checkedOn: '2026-12-18',
    }),
    'gemini-4-hydrogen': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 65_536,
        modalities: GEMINI_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_GEMINI4, defaultEffort: 'high' },
        apis: apisOf(GEMINI_APIS),
        toolsMixing: 'allowed',
    }),
    'gemini-4-neon': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 65_536,
        modalities: GEMINI_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_GEMINI4, defaultEffort: 'high' },
        apis: apisOf(GEMINI_APIS),
        toolsMixing: 'allowed',
        checkedOn: '2026-11-19',
    }),
    'gemini-4-argon': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 65_536,
        modalities: GEMINI_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_GEMINI_MEDIUM, defaultEffort: 'medium' },
        apis: apisOf(GEMINI_APIS),
        toolsMixing: 'allowed',
    }),
    'gemini-4-carbon': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 65_536,
        modalities: GEMINI_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_GEMINI_MEDIUM, defaultEffort: 'medium' },
        apis: apisOf(GEMINI_APIS),
        toolsMixing: 'allowed',
    }),
    'gemini-3.8-flash': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 65_536,
        modalities: GEMINI_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_GEMINI_MEDIUM, defaultEffort: 'medium' },
        apis: apisOf(GEMINI_APIS),
        toolsMixing: 'allowed',
    }),
    'gemini-nano-banana-3': capabilityOf({
        kind: 'image',
        vision: true,
        imageOutput: true,
        tools: false,
        contextTokens: 131_072,
        outputTokens: 32_768,
        modalities: NANO_BANANA_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_NANO_BANANA, defaultEffort: 'medium' },
        apis: apisOf(GEMINI_APIS, { tools: false, structuredOutput: false }),
        nativeTools: { imageSearchGrounding: true },
        checkedOn: '2026-12-09',
    }),
    'gemini-nano-banana-2.1': capabilityOf({
        kind: 'image',
        vision: true,
        imageOutput: true,
        tools: false,
        contextTokens: 131_072,
        outputTokens: 32_768,
        modalities: NANO_BANANA_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_NANO_BANANA, defaultEffort: 'medium' },
        apis: apisOf(GEMINI_APIS, { tools: false, structuredOutput: false }),
        nativeTools: { imageSearchGrounding: true },
    }),
    'deepseek-flash': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 393_216,
        modalities: DEEPSEEK_MODALITIES,
        reasoningSeed: {
            efforts: EFFORTS_DEEPSEEK,
            defaultEffort: 'high',
            toggle: true,
            defaultEnabled: true,
        },
        apis: apisOf(DEEPSEEK_APIS),
    }),
    'grok-4.7': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        // Canonical lab document: context and output are both 500,000
        contextTokens: 500_000,
        outputTokens: 500_000,
        modalities: TEXT_IMAGE_PDF,
        reasoningSeed: { efforts: EFFORTS_GROK, defaultEffort: 'high' },
        apis: apisOf(GROK_APIS),
    }),
    'grok-4.20-multi-agent-0309': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: false,
        contextTokens: 1_000_000,
        outputTokens: 30_000,
        modalities: TEXT_IMAGE_PDF,
        reasoningSeed: { efforts: EFFORTS_GROK, defaultEffort: 'high' },
        apis: apisOf(GROK_MULTI_AGENT_APIS, { tools: false }),
    }),
    'muse-ember-1.1': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 270_000,
        modalities: MUSE_EMBER_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_MINIMAL_TO_MAX, defaultEffort: 'medium' },
        apis: apisOf(MUSE_EMBER_APIS),
        checkedOn: '2026-12-18',
    }),
    'kimi-k3.2-flash': capabilityOf({
        kind: 'chat',
        vision: true,
        tools: true,
        contextTokens: 1_048_576,
        outputTokens: 1_048_576,
        modalities: KIMI_MODALITIES,
        reasoningSeed: { efforts: EFFORTS_DEEPSEEK, defaultEffort: 'high' },
        apis: apisOf(KIMI_APIS),
        checkedOn: '2026-12-28',
    }),
    // Relay-only image id: no models.dev page, so only the local facts are known
    'gpt-image-2.5-dev': capabilityOf({
        kind: 'image',
        vision: false,
        imageOutput: true,
        tools: false,
        contextTokens: null,
        outputTokens: null,
    }),
    'gpt-image-2.6-sunburst': capabilityOf({
        kind: 'image',
        vision: false,
        imageOutput: true,
        tools: false,
        contextTokens: null,
        outputTokens: null,
    }),
};

/** The ids the seed covers (11 menu + 2 image + gemini-3.8-flash) */
export const capabilitySeedIds = (): readonly string[] => Object.keys(MODEL_CAPABILITY_SEEDS);

/** The code seed of one model, null when the snapshot does not cover it */
export const capabilitySeedOf = (modelId: string): ModelCatalogCapabilities | null => {
    const id = modelId.toLowerCase();
    if (!Object.hasOwn(MODEL_CAPABILITY_SEEDS, id)) return null;
    return MODEL_CAPABILITY_SEEDS[id] ?? null;
};
