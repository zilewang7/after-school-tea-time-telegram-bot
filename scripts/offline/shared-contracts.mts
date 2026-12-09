/**
 * Offline cases for Move 1 (L0 public-url / L2 chat-model) and Move 2
 * (single-source-of-truth shared contracts under `src/shared/contracts/`):
 *
 * - `tool-groups`: canonical keys, order, labels, hints, guard, and alignment
 *   between backend (`services/tool-overrides`) and frontend (`webapp/src/contracts`).
 * - `thinking-effort`: graded order, closed values, labels, normalization, and
 *   alignment with `config/model-capabilities` and `services/thinking-effort-values`.
 * - `chat-settings`: canonical keys, labels, guard, and alignment with
 *   `services/chat-settings-rules` and `panel/routes/settings-body`.
 * - `start-param`: encode/decode round-trip across all six target kinds,
 *   malformed inputs, and direct-link URL builders.
 * - `public-url` & `config/web-login`: env-driven panel and Mini App URLs.
 * - `services/chat-model`: `resolveChatModel` fallback chain.
 *
 * Run: npx tsx scripts/offline/shared-contracts.mts
 */
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';

process.env.DEFAULT_MODEL = 'contracts-env-default';

await setupOfflineDb();

const contracts = await import('../../src/shared/contracts/index.js');
const publicUrl = await import('../../src/shared/public-url.js');
const webLogin = await import('../../src/config/web-login.js');
const chatModel = await import('../../src/services/chat-model.js');
const chatSettingsService = await import('../../src/services/chat-settings-service.js');
const toolOverrides = await import('../../src/services/tool-overrides.js');
const thinkingValues = await import('../../src/services/thinking-effort-values.js');
const modelCapabilities = await import('../../src/config/model-capabilities.js');
const chatSettingsRules = await import('../../src/services/chat-settings-rules.js');
const settingsBody = await import('../../src/panel/routes/settings-body.js');
const panelStartParam = await import('../../src/panel/auth/start-param.js');
const shareUrls = await import('../../src/panel/share/share-urls.js');
const thinkingUrls = await import('../../src/panel/thinking/thinking-urls.js');
const miniAppLink = await import('../../src/cmd/commands/mini-app-link.js');
const widgetLinkFallback = await import('../../src/reply/widget-link-fallback.js');
const issueNotify = await import('../../src/services/harness-issue-notify.js');
const webappToolGroups = await import('../../webapp/src/contracts/index.ts');

type StartParamTarget = import('../../src/shared/contracts/index.js').StartParamTarget;

const withEnv = (patch: Record<string, string | undefined>, fn: () => void): void => {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(patch)) {
        previous.set(key, process.env[key]);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        fn();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const results: CaseResult[] = [];

results.push(
    await runCase('tool-groups contract is exhaustive and shared across backend and webapp', () => {
        expect(contracts.TOOL_GROUP_KEYS.length > 0, 'keys list is non-empty');
        expect(contracts.TOOL_GROUP_ORDER === contracts.TOOL_GROUP_KEYS, 'order aliases canonical keys');
        expect(toolOverrides.TOOL_GROUP_KEYS === contracts.TOOL_GROUP_KEYS, 'backend shares TOOL_GROUP_KEYS');
        expect(webappToolGroups.TOOL_GROUP_KEYS === contracts.TOOL_GROUP_KEYS, 'webapp shares TOOL_GROUP_KEYS');
        expect(webappToolGroups.TOOL_GROUP_ORDER === contracts.TOOL_GROUP_ORDER, 'webapp shares TOOL_GROUP_ORDER');
        expect(
            JSON.stringify(contracts.TOOL_GROUP_DOMAINS) ===
                JSON.stringify(['high_risk_cost', 'media_search', 'memory_schedule', 'delivery_ops']),
            'four canonical tool group domains'
        );

        const validDomains = new Set<string>(contracts.TOOL_GROUP_DOMAINS);
        for (const key of contracts.TOOL_GROUP_KEYS) {
            expect(contracts.isToolGroupKey(key), `${key} passes guard`);
            expect(contracts.TOOL_GROUP_LABELS[key].trim().length > 0, `${key} has a non-empty label`);
            expect(contracts.TOOL_GROUP_HINTS[key].trim().length > 0, `${key} has a non-empty hint`);
            expect(validDomains.has(contracts.toolGroupDomainOf(key)), `${key} maps to a canonical domain`);
            expect(webappToolGroups.toolGroupLabelOf(key) === contracts.TOOL_GROUP_LABELS[key], `${key} label matches`);
            expect(webappToolGroups.toolGroupHintOf(key) === contracts.TOOL_GROUP_HINTS[key], `${key} hint matches`);
        }
        expect(!contracts.isToolGroupKey('nonexistent_group'), 'unknown key fails guard');
    })
);

results.push(
    await runCase('thinking-effort contract aligns model-capabilities and thinking-effort-values', () => {
        expect(modelCapabilities.MODEL_EFFORTS === contracts.THINKING_EFFORT_ORDER, 'MODEL_EFFORTS shares order');
        expect(thinkingValues.THINKING_EFFORT_VALUES === contracts.THINKING_EFFORT_VALUES, 'backend shares values');
        expect(thinkingValues.THINKING_EFFORT_LABELS === contracts.THINKING_EFFORT_LABELS, 'backend shares labels');
        expect(contracts.THINKING_EFFORT_OFF === 'off', 'off constant is off');
        expect(
            contracts.THINKING_EFFORT_OFF_LABEL === contracts.THINKING_EFFORT_LABELS.off,
            'off label comes from labels map'
        );

        for (const value of contracts.THINKING_EFFORT_VALUES) {
            expect(contracts.isThinkingEffort(value), `${value} passes guard`);
            expect(contracts.thinkingEffortLabel(value) === contracts.THINKING_EFFORT_LABELS[value], `${value} label`);
            const normalized = contracts.normalizeThinkingEffort(value);
            expect(normalized.ok && normalized.value === value, `${value} normalizes cleanly`);
        }
        const nullNormalized = contracts.normalizeThinkingEffort(null);
        expect(nullNormalized.ok && nullNormalized.value === null, 'null normalizes to null');
        expect(!contracts.normalizeThinkingEffort('turbo').ok, 'unknown string is rejected');
        expect(!contracts.normalizeThinkingEffort(42).ok, 'non-string is rejected');
        expect(contracts.thinkingEffortLabel('turbo') === 'turbo', 'unknown display label falls back to raw value');
    })
);

results.push(
    await runCase('chat-settings contract aligns rules and PATCH body parser', () => {
        expect(chatSettingsRules.CHAT_SETTING_KEYS === contracts.CHAT_SETTING_KEYS, 'rules share CHAT_SETTING_KEYS');
        for (const key of contracts.CHAT_SETTING_KEYS) {
            expect(contracts.isChatSettingKey(key), `${key} passes guard`);
            expect(contracts.CHAT_SETTING_LABELS[key].trim().length > 0, `${key} has a non-empty label`);
        }
        expect(!contracts.isChatSettingKey('unknownKey'), 'unknown key fails guard');

        const body: Record<string, unknown> = {};
        for (const key of contracts.CHAT_SETTING_KEYS) body[key] = null;
        const shape = settingsBody.parseSettingsPatchShape(body);
        expect(
            JSON.stringify(shape.keys) === JSON.stringify(contracts.CHAT_SETTING_KEYS),
            'PATCH parser accepts every canonical key in canonical order'
        );
    })
);

results.push(
    await runCase('start-param codec round-trips every target kind and rejects malformed input', () => {
        const token = 'AbCdEfGhIjKlMnOpQrStUvWx';
        const targets: readonly StartParamTarget[] = [
            { kind: 'chat', chatId: -1001234567890 },
            { kind: 'chat', chatId: 4242 },
            { kind: 'conversation', chatId: -1001234567890, rootId: 987 },
            { kind: 'issue', issueId: 42 },
            { kind: 'reply', chatId: -1001234567890, firstMessageId: 1234 },
            { kind: 'share', token },
            { kind: 'thinking', token },
            { kind: 'search', token },
            { kind: 'toolLog', token },
            { kind: 'tools' },
            { kind: 'templates' },
            { kind: 'myShares' },
            { kind: 'sessions' },
            { kind: 'ops' },
            ...contracts.OPS_START_SUBTABS.map((subtab): StartParamTarget => ({ kind: 'ops', subtab })),
            ...contracts.CHAT_SUB_PAGES.map(
                (page): StartParamTarget => ({ kind: 'chatSub', chatId: -1001234567890, page })
            ),
            { kind: 'workspace', chatId: -1001234567890, rootId: 321 },
        ];
        for (const target of targets) {
            const encoded = contracts.encodeStartParam(target);
            expect(/^[A-Za-z0-9_-]{1,512}$/.test(encoded), `"${encoded}" uses only Telegram Direct Link chars`);
            const decoded = contracts.decodeStartParam(encoded);
            expect(
                JSON.stringify(decoded) === JSON.stringify(target),
                `${target.kind} round-trips via "${encoded}"`
            );
            expect(
                JSON.stringify(panelStartParam.parseStartParam(encoded)) === JSON.stringify(target),
                `panel parseStartParam matches for "${encoded}"`
            );
        }

        expect(contracts.isStartParamToken(token), 'valid base64url token accepted');
        expect(!contracts.isStartParamToken('short'), 'short token rejected');
        expect(!contracts.isStartParamToken('bad!token_1234567890'), 'invalid char rejected');
        for (const bad of [
            '',
            null,
            undefined,
            'c0',
            'c1_0',
            'r0_5',
            's123',
            't123',
            'g123',
            'x42',
            'ops_',
            'ops_unknown',
            'cu0',
            'cz123',
            'cw0_1',
            'cw1_0',
            'tools_extra',
        ]) {
            expect(contracts.decodeStartParam(bad) === null, `malformed "${String(bad)}" returns null`);
        }
    })
);

results.push(
    await runCase('public-url, web-login, and Direct Link builders agree on env URLs', () => {
        const token = 'AbCdEfGhIjKlMnOpQrStUvWx';
        withEnv(
            {
                WEBAPP_PUBLIC_URL: 'https://panel.example.com///',
                BOT_USER_NAME: 'TestBot',
                WEBAPP_BOT_SHORT_NAME: 'app',
                WEB_LOGIN: '1',
            },
            () => {
                expect(publicUrl.webappPublicUrl() === 'https://panel.example.com', 'trailing slashes trimmed');
                expect(webLogin.webLoginPublicUrl() === 'https://panel.example.com', 'webLoginPublicUrl matches');
                expect(webLogin.webLoginSecureCookies(), 'https enables secure cookies');
                expect(publicUrl.miniAppShortName() === 'app', 'custom short name read');
                expect(publicUrl.miniAppPanelLink() === 'https://t.me/TestBot/app', 'panel link');
                expect(shareUrls.miniAppPanelLink() === 'https://t.me/TestBot/app', 'share-urls re-export matches');
                expect(webLogin.webLoginMiniAppLink() === 'https://t.me/TestBot/app', 'web-login uses shared helper');
                expect(webLogin.webLoginBotChatLink() === 'https://t.me/TestBot', 'bot chat link');
                expect(
                    publicUrl.miniAppDirectLink('c-100') === 'https://t.me/TestBot/app?startapp=c-100',
                    'direct link with startapp'
                );
                expect(
                    miniAppLink.miniAppDirectLink('c-100') === 'https://t.me/TestBot/app?startapp=c-100',
                    'cmd miniAppDirectLink shares implementation'
                );
                expect(
                    shareUrls.miniAppShareLink(token) === `https://t.me/TestBot/app?startapp=s${token}`,
                    'share link uses codec'
                );
                expect(
                    thinkingUrls.thinkingMiniAppDeepLink(token) === `https://t.me/TestBot/app?startapp=t${token}`,
                    'thinking link uses codec'
                );
                expect(
                    issueNotify.issuePanelLink(7) === 'https://t.me/TestBot/app?startapp=i7',
                    'issue link uses codec'
                );
                expect(
                    widgetLinkFallback.miniAppReplyLink({
                        botUsername: 'TestBot',
                        shortName: 'app',
                        chatId: -1001,
                        firstMessageId: 55,
                    }) === 'https://t.me/TestBot/app?startapp=r-1001_55',
                    'widget reply link uses codec'
                );
            }
        );

        withEnv(
            {
                WEBAPP_PUBLIC_URL: 'http://localhost:3000',
                BOT_USER_NAME: '',
                WEBAPP_BOT_SHORT_NAME: '',
                WEB_LOGIN: '0',
            },
            () => {
                expect(!webLogin.webLoginEnabled(), 'WEB_LOGIN=0 disables web login');
                expect(!webLogin.webLoginSecureCookies(), 'http drops Secure cookie flag');
                expect(publicUrl.miniAppShortName() === 'panel', 'unset short name defaults to panel');
                expect(publicUrl.miniAppPanelLink() === null, 'missing bot username returns null');
                expect(webLogin.webLoginMiniAppLink() === null, 'webLoginMiniAppLink returns null');
                expect(webLogin.webLoginBotChatLink() === null, 'webLoginBotChatLink returns null');
            }
        );
    })
);

results.push(
    await runCase('services/chat-model resolves chat override -> global default -> env default', async () => {
        await chatSettingsService.loadChatSettingsCache();
        const chatId = -99001122;
        expect(chatModel.resolveChatModel(chatId) === 'contracts-env-default', 'falls back to env default');

        await chatSettingsService.updateGlobalDefaultModel('global-contract-model', { userId: 1, isOwner: true });
        expect(chatModel.resolveChatModel(chatId) === 'global-contract-model', 'falls back to global setting');

        await chatSettingsService.updateChatSettings({
            chatId,
            patch: { model: 'chat-specific-model' },
            actor: { userId: 1, isOwner: true },
        });
        expect(chatModel.resolveChatModel(chatId) === 'chat-specific-model', 'chat setting wins');

        await chatSettingsService.updateChatSettings({
            chatId,
            patch: { model: null },
            actor: { userId: 1, isOwner: true },
        });
        expect(chatModel.resolveChatModel(chatId) === 'global-contract-model', 'clearing chat setting restores global');
    })
);

results.push(
    await runCase('shared/contracts/rich-answer-blocks parses blocks and maps media consistently', async () => {
        const blocksContract = await import('../../src/shared/contracts/rich-answer-blocks.js');
        const markdown = [
            '## 标题',
            '',
            '第一段\\',
            '第二行',
            '',
            '![](tg://photo?id=img2 "图二 &quot;说明&quot;")',
            '',
            '> ![](tg://photo?id=img1)',
            '',
            '```ts',
            '![](tg://photo?id=ignored)',
            '```',
        ].join('\n');
        const media = [
            { id: 'img1', placement: 'inline' as const, caption: '第一张' },
            { id: 'img2', placement: 'inline' as const, caption: null },
            { id: null, placement: 'attachment' as const, caption: null },
        ];
        const ids = blocksContract.snapshotMediaIds(markdown);
        expect(ids.join(',') === 'img2,img1', `extracts non-fenced ids in order (got ${ids.join(',')})`);
        const parsed = blocksContract.parseRichAnswerBlocks(markdown, media);
        const referenced = blocksContract.referencedRichMediaIndexes(parsed);
        const unreferenced = blocksContract.unreferencedRichMediaIndexes(parsed, media.length);
        expect(referenced.join(',') === '0,1', `referenced indexes ascending (got ${referenced.join(',')})`);
        expect(unreferenced.join(',') === '2', `attachment stays unreferenced (got ${unreferenced.join(',')})`);
        expect(
            blocksContract.withoutDanglingHardBreak('abc\\') === 'abc'
                && blocksContract.withoutDanglingHardBreak('abc\\\\') === 'abc\\\\',
            'strips only odd trailing backslash'
        );
    })
);

results.push(
    await runCase('src/shared/contracts/** stays pure zero-dependency across the 5 domain subdirs', async () => {
        const { existsSync, readdirSync, readFileSync, statSync } = await import('node:fs');
        const { dirname, join, relative, resolve, sep } = await import('node:path');
        const contractsDir = resolve(process.cwd(), 'src/shared/contracts');

        const requiredSubdirs = ['core', 'chat', 'studio', 'ops', 'realtime'] as const;
        for (const subdir of requiredSubdirs) {
            const subdirPath = join(contractsDir, subdir);
            expect(existsSync(subdirPath) && statSync(subdirPath).isDirectory(), `subdir "${subdir}/" exists`);
            expect(existsSync(join(subdirPath, 'index.ts')), `subdir "${subdir}/index.ts" exists`);
        }

        const collectTsFiles = (dir: string): string[] => {
            const collected: string[] = [];
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const fullPath = join(dir, entry.name);
                if (entry.isDirectory()) {
                    collected.push(...collectTsFiles(fullPath));
                } else if (entry.isFile() && entry.name.endsWith('.ts')) {
                    collected.push(fullPath);
                }
            }
            return collected;
        };

        const files = collectTsFiles(contractsDir).sort();
        expect(files.length >= 25, `expected recursive contract files across 5 subdirs (got ${files.length})`);

        const importPattern = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g;
        const violations: string[] = [];
        const contractsPrefix = `${contractsDir}${sep}`;

        for (const filePath of files) {
            const relFile = relative(contractsDir, filePath);
            const source = readFileSync(filePath, 'utf8');
            const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

            for (const match of withoutComments.matchAll(importPattern)) {
                const specifier = match[1] ?? '';
                if (!/^\.\.?\/[a-z0-9_./-]+\.js$/.test(specifier)) {
                    violations.push(`${relFile} -> non-relative or non-.js specifier "${specifier}"`);
                    continue;
                }
                const targetTs = resolve(dirname(filePath), specifier.replace(/\.js$/, '.ts'));
                if (!targetTs.startsWith(contractsPrefix)) {
                    violations.push(`${relFile} -> escapes src/shared/contracts/ via "${specifier}"`);
                    continue;
                }
                if (!existsSync(targetTs)) {
                    violations.push(`${relFile} -> missing target "${specifier}"`);
                }
            }

            if (/\bprocess\.env\b|\b(?:window|document)\s*\.|\bnode:/.test(withoutComments)) {
                violations.push(`${relFile} references runtime global or node: API`);
            }
            if (/\bexport\s+default\b/.test(withoutComments)) {
                violations.push(`${relFile} uses export default`);
            }

            if (relFile === 'index.ts' || relFile.endsWith(`${sep}index.ts`)) {
                // Every index.ts must contain only re-export statements (no runtime logic)
                const strippedExports = withoutComments
                    .replace(/export\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+['"][^'"]+['"]\s*;/g, '')
                    .trim();
                if (strippedExports.length > 0) {
                    violations.push(`${relFile} contains non-re-export code: ${strippedExports.slice(0, 60)}`);
                }
            }
        }
        expect(violations.length === 0, `contracts purity violations: ${violations.join('; ')}`);
    })
);

results.push(
    await runCase('shared contracts enforce version=2, 10 error codes + detailCodes, addendum, prompt templates, and issues', async () => {
        const errors = await import('../../src/shared/contracts/core/errors.js');
        const version = await import('../../src/shared/contracts/core/version.js');
        const addendum = await import('../../src/shared/contracts/chat/addendum.js');
        const templates = await import('../../src/shared/contracts/chat/prompt-templates.js');
        const issues = await import('../../src/shared/contracts/ops/issues.js');

        // Contract version
        expect(version.PANEL_CONTRACT_VERSION === 2, 'PANEL_CONTRACT_VERSION is 2');
        expect(contracts.PANEL_CONTRACT_VERSION === 2, 'root barrel re-exports PANEL_CONTRACT_VERSION === 2');
        expect(
            contracts.PANEL_CONTRACT_VERSION_HEADER === 'X-Panel-Contract-Version',
            'version header constant matches'
        );

        // Error codes (strictly 10 canonical codes preserved)
        expect(errors.PANEL_ERROR_CODES.length === 10, '10 panel error codes');
        expect(contracts.PANEL_ERROR_CODES.length === 10, 'root barrel preserves 10 error codes');
        expect(errors.parsePanelErrorCode('locked') === 'locked', 'parses known code');
        expect(errors.parsePanelErrorCode('unknown') === null, 'rejects unknown code');
        expect(errors.parsePanelErrorDetailCode('etag_mismatch') === 'etag_mismatch', 'parses known detail code');
        expect(errors.parsePanelErrorDetailCode('unknown') === null, 'rejects unknown detail code');

        // Addendum
        expect(addendum.estimateAddendumTokensOfText(null) === 0, 'null addendum -> 0 tokens');
        expect(addendum.estimateAddendumTokens(10) === 13, '10 code points -> 13 tokens');
        expect(addendum.promptAddendumValueOf('  a\r\nb  ') === 'a\nb', 'normalizes CRLF and trims');

        // Prompt templates: newline/control char in name & astral emoji code points in pattern
        expect(!templates.normalizeTemplateName('行一\n行二').ok, 'rejects newline in template name');
        expect(!templates.normalizeTemplateName('a\u0007b').ok, 'rejects C0 control in template name');

        // 64 astral emoji = 64 code points (128 UTF-16 code units): valid under countCodePoints!
        const emoji64 = '😀'.repeat(templates.MODEL_PATTERN_MAX_LENGTH);
        const emoji65 = '😀'.repeat(templates.MODEL_PATTERN_MAX_LENGTH + 1);
        expect(templates.normalizeModelPatterns([emoji64]).ok, '64 emoji code points accepted');
        expect(!templates.normalizeModelPatterns([emoji65]).ok, '65 emoji code points rejected');

        // Issues
        expect(issues.parseHarnessIssueKind('bug') === 'bug', 'parses issue kind');
        expect(issues.parseHarnessIssueKind('other') === null, 'rejects unknown issue kind');
        expect(issues.normalizeIssueNoteText('  hi\r\nthere  ') === 'hi\nthere', 'normalizes issue note');
    })
);

results.push(
    await runCase('rich-answer-blocks parses HTML tg-spoiler photo blocks and extracts snapshotMediaIds', async () => {
        const { parseRichAnswerBlocks, snapshotMediaIds } = await import(
            '../../src/shared/contracts/chat/rich-answer-blocks.js'
        );
        const snapshot = [
            '前文。',
            '',
            '<img src="tg://photo?id=img1" tg-spoiler/>',
            '',
            '<figure><img src="tg://photo?id=img2" tg-spoiler/><figcaption><b>剧透</b> 说明</figcaption></figure>',
            '',
            '![](tg://photo?id=img3 "普通图")',
        ].join('\n');
        const ids = snapshotMediaIds(snapshot);
        expect(JSON.stringify(ids) === JSON.stringify(['img1', 'img2', 'img3']), `extracts all three ids (got ${JSON.stringify(ids)})`);
        const blocks = parseRichAnswerBlocks(snapshot, [
            { id: 'img1', placement: 'inline', caption: null },
            { id: 'img2', placement: 'inline', caption: '**剧透** 说明' },
            { id: 'img3', placement: 'inline', caption: '普通图' },
        ]);
        const photos = blocks.filter((b) => b.kind === 'photo');
        expect(photos.length === 3, `three photo blocks parsed (got ${photos.length})`);
        expect(photos[0]?.spoiler === true && photos[0]?.mediaIndex === 0, 'bare tg-spoiler img parsed with spoiler:true');
        expect(photos[1]?.spoiler === true && photos[1]?.mediaIndex === 1, 'figure tg-spoiler parsed with spoiler:true');
        expect(photos[2]?.spoiler === undefined && photos[2]?.mediaIndex === 2, 'plain markdown photo has no spoiler');
    })
);

reportResults(results);
