/**
 * Query helpers for `harness_issues`, isolated inside `src/db/`.
 */
import { Op, QueryTypes, type InferAttributes, type WhereOptions } from '@sequelize/core';
import { sequelize } from '../config.js';
import { HarnessIssue } from '../harnessIssueDTO.js';
import { isJsonObject } from '../../shared/json-object.js';

type HarnessIssueWhere = NonNullable<WhereOptions<InferAttributes<HarnessIssue>>>;

const visibilityWhere = (visibleInChatId: number | undefined): HarnessIssueWhere =>
    visibleInChatId === undefined ? {} : { [Op.or]: [{ source: 'model' }, { chatId: visibleInChatId }] };

export const listHarnessIssueStatuses = async (
    visibleInChatId: number | undefined
): Promise<Array<{ readonly status: string }>> => {
    const rows = await HarnessIssue.findAll({
        attributes: ['status'],
        where: visibilityWhere(visibleInChatId),
    });
    return rows.map((row) => ({ status: row.status }));
};

export const listFilteredHarnessIssues = async (input: {
    readonly statuses: readonly string[];
    readonly keyword: string | undefined;
    readonly limit: number;
    readonly visibleInChatId: number | undefined;
}): Promise<HarnessIssue[]> =>
    HarnessIssue.findAll({
        where: {
            [Op.and]: [
                visibilityWhere(input.visibleInChatId),
                { status: { [Op.in]: [...input.statuses] } },
                ...(input.keyword
                    ? [
                          {
                              [Op.or]: [
                                  { title: { [Op.like]: `%${input.keyword}%` } },
                                  { body: { [Op.like]: `%${input.keyword}%` } },
                              ],
                          },
                      ]
                    : []),
            ],
        },
        order: [['createdAt', 'DESC']],
        limit: input.limit,
    });

/** Open issues per chat; chats without any are absent. */
export const countOpenHarnessIssuesByChat = async (): Promise<Map<number, number>> => {
    const rows: unknown[] = await sequelize.query(
        `SELECT chatId, COUNT(*) AS openCount
         FROM harness_issues
         WHERE status = 'open' AND chatId IS NOT NULL
         GROUP BY chatId`,
        { type: QueryTypes.SELECT }
    );
    const counts = new Map<number, number>();
    for (const row of rows) {
        if (!isJsonObject(row)) continue;
        const chatId = Number(row.chatId);
        const openCount = Number(row.openCount);
        if (Number.isSafeInteger(chatId) && Number.isSafeInteger(openCount)) counts.set(chatId, openCount);
    }
    return counts;
};

export interface PanelHarnessIssueFilterInput {
    readonly visibleChatIds: readonly number[] | null;
    readonly filters: {
        readonly status?: string;
        readonly kind?: string;
        readonly severity?: string;
        readonly source?: string;
        readonly chatId?: number;
        readonly keyword?: string;
    };
}

export interface PanelHarnessIssuePageInput extends PanelHarnessIssueFilterInput {
    readonly limit: number;
    readonly offset: number;
}

/** SQLite LIKE has no escape character of its own; this one needs no quoting anywhere */
const LIKE_ESCAPE = '!';

const likePatternOf = (keyword: string): string =>
    `%${keyword.replace(/[!%_]/g, (character) => `${LIKE_ESCAPE}${character}`)}%`;

interface WhereClause {
    sql: string;
    replacements: Record<string, unknown>;
}

const buildPanelWhere = (query: PanelHarnessIssueFilterInput, withStatus: boolean): WhereClause => {
    const conditions: string[] = [];
    const replacements: Record<string, unknown> = {};
    const { filters } = query;
    if (query.visibleChatIds !== null) {
        // Sequelize 7 does not expand arrays in replacements: one placeholder per chat
        const placeholders = query.visibleChatIds.map((chatId, index) => {
            const name = `visibleChatId${index}`;
            replacements[name] = chatId;
            return `:${name}`;
        });
        conditions.push(`chatId IN (${placeholders.join(', ')})`);
    }
    if (withStatus && filters.status !== undefined) {
        conditions.push('status = :status');
        replacements.status = filters.status;
    }
    if (filters.kind !== undefined) {
        conditions.push('kind = :kind');
        replacements.kind = filters.kind;
    }
    if (filters.severity !== undefined) {
        conditions.push('severity = :severity');
        replacements.severity = filters.severity;
    }
    if (filters.source !== undefined) {
        conditions.push('source = :source');
        replacements.source = filters.source;
    }
    if (filters.chatId !== undefined) {
        conditions.push('chatId = :chatId');
        replacements.chatId = filters.chatId;
    }
    if (filters.keyword !== undefined) {
        conditions.push(`(title LIKE :pattern ESCAPE '${LIKE_ESCAPE}' OR body LIKE :pattern ESCAPE '${LIKE_ESCAPE}')`);
        replacements.pattern = likePatternOf(filters.keyword);
    }
    return { sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', replacements };
};

export const countPanelHarnessIssuesByStatus = async (
    query: PanelHarnessIssueFilterInput
): Promise<Array<{ readonly status: string; readonly count: number }>> => {
    const where = buildPanelWhere(query, false);
    const rows: unknown[] = await sequelize.query(
        `SELECT status, COUNT(*) AS issueCount FROM harness_issues ${where.sql} GROUP BY status`,
        { type: QueryTypes.SELECT, replacements: where.replacements }
    );
    return rows.flatMap((row) =>
        isJsonObject(row) && typeof row.status === 'string' ? [{ status: row.status, count: Number(row.issueCount) }] : []
    );
};

export const listPanelHarnessIssuePageIds = async (
    query: PanelHarnessIssuePageInput
): Promise<number[]> => {
    const where = buildPanelWhere(query, true);
    const rows: unknown[] = await sequelize.query(
        `SELECT id FROM harness_issues ${where.sql}
         ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, createdAt DESC, id DESC
         LIMIT :limit OFFSET :offset`,
        {
            type: QueryTypes.SELECT,
            replacements: { ...where.replacements, limit: query.limit, offset: query.offset },
        }
    );
    return rows.flatMap((row) => (isJsonObject(row) && typeof row.id === 'number' ? [row.id] : []));
};

export const findHarnessIssuesByIds = async (ids: readonly number[]): Promise<HarnessIssue[]> => {
    if (ids.length === 0) return [];
    return HarnessIssue.findAll({ where: { id: { [Op.in]: [...ids] } } });
};
