import { useMemo } from 'react';
import type { BotNode, MemberUserNode, ObserverUserNode, ToolUsageView } from '../../contracts';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge } from '../../ui';
import { CollapsiblePanel } from './collapsible-panel';
import {
    branchToggleButton,
    detailInlineLink,
    errorText,
    foldBody,
    foldDetails,
    foldSummary,
    hintText,
    menuTriggerButton,
    nodeAuthor,
    nodeBodyLink,
    nodeBodyText,
    nodeDate,
    nodeHead,
    nodeNumber,
    nodeNumberExcluded,
    nodeQuote,
    nodeUsername,
    treeNode,
    treeNodeBot,
    treeNodeExcluded,
    treeNodeHighlighted,
    treeNodeSelected,
    treeNodeUser,
} from './conversations.module.css';
import { FoldableText } from './foldable-text';
import { MarkdownTextView } from './markdown-text-view';
import { MediaAttachmentView } from './media-attachment';
import { ReplyTargetBlock } from './reply-target-block';
import { RichAnswerView } from './rich-answer-view';
import { MAX_VISUAL_INDENT_DEPTH, treeEdgeLabelOf, type TreeRow } from './tree-layout';

const INDENT_STEP_PX = 12;
const ERROR_PREVIEW_CHARS = 200;

const numberLabelOf = (number: number | null): string => (number === null ? '┄' : `#${number}`);

const toolLineOf = (toolSummary: readonly ToolUsageView[]): string | null => {
    if (toolSummary.length === 0) return null;
    const parts = toolSummary.map(
        (tool) => `${tool.name} ×${tool.count}${tool.failed > 0 ? `（${tool.failed} 次失败）` : ''}`
    );
    return `工具 ${parts.join(' · ')}`;
};

const previewErrorOf = (text: string): string => {
    const characters = Array.from(text);
    return characters.length <= ERROR_PREVIEW_CHARS
        ? text
        : `${characters.slice(0, ERROR_PREVIEW_CHARS).join('')}…`;
};

const versionLabelOf = (node: BotNode): string | null => {
    const { versionCount, currentVersion } = node.reply;
    if (versionCount === 0) return null;
    return `v${currentVersion ?? versionCount}/${versionCount}`;
};

export interface TreeNodeRowProps {
    readonly row: TreeRow;
    readonly member: boolean;
    readonly isOwner: boolean;
    readonly collapsed: boolean;
    readonly selectedReplyId: number | null;
    readonly highlightedMessageId: number | null;
}

const BranchCollapseControl = ({
    messageId,
    collapsed,
    descendantCount,
    collapsible,
}: {
    readonly messageId: number;
    readonly collapsed: boolean;
    readonly descendantCount: number;
    readonly collapsible: boolean;
}) => {
    if (!collapsible || descendantCount === 0) return null;
    return (
        <button
            type="button"
            className={branchToggleButton}
            data-node-action="toggle-collapse"
            data-message-id={String(messageId)}
        >
            {collapsed
                ? `▸ 已折叠 ${descendantCount} 条后续消息（点击展开）`
                : `▾ 折叠分支 (${descendantCount})`}
        </button>
    );
};

const DepthIndicator = ({ actualDepth }: { readonly actualDepth: number }) =>
    actualDepth > MAX_VISUAL_INDENT_DEPTH ? (
        <Badge tone="neutral">L{actualDepth + 1}</Badge>
    ) : null;

const ObserverUserTreeRow = ({
    row,
    node,
    collapsed,
    highlighted,
}: {
    readonly row: TreeRow;
    readonly node: ObserverUserNode;
    readonly collapsed: boolean;
    readonly highlighted: boolean;
}) => {
    const edgeLabel = treeEdgeLabelOf(node.edge, row.parentNumber);
    const style = useMemo(() => ({ marginLeft: `${row.depth * INDENT_STEP_PX}px` }), [row.depth]);
    return (
        <article
            id={`conv-node-${node.messageId}`}
            data-message-id={String(node.messageId)}
            style={style}
            className={joinClassNames(
                treeNode,
                treeNodeUser,
                node.excluded && treeNodeExcluded,
                highlighted && treeNodeHighlighted
            )}
        >
            <div className={nodeHead}>
                <DepthIndicator actualDepth={row.actualDepth} />
                <span className={joinClassNames(nodeNumber, node.excluded && nodeNumberExcluded)}>
                    {numberLabelOf(node.number)}
                </span>
                {edgeLabel.badge !== null ? <Badge tone="neutral">{edgeLabel.badge}</Badge> : null}
                <span className={hintText}>
                    用户消息（仅成员可见{node.excluded ? '，已排除' : ''}）
                </span>
                <span className={nodeDate}>{formatDateTime(node.date)}</span>
            </div>
            <BranchCollapseControl
                messageId={node.messageId}
                collapsed={collapsed}
                descendantCount={row.descendantCount}
                collapsible={row.collapsible}
            />
        </article>
    );
};

const MemberUserTreeRow = ({
    row,
    node,
    member,
    collapsed,
    highlighted,
}: {
    readonly row: TreeRow;
    readonly node: MemberUserNode;
    readonly member: boolean;
    readonly collapsed: boolean;
    readonly highlighted: boolean;
}) => {
    const edgeLabel = treeEdgeLabelOf(node.edge, row.parentNumber);
    const style = useMemo(() => ({ marginLeft: `${row.depth * INDENT_STEP_PX}px` }), [row.depth]);
    const folded = node.excluded || node.deleted;

    const body = (
        <>
            {node.replyTo !== null ? <ReplyTargetBlock target={node.replyTo} /> : null}
            {node.annotations.length > 0 ? (
                <p className={hintText}>{node.annotations.join(' ')}</p>
            ) : null}
            {node.quote !== null ? <blockquote className={nodeQuote}>{node.quote}</blockquote> : null}
            {node.text !== null && node.text !== '' ? <FoldableText text={node.text} /> : null}
            {node.media.map((item) => (
                <MediaAttachmentView key={item.url} media={item} compact />
            ))}
            {node.previewMedia.map((preview) => (
                <MediaAttachmentView key={preview.url} media={preview} compact />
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

    const hasMenu = member || (node.text !== null && node.text !== '') || node.telegramLink !== null;

    return (
        <article
            id={`conv-node-${node.messageId}`}
            data-message-id={String(node.messageId)}
            style={style}
            className={joinClassNames(
                treeNode,
                treeNodeUser,
                node.excluded && treeNodeExcluded,
                highlighted && treeNodeHighlighted
            )}
        >
            <div className={nodeHead}>
                <DepthIndicator actualDepth={row.actualDepth} />
                <span className={joinClassNames(nodeNumber, node.excluded && nodeNumberExcluded)}>
                    {numberLabelOf(node.number)}
                </span>
                {edgeLabel.hint !== null ? <span className={hintText}>{edgeLabel.hint}</span> : null}
                {edgeLabel.badge !== null ? <Badge tone="neutral">{edgeLabel.badge}</Badge> : null}
                <span className={nodeAuthor}>{node.author.name}</span>
                {node.author.username !== null ? (
                    <span className={nodeUsername}>@{node.author.username}</span>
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

            {folded ? (
                <details className={foldDetails}>
                    <summary className={foldSummary}>展开内容</summary>
                    <div className={foldBody}>{body}</div>
                </details>
            ) : (
                body
            )}

            <BranchCollapseControl
                messageId={node.messageId}
                collapsed={collapsed}
                descendantCount={row.descendantCount}
                collapsible={row.collapsible}
            />
        </article>
    );
};

const BotTreeRow = ({
    row,
    node,
    member,
    isOwner,
    collapsed,
    selected,
    highlighted,
}: {
    readonly row: TreeRow;
    readonly node: BotNode;
    readonly member: boolean;
    readonly isOwner: boolean;
    readonly collapsed: boolean;
    readonly selected: boolean;
    readonly highlighted: boolean;
}) => {
    const reply = node.reply;
    const style = useMemo(() => ({ marginLeft: `${row.depth * INDENT_STEP_PX}px` }), [row.depth]);
    const edgeLabel = treeEdgeLabelOf(node.edge, row.parentNumber);
    const versionLabel = versionLabelOf(node);
    const toolLine = useMemo(
        () => (isOwner ? toolLineOf(reply.toolSummary) : null),
        [isOwner, reply.toolSummary]
    );
    const thinkingLength = useMemo(
        () => (reply.thinkingText === null ? 0 : Array.from(reply.thinkingText).length),
        [reply.thinkingText]
    );
    const hasRichSnapshot =
        reply.richAnswerMarkdown !== undefined && reply.richAnswerMarkdown.trim() !== '';
    const folded = node.excluded || node.deleted;
    const hasMenu = member || reply.versionCount > 0 || (reply.text !== null && reply.text !== '');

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
                reply.text === null || reply.text === '' ? (
                    <p className={hintText}>（无正文）</p>
                ) : (
                    <MarkdownTextView text={reply.text} fold={false} className={nodeBodyText} />
                )
            ) : (
                <button
                    type="button"
                    className={nodeBodyLink}
                    data-node-action="open-reply"
                    data-message-id={String(node.messageId)}
                >
                    {reply.text === null || reply.text === '' ? (
                        <p className={hintText}>（无正文，点开看版本详情）</p>
                    ) : (
                        <MarkdownTextView
                            text={reply.text}
                            fold={false}
                            interactive={false}
                            className={nodeBodyText}
                        />
                    )}
                </button>
            )}

            {!hasRichSnapshot
                ? reply.media.map((media) => (
                      <MediaAttachmentView key={media.url} media={media} compact />
                  ))
                : null}

            {reply.thinkingText !== null && reply.thinkingText !== '' ? (
                <CollapsiblePanel title="思考" summary={`${thinkingLength} 字`}>
                    <MarkdownTextView text={reply.thinkingText} foldLines={10} />
                </CollapsiblePanel>
            ) : null}

            {toolLine !== null ? <p className={hintText}>{toolLine}</p> : null}

            {reply.errorMessage !== null ? (
                <p className={errorText}>⚠ {previewErrorOf(reply.errorMessage)}</p>
            ) : null}
        </>
    );

    return (
        <article
            id={`conv-node-${node.messageId}`}
            data-message-id={String(node.messageId)}
            style={style}
            className={joinClassNames(
                treeNode,
                treeNodeBot,
                node.excluded && treeNodeExcluded,
                selected && treeNodeSelected,
                highlighted && treeNodeHighlighted
            )}
        >
            <div className={nodeHead}>
                <DepthIndicator actualDepth={row.actualDepth} />
                <span className={joinClassNames(nodeNumber, node.excluded && nodeNumberExcluded)}>
                    {numberLabelOf(node.number)}
                </span>
                {edgeLabel.hint !== null ? <span className={hintText}>{edgeLabel.hint}</span> : null}
                {edgeLabel.badge !== null ? <Badge tone="neutral">{edgeLabel.badge}</Badge> : null}
                <span className={nodeAuthor}>bot</span>
                {versionLabel !== null ? <Badge tone="accent">{versionLabel}</Badge> : null}
                {reply.versionCount === 0 ? <Badge tone="neutral">提示</Badge> : null}
                {reply.model !== null ? <span className={hintText}>{reply.model}</span> : null}
                {reply.wasStoppedByUser ? <Badge tone="warning">已停止</Badge> : null}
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

            {folded ? (
                <details className={foldDetails}>
                    <summary className={foldSummary}>展开内容</summary>
                    <div className={foldBody}>{body}</div>
                </details>
            ) : (
                body
            )}

            <BranchCollapseControl
                messageId={node.messageId}
                collapsed={collapsed}
                descendantCount={row.descendantCount}
                collapsible={row.collapsible}
            />
        </article>
    );
};

/** Renders one row of the conversation tree (observer user, member user, or bot reply). */
export const TreeNodeRow = ({
    row,
    member,
    isOwner,
    collapsed,
    selectedReplyId,
    highlightedMessageId,
}: TreeNodeRowProps) => {
    const highlighted = highlightedMessageId === row.node.messageId;
    if (row.node.kind === 'bot') {
        return (
            <BotTreeRow
                row={row}
                node={row.node}
                member={member}
                isOwner={isOwner}
                collapsed={collapsed}
                selected={selectedReplyId === row.node.messageId}
                highlighted={highlighted}
            />
        );
    }
    if (row.node.redacted) {
        return (
            <ObserverUserTreeRow
                row={row}
                node={row.node}
                collapsed={collapsed}
                highlighted={highlighted}
            />
        );
    }
    return (
        <MemberUserTreeRow
            row={row}
            node={row.node}
            member={member}
            collapsed={collapsed}
            highlighted={highlighted}
        />
    );
};
