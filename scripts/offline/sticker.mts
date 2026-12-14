/**
 * Offline cases for the sticker tools: the pack-order catalog, the resolver
 * (index / actual picture name / preview id), the misleading-name guard, the
 * one-visual-attachment rule, the fetch preview, and the stream chunk.
 *
 * Run: npx tsx scripts/offline/sticker.mts
 *
 * No database, no network: the sticker-set service gets a fake Api whose
 * getFile points at a real temp webp, so the bytes are sniffed for real.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    DEEPSEEK_CN_STICKER_CATALOG,
    DEEPSEEK_STICKER_SET_NAME,
    STICKER_CATALOG,
    STICKER_CATALOG_TEXT,
    stickerPackOf,
    stickerSetNameForPlatform,
} from '../../src/services/sticker-catalog.js';
import type { StickerSetApi } from '../../src/services/sticker-set-service.js';
import { resolveStickerQuery } from '../../src/reply/tools/sticker-query.js';
import { createReplyMediaState, type ReplyMediaState } from '../../src/reply/tools/reply-media-state.js';
import { parseFetchImageArgs } from '../../src/reply/tools/media-tool-args.js';
import type { ResponseState, StickerDelivery, StreamChunk } from '../../src/ai/types.js';

// The platforms build their clients at import time; nothing here sends a request
for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GROK_API_KEY']) {
    process.env[key] ||= 'offline-placeholder';
}
const {
    createFetchImageTool,
    createSendImageTool,
    createSendStickerTool,
    describeFetchImageRequest,
    fetchImageRejectionLine,
} = await import('../../src/reply/tools/index.js');
const { processChunk } = await import('../../src/reply/response-handler.js');

const SET_NAME = 'ColorfulHachimi';
const tempDirectory = mkdtempSync(join(tmpdir(), 'k-on-sticker-'));
const webpPath = join(tempDirectory, 'sticker.webp');
// A valid-enough WebP header for sniffImageMime; the service never decodes it
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
writeFileSync(webpPath, WEBP);

const fakeApi: StickerSetApi = {
    getStickerSet: async () => ({
        stickers: STICKER_CATALOG.map((entry) => ({
            file_id: `file-${entry.packIndex}`,
            file_unique_id: entry.fileUniqueId,
            thumbnail: { file_id: `thumb-${entry.packIndex}` },
        })),
    }),
    getFile: async () => ({ file_path: webpPath }),
};

const signal = new AbortController().signal;

const entryOf = (query: string, state: ReplyMediaState) => {
    const result = resolveStickerQuery(query, state);
    if (!result.ok) throw new Error(`expected ${query} to resolve: ${result.error}`);
    return result.entry;
};

const errorOf = (query: string, state: ReplyMediaState) => {
    const result = resolveStickerQuery(query, state);
    if (result.ok) throw new Error(`expected ${query} to fail, got ${result.entry.label}`);
    return result.error;
};

const emptyState = (): ResponseState => ({
    textBuffer: '',
    thinkingBuffer: '',
    fullText: '',
    fullThinking: '',
    thinkingTruncatedChars: 0,
    images: [],
    stickers: [],
    files: [],
    widgets: [],
    groundingData: [],
    isDone: false,
});

const cases: Promise<CaseResult>[] = [];

cases.push(
    runCase('the catalog is the pack order: 72 unique pictures, 03 replaced by the author', async () => {
        expect(STICKER_CATALOG.length === 72, '72 pack positions');
        expect(STICKER_CATALOG[0]?.packIndex === 1 && STICKER_CATALOG[0]?.label === '眯眼猫嘴', '01 is 眯眼猫嘴');
        expect(
            STICKER_CATALOG[2]?.label === '蜷手困惑' && STICKER_CATALOG[2]?.fileUniqueId === 'AgADEyMAAv5cCVc',
            '03 is the picture the author added on 2026-10-27'
        );
        expect(STICKER_CATALOG[71]?.label === '藏在云朵里', '72 stayed 藏在云朵里');
        expect(
            STICKER_CATALOG[54]?.label === '星星眼跪坐笑',
            '55 is the sparkling-eye kneel, not the question marks its old label claimed'
        );
        expect(
            STICKER_CATALOG.every((entry) => entry.duplicateOf === undefined),
            'no picture repeats another any more'
        );
        expect(
            new Set(STICKER_CATALOG.map((entry) => entry.fileUniqueId)).size === 72,
            '72 distinct file ids'
        );
        expect(STICKER_CATALOG.every((entry, index) => entry.packIndex === index + 1), 'indices are 01..72');
    })
);

cases.push(
    runCase('the model-facing catalog uses actual pictures, not misleading filenames', async () => {
        const misleading = ['戴皇冠斗篷', '戴黄色猫帽', '系蝴蝶结叼棒棒糖', '戴螃蟹帽', '天使光环翅膀', '恶魔角翅膀', '新年橘子顶头'];
        for (const name of misleading) {
            expect(!STICKER_CATALOG_TEXT.includes(name), `description omits ${name}`);
        }
        expect(STICKER_CATALOG_TEXT.startsWith('01眯眼猫嘴'), 'starts at 01');
        expect(!STICKER_CATALOG_TEXT.includes('（与'), 'no duplicate note');
    })
);

cases.push(
    runCase('the resolver accepts pack indices, actual names and preview ids', async () => {
        const state = createReplyMediaState();
        expect(entryOf('7', state).packIndex === 7, '7');
        expect(entryOf('07', state).packIndex === 7, '07');
        expect(entryOf('#7', state).packIndex === 7, '#7');
        expect(entryOf('07_吃冰棒.png', state).packIndex === 7, 'original-name prefix + extension');
        expect(entryOf('吃冰棒', state).packIndex === 7, 'actual name');
        expect(entryOf('笑眼跪坐', state).packIndex === 42, 'actual name 42');
        expect(entryOf('30刘海遮眼低落', state).packIndex === 30, 'catalog line, no separator');
        expect(entryOf('30 刘海遮眼低落', state).packIndex === 30, 'catalog line with a space');
        expect(entryOf('#30_刘海遮眼低落', state).packIndex === 30, 'catalog line with # and _');

        state.fetchedStickers.set('st1', 7);
        expect(entryOf('st1', state).packIndex === 7, 'preview id');
    })
);

cases.push(
    runCase('a catalog line whose number and name disagree is refused, not guessed', async () => {
        const state = createReplyMediaState();
        const mismatch = errorOf('30抱爱心', state);
        expect(
            mismatch.includes('刘海遮眼低落') && mismatch.includes('抱爱心'),
            `both pictures are named (got ${mismatch})`
        );
        expect(errorOf('30哈基米', state).includes('30哈基米'), 'an unknown name keeps the whole query');

        const tool = createFetchImageTool({
            state,
            dependencies: { fetchImage: async () => { throw new Error('not used'); } },
            sticker: { setName: SET_NAME, api: fakeApi },
        });
        const read = await tool.execute({ sticker: '30刘海遮眼低落' }, signal);
        expect(read.isError === false, 'fetch_image takes the whole catalog line');
        expect(read.content.includes('30 刘海遮眼低落'), `it names the sticker it read (got ${read.content})`);
    })
);

cases.push(
    runCase('the resolver refuses misleading names and explains what the picture shows', async () => {
        const state = createReplyMediaState();
        const hat = errorOf('戴黄色猫帽', state);
        expect(hat.includes('42') && hat.includes('笑眼跪坐'), 'cat hat points at 42 笑眼跪坐');
        const crown = errorOf('64_戴皇冠斗篷', state);
        expect(crown.includes('17') && crown.includes('端坐露齿笑'), 'crown points at 17, not pack 64');
        expect(errorOf('戴蓝黑条纹帽', state).includes('没有收进'), 'missing 67 is called out');
        expect(errorOf('99', state).includes('01'), 'out-of-range index lists the range');
        expect(errorOf('st9', state).includes('没有预览'), 'unknown preview id');
        const ambiguous = errorOf('疑惑', state);
        expect(ambiguous.includes('54') && ambiguous.includes('64'), 'ambiguous name lists both');
    })
);

cases.push(
    runCase('send_sticker resolves a real file_id and claims the reply attachment', async () => {
        const state = createReplyMediaState();
        const tool = createSendStickerTool({ state, context: { api: fakeApi, signal }, setName: SET_NAME });
        const result = await tool.execute({ sticker: '07' }, signal);
        expect(result.isError === false, 'not an error');
        const sticker = result.stickers?.[0];
        expect(sticker?.packIndex === 7 && sticker.label === '吃冰棒', 'sticker 07');
        expect(sticker?.fileId === 'file-7', 'file_id from the pack');
        expect(state.hasReplySticker, 'one attachment claimed');
        expect(result.content.includes('已发出贴纸 07 吃冰棒'), 'result names the sticker');
        expect((result.modelImages ?? []).length === 1, 'model sees what it sent');
        expect(result.modelImages?.[0]?.mimeType === 'image/webp', 'preview is webp');

        const second = await tool.execute({ sticker: '08' }, signal);
        expect(second.isError && second.content.includes('已经有一个附件'), 'second sticker is refused');

        const imageState = createReplyMediaState();
        imageState.hasReplyImage = true;
        const imageTool = createSendStickerTool({ state: imageState, context: { api: fakeApi, signal }, setName: SET_NAME });
        const refused = await imageTool.execute({ sticker: '07' }, signal);
        expect(refused.isError && refused.content.includes('已经有一个附件'), 'image already claimed');

        const badState = createReplyMediaState();
        const badTool = createSendStickerTool({ state: badState, context: { api: fakeApi, signal }, setName: SET_NAME });
        const bad = await badTool.execute({ sticker: '戴黄色猫帽' }, signal);
        expect(bad.isError && bad.content.includes('笑眼跪坐'), 'misleading name refused');
    })
);

cases.push(
    runCase('a refused send_sticker says why in the log, so an x2 can be explained', async () => {
        const state = createReplyMediaState();
        const tool = createSendStickerTool({ state, context: { api: fakeApi, signal }, setName: SET_NAME });
        const warnings: string[] = [];
        const originalWarn = console.warn;
        console.warn = (...args: unknown[]): void => {
            warnings.push(args.map((arg) => String(arg)).join(' '));
        };
        try {
            const refused = await tool.execute({ sticker: '戴黄色猫帽' }, signal);
            expect(refused.isError && !state.hasReplySticker, 'nothing is sent');
        } finally {
            console.warn = originalWarn;
        }
        const line = warnings.find((warning) => warning.startsWith('[send_sticker] rejected: '));
        expect(
            line?.includes('戴黄色猫帽') === true && line.includes('笑眼跪坐'),
            `the rejection names the query and the real sticker (got ${JSON.stringify(warnings)})`
        );
    })
);

cases.push(
    runCase('a refused fetch_image names the argument it was given, never a whole url', async () => {
        const stickerRequest = describeFetchImageRequest({ sticker: '哈基米' });
        const candidateRequest = describeFetchImageRequest({ search_id: 's9' });
        const urlRequest = describeFetchImageRequest({ url: 'https://example.com/a.png?token=secret' });
        expect(stickerRequest === 'sticker=哈基米', `the sticker query is quoted (got ${stickerRequest})`);
        expect(candidateRequest === 'search_id=s9', `the candidate id is quoted (got ${candidateRequest})`);
        expect(urlRequest === 'url=example.com', `the host is named (got ${urlRequest})`);
        expect(!urlRequest.includes('token=secret'), 'the query string never reaches the log');

        const line = fetchImageRejectionLine('sticker=哈基米', '没有叫“哈基米”的贴纸');
        expect(line === 'sticker=哈基米 → 没有叫“哈基米”的贴纸', `one line: request, arrow, reason (got ${line})`);
        expect(fetchImageRejectionLine('sticker=x', 'Y'.repeat(400)).length === 200, 'clipped to 200 chars');

        const state = createReplyMediaState();
        const tool = createFetchImageTool({
            state,
            dependencies: { fetchImage: async () => { throw new Error('not used'); } },
            sticker: { setName: SET_NAME, api: fakeApi },
        });
        const refused = await tool.execute({ sticker: '哈基米' }, signal);
        expect(refused.isError, 'the call is still refused');
    })
);

cases.push(
    runCase('fetch_image reads a sticker, registers st1 and re-reads without a second picture', async () => {
        const state = createReplyMediaState();
        const tool = createFetchImageTool({
            state,
            dependencies: { fetchImage: async () => { throw new Error('not used'); } },
            sticker: { setName: SET_NAME, api: fakeApi },
        });
        const first = await tool.execute({ sticker: '07', view: 'thumbnail' }, signal);
        expect(first.isError === false, 'read');
        expect(first.modelImages?.[0]?.mimeType === 'image/webp', 'webp preview');
        expect(state.fetchedStickers.get('st1') === 7, 'st1 registered');
        expect(first.content.includes("send_sticker(sticker='st1')"), 'next step named');

        const again = await tool.execute({ sticker: 'st1' }, signal);
        expect((again.modelImages ?? []).length === 0, 'no duplicate image');
        expect(again.content.includes('已经预览过 st1'), 're-read is free');

        const badState = createReplyMediaState();
        const badTool = createSendStickerTool({ state: badState, context: { api: fakeApi, signal }, setName: SET_NAME });
        const bad = await badTool.execute({ sticker: '戴黄色猫帽' }, signal);
        expect(bad.isError && bad.content.includes('笑眼跪坐'), 'misleading name refused');
    })
);

cases.push(
    runCase('fetch_image accepts exactly one source and send_image refuses a sticker id', async () => {
        const both = parseFetchImageArgs({ sticker: '07', url: 'https://example.com/a.png' });
        expect(both.ok === false && both.error.includes('只传一个'), 'two sources refused');

        const state = createReplyMediaState();
        const sendImage = createSendImageTool({
            state,
            context: { chatId: 1, contextIndex: new Map(), signal },
            dependencies: {
                fetchImage: async () => { throw new Error('not used'); },
                loadMessageImages: async () => [],
            },
        });
        state.hasReplySticker = true;
        const refused = await sendImage.execute({}, signal);
        expect(refused.isError && refused.content.includes('已经有一个附件'), 'send_image sees the sticker');
    })
);

cases.push(
    runCase('a sticker stream chunk keeps only the first sticker', async () => {
        const sticker = (packIndex: number): StickerDelivery => ({
            packIndex,
            label: '吃冰棒',
            emoji: '🍦',
            fileId: `file-${packIndex}`,
            fileUniqueId: `unique-${packIndex}`,
        });
        const chunk: StreamChunk = { type: 'sticker', sticker: sticker(7) };
        const first = processChunk(chunk, emptyState(), (text) => text);
        const second = processChunk({ type: 'sticker', sticker: sticker(8) }, first, (text) => text);
        expect(first.stickers.length === 1 && first.stickers[0]?.packIndex === 7, 'first kept');
        expect(second.stickers.length === 1 && second.stickers[0]?.packIndex === 7, 'second ignored');
    })
);

cases.push(
    runCase('DeepSeek platform routes to DeepSeek_cn pack with 41 distinct labels', async () => {
        expect(DEEPSEEK_CN_STICKER_CATALOG.length === 41, 'DeepSeek_cn has 41 stickers');
        const labels = new Set(DEEPSEEK_CN_STICKER_CATALOG.map((entry) => entry.label));
        expect(labels.size === 41, 'every DeepSeek_cn label is unique');
        expect(
            DEEPSEEK_CN_STICKER_CATALOG.every(
                (entry, index) => entry.packIndex === index + 1 && !/[\s、]/.test(entry.label)
            ),
            'packIndex is 1..41 and labels have no whitespace or ideographic commas'
        );

        expect(
            stickerSetNameForPlatform('deepseek', SET_NAME) === DEEPSEEK_STICKER_SET_NAME,
            'deepseek platform selects DeepSeek_cn'
        );
        expect(
            stickerSetNameForPlatform('gemini', SET_NAME) === SET_NAME,
            'gemini keeps default ColorfulHachimi'
        );
        expect(
            stickerSetNameForPlatform('openai', SET_NAME) === SET_NAME,
            'openai keeps default ColorfulHachimi'
        );
        expect(
            stickerSetNameForPlatform('deepseek', '') === '',
            'disabled sticker config stays disabled for deepseek'
        );

        const deepseekApi: StickerSetApi = {
            getStickerSet: async (name) => {
                expect(name === DEEPSEEK_STICKER_SET_NAME, 'API receives DeepSeek_cn set name');
                return {
                    stickers: DEEPSEEK_CN_STICKER_CATALOG.map((entry) => ({
                        file_id: `ds-file-${entry.packIndex}`,
                        file_unique_id: entry.fileUniqueId,
                        thumbnail: { file_id: `ds-thumb-${entry.packIndex}` },
                    })),
                };
            },
            getFile: async () => ({ file_path: webpPath }),
        };

        const state = createReplyMediaState();
        const tool = createSendStickerTool({
            state,
            context: { api: deepseekApi, signal },
            setName: DEEPSEEK_STICKER_SET_NAME,
            canPreview: true,
        });
        expect(
            tool.definition.description.includes('01已思考：臭婊子') &&
                tool.definition.description.includes('41竖大拇指：保证完成任务'),
            'tool description lists DeepSeek_cn catalog'
        );
        expect(
            stickerPackOf(DEEPSEEK_STICKER_SET_NAME).entries.length === 41,
            'stickerPackOf resolves DeepSeek_cn'
        );

        const outOfRange = await tool.execute({ sticker: '42' }, signal);
        expect(outOfRange.isError && outOfRange.content.includes('01–41'), 'range error reflects 41 entries');

        const byAsciiColon = resolveStickerQuery('已思考:臭婊子', state, DEEPSEEK_STICKER_SET_NAME);
        expect(byAsciiColon.ok && byAsciiColon.entry.packIndex === 1, 'ASCII colon matches full-width colon label');
        const withoutColon = resolveStickerQuery('已思考臭婊子', state, DEEPSEEK_STICKER_SET_NAME);
        expect(withoutColon.ok && withoutColon.entry.packIndex === 1, 'omitted colon still matches label');

        const sent = await tool.execute({ sticker: '快夸我喵' }, signal);
        expect(
            !sent.isError &&
                sent.stickers?.[0]?.packIndex === 4 &&
                sent.stickers?.[0]?.setName === DEEPSEEK_STICKER_SET_NAME,
            'send_sticker resolves DeepSeek_cn label and stamps setName on delivery'
        );
    })
);

const results = await Promise.all(cases);
rmSync(tempDirectory, { recursive: true, force: true });
reportResults(results);
