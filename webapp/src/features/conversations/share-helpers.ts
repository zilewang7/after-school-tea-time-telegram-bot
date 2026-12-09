import { match } from 'ts-pattern';
import type { ShareCreateRequest, ShareKind } from '../../contracts';
import type { ShareQuery } from './conversation-api';

/** What a share bar can point at: one pinned reply version or one whole conversation. */
export type ShareTarget =
    | {
          readonly kind: 'reply';
          readonly chatId: number;
          readonly firstMessageId: number;
          readonly versionId: number;
      }
    | {
          readonly kind: 'conversation';
          readonly chatId: number;
          readonly rootId: number;
      };

export const shareQueryOf = (target: ShareTarget): ShareQuery =>
    match(target)
        .returnType<ShareQuery>()
        .with({ kind: 'reply' }, (reply) => ({
            kind: 'reply',
            chatId: reply.chatId,
            firstMessageId: reply.firstMessageId,
            rootId: null,
            versionId: reply.versionId,
        }))
        .with({ kind: 'conversation' }, (conversation) => ({
            kind: 'conversation',
            chatId: conversation.chatId,
            firstMessageId: null,
            rootId: conversation.rootId,
            versionId: null,
        }))
        .exhaustive();

export const shareCreateRequestOf = (target: ShareTarget): ShareCreateRequest =>
    match(target)
        .returnType<ShareCreateRequest>()
        .with({ kind: 'reply' }, (reply) => ({
            kind: 'reply',
            chatId: reply.chatId,
            firstMessageId: reply.firstMessageId,
            versionId: reply.versionId,
        }))
        .with({ kind: 'conversation' }, (conversation) => ({
            kind: 'conversation',
            chatId: conversation.chatId,
            rootId: conversation.rootId,
        }))
        .exhaustive();

export const shareTextOf = (chatName: string, kind: ShareKind): string =>
    kind === 'reply' ? `来自 ${chatName} 的 bot 回复` : `来自 ${chatName} 的对话分享`;

const TELEGRAM_SHARE_URL = 'https://t.me/share/url';

export const telegramShareUrlOf = (url: string, text: string): string =>
    `${TELEGRAM_SHARE_URL}?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`;
