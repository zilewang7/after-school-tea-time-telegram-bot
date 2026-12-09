/**
 * Bot API 8.0 `savePreparedInlineMessage` bridge for `POST /api/shares/:token/prepared-message`
 * (Phase 3 Slice 3C).
 *
 * Tries the primary `botApi` first and falls back to the cloud `getWidgetApi()`
 * root if a local Bot API server answers 404 (method not found), matching the
 * widget API cloud-fallback pattern.
 */
import { GrammyError, InlineKeyboard, type Api } from 'grammy';
import type { InlineQueryResultArticle } from 'grammy/types';
import { getWidgetApi } from '../../telegram/widget-api.js';
import type { PreparedShareMessageResponse } from '../../shared/contracts/chat/shares.js';
import type { ShareRow } from './share-types.js';
import { miniAppShareLink, shareUrlOf } from './share-urls.js';

export interface SavePreparedShareInput {
    readonly userId: number;
    readonly share: ShareRow;
    readonly origin: string;
}

export type SavePreparedShareFn = (input: SavePreparedShareInput) => Promise<PreparedShareMessageResponse>;

const buildShareUrl = (origin: string, token: string): string => {
    const configured = shareUrlOf(token);
    if (configured.startsWith('http://') || configured.startsWith('https://')) return configured;
    return `${origin.replace(/\/+$/, '')}/s/${token}`;
};

const buildInlineArticle = (share: ShareRow, url: string): InlineQueryResultArticle => {
    const isConversation = share.kind === 'conversation';
    const title = isConversation ? '分享一段对话' : '分享一条 AI 回复';
    const description = isConversation
        ? `对话 #${share.rootId ?? 0} 的公开快照链接`
        : `回复 #${share.firstMessageId ?? 0} 的公开快照链接`;
    const miniAppUrl = miniAppShareLink(share.token);
    const keyboard = new InlineKeyboard().url('打开分享链接', url);
    if (miniAppUrl !== null) {
        keyboard.url('在 Mini App 打开', miniAppUrl);
    }

    return {
        type: 'article',
        id: `share_${share.token}`,
        title,
        description,
        url,
        input_message_content: {
            message_text: `${title}\n${url}`,
        },
        reply_markup: keyboard,
    };
};

interface PreparedMessageApiResult {
    readonly id: string;
    readonly expiration_date: number;
}

const callSavePrepared = async (
    api: Pick<Api, 'raw'>,
    userId: number,
    article: InlineQueryResultArticle
): Promise<PreparedMessageApiResult> =>
    api.raw.savePreparedInlineMessage({
        user_id: userId,
        result: article,
        allow_user_chats: true,
        allow_group_chats: true,
        allow_channel_chats: true,
        allow_bot_chats: false,
    });

export const createPreparedShareSaver = (botApi: Api | null): SavePreparedShareFn => async (input) => {
    const url = buildShareUrl(input.origin, input.share.token);
    const article = buildInlineArticle(input.share, url);

    let saved: PreparedMessageApiResult;
    if (botApi !== null) {
        try {
            saved = await callSavePrepared(botApi, input.userId, article);
        } catch (error: unknown) {
            if (error instanceof GrammyError && error.error_code === 404) {
                saved = await callSavePrepared(getWidgetApi(), input.userId, article);
            } else {
                throw error;
            }
        }
    } else {
        saved = await callSavePrepared(getWidgetApi(), input.userId, article);
    }

    return {
        preparedMessageId: saved.id,
        expiresAt: new Date(saved.expiration_date * 1000).toISOString(),
    };
};
