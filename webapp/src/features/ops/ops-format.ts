import { match } from 'ts-pattern';
import type {
    CatalogTraitsReconciliation,
    ChatType,
    ErrorKind,
    IssueKind,
    IssueSeverity,
    IssueSource,
    IssueStatus,
    ModelCapabilitiesView,
    ModelCapabilityModalities,
    ModelCapabilityReasoning,
    ModelCatalogEntryView,
    ModelCatalogKind,
    ModelCatalogRefreshResponse,
    ModelCatalogResponse,
    ModelModalityName,
    ModelTraitReconciliationRow,
    ModelTraitsOrigin,
    OpsDependencyProbeView,
    OpsDependencyStatus,
    PlatformLaneFingerprints,
    ReconciledTraitEntry,
    ReconciledTraitField,
    ReplyPhase,
    StatsBucket,
    StatsRangeKey,
    StatusMcpServerState,
    StatusMcpServerView,
} from '../../contracts';
import { clampNumber } from '../../shared';
import type { BadgeTone } from '../../ui';

// ---- Common formatting ----------------------------------------------------

const INTEGER_FORMAT = new Intl.NumberFormat('zh-CN');

const OPS_COMMAND_TYPE_LABELS: Readonly<Record<string, string>> = {
    chat: '日常对话',
    scheduled: '定时任务',
    picbanana: 'Banana 生图',
    picgpt: 'GPT 生图',
    picgrok: 'Grok 生图',
    pic: 'ComfyUI 生图',
    vid: 'ComfyUI 生视频',
};

export const formatOpsCommandTypeLabel = (commandType: string): string =>
    OPS_COMMAND_TYPE_LABELS[commandType] ?? commandType;

export const formatOpsCount = (value: number): string => INTEGER_FORMAT.format(Math.round(value));

export const formatOpsTokens = (value: number | null | undefined): string => {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    const abs = Math.abs(value);
    if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
    if (abs >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
    if (abs >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
    return INTEGER_FORMAT.format(Math.round(value));
};

export const formatOpsUsd = (value: number | null | undefined): string => {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    if (value === 0) return '$0.00';
    if (Math.abs(value) < 0.01) return `$${value.toFixed(4)}`;
    if (Math.abs(value) < 1) return `$${value.toFixed(3)}`;
    return `$${value.toFixed(2)}`;
};

export const formatOpsPercent = (ratio: number | null | undefined): string => {
    if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
    const pct = ratio * 100;
    if (pct === 0) return '0%';
    if (pct > 0 && pct < 0.1) return '<0.1%';
    return `${pct.toFixed(pct >= 10 ? 1 : 2)}%`;
};

export const formatOpsMs = (ms: number | null | undefined): string => {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
    if (ms < 1_000) return `${Math.round(ms)} ms`;
    return `${(ms / 1_000).toFixed(ms < 10_000 ? 2 : 1)} s`;
};

export const formatOpsElapsed = (ms: number): string => {
    const safeSeconds = Math.max(0, Math.floor(ms / 1_000));
    if (safeSeconds < 60) return `${safeSeconds} 秒`;
    const minutes = Math.floor(safeSeconds / 60);
    const seconds = safeSeconds % 60;
    if (minutes < 60) return `${minutes} 分 ${seconds} 秒`;
    const hours = Math.floor(minutes / 60);
    return `${hours} 小时 ${minutes % 60} 分`;
};

export const formatOpsUptime = (seconds: number): string => {
    const safe = Math.max(0, Math.floor(seconds));
    if (safe < 60) return `${safe} 秒`;
    const minutes = Math.floor(safe / 60);
    if (minutes < 60) return `${minutes} 分钟`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时 ${minutes % 60} 分`;
    return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
};

export const formatOpsBytes = (bytes: number | null | undefined): string => {
    if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

export const dependencyStatusBadgeInfo = (
    status: OpsDependencyStatus
): { readonly tone: BadgeTone; readonly label: string } =>
    match(status)
        .with('ok', () => ({ tone: 'success' as const, label: '正常' }))
        .with('degraded', () => ({ tone: 'warning' as const, label: '降级' }))
        .with('down', () => ({ tone: 'danger' as const, label: '异常' }))
        .with('disabled', () => ({ tone: 'neutral' as const, label: '未启用' }))
        .exhaustive();

export const formatDependencyExtra = (dep: OpsDependencyProbeView): string | null => {
    const extra = dep.extra;
    if (extra === undefined) return null;
    const parts: string[] = [];
    if (typeof extra.running === 'number' || typeof extra.pending === 'number') {
        const running = typeof extra.running === 'number' ? extra.running : 0;
        const pending = typeof extra.pending === 'number' ? extra.pending : 0;
        parts.push(`队列 ${running} 运行 / ${pending} 排队`);
    }
    if (typeof extra.indexedGroupsCount === 'number') {
        parts.push(`索引群 ${formatOpsCount(extra.indexedGroupsCount)}`);
    }
    if (typeof extra.host === 'string' && extra.host !== '') {
        parts.push(extra.host);
    }
    if (typeof extra.prefix === 'string' && extra.prefix !== '') {
        parts.push(`前缀 ${extra.prefix}`);
    }
    return parts.length > 0 ? parts.join(' · ') : null;
};

export const formatStorageQuotaPercent = (usedBytes: number, maxBytes: number): number => {
    if (!Number.isFinite(usedBytes) || !Number.isFinite(maxBytes) || maxBytes <= 0) return 0;
    return clampNumber((usedBytes / maxBytes) * 100, 0, 100);
};

export interface OpsChatIdentity {
    readonly chatId: number;
    readonly type: ChatType | null;
    readonly title: string | null;
    readonly username: string | null;
}

export const formatOpsChatLabel = (chat: OpsChatIdentity): string => {
    const title = chat.title?.trim() ?? '';
    if (title !== '') return title;
    const username = chat.username?.trim() ?? '';
    if (username !== '') return `@${username}`;
    return chat.type === 'private' ? `私聊 #${chat.chatId}` : `群聊 #${chat.chatId}`;
};

export const formatOpsChatType = (type: ChatType | null): string =>
    match(type)
        .with('private', () => '私聊')
        .with('group', () => '群组')
        .with('supergroup', () => '超级群')
        .with('channel', () => '频道')
        .with(null, () => '聊天')
        .exhaustive();

// ---- Platform & Status labels ---------------------------------------------

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
    gemini: 'Gemini',
    openai: 'OpenAI',
    anthropic: 'Claude',
    grok: 'Grok',
    xai: 'xAI',
    deepseek: 'DeepSeek',
    other: '其他',
};

export const formatPlatformLabel = (platform: string): string => PLATFORM_LABELS[platform.toLowerCase()] ?? platform;

export const formatReplyPhaseLabel = (phase: ReplyPhase): string =>
    match(phase)
        .with('preparing', () => '准备上下文')
        .with('waiting', () => '等待首字')
        .with('streaming', () => '流式生成')
        .exhaustive();

export const replyPhaseTone = (phase: ReplyPhase): BadgeTone =>
    match(phase)
        .with('preparing', (): BadgeTone => 'neutral')
        .with('waiting', (): BadgeTone => 'warning')
        .with('streaming', (): BadgeTone => 'accent')
        .exhaustive();

export const formatErrorKindLabel = (kind: ErrorKind | null): string =>
    match(kind)
        .with('rate_limit', () => '触发限流')
        .with('timeout', () => '请求超时')
        .with('network', () => '网络异常')
        .with('upstream', () => '上游异常')
        .with('content_filter', () => '安全过滤')
        .with('pre_request', () => '请求准备失败')
        .with('other', () => '其他错误')
        .with(null, () => '未分类')
        .exhaustive();

export const resolveMcpState = (server: StatusMcpServerView): StatusMcpServerState => server.state ?? 'connected';

export const mcpStateBadgeInfo = (server: StatusMcpServerView): { readonly tone: BadgeTone; readonly label: string } =>
    match(resolveMcpState(server))
        .with('connected', () => ({ tone: 'success' as const, label: '在线' }))
        .with('connecting', () => ({ tone: 'accent' as const, label: '重连中' }))
        .with('degraded', () => {
            const failures = server.consecutiveFailures ?? 0;
            return {
                tone: 'warning' as const,
                label: failures > 0 ? `异常（失败 ${failures} 次）` : '异常',
            };
        })
        .exhaustive();

// ---- Stats range & chart tooltip placement --------------------------------

export interface StatsRangeOption {
    readonly key: StatsRangeKey;
    readonly label: string;
}

export const STATS_RANGE_OPTIONS: readonly StatsRangeOption[] = [
    { key: '24h', label: '24 小时' },
    { key: '7d', label: '7 天' },
    { key: '30d', label: '30 天' },
    { key: '90d', label: '90 天' },
    { key: 'all', label: '全部' },
];

export const parseStatsRangeKey = (raw: string | null | undefined): StatsRangeKey => {
    if (raw === '24h' || raw === '7d' || raw === '30d' || raw === '90d' || raw === 'all') {
        return raw;
    }
    return '7d';
};

export const formatStatsBucketLabel = (bucket: string, unit: StatsBucket): string => {
    // Hourly buckets look like "2026-12-08 14:00" or ISO; day buckets like "2026-12-08"
    if (unit === 'hour') {
        const hourMatch = /(\d{2}):(\d{2})/.exec(bucket);
        if (hourMatch !== null) return `${hourMatch[1]}:${hourMatch[2]}`;
    }
    const dayMatch = /\d{4}-(\d{2})-(\d{2})/.exec(bucket);
    if (dayMatch !== null) return `${dayMatch[1]}/${dayMatch[2]}`;
    return bucket;
};

export interface ChartTooltipPlacement {
    readonly align: 'start' | 'center' | 'end';
    /** Percentage [0..100] used only when align === 'center'. */
    readonly leftPercent: number;
}

/**
 * Computes an edge-safe tooltip anchor for bar charts so first and last columns
 * never overflow or clip outside the chart card container (even on 375px viewports).
 */
export const resolveChartTooltipPlacement = (index: number, count: number): ChartTooltipPlacement => {
    const safeCount = Math.max(1, count);
    const clampedIndex = clampNumber(index, 0, safeCount - 1);
    const ratio = (clampedIndex + 0.5) / safeCount;

    if (clampedIndex === 0 || ratio <= 0.18) {
        return { align: 'start', leftPercent: 0 };
    }
    if (clampedIndex === safeCount - 1 || ratio >= 0.82) {
        return { align: 'end', leftPercent: 100 };
    }
    return {
        align: 'center',
        leftPercent: clampNumber(ratio * 100, 18, 82),
    };
};

// ---- Issues labels --------------------------------------------------------

export const ISSUE_STATUS_LABELS: Readonly<Record<IssueStatus, string>> = {
    open: '待处理',
    triaged: '已分类',
    fixed: '已修复',
    wontfix: '不修复',
    duplicate: '重复',
};

export const ISSUE_KIND_LABELS: Readonly<Record<IssueKind, string>> = {
    bug: '缺陷',
    improvement: '改进',
    feature: '需求',
};

export const ISSUE_SEVERITY_LABELS: Readonly<Record<IssueSeverity, string>> = {
    high: '高',
    medium: '中',
    low: '低',
};

export const ISSUE_SOURCE_LABELS: Readonly<Record<IssueSource, string>> = {
    model: '模型上报',
    user: '成员反馈',
};

export const formatIssueStatusLabel = (status: string): string =>
    status === 'open' || status === 'triaged' || status === 'fixed' || status === 'wontfix' || status === 'duplicate'
        ? ISSUE_STATUS_LABELS[status]
        : status;

export const issueStatusTone = (status: string): BadgeTone =>
    match(status)
        .with('open', (): BadgeTone => 'warning')
        .with('triaged', (): BadgeTone => 'accent')
        .with('fixed', (): BadgeTone => 'success')
        .with('wontfix', 'duplicate', (): BadgeTone => 'neutral')
        .otherwise((): BadgeTone => 'neutral');

export const formatIssueKindLabel = (kind: string): string =>
    kind === 'bug' || kind === 'improvement' || kind === 'feature' ? ISSUE_KIND_LABELS[kind] : kind;

export const formatIssueSeverityLabel = (severity: string | null): string => {
    if (severity === null || severity === '') return '未分级';
    if (severity === 'high' || severity === 'medium' || severity === 'low') {
        return ISSUE_SEVERITY_LABELS[severity];
    }
    return severity;
};

export const issueSeverityTone = (severity: string | null): BadgeTone =>
    match(severity)
        .with('high', (): BadgeTone => 'danger')
        .with('medium', (): BadgeTone => 'warning')
        .with('low', (): BadgeTone => 'accent')
        .otherwise((): BadgeTone => 'neutral');

export const formatIssueSourceLabel = (source: IssueSource): string => ISSUE_SOURCE_LABELS[source];

// ---- Model catalog formatting ---------------------------------------------

const MODEL_SOURCE_LABELS: Readonly<Record<string, string>> = {
    code: '代码 seed',
    'models-dev': 'models.dev',
    manual: '人工',
    official: '官方文档',
    probe: 'probe',
    traffic: '线上流量',
};

const MODEL_TRAITS_ORIGIN_LABELS: Readonly<Record<ModelTraitsOrigin, string>> = {
    catalog: '目录数据',
    seed: '代码 seed',
    code: '代码兜底',
};

const MODEL_KIND_LABELS: Readonly<Record<ModelCatalogKind, string>> = {
    chat: '文本',
    image: '图像',
};

const MODEL_MODALITY_LABELS: Readonly<Record<ModelModalityName, string>> = {
    text: '文本',
    image: '图片',
    audio: '音频',
    video: '视频',
    pdf: 'PDF',
};

const EFFORT_LABELS: Readonly<Record<string, string>> = {
    off: '关',
    none: '关',
    minimal: '极低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最高',
    default: '默认',
};

const PROVENANCE_FIELD_LABELS: Readonly<Record<string, string>> = {
    kind: '类型',
    vision: '图片输入',
    imageOutput: '图片输出',
    tools: '工具调用',
    contextTokens: '上下文上限',
    outputTokens: '输出上限',
    'modalities.input': '输入模态',
    'modalities.output': '输出模态',
    'reasoning.supported': '思考能力',
    'reasoning.toggle': '思考开关',
    'reasoning.efforts': '思考档位',
    'reasoning.defaultEffort': '默认档位',
    'reasoning.defaultEnabled': '默认思考',
    apis: '可用 API',
    toolsMixing: '工具混用',
    'nativeTools.imageSearchGrounding': '图像搜索',
};

const RECONCILED_FIELD_LABELS: Readonly<Record<ReconciledTraitField, string>> = {
    imageOutput: '图片输出',
    imageInput: '图片输入',
    mediaInput: '音视频输入',
    clientTools: '客户端工具',
    geminiToolsMixing: 'Gemini 工具混用',
    imageSearchGrounding: '图像搜索 Grounding',
    xhighThinking: '支持 xhigh 思考',
    outputTokens: '输出上限',
};

export const modelSourceLabelOf = (source: string): string => MODEL_SOURCE_LABELS[source] ?? source;
export const modelTraitsOriginLabelOf = (origin: ModelTraitsOrigin): string => MODEL_TRAITS_ORIGIN_LABELS[origin];
export const modelKindLabelOf = (kind: ModelCatalogKind): string => MODEL_KIND_LABELS[kind];
export const effortLabelOf = (effort: string): string => EFFORT_LABELS[effort] ?? effort;

const effortsTextOf = (efforts: readonly string[] | undefined): string => {
    if (efforts === undefined) return '未知';
    if (efforts.length === 0) return '无分档';
    return efforts.map((effort) => effortLabelOf(effort)).join('/');
};

const defaultReasoningTextOf = (reasoning: ModelCapabilityReasoning | undefined): string => {
    if (reasoning === undefined) return '未知';
    if (reasoning.defaultEffort !== undefined && reasoning.defaultEffort !== null) {
        return effortLabelOf(reasoning.defaultEffort);
    }
    if (reasoning.toggle === true) {
        if (reasoning.defaultEnabled === true) return '思考开';
        if (reasoning.defaultEnabled === false) return '思考关';
        return '由模型决定';
    }
    return '未知';
};

const toggleReasoningTextOf = (reasoning: ModelCapabilityReasoning | undefined): string => {
    if (reasoning === undefined) return '未知';
    if (!reasoning.supported) return '不支持思考';
    if (reasoning.toggle === true) return '可开关';
    if (reasoning.toggle === false) return '仅支持开启';
    return '未知';
};

const modalityListTextOf = (
    modalities: ModelCapabilityModalities | undefined,
    direction: 'input' | 'output'
): string => {
    const values = modalities?.[direction];
    if (values === undefined) return '未知';
    if (values.length === 0) return '无';
    return values.map((value) => MODEL_MODALITY_LABELS[value] ?? value).join('、');
};

const apisTextOf = (apis: ModelCapabilitiesView['apis']): string => {
    if (apis === undefined) return '未知';
    const names = Object.keys(apis);
    return names.length === 0 ? '无' : names.join('、');
};

const laneFingerprintsTextOf = (fingerprints: PlatformLaneFingerprints | undefined): string | null => {
    if (fingerprints === undefined) return null;
    const entries = Object.entries(fingerprints).filter(
        (pair): pair is [string, string] => typeof pair[1] === 'string' && pair[1] !== ''
    );
    if (entries.length === 0) return null;
    return entries.map(([platform, lane]) => `${formatPlatformLabel(platform)} ${lane}`).join(' · ');
};

export interface OpsCapabilityFact {
    readonly label: string;
    readonly value: string;
}

const formatTierPriceSummary = (tier: {
    readonly inputPerM: number;
    readonly cachedInputPerM: number;
    readonly outputPerM: number;
    readonly perImageUsd?: number | null;
    readonly isManualOverride: boolean;
}): string => {
    const suffix = tier.isManualOverride ? ' · 手工覆写' : '';
    if (tier.perImageUsd !== undefined && tier.perImageUsd !== null && tier.inputPerM === 0 && tier.outputPerM === 0) {
        return `$${tier.perImageUsd}/张${suffix}`;
    }
    const base = `$${tier.inputPerM} / $${tier.cachedInputPerM} / $${tier.outputPerM} per M`;
    const perImg =
        tier.perImageUsd !== undefined && tier.perImageUsd !== null ? ` · $${tier.perImageUsd}/张` : '';
    return `${base}${perImg}${suffix}`;
};

export const capabilityFactsOf = (entry: ModelCatalogEntryView): readonly OpsCapabilityFact[] => {
    const { capabilities } = entry;
    const lanes = laneFingerprintsTextOf(capabilities.laneFingerprints);
    const standardPrice = entry.pricing?.standard ?? null;
    const priorityPrice = entry.pricing?.priority ?? null;
    return [
        { label: '类型', value: modelKindLabelOf(capabilities.kind) },
        ...(standardPrice === null
            ? []
            : [{ label: '当前标准价', value: formatTierPriceSummary(standardPrice) }]),
        ...(priorityPrice === null
            ? []
            : [{ label: '当前优先价', value: formatTierPriceSummary(priorityPrice) }]),
        { label: '思考档位', value: effortsTextOf(capabilities.reasoning?.efforts) },
        { label: '默认档位', value: defaultReasoningTextOf(capabilities.reasoning) },
        { label: '思考开关', value: toggleReasoningTextOf(capabilities.reasoning) },
        { label: '图片输入', value: capabilities.vision ? '支持' : '不支持' },
        { label: '上下文上限', value: formatOpsTokens(capabilities.contextTokens) },
        { label: '输出上限', value: formatOpsTokens(capabilities.outputTokens) },
        { label: '输入模态', value: modalityListTextOf(capabilities.modalities, 'input') },
        { label: '输出模态', value: modalityListTextOf(capabilities.modalities, 'output') },
        { label: '可用 API', value: apisTextOf(capabilities.apis) },
        ...(lanes === null ? [] : [{ label: '通道指纹', value: lanes }]),
        { label: '运行时来源', value: modelTraitsOriginLabelOf(entry.traitsOrigin) },
    ];
};

export interface OpsFieldProvenanceFact {
    readonly field: string;
    readonly label: string;
    readonly summary: string;
}

const formatProvenanceEntry = (source: string, checkedOn?: string, lane?: string): string => {
    const parts = [modelSourceLabelOf(source)];
    if (checkedOn !== undefined && checkedOn !== '') parts.push(checkedOn);
    if (lane !== undefined && lane !== '') parts.push(`通道 ${lane}`);
    return parts.join(' · ');
};

export const fieldProvenanceFactsOf = (entry: ModelCatalogEntryView): readonly OpsFieldProvenanceFact[] => {
    const { capabilities } = entry;
    const map = capabilities.provenance;
    if (map !== undefined) {
        const facts: OpsFieldProvenanceFact[] = [];
        for (const [field, prov] of Object.entries(map)) {
            if (prov === undefined) continue;
            facts.push({
                field,
                label: PROVENANCE_FIELD_LABELS[field] ?? field,
                summary: formatProvenanceEntry(prov.source, prov.checkedOn, prov.lane),
            });
        }
        if (facts.length > 0) return facts;
    }
    const facts: OpsFieldProvenanceFact[] = [
        {
            field: 'row',
            label: '基础能力',
            summary: formatProvenanceEntry(capabilities.source ?? entry.source, capabilities.checkedOn ?? entry.checkedOn),
        },
    ];
    if (capabilities.reasoning?.source !== undefined) {
        facts.push({
            field: 'reasoning',
            label: '思考能力',
            summary: formatProvenanceEntry(capabilities.reasoning.source, capabilities.reasoning.checkedOn),
        });
    }
    return facts;
};

const hasProbeOrTraffic = (capabilities: ModelCapabilitiesView, source: 'probe' | 'traffic'): boolean => {
    if (capabilities.reasoning?.source === source || capabilities.source === source) return true;
    if (capabilities.provenance === undefined) return false;
    return Object.values(capabilities.provenance).some((entry) => entry?.source === source);
};

export const modelCatalogBadgesOf = (entry: ModelCatalogEntryView): readonly string[] => {
    const badges: string[] = [modelKindLabelOf(entry.capabilities.kind)];
    if (!entry.enabled) badges.push('参考行');
    if (entry.capabilities.imageOutput) badges.push('可出图');
    if (entry.pricing?.standard?.isManualOverride === true || entry.pricing?.priority?.isManualOverride === true) {
        badges.push('手工价');
    }
    if (hasProbeOrTraffic(entry.capabilities, 'probe')) badges.push('probe 实测');
    if (hasProbeOrTraffic(entry.capabilities, 'traffic')) badges.push('线上流量修正');
    return badges;
};

export const modelCatalogMetaTextOf = (
    response: Pick<ModelCatalogResponse, 'catalogVersion' | 'models'>
): string => {
    const menuCount = response.models.filter((entry) => entry.enabled).length;
    const referenceCount = response.models.length - menuCount;
    const countText =
        referenceCount > 0
            ? `菜单 ${formatOpsCount(menuCount)} + 参考行 ${formatOpsCount(referenceCount)} 个模型`
            : `${formatOpsCount(response.models.length)} 个模型`;
    return `目录 ${response.catalogVersion} · ${countText}`;
};

export const refreshResultSummaryOf = (result: ModelCatalogRefreshResponse): string => {
    if (result.outcome === 'busy') return '刷新正在进行中，请稍候';
    if (result.outcome === 'failed') return `刷新失败：${result.errors[0] ?? '未知错误'}`;
    const prefix = result.dryRun ? '预演完成（尚未写入）' : '已应用变更';
    const prices = result.dryRun ? result.priceChanges.length : result.pricesApplied;
    const capabilities = result.dryRun ? result.capabilityChanges.length : result.capabilitiesApplied;
    const parts: string[] = [];
    if (prices === 0 && capabilities === 0) {
        parts.push('价格与能力均无变更');
    } else {
        if (prices > 0) parts.push(`${result.dryRun ? '待更新' : '已更新'}价格 ${formatOpsCount(prices)} 条`);
        if (capabilities > 0) {
            parts.push(`${result.dryRun ? '待更新' : '已更新'}能力 ${formatOpsCount(capabilities)} 个模型`);
        }
    }
    if (result.warnings.length > 0) parts.push(`警告 ${formatOpsCount(result.warnings.length)} 条`);
    if (result.errors.length > 0) parts.push(`上游错误 ${formatOpsCount(result.errors.length)} 条`);
    return `${prefix}：${parts.join('，')}`;
};

const traitValueTextOf = (value: boolean | number | null): string => {
    if (value === null) return '未断言';
    if (typeof value === 'boolean') return value ? '是' : '否';
    return formatOpsTokens(value);
};

export const reconciliationSummaryTextOf = (reconciliation: CatalogTraitsReconciliation): string => {
    if (reconciliation.totalDiffs === 0) {
        return `对账表（${reconciliation.catalogVersion}）：${formatOpsCount(reconciliation.rows.length)} 个模型目录与代码完全一致（0 项差异）`;
    }
    const diffModels = reconciliation.rows.filter((row) => row.diffCount > 0).length;
    return `对账表（${reconciliation.catalogVersion}）：${formatOpsCount(diffModels)} / ${formatOpsCount(
        reconciliation.rows.length
    )} 个模型共 ${formatOpsCount(reconciliation.totalDiffs)} 项差异`;
};

export interface OpsReconciliationDiffFact {
    readonly field: ReconciledTraitField;
    readonly label: string;
    readonly detail: string;
}

const formatTraitOrigin = (origin: ReconciledTraitEntry['origin']): string =>
    origin === 'data' ? '目录生效' : '代码生效';

export const modelReconciliationFactsOf = (row: ModelTraitReconciliationRow): readonly OpsReconciliationDiffFact[] =>
    row.entries
        .filter((entry) => entry.differs)
        .map((entry) => ({
            field: entry.field,
            label: RECONCILED_FIELD_LABELS[entry.field] ?? entry.field,
            detail: `目录 ${traitValueTextOf(entry.data)} · 代码 ${traitValueTextOf(entry.code)} → ${formatTraitOrigin(
                entry.origin
            )}（${traitValueTextOf(entry.runtime)}）`,
        }));
