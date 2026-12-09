import { Fragment, useCallback, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { match } from 'ts-pattern';
import { useHost } from '../../host';
import { joinClassNames } from '../../shared';
import { RichCodeBlock } from './rich-code-block';
import { inlineCode, link, quote, quoteCollapsed, quoteToggle, spoiler, spoilerRevealed } from './rich-text.module.css';
import type { TelegramEntityNode, TelegramNode } from './telegram-nodes-model';

export interface TelegramNodesProps {
    readonly nodes: readonly TelegramNode[];
    /**
     * False inside a tappable preview (a tree row's open-reply button): links,
     * spoilers, quote toggles and copy buttons render without their controls
     */
    readonly interactive?: boolean;
}

/** `||spoiler||`: hidden until tapped, like Telegram */
const Spoiler = ({ children, interactive }: { readonly children: ReactNode; readonly interactive: boolean }) => {
    const [revealed, setRevealed] = useState(false);
    const reveal = useCallback(() => setRevealed(true), []);
    const handleKeyDown = useCallback(
        (event: KeyboardEvent<HTMLSpanElement>) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            reveal();
        },
        [reveal]
    );
    if (!interactive) return <span className={spoiler}>{children}</span>;
    return (
        <span
            className={joinClassNames(spoiler, revealed && spoilerRevealed)}
            data-rich-spoiler={revealed ? 'revealed' : 'hidden'}
            role={revealed ? undefined : 'button'}
            tabIndex={revealed ? undefined : 0}
            aria-label={revealed ? undefined : '显示剧透'}
            onClick={reveal}
            onKeyDown={handleKeyDown}
        >
            {children}
        </span>
    );
};

/** A text_link whose URL already passed the safety check; opened through the host */
const RichLink = ({
    url,
    children,
    interactive,
}: {
    readonly url: string;
    readonly children: ReactNode;
    readonly interactive: boolean;
}) => {
    const host = useHost();
    const handleClick = useCallback(
        (event: MouseEvent<HTMLAnchorElement>) => {
            event.preventDefault();
            host.navigation.openUrl(url);
        },
        [host, url]
    );
    if (!interactive) return <span className={link}>{children}</span>;
    return (
        <a href={url} rel="noopener noreferrer nofollow" className={link} onClick={handleClick}>
            {children}
        </a>
    );
};

/** expandable_blockquote: folded to about three lines, as Telegram shows it */
const ExpandableQuote = ({ children, interactive }: { readonly children: ReactNode; readonly interactive: boolean }) => {
    const [expanded, setExpanded] = useState(false);
    const toggle = useCallback(() => setExpanded((current) => !current), []);
    return (
        <blockquote className={quote} data-rich-quote={expanded ? 'expanded' : 'collapsed'}>
            <div className={expanded ? undefined : quoteCollapsed}>{children}</div>
            {interactive ? (
                <button type="button" className={quoteToggle} aria-expanded={expanded} onClick={toggle}>
                    {expanded ? '收起' : '展开'}
                </button>
            ) : null}
        </blockquote>
    );
};

const codeTextOf = (node: TelegramEntityNode): string =>
    node.children.map((child) => (child.kind === 'text' ? child.text : '')).join('');

const EntityView = ({ node, interactive }: { readonly node: TelegramEntityNode; readonly interactive: boolean }) => {
    const children = <TelegramNodes nodes={node.children} interactive={interactive} />;
    return match(node.type)
        .with('bold', () => <strong>{children}</strong>)
        .with('italic', () => <em>{children}</em>)
        .with('underline', () => <u>{children}</u>)
        .with('strikethrough', () => <s>{children}</s>)
        .with('spoiler', () => <Spoiler interactive={interactive}>{children}</Spoiler>)
        .with('code', () => <code className={inlineCode}>{codeTextOf(node)}</code>)
        .with('pre', () => <RichCodeBlock code={codeTextOf(node)} language={node.language ?? null} copyable={interactive} />)
        .with('text_link', () =>
            node.url === undefined ? (
                children
            ) : (
                <RichLink url={node.url} interactive={interactive}>
                    {children}
                </RichLink>
            )
        )
        .with('blockquote', () => <blockquote className={quote}>{children}</blockquote>)
        .with('expandable_blockquote', () => <ExpandableQuote interactive={interactive}>{children}</ExpandableQuote>)
        .exhaustive();
};

/** The node tree of `telegramNodesOf`, as React elements; text is never parsed as HTML */
export const TelegramNodes = ({ nodes, interactive = true }: TelegramNodesProps) => (
    <>
        {nodes.map((node, index) =>
            node.kind === 'text' ? (
                <Fragment key={index}>{node.text}</Fragment>
            ) : (
                <EntityView key={index} node={node} interactive={interactive} />
            )
        )}
    </>
);
