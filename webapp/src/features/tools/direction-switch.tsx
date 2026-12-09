import { useCallback } from 'react';
import { joinClassNames } from '../../shared';
import { directionButton, directionButtonActive, directionGroup } from './tools.module.css';

export type ToolDirection = 'forward' | 'reverse';

interface DirectionSwitchProps {
    readonly value: ToolDirection;
    readonly onChange: (next: ToolDirection) => void;
}

/** Switches between Markdown -> Telegram and Telegram -> Markdown conversion modes. */
export const DirectionSwitch = ({ value, onChange }: DirectionSwitchProps) => {
    const handleForward = useCallback(() => onChange('forward'), [onChange]);
    const handleReverse = useCallback(() => onChange('reverse'), [onChange]);

    return (
        <div role="tablist" aria-label="转换方向" className={directionGroup}>
            <button
                type="button"
                role="tab"
                aria-selected={value === 'forward'}
                className={joinClassNames(directionButton, value === 'forward' && directionButtonActive)}
                onClick={handleForward}
            >
                Markdown → Telegram
            </button>
            <button
                type="button"
                role="tab"
                aria-selected={value === 'reverse'}
                className={joinClassNames(directionButton, value === 'reverse' && directionButtonActive)}
                onClick={handleReverse}
            >
                Telegram → Markdown
            </button>
        </div>
    );
};
