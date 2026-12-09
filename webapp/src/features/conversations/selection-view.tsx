import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
    ConversationTreeResponse,
    ExclusionBatchAction,
    TreeNode,
} from '../../contracts';
import { useHost, useHostActions } from '../../host';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, EmptyState } from '../../ui';
import {
    hintText,
    nodeAuthor,
    nodeDate,
    nodeNumber,
    nodeNumberExcluded,
    noticeBox,
    noticeWarning,
    pageStack,
    selectionBar,
    selectionBarActions,
    selectionBarStatus,
    selectionCheck,
    selectionCheckChecked,
    selectionQuickRow,
    selectionRowButton,
    selectionRowButtonChecked,
    selectionSummary,
} from './conversations.module.css';
import {
    emptySelection,
    MAX_BATCH_MESSAGES,
    selectAllCapped,
    selectedCountOf,
    selectExcludedCapped,
    selectIdsWithCap,
    selectionGroupsOf,
    selectionSummaryOf,
    selectUnexcludedCapped,
    toggleSelectedWithCap,
} from './selection-mode';
import { layoutTree, type TreeRow } from './tree-layout';
import { VirtualizableList } from './virtualizable-list';

const INDENT_STEP_PX = 12;

const numberLabelOf = (number: number | null): string => (number === null ? '┄' : `#${number}`);

const authorLabelOf = (node: TreeNode): string => {
    if (node.kind === 'bot') return 'bot';
    return node.redacted ? '用户消息' : node.author.name;
};

const deletedOf = (node: TreeNode): boolean => {
    if (node.kind === 'bot') return node.deleted;
    return node.redacted ? false : node.deleted;
};

const confirmTextOf = (action: ExclusionBatchAction, count: number): string =>
    action === 'exclude'
        ? `排除所选 ${count} 条消息后，它们不再进入模型上下文（对整个聊天生效），之后可以恢复。确定排除？`
        : `恢复所选 ${count} 条消息后，它们会重新进入模型上下文（对整个聊天生效），之后也可以再排除。确定恢复？`;

export interface SelectionViewProps {
    readonly tree: ConversationTreeResponse;
    readonly initialSelectedIds?: readonly number[];
    readonly pending: boolean;
    readonly failureMessage: string | null;
    readonly onClearFailure: () => void;
    readonly onSubmit: (action: ExclusionBatchAction, messageIds: readonly number[]) => Promise<boolean>;
    readonly onExit: () => void;
}

/**
 * Multi-select batch exclusion view with 100-item safe cap, quick filter chips,
 * HostBridge L2 confirm, and Telegram MainButton/SecondaryButton arbitration.
 */
export const SelectionView = ({
    tree,
    initialSelectedIds,
    pending,
    failureMessage,
    onClearFailure,
    onSubmit,
    onExit,
}: SelectionViewProps) => {
    const host = useHost();
    const hostActions = useHostActions();
    const [selected, setSelected] = useState<ReadonlySet<number>>(() =>
        initialSelectedIds !== undefined && initialSelectedIds.length > 0
            ? selectIdsWithCap(initialSelectedIds).next
            : emptySelection()
    );
    const [capNotice, setCapNotice] = useState<string | null>(null);
    const [preferredAction, setPreferredAction] = useState<ExclusionBatchAction>('exclude');

    const rows = useMemo(() => layoutTree(tree.nodes), [tree.nodes]);
    const groups = useMemo(() => selectionGroupsOf(selected, tree.nodes), [selected, tree.nodes]);
    const selectedCount = selectedCountOf(groups);

    const activeAction: ExclusionBatchAction = useMemo(() => {
        if (groups.excludable.length > 0 && groups.restorable.length === 0) return 'exclude';
        if (groups.restorable.length > 0 && groups.excludable.length === 0) return 'restore';
        return preferredAction;
    }, [groups.excludable.length, groups.restorable.length, preferredAction]);

    const activeIds = activeAction === 'exclude' ? groups.excludable : groups.restorable;

    const notifyCapped = useCallback(() => {
        const message = `单次最多操作 ${MAX_BATCH_MESSAGES} 条，已选前 ${MAX_BATCH_MESSAGES} 条`;
        setCapNotice(message);
        host.ui.haptic.notify('warning');
        host.ui.toast({ message, tone: 'warning' });
    }, [host]);

    const handleToggle = useCallback(
        (messageId: number) => {
            host.ui.haptic.selection();
            setSelected((current) => {
                const outcome = toggleSelectedWithCap(current, messageId);
                if (outcome.capped) {
                    notifyCapped();
                } else {
                    setCapNotice(null);
                }
                return outcome.next;
            });
        },
        [host, notifyCapped]
    );

    const applyBulk = useCallback(
        (outcome: { readonly next: ReadonlySet<number>; readonly capped: boolean }) => {
            host.ui.haptic.selection();
            setSelected(outcome.next);
            if (outcome.capped) {
                notifyCapped();
            } else {
                setCapNotice(null);
            }
        },
        [host, notifyCapped]
    );

    const handleSelectAll = useCallback(
        () => applyBulk(selectAllCapped(tree.nodes)),
        [applyBulk, tree.nodes]
    );
    const handleSelectUnexcluded = useCallback(
        () => applyBulk(selectUnexcludedCapped(tree.nodes)),
        [applyBulk, tree.nodes]
    );
    const handleSelectExcluded = useCallback(
        () => applyBulk(selectExcludedCapped(tree.nodes)),
        [applyBulk, tree.nodes]
    );
    const handleClear = useCallback(() => {
        host.ui.haptic.selection();
        setSelected(emptySelection());
        setCapNotice(null);
    }, [host]);

    const handleExit = useCallback(() => {
        if (!pending) onExit();
    }, [pending, onExit]);

    const runAction = useCallback(
        (action: ExclusionBatchAction, ids: readonly number[]) => {
            if (pending || ids.length === 0) return;
            const confirmLabel =
                action === 'exclude' ? `排除 ${ids.length} 条` : `恢复 ${ids.length} 条`;
            void host.ui
                .confirm({
                    title: action === 'exclude' ? '批量排除消息' : '批量恢复消息',
                    message: confirmTextOf(action, ids.length),
                    confirmLabel,
                    intent: action === 'exclude' ? 'destructive' : 'default',
                    level: 'L2',
                })
                .then((outcome) => {
                    if (!outcome.confirmed) return;
                    void onSubmit(action, ids).then((succeeded) => {
                        if (succeeded) onExit();
                    });
                });
        },
        [pending, host, onSubmit, onExit]
    );

    const handlePrimarySubmit = useCallback(() => {
        runAction(activeAction, activeIds);
    }, [runAction, activeAction, activeIds]);

    // Push BackButton interceptor so Back exits multi-select cleanly
    useEffect(
        () =>
            host.navigation.pushBackInterceptor(() => {
                if (!pending) onExit();
                return true;
            }),
        [host, pending, onExit]
    );

    // Bridge Telegram MainButton & SecondaryButton while multi-select is active
    useEffect(() => {
        const primaryHandle = host.actions.pushPrimary({
            text:
                activeAction === 'exclude'
                    ? `排除所选 ${groups.excludable.length} 条`
                    : `恢复所选 ${groups.restorable.length} 条`,
            enabled: activeIds.length > 0 && !pending,
            loading: pending,
            tone: activeAction === 'exclude' ? 'destructive' : 'primary',
            onClick: handlePrimarySubmit,
        });
        const secondaryHandle = host.actions.pushSecondary({
            text: '退出多选',
            enabled: !pending,
            position: 'left',
            tone: 'secondary',
            onClick: handleExit,
        });
        return () => {
            primaryHandle.pop();
            secondaryHandle.pop();
        };
    }, [
        host,
        activeAction,
        activeIds.length,
        groups.excludable.length,
        groups.restorable.length,
        pending,
        handlePrimarySubmit,
        handleExit,
    ]);

    const getRowKey = useCallback((row: TreeRow) => row.node.messageId, []);

    const renderRow = useCallback(
        (row: TreeRow) => {
            const node = row.node;
            const checked = selected.has(node.messageId);
            const summary = selectionSummaryOf(node);
            return (
                <div style={{ marginLeft: `${row.depth * INDENT_STEP_PX}px` }}>
                    <button
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        className={joinClassNames(
                            selectionRowButton,
                            checked && selectionRowButtonChecked
                        )}
                        onClick={() => handleToggle(node.messageId)}
                    >
                        <span
                            className={joinClassNames(
                                selectionCheck,
                                checked && selectionCheckChecked
                            )}
                            aria-hidden="true"
                        >
                            {checked ? '✓' : ''}
                        </span>
                        <span className={joinClassNames(nodeNumber, node.excluded && nodeNumberExcluded)}>
                            {numberLabelOf(node.number)}
                        </span>
                        <span className={nodeAuthor}>{authorLabelOf(node)}</span>
                        {node.excluded ? <Badge tone="warning">已排除</Badge> : null}
                        {deletedOf(node) ? <Badge tone="neutral">已删除</Badge> : null}
                        <span className={nodeDate}>{formatDateTime(node.date)}</span>
                        {summary !== null ? (
                            <span className={selectionSummary}>{summary}</span>
                        ) : null}
                    </button>
                </div>
            );
        },
        [selected, handleToggle]
    );

    const hasBothStates = groups.excludable.length > 0 && groups.restorable.length > 0;

    return (
        <div className={pageStack}>
            <p className={hintText}>
                点击行勾选。单次最多批量操作 {MAX_BATCH_MESSAGES} 条消息（全选会自动截取前 {MAX_BATCH_MESSAGES} 条）。
            </p>

            <div className={selectionQuickRow}>
                <Button variant="secondary" size="sm" disabled={pending} onClick={handleSelectAll}>
                    全选
                </Button>
                <Button
                    variant="secondary"
                    size="sm"
                    disabled={pending}
                    onClick={handleSelectUnexcluded}
                >
                    选未排除
                </Button>
                <Button
                    variant="secondary"
                    size="sm"
                    disabled={pending}
                    onClick={handleSelectExcluded}
                >
                    选已排除
                </Button>
                <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending || selectedCount === 0}
                    onClick={handleClear}
                >
                    清空
                </Button>
            </div>

            {capNotice !== null ? (
                <div className={joinClassNames(noticeBox, noticeWarning)} role="status">
                    <span>{capNotice}</span>
                </div>
            ) : null}

            {failureMessage !== null ? (
                <div className={joinClassNames(noticeBox, noticeWarning)} role="alert">
                    <span>{failureMessage}</span>
                    <div>
                        <Button variant="secondary" size="sm" onClick={onClearFailure}>
                            知道了
                        </Button>
                    </div>
                </div>
            ) : null}

            {rows.length === 0 ? (
                <EmptyState title="会话是空的" />
            ) : (
                <VirtualizableList
                    items={rows}
                    estimateSize={72}
                    getKey={getRowKey}
                    renderItem={renderRow}
                    ariaLabel="多选消息列表"
                />
            )}

            <div className={selectionBar}>
                <div className={selectionBarStatus}>
                    <span>已选 {selectedCount} 条</span>
                    {hasBothStates ? (
                        <div className={selectionQuickRow}>
                            <Button
                                variant={activeAction === 'exclude' ? 'primary' : 'secondary'}
                                size="sm"
                                onClick={() => setPreferredAction('exclude')}
                            >
                                排除 ({groups.excludable.length})
                            </Button>
                            <Button
                                variant={activeAction === 'restore' ? 'primary' : 'secondary'}
                                size="sm"
                                onClick={() => setPreferredAction('restore')}
                            >
                                恢复 ({groups.restorable.length})
                            </Button>
                        </div>
                    ) : null}
                </div>

                <div className={selectionBarActions}>
                    {!hostActions.primaryNative ? (
                        <Button
                            variant={activeAction === 'exclude' ? 'danger' : 'primary'}
                            size="sm"
                            loading={pending}
                            disabled={activeIds.length === 0}
                            onClick={handlePrimarySubmit}
                        >
                            {activeAction === 'exclude'
                                ? `排除所选 ${groups.excludable.length} 条`
                                : `恢复所选 ${groups.restorable.length} 条`}
                        </Button>
                    ) : null}
                    {!hostActions.secondaryNative ? (
                        <Button variant="secondary" size="sm" disabled={pending} onClick={handleExit}>
                            退出多选
                        </Button>
                    ) : null}
                </div>
            </div>
        </div>
    );
};
