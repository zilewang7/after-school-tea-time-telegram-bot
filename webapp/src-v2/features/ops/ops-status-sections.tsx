import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import type { ActiveReply, ProcessStatus, StatusError } from '../../contracts';
import { formatDateTime, formatRelativeTime } from '../../shared';
import { Badge, Button, Card, EmptyState, SectionHeader } from '../../ui';
import type { AbortActiveReplyInput } from './ops-api';
import {
    formatErrorKindLabel,
    formatOpsChatLabel,
    formatOpsCount,
    formatOpsElapsed,
    formatOpsMs,
    formatOpsUptime,
    formatPlatformLabel,
    formatReplyPhaseLabel,
    mcpStateBadgeInfo,
    replyPhaseTone,
    resolveMcpState,
} from './ops-format';
import {
    badgeRow,
    errorText,
    facts,
    factTerm,
    factValue,
    hintText,
    itemLink,
    list,
    listItem,
    monoText,
    mutedText,
    rowBetween,
    rowWrap,
    stack,
    truncate,
} from './ops-shared.module.css';

const useNowTick = (active: boolean, intervalMs = 1_000): number => {
    const [now, setNow] = useState<number>(() => Date.now());
    useEffect(() => {
        if (!active) return undefined;
        const timer = window.setInterval(() => {
            setNow(Date.now());
        }, intervalMs);
        return () => {
            window.clearInterval(timer);
        };
    }, [active, intervalMs]);
    return now;
};

export interface OpsProcessCardProps {
    readonly process: ProcessStatus;
    readonly resumableReplies: number;
}

/** Owner process, scheduler, and MCP server overview card. */
export const OpsProcessCard = ({ process, resumableReplies }: OpsProcessCardProps) => {
    const mcpSummary = useMemo(() => {
        const servers = process.mcpServers;
        if (servers.length === 0) {
            return { connectedCount: 0, degradedCount: 0, totalTools: 0, heading: '未配置 MCP 服务器' };
        }
        let connectedCount = 0;
        let degradedCount = 0;
        let totalTools = 0;
        for (const server of servers) {
            const state = resolveMcpState(server);
            if (state === 'connected') connectedCount += 1;
            if (state === 'degraded') degradedCount += 1;
            totalTools += server.toolCount;
        }
        const heading =
            connectedCount === servers.length
                ? `${formatOpsCount(servers.length)} 个在线 · 共 ${formatOpsCount(totalTools)} 个工具`
                : `${formatOpsCount(connectedCount)}/${formatOpsCount(servers.length)} 个在线 · 共 ${formatOpsCount(totalTools)} 个工具`;
        return { connectedCount, degradedCount, totalTools, heading };
    }, [process.mcpServers]);

    const cleanupText = useMemo(() => {
        const cleanup = process.lastCleanup;
        if (cleanup === null) return '本次启动后尚未执行';
        return `${formatDateTime(cleanup.finishedAt)} · ${cleanup.summary} · ${formatOpsMs(cleanup.elapsedMs)}`;
    }, [process.lastCleanup]);

    const sourceLabel = process.globalDefaultModelSource === 'panel' ? '面板设置' : '环境变量';

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title="进程与 MCP 概览"
                    subtitle="当前运行实例、调度队列与外部工具连接状态"
                />
                <div className={badgeRow}>
                    <Badge tone="success" pulse>
                        在线
                    </Badge>
                    <Badge tone="neutral">{process.version ?? '版本未知'}</Badge>
                    {process.testInstance ? <Badge tone="warning">测试实例</Badge> : null}
                    <Badge tone={resumableReplies > 0 ? 'warning' : 'neutral'}>
                        可续传断点 {formatOpsCount(resumableReplies)}
                    </Badge>
                    {mcpSummary.degradedCount > 0 ? (
                        <Badge tone="warning">MCP 异常 {formatOpsCount(mcpSummary.degradedCount)}</Badge>
                    ) : null}
                </div>

                <dl className={facts}>
                    <dt className={factTerm}>启动时间</dt>
                    <dd className={factValue}>
                        {formatDateTime(process.startedAt)}（已运行 {formatOpsUptime(process.uptimeSeconds)}）
                    </dd>

                    <dt className={factTerm}>全局默认模型</dt>
                    <dd className={factValue}>
                        <span className={monoText}>{process.globalDefaultModel}</span>（{sourceLabel}）
                    </dd>

                    {process.memory !== undefined ? (
                        <>
                            <dt className={factTerm}>进程内存</dt>
                            <dd className={factValue}>
                                RSS <span className={monoText}>{process.memory.rssMb.toFixed(1)} MB</span> · Heap{' '}
                                <span className={monoText}>{process.memory.heapUsedMb.toFixed(1)} MB</span>
                            </dd>
                        </>
                    ) : null}

                    <dt className={factTerm}>可续传断点</dt>
                    <dd className={factValue}>
                        {formatOpsCount(resumableReplies)} 条
                        {resumableReplies > 0 ? (
                            <p className={hintText}>
                                断点仅保存在内存中；重建容器后这些回复的「继续」按钮会退回为「重试」。
                            </p>
                        ) : null}
                    </dd>

                    {process.scheduler !== undefined ? (
                        <>
                            <dt className={factTerm}>定时任务调度</dt>
                            <dd className={factValue}>
                                待执行 {formatOpsCount(process.scheduler.pendingCount)} · 执行中{' '}
                                {formatOpsCount(process.scheduler.runningCount)}
                                {process.scheduler.nextRunAt !== null
                                    ? ` · 下次 ${formatDateTime(process.scheduler.nextRunAt)}`
                                    : ''}
                            </dd>
                        </>
                    ) : null}

                    <dt className={factTerm}>MCP 服务器</dt>
                    <dd className={factValue}>
                        <div className={stack}>
                            <span>{mcpSummary.heading}</span>
                            {process.mcpServers.length > 0 ? (
                                <ul className={list}>
                                    {process.mcpServers.map((server) => {
                                        const badge = mcpStateBadgeInfo(server);
                                        const hasError =
                                            resolveMcpState(server) === 'degraded' &&
                                            typeof server.lastError === 'string' &&
                                            server.lastError.trim() !== '';
                                        const excluded = server.excludePlatforms ?? [];
                                        const serverTools = server.tools ?? [];
                                        return (
                                            <li key={server.name} className={listItem}>
                                                <div className={rowBetween}>
                                                    <span className={monoText}>
                                                        {server.name}（{formatOpsCount(server.toolCount)} 工具）
                                                    </span>
                                                    <Badge tone={badge.tone}>{badge.label}</Badge>
                                                </div>
                                                {excluded.length > 0 ? (
                                                    <div className={rowWrap}>
                                                        <span className={hintText}>排除平台：</span>
                                                        {excluded.map((platform) => (
                                                            <Badge key={platform} tone="neutral">
                                                                {formatPlatformLabel(platform)}
                                                            </Badge>
                                                        ))}
                                                    </div>
                                                ) : (
                                                    <p className={hintText}>排除平台：无</p>
                                                )}
                                                {serverTools.length > 0 ? (
                                                    <div className={rowWrap}>
                                                        {serverTools.map((tool) => (
                                                            <Badge key={tool.name} tone="accent">
                                                                {tool.name}
                                                            </Badge>
                                                        ))}
                                                    </div>
                                                ) : null}
                                                {hasError ? <p className={errorText}>{server.lastError}</p> : null}
                                            </li>
                                        );
                                    })}
                                </ul>
                            ) : null}
                        </div>
                    </dd>

                    <dt className={factTerm}>上次清理</dt>
                    <dd className={factValue}>{cleanupText}</dd>
                </dl>
            </div>
        </Card>
    );
};

export interface OpsActiveRepliesCardProps {
    readonly replies: readonly ActiveReply[];
    readonly abortingKey: string | null;
    readonly onRequestAbort: (target: AbortActiveReplyInput, label: string) => void;
}

const replyKeyOf = (chatId: number, firstMessageId: number): string => `${chatId}:${firstMessageId}`;

/** In-flight replies list with live elapsed timer and Decision 4A emergency abort action. */
export const OpsActiveRepliesCard = ({
    replies,
    abortingKey,
    onRequestAbort,
}: OpsActiveRepliesCardProps) => {
    const now = useNowTick(replies.length > 0, 1_000);

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title={`进行中的回复（${formatOpsCount(replies.length)}）`}
                    subtitle="紧急中止仅限运维舱（机主 · L2 确认）· 成员在 Telegram 消息上点停止"
                />
                {replies.length === 0 ? (
                    <EmptyState
                        title="当前没有正在生成的回复"
                        description="现在重启容器或发布不会打断任何进行中的对话。"
                    />
                ) : (
                    <ul className={list}>
                        {replies.map((reply) => {
                            const key = replyKeyOf(reply.chat.chatId, reply.firstMessageId);
                            const chatLabel = formatOpsChatLabel(reply.chat);
                            const startedMs = Date.parse(reply.startedAt);
                            const elapsedMs = Number.isFinite(startedMs)
                                ? Math.max(reply.elapsedMs, now - startedMs)
                                : reply.elapsedMs;
                            const isAborting = abortingKey === key;

                            return (
                                <li key={key} className={listItem}>
                                    <div className={rowBetween}>
                                        <div className={rowWrap}>
                                            <Link className={itemLink} to={`/c/${reply.chat.chatId}`}>
                                                {chatLabel}
                                            </Link>
                                            <Badge tone={replyPhaseTone(reply.phase)} pulse={reply.phase === 'streaming'}>
                                                {formatReplyPhaseLabel(reply.phase)}
                                            </Badge>
                                            {reply.isRetry ? <Badge tone="warning">重试</Badge> : null}
                                        </div>
                                        <div className={rowWrap}>
                                            <Link
                                                className={itemLink}
                                                to={`/c/${reply.chat.chatId}/replies/${reply.firstMessageId}`}
                                            >
                                                查看回复 ›
                                            </Link>
                                            <Button
                                                variant="danger"
                                                size="sm"
                                                loading={isAborting}
                                                disabled={abortingKey !== null && !isAborting}
                                                onClick={() =>
                                                    onRequestAbort(
                                                        {
                                                            chatId: reply.chat.chatId,
                                                            firstMessageId: reply.firstMessageId,
                                                        },
                                                        `${chatLabel} #${reply.firstMessageId}`
                                                    )
                                                }
                                            >
                                                紧急中止
                                            </Button>
                                        </div>
                                    </div>

                                    <p className={mutedText}>
                                        <span className={monoText}>{reply.model}</span> · {formatPlatformLabel(reply.platform)}{' '}
                                        · {reply.commandType} · 已耗时 {formatOpsElapsed(elapsedMs)}
                                    </p>

                                    {reply.statusLine !== null && reply.statusLine.trim() !== '' ? (
                                        <p className={`${hintText} ${truncate}`}>{reply.statusLine}</p>
                                    ) : null}

                                    {reply.trigger !== null ? (
                                        <p className={`${hintText} ${truncate}`}>
                                            触发：{reply.trigger.authorName}：{reply.trigger.text}
                                        </p>
                                    ) : null}
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </Card>
    );
};

export interface OpsRecentErrorsCardProps {
    readonly errors: readonly StatusError[];
}

/** Recent reply errors visible to the owner with direct drill-down links. */
export const OpsRecentErrorsCard = ({ errors }: OpsRecentErrorsCardProps) => (
    <Card>
        <div className={stack}>
            <SectionHeader
                title={`最近回复错误（${formatOpsCount(errors.length)}）`}
                subtitle="来自内存环形错误记录"
            />
            {errors.length === 0 ? (
                <EmptyState title="近期无回复报错" description="最近窗口内未记录到失败回复。" />
            ) : (
                <ul className={list}>
                    {errors.map((entry) => (
                        <li
                            key={`${entry.chat.chatId}:${entry.firstMessageId}:${entry.at}`}
                            className={listItem}
                        >
                            <div className={rowBetween}>
                                <div className={rowWrap}>
                                    <Badge tone="danger">{formatErrorKindLabel(entry.errorKind)}</Badge>
                                    <Link className={itemLink} to={`/c/${entry.chat.chatId}`}>
                                        {formatOpsChatLabel(entry.chat)}
                                    </Link>
                                </div>
                                <Link
                                    className={itemLink}
                                    to={`/c/${entry.chat.chatId}/replies/${entry.firstMessageId}`}
                                >
                                    回复 #{entry.firstMessageId} ›
                                </Link>
                            </div>
                            <p className={mutedText}>{entry.errorSummary}</p>
                            <p className={hintText}>
                                <span className={monoText}>{entry.model}</span> · {formatRelativeTime(entry.at)}（
                                {formatDateTime(entry.at)}）
                            </p>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    </Card>
);
