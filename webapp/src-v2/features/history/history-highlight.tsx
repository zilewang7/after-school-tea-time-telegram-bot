import { Fragment } from 'react';
import type { HistoryHighlightSegment } from '../../contracts';
import { highlightMark } from './history.module.css';

export interface HistoryHighlightProps {
    readonly segments: readonly HistoryHighlightSegment[];
}

/**
 * Safely renders structured Luoxu search highlight segments as plain React text nodes.
 * Raw upstream HTML is never passed to the DOM.
 */
export const HistoryHighlight = ({ segments }: HistoryHighlightProps) => {
    if (segments.length === 0) {
        return <span>（无文本内容）</span>;
    }
    return (
        <>
            {segments.map((segment, index) => (
                <Fragment key={index}>
                    {segment.highlight ? (
                        <mark className={highlightMark}>{segment.text}</mark>
                    ) : (
                        segment.text
                    )}
                </Fragment>
            ))}
        </>
    );
};
