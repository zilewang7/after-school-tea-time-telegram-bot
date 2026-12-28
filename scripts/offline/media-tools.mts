/**
 * Offline cases for the media tools: search paging, the shared one-image rule,
 * fetch once / read twice, the download safety rails, how the instance's
 * unusual result fields are read, and the per-platform replay of model-only
 * images. Nothing is capped by a media budget: the model decides how much to
 * look, so the cases assert behaviour, not allowances.
 *
 * Run: npx tsx scripts/offline/media-tools.mts
 *
 * No database, no network: the tools take their search/download functions by
 * injection, and the search service's one fetch is a stubbed global.
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

// The platforms build their clients at import time; nothing here sends a request
for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GROK_API_KEY']) {
    process.env[key] ||= 'offline-placeholder';
}
import type { ExecutedToolCall } from '../../src/ai/tools/tool-round.js';
import type { ImageSearchOptions, ImageSearchOutcome, SearchedImage } from '../../src/services/image-search-service.js';
import type { SearchCandidate } from '../../src/reply/tools/reply-media-state.js';
import type { ToolCall, ToolResult } from '../../src/ai/tools/tool-types.js';

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlZkAAAAASUVORK5CYII=',
    'base64'
);
const GIF = Buffer.from('GIF89a offline animated bytes');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

const gifCandidate = (): SearchCandidate => ({
    id: 's1',
    searchId: 'q1',
    title: '动图候选',
    sourcePage: 'https://example.com/animated',
    domain: 'example.com',
    imageUrl: 'https://cdn.example.com/a.gif',
    thumbnailUrl: 'https://cdn.example.com/a-thumb.jpg',
    sendKind: 'animated',
});

/** The two URLs a GIF candidate downloads, answered by extension */
const mediaFetch = (url: string) =>
    url.endsWith('.gif')
        ? { ok: true as const, image: { data: GIF, mimeType: 'image/gif' as const, finalUrl: url } }
        : { ok: true as const, image: { data: JPEG, mimeType: 'image/jpeg' as const, finalUrl: url } };

const replyTools = await import('../../src/reply/tools/index.js');
const { createTurnTools } = await import('../../src/ai/tools/turn-tools.js');
const searchService = await import('../../src/services/image-search-service.js');
const fetchService = await import('../../src/services/image-fetch-service.js');

const {
    createReplyMediaState,
    createFindImageTool,
    createFetchImageTool,
    createSendImageTool,
} = replyTools;

const candidateJson = (index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    title: `候选 ${index}`,
    url: `https://example.com/page-${index}`,
    img_src: `https://cdn.example.com/img-${index}.jpg`,
    thumbnail_src: `https://cdn.example.com/thumb-${index}.jpg`,
    resolution: '640x480',
    img_format: 'JPG',
    engines: ['google cse images'],
    ...overrides,
});

const searchedImages = (count: number): SearchedImage[] =>
    Array.from({ length: count }, (_, index) => ({
        title: `候选 ${index + 1}`,
        sourcePage: `https://example.com/page-${index + 1}`,
        domain: 'example.com',
        imageUrl: `https://cdn.example.com/img-${index + 1}.jpg`,
        thumbnailUrl: `https://cdn.example.com/thumb-${index + 1}.jpg`,
        width: 640,
        height: 480,
        format: 'jpeg',
        sendKind: 'static',
    }));

interface SearchStub {
    readonly search: (options: ImageSearchOptions) => Promise<ImageSearchOutcome>;
    readonly calls: string[];
}

const searchStub = (count = 8): SearchStub => {
    const calls: string[] = [];
    return {
        calls,
        search: async (options) => {
            calls.push(options.query);
            return { ok: true, images: searchedImages(count), cached: false };
        },
    };
};

const thumbnailStub = () => ({
    ok: true as const,
    image: { data: PNG, mimeType: 'image/png' as const, finalUrl: 'https://cdn.example.com/thumb.jpg' },
});

const searchToolWith = (
    state: ReturnType<typeof createReplyMediaState>,
    stub: SearchStub,
    options: { canSeeImages?: boolean } = {}
) =>
    createFindImageTool({
        state,
        webEnabled: true,
        reverseEnabled: false,
        webDependencies: {
            search: stub.search,
            fetchThumbnail: async () => thumbnailStub(),
            baseUrl: 'http://searxng:8080',
            engines: '',
            safesearch: 1,
            canSeeImages: options.canSeeImages ?? true,
        },
    });

const toolCall = (name: string, args: Record<string, unknown>, id = 'call_1'): ToolCall => ({
    id,
    name,
    argumentsJson: JSON.stringify(args),
});

const modelImageResult = (): ToolResult => ({
    content: '搜到了 3 张图，附在下面。',
    isError: false,
    images: [],
    modelImages: [{ data: PNG, mimeType: 'image/png', caption: '[s1] 示例图 — example.com' }],
    record: null,
});

const executedWithModelImage = (): ExecutedToolCall => ({
    call: toolCall('find_image', { mode: 'web', query: '狗头' }),
    result: modelImageResult(),
    durationMs: 120,
});

const cases = [
    {
        name: 'find_image(web) shows three first, then everything that is left',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const stub = searchStub();
            const tool = searchToolWith(state, stub);

            const first = await tool.execute({ query: '狗头表情包' }, AbortSignal.abort());
            expect(!first.isError, `the first search succeeds (got ${first.content})`);
            expect(first.modelImages?.length === 3, `three thumbnails (got ${first.modelImages?.length ?? 0})`);
            expect(first.content.includes('还没看：s4 s5 s6 s7 s8'), 'the text names what is unseen');
            expect(first.content.includes("find_image(mode='web', search='q1')"), 'and how to see it');
            expect(
                first.content.includes('第1张=s1、第2张=s2、第3张=s3'),
                `the pictures are bound to their ids by position (got ${first.content})`
            );

            const second = await tool.execute({ search: 'q1' }, AbortSignal.abort());
            expect(second.modelImages?.length === 5, `the rest comes at once (got ${second.modelImages?.length ?? 0})`);
            expect(state.thumbnailCount === 8, `all eight thumbnails were spent (got ${state.thumbnailCount})`);
            expect(second.content.includes('这批缩略图都看过了'), 'the text says the batch is done');


            const third = await tool.execute({ search: 'q1' }, AbortSignal.abort());
            expect(
                third.isError && third.content.includes('都看过了'),
                `nothing is left to show in q1 (got ${third.content.slice(0, 80)})`
            );
            expect(stub.calls.length === 1, `SearXNG was hit once (got ${stub.calls.length})`);
        },
    },
    {
        name: 'a second query after the first search comes back with all eight',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const stub = searchStub();
            const tool = searchToolWith(state, stub);

            await tool.execute({ query: '第一个关键词' }, AbortSignal.abort());
            const second = await tool.execute({ query: '第二个关键词' }, AbortSignal.abort());
            expect(second.modelImages?.length === 8, `the second search shows all eight (got ${second.modelImages?.length ?? 0})`);
            expect(state.searches.size === 2, 'two search sets');
            expect(
                [...state.candidates.keys()].slice(0, 3).join(',') === 's1,s2,s3' &&
                    [...state.candidates.keys()].at(-1) === 's16',
                'candidate ids keep counting across searches'
            );
            expect(stub.calls.join('|') === '第一个关键词|第二个关键词', 'each query hit the service once');
        },
    },
    {
        name: 'details never attaches pictures and does not consume the first window',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const tool = searchToolWith(state, searchStub());

            const details = await tool.execute({ query: '狗头表情包', view: 'details' }, AbortSignal.abort());
            expect(!details.modelImages || details.modelImages.length === 0, 'no pictures in details');
            expect(details.content.includes('https://example.com/page-1'), 'but the source page is listed');
            expect(state.thumbnailCount === 0, 'the thumbnail window is untouched');

            const pictureCall = await tool.execute({ query: '狗头表情包' }, AbortSignal.abort());
            expect(
                pictureCall.modelImages?.length === 3 && state.thumbnailCount === 3,
                'the first picture call still gets the three-picture window'
            );
        },
    },
    {
        name: 'a text-only model gets metadata and no pictures',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const stub = searchStub();
            const tool = searchToolWith(state, stub, { canSeeImages: false });

            const result = await tool.execute({ query: '狗头表情包' }, AbortSignal.abort());
            expect(!result.modelImages || result.modelImages.length === 0, 'no model images');
            expect(result.content.includes('你看不到图'), 'the text says why');
            expect(!result.content.includes('已附缩略图'), 'and does not promise pictures');
            expect(state.thumbnailCount === 0, 'nothing counted against the thumbnail budget');
        },
    },
    {
        name: 'one reply gets several pictures: send_image may be called again',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const tool = searchToolWith(state, searchStub());
            await tool.execute({ query: '狗头表情包' }, AbortSignal.abort());

            const send = createSendImageTool({
                state,
                context: { chatId: -100, contextIndex: new Map(), signal: AbortSignal.abort() },
                dependencies: {
                    fetchImage: async () => ({
                        ok: true,
                        image: { data: PNG, mimeType: 'image/png', finalUrl: 'https://cdn.example.com/img-1.jpg' },
                    }),
                    loadMessageImages: async () => [],
                },
            });
            const first = await send.execute({ search_id: 's1' }, AbortSignal.abort());
            expect(!first.isError && first.images.length === 1, `the first send goes out (got ${first.content})`);
            expect(
                first.modelImages?.length === 1 && first.modelImages[0]?.data.equals(PNG),
                'the model gets the very picture it sent back into its context'
            );

            // Since v5 a reply carries up to ten pictures: a second send joins
            // the first one (drawing again is allowed as well, see tools-image)
            const second = await send.execute({ search_id: 's2', caption: '第二张' }, AbortSignal.abort());
            expect(!second.isError && second.images.length === 1, `a second send joins the reply (got ${second.content})`);
            expect(second.images[0]?.caption === '第二张', 'with its own caption');
            expect(second.content.includes('第 2/10 张'), `the result counts the reply (got ${second.content})`);
            expect(state.imageCount === 2, 'both pictures are on the reply');
        },
    },
    {
        name: 'send_image does not attach a picture the model already has',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const tool = searchToolWith(state, searchStub());
            await tool.execute({ query: '狗头表情包' }, AbortSignal.abort());

            const fetch = createFetchImageTool({
                state,
                dependencies: {
                    fetchImage: async () => ({
                        ok: true,
                        image: { data: PNG, mimeType: 'image/png', finalUrl: 'https://cdn.example.com/img-1.jpg' },
                    }),
                },
            });
            await fetch.execute({ search_id: 's1' }, AbortSignal.abort());

            const send = createSendImageTool({
                state,
                context: { chatId: -100, contextIndex: new Map(), signal: AbortSignal.abort() },
                dependencies: {
                    fetchImage: async () => ({ ok: false, error: 'must not be called' }),
                    loadMessageImages: async () => [],
                },
            });
            const sent = await send.execute({ image_id: 'img1' }, AbortSignal.abort());
            expect(!sent.isError && sent.images.length === 1, `the picture still goes out (got ${sent.content})`);
            expect(
                !sent.modelImages || sent.modelImages.length === 0,
                'but it is not fed to the model a second time'
            );
        },
    },
    {
        name: 'fetch_image reads once, re-reading is free, and reading is not capped',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const tool = searchToolWith(state, searchStub(10));
            await tool.execute({ query: '狗头表情包' }, AbortSignal.abort());

            const fetch = createFetchImageTool({
                state,
                dependencies: {
                    fetchImage: async () => ({
                        ok: true,
                        image: { data: PNG, mimeType: 'image/png', finalUrl: 'https://cdn.example.com/img-1.jpg' },
                    }),
                },
            });

            const read = await fetch.execute({ search_id: 's1' }, AbortSignal.abort());
            expect(!read.isError && read.modelImages?.length === 1, `one image comes back (got ${read.content})`);
            expect(read.content.includes('img1'), 'and it is numbered img1');

            const reread = await fetch.execute({ image_id: 'img1' }, AbortSignal.abort());
            expect(!reread.isError && (!reread.modelImages || reread.modelImages.length === 0), 're-reading sends no bytes again');

            for (const candidateId of ['s2', 's3', 's4', 's5', 's6']) {
                const next = await fetch.execute({ search_id: candidateId }, AbortSignal.abort());
                expect(!next.isError, `reading ${candidateId} is allowed (no quota)`);
            }
            expect(state.fetched.size === 6, `six images are in the context (got ${state.fetched.size})`);
        },
    },
    {
        name: 'a url the conversation never carried is read and sent like any other',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const requested: string[] = [];
            const imageAt = (url: string) => ({
                ok: true as const,
                image: { data: PNG, mimeType: 'image/png' as const, finalUrl: url },
            });

            // A picture the model found on a page it read, not one the trigger carried
            const fetch = createFetchImageTool({
                state,
                dependencies: {
                    fetchImage: async (url) => {
                        requested.push(url);
                        return imageAt(url);
                    },
                },
            });
            const url = 'https://raw.githubusercontent.com/owner/repo/main/docs/issue.png';
            const read = await fetch.execute({ url }, AbortSignal.abort());
            expect(!read.isError, `an arbitrary public url is read (got ${read.content})`);
            expect(read.modelImages?.length === 1, 'the bytes come back to the model');
            expect(state.fetched.has('img1'), 'and it is numbered img1');
            expect(requested[0] === url, `the url reached the downloader (got ${requested[0]})`);

            const send = createSendImageTool({
                state,
                context: { chatId: -100, contextIndex: new Map(), signal: AbortSignal.abort() },
                dependencies: {
                    fetchImage: async (candidateUrl) => {
                        requested.push(candidateUrl);
                        return imageAt(candidateUrl);
                    },
                    loadMessageImages: async () => [],
                },
            });
            const sent = await send.execute(
                { url: 'https://cdn.example.com/from-the-page.png' },
                AbortSignal.abort()
            );
            expect(!sent.isError && sent.images.length === 1, `send_image takes it too (got ${sent.content})`);
        },
    },
    {
        name: 'after a whole batch the model may keep looking',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const tool = searchToolWith(state, searchStub());
            await tool.execute({ query: '狗头表情包' }, AbortSignal.abort());
            await tool.execute({ search: 'q1' }, AbortSignal.abort());
            expect(state.thumbnailCount === 8, `the whole batch is on screen (got ${state.thumbnailCount})`);

            const searchAgain = await tool.execute({ query: '换个词' }, AbortSignal.abort());
            expect(!searchAgain.isError, 'the model may keep looking if it wants to');
            expect(state.searches.size === 2, 'and the second search is its own set');
        },
    },
    {
        name: 'the calls made so far and the tool clock are appended to what the model reads',
        body: async (): Promise<void> => {
            const { toolRoundNotice, toolTimeNotice, withToolBudget } = await import(
                '../../src/ai/tools/tool-round.js'
            );
            const base: ToolResult = { content: 'sunny in Paris', isError: false, images: [], record: null };
            const call: ToolCall = { id: 'call_1', name: 'lookup', argumentsJson: '{}' };
            const [decorated] = withToolBudget([{ call, result: base, durationMs: 40_000 }], {
                toolCalls: 7,
                finalRound: false,
                freeToolNames: ['send_file'],
                elapsedMs: 95_000,
                toolTimeMs: 40_000,
                deadlineMs: 300_000,
            });
            expect(
                decorated?.result.content ===
                    `sunny in Paris\n\n${toolRoundNotice(7, false)}\n` +
                        toolTimeNotice({ elapsedMs: 95_000, toolTimeMs: 40_000, deadlineMs: 300_000 }),
                `both facts ride in the result (got ${decorated?.result.content})`
            );
            expect(
                toolRoundNotice(7, false).includes('7') && !toolRoundNotice(7, false).includes('不能再调用工具'),
                'a normal round says how many calls were made, not how many are left'
            );
            expect(
                toolRoundNotice(7, true).includes('7') && toolRoundNotice(7, true).includes('不能再调用工具'),
                'the last round keeps the count and says the next step must be the answer'
            );
            const declaredFree = ['harness_issue', 'load_skill', 'workspace', 'leave_handoff', 'react_to_message'];
            const freeNotice = toolRoundNotice(7, true, true, false, declaredFree);
            expect(
                freeNotice.includes('只能再调用不产生开销的工具') &&
                    freeNotice.includes('harness_issue / load_skill / workspace / leave_handoff / react_to_message'),
                `the no-cost round says which declared tools can still run (got ${freeNotice})`
            );
            expect(
                !freeNotice.includes('generate_image') && !freeNotice.includes('send_widget'),
                'a no-cost tool the turn does not declare is not listed'
            );
            expect(
                toolTimeNotice({ elapsedMs: 95_000, toolTimeMs: 40_000, deadlineMs: 300_000 }).includes(
                    '工具实际耗时 40s / 预算 300s'
                ) &&
                    toolTimeNotice({ elapsedMs: 95_000, toolTimeMs: 40_000, deadlineMs: 300_000 }).includes(
                        '还剩 260s'
                    ),
                'the tool clock says how much tool time is left, not the reply wall clock'
            );
            expect(
                toolTimeNotice({ elapsedMs: 400_000, toolTimeMs: 400_000, deadlineMs: 300_000 }).includes('还剩 0s'),
                'an overrun never shows negative time'
            );
        },
    },
    {
        name: 'searching is not capped: the model decides how much to look',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            const tool = searchToolWith(state, searchStub());
            let last = await tool.execute({ query: 'a' }, AbortSignal.abort());
            for (const query of ['b', 'c', 'd', 'e']) {
                last = await tool.execute({ query }, AbortSignal.abort());
                expect(!last.isError, `search ${query} runs`);
            }
            expect(state.searches.size === 5, `every query became a set (got ${state.searches.size})`);
            expect(
                !last.content.includes('额度') && !last.content.includes('安全上限'),
                'and the result carries no quota talk'
            );
        },
    },
    {
        name: 'the download safety rails refuse loopback and metadata addresses',
        body: async (): Promise<void> => {
            expect(fetchService.isPrivateAddress('127.0.0.1'), 'loopback is private');
            expect(fetchService.isPrivateAddress('10.1.2.3'), '10/8 is private');
            expect(fetchService.isPrivateAddress('169.254.169.254'), 'the metadata address is private');
            expect(fetchService.isPrivateAddress('::1'), 'IPv6 loopback is private');
            expect(fetchService.isPrivateAddress('fd00::1'), 'unique-local IPv6 is private');
            expect(fetchService.isPrivateAddress('::ffff:192.168.1.1'), 'mapped IPv4 is checked');
            expect(!fetchService.isPrivateAddress('93.184.216.34'), 'a public IPv4 is fine');

            const loopback = await fetchService.fetchImageBytes('http://127.0.0.1:80/a.png', { maxBytes: 1024 });
            expect(!loopback.ok && loopback.error.includes('内网'), 'fetching loopback is refused');
            const wrongScheme = await fetchService.fetchImageBytes('file:///etc/passwd', { maxBytes: 1024 });
            expect(!wrongScheme.ok, 'only http(s) is accepted');
            const localhost = await fetchService.fetchImageBytes('http://localhost/a.png', { maxBytes: 1024 });
            expect(!localhost.ok, 'localhost is refused');
        },
    },
    {
        name: "the search service reads this instance's real fields",
        body: async (): Promise<void> => {
            searchService.clearImageSearchCache();
            const originalFetch = globalThis.fetch;
            const payload = {
                results: [
                    // No width/height/filesize; only resolution and thumbnail_src
                    candidateJson(1, { img_format: 'gif', img_src: 'https://cdn.example.com/doge.gif', resolution: '' }),
                    candidateJson(2, { img_src: 'https://cdn.example.com/doge.gif!720' }),
                    candidateJson(3, { img_src: 'https://cdn.example.com/doge.gif' }),
                    candidateJson(4, { img_src: 'https://cdn.example.com/icon.png', resolution: '32x32' }),
                    candidateJson(5, { img_src: 'https://cdn.example.com/file.pdf' }),
                    candidateJson(6, { resolution: '1080x1080', img_format: 'PNG' }),
                ],
            };
            globalThis.fetch = (async () =>
                new Response(JSON.stringify(payload), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                })) as typeof fetch;
            try {
                const outcome = await searchService.searchImages({
                    query: '狗头',
                    baseUrl: 'http://searxng:8080',
                    count: 8,
                    safesearch: 1,
                    engines: '',
                });
                expect(outcome.ok, `the stub answers (got ${JSON.stringify(outcome)})`);
                if (!outcome.ok) return;
                expect(
                    outcome.images.length === 2,
                    `pdf and icon are dropped, both gif spellings fold into one (got ${outcome.images.length})`
                );
                expect(outcome.images[0]?.sendKind === 'animated', 'a gif original is delivered as an animation');
                expect(outcome.images[0]?.thumbnailUrl.includes('thumb-1'), 'its thumbnail is kept');
                expect(outcome.images[1]?.width === 1080 && outcome.images[1]?.height === 1080, 'size comes from resolution');
                expect(outcome.images.at(-1)?.format === 'png', 'img_format is lowercased');
            } finally {
                globalThis.fetch = originalFetch;
            }
        },
    },
    {
        name: 'model images are replayed in each platform’s own shape',
        body: async (): Promise<void> => {
            const gemini = await import('../../src/ai/platforms/gemini/gemini-round-contents.js');
            const anthropic = await import('../../src/ai/platforms/anthropic/anthropic-tool-round.js');
            const openai = await import('../../src/ai/platforms/openai/responses-tool-round.js');
            const chat = await import('../../src/ai/platforms/chat-completions/chat-completions-tool-round.js');
            const grok = await import('../../src/ai/platforms/grok/grok-request.js');

            const executed = executedWithModelImage();
            const call = executed.call;

            const geminiPart = gemini.buildFunctionResponseParts([call], [executed.result])[0];
            const geminiResponse = geminiPart?.functionResponse;
            expect(
                geminiResponse?.parts?.length === 1 && geminiResponse.response?.output === executed.result.content,
                'Gemini: the image rides functionResponse.parts, the text stays in response.output'
            );

            const claudeMsg = anthropic.buildAnthropicToolResultMessage([executed]);
            const claudePart = claudeMsg.content[0];
            expect(
                claudePart?.type === 'tool-result' &&
                    claudePart.output.type === 'content' &&
                    claudePart.output.value.length === 2 &&
                    claudePart.output.value[1]?.type === 'image-data',
                'Claude: tool_result carries a text block and an image-data block'
            );

            const openaiMessages = openai.buildAiSdkToolRoundMessages('好的', [executed]);
            const openaiImages = openaiMessages.filter((message) => message.role === 'user');
            expect(
                openaiImages.length === 1 &&
                    Array.isArray(openaiImages[0]?.content) &&
                    openaiImages[0].content.some((part) => typeof part === 'object' && part.type === 'image'),
                'OpenAI: a user message after the tool results carries an image part'
            );

            const chatTurn = chat.buildChatToolTurn({ text: '好的', reasoning: '' }, [executed], {
                supportsImageInput: true,
            });
            expect(
                chatTurn.at(-1)?.role === 'user' && JSON.stringify(chatTurn.at(-1)).includes('image_url'),
                'chat.completions: a user message with image_url'
            );
            const chatTurnBlind = chat.buildChatToolTurn({ text: '好的', reasoning: '' }, [executed], {
                supportsImageInput: false,
            });
            expect(chatTurnBlind.every((message) => message.role !== 'user'), 'a blind model gets no image message');

            const grokContinuation = grok.buildGrokContinuationMessages([call], [executed], true);
            expect(
                grokContinuation.length === 2 && grokContinuation[1]?.role === 'user',
                'Grok: continuation carries tool result plus one user image message'
            );
        },
    },
    {
        name: 'a GIF candidate goes out as an animation while the model reads its still frame',
        body: async (): Promise<void> => {
            const state = createReplyMediaState();
            state.candidates.set('s1', {
                id: 's1',
                searchId: 'q1',
                title: '动图候选',
                sourcePage: 'https://example.com/animated',
                domain: 'example.com',
                imageUrl: 'https://cdn.example.com/a.gif',
                thumbnailUrl: 'https://cdn.example.com/a-thumb.jpg',
                sendKind: 'animated',
            });

            const downloads: string[] = [];
            const send = createSendImageTool({
                state,
                context: { chatId: -100, contextIndex: new Map(), signal: AbortSignal.abort() },
                dependencies: {
                    fetchImage: async (url) => {
                        downloads.push(url);
                        return mediaFetch(url);
                    },
                    loadMessageImages: async () => [],
                },
            });

            const sent = await send.execute({ search_id: 's1' }, AbortSignal.abort());
            expect(!sent.isError, `the animation goes out (got ${sent.content})`);
            expect(
                sent.images.length === 1 && sent.images[0]?.mimeType === 'image/gif' && sent.images[0]?.data.equals(GIF),
                'the chat receives the GIF itself'
            );
            expect(
                sent.modelImages?.length === 1 &&
                    sent.modelImages[0]?.mimeType === 'image/jpeg' &&
                    sent.modelImages[0]?.data.equals(JPEG),
                'the model is shown the still frame, not the multi-megabyte animation'
            );
            expect(
                sent.content.includes('动图') && sent.content.includes('第一帧'),
                `the text says what the chat gets and what the model sees (got ${sent.content})`
            );
            expect(downloads.length === 2, `original and thumbnail are both fetched (got ${downloads.length})`);
        },
    },
    {
        name: 'fetch_image turns a GIF into an mp4 only where the platform can replay it',
        body: async (): Promise<void> => {
            const readGif = async (options: {
                readonly canSeeAnimated?: boolean;
                readonly transcode?: (gif: Buffer) => Promise<Buffer | null>;
            }) => {
                const state = createReplyMediaState();
                state.candidates.set('s1', gifCandidate());
                const tool = createFetchImageTool({
                    state,
                    ...(options.canSeeAnimated === undefined ? {} : { canSeeAnimated: options.canSeeAnimated }),
                    dependencies: {
                        fetchImage: async (url) => mediaFetch(url),
                        ...(options.transcode === undefined ? {} : { transcodeAnimation: options.transcode }),
                    },
                });
                const result = await tool.execute({ search_id: 's1' }, AbortSignal.abort());
                return { result, state };
            };

            const replayed = await readGif({ canSeeAnimated: true, transcode: async () => MP4 });
            expect(
                !replayed.result.isError &&
                    replayed.result.modelImages?.[0]?.mimeType === 'video/mp4' &&
                    replayed.result.modelImages?.[0]?.data.equals(MP4),
                `a video-capable platform gets the mp4 (got ${replayed.result.content})`
            );
            expect(
                replayed.result.content.includes('已转成 mp4'),
                `the text says the animation was transcoded (got ${replayed.result.content})`
            );
            const stored = [...replayed.state.fetched.values()][0];
            expect(
                stored?.mimeType === 'image/gif' && stored.data.equals(GIF) && stored.still.mimeType === 'image/jpeg',
                'the state keeps the GIF for sending and the still for references'
            );

            const stillOnly = await readGif({ canSeeAnimated: false, transcode: async () => MP4 });
            expect(
                stillOnly.result.modelImages?.[0]?.mimeType === 'image/jpeg' &&
                    stillOnly.result.modelImages[0].data.equals(JPEG),
                'a platform that cannot replay video is shown the still'
            );

            const failed = await readGif({ canSeeAnimated: true, transcode: async () => null });
            expect(
                failed.result.modelImages?.[0]?.mimeType === 'image/jpeg' &&
                    failed.result.content.includes('第一帧'),
                'a failed transcode falls back to the still and says so'
            );
        },
    },
    {
        name: 'send_image carries the Telegram spoiler flag per picture',
        body: async (): Promise<void> => {
            const send = createSendImageTool({
                state: createReplyMediaState(),
                context: { chatId: -100, contextIndex: new Map(), signal: AbortSignal.abort() },
                dependencies: {
                    fetchImage: async () => ({
                        ok: true,
                        image: { data: PNG, mimeType: 'image/png', finalUrl: 'https://cdn.example.com/a.png' },
                    }),
                    loadMessageImages: async () => [],
                },
            });
            const plain = await send.execute({ url: 'https://cdn.example.com/a.png' }, AbortSignal.abort());
            expect(plain.images[0]?.spoiler === undefined, 'a plain send stays unblurred');

            const blurred = await send.execute(
                { url: 'https://cdn.example.com/a.png', spoiler: true },
                AbortSignal.abort()
            );
            expect(blurred.images[0]?.spoiler === true, 'spoiler:true rides with the picture');
        },
    },
    {
        name: 'fetch_image shows a sticker-picking status line only for sticker-only reads',
        body: async (): Promise<void> => {
            const fetch = createFetchImageTool({
                state: createReplyMediaState(),
                dependencies: { fetchImage: async () => ({ ok: false, error: 'offline' }) },
            });
            const turnTools = createTurnTools([fetch]);
            expect(
                turnTools.statusOf('fetch_image', JSON.stringify({ sticker: '07' })).text === '🩷 正在挑选贴纸…',
                'single sticker gets the sticker status line'
            );
            expect(
                turnTools.statusOf('fetch_image', JSON.stringify({ stickers: ['07', '08'] })).text === '🩷 正在挑选贴纸…',
                'batch stickers get the sticker status line'
            );
            expect(
                turnTools.statusOf('fetch_image', JSON.stringify({ search_id: 's1' })).text === '🖼 正在读图…',
                'ordinary image read keeps the image status line'
            );
            expect(
                turnTools.statusOf('fetch_image', JSON.stringify({ sticker: '07', url: 'https://example.com/a.png' })).text ===
                    '🖼 正在读图…',
                'mixed arguments fall back to the image status line'
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
