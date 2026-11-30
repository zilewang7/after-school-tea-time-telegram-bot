/**
 * Offline regression cases for P0-2: `platform-factory` initializes platforms
 * lazily on first `getPlatform` call instead of eagerly at module load, and
 * never caches failed initializations.
 *
 * Run: pnpm test:offline platform-factory-lazy
 */
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';
import { startStubServer } from './support/stub-server.mts';

const PLATFORM_ENV_KEYS = [
    'GEMINI_API_KEY',
    'GEMINI_API_URL',
    'GEMINI_LARGE_MEDIA_API_KEY',
    'GEMINI_LARGE_MEDIA_API_URL',
    'GEMINI_IMAGE_API_KEY',
    'GEMINI_IMAGE_API_URL',
    'GOOGLE_CLOUD_PROJECT',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'OPENCODE_GO_API_KEY',
    'OPENAI_API_KEY',
    'OPENAI_ADMIN_KEY',
    'OPENAI_API_URL',
    'DEEPSEEK_API_KEY',
    'DEEPSEEK_API_URL',
    'GROK_API_KEY',
    'GROK_API_URL',
    'MIMO_API_KEY',
    'MIMO_API_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_API_URL',
] as const;

await setupOfflineDb();

// setupOfflineDb() fills placeholder keys for legacy eager-init tests; clear
// them afterwards so platform-factory is imported with zero keys configured.
for (const key of PLATFORM_ENV_KEYS) {
    delete process.env[key];
}

// Import with every platform key unset: module load must succeed without throwing.
const { getModelCapabilities, getPlatform, isImageModel, sendMessage } =
    await import('../../src/ai/platform-factory.js');
const { resolveToolAvailability } = await import('../../src/reply/tools/tool-availability.js');

const stub = await startStubServer();
stub.handle((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
        const path = new URL(request.url ?? '/', 'http://stub').pathname;
        if (path.includes(':streamGenerateContent')) {
            const event = {
                candidates: [{ content: { role: 'model', parts: [{ text: 'lazy ok' }] }, finishReason: 'STOP' }],
            };
            response.writeHead(200, { 'Content-Type': 'text/event-stream' });
            response.end(`data: ${JSON.stringify(event)}\n\n`);
            return;
        }
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: `unexpected request to ${path}` } }));
    });
});

const expectThrowsWithMessage = (fn: () => unknown, pattern: RegExp, description: string): void => {
    let caught: unknown;
    try {
        fn();
    } catch (error) {
        caught = error;
    }
    const message = caught instanceof Error ? caught.message : String(caught ?? '');
    expect(caught !== undefined && pattern.test(message), `${description} (got: ${message || 'no error'})`);
};

const results: CaseResult[] = [];

results.push(
    await runCase('importing platform-factory and querying metadata succeed without any platform API keys', async () => {
        const capabilities = getModelCapabilities('gemini-4-hydrogen');
        expect(typeof capabilities.supportsImageInput === 'boolean', 'getModelCapabilities works without keys');
        expect(isImageModel('gemini-nano-banana-2.1') === true, 'isImageModel works without keys');
        expect(isImageModel('gemini-4-hydrogen') === false, 'chat model is not an image model');

        // Read-only panel paths inspect tool availability across models without API keys.
        const openaiTools = resolveToolAvailability('gpt-6-luna', -1001);
        const grokTools = resolveToolAvailability('grok-4.7', -1001);
        const geminiTools = resolveToolAvailability('gemini-4-hydrogen', -1001);
        expect(typeof openaiTools.image === 'boolean', 'resolveToolAvailability(gpt-6-luna) succeeds without OPENAI_API_KEY');
        expect(typeof grokTools.image === 'boolean', 'resolveToolAvailability(grok-4.7) succeeds without GROK_API_KEY');
        expect(typeof geminiTools.image === 'boolean', 'resolveToolAvailability(gemini-4-hydrogen) succeeds without GEMINI_API_KEY');
    })
);

results.push(
    await runCase('configured Gemini platform initializes lazily and streams while other platform keys are unset', async () => {
        expectThrowsWithMessage(
            () => getPlatform('gemini-4-hydrogen'),
            /gemini.*GEMINI_API_KEY/i,
            'unconfigured Gemini fails with clear config hint before key is provided'
        );

        process.env.GEMINI_API_URL = stub.url;
        process.env.GEMINI_API_KEY = 'offline-stub-gemini';

        const first = getPlatform('gemini-4-hydrogen');
        const second = getPlatform('gemini-4-carbon');
        expect(first.type === 'gemini', `resolved gemini platform (got ${first.type})`);
        expect(first === second, 'singleton is cached after successful lazy initialization');

        const stream = await sendMessage(
            [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
            { model: 'gemini-4-hydrogen', maxRetries: 1, signal: AbortSignal.timeout(10_000) }
        );
        let text = '';
        for await (const chunk of stream) {
            if (chunk.type === 'text' && chunk.content !== undefined) text += chunk.content;
        }
        expect(text === 'lazy ok', `lazy Gemini platform streamed response (got ${JSON.stringify(text)})`);
    })
);

results.push(
    await runCase('unconfigured edge platforms throw clear config errors only when requested and do not cache failures', async () => {
        expectThrowsWithMessage(
            () => getPlatform('grok-4.7'),
            /grok.*GROK_API_KEY/i,
            'grok throws clear error naming GROK_API_KEY'
        );
        expectThrowsWithMessage(
            () => getPlatform('deepseek-flash'),
            /deepseek.*DEEPSEEK_API_KEY/i,
            'deepseek throws clear error naming DEEPSEEK_API_KEY'
        );
        expectThrowsWithMessage(
            () => getPlatform('gpt-6-luna'),
            /openai.*OPENAI_API_KEY/i,
            'openai throws clear error naming OPENAI_API_KEY'
        );

        // Failed creation must not be cached: configuring OPENAI_API_KEY afterwards recovers cleanly.
        process.env.OPENAI_API_KEY = 'offline-stub-openai';
        process.env.OPENAI_API_URL = `${stub.url}/v1`;
        const openaiFirst = getPlatform('gpt-6-luna');
        const openaiSecond = getPlatform('gpt-6-sol');
        expect(openaiFirst.type === 'openai', `openai initializes once key is present (got ${openaiFirst.type})`);
        expect(openaiFirst === openaiSecond, 'openai singleton is cached after recovery');
    })
);

await stub.close();
reportResults(results);
