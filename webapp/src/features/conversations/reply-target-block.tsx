import type { ReplyTarget } from '../../contracts';
import { replyTargetButton } from './conversations.module.css';

export interface ReplyTargetBlockProps {
    readonly target: ReplyTarget;
}

const labelOf = (target: ReplyTarget): string => {
    const number = target.number === null ? null : `#${target.number}`;
    if (number !== null && target.authorName !== null) return `${number} ${target.authorName}`;
    return number ?? target.authorName ?? '一条消息';
};

const snippetOf = (target: ReplyTarget): string | null =>
    target.snippet ?? (target.mediaHint === null ? null : `[${target.mediaHint}]`);

/**
 * Clickable `↳ 回复 #N 作者：…` reference button.
 * Handled via event delegation (`data-node-action="jump-target"`) on the list container.
 */
export const ReplyTargetBlock = ({ target }: ReplyTargetBlockProps) => {
    const snippet = snippetOf(target);
    return (
        <button
            type="button"
            className={replyTargetButton}
            data-node-action="jump-target"
            data-target-message-id={String(target.messageId)}
        >
            <span>
                ↳ 回复 {labelOf(target)}
                {snippet === null ? '' : `：${snippet}`}
            </span>
        </button>
    );
};
