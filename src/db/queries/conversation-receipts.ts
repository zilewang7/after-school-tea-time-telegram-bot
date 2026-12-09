/**
 * Raw SQL persistence for `conversation_receipts` (Phase 3 Slice 3C).
 *
 * Persists `/panel` conversation receipt message mappings with a 7-day sliding
 * TTL so bot restarts do not drop in-chat operation receipt edits.
 */
import { QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';

export const CONVERSATION_RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface StoredConversationReceiptRow {
    readonly chatId: number;
    readonly rootId: number;
    readonly messageId: number;
    readonly baseMessageJson: string;
    readonly replyMarkupJson: string;
    readonly opsJson: string;
    readonly updatedAt: string;
    readonly expiresAt: string;
}

export interface UpsertConversationReceiptInput {
    readonly chatId: number;
    readonly rootId: number;
    readonly messageId: number;
    readonly baseMessageJson: string;
    readonly replyMarkupJson: string;
    readonly opsJson: string;
    readonly updatedAtMs: number;
    readonly ttlMs?: number;
}

export const upsertConversationReceipt = async (
    input: UpsertConversationReceiptInput
): Promise<void> => {
    const updatedAt = new Date(input.updatedAtMs).toISOString();
    const expiresAt = new Date(input.updatedAtMs + (input.ttlMs ?? CONVERSATION_RECEIPT_TTL_MS)).toISOString();
    await sequelize.query(
        `INSERT INTO conversation_receipts (
            chatId, rootId, messageId, baseMessageJson, replyMarkupJson, opsJson, updatedAt, expiresAt
        ) VALUES (
            :chatId, :rootId, :messageId, :baseMessageJson, :replyMarkupJson, :opsJson, :updatedAt, :expiresAt
        )
        ON CONFLICT (chatId, rootId) DO UPDATE SET
            messageId = excluded.messageId,
            baseMessageJson = excluded.baseMessageJson,
            replyMarkupJson = excluded.replyMarkupJson,
            opsJson = excluded.opsJson,
            updatedAt = excluded.updatedAt,
            expiresAt = excluded.expiresAt`,
        {
            replacements: {
                chatId: input.chatId,
                rootId: input.rootId,
                messageId: input.messageId,
                baseMessageJson: input.baseMessageJson,
                replyMarkupJson: input.replyMarkupJson,
                opsJson: input.opsJson,
                updatedAt,
                expiresAt,
            },
        }
    );
};

export const findConversationReceipt = async (
    chatId: number,
    rootId: number,
    nowMs: number = Date.now()
): Promise<StoredConversationReceiptRow | null> => {
    const nowIso = new Date(nowMs).toISOString();
    const rows = await sequelize.query<StoredConversationReceiptRow>(
        `SELECT chatId, rootId, messageId, baseMessageJson, replyMarkupJson, opsJson, updatedAt, expiresAt
           FROM conversation_receipts
          WHERE chatId = :chatId AND rootId = :rootId AND expiresAt > :nowIso
          LIMIT 1`,
        {
            type: QueryTypes.SELECT,
            replacements: { chatId, rootId, nowIso },
        }
    );
    return rows[0] ?? null;
};

export const hasConversationReceiptsInChat = async (
    chatId: number,
    nowMs: number = Date.now()
): Promise<boolean> => {
    const nowIso = new Date(nowMs).toISOString();
    const rows = await sequelize.query<{ present: number }>(
        `SELECT 1 AS present
           FROM conversation_receipts
          WHERE chatId = :chatId AND expiresAt > :nowIso
          LIMIT 1`,
        {
            type: QueryTypes.SELECT,
            replacements: { chatId, nowIso },
        }
    );
    return rows.length > 0;
};

export const updateConversationReceiptOps = async (
    chatId: number,
    rootId: number,
    opsJson: string,
    updatedAtMs: number,
    ttlMs: number = CONVERSATION_RECEIPT_TTL_MS
): Promise<void> => {
    const updatedAt = new Date(updatedAtMs).toISOString();
    const expiresAt = new Date(updatedAtMs + ttlMs).toISOString();
    await sequelize.query(
        `UPDATE conversation_receipts
            SET opsJson = :opsJson, updatedAt = :updatedAt, expiresAt = :expiresAt
          WHERE chatId = :chatId AND rootId = :rootId`,
        {
            replacements: { chatId, rootId, opsJson, updatedAt, expiresAt },
        }
    );
};

export const deleteConversationReceipt = async (chatId: number, rootId: number): Promise<void> => {
    await sequelize.query(
        'DELETE FROM conversation_receipts WHERE chatId = :chatId AND rootId = :rootId',
        { replacements: { chatId, rootId } }
    );
};

export const purgeExpiredConversationReceipts = async (nowMs: number = Date.now()): Promise<number> => {
    const nowIso = new Date(nowMs).toISOString();
    const rows = await sequelize.query<{ count: number }>(
        'SELECT COUNT(*) AS count FROM conversation_receipts WHERE expiresAt <= :nowIso',
        { type: QueryTypes.SELECT, replacements: { nowIso } }
    );
    const count = Number(rows[0]?.count ?? 0);
    if (count === 0) return 0;
    await sequelize.query('DELETE FROM conversation_receipts WHERE expiresAt <= :nowIso', {
        replacements: { nowIso },
    });
    return count;
};
