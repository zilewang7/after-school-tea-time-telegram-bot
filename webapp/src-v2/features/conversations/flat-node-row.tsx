import { match } from 'ts-pattern';
import type { BotNode, MemberUserNode, ObserverUserNode, TreeNode } from '../../contracts';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge } from '../../ui';
import { CollapsiblePanel } from './collapsible-panel';
import {
    detailInlineLink,
    errorText,
    flatBubble,
    flatBubbleBot,
    flatBubbleExcluded,
    foldBody,
    foldDetails,
    foldSummary,
    hintText,
    menuTriggerButton,
    nodeAuthor,
    nodeBodyLink,
    nodeDate,
    nodeHead,
    nodeNumber,
    nodeNumberExcluded,
    nodeQuote,
    nodeUsername,
    treeNodeHighlighted,
    treeNodeSelected,
} from './conversations.module.css';
import { FoldableText } from './foldable-text';
import { MarkdownTextView } from './markdown-text-view';
import { MediaAttachmentView } from './media-attachment';
import { ReplyTargetBlock } from './reply-target-block';
import { RichAnswerView } from './rich-answer-view';

const numberLabelOf = (number: number | null): string | null =>
    number === null ? null : `#${number}`;

export interface FlatNodeRowProps {
    readonly node: TreeNode;
    readonly member: boolean;
    readonly selectedReplyId: number | null;
    readonly highlightedMessageId: number | null;
}

const MemberFlatBubble = ({
    node,
    member,
    highlighted,
}: {
    readonly node: MemberUserNode;
    readonly member: boolean;
    readonly highlighted: boolean;
}) => {
    const folded = node.excluded || node.deleted;
    const hasMenu = member || (node.text !== null && node.text !== '') || node.telegramLink !== null;
    const num = numberLabelOf(node.number);

    const head = (
        <div className={nodeHead}>
            <span className={nodeAuthor}>{node.author.name}</span>
            {node.author.username !== null ? (
                <span className={nodeUsername}>@{node.author.username}</span>
            ) : null}
            {num !== null ? (
                <span className={joinClassNames(nodeNumber, node.excluded && nodeNumberExcluded)}>
                    {num}
                </span>
            ) : null}
            {node.deleted ? <Badge tone="neutral">已删除</Badge> : null}
            {node.excluded ? <Badge tone="warning">已排除</Badge> : null}
            <span className={nodeDate}>{formatDateTime(node.date)}</span>
            {hasMenu ? (
                <button
                    type="button"
                    className={menuTriggerButton}
                    aria-label="消息操作"
                    data-node-action="open-menu"
                    data-message-id={String(node.messageId)}
                >
                    ⋯
                </button>
            ) : null}
        </div>
    );

    const body = (
        <>
            {node.replyTo !== null ? <ReplyTargetBlock target={node.replyTo} /> : null}
            {node.quote !== null ? <blockquote className={nodeQuote}>{node.quote}</blockquote> : null}
            {node.text !== null && node.text !== '' ? (
                <FoldableText text={node.text} foldLines={12} foldChars={800} />
            ) : null}
            {node.media.map((item) => (
                <MediaAttachmentView key={item.url} media={item} />
            ))}
            {node.previewMedia.map((preview) => (
                <MediaAttachmentView key={preview.url} media={preview} />
            ))}
            {node.media.length === 0 && node.mediaHint !== null ? (
                <p className={hintText}>[{node.mediaHint}]</p>
            ) : null}
            {node.linkPreview !== null ? (
                <CollapsiblePanel title="网页预览">
                    <FoldableText text={node.linkPreview} foldLines={10} />
                </CollapsiblePanel>
            ) : null}
            {node.ocrText !== null && node.ocrText !== '' ? (
                <CollapsiblePanel title="图片文字">
                    <FoldableText text={node.ocrText} foldLines={10} />
                </CollapsiblePanel>
            ) : null}
        </>
    );

    return (
        <article
            id={`conv-node-${node.messageId}`}
            data-message-id={String(node.messageId)}
            className={joinClassNames(
                flatBubble,
                node.excluded && flatBubbleExcluded,
                highlighted && treeNodeHighlighted
            )}
        >
            {head}
            {folded ? (
                <details className={foldDetails}>
                    <summary className={foldSummary}>展开内容</summary>
                    <div className={foldBody}>{body}</div>
                </details>
            ) : (
                body
            )}
        </article>
    );
};

const ObserverFlatBubble = ({
    node,
    highlighted,
}: {
    readonly node: ObserverUserNode;
    readonly highlighted: boolean;
}) => {
    const num = numberLabelOf(node.number);
    return (
        <article
            id={`conv-node-${node.messageId}`}
            data-message-id={String(node.messageId)}
            className={joinClassNames(
                flatBubble,
                node.excluded && flatBubbleExcluded,
                highlighted && treeNodeHighlighted
            )}
        >
            <div className={nodeHead}>
                <span className={hintText}>
                    用户消息（仅成员可见{num === null ? '' : ` · ${num}`}）
                </span>
                <span className={nodeDate}>{formatDateTime(node.date)}</span>
            </div>
        </article>
    );
};

const BotFlatBubble = ({
    node,
    member,
    selected,
    highlighted,
}: {
    readonly node: BotNode;
    readonly member: boolean;
    readonly selected: boolean;
    readonly highlighted: boolean;
}) => {
    const reply = node.reply;
    const folded = node.excluded || node.deleted;
    const hasRichSnapshot =
        reply.richAnswerMarkdown !== undefined && reply.richAnswerMarkdown.trim() !== '';
    const text = reply.text === null || reply.text === '' ? null : reply.text;
    const hasMenu = member || reply.versionCount > 0 || text !== null;
    const num = numberLabelOf(node.number);

    const head = (
        <div className={nodeHead}>
            <span className={nodeAuthor}>bot</span>
            {num !== null ? (
                <span className={joinClassNames(nodeNumber, node.excluded && nodeNumberExcluded)}>
                    {num}
                </span>
            ) : null}
            {reply.versionCount > 0 ? (
                <Badge tone="accent">
                    v{reply.currentVersion ?? reply.versionCount}/{reply.versionCount}
                </Badge>
            ) : null}
            {reply.model !== null ? <span className={hintText}>{reply.model}</span> : null}
            {node.deleted ? <Badge tone="neutral">已删除</Badge> : null}
            {node.excluded ? <Badge tone="warning">已排除</Badge> : null}
            <span className={nodeDate}>{formatDateTime(node.date)}</span>
            {hasMenu ? (
                <button
                    type="button"
                    className={menuTriggerButton}
                    aria-label="消息操作"
                    data-node-action="open-menu"
                    data-message-id={String(node.messageId)}
                >
                    ⋯
                </button>
            ) : null}
        </div>
    );

    const body = (
        <>
            {node.replyTo !== null ? <ReplyTargetBlock target={node.replyTo} /> : null}
            {hasRichSnapshot ? (
                <>
                    <RichAnswerView
                        markdown={reply.richAnswerMarkdown ?? ''}
                        media={reply.media}
                        fallbackText={reply.text}
                        compact
                        showCaptions={false}
                    />
                    {reply.versionCount > 0 ? (
                        <button
                            type="button"
                            className={detailInlineLink}
                            data-node-action="open-reply"
                            data-message-id={String(node.messageId)}
                        >
                            版本详情与诊断 ›
                        </button>
                    ) : null}
                </>
            ) : reply.versionCount === 0 ? (
                text === null ? (
                    <p className={hintText}>（无正文）</p>
                ) : (
                    <MarkdownTextView text={text} foldLines={12} foldChars={800} />
                )
            ) : (
                <button
                    type="button"
                    className={nodeBodyLink}
                    data-node-action="open-reply"
                    data-message-id={String(node.messageId)}
                >
                    {text === null ? (
                        <p className={hintText}>（无正文，点开看版本详情）</p>
                    ) : (
                        <MarkdownTextView text={text} foldLines={12} foldChars={800} interactive={false} />
                    )}
                </button>
            )}

            {!hasRichSnapshot
                ? reply.media.map((media) => <MediaAttachmentView key={media.url} media={media} />)
                : null}

            {reply.errorMessage !== null ? (
                <p className={errorText}>⚠ {reply.errorMessage}</p>
            ) : null}
        </>
    );

    return (
        <article
            id={`conv-node-${node.messageId}`}
            data-message-id={String(node.messageId)}
            className={joinClassNames(
                flatBubble,
                flatBubbleBot,
                node.excluded && flatBubbleExcluded,
                selected && treeNodeSelected,
                highlighted && treeNodeHighlighted
            )}
        >
            {head}
            {folded ? (
                <details className={foldDetails}>
                    <summary className={foldSummary}>展开内容</summary>
                    <div className={foldBody}>{body}</div>
                </details>
            ) : (
                body
            )}
        </article>
    );
};

/** Renders one chronological chat bubble in the flat conversation stream. */
export const FlatNodeRow = ({
    node,
    member,
    selectedReplyId,
    highlightedMessageId,
}: FlatNodeRowProps) => {
    const highlighted = highlightedMessageId === node.messageId;
    return match(node)
        .with({ kind: 'bot' }, (bot) => (
            <BotFlatBubble
                node={bot}
                member={member}
                selected={selectedReplyId === bot.messageId}
                highlighted={highlighted}
            />
        ))
        .with({ kind: 'user', redacted: true }, (user) => (
            <ObserverFlatBubble node={user} highlighted={highlighted} />
        ))
        .with({ kind: 'user', redacted: false }, (user) => (
            <MemberFlatBubble node={user} member={member} highlighted={highlighted} />
        ))
        .exhaustive();
};
