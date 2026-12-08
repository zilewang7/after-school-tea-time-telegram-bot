import {
    describeWriteError,
    isPanelApiError,
    type PanelApiClient,
} from '../../api';
import type { ChatStatsRow, StatusResponse } from '../../contracts';
import { panelQueryKeys } from '../../query';

/**
 * Extended view of ChatStatsRow that safely reads v2 per-chat cost/latency fields
 * added by Batch 1A without requiring type casts.
 */
export interface ChatStatsRowWithCost extends ChatStatsRow {
    readonly imageCostUsd?: number | null;
    readonly pricedReplyRatio?: number | null;
    readonly firstChunkP50Ms?: number | null;
}

const readFiniteOptionalNumber = (record: object, key: string): number | null => {
    if (!(key in record)) return null;
    const value: unknown = Reflect.get(record, key);
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

/** Reads `ChatStatsRow.costUsd` directly from the Batch 1A contract with finite-number guard. */
export const readChatRowCostUsd = (row: ChatStatsRow): number | null =>
    typeof row.costUsd === 'number' && Number.isFinite(row.costUsd) ? row.costUsd : null;

/** Reads `ChatStatsRow.imageCostUsd` safely without `as` casts. */
export const readChatRowImageCostUsd = (row: ChatStatsRow): number | null =>
    readFiniteOptionalNumber(row, 'imageCostUsd');

/** Reads `ChatStatsRow.firstChunkP50Ms` safely without `as` casts. */
export const readChatRowFirstChunkP50Ms = (row: ChatStatsRow): number | null =>
    readFiniteOptionalNumber(row, 'firstChunkP50Ms');

/** Reads `ChatStatsRow.pricedReplyRatio` safely without `as` casts. */
export const readChatRowPricedRatio = (row: ChatStatsRow): number | null =>
    readFiniteOptionalNumber(row, 'pricedReplyRatio');

/** Reads `resumableReplies` from StatusResponse with fallback to nested `process.resumableReplies`. */
export const readResumableRepliesCount = (status: StatusResponse): number => {
    if (typeof status.resumableReplies === 'number' && Number.isFinite(status.resumableReplies)) {
        return Math.max(0, status.resumableReplies);
    }
    const processCount = status.process?.resumableReplies;
    return typeof processCount === 'number' && Number.isFinite(processCount) ? Math.max(0, processCount) : 0;
};

/** Target identifier for Decision 4A owner emergency abort of an in-flight reply. */
export interface AbortActiveReplyInput {
    readonly chatId: number;
    readonly firstMessageId: number;
}

export type AbortActiveReplyResult =
    | { readonly outcome: 'aborted'; readonly message: string }
    | { readonly outcome: 'already_finished'; readonly message: string }
    | { readonly outcome: 'endpoint_pending'; readonly message: string }
    | { readonly outcome: 'failed'; readonly message: string };

export type AbortActiveReplyHandler = (
    input: AbortActiveReplyInput,
    signal?: AbortSignal
) => Promise<AbortActiveReplyResult>;

interface RawAbortActiveReplyResponse {
    readonly ok?: boolean;
    readonly stopped?: boolean;
    readonly message?: string;
}

/**
 * Decision 4A owner emergency abort for stuck in-flight replies.
 * Calls `POST /api/ops/active-replies/:chatId/:firstMessageId/stop` and gracefully
 * distinguishes active abort, already-completed reply, and pending backend rollout.
 */
export const abortActiveReply = async (
    api: PanelApiClient,
    input: AbortActiveReplyInput,
    signal?: AbortSignal
): Promise<AbortActiveReplyResult> => {
    try {
        const response = await api.requestJson<RawAbortActiveReplyResponse>({
            method: 'POST',
            path: `/api/ops/active-replies/${input.chatId}/${input.firstMessageId}/stop`,
            signal,
        });
        if (response.stopped === false) {
            return {
                outcome: 'already_finished',
                message: response.message ?? '该回复已结束，无需中止',
            };
        }
        return {
            outcome: 'aborted',
            message: response.message ?? '已发送紧急中止信号',
        };
    } catch (error) {
        if (isPanelApiError(error)) {
            if (error.status === 405 || error.status === 501) {
                return {
                    outcome: 'endpoint_pending',
                    message: '后端紧急中止接口尚未启用（Decision 4A 待服务端合入后自动生效）',
                };
            }
            if (error.status === 404) {
                // Hono default 404 has no structured PanelError code; structured not_found means reply ended
                if (error.code === null) {
                    return {
                        outcome: 'endpoint_pending',
                        message: '后端紧急中止接口尚未启用（Decision 4A 待服务端合入后自动生效）',
                    };
                }
                return {
                    outcome: 'already_finished',
                    message: error.serverMessage ?? '该回复已结束或不存在',
                };
            }
            return {
                outcome: 'failed',
                message: describeWriteError(error).message,
            };
        }
        return {
            outcome: 'failed',
            message: error instanceof Error ? error.message : '中止请求失败',
        };
    }
};

/** Ops-scoped query keys anchored under panelQueryKeys for consistent invalidation. */
export const opsQueryKeys = {
    me: panelQueryKeys.me,
    status: panelQueryKeys.status,
    stats: panelQueryKeys.stats,
    issues: panelQueryKeys.issues,
    issueDetail: panelQueryKeys.issueDetail,
    globalSettings: panelQueryKeys.globalSettings,
    audit: panelQueryKeys.audit,
    modelCatalog: panelQueryKeys.modelCatalog,
    auditPage: (chatId: number | null, beforeId: number | null) =>
        ['panel', 'audit', chatId ?? 'global', { beforeId }] as const,
} as const;
