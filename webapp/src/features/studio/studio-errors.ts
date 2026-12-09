import { match, P } from 'ts-pattern';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';

const RATE_LIMIT_HINT = '每 10 分钟最多提交 6 次';

/**
 * Chinese text for studio write failures. Matches on HTTP status rather than
 * failure kind because the client classifies every 503 as `unreachable`.
 */
export const describeStudioWriteError = (error: unknown): string => {
    if (!isPanelApiError(error)) return '操作失败，请稍后重试';
    return match(error)
        .with({ kind: P.union('network', 'aborted') }, (apiError) => describeWriteError(apiError).message)
        .with({ status: 429 }, ({ retryAfterSeconds }) =>
            retryAfterSeconds === null
                ? `提交过于频繁（${RATE_LIMIT_HINT}），请稍后再试`
                : `提交过于频繁（${RATE_LIMIT_HINT}），请 ${retryAfterSeconds} 秒后再试`
        )
        .with({ status: 409, detailCode: 'quota_exceeded' }, () => '你已有一个正在生成的工坊任务，请等待完成或先取消')
        .with({ status: 409 }, ({ serverMessage }) => serverMessage ?? '任务状态已变化，请刷新后重试')
        .with(
            { status: 503, detailCode: 'feature_disabled' },
            () => '云端付费引擎尚未接入工坊异步队列，请在群内使用 /picbanana、/picgpt、/picgrok 命令'
        )
        .with({ status: 503, detailCode: 'upstream_unavailable' }, () => '视觉创作服务（ComfyUI）未配置或暂不可用')
        .with({ status: 403, detailCode: 'feature_disabled' }, () => '本聊天已关闭生图能力，请联系机主在工具开关中启用')
        .with({ status: 403 }, ({ serverMessage }) => serverMessage ?? '没有权限执行该操作')
        .with({ status: 400 }, ({ serverMessage }) => serverMessage ?? '参数不合法，请检查后重试')
        .with({ status: 404 }, ({ serverMessage }) => serverMessage ?? '找不到该生成任务')
        .otherwise((apiError) => describeWriteError(apiError).message);
};

export const describeStudioReadError = (error: unknown, fallback: string): string => {
    if (!isPanelApiError(error)) return fallback;
    if (error.status === 503 && error.serverMessage !== null) return error.serverMessage;
    return describeReadError(error);
};
