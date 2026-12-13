/**
 * Offline cases for animated (.tgs / Lottie) stickers: how the capture maps a
 * sticker to media, and how a failed full-clip render degrades to one still
 * frame instead of "you cannot see it". A later cache hit on that still keeps
 * the still hint and retries the clip in the background, rate-limited, never
 * after a permanent (4xx) rejection (audit P2-16).
 *
 * Run: npx tsx scripts/offline/animated-sticker.mts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message as TgMessage } from 'grammy/types';
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import { createFakeBot, groupChat, quietly, userOf, waitUntil } from './fake-telegram.mts';
import { startStubServer } from './support/stub-server.mts';

/** The stub converter, snapshotted by tgs-client at import, so it starts before src loads */
const converter = await startStubServer();
process.env.TGS_CONVERTER_URL = converter.url;

for (const key of ['GEMINI_API_KEY', 'OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GROK_API_KEY']) {
    process.env[key] ||= 'offline-placeholder';
}
// autoSave runs end to end in the cache-hit cases: no side service may be reached
process.env.BOT_USER_ID = '7777';
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.CUSTOM_EMOJI_ENABLED = '0';
for (const key of ['LUOXU_PREVIEW_URL', 'LUOXU_OCR_URL', 'GCS_BUCKET', 'TG_LOCAL_API_ROOT']) {
    delete process.env[key];
}

const tempDir = mkdtempSync(join(tmpdir(), 'k-on-bot-animated-sticker-'));
process.once('exit', () => {
    rmSync(tempDir, { recursive: true, force: true });
});

const db = await setupOfflineDb();
const { Message } = db;

const { autoSave, materializeTgsMedia, mediaHintForAcquireResult, resolveCapturedMedia } = await import(
    '../../src/ingest/auto-save.js'
);
const {
    noteTgsRenderFailure,
    resetStillUpgradeClockForTests,
    resetStillUpgradesForTests,
    scheduleStillUpgrade,
    settleStillUpgradesForTests,
} = await import('../../src/ingest/animated-sticker-upgrade.js');
const { renderFailureOfStatus } = await import('../../src/services/tgs-client.js');
const { getCachedMedia, putCachedMedia } = await import('../../src/services/media-cache-service.js');
const { isAsyncFileSavePending } = await import('../../src/state.js');
const { buildContext } = await import('../../src/reply/context-builder.js');
const { sequelize } = await import('../../src/db/config.js');

const TGS_BYTES = Buffer.from('offline tgs bytes');
const CLIP = Buffer.from('offline webm clip');
const STILL = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('still')]);

type ConverterReply = { convert: 'clip' | 'rejected' | 'busy'; still: 'png' | 'rejected' };

/** One long-lived stub: keep-alive sockets from a previous case would fail */
const currentReply: ConverterReply = { convert: 'clip', still: 'png' };
const converterCalls: string[] = [];
converter.handle((request, response) => {
    request.resume();
    request.on('end', () => {
        const url = request.url ?? '';
        converterCalls.push(url.split('?')[0] ?? url);
        // A fresh connection per request keeps case boundaries honest
        response.setHeader('Connection', 'close');
        if (url.startsWith('/convert')) {
            if (currentReply.convert === 'busy') {
                response.writeHead(503, { 'Content-Type': 'text/plain' });
                response.end('converter busy');
                return;
            }
            if (currentReply.convert === 'rejected') {
                response.writeHead(422, { 'Content-Type': 'text/plain' });
                response.end('convert failed: TGS document exceeds 80000 JSON nodes');
                return;
            }
            response.writeHead(200, { 'Content-Type': 'video/webm' });
            response.end(CLIP);
            return;
        }
        if (url.startsWith('/still')) {
            if (currentReply.still === 'rejected') {
                response.writeHead(422, { 'Content-Type': 'text/plain' });
                response.end('still failed: TGS document exceeds 200000 JSON nodes');
                return;
            }
            response.writeHead(200, { 'Content-Type': 'image/png' });
            response.end(STILL);
            return;
        }
        if (url.startsWith('/normalize-video')) {
            response.writeHead(200, { 'Content-Type': 'video/webm', 'X-Normalized': '0' });
            response.end(CLIP);
            return;
        }
        response.writeHead(404, { 'Content-Type': 'text/plain' });
        response.end('unexpected endpoint');
    });
});

const withConverter = async <T,>(reply: ConverterReply, body: () => Promise<T>): Promise<T> => {
    currentReply.convert = reply.convert;
    currentReply.still = reply.still;
    return body();
};

const stickerMessage = (uniqueId: string): TgMessage =>
    ({
        sticker: {
            file_id: `file-${uniqueId}`,
            file_unique_id: uniqueId,
            type: 'regular',
            width: 512,
            height: 512,
            is_animated: true,
            is_video: false,
            emoji: '🐬',
            file_size: TGS_BYTES.length,
        },
    }) as unknown as TgMessage;

const seedMessage = async (fileUniqueId: string, mediaHint: string): Promise<number> => {
    const messageId = takeMessageId();
    await Message.create({
        chatId: OFFLINE_CHAT_ID,
        messageId,
        fromBotSelf: false,
        userId: 42,
        date: new Date(messageId * 1000),
        userName: 'tester',
        text: '',
        quoteText: null,
        file: null,
        fileMime: 'image/png',
        fileUniqueId,
        replyToId: null,
        chatCommand: null,
        modelParts: null,
        mediaHint,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
    return messageId;
};

const cases: CaseResult[] = [];

cases.push(
    await runCase('a .tgs sticker is captured as an animated sticker with a still fallback hint', async () => {
        const captured = resolveCapturedMedia(stickerMessage('capture-unique'));
        expect(captured?.kind === 'animated_sticker', `the kind is animated_sticker (got ${captured?.kind})`);
        expect(captured?.needsTgsConversion === true, 'it goes through the converter');
        expect(
            captured?.hint === 'an animated sticker (a short video clip, pack emoji: 🐬)',
            `the hint states the clip (got ${captured?.hint})`
        );
        expect(
            captured?.stillHint === 'an animated sticker (a still frame only — the animation could not be rendered, pack emoji: 🐬)',
            `the still hint states the fallback (got ${captured?.stillHint})`
        );
    })
);

cases.push(
    await runCase('a rejected clip render falls back to one cached still frame', async () => {
        await withConverter({ convert: 'rejected', still: 'png' }, async () => {
            const uniqueId = `still-${takeMessageId()}`;
            const captured = resolveCapturedMedia(stickerMessage(uniqueId));
            if (!captured) throw new Error('sticker was not captured');

            const outcome = await materializeTgsMedia(captured, TGS_BYTES);
            expect(outcome.status === 'cached_still', `the outcome is cached_still (got ${outcome.status})`);

            const cached = await getCachedMedia(uniqueId);
            expect(cached?.kind === 'animated_sticker_still', `the kind is a still (got ${cached?.kind})`);
            expect(cached?.mime === 'image/png', `the mime is image/png (got ${cached?.mime})`);
            expect(cached?.data?.equals(STILL) === true, 'the cached bytes are the rendered PNG');

            const hint = mediaHintForAcquireResult(captured, outcome);
            expect(hint === captured.stillHint, `the hint states the still (got ${hint})`);
            expect(!hint.includes('cannot see it'), 'the model is no longer told it cannot see the sticker');
        });
    })
);

cases.push(
    await runCase('a still-frame sticker enters the context as a picture, not as a clip', async () => {
        await withConverter({ convert: 'rejected', still: 'png' }, async () => {
            const uniqueId = `ctx-${takeMessageId()}`;
            const captured = resolveCapturedMedia(stickerMessage(uniqueId));
            if (!captured) throw new Error('sticker was not captured');
            const outcome = await materializeTgsMedia(captured, TGS_BYTES);
            const messageId = await seedMessage(uniqueId, mediaHintForAcquireResult(captured, outcome));
            const row = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId } });
            if (!row) throw new Error('seeded message not found');

            const { messages } = await buildContext(row);
            const parts = messages.flatMap((message) => message.content);
            const image = parts.find((part) => part.type === 'image');
            expect(image !== undefined, 'the still is an image part');
            expect(image?.mimeType === 'image/png', `the part carries image/png (got ${image?.mimeType})`);

            const texts = parts.map((part) => part.text ?? '').join('\n');
            expect(
                texts.includes("A sticker's pack emoji is loose metadata"),
                'the sticker emoji nudge still applies'
            );
            expect(
                !texts.includes('play it through to know what it really shows'),
                'a still is not announced as a clip to watch'
            );
        });
    })
);

cases.push(
    await runCase('a renderable clip stays a clip and keeps the plain hint', async () => {
        await withConverter({ convert: 'clip', still: 'png' }, async () => {
            const uniqueId = `clip-${takeMessageId()}`;
            const captured = resolveCapturedMedia(stickerMessage(uniqueId));
            if (!captured) throw new Error('sticker was not captured');

            const outcome = await materializeTgsMedia(captured, TGS_BYTES);
            expect(outcome.status === 'cached', `the outcome is cached (got ${outcome.status})`);

            const cached = await getCachedMedia(uniqueId);
            expect(cached?.kind === 'animated_sticker', `the kind stays animated_sticker (got ${cached?.kind})`);
            expect(cached?.mime === 'video/webm', `the mime is video/webm (got ${cached?.mime})`);
            expect(
                mediaHintForAcquireResult(captured, outcome) === captured.hint,
                'the hint does not mention a still'
            );
        });
    })
);

cases.push(
    await runCase('when both the clip and the still fail the sticker stays invisible and says so', async () => {
        await withConverter({ convert: 'rejected', still: 'rejected' }, async () => {
            const uniqueId = `fail-${takeMessageId()}`;
            const captured = resolveCapturedMedia(stickerMessage(uniqueId));
            if (!captured) throw new Error('sticker was not captured');

            const outcome = await materializeTgsMedia(captured, TGS_BYTES);
            expect(outcome.status === 'convert_failed', `the outcome is convert_failed (got ${outcome.status})`);
            expect((await getCachedMedia(uniqueId)) === null, 'nothing is cached');

            const hint = mediaHintForAcquireResult(captured, outcome);
            expect(hint.endsWith('— failed to render, you cannot see it'), `the hint is unchanged (got ${hint})`);
        });
    })
);

const CHAT_ID = -1009700016001;
let nextUpdateId = 60_000;

/** A fake bot running autoSave; getFile serves the .tgs from a local-API path */
const createStickerBot = (): { bot: ReturnType<typeof createFakeBot>['bot']; getFileCalls: string[] } => {
    const { bot } = createFakeBot();
    autoSave(bot);
    const tgsPath = join(tempDir, 'sticker.tgs');
    writeFileSync(tgsPath, TGS_BYTES);
    const getFileCalls: string[] = [];
    bot.api.getFile = async (fileId) => {
        getFileCalls.push(fileId);
        return { file_id: fileId, file_unique_id: fileId, file_path: tgsPath };
    };
    return { bot, getFileCalls };
};

/** Send the sticker through autoSave and wait until its media is linked */
const sendSticker = async (bot: ReturnType<typeof createFakeBot>['bot'], uniqueId: string): Promise<number> => {
    const messageId = takeMessageId();
    await bot.handleUpdate({
        update_id: (nextUpdateId += 1),
        message: {
            ...stickerMessage(uniqueId),
            message_id: messageId,
            date: Math.floor(Date.now() / 1000),
            chat: groupChat(CHAT_ID),
            from: userOf(73_016),
        },
    });
    await waitUntil(`sticker ${messageId} settles`, () => !isAsyncFileSavePending(CHAT_ID, messageId));
    return messageId;
};

/** A still row as an earlier failed render left it, with no retry state in this process */
const seedStillRow = async (uniqueId: string): Promise<void> => {
    await putCachedMedia({
        fileUniqueId: uniqueId,
        data: STILL,
        sizeBytes: STILL.length,
        mime: 'image/png',
        kind: 'animated_sticker_still',
    });
};

const convertCallCount = (): number => converterCalls.filter((path) => path === '/convert').length;

cases.push(
    await runCase('cache hit on animated_sticker_still returns cached_still hint', async () => {
        resetStillUpgradesForTests();
        await withConverter({ convert: 'rejected', still: 'png' }, async () => {
            const uniqueId = `hit-still-${takeMessageId()}`;
            const captured = resolveCapturedMedia(stickerMessage(uniqueId));
            if (!captured) throw new Error('sticker was not captured');
            // The first message: the 422 leaves a still and marks the sticker permanent
            const first = await materializeTgsMedia(captured, TGS_BYTES);
            expect(first.status === 'cached_still', `the first render caches a still (got ${first.status})`);

            const { bot, getFileCalls } = createStickerBot();
            const callsBefore = convertCallCount();
            const messageId = await quietly(() => sendSticker(bot, uniqueId));
            await settleStillUpgradesForTests();
            const row = await Message.findOne({ where: { chatId: CHAT_ID, messageId } });
            expect(
                row?.mediaHint === captured.stillHint,
                `the second message keeps the still hint (got ${JSON.stringify(row?.mediaHint)})`
            );
            expect(!(row?.mediaHint ?? '').includes('short video clip'), 'it does not claim a clip');
            expect(row?.fileMime === 'image/png', `the stored type is the still (got ${row?.fileMime})`);
            expect(row?.fileUniqueId === uniqueId, 'the message links the cached still');
            expect(
                convertCallCount() === callsBefore && getFileCalls.length === 0,
                'a permanently rejected sticker is not rendered again'
            );
        });
    })
);

cases.push(
    await runCase('a recovered converter upgrades the still row to the clip in the background', async () => {
        resetStillUpgradesForTests();
        await withConverter({ convert: 'clip', still: 'png' }, async () => {
            const uniqueId = `upgrade-${takeMessageId()}`;
            await seedStillRow(uniqueId);
            const captured = resolveCapturedMedia(stickerMessage(uniqueId));
            const { bot, getFileCalls } = createStickerBot();
            const callsBefore = convertCallCount();

            const messageId = await quietly(() => sendSticker(bot, uniqueId));
            const row = await Message.findOne({ where: { chatId: CHAT_ID, messageId } });
            expect(row?.mediaHint === captured?.stillHint, 'this message still says what it got: the still');
            await quietly(() => settleStillUpgradesForTests());

            const cached = await getCachedMedia(uniqueId);
            expect(cached?.kind === 'animated_sticker', `the row is the clip now (got ${cached?.kind})`);
            expect(cached?.mime === 'video/webm', `with the clip type (got ${cached?.mime})`);
            expect(convertCallCount() === callsBefore + 1, 'one background render');
            expect(getFileCalls.length === 1 && getFileCalls[0] === `file-${uniqueId}`, 'the .tgs is downloaded again once');

            // The next message gets the clip and the plain hint
            resetStillUpgradeClockForTests();
            const nextId = await quietly(() => sendSticker(bot, uniqueId));
            const nextRow = await Message.findOne({ where: { chatId: CHAT_ID, messageId: nextId } });
            expect(nextRow?.mediaHint === captured?.hint, `the next message gets the clip hint (got ${nextRow?.mediaHint})`);
            expect(convertCallCount() === callsBefore + 1, 'a clip row schedules nothing');
        });
    })
);

cases.push(
    await runCase('a 422 during an upgrade is never retried', async () => {
        resetStillUpgradesForTests();
        await withConverter({ convert: 'rejected', still: 'png' }, async () => {
            const uniqueId = `upgrade-422-${takeMessageId()}`;
            await seedStillRow(uniqueId);
            const { bot } = createStickerBot();
            const callsBefore = convertCallCount();

            await quietly(() => sendSticker(bot, uniqueId));
            await quietly(() => settleStillUpgradesForTests());
            expect(convertCallCount() === callsBefore + 1, 'the first hit tries the clip once');

            resetStillUpgradeClockForTests();
            await quietly(() => sendSticker(bot, uniqueId));
            await settleStillUpgradesForTests();
            expect(convertCallCount() === callsBefore + 1, 'the rejected sticker is not rendered again');
            expect((await getCachedMedia(uniqueId))?.kind === 'animated_sticker_still', 'the still stays');
        });
    })
);

cases.push(
    await runCase('a second hit inside the transient cooldown does not call /convert', async () => {
        resetStillUpgradesForTests();
        await withConverter({ convert: 'busy', still: 'png' }, async () => {
            const uniqueId = `upgrade-busy-${takeMessageId()}`;
            await seedStillRow(uniqueId);
            const { bot } = createStickerBot();
            const callsBefore = convertCallCount();

            await quietly(() => sendSticker(bot, uniqueId));
            await quietly(() => settleStillUpgradesForTests());
            expect(convertCallCount() === callsBefore + 1, 'the busy converter is tried once');

            resetStillUpgradeClockForTests();
            await quietly(() => sendSticker(bot, uniqueId));
            await settleStillUpgradesForTests();
            expect(convertCallCount() === callsBefore + 1, 'the cooldown holds the next attempt back');
        });
    })
);

cases.push(
    await runCase('the converter status decides permanent or transient', async () => {
        const permanent = [400, 413, 415, 422].filter((status) => renderFailureOfStatus(status) !== 'permanent');
        const transient = [408, 425, 429, 499, 500, 503, 504].filter((status) => renderFailureOfStatus(status) !== 'transient');
        expect(permanent.length === 0, `document rejections are permanent (wrong: ${JSON.stringify(permanent)})`);
        expect(transient.length === 0, `passing conditions are transient (wrong: ${JSON.stringify(transient)})`);
    })
);

/** A scheduler clock the limiter cases move by hand */
const createClock = (startMs: number): { nowMs: () => number; advance: (ms: number) => void } => {
    let current = startMs;
    return { nowMs: () => current, advance: (ms) => { current += ms; } };
};

const MINUTE_MS = 60 * 1000;

cases.push(
    await runCase('the upgrade limiter: unconfigured, single flight, global gap and backoff', async () => {
        resetStillUpgradesForTests();
        const clock = createClock(Date.now());
        const configured = { isConverterConfigured: () => true, nowMs: clock.nowMs };
        const attempts: string[] = [];
        const failing = (fileUniqueId: string): Parameters<typeof scheduleStillUpgrade>[0] => ({
            fileUniqueId,
            attempt: async () => {
                attempts.push(fileUniqueId);
                return { status: 'failed', failure: 'transient' };
            },
        });

        expect(
            !scheduleStillUpgrade(failing('limit-a'), { isConverterConfigured: () => false, nowMs: clock.nowMs }),
            'an unconfigured converter schedules nothing'
        );
        expect(attempts.length === 0, 'and runs nothing');

        let release: () => void = () => undefined;
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        expect(
            scheduleStillUpgrade(
                { fileUniqueId: 'limit-slow', attempt: async () => { await blocked; return { status: 'upgraded' }; } },
                configured
            ),
            'the first attempt starts'
        );
        clock.advance(2 * MINUTE_MS);
        expect(!scheduleStillUpgrade(failing('limit-a'), configured), 'one attempt at a time');
        release();
        await settleStillUpgradesForTests();

        expect(scheduleStillUpgrade(failing('limit-a'), configured), 'after it ends, the next sticker starts');
        await quietly(() => settleStillUpgradesForTests());
        expect(!scheduleStillUpgrade(failing('limit-b'), configured), 'a second sticker within the global gap waits');
        clock.advance(MINUTE_MS);
        expect(scheduleStillUpgrade(failing('limit-b'), configured), 'past the gap it starts');
        await quietly(() => settleStillUpgradesForTests());

        clock.advance(10 * MINUTE_MS);
        expect(!scheduleStillUpgrade(failing('limit-a'), configured), 'a transient failure cools down 15 minutes');
        clock.advance(6 * MINUTE_MS);
        expect(scheduleStillUpgrade(failing('limit-a'), configured), 'after 15 minutes it is retried');
        await quietly(() => settleStillUpgradesForTests());
        clock.advance(20 * MINUTE_MS);
        expect(!scheduleStillUpgrade(failing('limit-a'), configured), 'the second failure doubles the cooldown');
        clock.advance(11 * MINUTE_MS);
        expect(scheduleStillUpgrade(failing('limit-a'), configured), 'after 30 minutes it is retried');
        await quietly(() => settleStillUpgradesForTests());

        noteTgsRenderFailure('limit-c', 'permanent', clock.nowMs());
        clock.advance(24 * 60 * MINUTE_MS);
        expect(!scheduleStillUpgrade(failing('limit-c'), configured), 'a permanent failure is never retried');

        clock.advance(MINUTE_MS);
        expect(
            scheduleStillUpgrade({ fileUniqueId: 'limit-throws', attempt: async () => { throw new Error('download failed'); } }, configured),
            'an attempt that throws still starts'
        );
        await quietly(() => settleStillUpgradesForTests());
        clock.advance(MINUTE_MS);
        expect(!scheduleStillUpgrade(failing('limit-throws'), configured), 'and counts as a transient failure');
        expect(
            JSON.stringify(attempts) === JSON.stringify(['limit-a', 'limit-b', 'limit-a', 'limit-a']),
            `only the allowed attempts ran (got ${JSON.stringify(attempts)})`
        );
        resetStillUpgradesForTests();
    })
);

await settleStillUpgradesForTests();
await converter.close();
await sequelize.close();

reportResults(cases);
