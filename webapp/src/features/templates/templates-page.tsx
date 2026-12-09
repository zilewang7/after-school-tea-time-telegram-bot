import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { describeReadError, describeWriteError, isPanelApiError } from '../../api';
import type { PromptTemplateDetail, PromptTemplateSummary, PromptTemplateVisibility } from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Button, Card, EmptyState, ErrorState, ScopeBadge, SectionHeader, Spinner } from '../../ui';
import { TemplateEditor } from './template-editor';
import { TemplateRow } from './template-row';
import {
    filterPromptTemplates,
    promptTemplateDeleteMessage,
    summarizeTemplates,
    type TemplateCategoryFilter,
    type TemplateEnabledFilter,
} from './template-rules';
import {
    chip,
    chipActive,
    chipRow,
    errorBanner,
    headerActions,
    hint,
    input,
    list,
    loadingBox,
    page,
    policyPrefix,
    rulesBody,
    rulesDetails,
    rulesSummary,
    searchRow,
    segmentButton,
    segmentButtonActive,
    segmentedRow,
    stack,
    statCard,
    statLabel,
    statValue,
    summaryGrid,
    workspaceGrid,
    workspaceGridWithEditor,
} from './templates.module.css';

type EditorState =
    | { readonly kind: 'closed' }
    | { readonly kind: 'create' }
    | { readonly kind: 'edit'; readonly templateId: number };

const CATEGORY_FILTERS: readonly { readonly value: TemplateCategoryFilter; readonly label: string }[] = [
    { value: 'all', label: '全部' },
    { value: 'mine', label: '我的' },
    { value: 'policy', label: 'policy: 策略' },
];

const VISIBILITY_FILTERS: readonly { readonly value: PromptTemplateVisibility | 'all'; readonly label: string }[] = [
    { value: 'all', label: '全部可见性' },
    { value: 'global', label: '全局可见' },
    { value: 'group', label: '同群可见' },
    { value: 'private', label: '完全隐藏' },
];

const ENABLED_FILTERS: readonly { readonly value: TemplateEnabledFilter; readonly label: string }[] = [
    { value: 'all', label: '全部状态' },
    { value: 'enabled', label: '已启用' },
    { value: 'disabled', label: '已停用' },
];

/**
 * `/templates`: prompt templates management with collapsed-by-default rules explanation,
 * summary metrics, `policy:` `/jb` policy highlighting, filters, and Fail-Closed delete confirmation.
 */
export const TemplatesPage = () => {
    const host = useHost();
    const api = usePanelApi();
    const queryClient = useQueryClient();

    const [query, setQuery] = useState('');
    const [categoryFilter, setCategoryFilter] = useState<TemplateCategoryFilter>('all');
    const [visibility, setVisibility] = useState<PromptTemplateVisibility | 'all'>('all');
    const [enabledFilter, setEnabledFilter] = useState<TemplateEnabledFilter>('all');
    const [editor, setEditor] = useState<EditorState>({ kind: 'closed' });
    const [pendingId, setPendingId] = useState<number | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const templatesQuery = useQuery({
        queryKey: panelQueryKeys.promptTemplates(),
        queryFn: ({ signal }) => api.getPromptTemplates(signal),
    });

    const toggleMutation = useMutation({
        mutationFn: ({ id, enabled }: { readonly id: number; readonly enabled: boolean }) =>
            api.patchPromptTemplate(id, { enabled }),
        onMutate: ({ id }) => {
            setActionError(null);
            setPendingId(id);
        },
        onSuccess: (res) => {
            host.ui.haptic.selection();
            queryClient.setQueryData(
                panelQueryKeys.promptTemplates(),
                (prev: { templates: PromptTemplateSummary[] } | undefined) => {
                    if (prev === undefined) return prev;
                    return {
                        templates: prev.templates.map((row) =>
                            row.id === res.template.id ? { ...row, enabled: res.template.enabled } : row
                        ),
                    };
                }
            );
            void queryClient.invalidateQueries({ queryKey: panelQueryKeys.promptTemplateDetail(res.template.id) });
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setActionError(isPanelApiError(error) ? describeWriteError(error).message : '更新模板状态失败');
        },
        onSettled: () => {
            setPendingId(null);
        },
    });

    const deleteMutation = useMutation({
        mutationFn: (id: number) => api.deletePromptTemplate(id),
        onMutate: (id) => {
            setActionError(null);
            setPendingId(id);
        },
        onSuccess: (_res, deletedId) => {
            host.ui.haptic.notify('success');
            if (editor.kind === 'edit' && editor.templateId === deletedId) {
                setEditor({ kind: 'closed' });
            }
            void queryClient.invalidateQueries({ queryKey: panelQueryKeys.promptTemplates() });
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setActionError(isPanelApiError(error) ? describeWriteError(error).message : '删除模板失败');
        },
        onSettled: () => {
            setPendingId(null);
        },
    });

    const handleQueryChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setQuery(event.target.value);
    }, []);

    const handleCreate = useCallback(() => {
        setActionError(null);
        setEditor({ kind: 'create' });
    }, []);

    const handleEdit = useCallback((templateId: number) => {
        setActionError(null);
        setEditor({ kind: 'edit', templateId });
    }, []);

    const handleCancelEditor = useCallback(() => {
        setEditor({ kind: 'closed' });
    }, []);

    const handleSavedEditor = useCallback(
        (saved: PromptTemplateDetail) => {
            setEditor({ kind: 'closed' });
            void queryClient.invalidateQueries({ queryKey: panelQueryKeys.promptTemplates() });
            void queryClient.invalidateQueries({ queryKey: panelQueryKeys.promptTemplateDetail(saved.id) });
        },
        [queryClient]
    );

    const handleToggleEnabled = useCallback(
        (template: PromptTemplateSummary, nextEnabled: boolean) => {
            toggleMutation.mutate({ id: template.id, enabled: nextEnabled });
        },
        [toggleMutation]
    );

    const handleDelete = useCallback(
        (template: PromptTemplateSummary) => {
            void host.ui
                .confirm({
                    level: 'L2',
                    intent: 'destructive',
                    title: `删除模板「${template.name}」`,
                    message: promptTemplateDeleteMessage(template),
                    confirmLabel: '删除模板',
                    cancelLabel: '取消',
                })
                .then((result) => {
                    if (!result.confirmed) return;
                    deleteMutation.mutate(template.id);
                });
        },
        [deleteMutation, host]
    );

    const handleRetry = useCallback(() => {
        void templatesQuery.refetch();
    }, [templatesQuery]);

    const handleResetFilters = useCallback(() => {
        setQuery('');
        setCategoryFilter('all');
        setVisibility('all');
        setEnabledFilter('all');
    }, []);

    const templates = useMemo(() => templatesQuery.data?.templates ?? [], [templatesQuery.data?.templates]);
    const stats = useMemo(() => summarizeTemplates(templates), [templates]);
    const currentUserId = meQuery.data?.user.id ?? null;
    const filteredTemplates = useMemo(
        () =>
            filterPromptTemplates(templates, {
                query,
                visibility,
                enabledFilter,
                categoryFilter,
                currentUserId,
            }),
        [templates, query, visibility, enabledFilter, categoryFilter, currentUserId]
    );
    const isOwner = meQuery.data?.isOwner === true;
    const availableModels = useMemo(() => meQuery.data?.models ?? [], [meQuery.data?.models]);
    const isEditorOpen = editor.kind !== 'closed';

    return (
        <div className={page} data-testid="templates-page">
            <SectionHeader
                title="提示词模板"
                subtitle="在群设置中手动勾选或按模型规则自动加载；policy: 前缀模板用于 /jb 树级策略"
                action={
                    <div className={headerActions}>
                        <ScopeBadge scope="personal" label="个人资产" />
                        <Button variant="primary" size="sm" onClick={handleCreate}>
                            新建模板
                        </Button>
                    </div>
                }
            />

            {/* Rules explanation collapsed by default */}
            <details className={rulesDetails} data-testid="templates-rules-details">
                <summary className={rulesSummary}>
                    <span>可见性、自动加载与 /jb 策略说明</span>
                    <span className={hint}>点击展开</span>
                </summary>
                <div className={rulesBody}>
                    <p className={hint}>
                        模板可在会话设置里手动启用（每群最多 10 个），或在该会话开启「按模型匹配自动加载」后按加载规则自动生效；未设置加载规则的模板只能手动启用。
                    </p>
                    <p className={hint}>
                        名称以 <span className={policyPrefix}>policy:</span> 开头的模板是{' '}
                        <span className={policyPrefix}>/jb</span> 树级策略（7 天滑动 TTL），不参与按模型自动加载。
                    </p>
                    <p className={hint}>
                        「全局可见」所有面板用户都能看到并启用；「同群可见」仅对与创建者同群的面板用户可见；「完全隐藏」只有自己可见且只能在私聊里启用。
                        {isOwner ? ' 机主可查看和管理全部模板。' : ''}
                    </p>
                </div>
            </details>

            <div className={summaryGrid} aria-label="模板汇总统计">
                <div className={statCard}>
                    <span className={statLabel}>模板总数</span>
                    <span className={statValue}>{stats.total}</span>
                </div>
                <div className={statCard}>
                    <span className={statLabel}>已启用</span>
                    <span className={statValue}>{stats.enabled}</span>
                </div>
                <div className={statCard}>
                    <span className={statLabel}>含自动规则</span>
                    <span className={statValue}>{stats.withAutoRules}</span>
                </div>
                <div className={statCard}>
                    <span className={statLabel}>会话启用次数</span>
                    <span className={statValue}>{stats.totalChatRefs}</span>
                </div>
            </div>

            {actionError !== null ? (
                <p role="alert" className={errorBanner}>
                    {actionError}
                </p>
            ) : null}

            <div className={joinClassNames(workspaceGrid, isEditorOpen && workspaceGridWithEditor)}>
                <div className={stack}>
                    <Card padding="sm">
                        <div className={stack}>
                            <div className={segmentedRow} role="group" aria-label="模板分类">
                                {CATEGORY_FILTERS.map((item) => (
                                    <button
                                        key={item.value}
                                        type="button"
                                        aria-pressed={categoryFilter === item.value}
                                        className={joinClassNames(
                                            segmentButton,
                                            categoryFilter === item.value && segmentButtonActive
                                        )}
                                        onClick={() => {
                                            host.ui.haptic.selection();
                                            setCategoryFilter(item.value);
                                        }}
                                    >
                                        {item.label}
                                    </button>
                                ))}
                            </div>

                            <div className={searchRow}>
                                <input
                                    type="search"
                                    className={input}
                                    value={query}
                                    placeholder="搜索模板名称、内容摘要、模型规则或创建者"
                                    aria-label="搜索提示词模板"
                                    onChange={handleQueryChange}
                                />
                                {query !== '' ? (
                                    <Button variant="ghost" size="sm" onClick={() => setQuery('')}>
                                        清空
                                    </Button>
                                ) : null}
                            </div>

                            <div className={chipRow} role="group" aria-label="按可见性筛选">
                                {VISIBILITY_FILTERS.map((item) => (
                                    <button
                                        key={item.value}
                                        type="button"
                                        aria-pressed={visibility === item.value}
                                        className={joinClassNames(chip, visibility === item.value && chipActive)}
                                        onClick={() => {
                                            host.ui.haptic.selection();
                                            setVisibility(item.value);
                                        }}
                                    >
                                        {item.label}
                                    </button>
                                ))}
                            </div>

                            <div className={chipRow} role="group" aria-label="按启用状态筛选">
                                {ENABLED_FILTERS.map((item) => (
                                    <button
                                        key={item.value}
                                        type="button"
                                        aria-pressed={enabledFilter === item.value}
                                        className={joinClassNames(chip, enabledFilter === item.value && chipActive)}
                                        onClick={() => {
                                            host.ui.haptic.selection();
                                            setEnabledFilter(item.value);
                                        }}
                                    >
                                        {item.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    </Card>

                    {templatesQuery.isPending ? (
                        <div className={loadingBox}>
                            <Spinner size="sm" label="正在加载模板列表" />
                            <span>正在加载模板列表…</span>
                        </div>
                    ) : templatesQuery.isError ? (
                        <ErrorState
                            title="无法加载提示词模板"
                            message={
                                isPanelApiError(templatesQuery.error)
                                    ? describeReadError(templatesQuery.error)
                                    : '加载模板失败'
                            }
                            onRetry={handleRetry}
                        />
                    ) : templates.length === 0 ? (
                        <Card>
                            <EmptyState
                                title="还没有提示词模板"
                                description="新建一个模板后，可在任意聊天设置中手动启用或按模型自动加载。"
                                action={
                                    <Button variant="primary" size="sm" onClick={handleCreate}>
                                        新建模板
                                    </Button>
                                }
                            />
                        </Card>
                    ) : filteredTemplates.length === 0 ? (
                        <Card>
                            <EmptyState
                                title="没有匹配的模板"
                                description="请尝试调整搜索词或筛选条件。"
                                action={
                                    <Button variant="secondary" size="sm" onClick={handleResetFilters}>
                                        重置筛选
                                    </Button>
                                }
                            />
                        </Card>
                    ) : (
                        <ul className={list}>
                            {filteredTemplates.map((template) => (
                                <TemplateRow
                                    key={template.id}
                                    template={template}
                                    selected={editor.kind === 'edit' && editor.templateId === template.id}
                                    pending={pendingId === template.id}
                                    showCreator={isOwner}
                                    onToggleEnabled={handleToggleEnabled}
                                    onEdit={handleEdit}
                                    onDelete={handleDelete}
                                />
                            ))}
                        </ul>
                    )}
                </div>

                {isEditorOpen ? (
                    <TemplateEditor
                        templateId={editor.kind === 'create' ? null : editor.templateId}
                        availableModels={availableModels}
                        onSaved={handleSavedEditor}
                        onCancel={handleCancelEditor}
                    />
                ) : null}
            </div>
        </div>
    );
};
