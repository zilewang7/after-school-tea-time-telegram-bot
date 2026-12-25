import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Api } from 'grammy';
import { onVertexFallback, type VertexFallbackEvent } from '../ai/platforms/gemini/gemini-fallback-events.js';
import {
    getHubAuditAdminUrl,
    getHubAuditAlertCooldownMs,
    getHubAuditAlertThreshold,
    getHubAuditAlertWindowMs,
    getHubAuditIntervalMs,
    getHubAuditModelId,
    getHubAuditProjectId,
    getHubAuditStatePath,
    getHubAuditTargetApiKeyId,
} from '../config/hub-audit.js';
import { getOwnerUserId } from '../config/owner.js';
import {
    evaluateChannelFingerprint,
    FINGERPRINT_CREATIVE_PROMPT,
    FINGERPRINT_REASONING_PROMPT,
    parseHubJwt,
    reconcileExcludeChannelIds,
    type ChannelAuditEntry,
    type ChannelProbeMetrics,
} from './hub-channel-fingerprint.js';

export interface HubAuditState {
    readonly token: string | null;
    readonly expMs: number | null;
    readonly userId: number | null;
    readonly updatedAtMs: number | null;
    readonly lastScanAtMs: number | null;
    readonly lastScanSummary: string | null;
    readonly lastAlertAtMs: number | null;
    readonly recentFallbackTimestamps: readonly number[];
}

export interface HubAuditRunReport {
    readonly ok: boolean;
    readonly dryRun: boolean;
    readonly modelId: string;
    readonly targetApiKeyId: number;
    readonly skippedReason: string | null;
    readonly entries: readonly ChannelAuditEntry[];
    readonly addedExcludes: readonly number[];
    readonly removedExcludes: readonly number[];
    readonly keptAllExcludedGuard: boolean;
    readonly applied: boolean;
    readonly walletBalanceUsd: number | null;
}

export interface HubAuditStatus {
    readonly hasToken: boolean;
    readonly tokenValid: boolean;
    readonly expMs: number | null;
    readonly remainingMs: number;
    readonly targetApiKeyId: number;
    readonly modelId: string;
    readonly lastScanAtMs: number | null;
    readonly lastScanSummary: string | null;
    readonly recentFallbackCount: number;
}

export interface HubTokenUpdateResult {
    readonly ok: true;
    readonly expMs: number;
    readonly walletBalanceUsd: number | null;
}

export interface HubTokenUpdateError {
    readonly ok: false;
    readonly reason: string;
}

export interface HubAuditDeps {
    readonly fetchImpl?: typeof fetch;
    readonly now?: () => number;
    readonly statePath?: string;
    readonly adminUrl?: string;
    readonly projectId?: string;
    readonly targetApiKeyId?: number;
    readonly modelId?: string;
    readonly probeTimeoutMs?: number;
    readonly alertThreshold?: number;
    readonly alertWindowMs?: number;
    readonly alertCooldownMs?: number;
    readonly ownerUserId?: () => number | null;
}

interface MarketplaceCandidate {
    readonly channelId: number;
    readonly name: string;
    readonly type: string;
    readonly priceMultiplier: number | null;
    readonly promptDetectionRemark: boolean;
}

interface TargetKeyProfileSnapshot {
    readonly mode: string;
    readonly selectionPolicy: string;
    readonly maxPriceMultiplier: number;
    readonly onlyOfficial: boolean;
    readonly excludeChannelIDs: readonly number[];
}

const DEFAULT_PROBE_TIMEOUT_MS = 18_000;
const MIN_TOKEN_TTL_FOR_SCAN_MS = 2 * 60 * 1000;
const EMPTY_STATE: HubAuditState = {
    token: null,
    expMs: null,
    userId: null,
    updatedAtMs: null,
    lastScanAtMs: null,
    lastScanSummary: null,
    lastAlertAtMs: null,
    recentFallbackTimestamps: [],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const readString = (obj: Record<string, unknown>, key: string): string | null => {
    const val = obj[key];
    return typeof val === 'string' ? val : null;
};

const readNumber = (obj: Record<string, unknown>, key: string): number | null => {
    const val = obj[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
};

const readBoolean = (obj: Record<string, unknown>, key: string): boolean | null => {
    const val = obj[key];
    return typeof val === 'boolean' ? val : null;
};

const readNumberArray = (obj: Record<string, unknown>, key: string): number[] => {
    const val = obj[key];
    if (!Array.isArray(val)) return [];
    const out: number[] = [];
    for (const item of val) {
        if (typeof item === 'number' && Number.isFinite(item)) out.push(item);
    }
    return out;
};

const parseTrailingNumericId = (gid: string): number | null => {
    const last = gid.split('/').pop();
    if (!last || !/^\d+$/.test(last)) return null;
    const parsed = Number(last);
    return Number.isSafeInteger(parsed) ? parsed : null;
};

const resolveStatePath = (deps?: HubAuditDeps): string => deps?.statePath ?? getHubAuditStatePath();
const resolveAdminUrl = (deps?: HubAuditDeps): string => (deps?.adminUrl ?? getHubAuditAdminUrl()).replace(/\/+$/, '');
const resolveProjectId = (deps?: HubAuditDeps): string => deps?.projectId ?? getHubAuditProjectId();
const resolveTargetKeyId = (deps?: HubAuditDeps): number => deps?.targetApiKeyId ?? getHubAuditTargetApiKeyId();
const resolveModelId = (deps?: HubAuditDeps): string => deps?.modelId ?? getHubAuditModelId();
const resolveNow = (deps?: HubAuditDeps): number => (deps?.now ? deps.now() : Date.now());
const resolveFetch = (deps?: HubAuditDeps): typeof fetch => deps?.fetchImpl ?? fetch;

export const loadHubAuditState = (deps?: HubAuditDeps): HubAuditState => {
    const path = resolveStatePath(deps);
    if (!existsSync(path)) return EMPTY_STATE;
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (!isRecord(parsed)) return EMPTY_STATE;
        return {
            token: readString(parsed, 'token'),
            expMs: readNumber(parsed, 'expMs'),
            userId: readNumber(parsed, 'userId'),
            updatedAtMs: readNumber(parsed, 'updatedAtMs'),
            lastScanAtMs: readNumber(parsed, 'lastScanAtMs'),
            lastScanSummary: readString(parsed, 'lastScanSummary'),
            lastAlertAtMs: readNumber(parsed, 'lastAlertAtMs'),
            recentFallbackTimestamps: readNumberArray(parsed, 'recentFallbackTimestamps'),
        };
    } catch {
        return EMPTY_STATE;
    }
};

export const saveHubAuditState = (state: HubAuditState, deps?: HubAuditDeps): void => {
    const path = resolveStatePath(deps);
    mkdirSync(dirname(path), { recursive: true });
    const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    try {
        chmodSync(tmpPath, 0o600);
    } catch {
        // Best-effort permission hardening on filesystems that support chmod
    }
    renameSync(tmpPath, path);
};

interface GqlResponse {
    readonly ok: boolean;
    readonly status: number;
    readonly data: Record<string, unknown> | null;
    readonly errorMessage: string | null;
}

const callHubGraphQL = async (
    token: string,
    query: string,
    variables: Record<string, unknown>,
    deps?: HubAuditDeps
): Promise<GqlResponse> => {
    const url = `${resolveAdminUrl(deps)}/admin/graphql`;
    const fetchFn = resolveFetch(deps);
    try {
        const res = await fetchFn(url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'X-Project-ID': resolveProjectId(deps),
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ query, variables }),
            signal: AbortSignal.timeout(15_000),
        });
        const text = await res.text();
        let parsed: unknown = null;
        try {
            parsed = JSON.parse(text);
        } catch {
            return { ok: false, status: res.status, data: null, errorMessage: `HTTP ${res.status}: ${text.slice(0, 120)}` };
        }
        if (!isRecord(parsed)) {
            return { ok: false, status: res.status, data: null, errorMessage: `HTTP ${res.status}: invalid JSON` };
        }
        const errors = parsed.errors;
        if (Array.isArray(errors) && errors.length > 0 && isRecord(errors[0])) {
            const msg = readString(errors[0], 'message') ?? 'GraphQL error';
            return { ok: false, status: res.status, data: null, errorMessage: msg };
        }
        const data = isRecord(parsed.data) ? parsed.data : null;
        if (!res.ok || data === null) {
            return { ok: false, status: res.status, data: null, errorMessage: `HTTP ${res.status}` };
        }
        return { ok: true, status: res.status, data, errorMessage: null };
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { ok: false, status: 0, data: null, errorMessage: msg };
    }
};

const fetchWalletBalance = async (token: string, deps?: HubAuditDeps): Promise<{ ok: boolean; balance: number | null; error: string | null }> => {
    const res = await callHubGraphQL(token, `{ myWallet { availableBalance } }`, {}, deps);
    if (!res.ok || !res.data) {
        return { ok: false, balance: null, error: res.errorMessage ?? `HTTP ${res.status}` };
    }
    const wallet = res.data.myWallet;
    if (!isRecord(wallet)) {
        return { ok: false, balance: null, error: 'myWallet 返回为空' };
    }
    return { ok: true, balance: readNumber(wallet, 'availableBalance'), error: null };
};

export const setHubAccessToken = async (
    rawToken: string,
    deps?: HubAuditDeps
): Promise<HubTokenUpdateResult | HubTokenUpdateError> => {
    const parsed = parseHubJwt(rawToken);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    const nowMs = resolveNow(deps);
    if (parsed.expMs <= nowMs) {
        return { ok: false, reason: '该 Token 已经过期，请复制最新登录的 axonhub_access_token' };
    }
    const wallet = await fetchWalletBalance(parsed.token, deps);
    if (!wallet.ok) {
        return { ok: false, reason: `Token 校验失败：${wallet.error ?? '未知错误'}` };
    }
    const prev = loadHubAuditState(deps);
    saveHubAuditState(
        {
            ...prev,
            token: parsed.token,
            expMs: parsed.expMs,
            userId: parsed.userId,
            updatedAtMs: nowMs,
            recentFallbackTimestamps: [],
        },
        deps
    );
    return { ok: true, expMs: parsed.expMs, walletBalanceUsd: wallet.balance };
};

export const getHubAuditStatus = (deps?: HubAuditDeps): HubAuditStatus => {
    const state = loadHubAuditState(deps);
    const nowMs = resolveNow(deps);
    const windowMs = deps?.alertWindowMs ?? getHubAuditAlertWindowMs();
    const recentCount = state.recentFallbackTimestamps.filter((ts) => nowMs - ts <= windowMs).length;
    const remainingMs = state.expMs !== null ? Math.max(0, state.expMs - nowMs) : 0;
    return {
        hasToken: state.token !== null,
        tokenValid: state.token !== null && remainingMs > 0,
        expMs: state.expMs,
        remainingMs,
        targetApiKeyId: resolveTargetKeyId(deps),
        modelId: resolveModelId(deps),
        lastScanAtMs: state.lastScanAtMs,
        lastScanSummary: state.lastScanSummary,
        recentFallbackCount: recentCount,
    };
};

const fetchTargetKeyProfile = async (
    token: string,
    targetKeyId: number,
    deps?: HubAuditDeps
): Promise<TargetKeyProfileSnapshot | null> => {
    const query = `query($id: ID!) {
        apiKeys(first: 1, where: { id: $id }) {
            edges {
                node {
                    id
                    profiles {
                        activeProfile
                        profiles {
                            name
                            channelBindingMode
                            dynamicChannelStrategy {
                                mode selectionPolicy maxPriceMultiplier onlyOfficial excludeChannelIDs
                            }
                        }
                    }
                }
            }
        }
    }`;
    const res = await callHubGraphQL(token, query, { id: `gid://axonhub/APIKey/${targetKeyId}` }, deps);
    if (!res.ok || !res.data || !isRecord(res.data.apiKeys)) return null;
    const edges = res.data.apiKeys.edges;
    if (!Array.isArray(edges) || edges.length === 0 || !isRecord(edges[0])) return null;
    const node = edges[0].node;
    if (!isRecord(node) || !isRecord(node.profiles)) return null;
    const profiles = node.profiles.profiles;
    if (!Array.isArray(profiles) || profiles.length === 0 || !isRecord(profiles[0])) return null;
    const strat = profiles[0].dynamicChannelStrategy;
    if (!isRecord(strat)) return null;
    return {
        mode: readString(strat, 'mode') ?? 'price_first',
        selectionPolicy: readString(strat, 'selectionPolicy') ?? 'ranked',
        maxPriceMultiplier: readNumber(strat, 'maxPriceMultiplier') ?? 1,
        onlyOfficial: readBoolean(strat, 'onlyOfficial') ?? false,
        excludeChannelIDs: readNumberArray(strat, 'excludeChannelIDs'),
    };
};

const fetchMarketplaceCandidates = async (
    token: string,
    modelId: string,
    deps?: HubAuditDeps
): Promise<MarketplaceCandidate[]> => {
    const query = `query($id: String!) {
        marketplaceModel(modelID: $id) {
            providers {
                channel {
                    id name type status remark
                    channelModelPrices {
                        modelID
                        price { items { itemCode multiplier } }
                    }
                }
            }
        }
    }`;
    const res = await callHubGraphQL(token, query, { id: modelId }, deps);
    if (!res.ok || !res.data || !isRecord(res.data.marketplaceModel)) return [];
    const providers = res.data.marketplaceModel.providers;
    if (!Array.isArray(providers)) return [];

    const out: MarketplaceCandidate[] = [];
    for (const provider of providers) {
        if (!isRecord(provider) || !isRecord(provider.channel)) continue;
        const ch = provider.channel;
        if (readString(ch, 'status') !== 'enabled') continue;
        const gid = readString(ch, 'id');
        if (!gid) continue;
        const channelId = parseTrailingNumericId(gid);
        if (channelId === null) continue;
        const name = readString(ch, 'name') ?? `#${channelId}`;
        const type = readString(ch, 'type') ?? 'unknown';
        const remark = readString(ch, 'remark') ?? '';

        let priceMultiplier: number | null = null;
        const modelPrices = ch.channelModelPrices;
        if (Array.isArray(modelPrices)) {
            for (const entry of modelPrices) {
                if (!isRecord(entry) || readString(entry, 'modelID') !== modelId) continue;
                if (!isRecord(entry.price) || !Array.isArray(entry.price.items)) continue;
                for (const item of entry.price.items) {
                    if (!isRecord(item) || readString(item, 'itemCode') !== 'prompt_tokens') continue;
                    priceMultiplier = readNumber(item, 'multiplier');
                }
            }
        }
        const promptDetectionRemark = /提示词检测/.test(`${name} ${remark}`);
        out.push({ channelId, name, type, priceMultiplier, promptDetectionRemark });
    }
    return out;
};

const probeGeminiEndpoint = async (
    apiKey: string,
    modelId: string,
    prompt: string,
    withToolDecl: boolean,
    deps?: HubAuditDeps
): Promise<ChannelProbeMetrics> => {
    const url = `${resolveAdminUrl(deps)}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    const body: Record<string, unknown> = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
            temperature: 0,
            thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
        },
    };
    if (withToolDecl) {
        body.tools = [{
            functionDeclarations: [{
                name: 'get_time',
                description: 'Get current server time',
                parametersJsonSchema: { type: 'object', properties: {} },
            }],
        }];
    }
    const fetchFn = resolveFetch(deps);
    const timeoutMs = deps?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const t0 = resolveNow(deps);
    try {
        const res = await fetchFn(url, {
            method: 'POST',
            headers: {
                'x-goog-api-key': apiKey,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        const latencyMs = Math.max(0, resolveNow(deps) - t0);
        let parsed: unknown = null;
        try {
            parsed = JSON.parse(text);
        } catch {
            return {
                status: res.status,
                latencyMs,
                promptTokens: null,
                thoughtsTokens: null,
                thoughtLen: 0,
                answer: '',
                errorSummary: text.slice(0, 80),
            };
        }
        if (!res.ok || !isRecord(parsed)) {
            const errObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
            const errMsg = (errObj ? readString(errObj, 'message') : null) ?? text.slice(0, 80);
            return {
                status: res.status,
                latencyMs,
                promptTokens: null,
                thoughtsTokens: null,
                thoughtLen: 0,
                answer: '',
                errorSummary: errMsg,
            };
        }

        let thoughtLen = 0;
        const answerChunks: string[] = [];
        const candidates = parsed.candidates;
        if (Array.isArray(candidates) && candidates.length > 0 && isRecord(candidates[0])) {
            const content = candidates[0].content;
            if (isRecord(content) && Array.isArray(content.parts)) {
                for (const part of content.parts) {
                    if (!isRecord(part)) continue;
                    const partText = readString(part, 'text');
                    if (!partText) continue;
                    if (readBoolean(part, 'thought') === true) {
                        thoughtLen += partText.length;
                    } else {
                        answerChunks.push(partText);
                    }
                }
            }
        }
        const usage = isRecord(parsed.usageMetadata) ? parsed.usageMetadata : null;
        return {
            status: res.status,
            latencyMs,
            promptTokens: usage ? readNumber(usage, 'promptTokenCount') : null,
            thoughtsTokens: usage ? readNumber(usage, 'thoughtsTokenCount') : null,
            thoughtLen,
            answer: answerChunks.join('').trim(),
            errorSummary: null,
            responseModel: readString(parsed, 'modelVersion'),
        };
    } catch (error) {
        const latencyMs = Math.max(0, resolveNow(deps) - t0);
        const msg = error instanceof Error ? error.message : String(error);
        return {
            status: 0,
            latencyMs,
            promptTokens: null,
            thoughtsTokens: null,
            thoughtLen: 0,
            answer: '',
            errorSummary: msg.slice(0, 80),
        };
    }
};

const fetchObservedResponseModelsByChannel = async (
    token: string,
    tempKeyId: string,
    deps?: HubAuditDeps
): Promise<Map<number, string[]>> => {
    const out = new Map<number, string[]>();
    const query = `query($akId: ID!) {
        requests(first: 50, where: { apiKeyID: $akId }, orderBy: { field: CREATED_AT, direction: DESC }) {
            edges {
                node {
                    channel { id }
                    executions {
                        edges {
                            node {
                                responseModel { returnedModel }
                            }
                        }
                    }
                }
            }
        }
    }`;
    const res = await callHubGraphQL(token, query, { akId: tempKeyId }, deps);
    if (!res.ok || !res.data || !isRecord(res.data.requests)) return out;
    const edges = res.data.requests.edges;
    if (!Array.isArray(edges)) return out;
    for (const edge of edges) {
        if (!isRecord(edge) || !isRecord(edge.node)) continue;
        const ch = edge.node.channel;
        if (!isRecord(ch)) continue;
        const chGid = readString(ch, 'id');
        if (!chGid) continue;
        const channelId = parseTrailingNumericId(chGid);
        if (channelId === null) continue;
        const execConn = edge.node.executions;
        if (!isRecord(execConn) || !Array.isArray(execConn.edges)) continue;
        for (const exEdge of execConn.edges) {
            if (!isRecord(exEdge) || !isRecord(exEdge.node)) continue;
            const rm = exEdge.node.responseModel;
            if (!isRecord(rm)) continue;
            const returnedModel = readString(rm, 'returnedModel');
            if (!returnedModel) continue;
            const list = out.get(channelId) ?? [];
            if (!list.includes(returnedModel)) {
                list.push(returnedModel);
                out.set(channelId, list);
            }
        }
    }
    return out;
};

const archiveTempApiKey = async (
    token: string,
    tempKeyId: string,
    deps?: HubAuditDeps
): Promise<void> => {
    const mutation = `mutation($id: ID!) { updateAPIKeyStatus(id: $id, status: archived) { id status } }`;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        const res = await callHubGraphQL(token, mutation, { id: tempKeyId }, deps);
        if (res.ok) return;
        if (attempt === 1) {
            await new Promise((resolve) => setTimeout(resolve, 500));
        } else {
            console.warn(`[hub-audit] failed to archive temp key ${tempKeyId}: ${res.errorMessage ?? `HTTP ${res.status}`}`);
        }
    }
};

let activeAuditPromise: Promise<HubAuditRunReport> | null = null;

export const runHubChannelAudit = async (
    options?: { readonly dryRun?: boolean },
    deps?: HubAuditDeps
): Promise<HubAuditRunReport> => {
    if (activeAuditPromise !== null && deps === undefined) {
        return activeAuditPromise;
    }
    const promise = executeHubChannelAudit(options?.dryRun === true, deps);
    if (deps === undefined) {
        activeAuditPromise = promise;
        try {
            return await promise;
        } finally {
            activeAuditPromise = null;
        }
    }
    return promise;
};

const executeHubChannelAudit = async (dryRun: boolean, deps?: HubAuditDeps): Promise<HubAuditRunReport> => {
    const state = loadHubAuditState(deps);
    const nowMs = resolveNow(deps);
    const modelId = resolveModelId(deps);
    const targetApiKeyId = resolveTargetKeyId(deps);

    if (!state.token || state.expMs === null || state.expMs - nowMs < MIN_TOKEN_TTL_FOR_SCAN_MS) {
        return {
            ok: false,
            dryRun,
            modelId,
            targetApiKeyId,
            skippedReason: 'token 缺失或即将过期，请私聊发送 /hubtoken <jwt> 更新',
            entries: [],
            addedExcludes: [],
            removedExcludes: [],
            keptAllExcludedGuard: false,
            applied: false,
            walletBalanceUsd: null,
        };
    }

    const token = state.token;
    const wallet = await fetchWalletBalance(token, deps);
    if (!wallet.ok) {
        return {
            ok: false,
            dryRun,
            modelId,
            targetApiKeyId,
            skippedReason: `Hub 鉴权失败（${wallet.error ?? '401'}），请发送新 /hubtoken`,
            entries: [],
            addedExcludes: [],
            removedExcludes: [],
            keptAllExcludedGuard: false,
            applied: false,
            walletBalanceUsd: null,
        };
    }

    const profile = await fetchTargetKeyProfile(token, targetApiKeyId, deps);
    if (!profile) {
        return {
            ok: false,
            dryRun,
            modelId,
            targetApiKeyId,
            skippedReason: `无法读取 APIKey/${targetApiKeyId} 配置`,
            entries: [],
            addedExcludes: [],
            removedExcludes: [],
            keptAllExcludedGuard: false,
            applied: false,
            walletBalanceUsd: wallet.balance,
        };
    }

    const candidates = await fetchMarketplaceCandidates(token, modelId, deps);
    const entries: ChannelAuditEntry[] = [];
    const probeQueue: MarketplaceCandidate[] = [];

    for (const candidate of candidates) {
        if (candidate.priceMultiplier === null) {
            entries.push({
                channelId: candidate.channelId,
                name: candidate.name,
                type: candidate.type,
                priceMultiplier: null,
                skippedReason: '未配置模型价格',
                verdict: { passed: false, reasons: ['未配置模型价格'] },
                creativeLatencyMs: null,
                thoughtsTokens: null,
                thoughtLen: 0,
            });
            continue;
        }
        if (candidate.priceMultiplier > profile.maxPriceMultiplier) {
            entries.push({
                channelId: candidate.channelId,
                name: candidate.name,
                type: candidate.type,
                priceMultiplier: candidate.priceMultiplier,
                skippedReason: `倍率 ${candidate.priceMultiplier}x > 上限 ${profile.maxPriceMultiplier}x`,
                verdict: { passed: false, reasons: ['超出倍率上限'] },
                creativeLatencyMs: null,
                thoughtsTokens: null,
                thoughtLen: 0,
            });
            continue;
        }
        if (candidate.promptDetectionRemark) {
            entries.push({
                channelId: candidate.channelId,
                name: candidate.name,
                type: candidate.type,
                priceMultiplier: candidate.priceMultiplier,
                skippedReason: '备注含提示词检测',
                verdict: { passed: false, reasons: ['备注含提示词检测'] },
                creativeLatencyMs: null,
                thoughtsTokens: null,
                thoughtLen: 0,
            });
            continue;
        }
        probeQueue.push(candidate);
    }

    if (probeQueue.length > 0) {
        const tempKeyName = `k-on-bot-fp-${nowMs}`;
        const created = await callHubGraphQL(
            token,
            `mutation($name: String!, $projectID: ID!) {
                createAPIKey(input: { name: $name, type: user, projectID: $projectID }) { id key }
            }`,
            { name: tempKeyName, projectID: resolveProjectId(deps) },
            deps
        );
        const createdKeyObj = created.ok && created.data && isRecord(created.data.createAPIKey)
            ? created.data.createAPIKey
            : null;
        const tempKeyId = createdKeyObj ? readString(createdKeyObj, 'id') : null;
        const tempApiKey = createdKeyObj ? readString(createdKeyObj, 'key') : null;

        if (!tempKeyId || !tempApiKey) {
            return {
                ok: false,
                dryRun,
                modelId,
                targetApiKeyId,
                skippedReason: `创建临时探测 Key 失败：${created.errorMessage ?? '未知错误'}`,
                entries,
                addedExcludes: [],
                removedExcludes: [],
                keptAllExcludedGuard: false,
                applied: false,
                walletBalanceUsd: wallet.balance,
            };
        }

        const rawProbes: Array<{
            readonly candidate: MarketplaceCandidate;
            readonly creative: ChannelProbeMetrics;
            readonly reasoning: ChannelProbeMetrics;
        }> = [];
        try {
            for (const candidate of probeQueue) {
                const pinned = await callHubGraphQL(
                    token,
                    `mutation($id: ID!, $cid: Int!) {
                        updateAPIKeyProfiles(id: $id, input: {
                            activeProfile: "default",
                            profiles: [{ name: "default", channelBindingMode: manual, channelIDs: [$cid] }]
                        }) { id }
                    }`,
                    { id: tempKeyId, cid: candidate.channelId },
                    deps
                );
                if (!pinned.ok) {
                    entries.push({
                        channelId: candidate.channelId,
                        name: candidate.name,
                        type: candidate.type,
                        priceMultiplier: candidate.priceMultiplier,
                        skippedReason: null,
                        verdict: { passed: false, reasons: [`绑定临时 Key 失败: ${pinned.errorMessage ?? 'err'}`] },
                        creativeLatencyMs: null,
                        thoughtsTokens: null,
                        thoughtLen: 0,
                    });
                    continue;
                }

                const [creative, reasoning] = await Promise.all([
                    probeGeminiEndpoint(tempApiKey, modelId, FINGERPRINT_CREATIVE_PROMPT, true, deps),
                    probeGeminiEndpoint(tempApiKey, modelId, FINGERPRINT_REASONING_PROMPT, false, deps),
                ]);
                rawProbes.push({ candidate, creative, reasoning });
            }

            const observedByChannel = rawProbes.length > 0
                ? await fetchObservedResponseModelsByChannel(token, tempKeyId, deps)
                : new Map<number, string[]>();

            for (const { candidate, creative, reasoning } of rawProbes) {
                const verdict = evaluateChannelFingerprint(
                    { creative, reasoning },
                    {
                        expectedModelId: modelId,
                        observedResponseModels: observedByChannel.get(candidate.channelId),
                    }
                );
                entries.push({
                    channelId: candidate.channelId,
                    name: candidate.name,
                    type: candidate.type,
                    priceMultiplier: candidate.priceMultiplier,
                    skippedReason: null,
                    verdict,
                    creativeLatencyMs: creative.latencyMs,
                    thoughtsTokens: creative.thoughtsTokens,
                    thoughtLen: creative.thoughtLen,
                });
            }
        } finally {
            await archiveTempApiKey(token, tempKeyId, deps);
        }
    }

    const reconciled = reconcileExcludeChannelIds(profile.excludeChannelIDs, entries);
    const hasDiff = reconciled.added.length > 0 || reconciled.removed.length > 0;
    let applied = false;

    if (!dryRun && hasDiff && !reconciled.keptAllExcludedGuard) {
        const updated = await callHubGraphQL(
            token,
            `mutation($id: ID!, $excl: [Int!], $mode: DynamicStrategyMode!, $policy: DynamicSelectionPolicy!, $maxPrice: Float!, $onlyOfficial: Boolean!) {
                updateAPIKeyProfiles(id: $id, input: {
                    activeProfile: "default",
                    profiles: [{
                        name: "default",
                        channelBindingMode: dynamic,
                        dynamicChannelStrategy: {
                            mode: $mode,
                            selectionPolicy: $policy,
                            maxPriceMultiplier: $maxPrice,
                            onlyOfficial: $onlyOfficial,
                            excludeChannelIDs: $excl
                        }
                    }]
                }) { id }
            }`,
            {
                id: `gid://axonhub/APIKey/${targetApiKeyId}`,
                excl: [...reconciled.nextExcludes],
                mode: profile.mode,
                policy: profile.selectionPolicy,
                maxPrice: profile.maxPriceMultiplier,
                onlyOfficial: profile.onlyOfficial,
            },
            deps
        );
        applied = updated.ok;
    }

    const passedList = entries.filter((e) => e.skippedReason === null && e.verdict.passed);
    const summaryLine = `通过 ${passedList.length}/${probeQueue.length}（可用：${passedList.map((e) => `#${e.channelId}`).join(', ') || '无'}）`;
    const latestState = loadHubAuditState(deps);
    saveHubAuditState(
        {
            ...latestState,
            lastScanAtMs: nowMs,
            lastScanSummary: summaryLine,
            recentFallbackTimestamps: passedList.length > 0 ? [] : latestState.recentFallbackTimestamps,
        },
        deps
    );

    const detailParts = entries
        .filter((e) => e.skippedReason === null)
        .map((e) =>
            e.verdict.passed
                ? `#${e.channelId}=PASS(${e.creativeLatencyMs ?? 0}ms,th=${e.thoughtsTokens ?? 0},cot=${e.thoughtLen})`
                : `#${e.channelId}=FAIL(${e.verdict.reasons.join('; ')})`
        );
    console.log(
        `[hub-audit] model=${modelId} dry=${dryRun} passed=${passedList.length}/${probeQueue.length} applied=${applied} guard=${reconciled.keptAllExcludedGuard} channels=[${detailParts.join(' | ')}]`
    );

    return {
        ok: true,
        dryRun,
        modelId,
        targetApiKeyId,
        skippedReason: null,
        entries,
        addedExcludes: reconciled.added,
        removedExcludes: reconciled.removed,
        keptAllExcludedGuard: reconciled.keptAllExcludedGuard,
        applied,
        walletBalanceUsd: wallet.balance,
    };
};

export const formatHubAuditReport = (report: HubAuditRunReport): string => {
    if (!report.ok) {
        return `Hub 渠道巡检未执行：${report.skippedReason ?? '未知原因'}`;
    }
    const header = [
        `Hub 渠道指纹巡检（${report.modelId}，目标 Key #${report.targetApiKeyId}${report.dryRun ? '，仅预览' : ''}）`,
        report.walletBalanceUsd !== null ? `钱包余额：$${report.walletBalanceUsd.toFixed(2)}` : null,
    ].filter((line): line is string => line !== null);

    const rows = report.entries.map((e) => {
        const price = e.priceMultiplier !== null ? `${e.priceMultiplier}x` : '未定价';
        if (e.skippedReason !== null) {
            return `- #${e.channelId} ${e.name} (${price})：跳过（${e.skippedReason}）`;
        }
        if (e.verdict.passed) {
            return `- #${e.channelId} ${e.name} (${price}, ${e.creativeLatencyMs ?? 0}ms, thoughts=${e.thoughtsTokens ?? 0}, cot=${e.thoughtLen})：通过`;
        }
        return `- #${e.channelId} ${e.name} (${price})：未通过（${e.verdict.reasons.join('；')}）`;
    });

    const footer: string[] = [];
    if (report.keptAllExcludedGuard) {
        footer.push('保护触发：本轮无可用渠道通过验真，已保留原排除列表未写入。');
    } else if (report.addedExcludes.length === 0 && report.removedExcludes.length === 0) {
        footer.push('排除列表无变化。');
    } else {
        const parts: string[] = [];
        if (report.addedExcludes.length > 0) parts.push(`新增拉黑 [${report.addedExcludes.join(', ')}]`);
        if (report.removedExcludes.length > 0) parts.push(`解除拉黑 [${report.removedExcludes.join(', ')}]`);
        footer.push(`${report.dryRun ? '预览变更' : report.applied ? '已写入变更' : '写入失败'}：${parts.join('，')}`);
    }

    return [...header, ...rows, ...footer].join('\n');
};

export const handleVertexFallbackForHubAudit = async (
    api: { readonly sendMessage: (chatId: number, text: string) => Promise<unknown> },
    event: VertexFallbackEvent,
    deps?: HubAuditDeps
): Promise<'ignored' | 'alerted' | 'cooldown' | 'token_valid'> => {
    const modelId = resolveModelId(deps);
    if (event.model !== modelId) return 'ignored';

    const nowMs = event.timestampMs || resolveNow(deps);
    const windowMs = deps?.alertWindowMs ?? getHubAuditAlertWindowMs();
    const threshold = deps?.alertThreshold ?? getHubAuditAlertThreshold();
    const cooldownMs = deps?.alertCooldownMs ?? getHubAuditAlertCooldownMs();

    const state = loadHubAuditState(deps);
    const recent = [...state.recentFallbackTimestamps.filter((ts) => nowMs - ts <= windowMs), nowMs];
    const tokenValid = state.token !== null && state.expMs !== null && state.expMs - nowMs >= MIN_TOKEN_TTL_FOR_SCAN_MS;

    if (tokenValid) {
        saveHubAuditState({ ...state, recentFallbackTimestamps: recent }, deps);
        return 'token_valid';
    }

    if (recent.length < threshold) {
        saveHubAuditState({ ...state, recentFallbackTimestamps: recent }, deps);
        return 'ignored';
    }

    if (state.lastAlertAtMs !== null && nowMs - state.lastAlertAtMs < cooldownMs) {
        saveHubAuditState({ ...state, recentFallbackTimestamps: recent }, deps);
        return 'cooldown';
    }

    const ownerId = deps?.ownerUserId ? deps.ownerUserId() : getOwnerUserId();
    if (ownerId === null) {
        saveHubAuditState({ ...state, recentFallbackTimestamps: recent }, deps);
        return 'ignored';
    }

    saveHubAuditState({ ...state, recentFallbackTimestamps: recent, lastAlertAtMs: nowMs }, deps);
    const msg = [
        `告警：${modelId} 在最近 ${Math.round(windowMs / 60_000)} 分钟内已连续 ${recent.length} 次回落到自有 Vertex（最近原因：${event.reason}）。`,
        '当前 Hub 巡检 Token 缺失或已过期，请私聊发送 /hubtoken <axonhub_access_token>，收到后会自动重扫市场渠道并切换。',
    ].join('\n');
    try {
        await api.sendMessage(ownerId, msg);
        return 'alerted';
    } catch (error) {
        console.warn('[hub-audit] failed to DM owner about Vertex fallback:', error);
        return 'ignored';
    }
};

let periodicTimer: NodeJS.Timeout | null = null;
let unsubscribeFallback: (() => void) | null = null;

export const startHubChannelAuditWatcher = (api: Api): void => {
    stopHubChannelAuditWatcher();
    unsubscribeFallback = onVertexFallback((event) => {
        void handleVertexFallbackForHubAudit(api, event);
    });
    const intervalMs = getHubAuditIntervalMs();
    periodicTimer = setInterval(() => {
        const status = getHubAuditStatus();
        if (!status.tokenValid || status.remainingMs < MIN_TOKEN_TTL_FOR_SCAN_MS) return;
        void runHubChannelAudit({ dryRun: false })
            .then(async (report) => {
                if (!report.ok) return;
                const changed = report.addedExcludes.length > 0 || report.removedExcludes.length > 0 || report.keptAllExcludedGuard;
                if (!changed) return;
                const ownerId = getOwnerUserId();
                if (ownerId !== null) {
                    await api.sendMessage(ownerId, formatHubAuditReport(report)).catch(() => undefined);
                }
            })
            .catch((error: unknown) => {
                console.warn('[hub-audit] periodic scan failed:', error);
            });
    }, intervalMs);
    periodicTimer.unref();
};

export const stopHubChannelAuditWatcher = (): void => {
    if (periodicTimer !== null) {
        clearInterval(periodicTimer);
        periodicTimer = null;
    }
    if (unsubscribeFallback !== null) {
        unsubscribeFallback();
        unsubscribeFallback = null;
    }
};
