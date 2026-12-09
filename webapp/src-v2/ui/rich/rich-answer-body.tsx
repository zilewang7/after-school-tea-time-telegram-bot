import { useMemo, type ReactNode } from 'react';
import { match } from 'ts-pattern';
import type { MediaAttachment } from '../../contracts';
import { joinClassNames } from '../../shared';
import { RichCodeBlock } from './rich-code-block';
import {
    parseRichAnswer,
    richInlineOf,
    unreferencedMediaIndexes,
    type RichAnswerBlock,
} from './rich-answer-model';
import {
    richAnswer,
    richAnswerCompact,
    richCaption,
    richDivider,
    richFigure,
    richHeading,
    richList,
    richListItem,
    richParagraph,
    richQuote,
    richTable,
    richTableWrap,
} from './rich-text.module.css';
import { TelegramNodes } from './telegram-nodes';

/** Draws one picture/sticker/file of the version; supplied by the feature that owns media views */
export type RenderRichMedia = (media: MediaAttachment, compact: boolean) => ReactNode;

interface BlockContext {
    readonly media: readonly MediaAttachment[];
    readonly compact: boolean;
    readonly showCaptions: boolean;
    readonly renderMedia: RenderRichMedia;
}

const RichFigure = ({ mediaIndex, context }: { readonly mediaIndex: number; readonly context: BlockContext }) => {
    const item = context.media[mediaIndex];
    const caption = item?.caption ?? '';
    const captionNodes = useMemo(
        () => (context.showCaptions && caption !== '' ? richInlineOf(caption) : []),
        [context.showCaptions, caption]
    );
    if (item === undefined) return null;
    return (
        <figure className={richFigure}>
            {context.renderMedia(item, context.compact)}
            {captionNodes.length > 0 ? (
                <figcaption className={richCaption}>
                    <TelegramNodes nodes={captionNodes} />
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

const RichBlockView = ({ block, context }: { readonly block: RichAnswerBlock; readonly context: BlockContext }): ReactNode =>
    match(block)
        .with({ kind: 'paragraph' }, (paragraph) => (
            <div className={richParagraph}>
                <TelegramNodes nodes={paragraph.nodes} />
            </div>
        ))
        .with({ kind: 'heading' }, (heading) => {
            const HeadingTag = headingTagOf(heading.size);
            return (
                <HeadingTag className={richHeading}>
                    <TelegramNodes nodes={heading.nodes} />
                </HeadingTag>
            );
        })
        .with({ kind: 'pre' }, (pre) => <RichCodeBlock code={pre.text} language={pre.language} copyable={!context.compact} />)
        .with({ kind: 'list' }, (list) => {
            const items = list.items.map((item, index) => (
                <li key={index} className={richListItem} style={{ marginInlineStart: `${item.depth * 14}px` }}>
                    <TelegramNodes nodes={item.nodes} />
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
                    <RichBlockView key={index} block={inner} context={context} />
                ))}
            </blockquote>
        ))
        .with({ kind: 'table' }, (table) => (
            <div className={richTableWrap}>
                <table className={richTable}>
                    {table.header !== undefined ? (
                        <thead>
                            <tr>
                                {table.header.map((cell, index) => (
                                    <th key={index}>
                                        <TelegramNodes nodes={cell} />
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
                                        <TelegramNodes nodes={cell} />
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        ))
        .with({ kind: 'divider' }, () => <hr className={richDivider} />)
        .with({ kind: 'photo' }, (photo) => <RichFigure mediaIndex={photo.mediaIndex} context={context} />)
        .with({ kind: 'plain' }, (plain) => <div className={richParagraph}>{plain.text}</div>)
        .exhaustive();

export interface RichAnswerBodyProps {
    /** The version's stored `richAnswerMarkdown` */
    readonly markdown: string;
    readonly media: readonly MediaAttachment[];
    readonly renderMedia: RenderRichMedia;
    readonly compact?: boolean;
    readonly showCaptions?: boolean;
}

/** A rich answer snapshot laid out the way Telegram showed it, pictures in place. */
export const RichAnswerBody = ({ markdown, media, renderMedia, compact = false, showCaptions = true }: RichAnswerBodyProps) => {
    const blocks = useMemo(() => parseRichAnswer(markdown, media), [markdown, media]);
    const unreferenced = useMemo(() => unreferencedMediaIndexes(blocks, media.length), [blocks, media.length]);
    const context = useMemo<BlockContext>(
        () => ({ media, compact, showCaptions, renderMedia }),
        [media, compact, showCaptions, renderMedia]
    );

    return (
        <div className={joinClassNames(richAnswer, compact && richAnswerCompact)} data-rich-answer="">
            {blocks.map((block, index) => (
                <RichBlockView key={index} block={block} context={context} />
            ))}
            {unreferenced.map((mediaIndex) => (
                <RichFigure key={`media-${mediaIndex}`} mediaIndex={mediaIndex} context={context} />
            ))}
        </div>
    );
};
