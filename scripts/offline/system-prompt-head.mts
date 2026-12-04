/**
 * Offline cases for the cacheable static system prompt head: bot identity
 * env substitution and first-answer vs. retry static-head parity.
 *
 * Run: pnpm test:offline system-prompt-head
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
    type OfflineDb,
} from './harness.mts';
import {
    callbackUpdate,
    contextOf,
    createFakeTelegram,
    messageUpdate,
    quietly,
    startChatCompletionStub,
    systemPromptOf,
} from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';

/** The DeepSeek-shaped stub the retry static-head case runs against */
const deepseekStub = await startStubServer();

/**
 * The chat the retry static-head case replies in. On the tool whitelist (read
 * once into the tool config), so the harness issue tools are offered there.
 */
const TOOL_WHITELISTED_CHAT_ID = -1008800000001;
process.env.TOOL_CHAT_IDS = [process.env.TOOL_CHAT_IDS, String(TOOL_WHITELISTED_CHAT_ID)].filter(Boolean).join(',');
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.DEEPSEEK_API_URL = `${deepseekStub.url}/v1`;
process.env.DEEPSEEK_API_KEY = 'offline-stub';

/** Files a case writes; per process so concurrent runs never share a path */
const scratchDirectory = mkdtempSync(join(tmpdir(), 'kon-offline-system-prompt-'));
process.once('exit', () => rmSync(scratchDirectory, { recursive: true, force: true }));

const db: OfflineDb = await setupOfflineDb();

const restoreEnv = (key: string, previous: string | undefined): void => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
};

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        // The same prompt file is mounted into the production and the test
        // instance, which are different bots; a hardcoded handle made the test
        // bot introduce itself as the production one.
        name: 'the system prompt takes the bot identity from the env',
        body: async () => {
            const promptPath = join(scratchDirectory, 'offline-system-prompt.md');
            const previousSystemPromptFile = process.env.SYSTEM_PROMPT_FILE;
            const previousBotUserName = process.env.BOT_USER_NAME;
            const previousBotName = process.env.BOT_NAME;

            let visionPrompt = '';
            let blindPrompt = '';
            let visionRuntime = '';
            let blindRuntime = '';

            try {
                writeFileSync(
                    promptPath,
                    '你的 id 是 @{{BOT_USER_NAME}}，你的用户名是 {{BOT_NAME}}。{{UNKNOWN_VAR}}'
                );
                process.env.SYSTEM_PROMPT_FILE = promptPath;
                process.env.BOT_USER_NAME = 'WatchFirstBot';
                process.env.BOT_NAME = 'Test-KON';

                const { buildStaticSystemPrompt, buildRuntimeContext } = await import(
                    '../../src/ai/system-prompt/index.js'
                );
                // gemini sees images, deepseek-chat does not — the OCR note must follow
                visionPrompt = buildStaticSystemPrompt('gemini-3.1-pro-preview');
                blindPrompt = buildStaticSystemPrompt('deepseek-chat');
                visionRuntime = buildRuntimeContext('gemini-3.1-pro-preview', []);
                blindRuntime = buildRuntimeContext('deepseek-chat', []);
            } finally {
                rmSync(promptPath, { force: true });
                restoreEnv('SYSTEM_PROMPT_FILE', previousSystemPromptFile);
                restoreEnv('BOT_USER_NAME', previousBotUserName);
                restoreEnv('BOT_NAME', previousBotName);
            }

            expect(
                visionPrompt.includes('@WatchFirstBot') && visionPrompt.includes('你的用户名是 Test-KON'),
                `the running bot's own identity is substituted (got ${JSON.stringify(visionPrompt.slice(0, 200))})`
            );
            expect(
                !visionPrompt.includes('{{BOT_USER_NAME}}') && !visionPrompt.includes('{{BOT_NAME}}'),
                'no placeholder is left behind'
            );
            expect(
                visionPrompt.includes('{{UNKNOWN_VAR}}'),
                'a variable outside the allowlist is left verbatim rather than silently dropped'
            );
            expect(
                /当前时间：\d{4}\/\d{2}\/\d{2} \d{2}:\d{2} 周./.test(visionRuntime),
                `the current time is injected as YYYY/MM/DD HH:mm 周X (got ${JSON.stringify(visionRuntime.match(/当前时间：[^\n]*/)?.[0])})`
            );
            expect(
                visionRuntime.includes('当前模型：gemini-3.1-pro-preview') &&
                    blindRuntime.includes('当前模型：deepseek-chat'),
                'the current model id is injected'
            );
            expect(
                !visionPrompt.includes('当前时间：') && !visionPrompt.includes('当前模型：'),
                'the volatile runtime info stays out of the static (cacheable) system prompt'
            );
            expect(
                visionPrompt.includes('# 你收到的消息格式') && visionPrompt.includes('<<EOF'),
                'the built-in format protocol section is appended'
            );
            expect(
                !visionPrompt.includes('OCR') && blindPrompt.includes('OCR'),
                'the OCR fallback note is injected only for models that cannot see images'
            );
        },
    },
    {
        // The first answer and the retry map tool availability to the static
        // head's capability lines through one function now; the retry used to
        // keep its own copy, which had lost the harness issue line
        name: 'a retry sends the same static head as the first answer, harness issue line included',
        body: async () => {
            const { updateChatSettings } = await import('../../src/services/chat-settings-service.js');
            const { handleReply } = await import('../../src/reply/chat-handler.js');
            const { handleRetryRequest } = await import('../../src/reply/retry-handler.js');
            const { BotResponse } = await import('../../src/db/index.js');

            const chatId = TOOL_WHITELISTED_CHAT_ID;
            const userId = 1001;
            await updateChatSettings({ chatId, patch: { model: 'deepseek-flash' }, actor: { userId, isOwner: false } });

            const stub = await startChatCompletionStub(deepseekStub, '第一版');
            try {
                const userMessageId = takeMessageId();
                const text = '@AfterSchoolTeatimeBot 在吗';
                await db.saveMessage({ chatId, messageId: userMessageId, userId, date: new Date(), userName: 'Alice', message: text });
                const replyContext = contextOf(messageUpdate({ chatId, messageId: userMessageId, userId, text }), createFakeTelegram());
                await quietly(() => handleReply(replyContext, { mention: true }));
                const firstAnswerRequests = stub.requests.length;

                const response = await BotResponse.findOne({ where: { chatId, userMessageId } });
                if (!response) throw new Error('the first answer was not recorded');
                const retryContext = contextOf(
                    callbackUpdate({ chatId, messageId: response.messageId, userId, data: 'resp:retry' }),
                    createFakeTelegram()
                );
                await quietly(() => handleRetryRequest(retryContext, response.messageId));

                expect(
                    firstAnswerRequests > 0 && stub.requests.length > firstAnswerRequests,
                    `both the answer and the retry reached the model (got ${firstAnswerRequests} then ${stub.requests.length})`
                );
                const firstHead = systemPromptOf(stub.requests[0] ?? {});
                const retryHead = systemPromptOf(stub.requests[firstAnswerRequests] ?? {});
                expect(firstHead.includes('`harness_issue`'), 'the first answer offers harness issues in its head');
                expect(retryHead === firstHead, 'the retry sends the very same static head');
            } finally {
                await stub.close();
            }
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
await deepseekStub.close();
reportResults(results);
