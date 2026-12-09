import { useMemo } from 'react';
import type { StudioGenerationItemView } from '../../contracts';
import { formatDateTime, joinClassNames } from '../../shared';
import { jobStatusLabel } from './studio-format';
import { recipeKey, recipeList, recipeMono, recipeRow, recipeValue } from './studio-gallery.module.css';

const OPTION_LABELS: Readonly<Record<string, string>> = {
    seed: 'Seed',
    steps: '步数',
    cfg: 'CFG',
    batchSize: '张数',
    megapixels: '像素量',
    width: '宽',
    height: '高',
    samplerName: '采样器',
    scheduler: '调度器',
    aspectMode: '构图',
    mode: '条件模式',
    shots: '分镜数',
    raw: '直写 H3',
    durationSeconds: '时长（秒）',
    loraStrength: 'LoRA 强度',
    refImageSize: '参考图尺寸',
    lowVram: '低显存',
    aspectRatio: '宽高比',
};

interface RecipeRow {
    readonly key: string;
    readonly label: string;
    readonly value: string;
    readonly mono: boolean;
}

const formatOptionValue = (value: number | string | boolean): string => {
    if (typeof value === 'boolean') return value ? '是' : '否';
    return String(value);
};

const buildRecipeRows = (item: StudioGenerationItemView): readonly RecipeRow[] => {
    const rows: RecipeRow[] = [
        { key: 'prompt', label: item.kind === 'video' ? '创意简述' : '提示词', value: item.prompt, mono: false },
    ];
    if (item.expandedPrompt !== null && item.expandedPrompt !== '') {
        rows.push({ key: 'expanded', label: '扩写 / 分镜', value: item.expandedPrompt, mono: false });
    }
    if (item.negativePrompt !== null && item.negativePrompt !== '') {
        rows.push({ key: 'negative', label: '负面提示词', value: item.negativePrompt, mono: false });
    }
    if (item.negativePromptOverride === true || item.replaceNegative === true) {
        rows.push({ key: 'negative-override', label: '替换默认负面词', value: '是（-!:）', mono: false });
    }
    if (item.referenceMessages !== undefined && item.referenceMessages.length > 0) {
        rows.push({
            key: 'references',
            label: '参考消息',
            value: item.referenceMessages.map((ref) => `#${ref.messageId}`).join('、'),
            mono: true,
        });
    }
    rows.push({ key: 'workflow', label: '工作流', value: `${item.workflowName}（${item.workflowId}）`, mono: false });
    rows.push({ key: 'engine', label: '引擎', value: item.engine ?? 'comfy', mono: true });
    for (const [optionKey, optionValue] of Object.entries(item.options)) {
        rows.push({
            key: `option-${optionKey}`,
            label: OPTION_LABELS[optionKey] ?? optionKey,
            value: formatOptionValue(optionValue),
            mono: true,
        });
    }
    rows.push({ key: 'creator', label: '作者', value: item.creatorName, mono: false });
    rows.push({ key: 'status', label: '状态', value: jobStatusLabel(item.status), mono: false });
    rows.push({ key: 'created', label: '创建时间', value: formatDateTime(item.createdAt), mono: false });
    rows.push({
        key: 'delivery',
        label: '发送到群',
        value: item.sentMessageId === null ? '未发送（仅画廊）' : `#${item.sentMessageId}`,
        mono: item.sentMessageId !== null,
    });
    if (item.errorMessage !== null) {
        rows.push({ key: 'error', label: '错误', value: item.errorMessage, mono: false });
    }
    return rows;
};

/** Full generation recipe shown in the gallery detail sheet. */
export const StudioRecipeList = ({ item }: { readonly item: StudioGenerationItemView }) => {
    const rows = useMemo(() => buildRecipeRows(item), [item]);
    return (
        <dl className={recipeList}>
            {rows.map((row) => (
                <div key={row.key} className={recipeRow}>
                    <dt className={recipeKey}>{row.label}</dt>
                    <dd className={joinClassNames(recipeValue, row.mono && recipeMono)}>{row.value}</dd>
                </div>
            ))}
        </dl>
    );
};
