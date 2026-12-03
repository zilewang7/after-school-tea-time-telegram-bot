/**
 * Message and link lookup queries used by `/chat` selection and context
 * assembly, isolated inside `src/db/`.
 */
import { Op } from '@sequelize/core';
import { Message } from '../messageDTO.js';
import { MessageLink } from '../messageLinkDTO.js';

export interface ChatCommandCandidateRow {
    messageId: number;
    userName: string;
    text: string | null;
}

export interface ChatCommandRecentCandidateRow extends ChatCommandCandidateRow {
    date: Date;
}

/** Distinct `linkedMessageId` targets linked from any of `sourceMessageIds` in a chat. */
export const listLinkedMessageIdsForSources = async (
    chatId: number,
    sourceMessageIds: readonly number[]
): Promise<number[]> => {
    if (sourceMessageIds.length === 0) return [];
    const links = await MessageLink.findAll({
        where: { chatId, sourceMessageId: { [Op.in]: [...sourceMessageIds] } },
        attributes: ['linkedMessageId'],
    });
    return [...new Set(links.map((link) => link.linkedMessageId))];
};

/** Messages strictly between `targetMessageId` and `commandMessageId`, ascending. */
export const listChatCommandSequentialCandidates = async (input: {
    readonly chatId: number;
    readonly targetMessageId: number;
    readonly commandMessageId: number;
    readonly userNames?: readonly string[];
    readonly limit: number;
}): Promise<ChatCommandCandidateRow[]> =>
    Message.findAll({
        where: {
            chatId: input.chatId,
            messageId: { [Op.gt]: input.targetMessageId, [Op.lt]: input.commandMessageId },
            ...(input.userNames !== undefined ? { userName: { [Op.in]: [...input.userNames] } } : {}),
        },
        attributes: ['messageId', 'userName', 'text'],
        order: [['messageId', 'ASC']],
        limit: input.limit,
    });

/** Messages strictly before `beforeMessageId`, descending. */
export const listChatCommandRecentCandidates = async (input: {
    readonly chatId: number;
    readonly beforeMessageId: number;
    readonly limit: number;
}): Promise<ChatCommandRecentCandidateRow[]> =>
    Message.findAll({
        where: { chatId: input.chatId, messageId: { [Op.lt]: input.beforeMessageId } },
        attributes: ['messageId', 'userName', 'text', 'date'],
        order: [['messageId', 'DESC']],
        limit: input.limit,
    });
