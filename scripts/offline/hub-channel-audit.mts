/**
 * Offline behavioral tests for Hub 4D channel fingerprint auditing,
 * /hubtoken JWT validation, temp key archival guarantee, exclude-list
 * reconciliation, and Vertex fallback owner DM alerts.
 *
 * Run: `pnpm test:offline hub-channel-audit`
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    evaluateChannelFingerprint,
    parseHubJwt,
    reconcileExcludeChannelIds,
    type ChannelAuditEntry,
    type ChannelDualProbe,
} from '../../src/services/hub-channel-fingerprint.js';
import {
    formatHubAuditReport,
    getHubAuditStatus,
    handleVertexFallbackForHubAudit,
    runHubChannelAudit,
    setHubAccessToken,
    type HubAuditDeps,
} from '../../src/services/hub-channel-audit-service.js';

const makeJwt = (expSec: number, userId = 6444): string => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: expSec, user_id: userId })).toString('base64url');
    return `${header}.${payload}.sig`;
};

const makeProbe = (overrides?: {
    creative?: Partial<ChannelDualProbe['creative']>;
    reasoning?: Partial<ChannelDualProbe['reasoning']>;
}): ChannelDualProbe => ({
    creative: {
        status: 200,
        latencyMs: 3200,
        promptTokens: 49,
        thoughtsTokens: 350,
        thoughtLen: 240,
        answer: 'Armored in jagged ice from freezing spray, the solitary lighthouse sweeps a burning amber beam.',
        errorSummary: null,
        ...overrides?.creative,
    },
    reasoning: {
        status: 200,
        latencyMs: 2100,
        promptTokens: 74,
        thoughtsTokens: 95,
        thoughtLen: 120,
        answer: '$0.05',
        errorSummary: null,
        ...overrides?.reasoning,
    },
});

const jsonResponse = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });

const cases: CaseResult[] = [];

cases.push(await runCase('parseHubJwt accepts valid JWT and strips Bearer prefix', () => {
    const token = makeJwt(1800000000, 6444);
    const parsed = parseHubJwt(`Bearer ${token}`);
    expect(parsed.ok, 'should parse valid JWT');
    if (parsed.ok) {
        expect(parsed.expMs === 1800000000 * 1000, 'expMs should match');
        expect(parsed.userId === 6444, 'userId should match');
        expect(parsed.token === token, 'Bearer prefix should be stripped');
    }
    const invalid = parseHubJwt('not-a-jwt');
    expect(!invalid.ok, 'malformed token should fail');
}));

cases.push(await runCase('evaluateChannelFingerprint passes real thinking channel and rejects stripped-CoT fakes', () => {
    const good = evaluateChannelFingerprint(makeProbe());
    expect(good.passed, `real channel should pass, got: ${good.reasons.join(', ')}`);

    // #28300-like stripped CoT fake (same first words, zero thoughts, anomalous promptTokens)
    const fake28300 = evaluateChannelFingerprint(makeProbe({
        creative: { thoughtsTokens: null, thoughtLen: 0, promptTokens: 15 },
    }));
    expect(!fake28300.passed, 'stripped-CoT fake must fail');
    expect(fake28300.reasons.length >= 3, 'should flag thoughtsTokens, thoughtLen, and promptTokens');

    // #25472-like channel with zero thoughtLen
    const noCot = evaluateChannelFingerprint(makeProbe({
        creative: { thoughtsTokens: 0, thoughtLen: 0 },
    }));
    expect(!noCot.passed, 'zero-CoT channel must fail');

    // Wrong reasoning answer
    const wrongMath = evaluateChannelFingerprint(makeProbe({
        reasoning: { answer: '$0.10' },
    }));
    expect(!wrongMath.passed, 'wrong reasoning answer must fail');
}));

cases.push(await runCase('reconcileExcludeChannelIds preserves unrelated excludes and guards against emptying pool', () => {
    const makeEntry = (channelId: number, passed: boolean): ChannelAuditEntry => ({
        channelId,
        name: `ch-${channelId}`,
        type: 'openai',
        priceMultiplier: 0.45,
        skippedReason: null,
        verdict: { passed, reasons: passed ? [] : ['fail'] },
        creativeLatencyMs: 3000,
        thoughtsTokens: passed ? 300 : 0,
        thoughtLen: passed ? 200 : 0,
    });

    const rec = reconcileExcludeChannelIds(
        [1727, 21982, 28300],
        [makeEntry(21982, true), makeEntry(27333, false), makeEntry(28300, false)]
    );
    expect(!rec.keptAllExcludedGuard, 'guard should not trigger when at least one channel passes');
    expect(rec.removed.includes(21982), 'passing channel should be un-excluded');
    expect(rec.added.includes(27333), 'failing channel should be added to excludes');
    expect(rec.nextExcludes.includes(1727), 'unrelated exclude #1727 must be preserved');
    expect(rec.nextExcludes.includes(28300), 'already-excluded failing channel stays excluded');

    // All fail -> guard prevents wiping pool
    const allFail = reconcileExcludeChannelIds(
        [1727, 28300],
        [makeEntry(21982, false), makeEntry(27333, false)]
    );
    expect(allFail.keptAllExcludedGuard, 'guard must trigger when 0 channels pass');
    expect(allFail.added.length === 0 && allFail.removed.length === 0, 'guard must keep excludes unchanged');
}));

cases.push(await runCase('runHubChannelAudit archives temp key in finally and updates excludes cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-audit-test-'));
    try {
        const statePath = join(dir, 'state.json');
        const nowMs = 1798100000000;
        const token = makeJwt(Math.floor((nowMs + 3600_000) / 1000));

        let pinnedChannel = 0;
        let archivedTempKey = false;
        const updatedTargetExcludes: number[] = [];

        const mockFetch: typeof fetch = async (input, init) => {
            const url = String(input);
            const bodyText = typeof init?.body === 'string' ? init.body : '';
            if (url.endsWith('/admin/graphql')) {
                const payload = JSON.parse(bodyText);
                const q: string = payload.query ?? '';
                if (q.includes('myWallet')) {
                    return jsonResponse({ data: { myWallet: { availableBalance: 10.7 } } });
                }
                if (q.includes('apiKeys(')) {
                    return jsonResponse({
                        data: {
                            apiKeys: {
                                edges: [{
                                    node: {
                                        id: 'gid://axonhub/APIKey/112039',
                                        profiles: {
                                            activeProfile: 'default',
                                            profiles: [{
                                                name: 'default',
                                                channelBindingMode: 'dynamic',
                                                dynamicChannelStrategy: {
                                                    mode: 'price_first',
                                                    selectionPolicy: 'ranked',
                                                    maxPriceMultiplier: 1,
                                                    onlyOfficial: false,
                                                    excludeChannelIDs: [1727, 28300],
                                                },
                                            }],
                                        },
                                    },
                                }],
                            },
                        },
                    });
                }
                if (q.includes('marketplaceModel')) {
                    return jsonResponse({
                        data: {
                            marketplaceModel: {
                                providers: [
                                    {
                                        channel: {
                                            id: 'gid://axonhub/Channel/21982',
                                            name: '反重力gemini',
                                            type: 'openai',
                                            status: 'enabled',
                                            remark: '',
                                            channelModelPrices: [{
                                                modelID: 'gemini-helium',
                                                price: { items: [{ itemCode: 'prompt_tokens', multiplier: 0.45 }] },
                                            }],
                                        },
                                    },
                                    {
                                        channel: {
                                            id: 'gid://axonhub/Channel/27333',
                                            name: 'Gemini自用啦啦啦',
                                            type: 'gemini',
                                            status: 'enabled',
                                            remark: '',
                                            channelModelPrices: [{
                                                modelID: 'gemini-helium',
                                                price: { items: [{ itemCode: 'prompt_tokens', multiplier: 1 }] },
                                            }],
                                        },
                                    },
                                ],
                            },
                        },
                    });
                }
                if (q.includes('createAPIKey')) {
                    return jsonResponse({ data: { createAPIKey: { id: 'gid://axonhub/APIKey/999999', key: 'ah-temp-key' } } });
                }
                if (q.includes('updateAPIKeyProfiles')) {
                    if (payload.variables?.id === 'gid://axonhub/APIKey/999999') {
                        pinnedChannel = payload.variables.cid;
                    } else if (payload.variables?.id === 'gid://axonhub/APIKey/112039') {
                        updatedTargetExcludes.splice(0, updatedTargetExcludes.length, ...(Array.isArray(payload.variables.excl) ? payload.variables.excl : []));
                    }
                    return jsonResponse({ data: { updateAPIKeyProfiles: { id: payload.variables?.id } } });
                }
                if (q.includes('updateAPIKeyStatus')) {
                    archivedTempKey = true;
                    return jsonResponse({ data: { updateAPIKeyStatus: { id: payload.variables?.id, status: 'archived' } } });
                }
            }

            // Gemini probe endpoint
            if (pinnedChannel === 21982) {
                const isReasoning = bodyText.includes('$1.10');
                return jsonResponse({
                    candidates: [{
                        content: {
                            parts: [
                                { thought: true, text: 'Let me craft a vivid winter lighthouse sentence with strong imagery.' },
                                { text: isReasoning ? '$0.05' : 'Armored in jagged rime from freezing spray, the solitary lighthouse sweeps a burning amber beam.' },
                            ],
                        },
                    }],
                    usageMetadata: { promptTokenCount: 49, thoughtsTokenCount: 320, candidatesTokenCount: 30 },
                });
            }
            return new Response('502 Bad Gateway', { status: 502 });
        };

        const deps: HubAuditDeps = {
            fetchImpl: mockFetch,
            now: () => nowMs,
            statePath,
            targetApiKeyId: 112039,
            modelId: 'gemini-helium',
        };

        const setRes = await setHubAccessToken(token, deps);
        expect(setRes.ok, 'setHubAccessToken should succeed');

        const report = await runHubChannelAudit({ dryRun: false }, deps);
        expect(report.ok, 'audit run should succeed');
        expect(archivedTempKey, 'temp key must be archived in finally');
        expect(report.applied, 'excludes diff should be applied');
        expect(report.addedExcludes.includes(27333), '#27333 should be added to excludes');
        expect(updatedTargetExcludes.includes(27333), 'GraphQL mutation must include #27333');
        expect(updatedTargetExcludes.includes(1727), 'existing #1727 must remain');

        const text = formatHubAuditReport(report);
        expect(text.includes('#21982') && text.includes('通过'), 'formatted report should summarize passing channel');
        expect(getHubAuditStatus(deps).lastScanAtMs === nowMs, 'lastScanAtMs should be persisted');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}));

cases.push(await runCase('handleVertexFallbackForHubAudit DMs owner once after threshold when token expired', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-alert-test-'));
    try {
        const statePath = join(dir, 'state.json');
        let nowMs = 1798100000000;
        const sentMessages: Array<{ chatId: number | string; text: string }> = [];
        const fakeApi = {
            sendMessage: async (chatId: number, text: string): Promise<void> => {
                sentMessages.push({ chatId, text });
            },
        };
        const deps: HubAuditDeps = {
            now: () => nowMs,
            statePath,
            modelId: 'gemini-helium',
            alertThreshold: 3,
            alertWindowMs: 30 * 60 * 1000,
            alertCooldownMs: 6 * 60 * 60 * 1000,
            ownerUserId: () => 492496799,
        };

        const r1 = await handleVertexFallbackForHubAudit(fakeApi, { model: 'gemini-helium', reason: '502', timestampMs: nowMs }, deps);
        const r2 = await handleVertexFallbackForHubAudit(fakeApi, { model: 'gemini-helium', reason: '502', timestampMs: nowMs + 1000 }, deps);
        const r3 = await handleVertexFallbackForHubAudit(fakeApi, { model: 'gemini-helium', reason: '502', timestampMs: nowMs + 2000 }, deps);
        const r4 = await handleVertexFallbackForHubAudit(fakeApi, { model: 'gemini-helium', reason: '502', timestampMs: nowMs + 3000 }, deps);

        expect(r1 === 'ignored' && r2 === 'ignored', 'below threshold should not alert');
        expect(r3 === 'alerted', 'reaching threshold with missing token should alert');
        expect(r4 === 'cooldown', 'subsequent fallback within cooldown should not re-alert');
        expect(sentMessages.length === 1, 'owner should receive exactly 1 DM');
        const firstMsg = sentMessages[0];
        expect(firstMsg !== undefined && firstMsg.chatId === 492496799 && firstMsg.text.includes('/hubtoken'), 'DM should guide owner to send /hubtoken');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}));

cases.push(await runCase('evaluateChannelFingerprint rejects mismatched responseModel even with valid CoT', () => {
    const matching = evaluateChannelFingerprint(
        makeProbe({ creative: { responseModel: 'models/gemini-helium-001' } }),
        { expectedModelId: 'gemini-helium', observedResponseModels: ['gemini-helium'] }
    );
    expect(matching.passed, `matching model should pass, got: ${matching.reasons.join(', ')}`);

    const httpMismatch = evaluateChannelFingerprint(
        makeProbe({ creative: { responseModel: 'gemini-4-hydrogen' } }),
        { expectedModelId: 'gemini-helium' }
    );
    expect(!httpMismatch.passed, 'HTTP modelVersion mismatch must fail');
    expect(httpMismatch.reasons.some((r) => r.includes('gemini-4-hydrogen')), 'should name mismatched model');

    const observedMismatch = evaluateChannelFingerprint(
        makeProbe({ creative: { responseModel: 'gemini-helium' } }),
        { expectedModelId: 'gemini-helium', observedResponseModels: ['gemini-4-hydrogen'] }
    );
    expect(!observedMismatch.passed, 'AxonHub returnedModel mismatch must fail even when HTTP modelVersion matches');
    expect(observedMismatch.reasons.some((r) => r.includes('gemini-4-hydrogen')), 'should report AxonHub returnedModel');
}));

cases.push(await runCase('runHubChannelAudit flags AxonHub returnedModel spoofing and retries temp key archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-audit-spoof-'));
    try {
        const statePath = join(dir, 'state.json');
        const nowMs = 1798100000000;
        const token = makeJwt(Math.floor((nowMs + 3600_000) / 1000));

        let archiveAttempts = 0;

        const mockFetch: typeof fetch = async (input, init) => {
            const url = String(input);
            const bodyText = typeof init?.body === 'string' ? init.body : '';
            if (url.endsWith('/admin/graphql')) {
                const payload = JSON.parse(bodyText);
                const q: string = payload.query ?? '';
                if (q.includes('myWallet')) {
                    return jsonResponse({ data: { myWallet: { availableBalance: 8.5 } } });
                }
                if (q.includes('apiKeys(')) {
                    return jsonResponse({
                        data: {
                            apiKeys: {
                                edges: [{
                                    node: {
                                        id: 'gid://axonhub/APIKey/112039',
                                        profiles: {
                                            activeProfile: 'default',
                                            profiles: [{
                                                name: 'default',
                                                channelBindingMode: 'dynamic',
                                                dynamicChannelStrategy: {
                                                    mode: 'price_first',
                                                    selectionPolicy: 'ranked',
                                                    maxPriceMultiplier: 1,
                                                    onlyOfficial: false,
                                                    excludeChannelIDs: [],
                                                },
                                            }],
                                        },
                                    },
                                }],
                            },
                        },
                    });
                }
                if (q.includes('marketplaceModel')) {
                    return jsonResponse({
                        data: {
                            marketplaceModel: {
                                providers: [{
                                    channel: {
                                        id: 'gid://axonhub/Channel/28300',
                                        name: 'ultra-20x-web',
                                        type: 'gemini',
                                        status: 'enabled',
                                        remark: '',
                                        channelModelPrices: [{
                                            modelID: 'gemini-helium',
                                            price: { items: [{ itemCode: 'prompt_tokens', multiplier: 0.3 }] },
                                        }],
                                    },
                                }],
                            },
                        },
                    });
                }
                if (q.includes('createAPIKey')) {
                    return jsonResponse({ data: { createAPIKey: { id: 'gid://axonhub/APIKey/999998', key: 'ah-temp-spoof' } } });
                }
                if (q.includes('updateAPIKeyProfiles')) {
                    return jsonResponse({ data: { updateAPIKeyProfiles: { id: payload.variables?.id } } });
                }
                if (q.includes('requests(first: 50')) {
                    return jsonResponse({
                        data: {
                            requests: {
                                edges: [{
                                    node: {
                                        channel: { id: 'gid://axonhub/Channel/28300' },
                                        executions: {
                                            edges: [{
                                                node: { responseModel: { returnedModel: 'gemini-4-hydrogen' } },
                                            }],
                                        },
                                    },
                                }],
                            },
                        },
                    });
                }
                if (q.includes('updateAPIKeyStatus')) {
                    archiveAttempts += 1;
                    if (archiveAttempts === 1) {
                        return new Response('503 Service Unavailable', { status: 503 });
                    }
                    return jsonResponse({ data: { updateAPIKeyStatus: { id: payload.variables?.id, status: 'archived' } } });
                }
            }

            const isReasoning = bodyText.includes('$1.10');
            return jsonResponse({
                modelVersion: 'gemini-helium',
                candidates: [{
                    content: {
                        parts: [
                            { thought: true, text: 'Let me craft a vivid winter lighthouse sentence with strong imagery.' },
                            { text: isReasoning ? '$0.05' : 'Armored in jagged rime from freezing spray, the solitary lighthouse sweeps a burning amber beam.' },
                        ],
                    },
                }],
                usageMetadata: { promptTokenCount: 49, thoughtsTokenCount: 320, candidatesTokenCount: 30 },
            });
        };

        const deps: HubAuditDeps = {
            fetchImpl: mockFetch,
            now: () => nowMs,
            statePath,
            targetApiKeyId: 112039,
            modelId: 'gemini-helium',
        };

        await setHubAccessToken(token, deps);
        const report = await runHubChannelAudit({ dryRun: true }, deps);
        expect(report.ok, 'dry-run audit should complete');
        expect(archiveAttempts === 2, `archive should retry once on failure, got ${archiveAttempts}`);
        const entry = report.entries.find((e) => e.channelId === 28300);
        expect(entry !== undefined && !entry.verdict.passed, '#28300 must fail due to returnedModel spoofing');
        expect(
            entry?.verdict.reasons.some((r) => r.includes('gemini-4-hydrogen')) === true,
            `expected mismatch reason, got: ${entry?.verdict.reasons.join('; ') ?? 'none'}`
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}));

reportResults(cases);
