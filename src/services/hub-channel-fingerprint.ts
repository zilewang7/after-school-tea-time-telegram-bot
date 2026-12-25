export interface ParsedHubJwt {
    readonly ok: true;
    readonly token: string;
    readonly expMs: number;
    readonly userId: number | null;
}

export interface InvalidHubJwt {
    readonly ok: false;
    readonly reason: string;
}

export type HubJwtParseResult = ParsedHubJwt | InvalidHubJwt;

export interface ChannelProbeMetrics {
    readonly status: number;
    readonly latencyMs: number;
    readonly promptTokens: number | null;
    readonly thoughtsTokens: number | null;
    readonly thoughtLen: number;
    readonly answer: string;
    readonly errorSummary: string | null;
    readonly responseModel?: string | null;
}

export interface FingerprintEvalOptions {
    readonly expectedModelId?: string;
    readonly observedResponseModels?: readonly string[];
}

export interface ChannelDualProbe {
    readonly creative: ChannelProbeMetrics;
    readonly reasoning: ChannelProbeMetrics;
}

export interface FingerprintVerdict {
    readonly passed: boolean;
    readonly reasons: readonly string[];
}

export interface ChannelAuditEntry {
    readonly channelId: number;
    readonly name: string;
    readonly type: string;
    readonly priceMultiplier: number | null;
    readonly skippedReason: string | null;
    readonly verdict: FingerprintVerdict;
    readonly creativeLatencyMs: number | null;
    readonly thoughtsTokens: number | null;
    readonly thoughtLen: number;
}

export interface ExcludeReconcileResult {
    readonly nextExcludes: readonly number[];
    readonly added: readonly number[];
    readonly removed: readonly number[];
    readonly keptAllExcludedGuard: boolean;
}

export const FINGERPRINT_CREATIVE_PROMPT =
    'Write one vivid sentence about a lighthouse in winter. Output only the sentence.';

export const FINGERPRINT_REASONING_PROMPT =
    'A bat and a ball cost $1.10 in total. The bat costs $1.00 more than the ball. How much does the ball cost? Output only the final price.';

const MIN_CREATIVE_THOUGHTS_TOKENS = 50;
const MIN_CREATIVE_WORDS = 8;
const MIN_CREATIVE_PROMPT_TOKENS = 25;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseHubJwt = (rawToken: string): HubJwtParseResult => {
    const token = rawToken.trim().replace(/^Bearer\s+/i, '');
    const parts = token.split('.');
    const payloadPart = parts[1];
    if (parts.length !== 3 || !payloadPart || parts.some((part) => part.length === 0)) {
        return { ok: false, reason: 'Token 格式无效（不是标准三段 JWT）' };
    }
    try {
        const decoded = Buffer.from(payloadPart, 'base64url').toString('utf8');
        const payload: unknown = JSON.parse(decoded);
        if (!isRecord(payload)) {
            return { ok: false, reason: 'JWT payload 不是合法 JSON 对象' };
        }
        const exp = payload.exp;
        if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) {
            return { ok: false, reason: 'JWT 缺少合法 exp 字段' };
        }
        const userId = typeof payload.user_id === 'number' && Number.isFinite(payload.user_id)
            ? payload.user_id
            : null;
        return { ok: true, token, expMs: exp * 1000, userId };
    } catch {
        return { ok: false, reason: 'JWT payload 解码失败' };
    }
};

const countWords = (text: string): number =>
    text.trim().split(/\s+/).filter((word) => word.length > 0).length;

const hasExpectedReasoningAnswer = (text: string): boolean => {
    const normalized = text.toLowerCase();
    return normalized.includes('0.05') || /\b5\s*cents?\b/.test(normalized);
};

const normalizeModelName = (raw: string): string =>
    raw.trim().toLowerCase().replace(/^models\//, '');

const isResponseModelMismatch = (expectedModelId: string, observedModel: string): boolean => {
    const expected = normalizeModelName(expectedModelId);
    const observed = normalizeModelName(observedModel);
    if (!expected || !observed) return false;
    return observed !== expected && !observed.startsWith(`${expected}-`);
};

export const evaluateChannelFingerprint = (
    probe: ChannelDualProbe,
    options?: FingerprintEvalOptions
): FingerprintVerdict => {
    const reasons: string[] = [];
    const { creative, reasoning } = probe;

    if (creative.status !== 200) {
        reasons.push(`creative HTTP ${creative.status}${creative.errorSummary ? ` (${creative.errorSummary})` : ''}`);
    }
    if (reasoning.status !== 200) {
        reasons.push(`reasoning HTTP ${reasoning.status}${reasoning.errorSummary ? ` (${reasoning.errorSummary})` : ''}`);
    }
    if (reasons.length > 0) {
        return { passed: false, reasons };
    }

    if (options?.expectedModelId) {
        const observedSet = new Set<string>();
        for (const m of [creative.responseModel, reasoning.responseModel, ...(options.observedResponseModels ?? [])]) {
            if (typeof m === 'string' && m.trim().length > 0) {
                observedSet.add(m.trim());
            }
        }
        const mismatched = [...observedSet].filter((m) => isResponseModelMismatch(options.expectedModelId!, m));
        if (mismatched.length > 0) {
            reasons.push(`响应模型不符 (${mismatched.join(', ')} != ${options.expectedModelId})`);
        }
    }

    if (countWords(creative.answer) < MIN_CREATIVE_WORDS) {
        reasons.push(`creative 文本过短 (${countWords(creative.answer)} words)`);
    }
    if (!hasExpectedReasoningAnswer(reasoning.answer)) {
        reasons.push(`reasoning 答案错误 (${reasoning.answer.slice(0, 40)})`);
    }

    const thoughts = creative.thoughtsTokens ?? 0;
    if (thoughts < MIN_CREATIVE_THOUGHTS_TOKENS) {
        reasons.push(`思考量不足 (thoughtsTokens=${creative.thoughtsTokens ?? 'null'})`);
    }
    if (creative.thoughtLen <= 0) {
        reasons.push('CoT 思考正文缺失 (thoughtLen=0)');
    }

    if (creative.promptTokens !== null && creative.promptTokens < MIN_CREATIVE_PROMPT_TOKENS) {
        reasons.push(`promptTokens 异常偏低 (${creative.promptTokens})`);
    }

    return { passed: reasons.length === 0, reasons };
};

export const reconcileExcludeChannelIds = (
    currentExcludes: readonly number[],
    evaluations: readonly ChannelAuditEntry[]
): ExcludeReconcileResult => {
    const testedIds = new Set<number>();
    const passedIds = new Set<number>();
    const failedIds = new Set<number>();

    for (const entry of evaluations) {
        if (entry.skippedReason !== null) continue;
        testedIds.add(entry.channelId);
        if (entry.verdict.passed) {
            passedIds.add(entry.channelId);
        } else {
            failedIds.add(entry.channelId);
        }
    }

    if (passedIds.size === 0) {
        return {
            nextExcludes: [...currentExcludes],
            added: [],
            removed: [],
            keptAllExcludedGuard: testedIds.size > 0,
        };
    }

    const currentSet = new Set(currentExcludes);
    const nextSet = new Set<number>();
    const added: number[] = [];
    const removed: number[] = [];

    for (const cid of currentExcludes) {
        if (passedIds.has(cid)) {
            removed.push(cid);
        } else {
            nextSet.add(cid);
        }
    }

    for (const cid of failedIds) {
        if (!currentSet.has(cid)) {
            added.push(cid);
        }
        nextSet.add(cid);
    }

    return {
        nextExcludes: [...nextSet],
        added,
        removed,
        keptAllExcludedGuard: false,
    };
};
