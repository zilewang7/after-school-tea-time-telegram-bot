import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { match } from 'ts-pattern';
import {
    MESSAGE_ENTITY_LIMIT,
    entityBudgetOf,
    markdownToRendered,
    renderedToBotApiJson,
    renderedToClipboardPayload,
    splitRenderedForCopy,
    withQuoteStyle,
} from '../../../../tools-core/entity-convert';
import { renderedToIosMarkdown, renderedToTelegramMarkdown } from '../../../../tools-core/telegram-markdown';
import type { ChannelPlan, RenderedChunk, RenderedMarkdown } from '../../../../tools-core/types';
import { useHost } from '../../../host';
import { formatDateTime, joinClassNames } from '../../../shared';
import { Button, Card } from '../../../ui';
import {
    draftActions,
    draftStatus,
    errorText,
    hint,
    previewHead,
    previewMeta,
    previewMetaOver,
    quoteCheckbox,
    quoteToggle,
    quoteToggleLabel,
    sectionTitle,
    splitGrid,
    stack,
    utilityRow,
    warningNotice,
} from '../tools.module.css';
import { ChannelActions, type ChannelAction } from './channel-actions';
import { ChannelStatus } from './channel-status';
import { ChunkList } from './chunk-list';
import { EntityJson } from './entity-json';
import { MarkdownEditor, TELEGRAM_MAX_LENGTH } from './markdown-editor';
import { PreviewBubble } from './preview-bubble';
import { useCopyActions } from './use-copy-actions';
import { useForwardPreview } from './use-entity-conversion';
import { useLocalDraft } from './use-local-draft';

const SAMPLE_MARKDOWN = [
    '**粗体**、*斜体*、__下划线__、~~删除线~~、`行内代码`、[链接](https://example.com)',
    '',
    '> 引用一行',
    '',
    '```ts',
    'const answer = 42;',
    '```',
].join('\n');

const dialectLabelOf = (plan: ChannelPlan): string => (plan.markdownDialect === 'ios' ? 'iOS 方言' : 'Telegram 方言');

const withQuoteChoice = (rendered: RenderedMarkdown, collapsedQuotes: boolean): RenderedMarkdown =>
    collapsedQuotes ? withQuoteStyle(rendered, true) : rendered;

interface ForwardPanelProps {
    readonly plan: ChannelPlan;
}

/**
 * Direction 1: Markdown -> Telegram entities, live preview, smart >4096 chunk copy,
 * local draft persistence, and Bot API JSON export.
 */
export const ForwardPanel = ({ plan }: ForwardPanelProps) => {
    const host = useHost();
    const draft = useLocalDraft(SAMPLE_MARKDOWN);
    const [markdown, setMarkdown] = useState(() => draft.initialText);
    const [collapsedQuotes, setCollapsedQuotes] = useState(false);
    const resetKey = `${markdown}\0${plan.platform}\0${String(collapsedQuotes)}`;
    const [copiedChunkState, setCopiedChunkState] = useState<{
        readonly key: string;
        readonly index: number | null;
    }>({ key: '', index: null });
    const [utilityState, setUtilityState] = useState<{
        readonly key: string;
        readonly message: string | null;
    }>({ key: '', message: null });

    const copiedChunkIndex = copiedChunkState.key === resetKey ? copiedChunkState.index : null;
    const utilityMessage = utilityState.key === resetKey ? utilityState.message : null;

    const preview = useForwardPreview(markdown, collapsedQuotes);
    const { status, copyRich, copyPlainText, reportFailure, clearStatus } = useCopyActions();
    const hasContent = markdown.trim() !== '';
    const macosUnavailable = plan.platform === 'macos';

    useEffect(() => {
        clearStatus();
    }, [clearStatus, markdown, plan.platform, collapsedQuotes]);

    const previewMetaView = useMemo(() => {
        if (preview.kind !== 'ready') return null;
        const textLength = preview.rendered.text.length;
        const entities = preview.rendered.entities.length;
        const budget = entityBudgetOf(preview.rendered);
        const over = budget.parts > 1;
        return {
            label: over ? `${textLength} 字符 · 约 ${budget.parts} 条` : `${textLength} 字符 · ${entities} 个实体`,
            over,
            textLength,
            parts: budget.parts,
            entities,
            maxEntitiesPerPart: budget.maxEntitiesPerPart,
            entityRisk: budget.risk,
            entityOver: budget.over,
        };
    }, [preview]);

    const smartChunks = useMemo<readonly RenderedChunk[]>(() => {
        if (preview.kind !== 'ready') return [];
        return splitRenderedForCopy(preview.rendered);
    }, [preview]);

    const handleQuoteToggle = useCallback(
        (event: ChangeEvent<HTMLInputElement>) => setCollapsedQuotes(event.target.checked),
        []
    );

    const handleCopyRich = useCallback(() => {
        if (markdown.trim() === '') return;
        try {
            const payload = renderedToClipboardPayload(
                withQuoteChoice(markdownToRendered(markdown), collapsedQuotes),
                plan.target
            );
            copyRich(payload.html, payload.plainText);
        } catch {
            reportFailure('转换失败：这段 Markdown 无法生成富文本。');
        }
    }, [markdown, plan.target, collapsedQuotes, copyRich, reportFailure]);

    const handleCopyMarkdown = useCallback(() => {
        if (markdown.trim() === '') return;
        try {
            const rendered = withQuoteChoice(markdownToRendered(markdown), collapsedQuotes);
            const text =
                plan.markdownDialect === 'ios' ? renderedToIosMarkdown(rendered) : renderedToTelegramMarkdown(rendered);
            copyPlainText(text, `Markdown 文本（${dialectLabelOf(plan)}）`);
        } catch {
            reportFailure('转换失败：这段 Markdown 无法生成 Markdown 文本。');
        }
    }, [markdown, plan, collapsedQuotes, copyPlainText, reportFailure]);

    const handleCopyPlain = useCallback(() => {
        if (markdown.trim() === '') return;
        try {
            copyPlainText(markdownToRendered(markdown).text, '纯文本');
        } catch {
            reportFailure('转换失败：这段 Markdown 无法生成纯文本。');
        }
    }, [markdown, copyPlainText, reportFailure]);

    const handleCopyChunk = useCallback(
        (chunk: RenderedChunk) => {
            const chunkRendered: RenderedMarkdown = { text: chunk.text, entities: chunk.entities };
            if (plan.recommended === 'markdown') {
                const text =
                    plan.markdownDialect === 'ios'
                        ? renderedToIosMarkdown(chunkRendered)
                        : renderedToTelegramMarkdown(chunkRendered);
                copyPlainText(text, `第 ${chunk.index}/${chunk.total} 段（${dialectLabelOf(plan)}）`);
            } else if (plan.recommended === 'plain') {
                copyPlainText(chunk.text, `第 ${chunk.index}/${chunk.total} 段纯文本`);
            } else {
                const payload = renderedToClipboardPayload(chunkRendered, plan.target);
                copyRich(payload.html, payload.plainText);
            }
            setCopiedChunkState({ key: resetKey, index: chunk.index });
        },
        [copyPlainText, copyRich, plan, resetKey]
    );

    const handleSaveDraft = useCallback(() => {
        draft.saveDraft(markdown);
        setUtilityState({ key: resetKey, message: '草稿已保存到本机浏览器' });
    }, [draft, markdown, resetKey]);

    const handleClearDraft = useCallback(() => {
        draft.clearDraft();
        setUtilityState({ key: resetKey, message: '已清除本地草稿' });
    }, [draft, resetKey]);

    const handleResetSample = useCallback(() => {
        host.ui.haptic.selection();
        setMarkdown(SAMPLE_MARKDOWN);
    }, [host]);

    const handleCopyBotApiJson = useCallback(
        (json: string) => {
            copyPlainText(json, 'Bot API JSON');
        },
        [copyPlainText]
    );

    const handleExportBotApiJson = useCallback(
        (precomputedJson?: string) => {
            if (markdown.trim() === '') return;
            let json = precomputedJson;
            if (json === undefined) {
                try {
                    const rendered = withQuoteChoice(markdownToRendered(markdown), collapsedQuotes);
                    json = renderedToBotApiJson(rendered);
                } catch {
                    reportFailure('转换失败：无法生成 Bot API JSON。');
                    return;
                }
            }
            const jsonText = json;
            void host.files
                .download({
                    kind: 'text-blob',
                    text: jsonText,
                    fileName: 'telegram-entities.json',
                    mimeType: 'application/json',
                })
                .then((outcome) => {
                    if (outcome.status === 'started') {
                        host.ui.haptic.notify('success');
                        setUtilityState({ key: resetKey, message: '已导出 telegram-entities.json' });
                        return;
                    }
                    if (outcome.status === 'failed' && outcome.fallbackCopyRecommended) {
                        copyPlainText(jsonText, 'Bot API JSON（当前环境不支持下载，已改为复制）');
                    }
                });
        },
        [collapsedQuotes, copyPlainText, host, markdown, reportFailure, resetKey]
    );

    const handleExportButtonClick = useCallback(() => {
        handleExportBotApiJson();
    }, [handleExportBotApiJson]);

    const actions = useMemo<readonly ChannelAction[]>(
        () => [
            {
                id: 'rich-html',
                label: '复制富文本',
                hint: macosUnavailable
                    ? 'macOS 原生客户端不读 HTML 剪贴板'
                    : '到 Telegram 输入框粘贴，格式会保留',
                recommended: plan.recommended === 'rich-html',
                disabled: !hasContent,
                onSelect: handleCopyRich,
            },
            {
                id: 'markdown',
                label: '复制 Markdown 文本',
                hint: macosUnavailable
                    ? 'macOS 原生客户端不会转换 Markdown'
                    : `粘贴后由客户端按 ${dialectLabelOf(plan)} 转换`,
                recommended: plan.recommended === 'markdown',
                disabled: !hasContent,
                onSelect: handleCopyMarkdown,
            },
            {
                id: 'plain',
                label: '复制纯文本',
                hint: '不带格式，最保险的兜底',
                recommended: plan.recommended === 'plain',
                disabled: !hasContent,
                onSelect: handleCopyPlain,
            },
        ],
        [hasContent, macosUnavailable, plan, handleCopyRich, handleCopyMarkdown, handleCopyPlain]
    );

    return (
        <div className={splitGrid}>
            <Card>
                <div className={stack}>
                    <MarkdownEditor value={markdown} onChange={setMarkdown} />
                    <div className={draftActions}>
                        <Button variant="secondary" size="sm" disabled={!hasContent} onClick={handleSaveDraft}>
                            存为草稿
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            disabled={!hasContent}
                            onClick={handleExportButtonClick}
                        >
                            导出 Bot API JSON
                        </Button>
                        {draft.hasSavedDraft ? (
                            <Button variant="ghost" size="sm" onClick={handleClearDraft}>
                                清除草稿
                            </Button>
                        ) : null}
                        {markdown !== SAMPLE_MARKDOWN ? (
                            <Button variant="ghost" size="sm" onClick={handleResetSample}>
                                恢复示例
                            </Button>
                        ) : null}
                    </div>
                    {draft.savedAt !== null ? (
                        <p className={draftStatus}>本机草稿保存于 {formatDateTime(draft.savedAt)}</p>
                    ) : null}
                    {utilityMessage !== null ? (
                        <p role="status" className={utilityRow}>
                            {utilityMessage}
                        </p>
                    ) : null}
                </div>
            </Card>
            <Card>
                <div className={stack}>
                    <div className={previewHead}>
                        <h2 className={sectionTitle}>Telegram 预览</h2>
                        {previewMetaView !== null ? (
                            <span className={joinClassNames(previewMeta, previewMetaView.over && previewMetaOver)}>
                                {previewMetaView.label}
                            </span>
                        ) : null}
                    </div>
                    {match(preview)
                        .with({ kind: 'empty' }, () => (
                            <p className={hint}>输入 Markdown 后，这里会显示 Telegram 风格的预览。</p>
                        ))
                        .with({ kind: 'failed' }, () => (
                            <p className={errorText}>这段 Markdown 无法渲染，请检查内容。</p>
                        ))
                        .with({ kind: 'ready' }, ({ rendered, previewHtml }) => (
                            <>
                                <PreviewBubble html={previewHtml} />
                                {smartChunks.length > 1 ? (
                                    <ChunkList
                                        chunks={smartChunks}
                                        totalLength={rendered.text.length}
                                        copiedIndex={copiedChunkIndex}
                                        onCopyChunk={handleCopyChunk}
                                    />
                                ) : null}
                                <EntityJson
                                    rendered={rendered}
                                    onCopyJson={handleCopyBotApiJson}
                                    onExportJson={handleExportBotApiJson}
                                />
                            </>
                        ))
                        .exhaustive()}
                    {preview.kind === 'ready' && preview.hasQuote ? (
                        <label className={quoteToggle}>
                            <input
                                type="checkbox"
                                className={quoteCheckbox}
                                checked={collapsedQuotes}
                                onChange={handleQuoteToggle}
                            />
                            <span className={quoteToggleLabel}>折叠引用</span>
                            <span className={hint}>
                                把所有引用统一成可折叠引用；Desktop 粘贴时会按普通引用导入，粘贴后可在输入框里手动切换。
                            </span>
                        </label>
                    ) : null}
                    {previewMetaView !== null && previewMetaView.over ? (
                        <p className={hint}>
                            超过 {TELEGRAM_MAX_LENGTH} 字符，可直接用上方分段逐段复制，或整段粘贴由客户端自动拆分。
                        </p>
                    ) : null}
                    {previewMetaView !== null && previewMetaView.entityRisk ? (
                        <p className={warningNotice}>
                            {previewMetaView.over
                                ? `实体 ${previewMetaView.entities} 个；拆成约 ${previewMetaView.parts} 条后，其中一条最多约 ${previewMetaView.maxEntitiesPerPart} 个，${previewMetaView.entityOver ? '超出' : '接近'}单条上限（约 ${MESSAGE_ENTITY_LIMIT} 个）；${previewMetaView.entityOver ? '超出的部分发送时会被静默丢掉。' : '继续增加格式就可能被丢弃。'}`
                                : `实体 ${previewMetaView.entities} 个，${previewMetaView.entityOver ? '超出' : '接近'} Telegram 单条消息的实体上限（约 ${MESSAGE_ENTITY_LIMIT} 个）；超出的部分发送时可能被静默丢掉。`}
                        </p>
                    ) : null}
                    <ChannelActions actions={actions} />
                    <p className={hint}>{plan.note}</p>
                    <ChannelStatus status={status} />
                </div>
            </Card>
        </div>
    );
};
