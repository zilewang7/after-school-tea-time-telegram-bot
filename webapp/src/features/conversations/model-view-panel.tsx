import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { match } from 'ts-pattern';
import type {
    MemberUserNode,
    ModelView,
    ModelViewPart,
    ModelViewTurn,
    TreeNode,
} from '../../contracts';
import { usePanelApi } from '../../query';
import { formatDateTime } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import { CodeBlock } from './code-block';
import { CollapsiblePanel } from './collapsible-panel';
import {
    conversationQueryKeys,
    describeReadFailureMessage,
    fetchModelView,
    type ModelViewQuery,
} from './conversation-api';
import {
    fieldGroup,
    fieldLabel,
    headerBadges,
    hintText,
    inlineRow,
    loadingRow,
    modelTurnCard,
    modelTurnList,
    pageStack,
    runtimeHighlight,
    selectInput,
    textInput,
} from './conversations.module.css';
import { FoldableText } from './foldable-text';
import { compactList, toolUsageLine } from './reply-detail.module.css';

const RUNTIME_MARKER = '[system] 运行时信息：';
const LATEST_OPTION = 'latest';
const CHAT_DEFAULT_MODEL = '__chat_default__';
const CUSTOM_MODEL_OPTION = '__custom__';
const EXCERPT_CHARS = 24;

const roleLabel = (role: ModelViewTurn['role']): string =>
    match(role)
        .returnType<string>()
        .with('user', () => '用户')
        .with('assistant', () => '模型')
        .with('system', () => '系统')
        .exhaustive();

const addendumSummaryOf = (data: ModelView): string => {
    const templates =
        data.addendumTemplates.length === 0 ? '无模板' : `${data.addendumTemplates.length} 个模板`;
    return data.addendumCustom ? `${templates} · 自定义` : templates;
};

const splitRuntime = (text: string): { readonly body: string; readonly runtime: string | null } => {
    const index = text.indexOf(RUNTIME_MARKER);
    if (index < 0) return { body: text, runtime: null };
    return { body: text.slice(0, index).trimEnd(), runtime: text.slice(index) };
};

const excerptOf = (text: string | null): string => {
    if (text === null) return '（无正文）';
    const characters = Array.from(text.replace(/\s+/g, ' ').trim());
    return characters.length <= EXCERPT_CHARS
        ? characters.join('')
        : `${characters.slice(0, EXCERPT_CHARS).join('')}…`;
};

const userMessagesOf = (nodes: readonly TreeNode[]): MemberUserNode[] =>
    nodes
        .filter((node): node is MemberUserNode => node.kind === 'user' && !node.redacted)
        .sort((left, right) => left.messageId - right.messageId);

const ModelPart = ({
    part,
    highlightRuntime,
}: {
    readonly part: ModelViewPart;
    readonly highlightRuntime: boolean;
}) => {
    if (part.type !== 'text') return <p className={hintText}>[{part.text}]</p>;
    if (!highlightRuntime) return <FoldableText text={part.text} foldLines={10} />;
    const { body, runtime } = splitRuntime(part.text);
    return (
        <>
            {body !== '' ? <FoldableText text={body} foldLines={10} /> : null}
            {runtime !== null ? (
                <div className={runtimeHighlight}>
                    <FoldableText text={runtime} foldLines={20} foldChars={1200} />
                </div>
            ) : null}
        </>
    );
};

export interface ModelViewPanelProps {
    readonly chatId: number;
    readonly rootId: number;
    readonly nodes: readonly TreeNode[];
    readonly chatModel: string;
    readonly models: readonly string[];
}

/** Owner-only Model View: reconstructs the exact context a retry would send right now. */
export const ModelViewPanel = ({
    chatId,
    rootId,
    nodes,
    chatModel,
    models,
}: ModelViewPanelProps) => {
    const api = usePanelApi();
    const userMessages = useMemo(() => userMessagesOf(nodes), [nodes]);

    const [modelChoice, setModelChoice] = useState<string>(CHAT_DEFAULT_MODEL);
    const [customModel, setCustomModel] = useState('');
    const [atDraft, setAtDraft] = useState<number | null>(null);
    const [appliedQuery, setAppliedQuery] = useState<ModelViewQuery>({ at: null, asModel: null });

    const modelError = useMemo(() => {
        if (modelChoice !== CUSTOM_MODEL_OPTION) return null;
        return customModel.trim() === '' ? '请输入自定义模型 ID' : null;
    }, [modelChoice, customModel]);

    const modelViewQuery = useQuery({
        queryKey: conversationQueryKeys.modelView(chatId, rootId, appliedQuery),
        queryFn: ({ signal }) => fetchModelView(api, chatId, rootId, appliedQuery, signal),
    });

    const handleModelChoiceChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        setModelChoice(event.target.value);
    }, []);

    const handleCustomModelChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setCustomModel(event.target.value);
    }, []);

    const handleAtChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        const value = event.target.value;
        setAtDraft(value === LATEST_OPTION ? null : Number(value));
    }, []);

    const handleApply = useCallback(() => {
        if (modelError !== null) return;
        const asModel =
            modelChoice === CHAT_DEFAULT_MODEL
                ? null
                : modelChoice === CUSTOM_MODEL_OPTION
                  ? customModel.trim()
                  : modelChoice;
        setAppliedQuery({ at: atDraft, asModel });
    }, [modelError, modelChoice, customModel, atDraft]);

    const data = modelViewQuery.data ?? null;

    const lastUserTurnIndex = useMemo(() => {
        if (data === null) return -1;
        for (let index = data.turns.length - 1; index >= 0; index -= 1) {
            if (data.turns[index]?.role === 'user') return index;
        }
        return -1;
    }, [data]);

    const handleRetry = useCallback(() => {
        void modelViewQuery.refetch();
    }, [modelViewQuery]);

    return (
        <div className={pageStack}>
            <Card>
                <div className={pageStack}>
                    <p className={hintText}>
                        等同于现在对一条回复点重试：重新构建上下文，不是当时请求的快照（媒体、缓存与设置都可能已经变化）。
                    </p>

                    <div className={fieldGroup}>
                        <label htmlFor="kob-model-view-model" className={fieldLabel}>
                            模型
                        </label>
                        <select
                            id="kob-model-view-model"
                            className={selectInput}
                            value={modelChoice}
                            disabled={modelViewQuery.isFetching}
                            onChange={handleModelChoiceChange}
                        >
                            <option value={CHAT_DEFAULT_MODEL}>本聊天的模型（当前为 {chatModel}）</option>
                            {models.map((modelId) => (
                                <option key={modelId} value={modelId}>
                                    {modelId}
                                </option>
                            ))}
                            <option value={CUSTOM_MODEL_OPTION}>自定义模型 ID…</option>
                        </select>
                        {modelChoice === CUSTOM_MODEL_OPTION ? (
                            <input
                                type="text"
                                className={textInput}
                                value={customModel}
                                placeholder="例如 gemini-2.5-pro"
                                aria-label="自定义模型 ID"
                                onChange={handleCustomModelChange}
                            />
                        ) : null}
                    </div>

                    <div className={fieldGroup}>
                        <label htmlFor="kob-model-view-at" className={fieldLabel}>
                            看哪条消息的重试
                        </label>
                        <select
                            id="kob-model-view-at"
                            className={selectInput}
                            value={atDraft === null ? LATEST_OPTION : String(atDraft)}
                            onChange={handleAtChange}
                        >
                            <option value={LATEST_OPTION}>最新一条（默认）</option>
                            {userMessages.map((node) => (
                                <option key={node.messageId} value={String(node.messageId)}>
                                    #{node.number ?? '—'} {node.author.name}：{excerptOf(node.text)}
                                </option>
                            ))}
                        </select>
                    </div>

                    <div className={inlineRow}>
                        <Button
                            variant="primary"
                            size="sm"
                            loading={modelViewQuery.isFetching}
                            disabled={modelError !== null}
                            onClick={handleApply}
                        >
                            重新计算
                        </Button>
                        {modelError !== null ? <span className={hintText}>{modelError}</span> : null}
                    </div>
                </div>
            </Card>

            {modelViewQuery.isPending ? (
                <div className={loadingRow}>
                    <Spinner size="sm" label="计算模型视角" />
                    <span>正在构建模型视角…</span>
                </div>
            ) : modelViewQuery.isError || data === null ? (
                <ErrorState
                    title="无法加载模型视角"
                    message={describeReadFailureMessage(modelViewQuery.error)}
                    onRetry={handleRetry}
                    retrying={modelViewQuery.isFetching}
                />
            ) : (
                <>
                    <Card>
                        <div className={pageStack}>
                            <div className={headerBadges}>
                                <Badge tone="accent">{data.model}</Badge>
                                {data.asModel ? <Badge tone="neutral">换个模型看</Badge> : null}
                                {data.excludedReplyId !== null ? (
                                    <Badge tone="neutral">
                                        已排除重试的那条回复 #{data.excludedReplyId}
                                    </Badge>
                                ) : null}
                            </div>
                            <p className={hintText}>
                                重算于 {formatDateTime(data.computedAt)} · 触发消息 #{data.at}
                            </p>

                            <CollapsiblePanel
                                title="静态头"
                                summary={`${Array.from(data.systemPrompt).length} 字`}
                            >
                                <CodeBlock code={data.systemPrompt} language="system-prompt" />
                            </CollapsiblePanel>

                            <CollapsiblePanel
                                title="本轮声明的工具"
                                summary={data.tools.length === 0 ? '无' : `${data.tools.length} 个`}
                            >
                                {data.tools.length === 0 ? (
                                    <p className={hintText}>本轮没有声明工具</p>
                                ) : (
                                    <p className={toolUsageLine}>{data.tools.join(' · ')}</p>
                                )}
                            </CollapsiblePanel>

                            <CollapsiblePanel title="附加提示词" summary={addendumSummaryOf(data)}>
                                {data.addendumTemplates.length === 0 ? (
                                    <p className={hintText}>本次不加载提示词模板</p>
                                ) : (
                                    <ul className={compactList}>
                                        {data.addendumTemplates.map((template) => (
                                            <li key={template.id}>
                                                {template.name}（#{template.id}）
                                            </li>
                                        ))}
                                    </ul>
                                )}
                                <p className={hintText}>
                                    {data.addendumCustom
                                        ? '另有本会话的自定义附加提示词'
                                        : '没有自定义附加提示词'}
                                </p>
                            </CollapsiblePanel>

                            <CollapsiblePanel title="编号对照" summary={`${data.numbers.length} 条`}>
                                <ul className={compactList}>
                                    {data.numbers.map((entry) => (
                                        <li key={entry.number}>
                                            #{entry.number} → messageId {entry.messageId}
                                        </li>
                                    ))}
                                </ul>
                            </CollapsiblePanel>
                        </div>
                    </Card>

                    <Card>
                        <div className={pageStack}>
                            <strong>模型看到的上下文（{data.turns.length} 个 turn）</strong>
                            {data.turns.length === 0 ? (
                                <EmptyState title="上下文是空的" />
                            ) : (
                                <ul className={modelTurnList}>
                                    {data.turns.map((turn, index) => (
                                        <li key={`${turn.role}-${index}`} className={modelTurnCard}>
                                            <div className={headerBadges}>
                                                <Badge tone={turn.role === 'user' ? 'accent' : 'neutral'}>
                                                    {roleLabel(turn.role)}
                                                </Badge>
                                                <span className={hintText}>{turn.parts.length} 段</span>
                                            </div>
                                            {turn.parts.map((part, partIndex) => (
                                                <ModelPart
                                                    key={`${turn.role}-${index}-${partIndex}`}
                                                    part={part}
                                                    highlightRuntime={
                                                        index === lastUserTurnIndex &&
                                                        partIndex === turn.parts.length - 1
                                                    }
                                                />
                                            ))}
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                    </Card>
                </>
            )}
        </div>
    );
};
