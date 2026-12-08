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

/** Share row metadata without the large previewImageBase64 blob, for paginated listings */
export type ShareLinkListRow = Omit<ShareLinkRow, 'previewImageBase64'>;

export interface ShareLinkListFilter {
    readonly createdBy?: number;
    readonly chatId?: number;
    readonly kind?: ShareLinkKind;
    readonly status?: 'active' | 'revoked' | 'all';
    readonly beforeId?: number;
    readonly limit: number;
}

export interface ShareLinkListPage {
    readonly rows: readonly ShareLinkListRow[];
    readonly nextBeforeId: number | null;
}

export interface ShareLinkSummary {
    readonly activeCount: number;
    readonly totalViews: number;
}

const SHARE_LINK_META_COLUMNS =
    'id, token, kind, chatId, firstMessageId, rootId, versionId, createdBy, source, createdAt, revokedAt, previewWidth, previewHeight, previewSource, viewCount, lastViewedAt';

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

const buildScopeWhereClause = (filter: {
    readonly createdBy?: number;
    readonly chatId?: number;
    readonly kind?: ShareLinkKind;
    readonly status?: 'active' | 'revoked' | 'all';
    readonly beforeId?: number;
}): { readonly clause: string; readonly replacements: Record<string, unknown> } => {
    const conditions: string[] = [];
    const replacements: Record<string, unknown> = {};

    if (filter.createdBy !== undefined) {
        conditions.push('createdBy = :createdBy');
        replacements.createdBy = filter.createdBy;
    }
    if (filter.chatId !== undefined) {
        conditions.push('chatId = :chatId');
        replacements.chatId = filter.chatId;
    }
    if (filter.kind !== undefined) {
        conditions.push('kind = :kind');
        replacements.kind = filter.kind;
    }
    if (filter.status === 'active') {
        conditions.push('revokedAt IS NULL');
    } else if (filter.status === 'revoked') {
        conditions.push('revokedAt IS NOT NULL');
    }
    if (filter.beforeId !== undefined) {
        conditions.push('id < :beforeId');
        replacements.beforeId = filter.beforeId;
    }

    const clause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    return { clause, replacements };
};

const toListRow = (row: ShareLinkRow): ShareLinkListRow => {
    const { previewImageBase64: _omitted, ...meta } = row;
    return meta;
};

/** Paginated share link metadata list (strictly omits previewImageBase64) */
export const listShareLinks = async (filter: ShareLinkListFilter): Promise<ShareLinkListPage> => {
    const { clause, replacements } = buildScopeWhereClause(filter);
    const limit = Math.max(1, filter.limit);
    const rows = await selectRows(
        `SELECT ${SHARE_LINK_META_COLUMNS} FROM share_links
          ${clause}
          ORDER BY id DESC
          LIMIT :limitPlusOne`,
        { ...replacements, limitPlusOne: limit + 1 }
    );
    const hasMore = rows.length > limit;
    const pageRows = (hasMore ? rows.slice(0, limit) : rows).map(toListRow);
    const lastRow = pageRows[pageRows.length - 1];
    return {
        rows: pageRows,
        nextBeforeId: hasMore && lastRow !== undefined ? lastRow.id : null,
    };
};

/** Aggregate active share count and total views within the authorized scope */
export const summarizeShareLinks = async (filter: {
    readonly createdBy?: number;
    readonly chatId?: number;
    readonly kind?: ShareLinkKind;
}): Promise<ShareLinkSummary> => {
    const { clause, replacements } = buildScopeWhereClause(filter);
    const rows: unknown[] = await sequelize.query(
        `SELECT
            COALESCE(SUM(CASE WHEN revokedAt IS NULL THEN 1 ELSE 0 END), 0) AS activeCount,
            COALESCE(SUM(viewCount), 0) AS totalViews
          FROM share_links
          ${clause}`,
        { replacements, type: QueryTypes.SELECT }
    );
    const first = rows[0];
    if (!isJsonObject(first)) return { activeCount: 0, totalViews: 0 };
    return {
        activeCount: integerOf(first.activeCount),
        totalViews: integerOf(first.totalViews),
    };
};
