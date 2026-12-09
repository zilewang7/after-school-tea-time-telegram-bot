import { Suspense, lazy, useCallback, useMemo, useState } from 'react';
import { FoldableText } from './foldable-text';
import { foldableToggle, foldableWrap, markdownFolded } from './reply-detail.module.css';

// ui/rich pulls in telegram-md-entities: loaded on demand so vendor-tgmd stays off the entry
const LazyTelegramMarkdown = lazy(async () => {
    const mod = await import('../../ui/rich/telegram-markdown');
    return { default: mod.TelegramMarkdown };
});

export interface MarkdownTextViewProps {
    /** Stored markdown of a bot reply (or its thinking section) */
    readonly text: string;
    readonly foldLines?: number;
    readonly foldChars?: number;
    readonly compact?: boolean;
    /** False inside a tappable preview row: no links, spoiler taps or copy buttons */
    readonly interactive?: boolean;
    /** False shows the whole text (tree rows never folded) */
    readonly fold?: boolean;
    /** Extra class on the rendered text */
    readonly className?: string;
}

const DEFAULT_FOLD_LINES = 10;
const DEFAULT_FOLD_CHARS = 600;
/** Rendered line height of the message text, in em */
const LINE_HEIGHT_EM = 1.55;

const needsFoldOf = (text: string, foldLines: number, foldChars: number): boolean =>
    text.split('\n').length > foldLines || Array.from(text).length > foldChars;

/**
 * A bot reply rendered the way Telegram shows it (bold, spoilers, code blocks
 * with copy, quotes, links). Long text folds to `foldLines` lines with a toggle;
 * the raw text shows while the renderer loads.
 */
export const MarkdownTextView = ({
    text,
    foldLines = DEFAULT_FOLD_LINES,
    foldChars = DEFAULT_FOLD_CHARS,
    compact = false,
    interactive = true,
    fold = true,
    className,
}: MarkdownTextViewProps) => {
    const [expanded, setExpanded] = useState(false);
    const needsFold = useMemo(
        () => fold && needsFoldOf(text, foldLines, foldChars),
        [fold, text, foldLines, foldChars]
    );
    const foldStyle = useMemo(() => ({ maxHeight: `${foldLines * LINE_HEIGHT_EM}em` }), [foldLines]);
    const toggle = useCallback(() => setExpanded((current) => !current), []);
    const folded = needsFold && !expanded;

    return (
        <div className={foldableWrap}>
            <div className={folded ? markdownFolded : undefined} style={folded ? foldStyle : undefined}>
                <Suspense
                    fallback={
                        <FoldableText
                            text={text}
                            foldLines={fold ? foldLines : Number.MAX_SAFE_INTEGER}
                            foldChars={fold ? foldChars : Number.MAX_SAFE_INTEGER}
                        />
                    }
                >
                    <LazyTelegramMarkdown
                        markdown={text}
                        compact={compact}
                        interactive={interactive}
                        className={className}
                    />
                </Suspense>
            </div>
            {needsFold && interactive ? (
                <button type="button" className={foldableToggle} aria-expanded={expanded} onClick={toggle}>
                    {expanded ? '收起' : '展开全文'}
                </button>
            ) : null}
        </div>
    );
};
