import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { match } from 'ts-pattern';
import type { ReplyAttachment, ReplyDetail, ReplyVersion, SourceView } from '../../../api';
import { CollapsibleSection } from '../../../components/collapsible-section';
import { MediaAttachmentView } from '../../../components/media-attachment-view';
import { FoldableText } from '../../../components/foldable-text';
import { useMe } from '../../../context/me-context';
import { formatDateTime } from '../../../format';
import { formatBytes } from '../../../format-metrics';
import { conversationPath } from '../../../routing/paths';
import { parseRichAnswer } from '../../../rich/rich-answer';
import { RichAnswerView } from '../../../rich/rich-answer-view';
import { ShareBar } from '../../../share/share-bar';
import type { ShareTarget } from '../../../share/share-link';
import { ReplyMetricsPanel } from './reply-metrics-panel';
import { ReplyToolsPanel } from './reply-tools-panel';
import { ReplyVersionPicker } from './reply-version-picker';
import { WidgetView } from './widget-view';

const THINKING_SUMMARY_CHARS = 10000;

const attachmentLabelOf = (kind: ReplyAttachment['kind']): string =>
    match(kind)
        .with('image', () => '图片')
        .with('sticker', () => '贴纸')
        .with('file', () => '文件')
        .with('widget', () => '组件')
        .exhaustive();

/** Attachments listed as text; the widget itself renders as a card below the body */
const listedAttachmentsOf = (version: ReplyVersion): ReplyAttachment[] =>
    version.attachments.filter((attachment) => attachment.kind !== 'widget');

const attachmentsTextOf = (attachments: readonly ReplyAttachment[]): string =>
    attachments
        .map(
            (attachment) =>
                `${attachmentLabelOf(attachment.kind)} · ${attachment.mimeType ?? '类型未知'} · ${formatBytes(attachment.sizeBytes)}`
        )
        .join('\n');

/** Deduplicated web sources from both search grounding and tool steps, for non-owners */
const publicSourcesOf = (version: ReplyVersion): SourceView[] => {
    const seen = new Set<string>();
    const sources: SourceView[] = [];
    for (const search of version.tools.searches) {
        for (const source of search.sources) {
            if (seen.has(source.uri)) continue;
            seen.add(source.uri);
            sources.push(source);
        }
    }
    for (const source of version.tools.sources) {
        if (seen.has(source.uri)) continue;
        seen.add(source.uri);
        sources.push(source);
    }
    return sources;
};

interface ReplyBodyProps {
    version: ReplyVersion;
    // A share opened this reply: land on the widget card
    focusWidget: boolean;
    isOwner: boolean;
}

const ReplyBody = ({ version, focusWidget, isOwner }: ReplyBodyProps) => {
    const attachments = useMemo(() => listedAttachmentsOf(version), [version]);
    const attachmentsText = useMemo(() => attachmentsTextOf(attachments), [attachments]);
    const publicSources = useMemo(() => publicSourcesOf(version), [version]);
    // The rendered PNG is what a failed iframe falls back to
    const widgetHasImage = useMemo(
        () => version.attachments.some((attachment) => attachment.kind === 'widget' && attachment.hasImage === true),
        [version.attachments]
    );
    const thinkingLength = useMemo(
        () => (version.thinkingText === null ? 0 : Array.from(version.thinkingText).length),
        [version.thinkingText]
    );
    // A v5.1 rich version keeps the answer as its delivered snapshot: its
    // pictures are blocks in that markdown, so the body renders the snapshot
    // instead of the clean text plus a row of attachments.
    const richBlocks = useMemo(
        () =>
            version.richAnswerMarkdown === undefined || version.richAnswerMarkdown === ''
                ? null
                : parseRichAnswer(version.richAnswerMarkdown, version.media),
        [version.richAnswerMarkdown, version.media]
    );
    return (
        <>
            {richBlocks !== null ? (
                richBlocks.length === 0 && version.media.length === 0 ? (
                    <p className="placeholder">这一版没有正文</p>
                ) : (
                    <RichAnswerView blocks={richBlocks} media={version.media} />
                )
            ) : version.text === '' ? (
                <p className="placeholder">这一版没有正文</p>
            ) : (
                <FoldableText text={version.text} foldLines={12} foldChars={900} />
            )}

            {richBlocks === null &&
                version.media.map((media) => <MediaAttachmentView key={media.url} media={media} />)}

            {version.thinkingText !== null && version.thinkingText !== '' && (
                <CollapsibleSection
                    title="思考"
                    summary={thinkingLength >= THINKING_SUMMARY_CHARS ? '已截断' : `${thinkingLength} 字`}
                >
                    <FoldableText text={version.thinkingText} foldLines={20} foldChars={2000} />
                </CollapsibleSection>
            )}

            {isOwner &&
                (version.tools.toolUsage.length > 0 ||
                    version.tools.calls.length > 0 ||
                    version.tools.callLog.length > 0 ||
                    version.tools.toolCallsTruncated > 0 ||
                    version.tools.sources.length > 0 ||
                    version.tools.searches.length > 0 ||
                    version.tools.codeInterpreter.length > 0) && (
                    <CollapsibleSection
                        title="工具"
                        summary={`${version.tools.toolUsage.reduce((total, tool) => total + tool.count, 0)} 次调用`}
                    >
                        <ReplyToolsPanel tools={version.tools} />
                    </CollapsibleSection>
                )}

            {!isOwner && publicSources.length > 0 && (
                <CollapsibleSection title="来源" summary={`${publicSources.length} 条`}>
                    <ul className="list compact">
                        {publicSources.map((source) => (
                            <li key={source.uri}>
                                <a href={source.uri} target="_blank" rel="noreferrer">
                                    {source.title ?? source.uri}
                                </a>
                            </li>
                        ))}
                    </ul>
                </CollapsibleSection>
            )}

            {version.widget !== undefined && (
                <WidgetView widget={version.widget} hasImage={widgetHasImage} autoFocus={focusWidget} />
            )}

            {version.media.length === 0 && attachments.length > 0 && (
                <CollapsibleSection title="附件" summary={`${attachments.length} 个`}>
                    <p className="prewrap hint">{attachmentsText}</p>
                </CollapsibleSection>
            )}

            {version.errorMessage !== null && <p className="error-text prewrap">⚠ {version.errorMessage}</p>}
            {version.wasStoppedByUser && <p className="hint">这一版被用户停止</p>}
            {isOwner && version.hasModelParts && <p className="hint">含模型签名 part（不回放）</p>}
        </>
    );
};

interface ReplyDetailViewProps {
    chatId: number;
    // The chat's name, for the share text
    chatName: string;
    reply: ReplyDetail;
    // A share opened this reply: land on the widget card
    focusWidget: boolean;
}

/** One bot reply: version chips, metrics and the full version body */
export const ReplyDetailView = ({ chatId, chatName, reply, focusWidget }: ReplyDetailViewProps) => {
    const { me } = useMe();
    const isOwner = me.isOwner;
    const defaultVersion = reply.currentVersion ?? reply.versionCount;
    const [selected, setSelected] = useState<number | null>(defaultVersion >= 1 ? defaultVersion : null);

    const versionNumbers = useMemo(
        () => reply.versions.map((_, index) => index + 1),
        [reply.versions]
    );
    const version = useMemo(
        () => (selected === null ? null : (reply.versions[selected - 1] ?? null)),
        [reply.versions, selected]
    );
    const conversationLink = useMemo(
        () => (reply.rootId === null ? null : conversationPath(chatId, reply.rootId)),
        [chatId, reply.rootId]
    );
    // A reply share pins the selected version
    const shareTarget = useMemo<ShareTarget | null>(
        () =>
            version === null
                ? null
                : { kind: 'reply', chatId, firstMessageId: reply.firstMessageId, versionId: version.versionId },
        [chatId, reply.firstMessageId, version]
    );

    if (reply.versions.length === 0) {
        return (
            <section className="section">
                <p className="placeholder">
                    {reply.generating ? '正在生成，还没有可看的版本' : '这条回复没有留下版本'}
                </p>
            </section>
        );
    }

    return (
        <>
            <section className="section">
                <ReplyVersionPicker
                    versionNumbers={versionNumbers}
                    selected={selected}
                    current={reply.currentVersion}
                    onSelect={setSelected}
                />
                {version !== null && selected !== null && shareTarget !== null && (
                    // Keyed by version: each version has its own share link and state
                    <ShareBar
                        key={version.versionId}
                        target={shareTarget}
                        chatName={chatName}
                        versionLabel={selected}
                        confirmMessage={null}
                    />
                )}
                {version === null ? (
                    <p className="placeholder">选择一个版本</p>
                ) : (
                    <>
                        <p className="badges">
                            <span className="badge accent">{version.model ?? '模型未知'}</span>
                            <span className="badge">{formatDateTime(version.createdAt)}</span>
                            {isOwner && reply.commandType !== null && (
                                <span className="badge">{reply.commandType}</span>
                            )}
                            {reply.generating && <span className="badge warning">生成中</span>}
                        </p>
                        {isOwner &&
                            (version.metrics === null ? (
                                <p className="hint">这一版没有指标（生成于指标上线之前，或指标写入失败）</p>
                            ) : (
                                <CollapsibleSection title="回复指标与调试" summary={null}>
                                    <ReplyMetricsPanel metrics={version.metrics} />
                                </CollapsibleSection>
                            ))}
                    </>
                )}
            </section>

            {version !== null && (
                <section className="section">
                    <h2 className="section-title">正文</h2>
                    <ReplyBody version={version} focusWidget={focusWidget} isOwner={isOwner} />
                </section>
            )}

            {conversationLink !== null && (
                <section className="section">
                    <ul className="list">
                        <li>
                            <Link className="list-link" to={conversationLink}>
                                <span className="list-title">
                                    <span>所在会话</span>
                                    <span className="chevron" aria-hidden="true">
                                        ›
                                    </span>
                                </span>
                            </Link>
                        </li>
                    </ul>
                </section>
            )}
        </>
    );
};
