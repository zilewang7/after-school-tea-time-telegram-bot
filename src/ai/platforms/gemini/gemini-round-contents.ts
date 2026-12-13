/**
 * What a Gemini tool loop sends back after a round: the round's model turn
 * verbatim, then one user turn answering every function call it made.
 *
 * Parts are never merged or rewritten. Thought signatures ride on specific
 * parts, and every signature of the current turn's function calls must come
 * back (Vertex answers 400 otherwise), so each request repeats ALL earlier
 * tool rounds of the turn, not only the latest one.
 */
import type { Candidate, Content, FunctionCall, FunctionResponsePart, Part } from '@google/genai';
import { isGeminiDroppedPartNote, transformToGemini } from '../../message-transformer.js';
import type { ToolCall, ToolResult } from '../../tools/tool-types.js';
import type { UnifiedMessage } from '../../types.js';

export interface GeminiToolRound {
    /** The round's model turn exactly as streamed */
    readonly modelParts: readonly Part[];
    /** One functionResponse per function call of the round, in call order */
    readonly responseParts: readonly Part[];
    /** Optional sibling parts carrying interjected user messages on the same user turn */
    readonly interjectionParts?: readonly Part[];
    /** Plain-text interjection fallback used if a gateway rejects sibling parts with 400 */
    readonly interjectionFallbackText?: string;
    /**
     * How many parts at the end of the last functionResponse's `parts` are
     * interjected media the 400 downgrade put there; absent = none. A second
     * 400 strips exactly these, never the tool results' own media.
     */
    readonly interjectionMediaInResponse?: number;
}

/** The contents round 1 sent, followed by every tool round so far */
export const buildRoundContents = (
    firstRoundContents: readonly Content[],
    toolRounds: readonly GeminiToolRound[]
): Content[] => [
    ...firstRoundContents,
    ...toolRounds.flatMap((round): Content[] => [
        { role: 'model', parts: [...round.modelParts] },
        {
            role: 'user',
            parts: [...round.responseParts, ...(round.interjectionParts ?? [])],
        },
    ]),
];

/** Convert interjected unified messages to Gemini sibling parts for the tool-result user turn */
export const toGeminiInterjectionParts = (
    messages: readonly UnifiedMessage[],
    options?: { readonly skipStoredSignatures?: boolean }
): Part[] =>
    transformToGemini([...messages], options).flatMap((content) => content.parts);

/** Extract plain-text interjection summary for the 400 functionResponse.response.interjection fallback */
export const extractInterjectionFallbackText = (
    messages: readonly UnifiedMessage[]
): string =>
    messages
        .flatMap((message) =>
            message.content
                .filter((part) => part.type === 'text' && (part.text ?? '').trim().length > 0)
                .map((part) => (part.text ?? '').trim())
        )
        .join('\n')
        .trim();

/**
 * The MIME types Gemini documents for media inside `functionResponse.parts`
 * (multimodal function responses). The interjection 400 downgrade runs on a
 * gateway that already refused the plain request, so it keeps to this list:
 * voice, video, GIF and every gs:// file reference become a text placeholder.
 */
const FUNCTION_RESPONSE_MEDIA_MIME_TYPES: ReadonlySet<string> = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'application/pdf',
    'text/plain',
]);

/** `Audio/OGG; codecs=opus` → `audio/ogg`; '' when absent */
const bareMimeTypeOf = (mimeType: string | undefined): string =>
    (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

const mimeLabelOf = (mimeType: string | undefined): string => {
    const bare = bareMimeTypeOf(mimeType);
    return bare === '' ? 'unknown type' : bare;
};

/** The line response.interjection carries for a media part the downgrade could not attach */
const omittedMediaLineOf = (mimeType: string | undefined, isFileReference: boolean): string =>
    `[system] interjected media not attached (${mimeLabelOf(mimeType)}${isFileReference ? ', file reference' : ''}): ` +
    'a function response cannot carry it.';

/** The line response.interjection carries for a media part the second 400 removed */
const removedMediaLineOf = (mimeType: string | undefined): string =>
    `[system] interjected media removed (${mimeLabelOf(mimeType)}): the gateway rejected it inside a function response.`;

/** The non-empty texts joined by newlines */
const joinLines = (...texts: readonly string[]): string => texts.filter((text) => text.length > 0).join('\n');

export interface InterjectionMediaSplit {
    /** Inline media `functionResponse.parts` may carry, in order */
    readonly media: FunctionResponsePart[];
    /** One placeholder line per media part left out; '' when none was */
    readonly omittedNote: string;
}

/**
 * Splits the media of Gemini interjection parts for the 400 downgrade, when
 * sibling parts on the tool-result user turn were rejected: inline media of a
 * documented MIME type rides inside `functionResponse.parts` (text there is a
 * 400 too, so text parts are not media), and every other media part, a gs://
 * `fileData` included, becomes a placeholder line (audit P2-28).
 */
export const splitInterjectionMediaParts = (parts: readonly Part[] | undefined): InterjectionMediaSplit => {
    const media: FunctionResponsePart[] = [];
    const omittedLines: string[] = [];
    for (const part of parts ?? []) {
        if (part.inlineData !== undefined) {
            if (!FUNCTION_RESPONSE_MEDIA_MIME_TYPES.has(bareMimeTypeOf(part.inlineData.mimeType))) {
                omittedLines.push(omittedMediaLineOf(part.inlineData.mimeType, false));
                continue;
            }
            media.push({
                inlineData: {
                    ...(part.inlineData.mimeType === undefined ? {} : { mimeType: part.inlineData.mimeType }),
                    ...(part.inlineData.data === undefined ? {} : { data: part.inlineData.data }),
                    ...(part.inlineData.displayName === undefined
                        ? {}
                        : { displayName: part.inlineData.displayName }),
                },
            });
        } else if (part.fileData !== undefined) {
            omittedLines.push(omittedMediaLineOf(part.fileData.mimeType, true));
        } else if (part.text !== undefined && isGeminiDroppedPartNote(part.text)) {
            // The wire layer's stand-in for a part it could not send (P2-17); the
            // interjection's own text travels separately as the fallback text
            omittedLines.push(part.text);
        }
    }
    return { media, omittedNote: omittedLines.join('\n') };
};

/** The inline media of interjection parts that may ride inside `functionResponse.parts` */
export const extractInterjectionMediaParts = (parts: readonly Part[] | undefined): FunctionResponsePart[] =>
    splitInterjectionMediaParts(parts).media;

/** Index of the last functionResponse part; -1 when there is none */
const lastFunctionResponseIndexOf = (responseParts: readonly Part[]): number => {
    for (let index = responseParts.length - 1; index >= 0; index -= 1) {
        if (responseParts[index]?.functionResponse !== undefined) return index;
    }
    return -1;
};

/**
 * Attach plain-text interjection onto the last functionResponse's structured
 * `response` object and any interjected media (`inlineData` / `fileData`) onto
 * `functionResponse.parts` (never placing text inside `functionResponse.parts`,
 * which Vertex rejects with HTTP 400).
 */
export const withInterjectionInLastFunctionResponse = (
    responseParts: readonly Part[],
    interjectionText: string,
    interjectionMediaParts: readonly FunctionResponsePart[] = []
): Part[] => {
    if (interjectionText.length === 0 && interjectionMediaParts.length === 0) {
        return [...responseParts];
    }
    const lastFnIndex = lastFunctionResponseIndexOf(responseParts);
    if (lastFnIndex === -1) return [...responseParts];

    return responseParts.map((part, index) => {
        if (index !== lastFnIndex || part.functionResponse === undefined) return part;
        const existingResponse = part.functionResponse.response ?? {};
        const existingParts = part.functionResponse.parts ?? [];
        const mergedParts =
            interjectionMediaParts.length > 0
                ? [...existingParts, ...interjectionMediaParts]
                : existingParts;
        return {
            ...part,
            functionResponse: {
                ...part.functionResponse,
                response:
                    interjectionText.length > 0
                        ? { ...existingResponse, interjection: interjectionText }
                        : existingResponse,
                ...(mergedParts.length > 0 ? { parts: mergedParts } : {}),
            },
        };
    });
};

/**
 * The tool round with its interjection carried inside the last
 * functionResponse (the 400 downgrade): the text plus a placeholder line per
 * media part left out in `response.interjection`, the allowed media at the end
 * of its `parts`, counted so a second 400 can strip exactly those.
 */
export const toolRoundWithInlineInterjection = (
    modelParts: readonly Part[],
    rawResponseParts: readonly Part[],
    interjectionParts: readonly Part[] | undefined,
    interjectionText: string
): GeminiToolRound => {
    const { media, omittedNote } = splitInterjectionMediaParts(interjectionParts);
    const attachedMediaCount = lastFunctionResponseIndexOf(rawResponseParts) === -1 ? 0 : media.length;
    return {
        modelParts,
        responseParts: withInterjectionInLastFunctionResponse(
            rawResponseParts,
            joinLines(interjectionText, omittedNote),
            media
        ),
        ...(attachedMediaCount > 0 ? { interjectionMediaInResponse: attachedMediaCount } : {}),
    };
};

/**
 * The round with the interjected media of its last functionResponse taken out
 * and named in `response.interjection` instead (the second 400, audit P2-28).
 * The tool results' own media stay; a round without such media is returned
 * as it is.
 */
export const withoutInterjectionMediaInResponse = (round: GeminiToolRound): GeminiToolRound => {
    const mediaCount = round.interjectionMediaInResponse ?? 0;
    if (mediaCount === 0) return round;
    const { interjectionMediaInResponse: _stripped, ...roundWithoutCount } = round;
    const lastIndex = lastFunctionResponseIndexOf(round.responseParts);
    const target = round.responseParts[lastIndex]?.functionResponse;
    if (target === undefined) return roundWithoutCount;

    const mediaParts = target.parts ?? [];
    const keptCount = Math.max(0, mediaParts.length - mediaCount);
    const keptParts = mediaParts.slice(0, keptCount);
    const removedLines = mediaParts
        .slice(keptCount)
        .map((part) => removedMediaLineOf(part.inlineData?.mimeType ?? part.fileData?.mimeType));
    const response = target.response ?? {};
    const existingText = typeof response.interjection === 'string' ? response.interjection : '';
    const text = joinLines(existingText, ...removedLines);
    const { parts: _replaced, ...functionResponseWithoutParts } = target;
    return {
        ...roundWithoutCount,
        responseParts: round.responseParts.map((part, index) =>
            index !== lastIndex
                ? part
                : {
                      ...part,
                      functionResponse: {
                          ...functionResponseWithoutParts,
                          response: text.length > 0 ? { ...response, interjection: text } : response,
                          ...(keptParts.length > 0 ? { parts: keptParts } : {}),
                      },
                  }
        ),
    };
};

/** An empty id counts as none */
const providerIdOf = (functionCall: FunctionCall): string | undefined =>
    functionCall.id === undefined || functionCall.id === '' ? undefined : functionCall.id;

/**
 * The calls as the tool layer runs them. A call Gemini gave no id gets
 * `call_<round>_<index>`; that id never goes back to Gemini.
 */
export const toToolCalls = (
    functionCalls: readonly FunctionCall[],
    roundNumber: number
): ToolCall[] =>
    functionCalls.map((functionCall, index) => ({
        id: providerIdOf(functionCall) ?? `call_${roundNumber}_${index}`,
        name: functionCall.name ?? '',
        argumentsJson: JSON.stringify(functionCall.args ?? {}),
    }));

const notRunResult = (name: string): ToolResult => ({
    content: `Tool ${name} was not run`,
    isError: true,
    images: [],
    record: null,
});

/**
 * Rides next to `output` / `error` in every function response of the last
 * round that may call functions. Vertex does not enforce mode NONE in the
 * final round, so the model is told in the turn itself that it must answer.
 */
export const LAST_TOOL_ROUND_NOTICE =
    'No more tool calls are available for this reply; answer the user now with what you have.';

/**
 * The last round that may still call one tool: leave_handoff is the only one
 * left, so the model either answers now or hands the unfinished work over.
 */
export const LAST_TOOL_ROUND_HANDOFF_NOTICE =
    'No more tool calls are available for this reply except leave_handoff: answer the user now, ' +
    'or call leave_handoff to hand unfinished work to the next reply.';

export interface FunctionResponseOptions {
    /** The next request is the final round: each response carries LAST_TOOL_ROUND_NOTICE */
    readonly lastToolRound?: boolean;
    /** The next request is the hand-off round: leave_handoff is the only tool still available */
    readonly handoffOffered?: boolean;
}

/** The notice a response of the last tool round carries, if any */
const noticeOf = (options: FunctionResponseOptions): string | null => {
    if (options.lastToolRound === true) return LAST_TOOL_ROUND_NOTICE;
    if (options.handoffOffered === true) return LAST_TOOL_ROUND_HANDOFF_NOTICE;
    return null;
};

/**
 * `{ output }` for a result, `{ error }` for a failure, plus the notice on the
 * last tool round; the id only when Gemini gave one
 */
const toFunctionResponsePart = (
    functionCall: FunctionCall,
    result: ToolResult,
    notice: string | null
): Part => {
    const id = providerIdOf(functionCall);
    // FunctionResponse.parts takes inlineData/fileData only: captions ride
    // response.output (a text part there is rejected with 400, 2026-10-23).
    const images = result.modelImages ?? [];
    return {
        functionResponse: {
            ...(id === undefined ? {} : { id }),
            name: functionCall.name ?? '',
            response: {
                ...(result.isError ? { error: result.content } : { output: result.content }),
                ...(notice === null ? {} : { notice }),
            },
            ...(images.length === 0
                ? {}
                : {
                      parts: images.map((image) => ({
                          inlineData: {
                              mimeType: image.mimeType,
                              data: image.data.toString('base64'),
                          },
                      })),
                  }),
        },
    };
};

/**
 * One functionResponse per function call, in call order: `results[i]` answers
 * `functionCalls[i]`. The count always matches the calls (Vertex rejects a
 * mismatch), so a missing result is answered as not run.
 */
export const buildFunctionResponseParts = (
    functionCalls: readonly FunctionCall[],
    results: readonly ToolResult[],
    options: FunctionResponseOptions = {}
): Part[] => {
    const notice = noticeOf(options);
    return functionCalls.map((functionCall, index) =>
        toFunctionResponsePart(functionCall, results[index] ?? notRunResult(functionCall.name ?? ''), notice)
    );
};

/** What Gemini reads back for a call it made while function calling was off */
export const FUNCTION_CALLING_OFF_ERROR =
    'Not run: function calling is off for the rest of this reply; answer with what you already have.';

const functionCallingOffResult: ToolResult = {
    content: FUNCTION_CALLING_OFF_ERROR,
    isError: true,
    images: [],
    record: null,
};

/** Every call of a round answered as not run, because function calling is off (no notice) */
export const buildFunctionCallingOffParts = (functionCalls: readonly FunctionCall[]): Part[] =>
    buildFunctionResponseParts(
        functionCalls,
        functionCalls.map(() => functionCallingOffResult)
    );

/**
 * What a resumed reply's model reads back for a call of the interrupted round
 * that never started: it decides itself whether the call is still needed.
 */
export const INTERRUPTED_CALL_ERROR =
    'Not run: the reply was interrupted before this call; call it again if you still need it.';

export const interruptedCallResult: ToolResult = {
    content: INTERRUPTED_CALL_ERROR,
    isError: true,
    images: [],
    record: null,
};

/**
 * Follows the error of a call the stop landed in: the stop reached the tool
 * as an abort, but whatever it had started may already have happened. A
 * tool's own error may say exactly what happened (the SMS tool says the SMS
 * was not sent); that wins over the warning.
 */
export const STOPPED_DURING_CALL_NOTE =
    'The reply was stopped while this call ran. If the error above says what happened, go by it; ' +
    'otherwise the call may have taken effect anyway, so check before calling it again.';

/** The error result with STOPPED_DURING_CALL_NOTE after it */
export const withStoppedDuringCallNote = (result: ToolResult): ToolResult => ({
    ...result,
    content: `${result.content}\n\n${STOPPED_DURING_CALL_NOTE}`,
});

/** A relay bug can hand candidates over as an object keyed 'undefined' */
const isCandidateList = (
    candidates: readonly Candidate[] | undefined
): candidates is readonly Candidate[] => Array.isArray(candidates);

/**
 * The chunk with functionCall parts dropped from its first candidate (a plain
 * copy then, without the SDK class getters). The done chunk's parts are
 * stored as modelParts and replayed in later turns, where a function call
 * without its response would be rejected.
 */
export const withoutFunctionCallParts = (response: { readonly candidates?: readonly Candidate[] }): unknown => {
    const candidates = response.candidates;
    if (!isCandidateList(candidates)) return response;

    const [firstCandidate, ...otherCandidates] = candidates;
    const parts = firstCandidate?.content?.parts;
    if (!firstCandidate || !parts || !parts.some((part) => part.functionCall !== undefined)) {
        return response;
    }

    return {
        ...response,
        candidates: [
            {
                ...firstCandidate,
                content: {
                    ...firstCandidate.content,
                    parts: parts.filter((part) => part.functionCall === undefined),
                },
            },
            ...otherCandidates,
        ],
    };
};

/** Sentinel accepted by Vertex/Gemini to bypass foreign thought-signature validation */
export const SKIP_THOUGHT_SIGNATURE_SENTINEL = 'skip_thought_signature_validator';

/** Count trailing (model, user-with-functionResponse) tool-round pairs in contents */
export const countToolRoundsInContents = (contents: readonly Content[]): number => {
    let rounds = 0;
    let index = contents.length - 1;
    while (index >= 1) {
        const userTurn = contents[index];
        const modelTurn = contents[index - 1];
        const hasFunctionResponse =
            userTurn?.role === 'user' &&
            (userTurn.parts ?? []).some((part) => part.functionResponse !== undefined);
        if (!hasFunctionResponse || modelTurn?.role !== 'model') break;
        rounds += 1;
        index -= 2;
    }
    return rounds;
};

const rewriteContentSignatures = (content: Content): Content => {
    const parts = content.parts;
    if (parts === undefined || parts.length === 0) return content;
    let changed = false;
    const rewrittenParts = parts.map((part): Part => {
        if (part.thoughtSignature === undefined || part.thoughtSignature === SKIP_THOUGHT_SIGNATURE_SENTINEL) {
            return part;
        }
        changed = true;
        return { ...part, thoughtSignature: SKIP_THOUGHT_SIGNATURE_SENTINEL };
    });
    return changed ? { ...content, parts: rewrittenParts } : content;
};

/**
 * Rewrite `thoughtSignature` to `SKIP_THOUGHT_SIGNATURE_SENTINEL` on
 * `firstRoundContents` and the first `foreignRoundCount` completed tool rounds
 * (produced by another backend before a fallback switch), while keeping intact
 * the signatures produced by the current backend in later rounds.
 */
export const rewriteForeignThoughtSignatures = (
    contents: readonly Content[],
    foreignRoundCount: number,
    totalToolRoundCount?: number
): Content[] => {
    const totalRounds = totalToolRoundCount ?? countToolRoundsInContents(contents);
    const boundedForeign = Math.max(0, Math.min(foreignRoundCount, totalRounds));
    const ownRounds = Math.max(0, totalRounds - boundedForeign);
    const cutoff = Math.max(0, contents.length - ownRounds * 2);
    return contents.map((content, index) => (index < cutoff ? rewriteContentSignatures(content) : content));
};
