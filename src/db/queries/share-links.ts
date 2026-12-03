/**
 * Raw SQL persistence for the `share_links` table. The migration is its sole
 * schema definition (no Sequelize model), so `sequelize.sync()` never alters it.
 */
import { QueryTypes } from '@sequelize/core';
import { sequelize } from '../config.js';
import { isJsonObject } from '../../shared/json-object.js';

export type ShareLinkKind = 'reply' | 'conversation';
export type ShareLinkSource = 'user' | 'system';
export type SharePreviewSource = 'widget' | 'image' | 'text' | 'raw-widget';

export interface ShareLinkRow {
    id: number;
    token: string;
    kind: ShareLinkKind;
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
    createdBy: number;
    source: ShareLinkSource;
    createdAt: string;
    revokedAt: string | null;
    previewImageBase64: string | null;
    previewWidth: number | null;
    previewHeight: number | null;
    previewSource: SharePreviewSource | null;
    viewCount: number;
    lastViewedAt: string | null;
}

export interface ShareLinkTargetFilter {
    kind: ShareLinkKind;
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
}

export interface NewShareLinkRow {
    token: string;
    kind: ShareLinkKind;
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
    createdBy: number;
    source: ShareLinkSource;
    createdAt: string;
}

export interface SharePreviewUpdate {
    base64: string;
    width: number;
    height: number;
    source: SharePreviewSource;
}

const stringOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const nullableStringOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const nullableIntegerOf = (value: unknown): number | null => {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
};

const integerOf = (value: unknown): number => nullableIntegerOf(value) ?? 0;
const kindOf = (value: unknown): ShareLinkKind | null => (value === 'reply' || value === 'conversation' ? value : null);
const sourceOf = (value: unknown): ShareLinkSource => (value === 'system' ? 'system' : 'user');
const previewSourceOf = (value: unknown): SharePreviewSource | null =>
    value === 'widget' || value === 'image' || value === 'text' || value === 'raw-widget' ? value : null;

const parseRow = (raw: unknown): ShareLinkRow | null => {
    if (!isJsonObject(raw)) return null;
    const token = stringOf(raw.token);
    const kind = kindOf(raw.kind);
    const chatId = nullableIntegerOf(raw.chatId);
    if (token === '' || kind === null || chatId === null) return null;
    return {
        id: integerOf(raw.id),
        token,
        kind,
        chatId,
        firstMessageId: nullableIntegerOf(raw.firstMessageId),
        rootId: nullableIntegerOf(raw.rootId),
        versionId: nullableIntegerOf(raw.versionId),
        createdBy: integerOf(raw.createdBy),
        source: sourceOf(raw.source),
        createdAt: stringOf(raw.createdAt),
        revokedAt: nullableStringOf(raw.revokedAt),
        previewImageBase64: nullableStringOf(raw.previewImageBase64),
        previewWidth: nullableIntegerOf(raw.previewWidth),
        previewHeight: nullableIntegerOf(raw.previewHeight),
        previewSource: previewSourceOf(raw.previewSource),
        viewCount: integerOf(raw.viewCount),
        lastViewedAt: nullableStringOf(raw.lastViewedAt),
    };
};

const selectRows = async (sql: string, replacements: Record<string, unknown>): Promise<ShareLinkRow[]> => {
    const rows: unknown[] = await sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
    return rows.flatMap((row) => {
        const parsed = parseRow(row);
        return parsed === null ? [] : [parsed];
    });
};

export const findShareRowByToken = async (token: string): Promise<ShareLinkRow | null> => {
    const rows = await selectRows('SELECT * FROM share_links WHERE token = :token', { token });
    return rows[0] ?? null;
};

export const findActiveShareRow = async (filter: ShareLinkTargetFilter): Promise<ShareLinkRow | null> => {
    const rows = await selectRows(
        `SELECT * FROM share_links
          WHERE kind = :kind
            AND chatId = :chatId
            AND firstMessageId IS :firstMessageId
            AND rootId IS :rootId
            AND versionId IS :versionId
            AND revokedAt IS NULL
          ORDER BY id DESC
          LIMIT 1`,
        {
            kind: filter.kind,
            chatId: filter.chatId,
            firstMessageId: filter.firstMessageId,
            rootId: filter.rootId,
            versionId: filter.versionId,
        }
    );
    return rows[0] ?? null;
};

export const findActiveReplyShareRows = async (
    chatId: number,
    firstMessageId: number
): Promise<ShareLinkRow[]> =>
    selectRows(
        `SELECT * FROM share_links
          WHERE kind = 'reply' AND chatId = :chatId AND firstMessageId = :firstMessageId AND revokedAt IS NULL
          ORDER BY id DESC`,
        { chatId, firstMessageId }
    );

export const insertShareLinkRow = async (input: NewShareLinkRow): Promise<ShareLinkRow> => {
    await sequelize.query(
        `INSERT INTO share_links
            (token, kind, chatId, firstMessageId, rootId, versionId, createdBy, source, createdAt, viewCount)
         VALUES (:token, :kind, :chatId, :firstMessageId, :rootId, :versionId, :createdBy, :source, :createdAt, 0)`,
        {
            replacements: {
                token: input.token,
                kind: input.kind,
                chatId: input.chatId,
                firstMessageId: input.firstMessageId,
                rootId: input.rootId,
                versionId: input.versionId,
                createdBy: input.createdBy,
                source: input.source,
                createdAt: input.createdAt,
            },
        }
    );
    const row = await findShareRowByToken(input.token);
    if (row === null) throw new Error('share_links row vanished after insert');
    return row;
};

export const markShareRevoked = async (token: string, revokedAt: string): Promise<boolean> => {
    await sequelize.query(
        `UPDATE share_links SET revokedAt = :revokedAt WHERE token = :token AND revokedAt IS NULL`,
        { replacements: { token, revokedAt } }
    );
    const row = await findShareRowByToken(token);
    return row !== null && row.revokedAt === revokedAt;
};

export const updateSharePreview = async (token: string, preview: SharePreviewUpdate): Promise<void> => {
    await sequelize.query(
        `UPDATE share_links
            SET previewImageBase64 = :base64, previewWidth = :width, previewHeight = :height, previewSource = :source
          WHERE token = :token`,
        {
            replacements: {
                token,
                base64: preview.base64,
                width: preview.width,
                height: preview.height,
                source: preview.source,
            },
        }
    );
};

export const recordShareView = async (token: string, now: Date, throttleMs: number): Promise<void> => {
    const cutoff = new Date(now.getTime() - throttleMs).toISOString();
    await sequelize.query(
        `UPDATE share_links
            SET viewCount = viewCount + 1, lastViewedAt = :now
          WHERE token = :token AND (lastViewedAt IS NULL OR lastViewedAt <= :cutoff)`,
        { replacements: { token, now: now.toISOString(), cutoff } }
    );
};
