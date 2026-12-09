import { useCallback, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import { match } from 'ts-pattern';
import type {
    OpsConfigSummaryResponse,
    OpsDependenciesResponse,
    OpsDependencyStatus,
    OpsPlatformReadinessView,
    OpsStorageWatermarkView,
    OpsWidgetProbeRequest,
    OpsWidgetProbeResponse,
} from '../../contracts';
import { formatDateTime, formatShortTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, SectionHeader, Spinner } from '../../ui';
import {
    dependencyStatusBadgeInfo,
    formatDependencyExtra,
    formatOpsBytes,
    formatOpsCount,
    formatOpsMs,
    formatPlatformLabel,
    formatStorageQuotaPercent,
} from './ops-format';
import {
    badgeRow,
    banner,
    bannerDanger,
    bannerInfo,
    bannerSuccess,
    bannerWarning,
    depDetail,
    depDot,
    depDotDegraded,
    depDotDisabled,
    depDotDown,
    depDotOk,
    depInfo,
    depLabel,
    depLatency,
    depLatencyWarn,
    depRow,
    errorText,
    facts,
    factTerm,
    factValue,
    fieldGroup,
    fieldLabel,
    hintText,
    input,
    list,
    loadingCenter,
    monoText,
    platformExtra,
    platformRow,
    platformStateOff,
    platformStateOk,
    rankFill,
    rankMeta,
    rankTrack,
    rowBetween,
    rowWrap,
    stack,
    stackSm,
} from './ops-shared.module.css';

const depDotClassOf = (status: OpsDependencyStatus): string =>
    match(status)
        .with('ok', () => depDotOk)
        .with('degraded', () => depDotDegraded)
        .with('down', () => depDotDown)
        .with('disabled', () => depDotDisabled)
        .exhaustive();

// ---- External Dependencies Probe Card -------------------------------------

export interface OpsDependenciesCardProps {
    readonly data: OpsDependenciesResponse | undefined;
    readonly isPending: boolean;
    readonly isRefreshing: boolean;
    readonly errorMessage: string | null;
    readonly refreshError: string | null;
    readonly onRefresh: () => void;
    readonly onDismissRefreshError: () => void;
}

/** 6 external dependencies concurrent probe status with 30s cache & manual re-probe trigger. */
export const OpsDependenciesCard = ({
    data,
    isPending,
    isRefreshing,
    errorMessage,
    refreshError,
    onRefresh,
    onDismissRefreshError,
}: OpsDependenciesCardProps) => {
    const summary = useMemo(() => {
        const deps = data?.dependencies ?? [];
        let ok = 0;
        let abnormal = 0;
        let disabled = 0;
        for (const dep of deps) {
            if (dep.status === 'ok') ok += 1;
            else if (dep.status === 'disabled') disabled += 1;
            else abnormal += 1;
        }
        return { total: deps.length, ok, abnormal, disabled };
    }, [data?.dependencies]);

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title="外部依赖实时探活"
                    subtitle="ComfyUI / Luoxu / SearXNG / tgs-converter / widget-render / GCS（30 秒缓存）"
                    action={
                        <Button
                            variant="secondary"
                            size="sm"
                            loading={isRefreshing}
                            onClick={onRefresh}
                        >
                            一键重探
                        </Button>
                    }
                />

                {refreshError !== null ? (
                    <div role="status" className={`${banner} ${bannerWarning}`}>
                        <span>{refreshError}</span>
                        <Button variant="ghost" size="sm" onClick={onDismissRefreshError}>
                            关闭
                        </Button>
                    </div>
                ) : null}

                {isPending && data === undefined ? (
                    <div className={loadingCenter}>
                        <Spinner size="sm" label="正在探活外部依赖" />
                        <span>正在并发探测 6 项外部依赖…</span>
                    </div>
                ) : errorMessage !== null && data === undefined ? (
                    <ErrorState
                        title="依赖探活加载失败"
                        message={errorMessage}
                        retrying={isRefreshing}
                        onRetry={onRefresh}
                    />
                ) : data === undefined ? null : (
                    <>
                        <div className={rowBetween}>
                            <div className={badgeRow}>
                                <Badge tone={summary.abnormal > 0 ? 'warning' : 'success'}>
                                    正常 {formatOpsCount(summary.ok)}/{formatOpsCount(summary.total - summary.disabled)}
                                </Badge>
                                {summary.abnormal > 0 ? (
                                    <Badge tone="danger">异常 {formatOpsCount(summary.abnormal)}</Badge>
                                ) : null}
                                {summary.disabled > 0 ? (
                                    <Badge tone="neutral">未启用 {formatOpsCount(summary.disabled)}</Badge>
                                ) : null}
                                <Badge tone="neutral">{data.cached ? '缓存命中' : '实时探测'}</Badge>
                            </div>
                            <span className={hintText}>探测于 {formatShortTime(data.checkedAt)}</span>
                        </div>

                        <ul className={list}>
                            {data.dependencies.map((dep) => {
                                const badge = dependencyStatusBadgeInfo(dep.status);
                                const extraText = formatDependencyExtra(dep);
                                const detailParts = [
                                    badge.label,
                                    dep.detail !== null && dep.detail !== '' ? dep.detail : null,
                                    extraText,
                                ].filter((part): part is string => part !== null);

                                return (
                                    <li key={dep.key} className={depRow}>
                                        <span
                                            className={joinClassNames(depDot, depDotClassOf(dep.status))}
                                            aria-hidden="true"
                                        />
                                        <div className={depInfo}>
                                            <span className={depLabel}>{dep.label}</span>
                                            <p
                                                className={dep.status === 'down' ? errorText : depDetail}
                                                title={detailParts.join(' · ')}
                                            >
                                                {detailParts.join(' · ')}
                                            </p>
                                        </div>
                                        <span
                                            className={joinClassNames(
                                                depLatency,
                                                (dep.status === 'degraded' || dep.status === 'down') && depLatencyWarn
                                            )}
                                        >
                                            {dep.latencyMs !== null ? formatOpsMs(dep.latencyMs) : badge.label}
                                        </span>
                                    </li>
                                );
                            })}
                        </ul>
                    </>
                )}
            </div>
        </Card>
    );
};

// ---- AI Platforms Readiness Card ------------------------------------------

export interface OpsPlatformsCardProps {
    readonly platforms: readonly OpsPlatformReadinessView[] | undefined;
    readonly isPending: boolean;
}

/** Readiness status of all 5 AI platforms (Gemini, OpenAI, Claude, Grok, DeepSeek). */
export const OpsPlatformsCard = ({ platforms, isPending }: OpsPlatformsCardProps) => {
    const readyCount = useMemo(
        () => (platforms ?? []).filter((entry) => entry.configured).length,
        [platforms]
    );

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title="5 大 AI 平台就绪态"
                    subtitle="只有是否配置、可用模型数、Priority 可用性；不含实时错误率"
                />
                {isPending && platforms === undefined ? (
                    <div className={loadingCenter}>
                        <Spinner size="sm" label="正在加载平台就绪态" />
                        <span>正在读取平台状态…</span>
                    </div>
                ) : platforms === undefined || platforms.length === 0 ? (
                    <EmptyState title="暂无平台状态" description="等待依赖探活返回平台配置信息。" />
                ) : (
                    <>
                        <div className={badgeRow}>
                            <Badge tone={readyCount > 0 ? 'success' : 'warning'}>
                                已配置 {formatOpsCount(readyCount)}/{formatOpsCount(platforms.length)}
                            </Badge>
                        </div>
                        <ul className={list}>
                            {platforms.map((item) => (
                                <li key={item.platform} className={platformRow}>
                                    <span className={monoText}>{formatPlatformLabel(item.platform)}</span>
                                    <span className={item.configured ? platformStateOk : platformStateOff}>
                                        {item.configured ? '已配置' : '未配置'}
                                    </span>
                                    <span className={platformExtra}>
                                        {item.configured
                                            ? `${formatOpsCount(item.modelCount)} 模型${item.priorityPaygoAvailable === true ? ' · Priority PayGo 可用' : ''}`
                                            : '—'}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </>
                )}
            </div>
        </Card>
    );
};

// ---- Storage Watermarks Card ----------------------------------------------

export interface OpsStorageCardProps {
    readonly storage: OpsStorageWatermarkView | undefined;
    readonly isPending: boolean;
}

/** Storage watermarks across SQLite (+WAL/+SHM), MediaBlobStore, workspace_files, and media_cache. */
export const OpsStorageCard = ({ storage, isPending }: OpsStorageCardProps) => {
    const workspacePct = useMemo(
        () =>
            storage === undefined
                ? 0
                : formatStorageQuotaPercent(storage.workspaceBytes, storage.workspaceMaxGlobalBytes),
        [storage]
    );

    const mediaBlobPct = useMemo(
        () =>
            storage === undefined || storage.mediaBlobBytes === null || storage.mediaBlobMaxBytes === undefined
                ? null
                : formatStorageQuotaPercent(storage.mediaBlobBytes, storage.mediaBlobMaxBytes),
        [storage]
    );

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title="存储水位观测"
                    subtitle="SQLite 仅通过 fs.stat() 读取体积；外置媒体与 Workspace 按配额追踪"
                />
                {isPending && storage === undefined ? (
                    <div className={loadingCenter}>
                        <Spinner size="sm" label="正在统计存储水位" />
                        <span>正在读取存储统计…</span>
                    </div>
                ) : storage === undefined ? (
                    <EmptyState title="暂无存储统计" description="等待依赖探活返回存储水位。" />
                ) : (
                    <div className={stack}>
                        <dl className={facts}>
                            <dt className={factTerm}>SQLite 主库</dt>
                            <dd className={factValue}>
                                <span className={monoText}>{formatOpsBytes(storage.sqliteBytes)}</span>
                                {' · '}WAL <span className={monoText}>{formatOpsBytes(storage.sqliteWalBytes)}</span>
                                {storage.sqliteShmBytes !== undefined && storage.sqliteShmBytes !== null ? (
                                    <>
                                        {' · '}SHM{' '}
                                        <span className={monoText}>{formatOpsBytes(storage.sqliteShmBytes)}</span>
                                    </>
                                ) : null}
                            </dd>

                            <dt className={factTerm}>MediaBlobStore</dt>
                            <dd className={factValue}>
                                <div className={stackSm}>
                                    <span>
                                        <span className={monoText}>{formatOpsBytes(storage.mediaBlobBytes)}</span>
                                        {storage.mediaBlobFiles !== null
                                            ? `（${formatOpsCount(storage.mediaBlobFiles)} 个文件）`
                                            : ''}
                                        {storage.mediaBlobMaxBytes !== undefined
                                            ? ` / 上限 ${formatOpsBytes(storage.mediaBlobMaxBytes)}`
                                            : ''}
                                    </span>
                                    {mediaBlobPct !== null ? (
                                        <div className={rankTrack}>
                                            <div
                                                className={rankFill}
                                                style={{ width: `${mediaBlobPct.toFixed(1)}%` }}
                                            />
                                        </div>
                                    ) : null}
                                </div>
                            </dd>

                            <dt className={factTerm}>Workspace 文件</dt>
                            <dd className={factValue}>
                                <div className={stackSm}>
                                    <div className={rankMeta}>
                                        <span>
                                            {formatOpsCount(storage.workspaceFiles)} 个文件 ·{' '}
                                            <span className={monoText}>{formatOpsBytes(storage.workspaceBytes)}</span>
                                        </span>
                                        <span>配额 {formatOpsBytes(storage.workspaceMaxGlobalBytes)}</span>
                                    </div>
                                    <div className={rankTrack}>
                                        <div
                                            className={rankFill}
                                            style={{ width: `${workspacePct.toFixed(1)}%` }}
                                        />
                                    </div>
                                </div>
                            </dd>

                            <dt className={factTerm}>MediaCache 表</dt>
                            <dd className={factValue}>
                                {formatOpsCount(storage.mediaCacheRows)} 条记录
                                {storage.mediaCacheBytes !== undefined
                                    ? ` · 索引体积 ${formatOpsBytes(storage.mediaCacheBytes)}`
                                    : ''}
                            </dd>
                        </dl>
                    </div>
                )}
            </div>
        </Card>
    );
};

// ---- Sanitized Runtime Config Summary Card --------------------------------

export interface OpsConfigSummaryCardProps {
    readonly config: OpsConfigSummaryResponse | undefined;
    readonly isPending: boolean;
    readonly errorMessage: string | null;
    readonly onRetry: () => void;
}

const flagText = (enabled: boolean): string => (enabled ? '开启' : '关闭');

/** Strictly sanitized effective runtime config overview (read-only, zero secrets). */
export const OpsConfigSummaryCard = ({
    config,
    isPending,
    errorMessage,
    onRetry,
}: OpsConfigSummaryCardProps) => (
    <Card>
        <div className={stack}>
            <SectionHeader
                title="脱敏运行时配置"
                subtitle="只读生效开关与配额总览（绝不包含任何 API Key、Token 或密钥）"
            />
            {isPending && config === undefined ? (
                <div className={loadingCenter}>
                    <Spinner size="sm" label="正在加载脱敏配置" />
                    <span>正在读取运行时配置…</span>
                </div>
            ) : errorMessage !== null && config === undefined ? (
                <ErrorState title="配置总览加载失败" message={errorMessage} onRetry={onRetry} />
            ) : config === undefined ? null : (
                <div className={stack}>
                    <div className={badgeRow}>
                        <Badge tone={config.instance.testInstance ? 'warning' : 'success'}>
                            {config.instance.testInstance ? '测试实例' : '生产实例'}
                        </Badge>
                        <Badge tone="neutral">时区 {config.instance.timeZone}</Badge>
                        <Badge tone="neutral">
                            白名单聊天 {formatOpsCount(config.instance.allowedChatCount)} 个
                        </Badge>
                    </div>

                    <dl className={facts}>
                        <dt className={factTerm}>Web / 分享</dt>
                        <dd className={factValue}>
                            Web 登录 {flagText(config.instance.webLoginEnabled)} · 分享{' '}
                            {flagText(config.instance.shareEnabled)}
                        </dd>

                        <dt className={factTerm}>快页链接</dt>
                        <dd className={factValue}>
                            思考页 {flagText(config.instance.thinkingLinkEnabled)} · 搜索页{' '}
                            {flagText(config.instance.searchLinkEnabled)} · 工具页{' '}
                            {flagText(config.instance.toolLogLinkEnabled)}
                        </dd>

                        <dt className={factTerm}>工具开关</dt>
                        <dd className={factValue}>
                            Gemini 工具 {flagText(config.features.geminiClientTools)} · 搜图{' '}
                            {flagText(config.features.imageTools)} · 以图搜图{' '}
                            {flagText(config.features.imageReverseSearch)} · 归档{' '}
                            {flagText(config.features.historyTools)}（{formatOpsCount(config.features.historyChatCount)} 群）
                        </dd>

                        <dt className={factTerm}>表达与反馈</dt>
                        <dd className={factValue}>
                            贴纸 {flagText(config.features.stickerTools)} · 文件{' '}
                            {flagText(config.features.fileTools)} · 问题上报{' '}
                            {flagText(config.features.harnessIssues)}
                        </dd>

                        <dt className={factTerm}>Widget 策略</dt>
                        <dd className={factValue}>
                            完整 HTML {flagText(config.features.widgetAllowHtml)} · 群聊链接降级{' '}
                            {flagText(config.features.widgetGroupFallback)}
                        </dd>

                        <dt className={factTerm}>Workspace 配额</dt>
                        <dd className={factValue}>
                            单文件 {formatOpsBytes(config.quotas.workspaceMaxFileBytes)} · 单会话{' '}
                            {formatOpsBytes(config.quotas.workspaceMaxConversationBytes)}（最多{' '}
                            {formatOpsCount(config.quotas.workspaceMaxFiles)} 文件）· 全局{' '}
                            {formatOpsBytes(config.quotas.workspaceMaxGlobalBytes)}
                        </dd>

                        <dt className={factTerm}>小本本配额</dt>
                        <dd className={factValue}>
                            每群最多 {formatOpsCount(config.quotas.notepadMaxEntries)} 条 · 总计{' '}
                            {formatOpsCount(config.quotas.notepadMaxChatChars)} 字符
                        </dd>

                        <dt className={factTerm}>定时任务配额</dt>
                        <dd className={factValue}>
                            每群 {formatOpsCount(config.quotas.schedulerMaxPerChat)} · 每人{' '}
                            {formatOpsCount(config.quotas.schedulerMaxPerUser)} · 全局{' '}
                            {formatOpsCount(config.quotas.schedulerMaxGlobal)}
                        </dd>
                    </dl>
                </div>
            )}
        </div>
    </Card>
);

// ---- One-Click Widget Probe Card ------------------------------------------

export interface OpsWidgetProbeCardProps {
    readonly result: OpsWidgetProbeResponse | null;
    readonly isRunning: boolean;
    readonly errorMessage: string | null;
    readonly onRunProbe: (request: OpsWidgetProbeRequest) => void;
    readonly onDismissError: () => void;
}

/** Owner-only one-click /widget_probe diagnostics trigger (readiness check or send probe). */
export const OpsWidgetProbeCard = ({
    result,
    isRunning,
    errorMessage,
    onRunProbe,
    onDismissError,
}: OpsWidgetProbeCardProps) => {
    const [chatIdText, setChatIdText] = useState('');
    const [inputError, setInputError] = useState<string | null>(null);

    const handleChatIdChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setChatIdText(event.target.value);
        setInputError(null);
    }, []);

    const handleReadinessClick = useCallback(() => {
        setInputError(null);
        onRunProbe({ mode: 'readiness' });
    }, [onRunProbe]);

    const handleSendSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const trimmed = chatIdText.trim();
            if (trimmed === '') {
                setInputError(null);
                onRunProbe({ mode: 'send' });
                return;
            }
            if (!/^-?\d{1,20}$/.test(trimmed)) {
                setInputError('chatId 必须是有效的整数（如 -1001234567890），留空则使用 WIDGET_PROBE_CHAT_ID');
                return;
            }
            const parsed = Number(trimmed);
            if (!Number.isSafeInteger(parsed) || parsed === 0) {
                setInputError('chatId 超出安全整数范围');
                return;
            }
            setInputError(null);
            onRunProbe({ mode: 'send', chatId: parsed });
        },
        [chatIdText, onRunProbe]
    );

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title="Widget 就绪度诊断（/widget_probe）"
                    subtitle="一键检测 Bot API Widget 方法与渲染侧车；可选向指定聊天发送临时探测卡片并立即撤回"
                />

                {errorMessage !== null ? (
                    <div role="status" className={`${banner} ${bannerDanger}`}>
                        <span>{errorMessage}</span>
                        <Button variant="ghost" size="sm" onClick={onDismissError}>
                            关闭
                        </Button>
                    </div>
                ) : null}

                <div className={rowWrap}>
                    <Button
                        variant="primary"
                        size="sm"
                        loading={isRunning}
                        onClick={handleReadinessClick}
                    >
                        运行就绪度诊断
                    </Button>
                    <span className={hintText}>只读无副作用 · 限流 1 次 / 30 秒</span>
                </div>

                <form className={fieldGroup} onSubmit={handleSendSubmit}>
                    <label className={fieldLabel} htmlFor="ops-widget-probe-chat-id">
                        实测发送探测（可选 chatId）
                    </label>
                    <div className={rowWrap}>
                        <input
                            id="ops-widget-probe-chat-id"
                            className={input}
                            type="text"
                            inputMode="numeric"
                            placeholder="留空则使用 WIDGET_PROBE_CHAT_ID，或填入如 -1001234567890"
                            value={chatIdText}
                            disabled={isRunning}
                            onChange={handleChatIdChange}
                        />
                        <Button type="submit" variant="secondary" size="sm" loading={isRunning}>
                            发送探测 Widget
                        </Button>
                    </div>
                    {inputError !== null ? <p className={errorText}>{inputError}</p> : null}
                </form>

                {result !== null ? (
                    <div className={stackSm}>
                        <div
                            className={`${banner} ${
                                result.sendResult !== undefined
                                    ? result.sendResult.ok
                                        ? bannerSuccess
                                        : bannerDanger
                                    : result.cloud.available || result.renderer.ok
                                      ? bannerInfo
                                      : bannerWarning
                            }`}
                        >
                            <span>
                                {result.sendResult !== undefined
                                    ? result.sendResult.ok
                                        ? `实测发送通过（chat ${result.sendResult.chatId}）：${result.sendResult.detail}`
                                        : `实测发送失败（chat ${result.sendResult.chatId}）：${result.sendResult.detail}`
                                    : `就绪度诊断完成（${formatDateTime(result.checkedAt)}）`}
                            </span>
                        </div>
                        <dl className={facts}>
                            <dt className={factTerm}>API Root</dt>
                            <dd className={factValue}>
                                <span className={monoText}>{result.apiRoot || '—'}</span>
                            </dd>
                            <dt className={factTerm}>Cloud 方法</dt>
                            <dd className={factValue}>
                                <Badge tone={result.cloud.available ? 'success' : 'warning'}>
                                    {result.cloud.available ? '可用' : '不可用'}
                                </Badge>{' '}
                                <span className={hintText}>{result.cloud.detail}</span>
                            </dd>
                            {result.local !== null ? (
                                <>
                                    <dt className={factTerm}>Local 方法</dt>
                                    <dd className={factValue}>
                                        <Badge tone={result.local.available ? 'success' : 'warning'}>
                                            {result.local.available ? '可用' : '不可用'}
                                        </Badge>{' '}
                                        <span className={hintText}>{result.local.detail}</span>
                                    </dd>
                                </>
                            ) : null}
                            <dt className={factTerm}>渲染侧车</dt>
                            <dd className={factValue}>
                                <Badge
                                    tone={
                                        !result.renderer.configured
                                            ? 'neutral'
                                            : result.renderer.ok
                                              ? 'success'
                                              : 'danger'
                                    }
                                >
                                    {!result.renderer.configured
                                        ? '未配置'
                                        : result.renderer.ok
                                          ? '正常'
                                          : '不可用'}
                                </Badge>{' '}
                                <span className={hintText}>{result.renderer.detail}</span>
                            </dd>
                        </dl>
                    </div>
                ) : null}
            </div>
        </Card>
    );
};
