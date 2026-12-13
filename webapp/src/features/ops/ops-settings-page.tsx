import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import {
    GEMINI_PRIORITY_APPLIES_HINT,
    GEMINI_PRIORITY_HELP,
    GEMINI_PRIORITY_LABEL,
    GLOBAL_GEMINI_PRIORITY_SCOPE_HINT,
    MODEL_ID_MAX_LENGTH,
    type GlobalSettingsPatch,
    type GlobalSettingsResponse,
    type MeResponse,
} from '../../contracts';
import {
    useHostActionButtons,
    useHostClosingConfirmation,
    useHostHaptics,
} from '../../host';
import { usePanelApi } from '../../query';
import { Badge, Button, Card, ErrorState, SectionHeader, Spinner, Toggle } from '../../ui';
import { opsQueryKeys } from './ops-api';
import {
    actionBarInline,
    banner,
    bannerDanger,
    bannerSuccess,
    chevron,
    cockpitCrumb,
    cockpitHeader,
    cockpitHeaderLeft,
    cockpitTitle,
    cockpitTitleRow,
    errorText,
    fieldGroup,
    fieldLabel,
    gridTwoCol,
    hintText,
    input,
    itemTitle,
    loadingCenter,
    monoText,
    mutedText,
    navCardLink,
    scopeBadgeOwner,
    select,
    stack,
    stackSm,
} from './ops-shared.module.css';
import { OpsOwnerGuard } from './ops-owner-guard';

const CUSTOM_OPTION_VALUE = '__custom__';
const ENV_DEFAULT_OPTION_VALUE = '__env_default__';

type ModelChoiceMode =
    | { readonly kind: 'env' }
    | { readonly kind: 'listed'; readonly model: string }
    | { readonly kind: 'custom'; readonly value: string };

const initialModelChoice = (
    global: GlobalSettingsResponse,
    models: readonly string[]
): ModelChoiceMode => {
    if (global.source === 'env') return { kind: 'env' };
    if (models.includes(global.defaultModel)) {
        return { kind: 'listed', model: global.defaultModel };
    }
    return { kind: 'custom', value: global.defaultModel };
};

const codePointLength = (text: string): number => Array.from(text).length;

interface GlobalSettingsEditorProps {
    readonly global: GlobalSettingsResponse;
    readonly models: readonly string[];
    readonly onSaved: (updated: GlobalSettingsResponse) => void;
}

const GlobalSettingsEditor = ({ global, models, onSaved }: GlobalSettingsEditorProps) => {
    const api = usePanelApi();
    const haptics = useHostHaptics();

    const initialChoice = useMemo(() => initialModelChoice(global, models), [global, models]);
    const [choice, setChoice] = useState<ModelChoiceMode>(initialChoice);
    const [geminiPriority, setGeminiPriority] = useState<boolean>(global.defaultGeminiPriority);
    const [keepVideosInContext, setKeepVideosInContext] = useState<boolean>(global.keepVideosInContext);
    const [savedMessage, setSavedMessage] = useState<string | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    const resolvedModelTarget = useMemo<{
        readonly valid: boolean;
        readonly error: string | null;
        readonly patchValue: string | null | undefined;
    }>(() => {
        if (choice.kind === 'env') {
            return {
                valid: true,
                error: null,
                patchValue: global.source === 'panel' ? null : undefined,
            };
        }
        const raw = choice.kind === 'listed' ? choice.model : choice.value;
        const trimmed = raw.trim();
        if (trimmed === '') {
            return { valid: false, error: '请输入模型 ID', patchValue: undefined };
        }
        if (codePointLength(trimmed) > MODEL_ID_MAX_LENGTH) {
            return { valid: false, error: `模型 ID 不能超过 ${MODEL_ID_MAX_LENGTH} 字符`, patchValue: undefined };
        }
        const unchanged = global.source === 'panel' && trimmed === global.defaultModel;
        return {
            valid: true,
            error: null,
            patchValue: unchanged ? undefined : trimmed,
        };
    }, [choice, global.defaultModel, global.source]);

    const priorityChanged = geminiPriority !== global.defaultGeminiPriority;
    const keepVideosChanged = keepVideosInContext !== global.keepVideosInContext;
    const modelChanged = resolvedModelTarget.patchValue !== undefined;
    const dirty = modelChanged || priorityChanged || keepVideosChanged;

    useHostClosingConfirmation(dirty);

    const saveMutation = useMutation({
        mutationFn: (patch: GlobalSettingsPatch) => api.patchGlobalSettings(patch),
        onSuccess: (updated) => {
            haptics.notify('success');
            setErrorMessage(null);
            setSavedMessage('全局设置已保存，立即对跟随全局的聊天生效');
            onSaved(updated);
        },
        onError: (error) => {
            haptics.notify('error');
            setSavedMessage(null);
            setErrorMessage(isPanelApiError(error) ? describeWriteError(error).message : '保存失败');
        },
    });

    const handleSelectChange = useCallback(
        (event: ChangeEvent<HTMLSelectElement>) => {
            const value = event.target.value;
            haptics.selection();
            setSavedMessage(null);
            setErrorMessage(null);
            if (value === ENV_DEFAULT_OPTION_VALUE) {
                setChoice({ kind: 'env' });
            } else if (value === CUSTOM_OPTION_VALUE) {
                setChoice({ kind: 'custom', value: global.source === 'panel' ? global.defaultModel : '' });
            } else {
                setChoice({ kind: 'listed', model: value });
            }
        },
        [global.defaultModel, global.source, haptics]
    );

    const handleCustomInput = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setChoice({ kind: 'custom', value: event.target.value });
        setSavedMessage(null);
        setErrorMessage(null);
    }, []);

    const handlePriorityToggle = useCallback(
        (checked: boolean) => {
            haptics.selection();
            setGeminiPriority(checked);
            setSavedMessage(null);
            setErrorMessage(null);
        },
        [haptics]
    );

    const handleKeepVideosToggle = useCallback(
        (checked: boolean) => {
            haptics.selection();
            setKeepVideosInContext(checked);
            setSavedMessage(null);
            setErrorMessage(null);
        },
        [haptics]
    );

    const handleReset = useCallback(() => {
        haptics.impact('light');
        setChoice(initialChoice);
        setGeminiPriority(global.defaultGeminiPriority);
        setKeepVideosInContext(global.keepVideosInContext);
        setSavedMessage(null);
        setErrorMessage(null);
    }, [global.defaultGeminiPriority, global.keepVideosInContext, haptics, initialChoice]);

    const handleSave = useCallback(() => {
        if (!dirty || !resolvedModelTarget.valid || saveMutation.isPending) return;
        haptics.impact('medium');
        const patch: GlobalSettingsPatch = {};
        if (resolvedModelTarget.patchValue !== undefined) {
            patch.defaultModel = resolvedModelTarget.patchValue;
        }
        if (priorityChanged) {
            patch.defaultGeminiPriority = geminiPriority;
        }
        if (keepVideosChanged) {
            patch.keepVideosInContext = keepVideosInContext;
        }
        saveMutation.mutate(patch);
    }, [
        dirty,
        geminiPriority,
        haptics,
        keepVideosChanged,
        keepVideosInContext,
        priorityChanged,
        resolvedModelTarget,
        saveMutation,
    ]);

    const primaryAction = useMemo(
        () =>
            dirty
                ? {
                      text: '保存全局设置',
                      enabled: resolvedModelTarget.valid && !saveMutation.isPending,
                      loading: saveMutation.isPending,
                      tone: 'primary' as const,
                      onClick: handleSave,
                  }
                : null,
        [dirty, handleSave, resolvedModelTarget.valid, saveMutation.isPending]
    );

    const secondaryAction = useMemo(
        () =>
            dirty
                ? {
                      text: '重置修改',
                      enabled: !saveMutation.isPending,
                      tone: 'secondary' as const,
                      onClick: handleReset,
                  }
                : null,
        [dirty, handleReset, saveMutation.isPending]
    );

    useHostActionButtons(primaryAction, secondaryAction);

    const selectValue =
        choice.kind === 'env'
            ? ENV_DEFAULT_OPTION_VALUE
            : choice.kind === 'custom'
              ? CUSTOM_OPTION_VALUE
              : choice.model;

    const sourceBadgeText = global.source === 'panel' ? '面板覆盖' : '环境变量 DEFAULT_MODEL';

    return (
        <Card>
            <div className={stack}>
                <SectionHeader
                    title="全局默认配置"
                    subtitle="未单独指定模型的聊天自动跟随此处配置"
                    action={<Badge tone={global.source === 'panel' ? 'accent' : 'neutral'}>{sourceBadgeText}</Badge>}
                />

                {savedMessage !== null ? (
                    <div role="status" className={`${banner} ${bannerSuccess}`}>
                        <span>{savedMessage}</span>
                    </div>
                ) : null}

                {errorMessage !== null ? (
                    <div role="alert" className={`${banner} ${bannerDanger}`}>
                        <span>{errorMessage}</span>
                    </div>
                ) : null}

                <div className={fieldGroup}>
                    <label htmlFor="ops-global-model-select" className={fieldLabel}>
                        全局默认模型
                    </label>
                    <select
                        id="ops-global-model-select"
                        className={select}
                        value={selectValue}
                        disabled={saveMutation.isPending}
                        onChange={handleSelectChange}
                    >
                        <option value={ENV_DEFAULT_OPTION_VALUE}>
                            跟随环境变量 DEFAULT_MODEL{global.source === 'env' ? `（当前 ${global.defaultModel}）` : ''}
                        </option>
                        {models.map((modelId) => (
                            <option key={modelId} value={modelId}>
                                {modelId}
                            </option>
                        ))}
                        <option value={CUSTOM_OPTION_VALUE}>自定义模型 ID…</option>
                    </select>

                    {choice.kind === 'custom' ? (
                        <input
                            type="text"
                            aria-label="自定义模型 ID"
                            className={input}
                            value={choice.value}
                            disabled={saveMutation.isPending}
                            placeholder="例如 gemini-2.5-pro"
                            onChange={handleCustomInput}
                        />
                    ) : null}

                    {resolvedModelTarget.error !== null ? (
                        <p className={errorText}>{resolvedModelTarget.error}</p>
                    ) : null}

                    <p className={hintText}>
                        当前生效：<span className={monoText}>{global.defaultModel}</span>（{sourceBadgeText}）
                    </p>
                </div>

                <div className={fieldGroup}>
                    <Toggle
                        checked={geminiPriority}
                        disabled={saveMutation.isPending}
                        label={`全局 ${GEMINI_PRIORITY_LABEL}`}
                        description={GEMINI_PRIORITY_HELP}
                        onChange={handlePriorityToggle}
                    />
                    <p className={hintText}>{GLOBAL_GEMINI_PRIORITY_SCOPE_HINT}</p>
                    <p className={hintText}>{GEMINI_PRIORITY_APPLIES_HINT}</p>
                </div>

                <div className={fieldGroup}>
                    <Toggle
                        checked={keepVideosInContext}
                        disabled={saveMutation.isPending}
                        label="上下文保留视频"
                        description="开启时视频和圆形视频在后续轮次继续附带原文件；关闭后仅首次进入上下文的那轮附带，并要求模型在首轮描述视频内容"
                        onChange={handleKeepVideosToggle}
                    />
                    <p className={hintText}>仅作用于普通视频与圆形视频（GIF 动图和动态贴纸不受影响）。</p>
                </div>

                <div className={actionBarInline}>
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={!dirty || saveMutation.isPending}
                        onClick={handleReset}
                    >
                        重置修改
                    </Button>
                    <Button
                        variant="primary"
                        size="sm"
                        loading={saveMutation.isPending}
                        disabled={!dirty || !resolvedModelTarget.valid}
                        onClick={handleSave}
                    >
                        保存全局设置
                    </Button>
                </div>
            </div>
        </Card>
    );
};

interface GovernanceNavCard {
    readonly to: string;
    readonly title: string;
    readonly description: string;
    readonly badge: string;
}

const GOVERNANCE_CARDS: readonly GovernanceNavCard[] = [
    {
        to: '/ops/settings/model-catalog',
        title: '模型能力目录与价格刷新',
        description: '查看模型能力与代码对账表，支持 dryRun 两步预演查看全量差异后再确认应用。',
        badge: '两步预演',
    },
    {
        to: '/ops/settings/audit',
        title: '全局设置改动审计',
        description: '按游标翻页回溯全局及各聊天的模型、工具开关与配置变更历史。',
        badge: '审计日志',
    },
    {
        to: '/ops/status',
        title: '运行状态与紧急中止',
        description: '实时监控在途回复、可续传断点计数、MCP 连接状态与 Decision 4A 单点中止。',
        badge: '状态舱',
    },
    {
        to: '/ops/stats',
        title: '全站统计与按群费用排行',
        description: '查看各群 costUsd 排行并点击下钻群统计、趋势柱图与缓存命中率。',
        badge: '费用 BI',
    },
    {
        to: '/ops/tasks',
        title: '全站定时任务总览',
        description: '跨群查看待执行定时任务、配额水位并支持一键取消或下钻至群任务页。',
        badge: '调度总览',
    },
    {
        to: '/ops/shares',
        title: '全站分享监控',
        description: '跨群查看公开分享链接与浏览量，支持单条或批量撤销防外泄。',
        badge: '分享管控',
    },
    {
        to: '/ops/issues',
        title: '全站问题分诊台',
        description: '按关键词 q、严重度 severity 与状态检索并分诊模型和群成员提交的问题。',
        badge: '分诊台',
    },
];

const OpsSettingsContent = ({ me }: { readonly me: MeResponse }) => {
    const api = usePanelApi();
    const queryClient = useQueryClient();

    const globalQuery = useQuery({
        queryKey: opsQueryKeys.globalSettings(),
        queryFn: ({ signal }) => api.getGlobalSettings(signal),
    });

    const handleSaved = useCallback(
        (updated: GlobalSettingsResponse) => {
            queryClient.setQueryData(opsQueryKeys.globalSettings(), updated);
            void queryClient.invalidateQueries({ queryKey: opsQueryKeys.me() });
        },
        [queryClient]
    );

    const handleRetry = useCallback(() => {
        void globalQuery.refetch();
    }, [globalQuery]);

    return (
        <div className={stack}>
            <header className={cockpitHeader}>
                <div className={cockpitHeaderLeft}>
                    <Link to="/ops/status" className={cockpitCrumb}>
                        运维舱 › 全局治理
                    </Link>
                    <div className={cockpitTitleRow}>
                        <h1 className={cockpitTitle}>全局设置与治理</h1>
                        <span className={scopeBadgeOwner}>全局 · 仅机主</span>
                    </div>
                </div>
            </header>

            <div className={gridTwoCol}>
            {globalQuery.isPending ? (
                <Card>
                    <div className={loadingCenter}>
                        <Spinner size="sm" label="正在加载全局设置" />
                        <span>正在加载全局设置…</span>
                    </div>
                </Card>
            ) : globalQuery.isError ? (
                <Card>
                    <ErrorState
                        title="全局设置加载失败"
                        message={
                            isPanelApiError(globalQuery.error)
                                ? describeReadError(globalQuery.error)
                                : '无法加载全局设置'
                        }
                        retrying={globalQuery.isFetching}
                        onRetry={handleRetry}
                    />
                </Card>
            ) : (
                <GlobalSettingsEditor
                    key={`${globalQuery.data.source}:${globalQuery.data.defaultModel}:${String(globalQuery.data.defaultGeminiPriority)}:${String(globalQuery.data.keepVideosInContext)}`}
                    global={globalQuery.data}
                    models={me.models}
                    onSaved={handleSaved}
                />
            )}

            <Card>
                <div className={stack}>
                    <SectionHeader
                        title="运维治理子页"
                        subtitle="直达模型目录、全局审计与监控分诊"
                    />
                    <div className={stackSm}>
                        {GOVERNANCE_CARDS.map((item) => (
                            <Link key={item.to} to={item.to} className={navCardLink}>
                                <div className={stackSm}>
                                    <span className={itemTitle}>{item.title}</span>
                                    <span className={mutedText}>{item.description}</span>
                                </div>
                                <div className={stackSm}>
                                    <Badge tone="neutral">{item.badge}</Badge>
                                    <span className={chevron} aria-hidden="true">
                                        ›
                                    </span>
                                </div>
                            </Link>
                        ))}
                    </div>
                </div>
            </Card>
            </div>
        </div>
    );
};

export interface OpsSettingsPageProps {
    readonly showSubnav?: boolean;
}

/** `/ops/settings`: owner global default model, Priority PayGo, and governance hub. */
export const OpsSettingsPage = ({ showSubnav = true }: OpsSettingsPageProps = {}) => (
    <OpsOwnerGuard showSubnav={showSubnav}>
        {(me) => <OpsSettingsContent me={me} />}
    </OpsOwnerGuard>
);
