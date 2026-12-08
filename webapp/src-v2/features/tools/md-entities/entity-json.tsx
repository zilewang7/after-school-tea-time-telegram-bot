import { useMemo } from 'react';
import type { RenderedMarkdown } from '../../../../tools-core/types';
import { codeBlock, detailsBlock, detailsSummary, hint } from '../tools.module.css';

interface EntityJsonProps {
    readonly rendered: RenderedMarkdown;
}

/** Collapsible debug view displaying rendered text and Bot API entities JSON. */
export const EntityJson = ({ rendered }: EntityJsonProps) => {
    const json = useMemo(
        () => JSON.stringify({ text: rendered.text, entities: rendered.entities }, null, 2),
        [rendered]
    );

    return (
        <details className={detailsBlock}>
            <summary className={detailsSummary}>
                <span>text + entities</span>
                <span className={hint}>
                    {rendered.entities.length} 个实体 · {rendered.text.length} 字符
                </span>
            </summary>
            <pre className={codeBlock}>{json}</pre>
        </details>
    );
};
