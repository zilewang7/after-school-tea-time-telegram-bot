import { useCallback } from 'react';
import { Link } from 'react-router';
import type { JailbreakSessionView } from '../../contracts';
import { joinClassNames } from '../../shared';
import { Badge, Button } from '../../ui';
import {
    formatJailbreakRemaining,
    isJailbreakExpiringSoon,
    JAILBREAK_TEMPLATE_DISABLED_TEXT,
    jailbreakMetaLineOf,
    jailbreakTtlPercent,
} from './jailbreak-format';
import {
    jbActions,
    jbMono,
    jbMuted,
    jbOpenTreeLink,
    jbPanel,
    jbSessionExcerpt,
    jbSessionHead,
    jbSessionRoot,
    jbTtlFill,
    jbTtlFillExpiring,
    jbTtlRow,
    jbTtlText,
    jbTtlTrack,
    jbWarn,
} from './jailbreak.module.css';

export interface JailbreakSessionCardProps {
    readonly session: JailbreakSessionView;
    readonly ttlHours: number;
    readonly canManage: boolean;
    readonly closing: boolean;
    readonly onClose: (rootId: number) => void;
}

/** One live `/jb` tree in the per-chat index (Jb.dc.html session card). */
export const JailbreakSessionCard = ({ session, ttlHours, canManage, closing, onClose }: JailbreakSessionCardProps) => {
    const expiringSoon = isJailbreakExpiringSoon(session.remainingMs);
    const ttlPercent = jailbreakTtlPercent(session.remainingMs, ttlHours);
    const handleClose = useCallback(() => onClose(session.rootMessageId), [onClose, session.rootMessageId]);

    return (
        <li className={jbPanel} aria-label={`/jb 会话 #${session.rootMessageId}`}>
            <div className={jbSessionHead}>
                <span className={joinClassNames(jbSessionRoot, jbMono)}>#{session.rootMessageId}</span>
                <span className={joinClassNames(jbSessionExcerpt, session.rootExcerpt === null && jbMuted)}>
                    {session.rootExcerpt ?? '根消息仅成员可见'}
                </span>
                {expiringSoon ? <Badge tone="warning">即将到期</Badge> : null}
            </div>
            <div className={joinClassNames(jbMono, jbMuted)}>{jailbreakMetaLineOf(session)}</div>
            {!session.profileEnabled ? (
                <div className={jbWarn} role="status">
                    {JAILBREAK_TEMPLATE_DISABLED_TEXT}
                </div>
            ) : null}
            <div className={jbTtlRow}>
                <div
                    className={jbTtlTrack}
                    role="progressbar"
                    aria-label="剩余有效期"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={ttlPercent}
                >
                    <div
                        className={joinClassNames(jbTtlFill, expiringSoon && jbTtlFillExpiring)}
                        style={{ width: `${ttlPercent}%` }}
                    />
                </div>
                <span className={jbTtlText}>{formatJailbreakRemaining(session.remainingMs)}</span>
            </div>
            <div className={jbActions}>
                <Link to={`/c/${session.chatId}/conv/${session.rootMessageId}`} className={jbOpenTreeLink}>
                    打开这棵树
                </Link>
                {canManage ? (
                    <Button variant="danger" size="sm" loading={closing} onClick={handleClose}>
                        关闭 /jb
                    </Button>
                ) : null}
            </div>
        </li>
    );
};
