import { useMemo } from 'react';
import { match } from 'ts-pattern';
import {
    isCloudStudioEngine,
    STUDIO_ENGINES,
    type StudioCloudEngineAvailability,
    type StudioEngine,
} from '../../contracts';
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

const CLOUD_UNCONFIGURED_TITLE = '未配置对应云端 API 环境变量';

export interface StudioEnginePickerProps {
    readonly isOwner: boolean;
    readonly engine: StudioEngine;
    readonly cloudEngines: readonly StudioCloudEngineAvailability[];
    readonly onChange: (engine: StudioEngine) => void;
}

/**
 * Decision 3A: paid cloud engines are strictly Owner-only. Members only see
 * the Owner-only banner; the Owner can select any cloud engine reported as
 * `configured: true` by `GET .../studio/meta`, while unconfigured providers
 * stay disabled with a clear tooltip.
 */
export const StudioEnginePicker = ({ isOwner, engine, cloudEngines, onChange }: StudioEnginePickerProps) => {
    const cloudByEngine = useMemo(
        () => new Map(cloudEngines.map((entry) => [entry.engine, entry])),
        [cloudEngines]
    );

    const options = useMemo<readonly StudioChipOption<StudioEngine>[]>(
        () =>
            STUDIO_ENGINES.map((value) => {
                if (!isCloudStudioEngine(value)) {
                    return { value, label: engineLabel(value) };
                }
                const info = cloudByEngine.get(value);
                const configured = info?.configured === true;
                return {
                    value,
                    label: engineLabel(value),
                    disabled: !configured,
                    title: configured ? info.label : CLOUD_UNCONFIGURED_TITLE,
                };
            }),
        [cloudByEngine]
    );

    const anyCloudConfigured = useMemo(
        () => cloudEngines.some((entry) => entry.configured),
        [cloudEngines]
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

    const noteText = isCloudStudioEngine(engine)
        ? '当前使用机主专属云端付费引擎（按次计费），将走异步工坊队列并自动保存到画廊。'
        : anyCloudConfigured
          ? '已检测到可用的云端付费引擎，机主可直接切换；未配置的提供商保持灰显。'
          : '云端付费引擎（机主专属）未检测到对应 API 环境变量，配置后可直接启用。';

    return (
        <StudioFieldShell label="生成引擎 · 机主可见">
            <StudioChipGroup ariaLabel="生成引擎" options={options} value={engine} onChange={onChange} />
            <p className={engineNote}>{noteText}</p>
        </StudioFieldShell>
    );
};
