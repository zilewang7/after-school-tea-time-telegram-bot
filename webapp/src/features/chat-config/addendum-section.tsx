import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { match } from 'ts-pattern';
import { describeReadError, isPanelApiError } from '../../api';
import {
    PROMPT_ADDENDUM_MAX_CODE_POINTS,
    estimateAddendumTokens,
    type AddendumPreviewResponse,
} from '../../contracts';
import { usePanelApi } from '../../query';
import { Badge, Button } from '../../ui';
import {
    badgesRow,
    banner,
    bannerInfo,
    codeBlock,
    errorText,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    hint,
    stack,
    textarea,
} from './chat-config.module.css';

interface PreviewDraftSnapshot {
    readonly addendum: string;
    readonly templateIds: readonly number[];
    readonly auto: boolean;
}

type PreviewState =
    | { readonly kind: 'idle' }
    | { readonly kind: 'loading' }
    | {
          readonly kind: 'ready';
          readonly data: AddendumPreviewResponse;
          readonly draft: PreviewDraftSnapshot;
      }
    | { readonly kind: 'error'; readonly message: string };

const sameDraftSnapshot = (left: PreviewDraftSnapshot, right: PreviewDraftSnapshot): boolean =>
    left.addendum === right.addendum &&
    left.auto === right.auto &&
    left.templateIds.length === right.templateIds.length &&
    left.templateIds.every((id, index) => id === right.templateIds[index]);

export interface AddendumSectionProps {
    readonly chatId: number;
    readonly text: string;
    readonly normalizedValue: string;
    readonly length: number;
    readonly restoredFromDraft: boolean;
    readonly templateIds: readonly number[];
    readonly promptTemplatesAuto: boolean;
    readonly isOwner: boolean;
    readonly disabled: boolean;
    readonly onChange: (text: string) => void;
    readonly onFocusChange: (focused: boolean) => void;
}

/** Custom prompt addendum editor with code-point/token meter and server runtime-block preview. */
export const AddendumSection = ({
    chatId,
    text,
    normalizedValue,
    length,
    restoredFromDraft,
    templateIds,
    promptTemplatesAuto,
    isOwner,
    disabled,
    onChange,
    onFocusChange,
}: AddendumSectionProps) => {
    const api = usePanelApi();
    const [previewState, setPreviewState] = useState<PreviewState>({ kind: 'idle' });
    const tooLong = length > PROMPT_ADDENDUM_MAX_CODE_POINTS;

    const currentSnapshot = useMemo<PreviewDraftSnapshot>(
        () => ({ addendum: normalizedValue, templateIds, auto: promptTemplatesAuto }),
        [normalizedValue, templateIds, promptTemplatesAuto]
    );

    const handleChange = useCallback(
        (event: ChangeEvent<HTMLTextAreaElement>) => {
            onChange(event.target.value);
        },
        [onChange]
    );

    const handleFocus = useCallback(() => {
        onFocusChange(true);
    }, [onFocusChange]);

    const handleBlur = useCallback(() => {
        onFocusChange(false);
    }, [onFocusChange]);

    const handlePreview = useCallback(() => {
        setPreviewState({ kind: 'loading' });
        const draftSnapshot: PreviewDraftSnapshot = {
            addendum: normalizedValue,
            templateIds: [...templateIds],
            auto: promptTemplatesAuto,
        };
        void api
            .previewAddendum(chatId, {
                promptAddendum: normalizedValue === '' ? null : normalizedValue,
                promptTemplateIds: templateIds.length === 0 ? null : [...templateIds],
                promptTemplatesAuto,
            })
            .then(
                (data) => {
                    setPreviewState({ kind: 'ready', data, draft: draftSnapshot });
                },
                (error: unknown) => {
                    const message = isPanelApiError(error)
                        ? describeReadError(error)
                        : '预览失败，请稍后重试';
                    setPreviewState({ kind: 'error', message });
                }
            );
    }, [api, chatId, normalizedValue, promptTemplatesAuto, templateIds]);

    return (
        <div className={fieldGroup}>
            <div className={fieldLabelRow}>
                <label htmlFor="kob-chat-addendum" className={fieldLabel}>
                    附加提示词（自定义）
                </label>
                <span className={tooLong ? errorText : hint}>
                    {length}/{PROMPT_ADDENDUM_MAX_CODE_POINTS} 字 · 约 {estimateAddendumTokens(length)} token
                </span>
            </div>

            {restoredFromDraft ? (
                <div className={`${banner} ${bannerInfo}`}>
                    <p className={hint}>已自动恢复上次未保存的草稿</p>
                </div>
            ) : null}

            <textarea
                id="kob-chat-addendum"
                className={textarea}
                value={text}
                disabled={disabled}
                rows={5}
                placeholder="例如：群里讨论技术问题时直接给结论，再给理由。"
                onChange={handleChange}
                onFocus={handleFocus}
                onBlur={handleBlur}
            />

            {tooLong ? (
                <p className={errorText}>超过 {PROMPT_ADDENDUM_MAX_CODE_POINTS} 字上限，无法保存</p>
            ) : null}

            <div className={stack}>
                <div>
                    <Button
                        variant="secondary"
                        size="sm"
                        loading={previewState.kind === 'loading'}
                        disabled={disabled || tooLong}
                        onClick={handlePreview}
                    >
                        {isOwner ? '预览运行时块' : '评估合成效果'}
                    </Button>
                </div>

                {match(previewState)
                    .with({ kind: 'idle' }, { kind: 'loading' }, () => null)
                    .with({ kind: 'error' }, ({ message }) => <p className={errorText}>{message}</p>)
                    .with({ kind: 'ready' }, ({ data, draft }) => {
                        const stale = !sameDraftSnapshot(draft, currentSnapshot);
                        return (
                            <div className={stack}>
                                <div className={badgesRow}>
                                    <Badge tone="accent">
                                        合成 {data.composedCodePoints} 字 · 约 {data.estimatedTokens} token
                                    </Badge>
                                    {data.appliedTemplates.length > 0 ? (
                                        <Badge tone="success">
                                            命中模板：{data.appliedTemplates.map((item) => item.name).join('、')}
                                        </Badge>
                                    ) : (
                                        <Badge tone="neutral">未命中模板</Badge>
                                    )}
                                    {stale ? <Badge tone="warning">草稿已变更，请重新预览</Badge> : null}
                                </div>
                                {isOwner ? (
                                    <pre className={codeBlock}>{data.runtimeBlock}</pre>
                                ) : (
                                    <p className={hint}>
                                        已按当前生效模型完成合成校验（共 {data.composedCodePoints} 字，约{' '}
                                        {data.estimatedTokens} token）。
                                    </p>
                                )}
                            </div>
                        );
                    })
                    .exhaustive()}
            </div>
        </div>
    );
};
