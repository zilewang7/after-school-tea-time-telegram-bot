import { Fragment, useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { match } from 'ts-pattern';
import type { MediaAttachment } from '../../contracts';
import { joinClassNames } from '../../shared';
import { CodeBlock } from './code-block';
import { dataTable, tableWrap } from './conversations.module.css';
import { ExternalLink } from './external-link';
import { MediaAttachmentView } from './media-attachment';
import {
    inlineRichRuns,
    isSafeRichLinkUrl,
    parseRichAnswerSnapshot,
    unreferencedSnapshotMediaIndexes,
    type RichAnswerBlock,
    type RichAnswerRun,
} from './rich-answer-parser';
import {
    richAnswer,
    richAnswerCompact,
    richCaption,
    richCodeInline,
    richDivider,
    richFigure,
    richHeading,
    richInlineQuote,
    richList,
    richListItem,
    richParagraph,
    richQuote,
    richSpoiler,
    richSpoilerRevealed,
} from './reply-detail.module.css';

const LINK_STYLE = 'text_link:';

const STYLE_RANK: Readonly<Record<string, number>> = {
    text_link: 0,
    bold: 1,
    italic: 2,
    underline: 3,
    strikethrough: 4,
    spoiler: 5,
    code: 6,
    blockquote: 7,
    expandable_blockquote: 7,
};

const styleRankOf = (style: string): number => {
    if (style.startsWith(LINK_STYLE)) return 0;
    if (style.startsWith('pre:')) return 6;
    return STYLE_RANK[style] ?? 8;
};

const Spoiler = ({ children }: { readonly children: ReactNode }) => {
    const [revealed, setRevealed] = useState(false);
    const reveal = useCallback(() => setRevealed(true), []);
    const onKeyDown = useCallback(
        (event: KeyboardEvent<HTMLSpanElement>) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            reveal();
        },
        [reveal]
    );
    return (
        <span
            className={joinClassNames(richSpoiler, revealed && richSpoilerRevealed)}
            role="button"
            tabIndex={0}
            aria-label={revealed ? '剧透' : '显示剧透'}
            onClick={reveal}
            onKeyDown={onKeyDown}
        >
            {children}
        </span>
    );
};

const decorateRunStyle = (style: string, children: ReactNode): ReactNode => {
    if (style.startsWith(LINK_STYLE)) {
        const url = style.slice(LINK_STYLE.length);
        return isSafeRichLinkUrl(url) ? <ExternalLink href={url}>{children}</ExternalLink> : children;
    }
    return match(style)
        .with('bold', () => <strong>{children}</strong>)
        .with('italic', () => <em>{children}</em>)
        .with('underline', () => <u>{children}</u>)
        .with('strikethrough', () => <del>{children}</del>)
        .with('spoiler', () => <Spoiler>{children}</Spoiler>)
        .with('code', () => <code className={richCodeInline}>{children}</code>)
        .with('blockquote', 'expandable_blockquote', () => (
            <span className={richInlineQuote}>{children}</span>
        ))
        .otherwise(() => children);
};

const RichRunText = ({ run }: { readonly run: RichAnswerRun }) => {
    const ordered = useMemo(
        () => [...run.styles].sort((left, right) => styleRankOf(left) - styleRankOf(right) || left.localeCompare(right)),
        [run.styles]
    );
    let node: ReactNode = run.text;
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
        node = decorateRunStyle(ordered[index] ?? '', node);
    }
    return <>{node}</>;
};

const RichRuns = ({ runs }: { readonly runs: readonly RichAnswerRun[] }) => (
    <>
        {runs.map((run, index) => (
            <Fragment key={index}>
                <RichRunText run={run} />
            </Fragment>
        ))}
    </>
);

const RichFigure = ({
    media,
    mediaIndex,
    compact,
    showCaptions,
}: {
    readonly media: readonly MediaAttachment[];
    readonly mediaIndex: number;
    readonly compact: boolean;
    readonly showCaptions: boolean;
}) => {
    const item = media[mediaIndex];
    const caption = item?.caption ?? '';
    const captionRuns = useMemo(
        () => (showCaptions && caption !== '' ? inlineRichRuns(caption) : []),
        [showCaptions, caption]
    );
    if (item === undefined) return null;
    return (
        <figure className={richFigure}>
            <MediaAttachmentView media={item} compact={compact} />
            {captionRuns.length > 0 ? (
                <figcaption className={richCaption}>
                    <RichRuns runs={captionRuns} />
                </figcaption>
            ) : null}
        </figure>
    );
};

const headingTagOf = (size: 1 | 2 | 3 | 4 | 5 | 6): 'h3' | 'h4' | 'h5' => {
    if (size <= 2) return 'h3';
    if (size <= 4) return 'h4';
    return 'h5';
};

const RichBlockView = ({
    block,
    media,
    compact,
    showCaptions,
}: {
    readonly block: RichAnswerBlock;
    readonly media: readonly MediaAttachment[];
    readonly compact: boolean;
    readonly showCaptions: boolean;
}) =>
    match(block)
        .with({ kind: 'paragraph' }, (paragraph) => (
            <p className={richParagraph}>
                <RichRuns runs={paragraph.runs} />
            </p>
        ))
        .with({ kind: 'heading' }, (heading) => {
            const HeadingTag = headingTagOf(heading.size);
            return (
                <HeadingTag className={richHeading}>
                    <RichRuns runs={heading.runs} />
                </HeadingTag>
            );
        })
        .with({ kind: 'pre' }, (pre) => (
            <CodeBlock code={pre.text} language={pre.language} copyable={!compact} />
        ))
        .with({ kind: 'list' }, (list) => {
            const items = list.items.map((item, index) => (
                <li
                    key={index}
                    className={richListItem}
                    style={{ marginInlineStart: `${item.depth * 14}px` }}
                >
                    <RichRuns runs={item.runs} />
                </li>
            ));
            return list.ordered ? (
                <ol className={richList} start={list.start}>
                    {items}
                </ol>
            ) : (
                <ul className={richList}>{items}</ul>
            );
        })
        .with({ kind: 'quote' }, (quote) => (
            <blockquote className={richQuote}>
                {quote.blocks.map((inner, index) => (
                    <RichBlockView
                        key={index}
                        block={inner}
                        media={media}
                        compact={compact}
                        showCaptions={showCaptions}
                    />
                ))}
            </blockquote>
        ))
        .with({ kind: 'table' }, (table) => (
            <div className={tableWrap}>
                <table className={dataTable}>
                    {table.header !== undefined ? (
                        <thead>
                            <tr>
                                {table.header.map((cell, index) => (
                                    <th key={index}>
                                        <RichRuns runs={cell} />
                                    </th>
                                ))}
                            </tr>
                        </thead>
                    ) : null}
                    <tbody>
                        {table.rows.map((row, rowIndex) => (
                            <tr key={rowIndex}>
                                {row.map((cell, cellIndex) => (
                                    <td key={cellIndex}>
                                        <RichRuns runs={cell} />
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        ))
        .with({ kind: 'divider' }, () => <hr className={richDivider} />)
        .with({ kind: 'photo' }, (photo) => (
            <RichFigure
                media={media}
                mediaIndex={photo.mediaIndex}
                compact={compact}
                showCaptions={showCaptions}
            />
        ))
        .with({ kind: 'plain' }, (plain) => <p className={richParagraph}>{plain.text}</p>)
        .exhaustive();

export interface RichAnswerRendererProps {
    readonly markdown: string;
    readonly media: readonly MediaAttachment[];
    readonly compact?: boolean;
    readonly showCaptions?: boolean;
}

/** Parses and renders stored rich-answer markdown with inline media and HostBridge links. */
export const RichAnswerRenderer = ({
    markdown,
    media,
    compact = false,
    showCaptions = true,
}: RichAnswerRendererProps) => {
    const blocks = useMemo(() => parseRichAnswerSnapshot(markdown, media), [markdown, media]);
    const unreferenced = useMemo(
        () => unreferencedSnapshotMediaIndexes(blocks, media.length),
        [blocks, media.length]
    );

    return (
        <div className={joinClassNames(richAnswer, compact && richAnswerCompact)}>
            {blocks.map((block, index) => (
                <RichBlockView
                    key={index}
                    block={block}
                    media={media}
                    compact={compact}
                    showCaptions={showCaptions}
                />
            ))}
            {unreferenced.map((mediaIndex) => (
                <RichFigure
                    key={mediaIndex}
                    media={media}
                    mediaIndex={mediaIndex}
                    compact={compact}
                    showCaptions={showCaptions}
                />
            ))}
        </div>
    );
};
