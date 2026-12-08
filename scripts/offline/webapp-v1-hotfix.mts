/**
 * Offline regression tests for Mini App v1 Batch 0A hotfixes:
 * - Bug #1: Browser-mode confirm dialog invokes window.confirm, blocks on Cancel,
 *   and fails closed (false) when confirm is unavailable or throws.
 * - Bug #2: Every className on chat-tasks, notepad, notepad-editor, and
 *   model-reconciliation pages maps to a real CSS selector in webapp/src/styles/.
 * - Bug #3: Rapid consecutive tool toggles sync updatedAt + overrides via
 *   detail.update before detail.refresh completes, preventing 409 races.
 * - Bug #7: webapp/scripts/build.mts bundles notepad and chat-tasks into
 *   page-settings without emitting stray page chunks.
 *
 * Run: npx tsx scripts/offline/webapp-v1-hotfix.mts
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import type {
    ApiResult,
    ChatDetailResponse,
    ChatSettings,
    ChatSettingsPatch,
    ChatSettingsResponse,
    ToolGroupEntry,
} from '../../webapp/src/api/index.ts';
import type { TelegramWebApp } from '../../webapp/src/telegram.ts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WEBAPP_ROOT = resolve(REPOSITORY_ROOT, 'webapp');

const tempDirs: string[] = [];
process.once('exit', () => {
    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

type ConfirmMock = ((message?: string) => boolean) | undefined;

const installMockWindow = (confirmFn: ConfirmMock): void => {
    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
            confirm: confirmFn,
            open: () => null,
            close: () => undefined,
        },
    });
};

// Install a baseline mock window before importing browser-web-app.ts
installMockWindow(() => false);

const { createBrowserWebApp } = await import('../../webapp/src/browser-web-app.ts');
const { confirmWithTelegram } = await import('../../webapp/src/telegram-features.ts');
const {
    applySavedToolSettings,
    commitToolOverrides,
    overridesAfterFlip,
    overridesAfterReset,
} = await import('../../webapp/src/pages/chat-tools/tool-overrides.ts');

const doNothing = (): void => undefined;

const createMockTelegramWebApp = (overrides: {
    version: string;
    isVersionAtLeast: (version: string) => boolean;
    showConfirm?: TelegramWebApp['showConfirm'];
}): TelegramWebApp => ({
    initData: 'query_id=AA&auth_date=1&hash=deadbeef',
    initDataUnsafe: {},
    themeParams: {},
    colorScheme: 'light',
    version: overrides.version,
    isVersionAtLeast: overrides.isVersionAtLeast,
    ready: doNothing,
    expand: doNothing,
    close: doNothing,
    setHeaderColor: doNothing,
    setBackgroundColor: doNothing,
    showConfirm: overrides.showConfirm ?? doNothing,
    enableClosingConfirmation: doNothing,
    disableClosingConfirmation: doNothing,
    enableVerticalSwipes: doNothing,
    disableVerticalSwipes: doNothing,
    BackButton: { show: doNothing, hide: doNothing, onClick: doNothing, offClick: doNothing },
    MainButton: {
        setText: doNothing,
        show: doNothing,
        hide: doNothing,
        enable: doNothing,
        disable: doNothing,
        showProgress: doNothing,
        hideProgress: doNothing,
        onClick: doNothing,
        offClick: doNothing,
    },
    HapticFeedback: { notificationOccurred: doNothing },
    openTelegramLink: doNothing,
    openLink: doNothing,
    onEvent: doNothing,
    offEvent: doNothing,
});

const collectCssFiles = (dir: string): string[] => {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...collectCssFiles(fullPath));
        } else if (entry.name.endsWith('.css')) {
            files.push(fullPath);
        }
    }
    return files;
};

/** Extracts CSS class selector names from stylesheet rules (ignoring comments and property values) */
const collectDefinedCssClasses = (stylesDir: string): Set<string> => {
    const defined = new Set<string>();
    const classSelectorRe = /\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g;
    for (const cssPath of collectCssFiles(stylesDir)) {
        const raw = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        // Only inspect selector segments outside `{ ... }` declaration blocks
        const selectorText = raw.replace(/\{[^}]*\}/g, '\n');
        for (const match of selectorText.matchAll(classSelectorRe)) {
            const className = match[1];
            if (className !== undefined) defined.add(className);
        }
    }
    return defined;
};

const extractStaticClassNames = (tsxSource: string): string[] => {
    const tokens: string[] = [];
    const attrRe = /\bclassName="([^"]+)"/g;
    for (const match of tsxSource.matchAll(attrRe)) {
        const rawValue = match[1];
        if (rawValue === undefined) continue;
        for (const token of rawValue.trim().split(/\s+/)) {
            if (token.length > 0) tokens.push(token);
        }
    }
    return tokens;
};

const createSampleChatDetail = (updatedAt: string): ChatDetailResponse => {
    const tools: ToolGroupEntry[] = [
        {
            key: 'history',
            tools: ['get_chat_history'],
            enabled: false,
            defaultEnabled: false,
            override: null,
            reason: null,
            blocked: false,
        },
        {
            key: 'notepad',
            tools: ['notepad_read', 'notepad_write'],
            enabled: true,
            defaultEnabled: true,
            override: null,
            reason: null,
            blocked: false,
        },
        {
            key: 'sms',
            tools: ['send_sms'],
            enabled: false,
            defaultEnabled: false,
            override: null,
            reason: '未配置短信服务',
            blocked: true,
        },
    ];
    return {
        chat: {
            chatId: -1001000000904,
            type: 'supergroup',
            title: 'Hotfix Test Group',
            username: 'hotfix_group',
            access: 'member',
        },
        settings: {
            model: null,
            promptAddendum: null,
            promptTemplateIds: null,
            promptTemplatesAuto: true,
            paused: false,
            settingsLocked: false,
            toolOverrides: null,
            geminiPriority: null,
            thinkingEffort: null,
            richReplies: true,
            notepadReadOnly: false,
            updatedAt,
            updatedBy: null,
        },
        effectiveModel: 'gemini-3-flash-preview',
        globalDefaultModel: 'gemini-3-flash-preview',
        effectiveGeminiPriority: false,
        globalGeminiPriority: false,
        geminiPriorityCanEnable: false,
        thinkingEffortView: {
            supported: true,
            toggle: false,
            effectiveDefault: 'medium',
            enabledDefault: null,
            options: [
                { value: 'low', label: '低' },
                { value: 'medium', label: '中' },
                { value: 'high', label: '高' },
            ],
            value: null,
            source: 'model-default',
        },
        tools,
        notepadSummary: {
            count: 0,
            pinnedCount: 0,
            maxEntries: 50,
            readOnly: false,
            toolEnabled: true,
        },
        summary: null,
        recentAudit: [],
    };
};

const results: CaseResult[] = [];

results.push(
    await runCase('Bug #1: browser confirm triggers window.confirm, Cancel blocks action, OK proceeds, and unavailable confirm fails closed', async () => {
        const seenMessages: string[] = [];
        let destructiveActionRan = 0;

        // 1) Browser mode + Cancel -> must NOT execute destructive action
        installMockWindow((message) => {
            seenMessages.push(message ?? '');
            return false;
        });
        const browserWebApp = createBrowserWebApp();
        const cancelled = await confirmWithTelegram(browserWebApp, '确定清空小本本？');
        if (cancelled) destructiveActionRan += 1;
        expect(cancelled === false, 'Cancel in browser confirm resolves false');
        expect(destructiveActionRan === 0, 'Cancel never executes destructive action');
        expect(
            seenMessages.length === 1 && seenMessages[0] === '确定清空小本本？',
            `window.confirm received exact prompt (got ${JSON.stringify(seenMessages)})`
        );

        // 2) Browser mode + OK -> executes action
        installMockWindow((message) => {
            seenMessages.push(message ?? '');
            return true;
        });
        const approved = await confirmWithTelegram(browserWebApp, '确定删除模板？');
        if (approved) destructiveActionRan += 1;
        expect(approved === true, 'OK in browser confirm resolves true');
        expect(destructiveActionRan === 1, 'OK proceeds with action');

        // 3) Browser mode + missing window.confirm -> fails closed (false)
        installMockWindow(undefined);
        const missingResult = await confirmWithTelegram(browserWebApp, '危险操作');
        expect(missingResult === false, 'missing window.confirm fails closed in confirmWithTelegram');

        let directShowConfirmResult: boolean | undefined;
        browserWebApp.showConfirm('危险操作', (confirmed) => {
            directShowConfirmResult = confirmed;
        });
        expect(directShowConfirmResult === false, 'missing window.confirm fails closed in browserWebApp.showConfirm');

        // 4) Browser mode + throwing window.confirm -> fails closed (false)
        installMockWindow(() => {
            throw new Error('Blocked by sandbox');
        });
        const throwingResult = await confirmWithTelegram(browserWebApp, '危险操作');
        expect(throwingResult === false, 'throwing window.confirm fails closed in confirmWithTelegram');

        let directThrowResult: boolean | undefined;
        browserWebApp.showConfirm('危险操作', (confirmed) => {
            directThrowResult = confirmed;
        });
        expect(directThrowResult === false, 'throwing window.confirm fails closed in browserWebApp.showConfirm');

        // 5) Telegram >= 6.2 uses Telegram native showConfirm (does not call window.confirm)
        let windowConfirmCalls = 0;
        installMockWindow(() => {
            windowConfirmCalls += 1;
            return true;
        });
        const tgMessages: string[] = [];
        const tgCancelApp = createMockTelegramWebApp({
            version: '6.2',
            isVersionAtLeast: () => true,
            showConfirm: (message, cb) => {
                tgMessages.push(message);
                cb?.(false);
            },
        });
        const tgCancelled = await confirmWithTelegram(tgCancelApp, 'TG 取消测试');
        expect(tgCancelled === false, 'Telegram showConfirm Cancel resolves false');
        expect(tgMessages[0] === 'TG 取消测试', 'Telegram showConfirm receives message');
        expect(windowConfirmCalls === 0, 'Telegram >= 6.2 does not fall back to window.confirm');

        const tgOkApp = createMockTelegramWebApp({
            version: '7.0',
            isVersionAtLeast: () => true,
            showConfirm: (_message, cb) => cb?.(true),
        });
        expect((await confirmWithTelegram(tgOkApp, 'TG 确认测试')) === true, 'Telegram showConfirm OK resolves true');

        // 6) Telegram >= 6.2 throwing showConfirm (e.g. WebAppPopupOpened) fails closed
        const tgThrowApp = createMockTelegramWebApp({
            version: '7.0',
            isVersionAtLeast: () => true,
            showConfirm: () => {
                throw new Error('WebAppPopupOpened');
            },
        });
        expect((await confirmWithTelegram(tgThrowApp, '双击测试')) === false, 'throwing Telegram showConfirm fails closed');

        // 7) Legacy Telegram < 6.2 never auto-approves; falls back to window.confirm and fails closed when unavailable
        installMockWindow(undefined);
        const legacyTgApp = createMockTelegramWebApp({
            version: '6.0',
            isVersionAtLeast: () => false,
        });
        expect(
            (await confirmWithTelegram(legacyTgApp, '旧版客户端测试')) === false,
            'legacy Telegram < 6.2 fails closed when window.confirm is unavailable'
        );
    })
);

results.push(
    await runCase('Bug #2: chat-tasks, notepad, notepad-editor, and model-reconciliation only use defined v1 CSS classes', () => {
        const definedClasses = collectDefinedCssClasses(resolve(WEBAPP_ROOT, 'src/styles'));
        const auditedPages = [
            'src/pages/chat-tasks/chat-tasks-page.tsx',
            'src/pages/notepad/notepad-page.tsx',
            'src/pages/notepad/notepad-editor-form.tsx',
            'src/pages/notepad/notepad-audit-section.tsx',
            'src/pages/model-catalog/model-reconciliation-card.tsx',
        ];
        const forbiddenClasses = new Set([
            'card',
            'row',
            'button-danger',
            'input',
            'textarea',
            'list-item',
            'button-link',
        ]);

        for (const relativePath of auditedPages) {
            const source = readFileSync(resolve(WEBAPP_ROOT, relativePath), 'utf8');
            const usedClasses = extractStaticClassNames(source);
            const undefinedClasses = usedClasses.filter((cls) => !definedClasses.has(cls));
            expect(
                undefinedClasses.length === 0,
                `${relativePath} has no undefined CSS classes (found: ${undefinedClasses.join(', ')})`
            );
            const forbiddenHits = usedClasses.filter((cls) => forbiddenClasses.has(cls));
            expect(
                forbiddenHits.length === 0,
                `${relativePath} has none of the retired broken classes (found: ${forbiddenHits.join(', ')})`
            );
            // Every button must carry either primary or secondary so background/contrast work in dark mode
            const buttonAttrRe = /\bclassName="(button(?:\s+[^"]*)?)"/g;
            for (const match of source.matchAll(buttonAttrRe)) {
                const value = match[1] ?? '';
                const tokens = value.trim().split(/\s+/);
                const hasVariant = tokens.includes('primary') || tokens.includes('secondary');
                expect(
                    hasVariant,
                    `${relativePath} button className="${value}" includes primary or secondary variant`
                );
            }
        }
    })
);

results.push(
    await runCase('Bug #3: rapid consecutive tool toggles sync updatedAt and overrides immediately without 409 conflict', async () => {
        const initialUpdatedAt = '2026-12-08T10:00:00.000Z';
        let cachedDetail = createSampleChatDetail(initialUpdatedAt);
        let serverSettings: ChatSettings = { ...cachedDetail.settings };
        let revision = 0;
        let refreshCalls = 0;
        const receivedPatches: ChatSettingsPatch[] = [];

        const patchChatSettings = async (
            _chatId: number,
            patch: ChatSettingsPatch
        ): Promise<ApiResult<ChatSettingsResponse>> => {
            receivedPatches.push(patch);
            if (patch.expectedUpdatedAt !== serverSettings.updatedAt) {
                return {
                    ok: false,
                    failure: {
                        kind: 'http',
                        status: 409,
                        code: 'conflict',
                        message: '设置已被他人修改，请刷新后重试',
                        retryAfterSeconds: null,
                    },
                };
            }
            revision += 1;
            const nextOverrides = patch.toolOverrides ?? null;
            serverSettings = {
                ...serverSettings,
                toolOverrides: nextOverrides,
                updatedAt: `2026-12-08T10:00:0${revision}.000Z`,
            };
            const nextTools = cachedDetail.tools.map((entry) => {
                const override = nextOverrides?.[entry.key] ?? null;
                return {
                    ...entry,
                    override,
                    enabled: entry.blocked ? false : (override ?? entry.defaultEnabled),
                };
            });
            return {
                ok: true,
                data: {
                    settings: { ...serverSettings },
                    effectiveModel: serverSettings.model ?? cachedDetail.globalDefaultModel,
                    tools: nextTools,
                    thinkingEffortView: cachedDetail.thinkingEffortView,
                },
            };
        };

        const updateDetail = (updater: (current: ChatDetailResponse) => ChatDetailResponse): void => {
            cachedDetail = updater(cachedDetail);
        };
        const refreshDetail = (): void => {
            // Intentionally keep refresh unresolved to simulate clicking again before GET returns
            refreshCalls += 1;
        };

        // 1) Toggle `history` ON (defaultEnabled=false -> override true)
        const historyGroup = cachedDetail.tools[0];
        expect(historyGroup !== undefined && historyGroup.key === 'history', 'history group exists');
        if (historyGroup === undefined) return;
        const firstOverrides = overridesAfterFlip(historyGroup, true, cachedDetail.settings.toolOverrides);
        const firstResult = await commitToolOverrides({
            chatId: cachedDetail.chat.chatId,
            nextOverrides: firstOverrides,
            expectedUpdatedAt: cachedDetail.settings.updatedAt,
            patchChatSettings,
            updateDetail,
            refreshDetail,
        });
        expect(firstResult.ok === true, 'first toggle succeeds');
        expect(
            cachedDetail.settings.updatedAt === '2026-12-08T10:00:01.000Z',
            `detail.settings.updatedAt synced immediately (got ${cachedDetail.settings.updatedAt})`
        );
        expect(
            cachedDetail.tools[0]?.override === true && cachedDetail.tools[0]?.enabled === true,
            'history tool group state reflects saved override immediately'
        );

        // 2) Immediately toggle `notepad` OFF before detail.refresh() resolves
        const notepadGroup = cachedDetail.tools[1];
        expect(notepadGroup !== undefined && notepadGroup.key === 'notepad', 'notepad group exists');
        if (notepadGroup === undefined) return;
        const secondOverrides = overridesAfterFlip(notepadGroup, false, cachedDetail.settings.toolOverrides);
        const secondResult = await commitToolOverrides({
            chatId: cachedDetail.chat.chatId,
            nextOverrides: secondOverrides,
            expectedUpdatedAt: cachedDetail.settings.updatedAt,
            patchChatSettings,
            updateDetail,
            refreshDetail,
        });
        expect(secondResult.ok === true, 'rapid second toggle succeeds without 409');
        expect(
            receivedPatches[1]?.expectedUpdatedAt === '2026-12-08T10:00:01.000Z',
            `second toggle sent fresh updatedAt (got ${String(receivedPatches[1]?.expectedUpdatedAt)})`
        );
        expect(
            cachedDetail.settings.toolOverrides?.history === true &&
                cachedDetail.settings.toolOverrides?.notepad === false,
            'second toggle preserved first override alongside second override'
        );

        // 3) Immediately reset `history` back to env default
        const resetOverrides = overridesAfterReset(historyGroup, cachedDetail.settings.toolOverrides);
        const thirdResult = await commitToolOverrides({
            chatId: cachedDetail.chat.chatId,
            nextOverrides: resetOverrides,
            expectedUpdatedAt: cachedDetail.settings.updatedAt,
            patchChatSettings,
            updateDetail,
            refreshDetail,
        });
        expect(thirdResult.ok === true, 'rapid third reset succeeds without 409');
        expect(
            receivedPatches[2]?.expectedUpdatedAt === '2026-12-08T10:00:02.000Z',
            'third toggle sent second save updatedAt'
        );
        expect(
            cachedDetail.settings.toolOverrides?.history === undefined &&
                cachedDetail.settings.toolOverrides?.notepad === false,
            'reset dropped only the reset group key'
        );
        expect(refreshCalls === 3, `refreshDetail called once per successful save (got ${refreshCalls})`);

        // 4) Failure path: stale updatedAt (external edit) returns 409 and does NOT mutate detail or refresh
        const snapshotBeforeConflict = cachedDetail;
        const conflictResult = await commitToolOverrides({
            chatId: cachedDetail.chat.chatId,
            nextOverrides: null,
            expectedUpdatedAt: '2026-12-08T09:59:59.000Z',
            patchChatSettings,
            updateDetail,
            refreshDetail,
        });
        expect(!conflictResult.ok && conflictResult.failure.kind === 'http' && conflictResult.failure.status === 409, 'external conflict returns 409');
        expect(cachedDetail === snapshotBeforeConflict, 'failed PATCH does not mutate cached detail');
        expect(refreshCalls === 3, 'failed PATCH does not trigger refresh');

        // 5) Blocked tool group stays enabled=false even if an override is present
        const withBlockedOverride = applySavedToolSettings(cachedDetail, {
            ...cachedDetail.settings,
            toolOverrides: { sms: true },
        });
        expect(
            withBlockedOverride.tools[2]?.override === true && withBlockedOverride.tools[2]?.enabled === false,
            'blocked tool group remains enabled=false'
        );

        // 6) Verify chat-tools-page.tsx is wired to commitToolOverrides + detail.update
        const chatToolsSource = readFileSync(
            resolve(WEBAPP_ROOT, 'src/pages/chat-tools/chat-tools-page.tsx'),
            'utf8'
        );
        expect(
            chatToolsSource.includes('commitToolOverrides') && chatToolsSource.includes('updateDetail: detail.update'),
            'chat-tools-page.tsx wires commitToolOverrides with detail.update'
        );
    })
);

results.push(
    await runCase('Bug #7: build.mts bundles notepad and chat-tasks into page-settings without stray chunks', () => {
        const buildScript = readFileSync(resolve(WEBAPP_ROOT, 'scripts/build.mts'), 'utf8');
        const settingsGroupMatch = buildScript.match(/name:\s*'page-settings',\s*test:\s*(\/[^\n]+\/)/);
        expect(settingsGroupMatch !== null, 'page-settings chunk group exists in webapp/scripts/build.mts');
        if (settingsGroupMatch !== null && settingsGroupMatch[1] !== undefined) {
            const patternBody = settingsGroupMatch[1].slice(1, -1);
            const settingsRe = new RegExp(patternBody);
            expect(
                settingsRe.test('/repo/webapp/src/pages/notepad/notepad-page.tsx'),
                'page-settings regex matches POSIX notepad path'
            );
            expect(
                settingsRe.test('C:\\repo\\webapp\\src\\pages\\chat-tasks\\chat-tasks-page.tsx'),
                'page-settings regex matches Windows chat-tasks path'
            );
        }

        const outDir = mkdtempSync(join(tmpdir(), 'konbot-webapp-chunk-'));
        tempDirs.push(outDir);
        try {
            const outcome = spawnSync('pnpm', ['--silent', '--dir', WEBAPP_ROOT, 'run', 'build'], {
                cwd: REPOSITORY_ROOT,
                env: { ...process.env, WEBAPP_OUT_DIR: outDir },
                encoding: 'utf8',
            });
            expect(
                outcome.status === 0,
                `webapp build succeeds into temp dir (status=${String(outcome.status)}, stderr=${outcome.stderr.trim()})`
            );
            const assetFiles = readdirSync(join(outDir, 'assets'));
            const hasPageSettings = assetFiles.some((name) => /^page-settings-.*\.js$/.test(name));
            const strayChunks = assetFiles.filter((name) => /^(notepad|chat-tasks).*\.js$/.test(name));
            expect(hasPageSettings, `emits page-settings chunk (assets: ${assetFiles.join(', ')})`);
            expect(
                strayChunks.length === 0,
                `no stray notepad/chat-tasks chunks emitted (found: ${strayChunks.join(', ')})`
            );
        } finally {
            rmSync(outDir, { recursive: true, force: true });
        }
    })
);

reportResults(results);
