import { useCallback, useMemo, useState } from 'react';
import type { ConversationTreeResponse } from '../../../api';
import { BatchResultNotice } from './batch-result-notice';
import { ConversationStatsPanel } from './conversation-stats-panel';
import { FlatView } from './flat-view';
import { ExportMenu } from './export-menu';
import { LinksForm } from './links-form';
import { ModelViewPanel } from './model-view-panel';
import { SelectionView } from './selection-view';
import { TreeView } from './tree-view';
import { useBatchExclusion } from './use-batch-exclusion';

/** 树 / 模型视角 / 统计: a local segment, not a route (tab switches own the URL) */
export type ConversationSegment = 'tree' | 'flat' | 'model' | 'stats';

type OpenPanel = 'none' | 'links' | 'export';

interface ConversationDetailViewProps {
    chatId: number;
    tree: ConversationTreeResponse;
    segment: ConversationSegment;
    isOwner: boolean;
    onSegmentChange: (segment: ConversationSegment) => void;
    // Re-reads the tree after an exclusion or a splice
    onChanged: () => void;
    models: readonly string[];
    // The chat's effective model, for the "follow the chat setting" option
    chatModel: string | null;
}

/** One conversation: the tree, its (owner-only) model view, its statistics, and the member-only actions */
export const ConversationDetailView = ({
    chatId,
    tree,
    segment,
    isOwner,
    onSegmentChange,
    onChanged,
    models,
    chatModel,
}: ConversationDetailViewProps) => {
    const member = tree.access === 'member';
    const canViewModel = member && isOwner;
    const [panel, setPanel] = useState<OpenPanel>('none');
    // Multi-select replaces the tree view; only members can exclude at all
    const [selecting, setSelecting] = useState(false);
    const batch = useBatchExclusion(chatId, tree.rootId, onChanged);

    const toggleLinks = useCallback(
        () => setPanel((current) => (current === 'links' ? 'none' : 'links')),
        []
    );
    const toggleExport = useCallback(
        () => setPanel((current) => (current === 'export' ? 'none' : 'export')),
        []
    );
    const closePanel = useCallback(() => setPanel('none'), []);
    const resetBatch = batch.reset;
    const enterSelection = useCallback(() => {
        resetBatch();
        setPanel('none');
        setSelecting(true);
    }, [resetBatch]);
    const exitSelection = useCallback(() => setSelecting(false), []);

    const segments = useMemo(
        () => (
            <div className="segment-control" role="tablist" aria-label="会话视图">
                <button
                    type="button"
                    role="tab"
                    aria-selected={segment === 'tree'}
                    className="segment"
                    onClick={() => onSegmentChange('tree')}
                >
                    树
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={segment === 'flat'}
                    className="segment"
                    onClick={() => onSegmentChange('flat')}
                >
                    平铺
                </button>
                {canViewModel && (
                    <button
                        type="button"
                        role="tab"
                        aria-selected={segment === 'model'}
                        className="segment"
                        onClick={() => onSegmentChange('model')}
                    >
                        模型视角
                    </button>
                )}
                <button
                    type="button"
                    role="tab"
                    aria-selected={segment === 'stats'}
                    className="segment"
                    onClick={() => onSegmentChange('stats')}
                >
                    统计
                </button>
            </div>
        ),
        [segment, onSegmentChange, canViewModel]
    );

    if (segment === 'flat') {
        return (
            <>
                {segments}
                <section className="section">
                    {tree.generating && (
                        <p className="hint">
                            <span className="generating-dot" aria-hidden="true" /> 有回复正在生成，每 5 秒自动刷新
                        </p>
                    )}
                    <FlatView chatId={chatId} tree={tree} />
                </section>
            </>
        );
    }

    if (segment === 'model' && canViewModel) {
        return (
            <>
                {segments}
                <ModelViewPanel
                    chatId={chatId}
                    rootId={tree.rootId}
                    nodes={tree.nodes}
                    chatModel={chatModel ?? '未知'}
                    models={models}
                />
            </>
        );
    }

    if (segment === 'stats') {
        return (
            <>
                {segments}
                <ConversationStatsPanel chatId={chatId} rootId={tree.rootId} />
            </>
        );
    }

    return (
        <>
            {segments}
            {member && !selecting && (
                <div className="filter-row">
                    <button type="button" className="button secondary" onClick={toggleLinks}>
                        拼接对话
                    </button>
                    <button type="button" className="button secondary" onClick={toggleExport}>
                        导出
                    </button>
                    <button type="button" className="button secondary" onClick={enterSelection}>
                        多选
                    </button>
                </div>
            )}
            {panel === 'links' && (
                <LinksForm chatId={chatId} rootId={tree.rootId} onAttached={onChanged} onClose={closePanel} />
            )}
            {panel === 'export' && <ExportMenu chatId={chatId} rootId={tree.rootId} />}
            {!selecting && <BatchResultNotice result={batch.result} />}

            <section className="section">
                {tree.generating && (
                    <p className="hint">
                        <span className="generating-dot" aria-hidden="true" /> 有回复正在生成，每 5 秒自动刷新
                    </p>
                )}
                {member && selecting ? (
                    <SelectionView tree={tree} batch={batch} onExit={exitSelection} />
                ) : (
                    <TreeView chatId={chatId} tree={tree} member={member} onChanged={onChanged} />
                )}
            </section>
        </>
    );
};
