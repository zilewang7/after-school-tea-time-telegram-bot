import { useMemo } from 'react';
import { joinClassNames } from '../../shared';
import { message, messageCompact } from './rich-text.module.css';
import { TelegramNodes } from './telegram-nodes';
import { telegramNodesOf } from './telegram-nodes-model';

export interface TelegramMarkdownProps {
    /** Stored markdown: a bot reply's text or its thinking section */
    readonly markdown: string;
    /** False inside a tappable preview row (see `TelegramNodes`) */
    readonly interactive?: boolean;
    readonly compact?: boolean;
    readonly className?: string;
}

/**
 * A bot reply as the chat showed it: telegram-md-entities renders the markdown
 * to Telegram entities, which become React elements (no HTML injection).
 */
export const TelegramMarkdown = ({ markdown, interactive = true, compact = false, className }: TelegramMarkdownProps) => {
    const nodes = useMemo(() => telegramNodesOf(markdown), [markdown]);
    return (
        <div className={joinClassNames(message, compact && messageCompact, className)} data-rich-markdown="">
            <TelegramNodes nodes={nodes} interactive={interactive} />
        </div>
    );
};
