import { useMemo } from 'react';
import { match } from 'ts-pattern';
import { isCloudStudioEngine, STUDIO_ENGINES, type StudioEngine } from '../../contracts';
import { joinClassNames } from '../../shared';
import { banner, bannerOwner, bannerText, bannerTitle } from './studio.module.css';
import { StudioChipGroup, type StudioChipOption } from './studio-chip-group';
import { engineNote } from './studio-form.module.css';
import { StudioFieldShell } from './studio-fields';

const engineLabel = (engine: StudioEngine): string =>
    match(engine)
        .with('comfy', () => 'ComfyUI 本地')
        .with('picbanana', () => '/picbanana')
        .with('picgpt', () => '/picgpt')
        .with('picgrok', () => '/picgrok')
        .exhaustive();

const CLOUD_PENDING_TITLE = '尚未接入工坊异步队列，请在群内使用对应命令';

export interface StudioEnginePickerProps {
    readonly isOwner: boolean;
    readonly engine: StudioEngine;
    readonly onChange: (engine: StudioEngine) => void;
}

/**
 * Decision 3A: paid cloud engines are Owner-only. Members only see the banner;
 * the Owner sees them disabled because the studio queue does not run them yet.
 */
export const StudioEnginePicker = ({ isOwner, engine, onChange }: StudioEnginePickerProps) => {
    const options = useMemo<readonly StudioChipOption<StudioEngine>[]>(
        () =>
            STUDIO_ENGINES.map((value) => ({
                value,
                label: engineLabel(value),
                disabled: isCloudStudioEngine(value),
                title: isCloudStudioEngine(value) ? CLOUD_PENDING_TITLE : undefined,
            })),
        []
    );

    if (!isOwner) {
        return (
            <div className={joinClassNames(banner, bannerOwner)} role="note" data-testid="studio-owner-only-banner">
                <span className={bannerTitle}>云端付费引擎仅限机主</span>
                <p className={bannerText}>
                    /picbanana、/picgpt、/picgrok 按次计费，只对机主开放；成员在工坊中使用本地 ComfyUI 免费生成。
                </p>
            </div>
        );
    }

    return (
        <StudioFieldShell label="生成引擎 · 机主可见">
            <StudioChipGroup ariaLabel="生成引擎" options={options} value={engine} onChange={onChange} />
            <p className={engineNote}>云端付费引擎（机主专属）尚未接入工坊异步队列，请在群内使用 /picbanana 等命令。</p>
        </StudioFieldShell>
    );
};
