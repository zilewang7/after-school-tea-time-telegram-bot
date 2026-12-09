import { useCallback, useId, useMemo, type ChangeEvent } from 'react';
import { joinClassNames } from '../../shared';
import { checkOptionalAspectRatio } from './studio-field-validation';
import { StudioChipGroup, type StudioChipOption } from './studio-chip-group';
import { VID_DURATION_RANGE, type VidFormState } from './studio-form-state';
import { input, inputMono, slider, sliderRow, sliderValue, warningText } from './studio-form.module.css';
import { StudioFieldShell } from './studio-fields';
import { VID_ASPECT_PRESETS } from './studio-presets';

const DEFAULT_RATIO_KEY = 'default';
const CUSTOM_RATIO_KEY = 'custom';

const RATIO_OPTIONS: readonly StudioChipOption<string>[] = [
    { value: DEFAULT_RATIO_KEY, label: '默认' },
    ...VID_ASPECT_PRESETS.map((ratio) => ({ value: ratio, label: ratio })),
    { value: CUSTOM_RATIO_KEY, label: '自定义' },
];

export interface VidRatioDurationFieldsProps {
    readonly form: VidFormState;
    readonly onChange: (patch: Partial<VidFormState>) => void;
}

/** `-d=` slider and `-ar=` presets (integer W:H, 1:4–4:1). */
export const VidRatioDurationFields = ({ form, onChange }: VidRatioDurationFieldsProps) => {
    const durationId = useId();
    const [minDuration, maxDuration] = VID_DURATION_RANGE;

    const selectedRatioKey = useMemo(() => {
        if (form.aspectRatioCustom) return CUSTOM_RATIO_KEY;
        return form.aspectRatio === '' ? DEFAULT_RATIO_KEY : form.aspectRatio;
    }, [form.aspectRatio, form.aspectRatioCustom]);

    const ratioCheck = useMemo(() => checkOptionalAspectRatio(form.aspectRatio), [form.aspectRatio]);

    const handleDurationChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            onChange({ durationSeconds: Number(event.target.value) });
        },
        [onChange]
    );
    const handleRatioSelect = useCallback(
        (key: string) => {
            if (key === DEFAULT_RATIO_KEY) {
                onChange({ aspectRatio: '', aspectRatioCustom: false });
            } else if (key === CUSTOM_RATIO_KEY) {
                onChange({ aspectRatioCustom: true });
            } else {
                onChange({ aspectRatio: key, aspectRatioCustom: false });
            }
        },
        [onChange]
    );
    const handleCustomRatioChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            onChange({ aspectRatio: event.target.value, aspectRatioCustom: true });
        },
        [onChange]
    );

    const sizeOverridesRatio = form.width.trim() !== '' && form.height.trim() !== '';

    return (
        <>
            <StudioFieldShell label={`时长 ${minDuration}–${maxDuration}s（-d=）`} htmlFor={durationId}>
                <div className={sliderRow}>
                    <input
                        id={durationId}
                        type="range"
                        className={slider}
                        min={minDuration}
                        max={maxDuration}
                        step={1}
                        value={form.durationSeconds}
                        onChange={handleDurationChange}
                    />
                    <span className={sliderValue}>{form.durationSeconds}s</span>
                </div>
            </StudioFieldShell>
            <StudioFieldShell
                label="宽高比（-ar=）"
                hint={sizeOverridesRatio ? '已设置精确尺寸，宽高比将被忽略' : '默认跟随参考图，否则 16:9'}
            >
                <StudioChipGroup
                    ariaLabel="宽高比"
                    options={RATIO_OPTIONS}
                    value={selectedRatioKey}
                    onChange={handleRatioSelect}
                    mono
                />
                {form.aspectRatioCustom ? (
                    <input
                        type="text"
                        aria-label="自定义宽高比"
                        placeholder="宽:高，例如 5:4"
                        className={joinClassNames(input, inputMono)}
                        value={form.aspectRatio}
                        onChange={handleCustomRatioChange}
                    />
                ) : null}
                {!ratioCheck.ok && form.aspectRatio.trim() !== '' ? (
                    <p className={warningText}>{ratioCheck.reason}</p>
                ) : null}
            </StudioFieldShell>
        </>
    );
};
