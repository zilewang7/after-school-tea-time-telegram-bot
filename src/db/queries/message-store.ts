import type { Transaction } from '@sequelize/core';
import { getBotUserIdNumber } from '../../config/bot-identity.js';
import { Message } from '../messageDTO.js';
import { getBlob } from '../../util.js';
import { addAsyncFileSaveTask, removeAsyncFileSaveTask } from '../../state.js';

export interface SaveMessageInfo {
    chatId: number;
    messageId: number;
    userId: number;
    date: Date;
    userName?: string;
    message?: string;
    quoteText?: string;
    fileLink?: string;
    fileBuffer?: Buffer;
    fileMime?: string;
    fileUniqueId?: string;
    replyToId?: number;
    modelParts?: any;
    mediaHint?: string | null;
    forwardOrigin?: string | null;
    forwardFromId?: number | null;
    viaBot?: string | null;
    /** Serialized `/chat` parameters when this message is a `/chat` summon */
    chatCommand?: string | null;
    /** Machine token of a non-text message type (see ../message-kind.ts) */
    messageKind?: string | null;
    /** Model-readable one-line detail of `messageKind` */
    messageDetail?: string | null;
    transaction?: Transaction;
}

export const saveMessage = async (info: SaveMessageInfo): Promise<void> => {
    const {
        chatId,
        messageId,
        userId,
        date = new Date(),
        userName = '佚名',
        message,
        quoteText,
        fileLink,
        fileBuffer,
        fileMime,
        fileUniqueId,
        replyToId,
        modelParts,
        mediaHint,
        forwardOrigin,
        forwardFromId,
        viaBot,
        chatCommand,
        messageKind,
        messageDetail,
        transaction,
    } = info;

    const fromBotSelf = userId === getBotUserIdNumber();
    // Callers pass Number(env) shapes that can be NaN; never write that
    const authorId = Number.isFinite(userId) ? userId : null;

    // async file save
    const saveFile = async (link: string) => {
        try {
            const blob = await getBlob(link);
            const fetchedBuffer = blob ? Buffer.from(await blob.arrayBuffer()) : undefined;

            if (fetchedBuffer) {
                const storedMessage = await Message.findOne({ where: { chatId, messageId }, transaction });
                if (storedMessage) {
                    storedMessage.file = fetchedBuffer;
                    if (fileMime !== undefined) {
                        storedMessage.fileMime = fileMime;
                    }
                    await storedMessage.save({ transaction });
                }
            }
        } catch (error) {
            console.error('保存文件失败', error);
        } finally {
            removeAsyncFileSaveTask(chatId, messageId, 'legacy-file-link');
        }
    };

    const existingMessage = await Message.findOne({ where: { chatId, messageId }, transaction });
    if (existingMessage) {
        existingMessage.text = message ?? existingMessage.text;
        existingMessage.userId = authorId;
        existingMessage.date = date;
        existingMessage.quoteText = quoteText ?? existingMessage.quoteText;
        if (modelParts !== undefined) {
            existingMessage.modelParts = modelParts;
        }
        if (fileUniqueId !== undefined) {
            existingMessage.fileUniqueId = fileUniqueId;
        }
        if (mediaHint !== undefined) {
            existingMessage.mediaHint = mediaHint;
        }
        if (forwardOrigin !== undefined) {
            existingMessage.forwardOrigin = forwardOrigin;
        }
        if (forwardFromId !== undefined) {
            existingMessage.forwardFromId = forwardFromId;
        }
        if (viaBot !== undefined) {
            existingMessage.viaBot = viaBot;
        }
        if (chatCommand !== undefined) {
            existingMessage.chatCommand = chatCommand;
        }
        // undefined keeps the stored value, null clears it: an edited message or
        // a re-delivered update recomputes the kind from the new content
        if (messageKind !== undefined) {
            existingMessage.messageKind = messageKind;
        }
        if (messageDetail !== undefined) {
            existingMessage.messageDetail = messageDetail;
        }

        if (fileBuffer) {
            existingMessage.file = fileBuffer;
            if (fileMime !== undefined) {
                existingMessage.fileMime = fileMime;
            }
            await existingMessage.save({ transaction });
            return;
        }

        await existingMessage.save({ transaction });

        if (fileLink) {
            addAsyncFileSaveTask(chatId, messageId, 'legacy-file-link');
            void saveFile(fileLink);
        }

        return;
    }

    // No back-reference is written onto the parent: the reply tree is walked by
    // reverse lookup on replyToId (see findReplyChildIds), and the bystanders
    // /chat pulls in are rows in message_links owned by the /chat message. The
    // old `replies` append was an unsynchronized read-modify-write that raced
    // with /chat and silently dropped messages, and dropped them outright when
    // the parent row did not exist yet (a reply arriving mid-stream).
    await Message.create(
        {
            chatId,
            messageId,
            fromBotSelf,
            userId: authorId,
            text: message,
            quoteText,
            date,
            userName,
            file: fileBuffer,
            fileMime: fileMime ?? null,
            fileUniqueId: fileUniqueId ?? null,
            replyToId,
            chatCommand: chatCommand ?? null,
            modelParts: modelParts ?? null,
            mediaHint: mediaHint ?? null,
            forwardOrigin: forwardOrigin ?? null,
            forwardFromId: forwardFromId ?? null,
            viaBot: viaBot ?? null,
            messageKind: messageKind ?? null,
            messageDetail: messageDetail ?? null,
        },
        { transaction }
    );

    if (fileLink && !fileBuffer) {
        addAsyncFileSaveTask(chatId, messageId, 'legacy-file-link');
        void saveFile(fileLink);
    }
};

/**
 * Replace one stored message's text in place. `/jb` uses it: the command line
 * (`/jb policy:… model:…`) must not stay in the history, or every later turn of
 * that tree reads it as part of the conversation.
 */
export const rewriteMessageText = async (chatId: number, messageId: number, text: string): Promise<void> => {
    await Message.update({ text }, { where: { chatId, messageId } });
};

export const getMessage = async (chatId: number, messageId: number): Promise<Message | null> => {
    const message = await Message.findOne({ where: { chatId, messageId } });
    return message;
};
