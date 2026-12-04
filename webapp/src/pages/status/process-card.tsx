import { useMemo } from 'react';
import { match } from 'ts-pattern';
import type { ProcessStatus, StatusMcpServerState, StatusMcpServerView } from '../../api';
import { formatDateTime } from '../../format';
import { formatMs } from '../../format-metrics';

const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

const uptimeOf = (seconds: number): string => {
    if (seconds < SECONDS_PER_MINUTE) return `${seconds} 秒`;
    const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
    if (minutes < MINUTES_PER_HOUR) return `${minutes} 分钟`;
    const hours = Math.floor(minutes / MINUTES_PER_HOUR);
    if (hours < HOURS_PER_DAY) return `${hours} 小时 ${minutes % MINUTES_PER_HOUR} 分`;
    return `${Math.floor(hours / HOURS_PER_DAY)} 天 ${hours % HOURS_PER_DAY} 小时`;
};

const sourceLabelOf = (source: 'panel' | 'env'): string => (source === 'panel' ? '面板设置' : '环境变量');

const serverStateOf = (server: StatusMcpServerView): StatusMcpServerState => server.state ?? 'connected';

interface McpBadgeInfo {
    readonly className: string;
    readonly label: string;
}

const mcpStateBadgeOf = (server: StatusMcpServerView): McpBadgeInfo | null =>
    match(serverStateOf(server))
        .with('connected', () => null)
        .with('connecting', () => ({ className: 'badge accent', label: '重连中' }))
        .with('degraded', () => {
            const failures = server.consecutiveFailures ?? 0;
            return {
                className: 'badge warning',
                label: failures > 0 ? `异常（失败 ${failures} 次）` : '异常',
            };
        })
        .exhaustive();

interface ProcessCardProps {
    process: ProcessStatus;
}

/** Owner only: process facts of the bot (design §6.8) */
export const ProcessCard = ({ process }: ProcessCardProps) => {
    const mcpSummary = useMemo(() => {
        const servers = process.mcpServers;
        if (servers.length === 0) {
            return { connectedCount: 0, degradedCount: 0, totalTools: 0, heading: '没有已配置的 MCP 服务器' };
        }
        let connectedCount = 0;
        let degradedCount = 0;
        let totalTools = 0;
        for (const server of servers) {
            const state = serverStateOf(server);
            if (state === 'connected') connectedCount += 1;
            if (state === 'degraded') degradedCount += 1;
            totalTools += server.toolCount;
        }
        const heading =
            connectedCount === servers.length
                ? `${servers.length} 个 / ${totalTools} 个工具`
                : `${connectedCount}/${servers.length} 个在线 / ${totalTools} 个工具`;
        return { connectedCount, degradedCount, totalTools, heading };
    }, [process.mcpServers]);

    const cleanupText = useMemo(() => {
        const cleanup = process.lastCleanup;
        if (cleanup === null) return '这次启动后还没跑过';
        return `${formatDateTime(cleanup.finishedAt)} · ${cleanup.summary} · ${formatMs(cleanup.elapsedMs)}`;
    }, [process.lastCleanup]);

    return (
        <section className="section">
            <h2 className="section-title">进程</h2>
            <p className="badges">
                <span className="badge success">在线</span>
                <span className="badge">{process.version ?? '版本未知'}</span>
                {process.testInstance && <span className="badge warning">测试实例</span>}
                {mcpSummary.degradedCount > 0 && (
                    <span className="badge warning">MCP 异常 {mcpSummary.degradedCount}</span>
                )}
            </p>
            <dl className="facts">
                <dt>启动于</dt>
                <dd>
                    {formatDateTime(process.startedAt)}（已运行 {uptimeOf(process.uptimeSeconds)}）
                </dd>
                <dt>全局默认模型</dt>
                <dd>
                    {process.globalDefaultModel}（{sourceLabelOf(process.globalDefaultModelSource)}）
                </dd>
                <dt>MCP</dt>
                <dd>
                    <span className="status-mcp-summary">{mcpSummary.heading}</span>
                    {process.mcpServers.length > 0 && (
                        <ul className="status-mcp-list">
                            {process.mcpServers.map((server) => {
                                const badge = mcpStateBadgeOf(server);
                                const errorText =
                                    serverStateOf(server) === 'degraded' &&
                                    typeof server.lastError === 'string' &&
                                    server.lastError.length > 0
                                        ? server.lastError
                                        : null;
                                return (
                                    <li key={server.name} className="status-mcp-item">
                                        <span className="status-mcp-row">
                                            <span>
                                                {server.name}（{server.toolCount}）
                                            </span>
                                            {badge !== null && (
                                                <span className={badge.className}>{badge.label}</span>
                                            )}
                                        </span>
                                        {errorText !== null && (
                                            <span className="status-mcp-error">{errorText}</span>
                                        )}
                                    </li>
                                );
                            })}
                        </ul>
                    )}
                </dd>
                <dt>上次清理</dt>
                <dd>{cleanupText}</dd>
            </dl>
        </section>
    );
};
