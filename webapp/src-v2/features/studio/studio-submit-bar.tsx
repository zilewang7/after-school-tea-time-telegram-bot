import { useMemo } from 'react';
import { useHostActionButtons, useHostActions } from '../../host';
import { Button, Toggle } from '../../ui';
import { errorBox, inlineRow, submitBar, submitHint } from './studio-form.module.css';

export interface StudioSubmitBarProps {
    readonly deliverToChat: boolean;
    readonly onDeliverChange: (next: boolean) => void;
    readonly enabled: boolean;
    readonly loading: boolean;
    readonly onSubmit: () => void;
    readonly onReset: () => void;
    readonly messages: readonly string[];
}

const SUBMIT_LABEL = '开始生成';
const RESET_LABEL = '重置参数';

/**
 * Telegram MainButton「开始生成」+ SecondaryButton「重置参数」; when the host
 * cannot render them natively the same actions are rendered inline.
 */
export const StudioSubmitBar = ({
    deliverToChat,
    onDeliverChange,
    enabled,
    loading,
    onSubmit,
    onReset,
    messages,
}: StudioSubmitBarProps) => {
    const actionSnapshot = useHostActions();

    const primaryAction = useMemo(
        () => ({
            text: SUBMIT_LABEL,
            enabled: enabled && !loading,
            loading,
            tone: 'primary' as const,
            onClick: onSubmit,
        }),
        [enabled, loading, onSubmit]
    );
    const secondaryAction = useMemo(
        () => ({
            text: RESET_LABEL,
            enabled: !loading,
            tone: 'secondary' as const,
            onClick: onReset,
        }),
        [loading, onReset]
    );
    useHostActionButtons(primaryAction, secondaryAction);

    return (
        <div className={submitBar}>
            <Toggle
                label="完成后发到群里"
                description={deliverToChat ? '结果自动发回本群，同时进画廊' : '只进画廊，不打扰群聊'}
                checked={deliverToChat}
                onChange={onDeliverChange}
            />
            {messages.length > 0 ? (
                <ul className={errorBox} role="alert">
                    {messages.map((message) => (
                        <li key={message}>{message}</li>
                    ))}
                </ul>
            ) : null}
            {actionSnapshot.primaryNative ? (
                <p className={submitHint}>使用底部按钮「{SUBMIT_LABEL}」提交；与 /pic、/vid 命令同一条通路。</p>
            ) : (
                <div className={inlineRow}>
                    <Button variant="secondary" size="md" disabled={loading} onClick={onReset}>
                        {RESET_LABEL}
                    </Button>
                    <Button
                        variant="primary"
                        size="md"
                        fullWidth
                        loading={loading}
                        disabled={!enabled}
                        onClick={onSubmit}
                    >
                        {SUBMIT_LABEL}
                    </Button>
                </div>
            )}
        </div>
    );
};
