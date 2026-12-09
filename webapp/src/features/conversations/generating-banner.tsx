import { useCallback, useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Link } from 'react-router';
import type { ChatActiveReply } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { describeWriteFailureMessage } from './conversation-api';
import { formatElapsed, replyPhaseLabel } from './conversation-format';
import {
    errorText,
    generatingActions,
    generatingBanner,
    generatingElapsed,
    generatingHead,
    generatingList,
    generatingLiveLabel,
    generatingMain,
    generatingRow,
    generatingStopButton,
    generatingStopButtonConfirm,
    generatingStopButtonDone,
    generatingTitle,
    generatingViewButton,
    hintText,
    liveDot,
} from './conversations.module.css';

type StopStep = 'idle' | 'confirm' | 'pending' | 'done';

export interface GeneratingBannerProps {
    readonly replies: readonly ChatActiveReply[];
    /** Domain truth (Decision 4A): emergency stop is Owner-only; members are strictly read-only. */
    readonly isOwner?: boolean;
    readonly onStopped?: () => void;
}

/**
 * Direction-A live generating card (`Main.dc.html`) displayed above the group conversation stream.
 * Shows live phase, monospace elapsed timer, and a 2-step Owner-only emergency stop button.
 */
export const GeneratingBanner = ({
    replies,
    isOwner = false,
    onStopped,
}: GeneratingBannerProps) => {
    const api = usePanelApi();
    const host = useHost();
    const [nowMs, setNowMs] = useState<number>(() => Date.now());
    const [stopStepByKey, setStopStepByKey] = useState<Readonly<Record<string, StopStep>>>({});
    const [stopError, setStopError] = useState<string | null>(null);

    useEffect(() => {
        if (replies.length === 0) return undefined;
        const timer = setInterval(() => setNowMs(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [replies.length]);

    const stopMutation = useMutation({
        mutationFn: ({ chatId, firstMessageId }: { readonly chatId: number; readonly firstMessageId: number }) =>
            api.stopActiveReply(chatId, firstMessageId),
        onSuccess: (result, variables) => {
            const key = `${variables.chatId}:${variables.firstMessageId}`;
            setStopError(null);
            setStopStepByKey((current) => ({ ...current, [key]: 'done' }));
            host.ui.haptic.notify('success');
            host.ui.toast({
                message: result.stopped ? '已发送中止信号' : result.message,
                tone: 'info',
            });
            onStopped?.();
        },
        onError: (error, variables) => {
            const key = `${variables.chatId}:${variables.firstMessageId}`;
            setStopStepByKey((current) => ({ ...current, [key]: 'idle' }));
            host.ui.haptic.notify('error');
            setStopError(describeWriteFailureMessage(error).message);
        },
    });

    const handleStopTap = useCallback(
        (reply: ChatActiveReply) => {
            if (!isOwner) return;
            const key = `${reply.chatId}:${reply.firstMessageId}`;
            const currentStep = stopStepByKey[key] ?? 'idle';
            if (currentStep === 'pending' || currentStep === 'done') return;
            setStopError(null);
            if (currentStep === 'idle') {
                host.ui.haptic.notify('warning');
                setStopStepByKey((current) => ({ ...current, [key]: 'confirm' }));
                return;
            }
            setStopStepByKey((current) => ({ ...current, [key]: 'pending' }));
            stopMutation.mutate({ chatId: reply.chatId, firstMessageId: reply.firstMessageId });
        },
        [host, isOwner, stopMutation, stopStepByKey]
    );

    if (replies.length === 0) return null;

    return (
        <section className={generatingBanner} aria-live="polite" aria-label="生成中的回复">
            <ul className={generatingList}>
                {replies.map((reply) => {
                    const key = `${reply.chatId}:${reply.firstMessageId}`;
                    const startedAtMs = Date.parse(reply.startedAt);
                    const elapsed = Number.isFinite(startedAtMs) ? formatElapsed(nowMs - startedAtMs) : '—';
                    const detail = reply.statusLine ?? replyPhaseLabel(reply.phase);
                    const step = stopStepByKey[key] ?? 'idle';
                    const stopLabel =
                        step === 'confirm'
                            ? '再点一次确认中止'
                            : step === 'pending'
                              ? '正在发送中止…'
                              : step === 'done'
                                ? '已发送中止信号'
                                : '紧急中止';

                    return (
                        <li key={key} className={generatingRow}>
                            <div className={generatingHead}>
                                <span className={liveDot} aria-hidden="true" />
                                <span className={generatingLiveLabel}>
                                    {replies.length === 1 ? '1 条回复生成中' : `生成中 · #${reply.firstMessageId}`}
                                </span>
                                <span className={generatingElapsed}>
                                    #{reply.firstMessageId} · {elapsed}
                                </span>
                            </div>

                            <div className={generatingMain}>
                                <p className={generatingTitle}>
                                    {reply.model} · {reply.phase} · {detail}
                                </p>
                            </div>

                            <div className={generatingActions}>
                                <Link
                                    className={generatingViewButton}
                                    to={`/c/${reply.chatId}/replies/${reply.firstMessageId}`}
                                >
                                    实时查看
                                </Link>
                                {isOwner ? (
                                    <button
                                        type="button"
                                        className={joinClassNames(
                                            generatingStopButton,
                                            step === 'confirm' && generatingStopButtonConfirm,
                                            step === 'done' && generatingStopButtonDone
                                        )}
                                        disabled={step === 'pending' || step === 'done'}
                                        onClick={() => handleStopTap(reply)}
                                    >
                                        {stopLabel}
                                    </button>
                                ) : null}
                            </div>
                        </li>
                    );
                })}
            </ul>

            {stopError !== null ? (
                <p className={errorText} role="alert">
                    {stopError}
                </p>
            ) : null}

            <p className={hintText}>
                {isOwner
                    ? '紧急中止仅机主可用；成员在 Telegram 消息上点停止。若保留断点，需在 Telegram 内点「继续」。'
                    : '群聊动态流对成员只读；要停止或从断点继续，请在 Telegram 原消息下方操作。'}
            </p>
        </section>
    );
};
