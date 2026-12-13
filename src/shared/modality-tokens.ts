/**
 * Input tokens per modality (audit P2-13). Gemini reports how the prompt and
 * its cache hits split across TEXT / IMAGE / VIDEO / AUDIO / DOCUMENT
 * (`usageMetadata.promptTokensDetails`, `cacheTokensDetails`). The split is
 * only observed: it is stored with the reply_metrics row as JSON text and
 * priced nowhere. Lives in shared because both the usage normalizer (ai) and
 * the row reader (db) handle it.
 */
import { isJsonObject } from './json-object.js';

/** Token counts keyed by the modality name as the platform spells it (upper case on Gemini) */
export type ModalityTokenCounts = Readonly<Record<string, number>>;

/** A reply's input side per modality, summed over its rounds */
export interface InputModalityTokens {
    /** All input per modality, cache hits included; null when no round reported a breakdown */
    readonly prompt: ModalityTokenCounts | null;
    /** The cache-hit part per modality; null when no round reported a breakdown */
    readonly cached: ModalityTokenCounts | null;
}

/** Longer names are not modalities; a relay echoing garbage must not bloat the column */
const MAX_MODALITY_NAME_LENGTH = 32;

const isTokenCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isModalityName = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && value.length <= MAX_MODALITY_NAME_LENGTH;

/**
 * A `[{ modality, tokenCount }]` breakdown as counts per modality. The REST
 * API omits zero counts (proto3 JSON), so an entry without tokenCount is a
 * zero. Null when the value is not a list or no entry names a modality.
 */
export const modalityTokenCountsOf = (details: unknown): ModalityTokenCounts | null => {
    if (!Array.isArray(details)) return null;
    const counts: Record<string, number> = {};
    let reported = false;
    for (const entry of details) {
        if (!isJsonObject(entry) || !isModalityName(entry.modality)) continue;
        const tokenCount = entry.tokenCount === undefined ? 0 : entry.tokenCount;
        if (!isTokenCount(tokenCount)) continue;
        counts[entry.modality] = (counts[entry.modality] ?? 0) + tokenCount;
        reported = true;
    }
    return reported ? counts : null;
};

/** Two breakdowns added up; null only when neither was reported */
export const addModalityTokenCounts = (
    first: ModalityTokenCounts | null,
    second: ModalityTokenCounts | null
): ModalityTokenCounts | null => {
    if (first === null) return second;
    if (second === null) return first;
    const sum: Record<string, number> = { ...first };
    for (const [modality, count] of Object.entries(second)) {
        sum[modality] = (sum[modality] ?? 0) + count;
    }
    return sum;
};

/** The stored JSON text; NULL when neither side was reported */
export const serializeInputModalityTokens = (tokens: InputModalityTokens | null | undefined): string | null => {
    if (tokens === null || tokens === undefined) return null;
    if (tokens.prompt === null && tokens.cached === null) return null;
    return JSON.stringify(tokens);
};

/** A stored breakdown read back from `{ "TEXT": n, ... }`; null when it is not one */
const storedCountsOf = (value: unknown): ModalityTokenCounts | null => {
    if (!isJsonObject(value)) return null;
    const counts: Record<string, number> = {};
    let reported = false;
    for (const [modality, count] of Object.entries(value)) {
        if (!isModalityName(modality) || !isTokenCount(count)) continue;
        counts[modality] = count;
        reported = true;
    }
    return reported ? counts : null;
};

/** The column read back; null for NULL, malformed JSON, or a value with neither side */
export const parseInputModalityTokens = (value: unknown): InputModalityTokens | null => {
    if (typeof value !== 'string' || value === '') return null;
    try {
        const parsed: unknown = JSON.parse(value);
        if (!isJsonObject(parsed)) return null;
        const prompt = storedCountsOf(parsed.prompt);
        const cached = storedCountsOf(parsed.cached);
        return prompt === null && cached === null ? null : { prompt, cached };
    } catch {
        return null;
    }
};
