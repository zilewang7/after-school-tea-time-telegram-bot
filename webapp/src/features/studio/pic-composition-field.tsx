import { useCallback, useMemo, type ChangeEvent } from 'react';
import { match } from 'ts-pattern';
import { joinClassNames } from '../../shared';
import type { PicComposition } from './studio-form-state';
import { StudioChipGroup, type StudioChipOption } from './studio-chip-group';
import { input, inputMono, sizeRow, sizeSeparator } from './studio-form.module.css';
import { StudioFieldShell } from './studio-fields';
import { PIC_ASPECT_MODES, PIC_SIZE_PRESETS } from './studio-presets';

const DEFAULT_KEY = 'default';
const CUSTOM_KEY = 'custom';
const ASPECT_PREFIX = 'aspect:';
const SIZE_PREFIX = 'size:';

const presetKey = (width: number | string, height: number | string): string => `${SIZE_PREFIX}${width}x${height}`;

const compositionKeyOf = (composition: PicComposition): string =>
    match(composition)
        .with({ kind: 'default' }, () => DEFAULT_KEY)
        .with({ kind: 'aspect' }, ({ aspectMode }) => `${ASPECT_PREFIX}${aspectMode}`)
        .with({ kind: 'size' }, ({ width, height, custom }) => (custom ? CUSTOM_KEY : presetKey(width, height)))
        .exhaustive();

const COMPOSITION_OPTIONS: readonly StudioChipOption<string>[] = [
    { value: DEFAULT_KEY, label: '默认' },
    ...PIC_ASPECT_MODES.map((mode) => ({ value: `${ASPECT_PREFIX}${mode.value}`, label: mode.label })),
    ...PIC_SIZE_PRESETS.map((preset) => ({ value: presetKey(preset.width, preset.height), label: preset.label })),
    { value: CUSTOM_KEY, label: '自定义尺寸' },
];

const compositionFromKey = (key: string, previous: PicComposition): PicComposition => {
    if (key === CUSTOM_KEY) {
        return previous.kind === 'size'
            ? { ...previous, custom: true }
            : { kind: 'size', width: '', height: '', custom: true };
    }
    const aspectMode = PIC_ASPECT_MODES.find((mode) => `${ASPECT_PREFIX}${mode.value}` === key)?.value;
    if (aspectMode !== undefined) return { kind: 'aspect', aspectMode };
    const preset = PIC_SIZE_PRESETS.find((item) => presetKey(item.width, item.height) === key);
    if (preset !== undefined) {
        return { kind: 'size', width: String(preset.width), height: String(preset.height), custom: false };
    }
    return { kind: 'default' };
};

export interface PicCompositionFieldProps {
    readonly composition: PicComposition;
    readonly onChange: (composition: PicComposition) => void;
}

/** `-ar=auto|input|landscape` or `-size=WxH`; the two are mutually exclusive. */
export const PicCompositionField = ({ composition, onChange }: PicCompositionFieldProps) => {
    const selectedKey = useMemo(() => compositionKeyOf(composition), [composition]);

    const handleSelect = useCallback(
        (key: string) => {
            onChange(compositionFromKey(key, composition));
        },
        [composition, onChange]
    );
    const handleWidthChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            if (composition.kind !== 'size') return;
            onChange({ ...composition, width: event.target.value, custom: true });
        },
        [composition, onChange]
    );
    const handleHeightChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            if (composition.kind !== 'size') return;
            onChange({ ...composition, height: event.target.value, custom: true });
        },
        [composition, onChange]
    );

    return (
        <StudioFieldShell
            label="构图"
            hint={composition.kind === 'size' && composition.custom ? '宽高须是 64–4096 之间的整数' : null}
        >
            <StudioChipGroup ariaLabel="构图" options={COMPOSITION_OPTIONS} value={selectedKey} onChange={handleSelect} mono />
            {composition.kind === 'size' && composition.custom ? (
                <div className={sizeRow}>
                    <input
                        type="text"
                        inputMode="numeric"
                        aria-label="宽度"
                        placeholder="宽"
                        className={joinClassNames(input, inputMono)}
                        value={composition.width}
                        onChange={handleWidthChange}
                    />
                    <span className={sizeSeparator}>×</span>
                    <input
                        type="text"
                        inputMode="numeric"
                        aria-label="高度"
                        placeholder="高"
                        className={joinClassNames(input, inputMono)}
                        value={composition.height}
                        onChange={handleHeightChange}
                    />
                </div>
            ) : null}
        </StudioFieldShell>
    );
};
