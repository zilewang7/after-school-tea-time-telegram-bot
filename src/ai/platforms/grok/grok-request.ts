/**
 * Grok (xAI) Responses API requests: the server-side search tools, the client
 * function tools, the 7-level round-1 fallback candidates and the continuation
 * message builder for `@ai-sdk/xai`.
 */
import type { XaiProvider } from '@ai-sdk/xai';
import type { ModelMessage, ToolSet, UserContent } from 'ai';
import { match } from 'ts-pattern';
import { codePolicyDefaultEffortOf } from '../../thinking-effort.js';
import {
    modelImagesIntro,
    modelImagesOf,
    toolResultText,
    type ExecutedToolCall,
    type ToolCall,
    type ToolDefinition,
    type ToolResult,
} from '../../tools/index.js';
import { toAiSdkTools, toAiSdkUserParts } from '../ai-sdk/index.js';
import type { UnifiedMessage } from '../../types.js';
import { errorTextOf, httpStatusOfError } from '../thinking-effort-wire.js';

export type GrokSearchToolSet = 'rich' | 'plain-all' | 'plain-search' | 'web-only';

/** One round-1 fallback candidate; accepted one is pinned for every continuation round */
export interface GrokCandidate {
    readonly model: string;
    readonly searchTools: GrokSearchToolSet;
    readonly includeClientTools: boolean;
    readonly reasoningEffort: string | undefined;
    readonly maxTurns: number | undefined;
    readonly parallelToolCalls: boolean;
}

export const isGrokMultiAgentModel = (model: string): boolean =>
    model.toLowerCase().includes('multi-agent');

export const grokReasoningEffortFor = (model: string): string | undefined =>
    codePolicyDefaultEffortOf(model) ?? undefined;

/** Build the AI SDK ToolSet for a Grok candidate (xAI server tools + optional client tools) */
export const buildGrokTools = (
    provider: XaiProvider,
    searchTools: GrokSearchToolSet,
    clientDefinitions: readonly ToolDefinition[]
): ToolSet => {
    const serverTools: ToolSet = match(searchTools)
        .returnType<ToolSet>()
        .with('rich', () => ({
            web_search: provider.tools.webSearch({ enableImageUnderstanding: true }),
            x_search: provider.tools.xSearch({
                enableImageUnderstanding: true,
                enableVideoUnderstanding: true,
            }),
            code_interpreter: provider.tools.codeExecution(),
        }))
        .with('plain-all', () => ({
            web_search: provider.tools.webSearch(),
            x_search: provider.tools.xSearch(),
            code_interpreter: provider.tools.codeExecution(),
        }))
        .with('plain-search', () => ({
            web_search: provider.tools.webSearch(),
            x_search: provider.tools.xSearch(),
        }))
        .with('web-only', () => ({
            web_search: provider.tools.webSearch(),
        }))
        .exhaustive();

    if (clientDefinitions.length === 0) return serverTools;
    return { ...serverTools, ...toAiSdkTools(clientDefinitions) };
};

/** Tool list for logs: search types plus client function names */
export const describeGrokCandidateTools = (
    candidate: GrokCandidate,
    clientDefinitions: readonly ToolDefinition[]
): string[] => {
    const serverNames = match(candidate.searchTools)
        .with('rich', 'plain-all', () => ['web_search', 'x_search', 'code_interpreter'])
        .with('plain-search', () => ['web_search', 'x_search'])
        .with('web-only', () => ['web_search'])
        .exhaustive();
    const clientNames = candidate.includeClientTools
        ? clientDefinitions.map((def) => `function:${def.name}`)
        : [];
    return [...serverNames, ...clientNames];
};

const buildSearchCandidates = (base: GrokCandidate): GrokCandidate[] => {
    const candidates: GrokCandidate[] = [
        base,
        { ...base, maxTurns: undefined },
        { ...base, searchTools: 'plain-all' },
        { ...base, searchTools: 'plain-search', maxTurns: undefined },
        { ...base, searchTools: 'web-only', maxTurns: undefined },
        { ...base, searchTools: 'web-only', reasoningEffort: undefined, maxTurns: undefined },
    ];

    const seen = new Set<string>();
    return candidates.filter((candidate) => {
        const signature = JSON.stringify({
            searchTools: candidate.searchTools,
            reasoningEffort: candidate.reasoningEffort ?? null,
            maxTurns: candidate.maxTurns ?? null,
            parallelToolCalls: candidate.parallelToolCalls,
        });
        if (seen.has(signature)) return false;
        seen.add(signature);
        return true;
    });
};

/**
 * The candidates round 1 tries in order; an unsupported-feature 400 moves on
 * to the next. With client tools every candidate carries them, and one last
 * candidate goes without, so a rejected function schema still gets an answer.
 */
export const buildGrokCandidates = (
    base: Omit<GrokCandidate, 'includeClientTools'>,
    hasClientTools: boolean
): GrokCandidate[] => {
    const searchCandidates = buildSearchCandidates({ ...base, includeClientTools: false });
    if (!hasClientTools) return searchCandidates;

    return [
        ...searchCandidates.map((candidate) => ({ ...candidate, includeClientTools: true })),
        { ...base, includeClientTools: false },
    ];
};

const UNSUPPORTED_FEATURE_PATTERNS = [
    'tool',
    'function',
    'schema',
    'x_search',
    'web_search',
    'code_interpreter',
    'reasoning',
    'max_turns',
    'parallel_tool_calls',
    'enable_image_understanding',
    'enable_video_understanding',
    'unsupported',
    'unknown parameter',
    'invalid parameter',
];

/** A 400 that names a request feature: worth retrying round 1 with the next candidate */
export const isUnsupportedFeatureError = (error: unknown): boolean => {
    if (httpStatusOfError(error) !== 400) return false;
    const message = errorTextOf(error).toLowerCase();
    return UNSUPPORTED_FEATURE_PATTERNS.some((pattern) => message.includes(pattern));
};

/** The answer to a function call naming a tool the request did not offer; it never runs */
const notOfferedResult = (name: string): ToolResult => ({
    content: `Unknown tool ${name}`,
    isError: true,
    images: [],
    record: null,
});

/**
 * Continuation messages for a `previous_response_id` round: one `tool-result`
 * (`function_call_output` on the wire) per function call in call order, plus a
 * user message carrying any tool-produced images when the model has vision.
 */
export const buildGrokContinuationMessages = (
    functionCalls: readonly ToolCall[],
    executedCalls: readonly ExecutedToolCall[],
    supportsImageInput: boolean,
    interjections: readonly UnifiedMessage[] = []
): ModelMessage[] => {
    const resultsByCall = new Map<ToolCall, ToolResult>(
        executedCalls.map(({ call, result }) => [call, result])
    );

    const messages: ModelMessage[] = [
        {
            role: 'tool',
            content: functionCalls.map((call) => ({
                type: 'tool-result' as const,
                toolCallId: call.id,
                toolName: call.name,
                output: {
                    type: 'text' as const,
                    value: toolResultText(resultsByCall.get(call) ?? notOfferedResult(call.name)),
                },
            })),
        },
    ];

    const trailingUserParts: Exclude<UserContent, string> = [];
    if (supportsImageInput) {
        const images = modelImagesOf(executedCalls);
        if (images.length > 0) {
            trailingUserParts.push(
                { type: 'text', text: modelImagesIntro(images) },
                ...images.map((image) => ({
                    type: 'image' as const,
                    image: image.data,
                    mediaType: image.mimeType,
                }))
            );
        }
    }
    if (interjections.length > 0) {
        trailingUserParts.push(...toAiSdkUserParts(interjections));
    }
    if (trailingUserParts.length > 0) {
        messages.push({
            role: 'user',
            content: trailingUserParts,
        });
    }

    return messages;
};
