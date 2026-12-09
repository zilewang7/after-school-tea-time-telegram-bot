/**
 * Offline unit + happy-dom integration tests for Mini App Conversations & Reply Detail (Batch 1C Part 1):
 * - Tree layout depth cap (4 levels + L5), branch collapse, ancestor expansion, #N jump, search, subtree & 100-cap selection
 * - ReplyMetrics diagnostics: all 6 CapabilityEvent kinds, resumedRounds, checkpointRounds, roundRetries, catalogVersion
 * - Bug #4 Fix: ReplyDetailPage live polling via useLiveResource while generating -> terminal state + manual version pin
 * - Bug #5 Fix: WidgetView sandbox="allow-scripts" bidirectional postMessage handshake (widget-ready -> widget-theme) with zero flicker
 * - External & t.me/c/... links routed strictly through HostBridge.navigation.openUrl
 * - Event-delegated NodeActionMenu, Desktop >= 1024px Master-Detail split pane, Tree/Flat/Stats/Owner-only Model-View,
 *   Batch Exclude, Stitch (links), Export, and Share flows
 *
 * Run: npx tsx scripts/offline/webapp-conversations-detail.mts
 */
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    Window,
    type Element as HappyElement,
    type HTMLDivElement as HappyDivElement,
} from 'happy-dom';
import type {
    CapabilityEvent,
    ChatDetailResponse,
    ConversationTreeResponse,
    ExclusionBatchResponse,
    LinkSpliceResponse,
    MeResponse,
    ModelView,
    ReplyDetail,
    ReplyMetric,
    ReplyWidget,
    ShareLink,
    StatsResponse,
    TreeNode,
} from '../../src/shared/contracts/index.js';
import { extractCssModuleExports } from '../lib/check-css.mts';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface ReactRuntime {
    createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
    act: (callback: () => void | Promise<void>) => Promise<void>;
}

interface ReactRootHandle {
    render: (element: unknown) => void;
    unmount: () => void;
}

interface ReactDomClientRuntime {
    createRoot: (container: HappyDivElement) => ReactRootHandle;
}

interface QueryExports {
    readonly PanelQueryProvider: unknown;
    readonly createPanelQueryClient: () => { readonly clear: () => void };
}

interface ApiExports {
    readonly createPanelApiClient: (options: {
        readonly fetchImpl: (input: string, init?: { readonly method?: string; readonly body?: string }) => Promise<Response>;
    }) => unknown;
}

interface RealtimeManagerLike {
    readonly getSnapshot: () => { readonly activeSubscriberCount: number; readonly state: string };
    readonly refreshNow: () => void;
    readonly dispose: () => void;
}

interface RealtimeExports {
    readonly createRealtimeManager: (options: {
        readonly api: unknown;
        readonly sseEnabled: boolean;
        readonly jitterRatio?: number;
    }) => RealtimeManagerLike;
}

interface HostBridgeLike {
    readonly theme: {
        readonly setPreference: (preference: 'system' | 'light' | 'dark') => void;
        readonly getSnapshot: () => { readonly colorScheme: 'light' | 'dark' };
    };
    readonly navigation: {
        readonly openUrl: (url: string, options?: { readonly tryInstantView?: boolean }) => string;
    };
    readonly ui: {
        readonly registerConfirmRenderer: (renderer: (request: { readonly title: string; readonly confirmLabel: string }) => Promise<boolean>) => () => void;
    };
}

interface HostExports {
    readonly HostProvider: unknown;
    readonly createBrowserHostBridge: (options: {
        readonly window: unknown;
        readonly document: unknown;
    }) => HostBridgeLike;
}

interface RouterExports {
    readonly MemoryRouter: unknown;
    readonly Routes: unknown;
    readonly Route: unknown;
}

interface ConversationsExports {
    readonly ConversationsPage: unknown;
    readonly ConversationListPage: unknown;
    readonly ConversationDetailPage: unknown;
    readonly ReplyDetailPage: unknown;
    readonly WidgetView: unknown;
    readonly ReplyMetricsPanel: unknown;
}

interface TreeLayoutExports {
    readonly MAX_VISUAL_INDENT_DEPTH: number;
    readonly layoutTree: (nodes: readonly TreeNode[]) => readonly {
        readonly node: TreeNode;
        readonly depth: number;
        readonly actualDepth: number;
        readonly parentNumber: number | null;
        readonly descendantCount: number;
        readonly collapsible: boolean;
    }[];
    readonly visibleTreeRowsOf: (
        rows: readonly unknown[],
        collapsedIds: ReadonlySet<number>
    ) => readonly { readonly node: TreeNode }[];
    readonly ancestorIdsOf: (nodes: readonly TreeNode[], targetMessageId: number) => readonly number[];
    readonly subtreeMessageIdsOf: (nodes: readonly TreeNode[], rootMessageId: number) => readonly number[];
    readonly findMatchingNodeIds: (nodes: readonly TreeNode[], rawQuery: string) => readonly number[];
}

interface SelectionModeExports {
    readonly MAX_BATCH_MESSAGES: number;
    readonly selectAllCapped: (nodes: readonly TreeNode[]) => { readonly next: ReadonlySet<number>; readonly capped: boolean };
    readonly toggleSelectedWithCap: (
        selected: ReadonlySet<number>,
        messageId: number
    ) => { readonly next: ReadonlySet<number>; readonly capped: boolean };
}

interface FormatExports {
    readonly capabilityEventViewOf: (event: CapabilityEvent) => { readonly tone: string; readonly label: string };
    readonly diagnosticsSummaryOf: (metrics: ReplyMetric) => {
        readonly alertCount: number;
        readonly hasWarning: boolean;
        readonly badges: readonly { readonly tone: string; readonly text: string }[];
    };
}

const cssModuleHooks = registerHooks({
    load(url, context, nextLoad) {
        const cleanUrl = url.split('?')[0] ?? url;
        if (cleanUrl.endsWith('.module.css')) {
            const exportNames = extractCssModuleExports(readFileSync(fileURLToPath(cleanUrl), 'utf8'));
            const source = exportNames.map((name) => `export const ${name} = ${JSON.stringify(name)};`).join('\n');
            return { format: 'module', shortCircuit: true, source };
        }
        if (cleanUrl.endsWith('.css')) {
            return { format: 'module', shortCircuit: true, source: 'export {};' };
        }
        return nextLoad(url, context);
    },
});

const DOM_GLOBAL_KEYS = [
    'IS_REACT_ACT_ENVIRONMENT',
    'window',
    'document',
    'navigator',
    'Element',
    'HTMLElement',
    'HTMLDialogElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'HTMLAnchorElement',
    'HTMLIFrameElement',
    'Node',
    'Event',
    'MessageEvent',
    'KeyboardEvent',
    'MouseEvent',
    'CustomEvent',
    'MutationObserver',
] as const;

const domWindow = new Window({ url: 'https://miniapp.example.test/' });
const previousDescriptors = new Map<string, PropertyDescriptor | undefined>();

const installGlobal = (key: string, value: unknown): void => {
    if (!previousDescriptors.has(key)) {
        previousDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
    });
};

const initialGlobals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: domWindow,
    document: domWindow.document,
    navigator: domWindow.navigator,
    Element: domWindow.Element,
    HTMLElement: domWindow.HTMLElement,
    HTMLDialogElement: domWindow.HTMLDialogElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    HTMLTextAreaElement: domWindow.HTMLTextAreaElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    HTMLAnchorElement: domWindow.HTMLAnchorElement,
    HTMLIFrameElement: domWindow.HTMLIFrameElement,
    Node: domWindow.Node,
    Event: domWindow.Event,
    MessageEvent: domWindow.MessageEvent,
    KeyboardEvent: domWindow.KeyboardEvent,
    MouseEvent: domWindow.MouseEvent,
    CustomEvent: domWindow.CustomEvent,
    MutationObserver: domWindow.MutationObserver,
};
for (const key of DOM_GLOBAL_KEYS) {
    installGlobal(key, initialGlobals[key]);
}

const webappRequire = createRequire(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/package.json')));
const React: ReactRuntime = webappRequire('react');
const ReactDomClient: ReactDomClientRuntime = webappRequire('react-dom/client');
installGlobal('React', React);

const importV2 = async <T,>(relPath: string): Promise<T> => {
    const mod: T = await import(pathToFileURL(join(REPOSITORY_ROOT, relPath)).href);
    return mod;
};

const flushMicrotasks = async (rounds = 8): Promise<void> => {
    for (let index = 0; index < rounds; index += 1) {
        await React.act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
    }
};

const clickElement = async (element: HappyElement): Promise<void> => {
    await React.act(async () => {
        element.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
};

const setInputValue = async (input: HappyElement, value: string): Promise<void> => {
    await React.act(async () => {
        const prototype =
            input.tagName === 'TEXTAREA'
                ? domWindow.HTMLTextAreaElement.prototype
                : domWindow.HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
        descriptor?.set?.call(input, value);
        input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
        input.dispatchEvent(new domWindow.Event('change', { bubbles: true }));
    });
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const dispatchWindowMessage = async (data: unknown, source: unknown): Promise<void> => {
    const event = new domWindow.MessageEvent('message', { data });
    Object.defineProperty(event, 'source', { value: source, configurable: true });
    await React.act(async () => {
        domWindow.dispatchEvent(event);
    });
};

const createDomHarness = () => {
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);

    const render = async (element: unknown): Promise<void> => {
        await React.act(async () => {
            root.render(element);
        });
    };

    const dispose = async (): Promise<void> => {
        await React.act(async () => {
            root.unmount();
        });
        container.remove();
    };

    return { container, render, dispose };
};

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });

const makeMetric = (overrides: Partial<ReplyMetric> = {}): ReplyMetric => ({
    id: 1,
    versionId: 101,
    model: 'claude-sonnet-4',
    platform: 'anthropic',
    route: 'direct',
    commandType: 'chat',
    isRetry: false,
    startedAt: '2026-12-08T10:00:00.000Z',
    requestStartedAt: '2026-12-08T10:00:00.200Z',
    firstChunkAt: '2026-12-08T10:00:01.000Z',
    finishedAt: '2026-12-08T10:00:04.000Z',
    firstChunkMs: 800,
    durationMs: 4000,
    outcome: 'ok',
    errorKind: null,
    errorSummary: null,
    rounds: 3,
    toolCalls: 2,
    toolFailures: 0,
    toolUsage: [{ name: 'web_search', count: 2, failed: 0 }],
    promptTokens: 2000,
    cachedTokens: 1200,
    cacheWriteTokens: 0,
    outputTokens: 420,
    thoughtsTokens: 120,
    imageOutputTokens: 0,
    contextMessages: 8,
    contextImages: 1,
    textChars: 600,
    thinkingChars: 180,
    hasImage: false,
    imageCount: 0,
    hasSticker: false,
    hasFile: false,
    roundRetries: 1,
    tierRequested: null,
    priorityRounds: null,
    priorityPromptTokens: null,
    priorityCachedTokens: null,
    priorityOutputTokens: null,
    resumedRounds: 2,
    checkpointRounds: 1,
    thinkingEffortRequested: 'high',
    thinkingEffortSent: 'medium',
    thinkingEffortFallback: 'high->medium',
    costUsd: 0.014,
    imageCostUsd: null,
    imageGenerations: 0,
    pricing: 'priced',
    priorityAtStandardPrice: false,
    catalogVersion: '2026.12.01',
    capabilityEvents: [
        { kind: 'effort_rejected', effort: 'high', fallback: 'medium' },
        { kind: 'max_tokens_downgraded', from: 16000, to: 8192 },
    ],
    ...overrides,
});

const makeUserNode = (
    messageId: number,
    number: number,
    parentId: number | null,
    text: string,
    extra: Partial<Extract<TreeNode, { kind: 'user'; redacted: false }>> = {}
): Extract<TreeNode, { kind: 'user'; redacted: false }> => ({
    kind: 'user',
    redacted: false,
    messageId,
    number,
    date: '2026-12-08T10:00:00.000Z',
    parentId,
    edge: parentId === null ? null : 'reply',
    author: { userId: 42, name: 'Alice', username: 'alice' },
    text,
    quote: null,
    annotations: [],
    mediaHint: null,
    linkPreview: null,
    ocrText: null,
    excluded: false,
    deleted: false,
    replyTo: null,
    media: [],
    previewMedia: [],
    telegramLink: `https://t.me/c/100123/${messageId}`,
    ...extra,
});

const makeBotNode = (
    messageId: number,
    number: number,
    parentId: number | null,
    text: string
): Extract<TreeNode, { kind: 'bot' }> => ({
    kind: 'bot',
    messageId,
    number,
    date: '2026-12-08T10:01:00.000Z',
    parentId,
    edge: parentId === null ? null : 'reply',
    excluded: false,
    deleted: false,
    replyTo:
        parentId === null
            ? null
            : {
                  messageId: parentId,
                  number: number - 1,
                  kind: 'user',
                  authorName: 'Alice',
                  snippet: '原始问题',
                  mediaHint: null,
              },
    reply: {
        firstMessageId: messageId,
        versionCount: 2,
        currentVersion: 2,
        model: 'claude-sonnet-4',
        text,
        thinkingText: '内部推理过程',
        toolSummary: [{ name: 'web_search', count: 2, failed: 0 }],
        errorMessage: null,
        wasStoppedByUser: false,
        media: [],
    },
});

const results: CaseResult[] = [];

try {
    const apiMod = await importV2<ApiExports>('webapp/src/api/index.ts');
    const queryMod = await importV2<QueryExports>('webapp/src/query/index.ts');
    const realtimeMod = await importV2<RealtimeExports>('webapp/src/realtime/index.ts');
    const hostMod = await importV2<HostExports>('webapp/src/host/index.ts');
    const convMod = await importV2<ConversationsExports>('webapp/src/features/conversations/index.ts');
    const treeLayoutMod = await importV2<TreeLayoutExports>('webapp/src/features/conversations/tree-layout.ts');
    const selectionMod = await importV2<SelectionModeExports>('webapp/src/features/conversations/selection-mode.ts');
    const formatMod = await importV2<FormatExports>('webapp/src/features/conversations/conversation-format.ts');
    const ReactRouter: RouterExports = await import(
        pathToFileURL(
            realpathSync(join(REPOSITORY_ROOT, 'webapp/node_modules/react-router/dist/production/index.js'))
        ).href
    );

    // Case 1: Tree layout depth cap, branch collapse, ancestor expansion, #N jump & 100-item selection cap
    results.push(
        await runCase('tree-layout depth cap, collapse, #N search & selection 100-item cap', () => {
            const chain: TreeNode[] = [];
            for (let index = 0; index < 7; index += 1) {
                chain.push(
                    makeUserNode(100 + index, index + 1, index === 0 ? null : 99 + index, `第 ${index + 1} 层消息`)
                );
            }
            const rows = treeLayoutMod.layoutTree(chain);
            expect(rows.length === 7, 'layouts all 7 nodes');
            expect(rows[6]?.actualDepth === 6, 'preserves actual depth 6');
            expect(rows[6]?.depth === treeLayoutMod.MAX_VISUAL_INDENT_DEPTH, 'caps visual indent depth at 4');
            expect(rows[6]?.parentNumber === 6, 'deep row carries parentNumber #6');
            expect(rows[0]?.descendantCount === 6, 'root knows total descendant count');

            const visibleAfterCollapse = treeLayoutMod.visibleTreeRowsOf(rows, new Set([101]));
            expect(visibleAfterCollapse.length === 2, 'collapsing depth-1 hides its 5 descendants');

            const ancestors = treeLayoutMod.ancestorIdsOf(chain, 106);
            expect(ancestors.join(',') === '105,104,103,102,101,100', 'ancestorIdsOf returns full ancestor chain');

            const subtree = treeLayoutMod.subtreeMessageIdsOf(chain, 104);
            expect(subtree.join(',') === '104,105,106', 'subtreeMessageIdsOf collects node and descendants');

            const jumpMatches = treeLayoutMod.findMatchingNodeIds(chain, '#5');
            expect(jumpMatches.length === 1 && jumpMatches[0] === 104, '#5 jumps directly to sequence #5');

            // 105 nodes -> selectAllCapped caps at MAX_BATCH_MESSAGES (100) without throwing
            const manyNodes: TreeNode[] = Array.from({ length: 105 }, (_unused, idx) =>
                makeUserNode(1000 + idx, idx + 1, null, `msg-${idx}`)
            );
            const bulk = selectionMod.selectAllCapped(manyNodes);
            expect(bulk.capped === true, 'reports capped when nodes > 100');
            expect(bulk.next.size === selectionMod.MAX_BATCH_MESSAGES, 'caps selection size to 100');
            const extraToggle = selectionMod.toggleSelectedWithCap(bulk.next, 1104);
            expect(extraToggle.capped === true && extraToggle.next.size === 100, 'rejects 101st selection cleanly');
        })
    );

    // Case 2: ReplyMetrics diagnostics (all 6 CapabilityEvent kinds + resumedRounds + checkpointRounds)
    results.push(
        await runCase('ReplyMetrics diagnostics formats and renders capabilityEvents, resumedRounds & checkpointRounds', async () => {
            const allSixEvents: CapabilityEvent[] = [
                { kind: 'effort_rejected', effort: 'xhigh', fallback: 'high' },
                { kind: 'thinking_budget_fallback', from: '16k' },
                { kind: 'tools_rejected' },
                { kind: 'media_rejected', modality: 'audio' },
                { kind: 'max_tokens_downgraded', from: 32000, to: 8192 },
                { kind: 'output_truncated', reason: 'max_tokens', limit: 8192 },
            ];
            for (const event of allSixEvents) {
                const view = formatMod.capabilityEventViewOf(event);
                expect(view.label.length > 0, `formats ${event.kind}`);
            }

            const metrics = makeMetric({
                capabilityEvents: allSixEvents,
                resumedRounds: 3,
                checkpointRounds: 2,
                roundRetries: 2,
            });
            const summary = formatMod.diagnosticsSummaryOf(metrics);
            expect(summary.alertCount === 9, 'counts 6 capability events + resumed + checkpoint + retries');
            expect(summary.hasWarning === true, 'flags warning state');

            const dom = createDomHarness();
            try {
                await dom.render(React.createElement(convMod.ReplyMetricsPanel, { metrics }));
                const text = dom.container.textContent ?? '';
                expect(text.includes('思考档位被拒：xhigh → 降级为 high'), 'renders effort_rejected');
                expect(text.includes('模型拒绝工具声明'), 'renders tools_rejected');
                expect(text.includes('从断点续跑 3 轮'), 'renders resumedRounds');
                expect(text.includes('已保存 2 轮断点'), 'renders checkpointRounds');
                expect(text.includes('2 次轮次重试'), 'renders roundRetries');
                expect(text.includes('2026.12.01'), 'renders catalogVersion');
            } finally {
                await dom.dispose();
            }
        })
    );

    // Case 3: Bug #4 Fix — Reply Detail live polling via useLiveResource until terminal state
    results.push(
        await runCase('Bug #4 Fix: ReplyDetailPage polls via useLiveResource while generating and updates to terminal state', async () => {
            let replyFetches = 0;
            const liveReplyPayload = (): ReplyDetail => {
                replyFetches += 1;
                if (replyFetches === 1) {
                    return {
                        firstMessageId: 500,
                        userMessageId: 499,
                        rootId: 400,
                        commandType: 'chat',
                        generating: true,
                        versionCount: 0,
                        currentVersion: null,
                        versions: [],
                    };
                }
                return {
                    firstMessageId: 500,
                    userMessageId: 499,
                    rootId: 400,
                    commandType: 'chat',
                    generating: false,
                    versionCount: 1,
                    currentVersion: 1,
                    versions: [
                        {
                            versionId: 101,
                            createdAt: '2026-12-08T10:02:00.000Z',
                            model: 'claude-sonnet-4',
                            text: '这是最终生成的完整回复正文。',
                            thinkingText: null,
                            tools: {
                                mode: null,
                                toolUsage: [],
                                calls: [],
                                callLog: [],
                                toolCallsTruncated: 0,
                                sources: [{ uri: 'https://example.com/docs', title: '文档来源' }],
                                codeInterpreter: [],
                                searches: [],
                            },
                            agentStats: null,
                            errorMessage: null,
                            wasStoppedByUser: false,
                            attachments: [],
                            media: [],
                            hasModelParts: false,
                            metrics: makeMetric(),
                        },
                    ],
                };
            };

            const mePayload: MeResponse = {
                user: { id: 1, firstName: 'Owner', lastName: null, username: 'owner' },
                isOwner: true,
                authenticatedBy: 'web',
                globalDefaultModel: 'claude-sonnet-4',
                models: ['claude-sonnet-4'],
                chats: [
                    {
                        chatId: -100123,
                        type: 'supergroup',
                        title: '测试群',
                        username: null,
                        access: 'member',
                        model: 'claude-sonnet-4',
                        modelSource: 'chat',
                        paused: false,
                        settingsLocked: false,
                        openIssues: 0,
                        lastActivityAt: '2026-12-08T10:00:00.000Z',
                    },
                ],
                startTarget: null,
            };

            const api = apiMod.createPanelApiClient({
                fetchImpl: async (url) => {
                    if (url.includes('/api/me')) return jsonResponse(mePayload);
                    if (url.includes('/api/chats/-100123/replies/500')) return jsonResponse(liveReplyPayload());
                    if (url.includes('/api/shares')) return jsonResponse({ share: null });
                    return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
                },
            });

            const queryClient = queryMod.createPanelQueryClient();
            const manager = realtimeMod.createRealtimeManager({ api, sseEnabled: false, jitterRatio: 0 });
            const bridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
            const openedUrls: string[] = [];
            const originalOpenUrl = bridge.navigation.openUrl;
            const trackedBridge: HostBridgeLike = {
                ...bridge,
                navigation: {
                    ...bridge.navigation,
                    openUrl: (url, options) => {
                        openedUrls.push(url);
                        return originalOpenUrl(url, options);
                    },
                },
            };

            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(
                        hostMod.HostProvider,
                        { bridge: trackedBridge, autoStartThemeSync: false, autoReady: false },
                        React.createElement(
                            queryMod.PanelQueryProvider,
                            { queryClient, api },
                            React.createElement(
                                ReactRouter.MemoryRouter,
                                { initialEntries: ['/c/-100123/replies/500'] },
                                React.createElement(
                                    ReactRouter.Routes,
                                    null,
                                    React.createElement(ReactRouter.Route, {
                                        path: '/c/:chatId/replies/:firstMessageId',
                                        element: React.createElement(convMod.ReplyDetailPage, {
                                            realtimeManager: manager,
                                        }),
                                    })
                                )
                            )
                        )
                    )
                );

                await flushMicrotasks();

                const initialText = dom.container.textContent ?? '';
                expect(initialText.includes('正在生成中 · 实时更新'), 'shows live generating banner');
                expect(manager.getSnapshot().activeSubscriberCount === 1, 'subscribes to RealtimeManager while generating');

                // Trigger live poll cycle via RealtimeManager
                await React.act(async () => {
                    manager.refreshNow();
                });
                await flushMicrotasks();

                const finalText = dom.container.textContent ?? '';
                expect(finalText.includes('这是最终生成的完整回复正文。'), 'updates automatically to terminal reply text');
                expect(!finalText.includes('正在生成中 · 实时更新'), 'hides generating banner once terminal');
                expect(finalText.includes('从断点续跑 2 轮'), 'displays ReplyMetrics resumedRounds diagnostics');
                expect(finalText.includes('已保存 1 轮断点'), 'displays ReplyMetrics checkpointRounds diagnostics');
                expect(manager.getSnapshot().activeSubscriberCount === 0, 'unsubscribes once terminal state is reached');

                // Click external source link and verify it routes through HostBridge.navigation.openUrl (not target="_blank")
                const toolSectionButton = [...dom.container.querySelectorAll('button')].find((btn) =>
                    (btn.textContent ?? '').includes('工具')
                );
                if (toolSectionButton !== undefined) {
                    await clickElement(toolSectionButton);
                }
                const sourceLink = dom.container.querySelector('a[href="https://example.com/docs"]');
                expect(sourceLink !== null, 'renders source link inside tools panel');
                if (sourceLink !== null) {
                    expect(sourceLink.getAttribute('target') === null, 'does not use raw target="_blank"');
                    await clickElement(sourceLink);
                    expect(
                        openedUrls.includes('https://example.com/docs'),
                        'routes external source URL through HostBridge.navigation.openUrl'
                    );
                }
            } finally {
                manager.dispose();
                queryClient.clear();
                await dom.dispose();
            }
        })
    );

    // Case 4: Bug #5 Fix — WidgetView bidirectional postMessage handshake & zero-flicker theme sync
    results.push(
        await runCase('Bug #5 Fix: WidgetView handles widget-ready and syncs widget-theme without reloading iframe src', async () => {
            const bridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
            bridge.theme.setPreference('light');

            const widget: ReplyWidget = {
                mode: 'a2ui',
                htmlBytes: 1024,
                zlibBytes: 420,
                deliveredAs: 'widget',
                viewUrl: '/w/test-token-123',
                imageUrl: '/m/test-widget.png',
                shareUrl: null,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
            };

            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(
                        hostMod.HostProvider,
                        { bridge, autoStartThemeSync: true, autoReady: false },
                        React.createElement(convMod.WidgetView, { widget, hasImage: true })
                    )
                );

                const iframe = dom.container.querySelector('iframe');
                expect(iframe !== null, 'renders widget iframe');
                if (iframe !== null) {
                    expect(iframe.getAttribute('sandbox') === 'allow-scripts', 'enforces sandbox="allow-scripts" without allow-same-origin');
                    expect(iframe.getAttribute('src') === '/w/test-token-123?theme=light', 'initial src carries ?theme=light');

                    const postedMessages: unknown[] = [];
                    const fakeContentWindow = {
                        postMessage: (msg: unknown) => {
                            postedMessages.push(msg);
                        },
                    };
                    Object.defineProperty(iframe, 'contentWindow', {
                        value: fakeContentWindow,
                        configurable: true,
                    });

                    // Ignore foreign event.source
                    await dispatchWindowMessage({ type: 'k-on-bot:widget-height', height: 999 }, {});
                    expect(iframe.getAttribute('height') === '480', 'ignores height message from foreign source');

                    // Valid height message from iframe.contentWindow
                    await dispatchWindowMessage({ type: 'k-on-bot:widget-height', height: 732 }, fakeContentWindow);
                    expect(iframe.getAttribute('height') === '732', 'resizes iframe height on valid message');

                    // Bidirectional handshake: widget-ready triggers immediate k-on-bot:widget-theme postMessage
                    await dispatchWindowMessage(
                        { type: 'k-on-bot:widget-ready', version: 1, supportsThemeSync: true },
                        fakeContentWindow
                    );
                    expect(postedMessages.length >= 1, 'posts theme message immediately on widget-ready');
                    const firstThemeMsg = postedMessages[postedMessages.length - 1];
                    expect(
                        isPlainRecord(firstThemeMsg) && firstThemeMsg['type'] === 'k-on-bot:widget-theme',
                        'uses k-on-bot:widget-theme message type'
                    );
                    expect(
                        isPlainRecord(firstThemeMsg) && firstThemeMsg['theme'] === 'light',
                        'sends current light theme'
                    );
                    expect(
                        isPlainRecord(firstThemeMsg) && isPlainRecord(firstThemeMsg['themeVars']),
                        'includes sanitized themeVars'
                    );

                    // Switch the panel theme to dark -> posts dark theme WITHOUT mutating iframe src
                    const countBeforeSwitch = postedMessages.length;
                    await React.act(async () => {
                        bridge.theme.setPreference('dark');
                    });
                    await flushMicrotasks(2);

                    expect(postedMessages.length > countBeforeSwitch, 'posts updated theme on host theme change');
                    const darkMsg = postedMessages[postedMessages.length - 1];
                    expect(
                        isPlainRecord(darkMsg) &&
                            darkMsg['type'] === 'k-on-bot:widget-theme' &&
                            darkMsg['theme'] === 'dark',
                        'posts dark theme payload'
                    );
                    expect(
                        iframe.getAttribute('src') === '/w/test-token-123?theme=light',
                        'keeps initial iframe src unchanged for zero-flicker sync'
                    );
                }
            } finally {
                await dom.dispose();
            }
        })
    );

    // Case 5: ConversationDetailPage — Desktop Master-Detail, event-delegated menu, openUrl, batch exclude, stitch & export
    results.push(
        await runCase('ConversationDetailPage supports Master-Detail, event-delegated menu, openUrl, batch exclude, stitch & export', async () => {
            const originalMatchMedia = domWindow.matchMedia;
            Object.defineProperty(domWindow, 'matchMedia', {
                configurable: true,
                writable: true,
                value: (query: string) => ({
                    matches: query === '(min-width: 1024px)',
                    media: query,
                    addEventListener: () => {},
                    removeEventListener: () => {},
                }),
            });

            const treePayload: ConversationTreeResponse = {
                access: 'member',
                rootId: 10,
                triggerId: 10,
                generating: false,
                nodes: [
                    makeUserNode(10, 1, null, '你好，请帮我排查问题'),
                    makeBotNode(11, 2, 10, '这是排查结论与修复建议'),
                ],
            };

            const replyPayload: ReplyDetail = {
                firstMessageId: 11,
                userMessageId: 10,
                rootId: 10,
                commandType: 'chat',
                generating: false,
                versionCount: 1,
                currentVersion: 1,
                versions: [
                    {
                        versionId: 201,
                        createdAt: '2026-12-08T10:01:00.000Z',
                        model: 'claude-sonnet-4',
                        text: '右侧 Master-Detail 回复详情正文',
                        thinkingText: null,
                        tools: {
                            mode: null,
                            toolUsage: [],
                            calls: [],
                            callLog: [],
                            toolCallsTruncated: 0,
                            sources: [],
                            codeInterpreter: [],
                            searches: [],
                        },
                        agentStats: null,
                        errorMessage: null,
                        wasStoppedByUser: false,
                        attachments: [],
                        media: [],
                        hasModelParts: false,
                        metrics: makeMetric(),
                    },
                ],
            };

            const statsPayload: StatsResponse = {
                chatId: -100123,
                range: 'all',
                from: '2026-12-01T00:00:00.000Z',
                to: '2026-12-08T00:00:00.000Z',
                bucket: 'day',
                timeZone: 'Asia/Shanghai',
                kpis: {
                    priorityReplies: 0,
                    priorityRequestedRounds: 0,
                    priorityHitRounds: 0,
                    priorityHitRate: null,
                    strayPriorityRounds: 0,
                    replies: 2,
                    retries: 0,
                    retryRatio: 0,
                    triggerUsers: 1,
                    errorReplies: 0,
                    errorRate: 0,
                    firstChunkP50Ms: 650,
                    firstChunkP95Ms: 900,
                    durationP50Ms: 3200,
                    durationP95Ms: 4100,
                    toolCalls: 1,
                    toolFailures: 0,
                    toolFailureRate: 0,
                    avgRounds: 2,
                    avgToolCalls: 0.5,
                    repliesWithUsage: 2,
                    promptTokens: 3000,
                    cachedTokens: 1500,
                    cacheWriteTokens: 0,
                    outputTokens: 600,
                    thoughtsTokens: 100,
                    imageOutputTokens: 0,
                    avgPromptTokens: 1500,
                    avgOutputTokens: 300,
                    cacheHitRate: 0.5,
                    avgContextMessages: 4,
                    avgContextImages: 0,
                    costUsd: 0.02,
                    pricedReplyRatio: 1,
                },
                outcomes: { ok: 2, error: 0, stopped: 0, empty: 0 },
                models: [],
                costGroups: [],
                imageCostGroups: [],
                cost: { costUsd: 0.02, pricedReplyRatio: 1, imageCostUsd: null, imageGenerations: 0 },
                pricing: { version: '2026.12', checkedOn: '2026-12-08', sources: [], nextChanges: [], unpricedModels: [] },
                tools: [],
                errorKinds: [],
                chats: null,
                series: { buckets: [], replies: [], errors: [], byModel: [], byChat: null, byErrorKind: [] },
                recentErrors: [],
            };

            const modelViewPayload: ModelView = {
                at: 10,
                excludedReplyId: null,
                model: 'claude-sonnet-4',
                asModel: false,
                computedAt: '2026-12-08T10:05:00.000Z',
                systemPrompt: 'You are k-on-bot.',
                tools: ['web_search'],
                addendumTemplates: [],
                addendumCustom: false,
                turns: [{ role: 'user', parts: [{ type: 'text', text: '你好' }] }],
                numbers: [{ number: 1, messageId: 10 }],
            };

            const chatDetailPayload: ChatDetailResponse = {
                chat: {
                    chatId: -100123,
                    type: 'supergroup',
                    title: '工程师群',
                    username: null,
                    access: 'member',
                },
                effectiveModel: 'claude-sonnet-4',
                globalDefaultModel: 'claude-sonnet-4',
                effectiveGeminiPriority: false,
                globalGeminiPriority: false,
                geminiPriorityCanEnable: false,
                settings: {
                    model: 'claude-sonnet-4',
                    promptAddendum: null,
                    promptTemplateIds: [],
                    promptTemplatesAuto: true,
                    paused: false,
                    settingsLocked: false,
                    toolOverrides: {},
                    geminiPriority: false,
                    thinkingEffort: null,
                    richReplies: true,
                    notepadReadOnly: false,
                    updatedAt: '2026-12-08T10:00:00.000Z',
                    updatedBy: 1,
                },
                tools: [],
                thinkingEffortView: {
                    value: null,
                    source: 'model-default',
                    supported: false,
                    toggle: false,
                    options: [],
                    effectiveDefault: null,
                    enabledDefault: null,
                },
                notepadSummary: {
                    count: 0,
                    maxEntries: 50,
                    pinnedCount: 0,
                    toolEnabled: true,
                    readOnly: false,
                },
                summary: {
                    days: 7,
                    replies: 2,
                    errorReplies: 0,
                    errorRate: 0,
                    firstChunkP50Ms: 650,
                    costUsd: 0.02,
                    pricedReplyRatio: 1,
                },
                recentAudit: [],
            };

            const mePayload: MeResponse = {
                user: { id: 1, firstName: 'Owner', lastName: null, username: 'owner' },
                isOwner: true,
                authenticatedBy: 'web',
                globalDefaultModel: 'claude-sonnet-4',
                models: ['claude-sonnet-4', 'gemini-2.5-pro'],
                chats: [
                    {
                        chatId: -100123,
                        type: 'supergroup',
                        title: '工程师群',
                        username: null,
                        access: 'member',
                        model: 'claude-sonnet-4',
                        modelSource: 'chat',
                        paused: false,
                        settingsLocked: false,
                        openIssues: 0,
                        lastActivityAt: '2026-12-08T10:00:00.000Z',
                    },
                ],
                startTarget: null,
            };

            const recordedCalls: {
                batchBody: string | null;
                spliceBody: string | null;
                exportCalled: boolean;
            } = {
                batchBody: null,
                spliceBody: null,
                exportCalled: false,
            };
            const openedUrls: string[] = [];

            const api = apiMod.createPanelApiClient({
                fetchImpl: async (url, init) => {
                    if (url.includes('/api/me')) return jsonResponse(mePayload);
                    if (url === '/api/chats/-100123') return jsonResponse(chatDetailPayload);
                    if (url === '/api/chats/-100123/conversations/10') return jsonResponse(treePayload);
                    if (url === '/api/chats/-100123/replies/11') return jsonResponse(replyPayload);
                    if (url === '/api/chats/-100123/conversations/10/stats') return jsonResponse(statsPayload);
                    if (url.includes('/api/chats/-100123/conversations/10/model-view')) {
                        return jsonResponse(modelViewPayload);
                    }
                    if (url === '/api/chats/-100123/exclusions' && init?.method === 'POST') {
                        recordedCalls.batchBody = init.body ?? '';
                        const res: ExclusionBatchResponse = {
                            action: 'exclude',
                            changed: [10],
                            unchanged: [],
                            missing: [],
                            albumItems: [],
                        };
                        return jsonResponse(res);
                    }
                    if (url === '/api/chats/-100123/conversations/10/links' && init?.method === 'POST') {
                        recordedCalls.spliceBody = init.body ?? '';
                        const res: LinkSpliceResponse = {
                            attachedRoots: 1,
                            foreign: [],
                            missing: [],
                            alreadyInTree: [],
                            invalid: [],
                            notice: null,
                        };
                        return jsonResponse(res);
                    }
                    if (url.includes('/api/chats/-100123/conversations/10/export?format=md')) {
                        recordedCalls.exportCalled = true;
                        return new Response('# Exported Markdown', {
                            status: 200,
                            headers: {
                                'Content-Type': 'text/markdown; charset=utf-8',
                                'Content-Disposition': 'attachment; filename="conv-10.md"',
                            },
                        });
                    }
                    if (url.includes('/api/shares')) {
                        const share: ShareLink | null = null;
                        return jsonResponse({ share });
                    }
                    return jsonResponse({ error: { code: 'not_found', message: `unhandled ${url}` } }, 404);
                },
            });

            const queryClient = queryMod.createPanelQueryClient();
            const manager = realtimeMod.createRealtimeManager({ api, sseEnabled: false, jitterRatio: 0 });
            const baseBridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
            baseBridge.ui.registerConfirmRenderer(async () => true);

            const trackedBridge: HostBridgeLike = {
                ...baseBridge,
                navigation: {
                    ...baseBridge.navigation,
                    openUrl: (url) => {
                        openedUrls.push(url);
                        return 'telegram';
                    },
                },
            };

            const dom = createDomHarness();
            try {
                await dom.render(
                    React.createElement(
                        hostMod.HostProvider,
                        { bridge: trackedBridge, autoStartThemeSync: false, autoReady: false },
                        React.createElement(
                            queryMod.PanelQueryProvider,
                            { queryClient, api },
                            React.createElement(
                                ReactRouter.MemoryRouter,
                                { initialEntries: ['/c/-100123/conv/10'] },
                                React.createElement(
                                    ReactRouter.Routes,
                                    null,
                                    React.createElement(ReactRouter.Route, {
                                        path: '/c/:chatId/conv/:rootId',
                                        element: React.createElement(convMod.ConversationDetailPage, {
                                            realtimeManager: manager,
                                        }),
                                    })
                                )
                            )
                        )
                    )
                );

                await flushMicrotasks();

                // 1. Desktop Master-Detail: click bot node -> opens reply detail in right aside pane
                const masterAside = dom.container.querySelector('aside[aria-label="回复详情与诊断面板"]');
                expect(masterAside !== null, 'renders Desktop Master-Detail right pane');
                const botReplyBtn = dom.container.querySelector('[data-node-action="open-reply"]');
                expect(botReplyBtn !== null, 'renders clickable bot node body');
                if (botReplyBtn !== null) {
                    await clickElement(botReplyBtn);
                    await flushMicrotasks();
                    expect(
                        (masterAside?.textContent ?? '').includes('右侧 Master-Detail 回复详情正文'),
                        'loads selected bot reply inline inside Master-Detail right pane'
                    );
                }

                // 2. Event-delegated node action menu -> Telegram link routes via HostBridge.navigation.openUrl
                const menuTrigger = dom.container.querySelector('[data-node-action="open-menu"][data-message-id="10"]');
                expect(menuTrigger !== null, 'renders delegated node action menu trigger');
                if (menuTrigger !== null) {
                    await clickElement(menuTrigger);
                    await flushMicrotasks(2);
                    const openTgButton = [...dom.container.querySelectorAll('button')].find((btn) =>
                        (btn.textContent ?? '').includes('在 Telegram 中打开')
                    );
                    expect(openTgButton !== null && openTgButton !== undefined, 'opens shared Sheet menu via delegation');
                    if (openTgButton !== undefined) {
                        await clickElement(openTgButton);
                        expect(
                            openedUrls.includes('https://t.me/c/100123/10'),
                            'routes t.me/c/... link through HostBridge.navigation.openUrl'
                        );
                    }
                }

                // 3. Stitch flow (拼接对话)
                const stitchBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '拼接对话'
                );
                expect(stitchBtn !== undefined, 'shows 拼接对话 button');
                if (stitchBtn !== undefined) {
                    await clickElement(stitchBtn);
                    const textarea = dom.container.querySelector('textarea[aria-label="消息链接"]');
                    expect(textarea !== null, 'opens LinksForm textarea');
                    if (textarea !== null) {
                        await setInputValue(textarea, 'https://t.me/c/100123/88');
                        const submitStitch = [...dom.container.querySelectorAll('button')].find((btn) =>
                            (btn.textContent ?? '').startsWith('拼接 (')
                        );
                        if (submitStitch !== undefined) {
                            await clickElement(submitStitch);
                            await flushMicrotasks();
                            expect(
                                recordedCalls.spliceBody !== null && recordedCalls.spliceBody.includes('100123/88'),
                                'posts links to splice endpoint'
                            );
                        }
                    }
                }

                // 4. Export flow (Markdown)
                const exportBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '导出'
                );
                if (exportBtn !== undefined) {
                    await clickElement(exportBtn);
                    const mdBtn = [...dom.container.querySelectorAll('button')].find(
                        (btn) => btn.textContent?.trim() === '导出 Markdown'
                    );
                    if (mdBtn !== undefined) {
                        await clickElement(mdBtn);
                        await flushMicrotasks();
                        expect(recordedCalls.exportCalled === true, 'calls export endpoint and triggers download');
                    }
                }

                // 5. Batch exclusion flow (多选 -> 排除)
                const multiSelectBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '多选'
                );
                if (multiSelectBtn !== undefined) {
                    await clickElement(multiSelectBtn);
                    const firstCheckbox = dom.container.querySelector('button[role="checkbox"]');
                    if (firstCheckbox !== null) {
                        await clickElement(firstCheckbox);
                    }
                    const excludeBtn = [...dom.container.querySelectorAll('button')].find((btn) =>
                        (btn.textContent ?? '').startsWith('排除所选 1 条')
                    );
                    if (excludeBtn !== undefined) {
                        await clickElement(excludeBtn);
                        await flushMicrotasks();
                        expect(
                            recordedCalls.batchBody !== null && recordedCalls.batchBody.includes('"action":"exclude"'),
                            'posts batch exclusion payload'
                        );
                    }
                }

                // 5b. Tree /jb card is collapsed by default when no /jb session is active, and toggles from header
                expect(
                    dom.container.querySelector('section[aria-label="/jb 树级状态"]') === null,
                    'hides /jb card by default when no /jb strategy is loaded'
                );
                const jbToggleBtn = [...dom.container.querySelectorAll('button')].find(
                    (btn) => btn.textContent?.trim() === '展开 /jb'
                );
                expect(jbToggleBtn !== undefined, 'renders 展开 /jb toggle button in header');
                if (jbToggleBtn !== undefined) {
                    await clickElement(jbToggleBtn);
                    await flushMicrotasks();
                    expect(
                        dom.container.querySelector('section[aria-label="/jb 树级状态"]') !== null,
                        'clicking 展开 /jb reveals TreeJailbreakPanel'
                    );
                    const collapseBtn = [...dom.container.querySelectorAll('button')].find(
                        (btn) => btn.textContent?.trim() === '收起 /jb'
                    );
                    expect(collapseBtn !== undefined, 'toggle button switches to 收起 /jb when expanded');
                    if (collapseBtn !== undefined) {
                        await clickElement(collapseBtn);
                        await flushMicrotasks();
                        expect(
                            dom.container.querySelector('section[aria-label="/jb 树级状态"]') === null,
                            'clicking 收起 /jb hides TreeJailbreakPanel again'
                        );
                    }
                }

                // 6. Switch tabs: 平铺 / 统计 / 模型视角 (Owner-only)
                const statsTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(
                    (btn) => btn.textContent?.trim() === '统计'
                );
                if (statsTab !== undefined) {
                    await clickElement(statsTab);
                    await flushMicrotasks();
                    expect((dom.container.textContent ?? '').includes('概览指标'), 'renders ConversationStatsPanel');
                }

                const modelTab = [...dom.container.querySelectorAll('button[role="tab"]')].find(
                    (btn) => btn.textContent?.trim() === '模型视角'
                );
                expect(modelTab !== undefined, 'shows Owner-only 模型视角 tab for owner member');
                if (modelTab !== undefined) {
                    await clickElement(modelTab);
                    await flushMicrotasks();
                    expect((dom.container.textContent ?? '').includes('静态头'), 'renders ModelViewPanel');
                }
            } finally {
                Object.defineProperty(domWindow, 'matchMedia', {
                    configurable: true,
                    writable: true,
                    value: originalMatchMedia,
                });
                manager.dispose();
                queryClient.clear();
                await dom.dispose();
            }
        })
    );

    results.push(
        await runCase('non-owner member sees chat stats and reply detail pricing while runtime diagnostics stay owner-only', async () => {
            const chatConfigMod = await importV2<{ readonly ChatStatsPage: unknown }>(
                'webapp/src/features/chat-config/chat-stats-page.tsx'
            );

            const nonOwnerMe: MeResponse = {
                user: { id: 5001, firstName: 'Alice', lastName: null, username: 'alice' },
                isOwner: false,
                authenticatedBy: 'web',
                globalDefaultModel: 'claude-sonnet-4',
                models: ['claude-sonnet-4'],
                chats: [
                    {
                        chatId: -100123,
                        type: 'supergroup',
                        title: '成员群',
                        username: null,
                        access: 'member',
                        model: 'claude-sonnet-4',
                        modelSource: 'chat',
                        paused: false,
                        settingsLocked: false,
                        openIssues: 0,
                        lastActivityAt: '2026-12-08T10:00:00.000Z',
                    },
                ],
                startTarget: null,
            };

            const nonOwnerChatDetail: ChatDetailResponse = {
                chat: {
                    chatId: -100123,
                    type: 'supergroup',
                    title: '成员群',
                    username: null,
                    access: 'member',
                },
                effectiveModel: 'claude-sonnet-4',
                globalDefaultModel: 'claude-sonnet-4',
                effectiveGeminiPriority: false,
                globalGeminiPriority: false,
                geminiPriorityCanEnable: false,
                settings: {
                    model: 'claude-sonnet-4',
                    promptAddendum: null,
                    promptTemplateIds: [],
                    promptTemplatesAuto: true,
                    paused: false,
                    settingsLocked: false,
                    toolOverrides: {},
                    geminiPriority: false,
                    thinkingEffort: null,
                    richReplies: true,
                    notepadReadOnly: false,
                    updatedAt: '2026-12-08T10:00:00.000Z',
                    updatedBy: 1,
                },
                tools: [],
                thinkingEffortView: {
                    value: null,
                    source: 'model-default',
                    supported: false,
                    toggle: false,
                    options: [],
                    effectiveDefault: null,
                    enabledDefault: null,
                },
                notepadSummary: {
                    count: 0,
                    maxEntries: 50,
                    pinnedCount: 0,
                    toolEnabled: true,
                    readOnly: false,
                },
                summary: {
                    days: 7,
                    replies: 5,
                    errorReplies: 0,
                    errorRate: 0,
                    firstChunkP50Ms: 650,
                    costUsd: 1.23,
                    pricedReplyRatio: 1,
                },
                recentAudit: [],
            };

            const chatStatsPayload: StatsResponse = {
                chatId: -100123,
                range: '7d',
                from: '2026-12-01T00:00:00.000Z',
                to: '2026-12-08T10:00:00.000Z',
                bucket: 'day',
                timeZone: 'Asia/Shanghai',
                kpis: {
                    priorityReplies: 1,
                    priorityRequestedRounds: 1,
                    priorityHitRounds: 1,
                    priorityHitRate: 1,
                    strayPriorityRounds: 0,
                    replies: 5,
                    retries: 0,
                    retryRatio: 0,
                    triggerUsers: 2,
                    errorReplies: 0,
                    errorRate: 0,
                    firstChunkP50Ms: 600,
                    firstChunkP95Ms: 900,
                    durationP50Ms: 1800,
                    durationP95Ms: 2400,
                    toolCalls: 2,
                    toolFailures: 0,
                    toolFailureRate: 0,
                    avgRounds: 1.4,
                    avgToolCalls: 0.4,
                    repliesWithUsage: 5,
                    promptTokens: 12_000,
                    cachedTokens: 3_000,
                    cacheWriteTokens: 0,
                    outputTokens: 2_000,
                    thoughtsTokens: 500,
                    imageOutputTokens: 0,
                    avgPromptTokens: 2_400,
                    avgOutputTokens: 400,
                    cacheHitRate: 0.25,
                    avgContextMessages: 4,
                    avgContextImages: 0,
                    costUsd: 1.23,
                    pricedReplyRatio: 0.8,
                },
                outcomes: { ok: 5, error: 0, stopped: 0, empty: 0 },
                series: {
                    buckets: ['2026-12-08'],
                    replies: [5],
                    errors: [0],
                    byModel: [],
                    byChat: null,
                    byErrorKind: [],
                },
                models: [
                    {
                        model: 'claude-sonnet-4',
                        platform: 'anthropic',
                        replies: 4,
                        retries: 0,
                        errorReplies: 0,
                        errorRate: 0,
                        stoppedReplies: 0,
                        emptyReplies: 0,
                        firstChunkP50Ms: 600,
                        firstChunkP95Ms: 900,
                        durationP50Ms: 1800,
                        durationP95Ms: 2400,
                        outputCharsPerSecond: 40,
                        avgRounds: 1.2,
                        toolCalls: 2,
                        toolFailures: 0,
                        repliesWithUsage: 4,
                        promptTokens: 12_000,
                        cachedTokens: 3_000,
                        cacheWriteTokens: 0,
                        outputTokens: 2_000,
                        thoughtsTokens: 500,
                        imageOutputTokens: 0,
                        avgPromptTokens: 3_000,
                        avgOutputTokens: 500,
                        cacheHitRate: 0.25,
                        priorityReplies: 1,
                        priorityRequestedRounds: 1,
                        priorityHitRounds: 1,
                        priorityHitRate: 1,
                        strayPriorityRounds: 0,
                        costUsd: 1.11,
                        pricing: 'priced',
                        priorityAtStandardPrice: false,
                    },
                ],
                costGroups: [],
                imageCostGroups: [
                    {
                        model: 'imagen-4',
                        generations: 2,
                        generationsWithUsage: 2,
                        costUsd: 0.12,
                        pricing: 'priced',
                    },
                ],
                cost: {
                    costUsd: 1.23,
                    pricedReplyRatio: 0.8,
                    imageCostUsd: 0.12,
                    imageGenerations: 2,
                },
                pricing: {
                    version: '2026.12',
                    checkedOn: '2026-12-08',
                    sources: [],
                    nextChanges: [],
                    unpricedModels: ['unknown-model'],
                },
                tools: [],
                errorKinds: [],
                commandTypes: [
                    {
                        commandType: 'chat',
                        replies: 5,
                        errorReplies: 0,
                        errorRate: 0,
                        avgDurationMs: 1800,
                        costUsd: 0.5,
                    },
                ],
                recentErrors: [],
                chats: null,
            };

            const nonOwnerReply: ReplyDetail = {
                firstMessageId: 500,
                rootId: 100,
                userMessageId: 499,
                triggerUserId: 5001,
                commandType: 'chat',
                generating: false,
                versionCount: 1,
                currentVersion: 1,
                versions: [
                    {
                        versionId: 101,
                        createdAt: '2026-12-08T10:00:00.000Z',
                        model: 'claude-sonnet-4',
                        text: '成员可见回复正文',
                        thinkingText: null,
                        tools: {
                            mode: null,
                            toolUsage: [],
                            calls: [],
                            callLog: [],
                            toolCallsTruncated: 0,
                            sources: [],
                            codeInterpreter: [],
                            searches: [],
                        },
                        agentStats: null,
                        errorMessage: null,
                        wasStoppedByUser: false,
                        attachments: [],
                        media: [],
                        hasModelParts: false,
                        metrics: makeMetric({
                            costUsd: 0.014,
                            imageCostUsd: 0.004,
                            imageGenerations: 1,
                            pricing: 'priced',
                            priorityAtStandardPrice: false,
                        }),
                    },
                ],
            };

            const api = apiMod.createPanelApiClient({
                fetchImpl: async (url) => {
                    if (url.includes('/api/me')) return jsonResponse(nonOwnerMe);
                    if (url === '/api/chats/-100123') return jsonResponse(nonOwnerChatDetail);
                    if (url.startsWith('/api/stats?chatId=-100123')) return jsonResponse(chatStatsPayload);
                    if (url.includes('/api/chats/-100123/replies/500')) return jsonResponse(nonOwnerReply);
                    if (url.includes('/api/shares')) return jsonResponse({ share: null });
                    return jsonResponse({ error: { code: 'not_found', message: 'not found' } }, 404);
                },
            });

            // 1. Non-owner /c/-100123/stats renders all chat pricing blocks
            const statsQueryClient = queryMod.createPanelQueryClient();
            const statsDom = createDomHarness();
            try {
                await statsDom.render(
                    React.createElement(
                        hostMod.HostProvider,
                        {
                            bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                            autoStartThemeSync: false,
                            autoReady: false,
                        },
                        React.createElement(
                            queryMod.PanelQueryProvider,
                            { queryClient: statsQueryClient, api },
                            React.createElement(
                                ReactRouter.MemoryRouter,
                                { initialEntries: ['/c/-100123/stats'] },
                                React.createElement(
                                    ReactRouter.Routes,
                                    null,
                                    React.createElement(ReactRouter.Route, {
                                        path: '/c/:chatId/stats',
                                        element: React.createElement(chatConfigMod.ChatStatsPage),
                                    })
                                )
                            )
                        )
                    )
                );
                await flushMicrotasks();
                const text = statsDom.container.textContent ?? '';
                expect(text.includes('估算费用'), 'non-owner ChatStatsPage renders 估算费用 KPI');
                expect(text.includes('$1.23'), 'non-owner ChatStatsPage renders total costUsd');
                expect(text.includes('含生图 $0.12'), 'non-owner ChatStatsPage renders imageCostUsd in KPI');
                expect(text.includes('$1.11'), 'non-owner ChatStatsPage renders per-model costUsd');
                expect(text.includes('回复内生图费用'), 'non-owner ChatStatsPage renders image cost breakdown card');
                expect(text.includes('估算 $0.50'), 'non-owner ChatStatsPage renders commandType costUsd');
                expect(text.includes('未定价模型：unknown-model'), 'non-owner ChatStatsPage renders unpriced models note');
                expect(!text.includes('Priority 命中'), 'non-owner ChatStatsPage still hides owner-only Priority hit details');
            } finally {
                statsQueryClient.clear();
                await statsDom.dispose();
            }

            // 2. Non-owner /c/-100123/replies/500 renders cost badge without owner diagnostics
            const replyQueryClient = queryMod.createPanelQueryClient();
            const replyManager = realtimeMod.createRealtimeManager({ api, sseEnabled: false, jitterRatio: 0 });
            const replyDom = createDomHarness();
            try {
                await replyDom.render(
                    React.createElement(
                        hostMod.HostProvider,
                        {
                            bridge: hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document }),
                            autoStartThemeSync: false,
                            autoReady: false,
                        },
                        React.createElement(
                            queryMod.PanelQueryProvider,
                            { queryClient: replyQueryClient, api },
                            React.createElement(
                                ReactRouter.MemoryRouter,
                                { initialEntries: ['/c/-100123/replies/500'] },
                                React.createElement(
                                    ReactRouter.Routes,
                                    null,
                                    React.createElement(ReactRouter.Route, {
                                        path: '/c/:chatId/replies/:firstMessageId',
                                        element: React.createElement(convMod.ReplyDetailPage, {
                                            realtimeManager: replyManager,
                                        }),
                                    })
                                )
                            )
                        )
                    )
                );
                await flushMicrotasks();
                const text = replyDom.container.textContent ?? '';
                expect(text.includes('估算 $0.014'), 'non-owner ReplyDetailPage renders reply costUsd badge');
                expect(text.includes('含生图 $0.004'), 'non-owner ReplyDetailPage renders reply imageCostUsd in badge');
                expect(!text.includes('回复指标与运行时诊断'), 'non-owner ReplyDetailPage still hides owner runtime diagnostics panel');
            } finally {
                replyManager.dispose();
                replyQueryClient.clear();
                await replyDom.dispose();
            }
        })
    );
} finally {
    await domWindow.happyDOM.close();
    for (const [key, descriptor] of previousDescriptors) {
        if (descriptor === undefined) {
            Reflect.deleteProperty(globalThis, key);
        } else {
            Object.defineProperty(globalThis, key, descriptor);
        }
    }
    cssModuleHooks.deregister();
}

reportResults(results);
