import { useCallback, useId, useState, type ChangeEvent, type FormEvent } from 'react';
import { Link } from 'react-router';
import { PROMPT_TEMPLATE_VISIBILITY_LABELS, type JailbreakPolicyOption } from '../../contracts';
import { joinClassNames } from '../../shared';
import { Button } from '../../ui';
import {
    jbActions,
    jbEditor,
    jbFieldLabel,
    jbHint,
    jbInput,
    jbLink,
    jbMono,
    jbPolicyNote,
    jbPolicyOption,
    jbPolicyOptionActive,
    jbPolicyOptions,
} from './jailbreak.module.css';

export interface JailbreakPolicyEditorProps {
    readonly policies: readonly JailbreakPolicyOption[];
    readonly initialProfileId: number | null;
    readonly initialModel: string | null;
    readonly modelSuggestions?: readonly string[];
    readonly submitLabel: string;
    readonly pending: boolean;
    readonly onSubmit: (profileId: number, model: string | null) => void;
    readonly onCancel: () => void;
}

const pickInitialProfileId = (
    policies: readonly JailbreakPolicyOption[],
    initialProfileId: number | null
): number | null =>
    policies.some((policy) => policy.id === initialProfileId)
        ? initialProfileId
        : (policies[0]?.id ?? null);

/** Pick an enabled `policy:*` template and an optional model override for one tree. */
export const JailbreakPolicyEditor = ({
    policies,
    initialProfileId,
    initialModel,
    modelSuggestions = [],
    submitLabel,
    pending,
    onSubmit,
    onCancel,
}: JailbreakPolicyEditorProps) => {
    const datalistId = useId();
    const [selectedProfileId, setSelectedProfileId] = useState<number | null>(() =>
        pickInitialProfileId(policies, initialProfileId)
    );
    const [modelText, setModelText] = useState(initialModel ?? '');

    const handleModelChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setModelText(event.target.value);
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            if (selectedProfileId === null || pending) return;
            const trimmedModel = modelText.trim();
            onSubmit(selectedProfileId, trimmedModel === '' ? null : trimmedModel);
        },
        [modelText, onSubmit, pending, selectedProfileId]
    );

    if (policies.length === 0) {
        return (
            <div className={jbEditor}>
                <p className={jbHint}>
                    没有你能使用的 <code className={jbMono}>policy:</code> 策略模板。先在提示词模板里创建并启用一个。
                </p>
                <div className={jbActions}>
                    <Link to="/templates" className={jbLink}>
                        管理模板 ›
                    </Link>
                    <Button variant="ghost" size="sm" onClick={onCancel}>
                        收起
                    </Button>
                </div>
            </div>
        );
    }

    return (
        <form className={jbEditor} onSubmit={handleSubmit} aria-label="选择 /jb 策略">
            <div className={jbPolicyOptions} role="group" aria-label="可用策略模板">
                {policies.map((policy) => (
                    <button
                        key={policy.id}
                        type="button"
                        aria-pressed={policy.id === selectedProfileId}
                        className={joinClassNames(
                            jbPolicyOption,
                            policy.id === selectedProfileId && jbPolicyOptionActive
                        )}
                        onClick={() => setSelectedProfileId(policy.id)}
                    >
                        <span className={jbMono}>{policy.name}</span>
                        <span className={jbPolicyNote}>{PROMPT_TEMPLATE_VISIBILITY_LABELS[policy.visibility]}</span>
                    </button>
                ))}
            </div>
            <label className={jbFieldLabel}>
                模型覆写（留空 = 跟随群模型）
                <input
                    className={joinClassNames(jbInput, jbMono)}
                    value={modelText}
                    placeholder="跟随群模型"
                    list={modelSuggestions.length > 0 ? datalistId : undefined}
                    maxLength={128}
                    onChange={handleModelChange}
                />
            </label>
            {modelSuggestions.length > 0 ? (
                <datalist id={datalistId}>
                    {modelSuggestions.map((model) => (
                        <option key={model} value={model} />
                    ))}
                </datalist>
            ) : null}
            <div className={jbActions}>
                <Button variant="secondary" size="sm" disabled={pending} onClick={onCancel}>
                    取消
                </Button>
                <Button type="submit" variant="primary" size="sm" loading={pending} disabled={selectedProfileId === null}>
                    {submitLabel}
                </Button>
            </div>
        </form>
    );
};
