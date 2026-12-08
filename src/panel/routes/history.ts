/**
 * Luoxu group chat history archive endpoints (members only, Decision 3A):
 * - GET  /api/chats/:chatId/history/stats
 * - GET  /api/chats/:chatId/history/search
 * - GET  /api/chats/:chatId/history/around
 * - GET  /api/chats/:chatId/history/senders
 * - GET  /api/chats/:chatId/history/messages/:messageId/images
 * - POST /api/chats/:chatId/history/sql (Owner only)
 *
 * Security invariants:
 * - `requireChatAccess` + `requireMember` block non-members and observers (even an observing Owner).
 * - Per-chat Luoxu gate enforces `HISTORY_TOOLS`, `LUOXU_PREVIEW_URL`, `DISABLED_TOOLS`,
 *   `HISTORY_CHAT_IDS`, and `toolOverrides.history` (aligned with `resolveToolAvailability`).
 * - Decision 3A: for non-Owner users, `includeDeleted` is ALWAYS forced `false`, deleted messages
 *   are excluded, `deletedAt` is stripped from response items, and `/sql` returns 403.
 * - Highlight spans from luoxu `hit.html` are parsed into structured `{ text, highlight }`
 *   segments so raw HTML is never handed to the frontend.
 */
import type { Hono } from 'hono';
import { match } from 'ts-pattern';
import { getToolConfig } from '../../config/tool-config.js';
import {
    decodeHtml,
    htmlToText,
    indexedImageCount,
    ocrBlocksOf,
} from '../../reply/tools/history-text.js';
import type { HistoryEntry } from '../../reply/tools/history-state.js';
import { messageLink } from '../../reply/tools/history-tool-shared.js';
import { HISTORY_TOOL_NAME } from '../../reply/tools/tool-names.js';
import { toLuoxuChannelId } from '../../services/luoxu-channel-id.js';
import {
    createHistoryService,
    HistoryRequestError,
    type HistoryHit,
    type HistoryRawMessage,
    type HistoryService,
} from '../../services/luoxu-history-service.js';
import { toolOverrideOf } from '../../services/tool-overrides.js';
import {
    HISTORY_PANEL_AROUND_DEFAULT,
    HISTORY_PANEL_AROUND_MAX,
    HISTORY_PANEL_QUERY_MAX_CHARS,
    HISTORY_PANEL_SEARCH_DEFAULT_LIMIT,
    HISTORY_PANEL_SEARCH_MAX_LIMIT,
    HISTORY_PANEL_SENDER_QUERY_MAX_CHARS,
    HISTORY_PANEL_SQL_DEFAULT_LIMIT,
    HISTORY_PANEL_SQL_MAX_CHARS,
    HISTORY_PANEL_SQL_MAX_LIMIT,
    type HistoryAroundMediaView,
    type HistoryAroundMessageView,
    type HistoryAroundResponse,
    type HistoryHighlightSegment,
    type HistoryMessageImagesResponse,
    type HistorySearchHitView,
    type HistorySearchResponse,
    type HistorySendersResponse,
    type HistorySenderView,
    type HistorySqlResponse,
    type HistorySqlScope,
    type HistoryStatsResponse,
} from '../../shared/contracts/chat/history.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelContext, type PanelEnv, type RequestAuth } from '../context.js';
import { PANEL_MESSAGES, PanelError } from '../errors.js';
import { createRateLimit } from '../middleware/rate-limit.js';
import {
    checkBodyKeys,
    invalid,
    parseChatId,
    parseOptionalPositiveInteger,
    readJsonObject,
} from '../request.js';
import { currentChatSettings } from '../views/chat-view.js';
import { parseMessageIdParam, requireMember } from './conversation-params.js';

export interface HistoryRouteDeps {
    /** Clock in ms */
    readonly now: () => number;
    /** Optional injected Luoxu history service (offline tests pass a stub-backed service) */
    readonly historyService?: HistoryService;
    /** Override per-user read sub-rate-limit (default 20 req / 60s) */
    readonly rateLimit?: { readonly limit: number; readonly windowMs: number };
    /** Override per-user SQL sub-rate-limit (default 10 req / 60s) */
    readonly sqlRateLimit?: { readonly limit: number; readonly windowMs: number };
}

const DEFAULT_HISTORY_RATE_LIMIT = { limit: 20, windowMs: 60_000 } as const;
const DEFAULT_HISTORY_SQL_RATE_LIMIT = { limit: 10, windowMs: 60_000 } as const;
const MAX_MESSAGES_BATCH = 50;
const KEYWORD_OPEN = '<span class="keyword">';
const KEYWORD_CLOSE = '</span>';
const OCR_MARKER_LINES: ReadonlySet<string> = new Set(['[image]', '[webpage image]', '[iv image]']);
const SECTION_MARKERS = ['[poll]', '[webpage]', '[instant view]', '[file]', '[audio]'] as const;
const SQL_BODY_KEYS: ReadonlySet<string> = new Set(['sql', 'scope', 'limit']);
const NON_NEGATIVE_INT_PATTERN = /^\d{1,15}$/;

interface HistoryGateResult {
    readonly auth: RequestAuth;
    readonly chatId: number;
    readonly channelId: number | null;
}

const parseBoolQuery = (raw: string | undefined): boolean =>
    raw === '1' || raw === 'true';

const parseOptionalNonNegativeInt = (
    raw: string | undefined,
    name: string,
    max: number
): number | undefined => {
    if (raw === undefined || raw === '') return undefined;
    if (!NON_NEGATIVE_INT_PATTERN.test(raw)) throw invalid(`${name} 必须是非负整数`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0 || value > max) {
        throw invalid(`${name} 必须在 0 到 ${max} 之间`);
    }
    return value;
};

/** Parse luoxu's HTML-escaped highlight string into safe plain-text segments. */
export const parseLuoxuHighlightSegments = (html: string): HistoryHighlightSegment[] => {
    const rawSegments: HistoryHighlightSegment[] = [];
    let cursor = 0;
    while (cursor < html.length) {
        const openAt = html.indexOf(KEYWORD_OPEN, cursor);
        if (openAt < 0) {
            const tail = decodeHtml(html.slice(cursor));
            if (tail !== '') rawSegments.push({ text: tail, highlight: false });
            break;
        }
        if (openAt > cursor) {
            const plain = decodeHtml(html.slice(cursor, openAt));
            if (plain !== '') rawSegments.push({ text: plain, highlight: false });
        }
        const contentStart = openAt + KEYWORD_OPEN.length;
        const closeAt = html.indexOf(KEYWORD_CLOSE, contentStart);
        if (closeAt < 0) {
            const rest = decodeHtml(html.slice(contentStart));
            if (rest !== '') rawSegments.push({ text: rest, highlight: true });
            break;
        }
        const highlighted = decodeHtml(html.slice(contentStart, closeAt));
        if (highlighted !== '') rawSegments.push({ text: highlighted, highlight: true });
        cursor = closeAt + KEYWORD_CLOSE.length;
    }

    const merged: HistoryHighlightSegment[] = [];
    for (const segment of rawSegments) {
        const prev = merged.at(-1);
        if (prev !== undefined && prev.highlight === segment.highlight) {
            merged[merged.length - 1] = {
                text: `${prev.text}${segment.text}`,
                highlight: prev.highlight,
            };
        } else {
            merged.push(segment);
        }
    }
    return merged;
};

/** Whether luoxu's indexed text indicates image / OCR content. */
const hasIndexedOcr = (html: string): boolean => {
    if (indexedImageCount(html) === 0) return false;
    const lines = htmlToText(html).split('\n');
    let seenMarker = false;
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (trimmed === '') continue;
        if (OCR_MARKER_LINES.has(trimmed)) {
            seenMarker = true;
            continue;
        }
        if (SECTION_MARKERS.some((marker) => trimmed.startsWith(marker))) break;
        if (seenMarker) return true;
    }
    return false;
};

const toIsoOrNull = (unixSeconds: number | null): string | null =>
    unixSeconds === null ? null : new Date(unixSeconds * 1000).toISOString();

const mapHistoryError = (error: unknown): never => {
    if (error instanceof PanelError) throw error;
    if (error instanceof HistoryRequestError) {
        throw match(error.kind)
            .with('bad-query', () => new PanelError('invalid', error.detail || '检索语法有误'))
            .with(
                'not-indexed',
                () =>
                    new PanelError('not_found', error.detail || '该聊天尚未被归档索引', {
                        detailCode: 'feature_disabled',
                    })
            )
            .with('missing', () => new PanelError('not_found', error.detail || '找不到该归档消息'))
            .with(
                'unavailable',
                () =>
                    new PanelError('internal', error.detail || '历史归档服务暂时不可用', {
                        status: 503,
                        detailCode: 'upstream_unavailable',
                    })
            )
            .exhaustive();
    }
    throw error;
};

const requireHistoryGate = async (
    context: PanelContext,
    options: { readonly requireChannel: boolean }
): Promise<HistoryGateResult> => {
    const auth = requireAuth(context);
    const chatId = parseChatId(context.req.param('chatId'));
    const granted = await requireChatAccess(auth, chatId);
    requireMember(granted);

    const config = getToolConfig();
    const settings = currentChatSettings(chatId);
    const override = toolOverrideOf(settings.toolOverrides, 'history');
    const ownerDmChat =
        auth.user.isOwner &&
        chatId > 0 &&
        config.owner.userId !== null &&
        Number.parseInt(config.owner.userId, 10) === chatId;
    const chatAllowed = override ?? (config.historyChatIds.has(chatId) || ownerDmChat);

    if (
        !config.historyTools ||
        config.historyBaseUrl === '' ||
        config.disabledTools.has(HISTORY_TOOL_NAME) ||
        !chatAllowed
    ) {
        throw new PanelError('forbidden', '本聊天未开启历史归档检索', {
            detailCode: 'feature_disabled',
        });
    }

    const channelId = toLuoxuChannelId(chatId);
    if (options.requireChannel && channelId === null) {
        throw new PanelError('forbidden', '仅已归档的群组支持历史检索', {
            detailCode: 'feature_disabled',
        });
    }

    return { auth, chatId, channelId };
};

const toSearchHitView = (
    channelId: number,
    hit: HistoryHit,
    isOwner: boolean
): HistorySearchHitView => {
    const base: HistorySearchHitView = {
        messageId: hit.messageId,
        timestamp: new Date(hit.timestamp * 1000).toISOString(),
        fromId: hit.fromId,
        fromName: hit.fromName,
        segments: parseLuoxuHighlightSegments(hit.html),
        editedAt: toIsoOrNull(hit.editedAt),
        hasOcr: hasIndexedOcr(hit.html),
        telegramUrl: messageLink(channelId, hit.messageId),
    };
    if (!isOwner) return base;
    return {
        ...base,
        deletedAt: toIsoOrNull(hit.deletedAt),
    };
};

const fetchRawMessagesBatched = async (
    service: HistoryService,
    channelId: number,
    ids: readonly number[]
): Promise<{ readonly map: Map<number, HistoryRawMessage>; readonly loaded: boolean }> => {
    const map = new Map<number, HistoryRawMessage>();
    if (ids.length === 0) return { map, loaded: true };
    let loaded = true;
    for (let offset = 0; offset < ids.length; offset += MAX_MESSAGES_BATCH) {
        const chunk = ids.slice(offset, offset + MAX_MESSAGES_BATCH);
        try {
            const batch = await service.messages(channelId, chunk);
            for (const msg of batch) map.set(msg.messageId, msg);
        } catch {
            loaded = false;
        }
    }
    return { map, loaded };
};

const extractOcrExcerpt = (
    channelId: number,
    hit: HistoryHit | undefined,
    raw: HistoryRawMessage | undefined
): string | null => {
    if (hit === undefined || raw === undefined) return null;
    const entry: HistoryEntry = {
        h: 0,
        channelId,
        messageId: hit.messageId,
        timestamp: hit.timestamp,
        fromId: hit.fromId,
        fromName: hit.fromName,
        fromIsBot: raw.senderIsBot,
        indexedHtml: hit.html,
        rawText: raw.text,
        entities: raw.entities,
        replyToId: raw.replyToId,
        media: raw.media,
        forward: raw.forward,
        imageCount: raw.imageCount,
        deletedAt: hit.deletedAt,
    };
    const blocks = ocrBlocksOf(entry);
    if (blocks.length === 0) return null;
    const lines = htmlToText(hit.html).trim().split('\n');
    const excerpts: string[] = [];
    for (const block of blocks) {
        const slice = lines
            .slice(block.lineStart, block.lineEnd)
            .map((line) => line.trim())
            .filter((line) => line !== '');
        if (slice.length > 0) excerpts.push(slice.join(' '));
    }
    const joined = excerpts.join('\n').trim();
    return joined === '' ? null : joined;
};

const toAroundMediaView = (raw: HistoryRawMessage | undefined): HistoryAroundMediaView | null => {
    if (raw === undefined || raw.media === null) return null;
    return {
        type: raw.media.type,
        mime: raw.media.mime,
        size: raw.media.size,
        duration: raw.media.duration,
        fileName: raw.media.fileName,
        imageCount: raw.imageCount,
    };
};

const compareHitAsc = (left: HistoryHit, right: HistoryHit): number =>
    left.timestamp - right.timestamp || left.messageId - right.messageId;

const parseSqlScope = (raw: unknown): HistorySqlScope => {
    if (raw === undefined) return 'chat';
    if (raw === 'chat' || raw === 'all') return raw;
    throw invalid('scope 只能是 chat 或 all');
};

const parseSqlLimit = (raw: unknown): number => {
    if (raw === undefined) return HISTORY_PANEL_SQL_DEFAULT_LIMIT;
    if (
        typeof raw !== 'number' ||
        !Number.isInteger(raw) ||
        raw < 1 ||
        raw > HISTORY_PANEL_SQL_MAX_LIMIT
    ) {
        throw invalid(`limit 必须是 1 到 ${HISTORY_PANEL_SQL_MAX_LIMIT} 的整数`);
    }
    return raw;
};

export const registerHistoryRoutes = (app: Hono<PanelEnv>, deps: HistoryRouteDeps): void => {
    let defaultService: HistoryService | null = null;
    const serviceOf = (): HistoryService => {
        if (deps.historyService !== undefined) return deps.historyService;
        defaultService ??= createHistoryService({ baseUrl: getToolConfig().historyBaseUrl });
        return defaultService;
    };

    const readLimiter = createRateLimit({
        limit: deps.rateLimit?.limit ?? DEFAULT_HISTORY_RATE_LIMIT.limit,
        windowMs: deps.rateLimit?.windowMs ?? DEFAULT_HISTORY_RATE_LIMIT.windowMs,
        now: deps.now,
    });
    const sqlLimiter = createRateLimit({
        limit: deps.sqlRateLimit?.limit ?? DEFAULT_HISTORY_SQL_RATE_LIMIT.limit,
        windowMs: deps.sqlRateLimit?.windowMs ?? DEFAULT_HISTORY_SQL_RATE_LIMIT.windowMs,
        now: deps.now,
    });

    app.use('/api/chats/:chatId/history/*', (context, next) => {
        if (context.req.path.endsWith('/history/sql')) {
            return sqlLimiter(context, next);
        }
        return readLimiter(context, next);
    });

    app.get('/api/chats/:chatId/history/stats', async (context) => {
        const { auth, chatId, channelId } = await requireHistoryGate(context, {
            requireChannel: true,
        });
        if (channelId === null) {
            throw new PanelError('forbidden', '仅已归档的群组支持历史检索', {
                detailCode: 'feature_disabled',
            });
        }
        try {
            const stats = await serviceOf().stats(channelId);
            const group = stats.groups.find((item) => item.channelId === channelId) ?? null;
            const response: HistoryStatsResponse = {
                chatId,
                channelId,
                indexed: group !== null,
                groupName: group?.name ?? null,
                messages: group?.messages ?? 0,
                firstTimestamp: toIsoOrNull(group?.firstTimestamp ?? null),
                lastTimestamp: toIsoOrNull(group?.lastTimestamp ?? null),
                canIncludeDeleted: auth.user.isOwner,
                canRunSql: auth.user.isOwner,
            };
            return context.json(response);
        } catch (error) {
            return mapHistoryError(error);
        }
    });

    app.get('/api/chats/:chatId/history/search', async (context) => {
        const { auth, chatId, channelId } = await requireHistoryGate(context, {
            requireChannel: true,
        });
        if (channelId === null) {
            throw new PanelError('forbidden', '仅已归档的群组支持历史检索', {
                detailCode: 'feature_disabled',
            });
        }

        const rawQuery = context.req.query('q');
        const trimmedQuery = rawQuery?.trim() ?? '';
        if (Array.from(trimmedQuery).length > HISTORY_PANEL_QUERY_MAX_CHARS) {
            throw invalid(`关键词不能超过 ${HISTORY_PANEL_QUERY_MAX_CHARS} 字符`);
        }

        const senderId = parseOptionalPositiveInteger(context.req.query('senderId'), 'senderId');
        const start = parseOptionalPositiveInteger(context.req.query('start'), 'start');
        const end = parseOptionalPositiveInteger(context.req.query('end'), 'end');
        if (start !== undefined && end !== undefined && start > end) {
            throw invalid('开始时间不能晚于结束时间');
        }
        const limit =
            parseOptionalPositiveInteger(
                context.req.query('limit'),
                'limit',
                HISTORY_PANEL_SEARCH_MAX_LIMIT
            ) ?? HISTORY_PANEL_SEARCH_DEFAULT_LIMIT;
        const ocrOnly = parseBoolQuery(context.req.query('ocrOnly'));

        // Decision 3A: non-Owner ALWAYS has includeDeleted forced false and deletedAt stripped.
        const includeDeleted = auth.user.isOwner
            ? parseBoolQuery(context.req.query('includeDeleted'))
            : false;

        try {
            const outcome = await serviceOf().search({
                channelId,
                query: trimmedQuery === '' ? null : trimmedQuery,
                senderId: senderId ?? null,
                start: start ?? null,
                end: end ?? null,
                limit,
            });

            const rawHits = outcome.hits.slice(0, limit);
            const filtered = rawHits.filter((hit) => {
                if (!includeDeleted && hit.deletedAt !== null) return false;
                if (ocrOnly && !hasIndexedOcr(hit.html)) return false;
                return true;
            });

            const oldestRaw = rawHits.at(-1);
            const response: HistorySearchResponse = {
                chatId,
                hits: filtered.map((hit) => toSearchHitView(channelId, hit, auth.user.isOwner)),
                hasMore: outcome.hasMore,
                nextEndTimestamp: outcome.hasMore && oldestRaw !== undefined ? oldestRaw.timestamp : null,
                includeDeleted,
            };
            return context.json(response);
        } catch (error) {
            return mapHistoryError(error);
        }
    });

    app.get('/api/chats/:chatId/history/around', async (context) => {
        const { auth, chatId, channelId } = await requireHistoryGate(context, {
            requireChannel: true,
        });
        if (channelId === null) {
            throw new PanelError('forbidden', '仅已归档的群组支持历史检索', {
                detailCode: 'feature_disabled',
            });
        }

        const messageId = parseMessageIdParam(context.req.query('messageId'), 'messageId');
        const before =
            parseOptionalNonNegativeInt(
                context.req.query('before'),
                'before',
                HISTORY_PANEL_AROUND_MAX
            ) ?? HISTORY_PANEL_AROUND_DEFAULT;
        const after =
            parseOptionalNonNegativeInt(
                context.req.query('after'),
                'after',
                HISTORY_PANEL_AROUND_MAX
            ) ?? HISTORY_PANEL_AROUND_DEFAULT;

        // Decision 3A: non-Owner cannot view deleted messages in context expansion either.
        const includeDeleted = auth.user.isOwner
            ? parseBoolQuery(context.req.query('includeDeleted'))
            : false;

        const service = serviceOf();
        try {
            const anchorOutcome = await service.search({ channelId, ids: [messageId] });
            const anchorHit = anchorOutcome.hits.find((hit) => hit.messageId === messageId);
            if (anchorHit !== undefined && anchorHit.deletedAt !== null && !includeDeleted) {
                throw new PanelError('not_found', '找不到该归档消息');
            }

            let anchorRaw: HistoryRawMessage | undefined;
            if (anchorHit === undefined) {
                const rawList = await service.messages(channelId, [messageId]);
                anchorRaw = rawList.find((msg) => msg.messageId === messageId);
                if (anchorRaw === undefined) {
                    throw new PanelError('not_found', '找不到该归档消息');
                }
            }

            const anchorTimestamp = anchorHit?.timestamp ?? anchorRaw?.date ?? null;
            const earlierLimit = Math.min(HISTORY_PANEL_SEARCH_MAX_LIMIT, before * 2 + 10);
            const laterLimit = Math.min(HISTORY_PANEL_SEARCH_MAX_LIMIT, after * 2 + 10);

            const [earlierOutcome, laterOutcome] = await Promise.all([
                before > 0 && anchorTimestamp !== null
                    ? service.search({ channelId, end: anchorTimestamp + 1, limit: earlierLimit })
                    : Promise.resolve(null),
                after > 0 && anchorTimestamp !== null
                    ? service.search({ channelId, start: anchorTimestamp, limit: laterLimit })
                    : Promise.resolve(null),
            ]);

            const earlierHits = (earlierOutcome?.hits ?? [])
                .filter((hit) => {
                    if (hit.messageId === messageId) return false;
                    if (!includeDeleted && hit.deletedAt !== null) return false;
                    if (anchorTimestamp !== null && hit.timestamp > anchorTimestamp) return false;
                    if (anchorTimestamp !== null && hit.timestamp === anchorTimestamp && hit.messageId > messageId) {
                        return false;
                    }
                    return true;
                })
                .sort((left, right) => compareHitAsc(right, left))
                .slice(0, before)
                .reverse();

            const laterHits = (laterOutcome?.hits ?? [])
                .filter((hit) => {
                    if (hit.messageId === messageId) return false;
                    if (!includeDeleted && hit.deletedAt !== null) return false;
                    if (anchorTimestamp !== null && hit.timestamp < anchorTimestamp) return false;
                    if (anchorTimestamp !== null && hit.timestamp === anchorTimestamp && hit.messageId < messageId) {
                        return false;
                    }
                    return true;
                })
                .sort(compareHitAsc)
                .slice(0, after);

            const hitById = new Map<number, HistoryHit>();
            for (const hit of earlierHits) hitById.set(hit.messageId, hit);
            if (anchorHit !== undefined) hitById.set(anchorHit.messageId, anchorHit);
            for (const hit of laterHits) hitById.set(hit.messageId, hit);

            const orderedIds: number[] = [];
            const seen = new Set<number>();
            const appendUnique = (id: number): void => {
                if (seen.has(id)) return;
                seen.add(id);
                orderedIds.push(id);
            };
            for (const hit of earlierHits) appendUnique(hit.messageId);
            appendUnique(messageId);
            for (const hit of laterHits) appendUnique(hit.messageId);

            const { map: rawMap, loaded: rawLoaded } = await fetchRawMessagesBatched(
                service,
                channelId,
                orderedIds
            );
            if (anchorRaw !== undefined) rawMap.set(anchorRaw.messageId, anchorRaw);

            const messages: HistoryAroundMessageView[] = [];
            for (const id of orderedIds) {
                const hit = hitById.get(id);
                const raw = rawMap.get(id);
                const isDeleted =
                    hit !== undefined
                        ? hit.deletedAt !== null || (rawLoaded && raw === undefined)
                        : false;
                if (!includeDeleted && isDeleted) continue;

                const timestamp = raw?.date ?? hit?.timestamp ?? null;
                const text =
                    raw !== undefined
                        ? raw.text
                        : hit !== undefined
                          ? htmlToText(hit.html).trim()
                          : '';

                messages.push({
                    messageId: id,
                    date: toIsoOrNull(timestamp),
                    senderId: raw?.senderId ?? hit?.fromId ?? null,
                    senderName: raw?.senderName || hit?.fromName || '未知成员',
                    senderIsBot: raw?.senderIsBot ?? false,
                    text,
                    ocrExcerpt: extractOcrExcerpt(channelId, hit, raw),
                    replyToId: raw?.replyToId ?? null,
                    media: toAroundMediaView(raw),
                    deleted: auth.user.isOwner ? isDeleted : false,
                    telegramUrl: messageLink(channelId, id),
                });
            }

            const response: HistoryAroundResponse = {
                chatId,
                anchorMessageId: messageId,
                messages,
            };
            return context.json(response);
        } catch (error) {
            return mapHistoryError(error);
        }
    });

    app.get('/api/chats/:chatId/history/senders', async (context) => {
        const { chatId, channelId } = await requireHistoryGate(context, {
            requireChannel: true,
        });
        if (channelId === null) {
            throw new PanelError('forbidden', '仅已归档的群组支持历史检索', {
                detailCode: 'feature_disabled',
            });
        }

        const query = context.req.query('q')?.trim() ?? '';
        if (query === '') throw invalid('q 不能为空');
        if (Array.from(query).length > HISTORY_PANEL_SENDER_QUERY_MAX_CHARS) {
            throw invalid(`q 不能超过 ${HISTORY_PANEL_SENDER_QUERY_MAX_CHARS} 字符`);
        }

        try {
            const rawSenders = await serviceOf().findSenders(channelId, query);
            const seenUids = new Set<number>();
            const senders: HistorySenderView[] = [];
            for (const candidate of rawSenders) {
                if (seenUids.has(candidate.uid)) continue;
                seenUids.add(candidate.uid);
                senders.push({ uid: candidate.uid, name: candidate.name });
            }
            const response: HistorySendersResponse = { chatId, senders };
            return context.json(response);
        } catch (error) {
            return mapHistoryError(error);
        }
    });

    app.get('/api/chats/:chatId/history/messages/:messageId/images', async (context) => {
        const { chatId, channelId } = await requireHistoryGate(context, {
            requireChannel: true,
        });
        if (channelId === null) {
            throw new PanelError('forbidden', '仅已归档的群组支持历史检索', {
                detailCode: 'feature_disabled',
            });
        }

        const messageId = parseMessageIdParam(context.req.param('messageId'), 'messageId');
        try {
            const manifest = await serviceOf().images(channelId, messageId);
            const response: HistoryMessageImagesResponse = {
                chatId,
                messageId,
                images: manifest.images.map((item) => ({
                    which: item.which,
                    source: item.source,
                    kind: item.kind,
                    mime: item.mime,
                    size: item.size,
                    width: item.width,
                    height: item.height,
                    duration: item.duration,
                    fileName: item.fileName,
                })),
                media:
                    manifest.media === null
                        ? null
                        : {
                              type: manifest.media.type,
                              mime: manifest.media.mime,
                              size: manifest.media.size,
                              duration: manifest.media.duration,
                              fileName: manifest.media.fileName,
                              imageCount: manifest.images.length,
                          },
            };
            return context.json(response);
        } catch (error) {
            return mapHistoryError(error);
        }
    });

    app.post('/api/chats/:chatId/history/sql', async (context) => {
        const { auth, channelId } = await requireHistoryGate(context, {
            requireChannel: false,
        });
        // Decision 3A: controlled read-only SQL mode is strictly Owner-only.
        if (!auth.user.isOwner) {
            throw new PanelError('forbidden', PANEL_MESSAGES.ownerOnly);
        }

        const body = await readJsonObject(context);
        checkBodyKeys(body, SQL_BODY_KEYS, ['sql']);

        if (typeof body.sql !== 'string') throw invalid('sql 必须是字符串');
        const sql = body.sql.trim();
        if (sql === '') throw invalid('sql 不能为空');
        if (Array.from(sql).length > HISTORY_PANEL_SQL_MAX_CHARS) {
            throw invalid(`sql 不能超过 ${HISTORY_PANEL_SQL_MAX_CHARS} 字符`);
        }

        const scope = parseSqlScope(body.scope);
        const limit = parseSqlLimit(body.limit);
        if (scope === 'chat' && channelId === null) {
            throw invalid('当前聊天没有对应群组归档，跨群查询请使用 scope="all"');
        }

        const service = serviceOf();
        if (service.query === undefined) {
            throw new PanelError('internal', '当前归档服务不支持 SQL 查询', {
                status: 503,
                detailCode: 'upstream_unavailable',
            });
        }

        try {
            const outcome = await service.query({
                sql,
                scope,
                channelId: scope === 'chat' ? channelId : null,
                limit,
            });
            const response: HistorySqlResponse = {
                columns: outcome.columns,
                rows: outcome.rows,
                truncated: outcome.truncated,
                elapsedMs: outcome.elapsedMs,
            };
            return context.json(response);
        } catch (error) {
            return mapHistoryError(error);
        }
    });
};
