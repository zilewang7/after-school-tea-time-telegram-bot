import { useCallback, useMemo, useState } from 'react';
import { joinClassNames } from '../../shared';
import { foldableText, foldableToggle, foldableWrap } from './reply-detail.module.css';

export interface FoldableTextProps {
    readonly text: string;
    readonly foldLines?: number;
    readonly foldChars?: number;
    readonly className?: string;
}

const DEFAULT_FOLD_LINES = 10;
const DEFAULT_FOLD_CHARS = 600;

/** Long text block that collapses beyond line/char thresholds with an inline toggle. */
export const FoldableText = ({
    text,
    foldLines = DEFAULT_FOLD_LINES,
    foldChars = DEFAULT_FOLD_CHARS,
    className,
}: FoldableTextProps) => {
    const [expanded, setExpanded] = useState(false);

    const { preview, needsFold } = useMemo(() => {
        const lines = text.split('\n');
        const characters = Array.from(text);
        if (lines.length <= foldLines && characters.length <= foldChars) {
            return { preview: text, needsFold: false };
        }
        const byLines = lines.slice(0, foldLines).join('\n');
        const byChars = Array.from(byLines).slice(0, foldChars).join('');
        return { preview: `${byChars.trimEnd()}…`, needsFold: true };
    }, [text, foldLines, foldChars]);

    const toggle = useCallback(() => {
        setExpanded((current) => !current);
    }, []);

    return (
        <div className={foldableWrap}>
            <p className={joinClassNames(foldableText, className)}>
                {expanded || !needsFold ? text : preview}
            </p>
            {needsFold ? (
                <button type="button" className={foldableToggle} onClick={toggle}>
                    {expanded ? '收起' : '展开全文'}
                </button>
            ) : null}
        </div>
    );
};
