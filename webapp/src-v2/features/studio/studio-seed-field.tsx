import { useCallback, useId, type ChangeEvent } from 'react';
import { useHostHaptics } from '../../host';
import { joinClassNames } from '../../shared';
import { randomStudioSeed } from './studio-form-state';
import { iconButton, iconButtonActive, input, inputMono, seedRow } from './studio-form.module.css';
import { StudioFieldShell } from './studio-fields';

export interface StudioSeedFieldProps {
    readonly seed: string;
    readonly locked: boolean;
    readonly onChange: (patch: { readonly seed?: string; readonly seedLocked?: boolean }) => void;
}

/** Seed input + 🎲 reroll + 🔒 lock; an unlocked seed is cleared after each submit. */
export const StudioSeedField = ({ seed, locked, onChange }: StudioSeedFieldProps) => {
    const inputId = useId();
    const haptics = useHostHaptics();

    const handleChange = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => {
            onChange({ seed: event.target.value });
        },
        [onChange]
    );
    const handleRandom = useCallback(() => {
        haptics.impact('light');
        onChange({ seed: String(randomStudioSeed()) });
    }, [haptics, onChange]);
    const handleToggleLock = useCallback(() => {
        haptics.selection();
        onChange({ seedLocked: !locked });
    }, [haptics, locked, onChange]);

    return (
        <StudioFieldShell
            label="Seed"
            htmlFor={inputId}
            hint={locked ? '已锁定：连续生成都使用这个 Seed' : '留空则随机；未锁定时提交后自动清空'}
        >
            <div className={seedRow}>
                <input
                    id={inputId}
                    type="text"
                    inputMode="numeric"
                    className={joinClassNames(input, inputMono)}
                    value={seed}
                    placeholder="随机"
                    onChange={handleChange}
                />
                <button type="button" className={iconButton} aria-label="随机 Seed" onClick={handleRandom}>
                    🎲
                </button>
                <button
                    type="button"
                    className={joinClassNames(iconButton, locked && iconButtonActive)}
                    aria-label={locked ? '解锁 Seed' : '锁定 Seed'}
                    aria-pressed={locked}
                    onClick={handleToggleLock}
                >
                    {locked ? '🔒' : '🔓'}
                </button>
            </div>
        </StudioFieldShell>
    );
};
