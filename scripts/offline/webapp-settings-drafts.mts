/**
 * Offline unit tests for Mini App settings drafts, browser adapter, issue form rules
 * and generating-chat store:
 * - `webapp/src/addendum.ts` + `storage.ts`
 * - `webapp/src/model-draft.ts`
 * - `webapp/src/browser-web-app.ts`
 * - `webapp/src/pages/issues/issue-new/issue-form-rules.ts`
 * - `webapp/src/pages/conversations/conversation-list/generating-store.ts`
 *
 * Run: npx tsx scripts/offline/webapp-settings-drafts.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

interface MockMediaQueryList {
    matches: boolean;
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
    dispatchChange(nextMatches: boolean): void;
}

const storageMap = new Map<string, string>();
let storageThrows = false;
let confirmAnswer = true;
let closeCalls = 0;
const openCalls: Array<{ url: string; target?: string; features?: string }> = [];
const mediaListeners = new Set<() => void>();
let mockMediaQuery: MockMediaQueryList | null = null;
let exposeMatchMedia = true;

const createMockMediaQuery = (initialMatches: boolean): MockMediaQueryList => {
    const query: MockMediaQueryList = {
        matches: initialMatches,
        addEventListener: (_type, listener) => {
            mediaListeners.add(listener);
        },
        removeEventListener: (_type, listener) => {
            mediaListeners.delete(listener);
        },
        dispatchChange: (nextMatches: boolean) => {
            query.matches = nextMatches;
            for (const listener of mediaListeners) listener();
        },
    };
    return query;
};

const installWindow = (): void => {
    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
            localStorage: {
                getItem: (key: string): string | null => {
                    if (storageThrows) throw new Error('SecurityError: storage blocked');
                    return storageMap.get(key) ?? null;
                },
                setItem: (key: string, value: string): void => {
                    if (storageThrows) throw new Error('QuotaExceededError: storage full');
                    storageMap.set(key, value);
                },
                removeItem: (key: string): void => {
                    if (storageThrows) throw new Error('SecurityError: storage blocked');
                    storageMap.delete(key);
                },
            },
            matchMedia: exposeMatchMedia
                ? (_query: string): MockMediaQueryList | null => mockMediaQuery
                : undefined,
            open: (url: string, target?: string, features?: string) => {
                openCalls.push({ url, target, features });
                return null;
            },
            confirm: (_message?: string): boolean => confirmAnswer,
            close: (): void => {
                closeCalls += 1;
            },
        },
    });
};

installWindow();

const { clearAddendumDraft, restoreAddendumDraft, storeAddendumDraft } = await import(
    '../../webapp/src/addendum.ts'
);
const { MODEL_ID_MAX_LENGTH, modelDraftOf, resolveModelDraft } = await import(
    '../../webapp/src/model-draft.ts'
);
const { createBrowserWebApp } = await import('../../webapp/src/browser-web-app.ts');
const { issueRequestOf, missingIssueFieldsOf } = await import(
    '../../webapp/src/pages/issues/issue-new/issue-form-rules.ts'
);
const { ISSUE_BODY_MAX, ISSUE_TITLE_MAX } = await import('../../webapp/src/issues/issue-text.ts');
const {
    clearGeneratingChat,
    readGeneratingChatIds,
    setChatGenerating,
    subscribeGeneratingChatIds,
} = await import('../../webapp/src/pages/conversations/conversation-list/generating-store.ts');

const results: CaseResult[] = [];

results.push(
    await runCase('addendum drafts auto-clear on normalized equivalence and survive localStorage failures', async () => {
        storageMap.clear();
        storageThrows = false;
        const chatId = -100123456;

        // 1) No draft -> returns savedValue (or empty string when null)
        const emptyStart = restoreAddendumDraft(chatId, null);
        expect(emptyStart.text === '' && emptyStart.restoredFromDraft === false, 'null savedValue without draft');

        const savedStart = restoreAddendumDraft(chatId, 'be concise');
        expect(savedStart.text === 'be concise' && savedStart.restoredFromDraft === false, 'savedValue without draft');

        // 2) Storing an unsaved edit persists draft; restoring prefers draft
        storeAddendumDraft(chatId, 'line 1\r\nline 2  ', 'be concise');
        expect(storageMap.has(`draft:addendum:${chatId}`), 'different draft written to localStorage');
        const restored = restoreAddendumDraft(chatId, 'be concise');
        expect(
            restored.text === 'line 1\r\nline 2  ' && restored.restoredFromDraft === true,
            'unsaved draft wins over saved value'
        );

        // 3) Equivalence auto-clear on restore (CRLF -> LF & trim match savedValue)
        const equivalentRestore = restoreAddendumDraft(chatId, 'line 1\nline 2');
        expect(
            equivalentRestore.text === 'line 1\nline 2' && equivalentRestore.restoredFromDraft === false,
            'normalized equivalent draft is treated as saved'
        );
        expect(!storageMap.has(`draft:addendum:${chatId}`), 'equivalent draft auto-removed from storage on restore');

        // 4) Equivalence auto-clear on store (whitespace-only matches savedValue=null)
        storeAddendumDraft(chatId, 'temporary note', null);
        expect(storageMap.has(`draft:addendum:${chatId}`), 'non-empty draft stored when savedValue is null');
        storeAddendumDraft(chatId, '  \r\n\t ', null);
        expect(!storageMap.has(`draft:addendum:${chatId}`), 'blank draft auto-cleared when savedValue is null');

        // 5) clearAddendumDraft removes stored draft
        storeAddendumDraft(chatId, 'draft to clear', null);
        clearAddendumDraft(chatId);
        expect(!storageMap.has(`draft:addendum:${chatId}`), 'clearAddendumDraft drops key');

        // 6) localStorage errors degrade silently without throwing
        storageThrows = true;
        try {
            const fallback = restoreAddendumDraft(chatId, 'saved fallback');
            expect(
                fallback.text === 'saved fallback' && fallback.restoredFromDraft === false,
                'restoreAddendumDraft falls back to saved value when localStorage throws'
            );
            storeAddendumDraft(chatId, 'unsaved', 'saved fallback');
            clearAddendumDraft(chatId);
            expect(true, 'storeAddendumDraft and clearAddendumDraft swallow storage errors');
        } finally {
            storageThrows = false;
        }
    })
);

results.push(
    await runCase('modelDraftOf and resolveModelDraft handle unset/menu/custom and 64-code-point emoji limit', async () => {
        const models = ['gemini-3-flash-preview', 'gemini-3-pro-preview'] as const;

        expect(modelDraftOf(null, models).kind === 'unset', 'null maps to unset');

        const menuDraft = modelDraftOf('gemini-3-flash-preview', models);
        expect(menuDraft.kind === 'menu' && menuDraft.id === 'gemini-3-flash-preview', 'known id maps to menu');

        const customDraft = modelDraftOf('my-custom-model', models);
        expect(customDraft.kind === 'custom' && customDraft.text === 'my-custom-model', 'unknown id maps to custom');

        const unsetResolved = resolveModelDraft({ kind: 'unset' });
        expect(unsetResolved.ok && unsetResolved.value === null, 'unset resolves to null');

        const menuResolved = resolveModelDraft({ kind: 'menu', id: 'gemini-3-pro-preview' });
        expect(menuResolved.ok && menuResolved.value === 'gemini-3-pro-preview', 'menu resolves to its id');

        const emptyCustom = resolveModelDraft({ kind: 'custom', text: '   \t\n ' });
        expect(!emptyCustom.ok && emptyCustom.error === '请填写模型 id', 'blank custom text fails validation');

        const trimmedCustom = resolveModelDraft({ kind: 'custom', text: '  custom-v2  ' });
        expect(trimmedCustom.ok && trimmedCustom.value === 'custom-v2', 'custom text trims surrounding whitespace');

        // Surrogate-pair emojis: 64 code points = 128 UTF-16 code units, must be ACCEPTED
        const exact64Emojis = '😀'.repeat(MODEL_ID_MAX_LENGTH);
        expect(exact64Emojis.length === MODEL_ID_MAX_LENGTH * 2, '64 emojis have 128 UTF-16 code units');
        const resolved64 = resolveModelDraft({ kind: 'custom', text: `  ${exact64Emojis}  ` });
        expect(resolved64.ok && resolved64.value === exact64Emojis, '64 emoji code points pass the limit');

        const over65Emojis = '😀'.repeat(MODEL_ID_MAX_LENGTH + 1);
        const resolved65 = resolveModelDraft({ kind: 'custom', text: over65Emojis });
        expect(
            !resolved65.ok && resolved65.error === `模型 id 最多 ${MODEL_ID_MAX_LENGTH} 个字符`,
            '65 emoji code points are rejected'
        );
    })
);

results.push(
    await runCase('createBrowserWebApp degrades capabilities, tracks matchMedia theme events, and enforces noopener', async () => {
        mediaListeners.clear();
        openCalls.length = 0;
        closeCalls = 0;
        exposeMatchMedia = true;
        mockMediaQuery = createMockMediaQuery(true);
        installWindow();

        const darkApp = createBrowserWebApp();
        expect(darkApp.initData === '', 'browser adapter has empty initData');
        expect(darkApp.version === '0', 'version is 0');
        expect(darkApp.colorScheme === 'dark', 'initial colorScheme follows dark matchMedia');
        expect(darkApp.isVersionAtLeast('0') === false, 'isVersionAtLeast("0") is always false');
        expect(darkApp.isVersionAtLeast('6.0') === false, 'isVersionAtLeast("6.0") is always false');
        expect(darkApp.isVersionAtLeast('8.0') === false, 'isVersionAtLeast("8.0") is always false');

        // Subscribe and unsubscribe theme events
        let themeEvents = 0;
        const onTheme = (): void => {
            themeEvents += 1;
        };
        darkApp.onEvent('themeChanged', onTheme);
        mockMediaQuery.dispatchChange(false);
        expect(themeEvents === 1, 'themeChanged handler fires on matchMedia change');

        darkApp.offEvent('themeChanged', onTheme);
        mockMediaQuery.dispatchChange(true);
        expect(themeEvents === 1, 'unsubscribed themeChanged handler no longer fires');

        // openLink & openTelegramLink enforce noopener,noreferrer
        darkApp.openLink('https://example.com/doc');
        darkApp.openTelegramLink('https://t.me/somebot');
        expect(
            openCalls.length === 2 &&
                openCalls[0]?.url === 'https://example.com/doc' &&
                openCalls[0]?.target === '_blank' &&
                openCalls[0]?.features === 'noopener,noreferrer' &&
                openCalls[1]?.url === 'https://t.me/somebot' &&
                openCalls[1]?.target === '_blank' &&
                openCalls[1]?.features === 'noopener,noreferrer',
            'openLink and openTelegramLink open in new tab with noopener,noreferrer'
        );

        // showConfirm & close delegate to window
        confirmAnswer = false;
        let confirmReceived: boolean | undefined;
        darkApp.showConfirm('Delete?', (ok) => {
            confirmReceived = ok;
        });
        expect(confirmReceived === false, 'showConfirm forwards window.confirm result');
        darkApp.close();
        expect(closeCalls === 1, 'close delegates to window.close');

        // No-op chrome methods never throw
        darkApp.ready();
        darkApp.expand();
        darkApp.setHeaderColor('bg_color');
        darkApp.BackButton.show();
        darkApp.MainButton.setText('Save');
        darkApp.HapticFeedback.notificationOccurred('success');

        // Without window.matchMedia -> falls back to light colorScheme cleanly
        exposeMatchMedia = false;
        mockMediaQuery = null;
        installWindow();
        const noMatchMediaApp = createBrowserWebApp();
        expect(noMatchMediaApp.colorScheme === 'light', 'falls back to light when matchMedia is unavailable');
    })
);

results.push(
    await runCase('issue-form-rules validates required fields in order, trimmed boundaries and optional severity', async () => {
        const missingAll = missingIssueFieldsOf({ kind: null, severity: null, title: '  ', body: '\n\t' });
        expect(
            JSON.stringify(missingAll) === JSON.stringify(['类型', '标题', '正文']),
            `missingIssueFieldsOf reports all 3 in form order (got ${JSON.stringify(missingAll)})`
        );
        expect(
            issueRequestOf(-1001, { kind: null, severity: null, title: 'ok', body: 'ok' }) === null,
            'missing kind returns null request'
        );
        expect(
            issueRequestOf(-1001, { kind: 'bug', severity: null, title: '   ', body: 'ok' }) === null,
            'whitespace-only title returns null request'
        );
        expect(
            issueRequestOf(-1001, { kind: 'bug', severity: null, title: 'ok', body: '   ' }) === null,
            'whitespace-only body returns null request'
        );

        // Exact max lengths after trim pass; +1 fails
        const exactTitle = `  ${'t'.repeat(ISSUE_TITLE_MAX)}  `;
        const exactBody = `\n${'b'.repeat(ISSUE_BODY_MAX)}\n`;
        const validWithoutSeverity = issueRequestOf(-1001, {
            kind: 'bug',
            severity: null,
            title: exactTitle,
            body: exactBody,
        });
        expect(validWithoutSeverity !== null, 'trimmed text at exact max length succeeds');
        expect(
            validWithoutSeverity !== null &&
                validWithoutSeverity.title.length === ISSUE_TITLE_MAX &&
                validWithoutSeverity.body.length === ISSUE_BODY_MAX &&
                !('severity' in validWithoutSeverity),
            'trims fields and omits severity key when null'
        );

        const validWithSeverity = issueRequestOf(-1001, {
            kind: 'improvement',
            severity: 'high',
            title: ' title ',
            body: ' body ',
        });
        expect(
            validWithSeverity !== null &&
                validWithSeverity.chatId === -1001 &&
                validWithSeverity.kind === 'improvement' &&
                validWithSeverity.severity === 'high' &&
                validWithSeverity.title === 'title' &&
                validWithSeverity.body === 'body',
            'includes severity when selected'
        );

        expect(
            issueRequestOf(-1001, {
                kind: 'bug',
                severity: null,
                title: 't'.repeat(ISSUE_TITLE_MAX + 1),
                body: 'ok',
            }) === null,
            'title over ISSUE_TITLE_MAX returns null'
        );
        expect(
            issueRequestOf(-1001, {
                kind: 'bug',
                severity: null,
                title: 'ok',
                body: 'b'.repeat(ISSUE_BODY_MAX + 1),
            }) === null,
            'body over ISSUE_BODY_MAX returns null'
        );
    })
);

results.push(
    await runCase('generating-store skips redundant notifications, emits immutable sets, and unsubscribes cleanly', async () => {
        let notifyCount = 0;
        const unsubscribe = subscribeGeneratingChatIds(() => {
            notifyCount += 1;
        });

        try {
            const initialSet = readGeneratingChatIds();
            expect(initialSet.size === 0, 'starts empty');

            // Clearing an absent chat is a no-op (no notification, same reference)
            clearGeneratingChat(-1001);
            expect(notifyCount === 0 && readGeneratingChatIds() === initialSet, 'clearing absent chat is a no-op');

            // Adding a chat notifies once with a new Set reference
            setChatGenerating(-1001, true);
            const afterAdd = readGeneratingChatIds();
            expect(notifyCount === 1 && afterAdd !== initialSet && afterAdd.has(-1001), 'adding chat updates snapshot');

            // Setting true again is a no-op
            setChatGenerating(-1001, true);
            expect(notifyCount === 1 && readGeneratingChatIds() === afterAdd, 'redundant true does not re-notify');

            // Adding second chat keeps first
            setChatGenerating(-1002, true);
            expect(
                notifyCount === 2 && readGeneratingChatIds().has(-1001) && readGeneratingChatIds().has(-1002),
                'tracks multiple generating chats'
            );

            // Clearing one leaves the other
            clearGeneratingChat(-1001);
            expect(
                notifyCount === 3 && !readGeneratingChatIds().has(-1001) && readGeneratingChatIds().has(-1002),
                'clearGeneratingChat removes only the named chat'
            );

            // Unsubscribe stops notifications
            unsubscribe();
            clearGeneratingChat(-1002);
            expect(notifyCount === 3 && readGeneratingChatIds().size === 0, 'unsubscribed listener receives no more calls');
        } finally {
            unsubscribe();
            clearGeneratingChat(-1001);
            clearGeneratingChat(-1002);
        }
    })
);

reportResults(results);
