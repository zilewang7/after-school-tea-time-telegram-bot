import { Button } from '../../../ui';
import { actionBadge, actionItem, actions as actionsClass, hint } from '../tools.module.css';

export interface ChannelAction {
    readonly id: string;
    readonly label: string;
    readonly hint: string;
    readonly recommended: boolean;
    readonly disabled: boolean;
    readonly onSelect: () => void;
}

interface ChannelActionsProps {
    readonly actions: readonly ChannelAction[];
}

/** Platform-ranked clipboard copy buttons with per-channel guidance. */
export const ChannelActions = ({ actions }: ChannelActionsProps) => (
    <div className={actionsClass}>
        {actions.map((action) => (
            <div className={actionItem} key={action.id}>
                <Button
                    variant={action.recommended ? 'primary' : 'secondary'}
                    fullWidth
                    disabled={action.disabled}
                    onClick={action.onSelect}
                >
                    {action.label}
                    {action.recommended ? <span className={actionBadge}>推荐</span> : null}
                </Button>
                <span className={hint}>{action.hint}</span>
            </div>
        ))}
    </div>
);
