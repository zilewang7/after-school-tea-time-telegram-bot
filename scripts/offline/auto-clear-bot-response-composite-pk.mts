/**
 * Offline regression cases for P0-1: `clearExpiredData` must delete expired
 * `BotResponse` rows by composite PK `(chatId, messageId)`, never by
 * `messageId` alone, so active replies in another chat with colliding
 * message ids survive.
 *
 * Run: pnpm test:offline auto-clear-bot-response-composite-pk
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

const db = await setupOfflineDb();
const { Message } = db;
const { BotResponse, ButtonState } = await import('../../src/db/botResponseDTO.js');
const { BotReplyMessage } = await import('../../src/db/botReplyMessageDTO.js');
const { ContextExclusion } = await import('../../src/db/contextExclusionDTO.js');
const { MessageReaction } = await import('../../src/db/messageReactionDTO.js');
const { clearExpiredData } = await import('../../src/ingest/auto-save.js');

const EXPIRED_DATE = new Date('2020-01-01T00:00:00.000Z');
const FRESH_DATE = new Date();

interface SeedOptions {
    readonly chatId: number;
    readonly messageId: number;
    readonly userMessageId: number;
    readonly timestamp: Date;
    readonly label: string;
}

const seedReplyWithCascadeRows = async (options: SeedOptions): Promise<void> => {
    const { chatId, messageId, userMessageId, timestamp, label } = options;
    await Message.create({
        chatId,
        messageId,
        fromBotSelf: true,
        date: timestamp,
        userName: 'bot',
        text: `msg-${label}`,
        quoteText: null,
        file: null,
        fileMime: null,
        fileUniqueId: null,
        replyToId: userMessageId,
        chatCommand: null,
        modelParts: null,
        mediaHint: null,
        messageKind: null,
        messageDetail: null,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
    await BotResponse.create({
        chatId,
        messageId,
        userMessageId,
        currentVersionIndex: 0,
        versions: JSON.stringify([{ text: `reply-${label}`, model: 'gemini-4-hydrogen', timestamp: timestamp.getTime() }]),
        buttonState: ButtonState.NONE,
        metadata: '{}',
        createdAt: timestamp,
        updatedAt: timestamp,
    });
    await BotReplyMessage.create({
        chatId,
        messageId,
        canonicalMessageId: messageId,
        part: 'body',
        partIndex: 1,
        createdAt: timestamp,
    });
    await MessageReaction.create({
        chatId,
        messageId,
        sourceMessageId: messageId,
        part: 'body',
        partIndex: 1,
        userId: 1001,
        actorChatId: null,
        userName: 'tester',
        fromBotSelf: false,
        kind: 'emoji',
        emoji: '👍',
        customEmojiId: null,
        createdAt: timestamp,
    });
    await ContextExclusion.create({
        chatId,
        messageId,
        createdAt: timestamp,
        createdBy: 1001,
    });
};

const results: CaseResult[] = [];

results.push(
    await runCase('expired BotResponse in chat A does not delete active BotResponse with same messageId in chat B', async () => {
        const chatA = OFFLINE_CHAT_ID;
        const chatB = OFFLINE_CHAT_ID - 1;
        const sharedMessageId = takeMessageId();

        await seedReplyWithCascadeRows({
            chatId: chatA,
            messageId: sharedMessageId,
            userMessageId: sharedMessageId - 1,
            timestamp: EXPIRED_DATE,
            label: 'expired-chat-a',
        });
        await seedReplyWithCascadeRows({
            chatId: chatB,
            messageId: sharedMessageId,
            userMessageId: sharedMessageId - 1,
            timestamp: FRESH_DATE,
            label: 'active-chat-b',
        });

        await clearExpiredData();

        const chatAResponse = await BotResponse.findOne({ where: { chatId: chatA, messageId: sharedMessageId } });
        const chatBResponse = await BotResponse.findOne({ where: { chatId: chatB, messageId: sharedMessageId } });
        const chatBMessage = await Message.findOne({ where: { chatId: chatB, messageId: sharedMessageId } });
        const chatBParts = await BotReplyMessage.count({ where: { chatId: chatB, canonicalMessageId: sharedMessageId } });
        const chatBReactions = await MessageReaction.count({ where: { chatId: chatB, messageId: sharedMessageId } });
        const chatBExclusions = await ContextExclusion.count({ where: { chatId: chatB, messageId: sharedMessageId } });

        expect(chatAResponse === null, 'expired BotResponse in chat A is deleted');
        expect(chatBResponse !== null, 'active BotResponse in chat B with same messageId survives');
        expect(chatBMessage !== null, 'active Message in chat B survives');
        expect(chatBParts === 1, `active BotReplyMessage in chat B survives (count=${chatBParts})`);
        expect(chatBReactions === 1, `active MessageReaction in chat B survives (count=${chatBReactions})`);
        expect(chatBExclusions === 1, `active ContextExclusion in chat B survives (count=${chatBExclusions})`);

        await BotReplyMessage.destroy({ where: { chatId: chatB, canonicalMessageId: sharedMessageId } });
        await MessageReaction.destroy({ where: { chatId: chatB, messageId: sharedMessageId } });
        await ContextExclusion.destroy({ where: { chatId: chatB, messageId: sharedMessageId } });
        await BotResponse.destroy({ where: { chatId: chatB, messageId: sharedMessageId } });
        await Message.destroy({ where: { chatId: chatB, messageId: sharedMessageId } });
    })
);

results.push(
    await runCase('multi-batch composite PK BotResponse cleanup spares colliding active replies in another chat', async () => {
        const chatA = OFFLINE_CHAT_ID - 2;
        const chatB = OFFLINE_CHAT_ID - 3;
        const sharedIds: number[] = [];
        // 65 rows span 2 batches (CLEANUP_BATCH_SIZE = 50)
        for (let index = 0; index < 65; index += 1) {
            const messageId = takeMessageId();
            sharedIds.push(messageId);
            await BotResponse.create({
                chatId: chatA,
                messageId,
                userMessageId: messageId - 1,
                currentVersionIndex: 0,
                versions: JSON.stringify([{ text: `expired-${index}`, model: 'gemini-4-hydrogen', timestamp: EXPIRED_DATE.getTime() }]),
                buttonState: ButtonState.NONE,
                metadata: '{}',
                createdAt: EXPIRED_DATE,
                updatedAt: EXPIRED_DATE,
            });
            await BotResponse.create({
                chatId: chatB,
                messageId,
                userMessageId: messageId - 1,
                currentVersionIndex: 0,
                versions: JSON.stringify([{ text: `fresh-${index}`, model: 'gemini-4-hydrogen', timestamp: FRESH_DATE.getTime() }]),
                buttonState: ButtonState.NONE,
                metadata: '{}',
                createdAt: FRESH_DATE,
                updatedAt: FRESH_DATE,
            });
        }

        await clearExpiredData();

        const remainingA = await BotResponse.count({ where: { chatId: chatA, messageId: sharedIds } });
        const remainingB = await BotResponse.count({ where: { chatId: chatB, messageId: sharedIds } });
        expect(remainingA === 0, `all 65 expired BotResponse rows in chat A deleted (remaining=${remainingA})`);
        expect(remainingB === 65, `all 65 active BotResponse rows in chat B survived (remaining=${remainingB})`);

        await BotResponse.destroy({ where: { chatId: chatB, messageId: sharedIds } });
    })
);

reportResults(results);
