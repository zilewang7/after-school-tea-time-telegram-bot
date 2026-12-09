import { useCallback, type ChangeEvent } from 'react';
import { useHostHaptics } from '../../host';
import { joinClassNames } from '../../shared';
import { Button } from '../../ui';
import { alignToSizeGrid, isOffSizeGrid } from './studio-field-validation';
import { input, inputInvalid, inputMono, sizeRow, sizeSeparator, warningText } from './studio-form.module.css';
import { StudioFieldShell } from './studio-fields';

export interface VidSizeFieldProps {
    readonly width: string;
    readonly height: string;
    readonly onChange: (patch: { readonly width?: string; readonly height?: string }) => void;
}

/** `-size=WxH`: H3 needs both sides in 64–4096 and multiples of 32, with a one-tap fix. */
export const VidSizeField = ({ width, height, onChange }: VidSizeFieldProps) => {
    const haptics = useHostHaptics();
    const widthOff = isOffSizeGrid(width);
    const heightOff = isOffSizeGrid(height);

    const handleWidthChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            onChange({ width: event.target.value });
        },
        [onChange]
    );
    const handleHeightChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            onChange({ height: event.target.value });
        },
        [onChange]
    );
    const alignedWidth = alignToSizeGrid(width);
    const alignedHeight = alignToSizeGrid(height);
    const handleAlign = useCallback(() => {
        haptics.impact('light');
        onChange({ width: alignedWidth, height: alignedHeight });
    }, [alignedHeight, alignedWidth, haptics, onChange]);

    return (
        <StudioFieldShell label="精确尺寸（-size=）" hint="须在 64–4096 之间且为 32 的倍数；留空由宽高比决定">
            <div className={sizeRow}>
                <input
                    type="text"
                    inputMode="numeric"
                    aria-label="视频宽度"
                    placeholder="宽"
                    className={joinClassNames(input, inputMono, widthOff && inputInvalid)}
                    value={width}
                    onChange={handleWidthChange}
                />
                <span className={sizeSeparator}>×</span>
                <input
                    type="text"
                    inputMode="numeric"
                    aria-label="视频高度"
                    placeholder="高"
                    className={joinClassNames(input, inputMono, heightOff && inputInvalid)}
                    value={height}
                    onChange={handleHeightChange}
                />
            </div>
            {widthOff || heightOff ? (
                <>
                    <p className={warningText}>尺寸须在 64–4096 之间且为 32 的倍数</p>
                    <Button variant="secondary" size="sm" onClick={handleAlign}>
                        对齐到 32 倍数
                    </Button>
                </>
            ) : null}
        </StudioFieldShell>
    );
};
