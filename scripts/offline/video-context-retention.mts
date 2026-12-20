/**
 * Offline cases for the global `keepVideosInContext` switch:
 * - Default (on): video/video_note files remain attached across later turns and
 *   keep the concise factual nudge.
 * - Off: video/video_note files are attached only in the first reply turn that
 *   sees them (including older videos pulled in via `/chat` links), with a
 *   nudge instructing the model to watch and describe the video content; later
 *   turns omit the bytes and annotate the header. Retries, empty prior bot
 *   replies, GIFs (`animation`), and animated stickers stay unaffected.
 *
 * Run: npx tsx scripts/offline/video-context-retention.mts
 */
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import type { ModelCapabilities, UnifiedContentPart, UnifiedMessage } from '../../src/ai/types.js';

delete process.env.LUOXU_PREVIEW_URL;

const db = await setupOfflineDb();
const { Message, putCachedMedia } = db;
const { MessageLink } = await import('../../src/db/messageLinkDTO.js');
const { buildContext } = await import('../../src/reply/context-builder.js');
const { findPriorReplyVideoIds } = await import('../../src/reply/context-video-retention.js');
const {
    getGlobalKeepVideosInContext,
    loadChatSettingsCache,
    updateGlobalSettings,
} = await import('../../src/services/chat-settings-service.js');

const ALL_MODAL: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: true,
};

const OWNER = { userId: 1, isOwner: true } as const;
const VIDEO_BYTES = Buffer.from('offline-video-retention-mp4-bytes');
const GIF_BYTES = Buffer.from('offline-video-retention-gif-bytes');
const STICKER_BYTES = Buffer.from('offline-video-retention-sticker-bytes');

let mediaSeq = 0;
const seedCachedMedia = async (
    kind: string,
    mimeType: string,
    data: Buffer
): Promise<string> => {
    mediaSeq += 1;
    const fileUniqueId = `video-retention-${kind}-${mediaSeq}`;
    await putCachedMedia({
        fileUniqueId,
        mime: mimeType,
        data,
        sizeBytes: data.length,
        kind,
        durationSeconds: 5,
    });
    return fileUniqueId;
};

const seedMessage = async (options: {
    text?: string | null;
    fromBotSelf?: boolean;
    replyToId?: number | null;
    fileUniqueId?: string | null;
    fileMime?: string | null;
    mediaHint?: string | null;
    chatCommand?: string | null;
} = {}): Promise<number> => {
    const messageId = takeMessageId();
    await Message.create({
        chatId: OFFLINE_CHAT_ID,
        messageId,
        fromBotSelf: options.fromBotSelf ?? false,
        userId: options.fromBotSelf ? 999 : 42,
        date: new Date(messageId * 1000),
        userName: options.fromBotSelf ? 'k_on_bot' : 'tester',
        text: options.text === undefined ? `msg ${messageId}` : options.text,
        quoteText: null,
        file: null,
        fileMime: options.fileMime ?? null,
        fileUniqueId: options.fileUniqueId ?? null,
        replyToId: options.replyToId ?? null,
        chatCommand: options.chatCommand ?? null,
        modelParts: null,
        mediaHint: options.mediaHint ?? null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        messageKind: null,
        messageDetail: null,
        ocrText: null,
        deletedAt: null,
    });
    return messageId;
};

const getMessageRow = async (messageId: number) => {
    const row = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId } });
    if (!row) throw new Error(`seeded message ${messageId} missing`);
    return row;
};

const textOf = (message: UnifiedMessage): string =>
    typeof message.content === 'string'
        ? message.content
        : message.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text ?? '')
              .join('\n');

const videoMediaPartsOf = (messages: readonly UnifiedMessage[]): UnifiedContentPart[] =>
    messages.flatMap((message) =>
        typeof message.content === 'string'
            ? []
            : message.content.filter(
                  (part) => part.type === 'media' && Boolean(part.mimeType?.startsWith('video/'))
              )
    );

await loadChatSettingsCache();

const results: CaseResult[] = [];

results.push(
    await runCase('default on: keeps video across turns with concise factual nudge', async () => {
        expect(getGlobalKeepVideosInContext() === true, 'global switch defaults to on');
        const videoUid = await seedCachedMedia('video', 'video/mp4', VIDEO_BYTES);
        const videoMsgId = await seedMessage({
            text: '看看这个视频',
            fileUniqueId: videoUid,
            fileMime: 'video/mp4',
            mediaHint: 'a video',
        });
        const firstBuilt = await buildContext(await getMessageRow(videoMsgId), {
            capabilities: ALL_MODAL,
        });
        expect(videoMediaPartsOf(firstBuilt.messages).length === 1, 'first turn attaches video');
        const firstText = firstBuilt.messages.map(textOf).join('\n');
        expect(
            firstText.includes('[system] A video file is attached to this message and visible to you.'),
            'first turn emits factual nudge'
        );
        expect(
            !firstText.includes('Because videos are only kept in the first turn'),
            'default on mode does not add forced description instruction'
        );

        const botReplyId = await seedMessage({
            fromBotSelf: true,
            replyToId: videoMsgId,
            text: '视频里是一只猫在弹吉他。',
        });
        const followUpId = await seedMessage({
            replyToId: botReplyId,
            text: '它弹的是什么曲子？',
        });
        const secondBuilt = await buildContext(await getMessageRow(followUpId), {
            capabilities: ALL_MODAL,
        });
        expect(videoMediaPartsOf(secondBuilt.messages).length === 1, 'second turn still keeps video when switch is on');
    })
);

results.push(
    await runCase('off: first turn keeps video with description nudge; later turn omits bytes; retry keeps video', async () => {
        await updateGlobalSettings({ keepVideosInContext: false }, OWNER);
        expect(getGlobalKeepVideosInContext() === false, 'global switch turned off');

        const videoUid = await seedCachedMedia('video', 'video/mp4', VIDEO_BYTES);
        const videoMsgId = await seedMessage({
            text: '帮我看下这段视频',
            fileUniqueId: videoUid,
            fileMime: 'video/mp4',
            mediaHint: 'a video',
        });

        const firstBuilt = await buildContext(await getMessageRow(videoMsgId), {
            capabilities: ALL_MODAL,
        });
        expect(videoMediaPartsOf(firstBuilt.messages).length === 1, 'first turn keeps video bytes');
        const firstText = firstBuilt.messages.map(textOf).join('\n');
        expect(
            firstText.includes('Because videos are only kept in the first turn they enter context'),
            'first turn includes description requirement nudge'
        );
        expect(
            firstText.includes('<details><summary>...</summary>...</details>'),
            'first turn directs long standalone video descriptions into a collapsible details block'
        );

        const botReplyId = await seedMessage({
            fromBotSelf: true,
            replyToId: videoMsgId,
            text: '视频里展示了东京街头下雨的场景。',
        });
        const followUpId = await seedMessage({
            replyToId: botReplyId,
            text: '刚才画面里是什么颜色的伞？',
        });

        const secondBuilt = await buildContext(await getMessageRow(followUpId), {
            capabilities: ALL_MODAL,
        });
        expect(videoMediaPartsOf(secondBuilt.messages).length === 0, 'later turn omits video bytes');
        const secondText = secondBuilt.messages.map(textOf).join('\n');
        expect(
            secondText.includes('[sent a video — omitted in later turns, rely on earlier replies]'),
            'later turn annotates omitted video header'
        );
        expect(
            !secondText.includes('not visible to you'),
            'omission header does not double up with not visible to you'
        );
        expect(
            !secondText.includes('A video file is attached to this message'),
            'omitted video does not emit attachment nudge'
        );

        // Retrying the first bot reply excludes `botReplyId`, so the video is first-turn again.
        const retryBuilt = await buildContext(await getMessageRow(videoMsgId), {
            capabilities: ALL_MODAL,
            excludeMessageIds: [botReplyId],
        });
        expect(videoMediaPartsOf(retryBuilt.messages).length === 1, 'retry of first turn still keeps video bytes');
        expect(
            retryBuilt.messages.map(textOf).join('\n').includes('Because videos are only kept in the first turn'),
            'retry of first turn still includes description requirement'
        );
    })
);

results.push(
    await runCase('off: older video pulled in later via /chat link is kept on its first turn, omitted on the next', async () => {
        await updateGlobalSettings({ keepVideosInContext: false }, OWNER);

        // Older video sent before an unrelated bot conversation
        const oldVideoUid = await seedCachedMedia('video_note', 'video/mp4', VIDEO_BYTES);
        const oldVideoMsgId = await seedMessage({
            text: '早先发的圆形视频',
            fileUniqueId: oldVideoUid,
            fileMime: 'video/mp4',
            mediaHint: 'a video note',
        });
        const q1Id = await seedMessage({ text: '聊点别的' });
        const b1Id = await seedMessage({
            fromBotSelf: true,
            replyToId: q1Id,
            text: '好呀，聊什么？',
        });
        // Now the user replies to b1 and pulls `oldVideoMsgId` in via `/chat`
        const pullTurnId = await seedMessage({
            replyToId: b1Id,
            text: '顺便看看前面那个视频',
            chatCommand: '/chat',
        });
        await MessageLink.create({
            chatId: OFFLINE_CHAT_ID,
            sourceMessageId: pullTurnId,
            linkedMessageId: oldVideoMsgId,
        });

        const pullBuilt = await buildContext(await getMessageRow(pullTurnId), {
            capabilities: ALL_MODAL,
        });
        expect(
            videoMediaPartsOf(pullBuilt.messages).length === 1,
            'older video pulled in for the first time via /chat keeps its bytes despite messageId < b1'
        );
        expect(
            pullBuilt.messages.map(textOf).join('\n').includes('Because videos are only kept in the first turn'),
            'pulled-in first-turn video gets description requirement'
        );

        // Next turn after bot replies to `pullTurnId`: now the video has been seen by b2
        const b2Id = await seedMessage({
            fromBotSelf: true,
            replyToId: pullTurnId,
            text: '圆形视频里是一个人在挥手打招呼。',
        });
        const afterPullId = await seedMessage({
            replyToId: b2Id,
            text: '他在哪里拍的？',
        });
        const afterPullBuilt = await buildContext(await getMessageRow(afterPullId), {
            capabilities: ALL_MODAL,
        });
        expect(
            videoMediaPartsOf(afterPullBuilt.messages).length === 0,
            'turn after bot replied to the pulled-in video omits its bytes'
        );
        expect(
            afterPullBuilt.messages
                .map(textOf)
                .join('\n')
                .includes('[sent a video note — omitted in later turns, rely on earlier replies]'),
            'omitted video note header is annotated'
        );
    })
);

results.push(
    await runCase('off: GIF animations and animated stickers are unaffected', async () => {
        await updateGlobalSettings({ keepVideosInContext: false }, OWNER);

        const gifUid = await seedCachedMedia('animation', 'video/mp4', GIF_BYTES);
        const gifMsgId = await seedMessage({
            text: '发个动图',
            fileUniqueId: gifUid,
            fileMime: 'video/mp4',
            mediaHint: 'an animation',
        });
        const stickerUid = await seedCachedMedia('video_sticker', 'video/webm', STICKER_BYTES);
        const stickerMsgId = await seedMessage({
            replyToId: gifMsgId,
            text: null,
            fileUniqueId: stickerUid,
            fileMime: 'video/webm',
            mediaHint: 'an animated sticker (a short video clip)',
        });

        const firstBuilt = await buildContext(await getMessageRow(stickerMsgId), {
            capabilities: ALL_MODAL,
        });
        expect(videoMediaPartsOf(firstBuilt.messages).length === 2, 'GIF and animated sticker both attach');
        expect(
            !firstBuilt.messages.map(textOf).join('\n').includes('Because videos are only kept in the first turn'),
            'GIF and animated sticker do not trigger forced video description nudge'
        );

        const botReplyId = await seedMessage({
            fromBotSelf: true,
            replyToId: stickerMsgId,
            text: '哈哈哈好可爱',
        });
        const followUpId = await seedMessage({
            replyToId: botReplyId,
            text: '再来一个',
        });
        const secondBuilt = await buildContext(await getMessageRow(followUpId), {
            capabilities: ALL_MODAL,
        });
        expect(
            videoMediaPartsOf(secondBuilt.messages).length === 2,
            'GIF and animated sticker stay attached on later turns even when keepVideosInContext is off'
        );
    })
);

results.push(
    await runCase('pure graph helper: ignores empty/in-flight bot replies and respects absorbed interjections', async () => {
        const makeMsg = (overrides: {
            messageId: number;
            fromBotSelf?: boolean;
            replyToId?: number | null;
            text?: string | null;
            mediaHint?: string | null;
        }) => ({
            chatId: OFFLINE_CHAT_ID,
            messageId: overrides.messageId,
            fromBotSelf: overrides.fromBotSelf ?? false,
            userId: overrides.fromBotSelf ? 999 : 42,
            date: new Date(overrides.messageId * 1000),
            userName: overrides.fromBotSelf ? 'bot' : 'user',
            text: overrides.text ?? null,
            quoteText: null,
            file: null,
            fileMime: null,
            fileUniqueId: null,
            replyToId: overrides.replyToId ?? null,
            chatCommand: null,
            modelParts: null,
            mediaHint: overrides.mediaHint ?? null,
            forwardOrigin: null,
            forwardFromId: null,
            viaBot: null,
            messageKind: null,
            messageDetail: null,
            ocrText: null,
            deletedAt: null,
            mediaOmitted: false,
        });

        // Empty bot reply does not count as having described the video
        const emptyPrior = findPriorReplyVideoIds({
            messages: [
                makeMsg({ messageId: 10, text: '看视频', mediaHint: 'a video' }),
                makeMsg({ messageId: 11, fromBotSelf: true, replyToId: 10, text: '' }),
                makeMsg({ messageId: 12, replyToId: 11, text: '重试一下' }),
            ],
            links: [],
            absorbedInterjections: new Map(),
        });
        expect(emptyPrior.size === 0, 'empty prior bot reply keeps video for next turn');

        // In-flight bot reply does not count as completed
        const inflightPrior = findPriorReplyVideoIds({
            messages: [
                makeMsg({ messageId: 10, text: '看视频', mediaHint: 'a video' }),
                makeMsg({ messageId: 11, fromBotSelf: true, replyToId: 10, text: '部分流式输出' }),
                makeMsg({ messageId: 12, replyToId: 11, text: '追问' }),
            ],
            links: [],
            absorbedInterjections: new Map(),
            inFlightBotReplyIds: new Set([11]),
        });
        expect(inflightPrior.size === 0, 'in-flight bot reply keeps video');

        // Absorbed interjection video (messageId > botReply.messageId) counts as seen by that bot reply
        const absorbedPrior = findPriorReplyVideoIds({
            messages: [
                makeMsg({ messageId: 20, text: '开始' }),
                makeMsg({ messageId: 21, fromBotSelf: true, replyToId: 20, text: '我已经看到你中途发的视频了' }),
                makeMsg({ messageId: 22, replyToId: 20, text: '补发一个视频', mediaHint: 'a video' }),
                makeMsg({ messageId: 23, replyToId: 21, text: '继续聊' }),
            ],
            links: [],
            absorbedInterjections: new Map([[21, [22]]]),
        });
        expect(absorbedPrior.has(22), 'video absorbed as interjection is marked seen for subsequent turns');
    })
);

await updateGlobalSettings({ keepVideosInContext: true }, OWNER);
reportResults(results);
