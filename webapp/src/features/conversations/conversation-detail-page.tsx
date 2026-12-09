import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ChangeEvent,
    type KeyboardEvent,
    type MouseEvent,
} from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router';
import { match } from 'ts-pattern';
import type {
    ExclusionBatchAction,
    ExclusionBatchResponse,
    TreeNode,
} from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi, usePanelRealtime } from '../../query';
import { useLiveResource, type RealtimeManager } from '../../realtime';
import { formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from '../../ui';
import {
    batchMessageExclusion,
    conversationQueryKeys,
    describeReadFailureMessage,
    describeWriteFailureMessage,
    fetchConversationTree,
    setMessageExclusion,
} from './conversation-api';
import { parseChatIdParam, parsePositiveIntParam } from './conversation-format';
import { ConversationStatsPanel } from './conversation-stats-panel';
import {
    breadcrumbLink,
    detailInlineLink,
    detailPane,
    detailPaneActions,
    detailPaneHeader,
    detailPaneTab,
    detailPaneTabActive,
    detailPaneTabs,
    detailPaneTitle,
    errorText,
    headerBadges,
    headerTitleGroup,
    inlineRow,
    loadingRow,
    masterDetailActive,
    masterDetailLayout,
    masterPane,
    monoText,
    noticeBox,
    noticeWarning,
    pageStack,
    pageSubtitle,
    pageTitle,
    scopeTag,
    scopeTagReply,
    scopeTagTree,
    searchBox,
    searchMeta,
    segmentBar,
    segmentButton,
    segmentButtonActive,
    shortcutFooter,
    textInput,
    toolbar,
    toolbarActions,
    topHeader,
} from './conversations.module.css';
import { ExportMenu } from './export-menu';
import { FlatNodeRow } from './flat-node-row';
import { LinksForm } from './links-form';
import { LiveModeBadge } from './live-mode-badge';
import { ModelViewPanel } from './model-view-panel';
import { NodeActionMenu } from './node-action-menu';
import { ReplyDetailContent } from './reply-detail-content';
import { SelectionView } from './selection-view';
import { ShareBar } from './share-bar';
import type { ShareTarget } from './share-helpers';
import {
    ancestorIdsOf,
    findMatchingNodeIds,
    layoutTree,
    subtreeMessageIdsOf,
    visibleTreeRowsOf,
    type TreeRow,
} from './tree-layout';
import { TreeJailbreakPanel } from './tree-jailbreak-panel';
import { TreeNodeRow } from './tree-node-row';
import { useIsDesktopMasterDetail } from './use-media-query';
import { VirtualizableList } from './virtualizable-list';
import { WorkspacePanel } from './workspace-panel';

export type ConversationSegment = 'tree' | 'flat' | 'workspace' | 'stats' | 'model';
type OpenToolPanel = 'none' | 'links' | 'export' | 'share';
type WorkbenchDetailTab = 'reply' | 'trace' | 'files';

const CONV_VIEW_MODE_STORAGE_KEY = 'kob:v2:conv-view-mode' as const;
const LIVE_TREE_POLL_INTERVAL_MS = 5_000;
const LIVE_TREE_MAX_POLL_INTERVAL_MS = 20_000;
const HIGHLIGHT_CLEAR_MS = 1_600;

const readStoredViewMode = (raw: string | null): 'tree' | 'flat' =>
    raw === 'flat' ? 'flat' : 'tree';

const parseDataInt = (value: string | null): number | null => {
    if (value === null || !/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const skippedLinesOf = (result: ExclusionBatchResponse): string[] => {
    const lines: string[] = [];
    if (result.missing.length > 0) lines.push(`有 ${result.missing.length} 条消息已不存在，已跳过`);
    if (result.albumItems.length > 0) lines.push(`有 ${result.albumItems.length} 条是相册子图，不能单独排除`);
    return lines;
};

export interface ConversationDetailPageProps {
    readonly chatId?: number;
    readonly rootId?: number;
    readonly initialSegment?: ConversationSegment;
    readonly realtimeManager?: RealtimeManager;
}

/**
 * Route page for `/c/:chatId/conv/:rootId`.
 *
 * Features:
 * - Tree / Flat / Stats / Model-View (Owner-only) views with unified toolbar
 * - Event-delegated node action menu (single shared Sheet, zero per-row document listeners)
 * - Lazy `@tanstack/react-virtual` for long conversations
 * - Desktop `>= 1024px` Master-Detail split layout showing Reply Detail alongside the tree
 * - Export, Share, Stitch (`拼接对话`), and Batch Exclusion flows
 */
export const ConversationDetailPage = ({
    chatId: chatIdProp,
    rootId: rootIdProp,
    initialSegment,
    realtimeManager,
}: ConversationDetailPageProps = {}) => {
    const params = useParams();
    const navigate = useNavigate();
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();
    const sharedRealtimeManager = usePanelRealtime();
    const manager = realtimeManager ?? sharedRealtimeManager;
    const isDesktopMasterDetail = useIsDesktopMasterDetail();

    const chatId = chatIdProp ?? parseChatIdParam(params['chatId']);
    const rootId = rootIdProp ?? parsePositiveIntParam(params['rootId']);

    const [chosenSegment, setChosenSegment] = useState<ConversationSegment>(
        () => initialSegment ?? readStoredViewMode(host.storage.readLocal(CONV_VIEW_MODE_STORAGE_KEY))
    );
    const [openPanel, setOpenPanel] = useState<OpenToolPanel>('none');
    const [selecting, setSelecting] = useState(false);
    const [initialSelectionIds, setInitialSelectionIds] = useState<readonly number[] | undefined>(
        undefined
    );
    const [batchResult, setBatchResult] = useState<ExclusionBatchResponse | null>(null);
    const [batchFailure, setBatchFailure] = useState<string | null>(null);
    const [exclusionError, setExclusionError] = useState<string | null>(null);

    const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<number>>(() => new Set<number>());
    const [activeMenuNodeId, setActiveMenuNodeId] = useState<number | null>(null);
    const [selectedReplyId, setSelectedReplyId] = useState<number | null>(null);
    const [detailTab, setDetailTab] = useState<WorkbenchDetailTab>('reply');
    const [jbPanelOverride, setJbPanelOverride] = useState<{
        readonly rootId: number;
        readonly open: boolean;
    } | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [activeMatchIndex, setActiveMatchIndex] = useState(0);
    const [highlightedMessageId, setHighlightedMessageId] = useState<number | null>(null);
    const [scrollToIndex, setScrollToIndex] = useState<number | null>(null);
    const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);

    useEffect(
        () => () => {
            if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
        },
        []
    );

    // Hydrate persisted tree/flat preference asynchronously from CloudStorage
    useEffect(() => {
        let active = true;
        void host.storage.readCloud(CONV_VIEW_MODE_STORAGE_KEY).then((raw) => {
            if (!active || (raw !== 'tree' && raw !== 'flat')) return;
            setChosenSegment((current) => (current === 'tree' || current === 'flat' ? raw : current));
        });
        return () => {
            active = false;
        };
    }, [host]);

    const treeQueryKey = useMemo(
        () =>
            chatId === null || rootId === null
                ? (['panel', 'conversation-tree', 'invalid'] as const)
                : conversationQueryKeys.tree(chatId, rootId),
        [chatId, rootId]
    );

    const treeQuery = useQuery({
        queryKey: treeQueryKey,
        enabled: chatId !== null && rootId !== null,
        queryFn: ({ signal }) => fetchConversationTree(api, chatId ?? 0, rootId ?? 0, signal),
    });

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const chatDetailQuery = useQuery({
        queryKey:
            chatId === null ? (['panel', 'chat-detail', 'invalid'] as const) : panelQueryKeys.chatDetail(chatId),
        enabled: chatId !== null,
        queryFn: ({ signal }) => api.getChatDetail(chatId ?? 0, signal),
    });

    const tree = treeQuery.data ?? null;
    const isOwner = meQuery.data?.isOwner ?? false;
    const member = tree?.access === 'member';
    const canViewModel = member && isOwner;
    const segment: ConversationSegment =
        tree !== null && !canViewModel && chosenSegment === 'model'
            ? 'tree'
            : tree !== null && !member && chosenSegment === 'workspace' && initialSegment !== 'workspace'
              ? 'tree'
              : chosenSegment;
    const workspaceFileCount = tree?.workspaceSummary?.fileCount ?? 0;
    const hasJailbreak = (tree?.jailbreak ?? null) !== null;
    const showJbToggle = member || hasJailbreak;
    const jbPanelOpen =
        tree !== null && jbPanelOverride !== null && jbPanelOverride.rootId === tree.rootId
            ? jbPanelOverride.open
            : hasJailbreak;

    const handleToggleJbPanel = useCallback(() => {
        if (tree === null) return;
        setJbPanelOverride((prev) => {
            const currentOpen =
                prev !== null && prev.rootId === tree.rootId ? prev.open : (tree.jailbreak ?? null) !== null;
            return { rootId: tree.rootId, open: !currentOpen };
        });
    }, [tree]);

    const chatName = useMemo(() => {
        if (chatId === null) return '';
        const detail = chatDetailQuery.data?.chat;
        if (detail !== undefined) {
            return detail.title ?? (detail.username !== null ? `@${detail.username}` : `聊天 ${chatId}`);
        }
        const summary = meQuery.data?.chats.find((chat) => chat.chatId === chatId);
        return (
            summary?.title ??
            (summary?.username !== null && summary?.username !== undefined
                ? `@${summary.username}`
                : `聊天 ${chatId}`)
        );
    }, [chatDetailQuery.data, meQuery.data, chatId]);

    const chatModel = useMemo(() => {
        if (chatDetailQuery.data !== undefined) return chatDetailQuery.data.effectiveModel;
        const summary = meQuery.data?.chats.find((chat) => chat.chatId === chatId);
        return summary?.model ?? '未知';
    }, [chatDetailQuery.data, meQuery.data, chatId]);

    const title = useMemo(() => {
        if (tree === null) return rootId === null ? '会话' : `会话 #${rootId}`;
        const rootNode = tree.nodes.find((node) => node.messageId === tree.rootId);
        return rootNode === undefined
            ? `会话 #${tree.rootId}`
            : `会话 #${tree.rootId} · ${formatDateTime(rootNode.date)}`;
    }, [tree, rootId]);

    // Live polling while conversation has generating replies
    const handleLiveTreePoll = useCallback(
        async (signal: AbortSignal) => {
            if (chatId === null || rootId === null) return;
            const fresh = await fetchConversationTree(api, chatId, rootId, signal);
            queryClient.setQueryData(treeQueryKey, fresh);
        },
        [api, chatId, rootId, queryClient, treeQueryKey]
    );

    const handleInvalidateTree = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: treeQueryKey });
    }, [queryClient, treeQueryKey]);

    const treeLive = useLiveResource({
        manager,
        topic: 'reply',
        chatId,
        enabled: chatId !== null && rootId !== null && tree?.generating === true,
        pollIntervalMs: LIVE_TREE_POLL_INTERVAL_MS,
        maxPollIntervalMs: LIVE_TREE_MAX_POLL_INTERVAL_MS,
        immediatePoll: false,
        onPoll: handleLiveTreePoll,
        onEvent: handleInvalidateTree,
        onSyncRequired: handleInvalidateTree,
    });

    const allTreeRows = useMemo(() => (tree === null ? [] : layoutTree(tree.nodes)), [tree]);
    const visibleTreeRows = useMemo(
        () => visibleTreeRowsOf(allTreeRows, collapsedIds),
        [allTreeRows, collapsedIds]
    );
    const flatNodes = useMemo(
        () => (tree === null ? [] : [...tree.nodes].sort((left, right) => left.messageId - right.messageId)),
        [tree]
    );

    const nodeById = useMemo(
        () => new Map<number, TreeNode>((tree?.nodes ?? []).map((node) => [node.messageId, node])),
        [tree]
    );

    const collapsibleBranchIds = useMemo(
        () =>
            allTreeRows
                .filter((row) => row.collapsible && row.descendantCount > 0)
                .map((row) => row.node.messageId),
        [allTreeRows]
    );
    const allCollapsed =
        collapsibleBranchIds.length > 0 &&
        collapsibleBranchIds.every((id) => collapsedIds.has(id));

    const matchIds = useMemo(
        () => (tree === null ? [] : findMatchingNodeIds(tree.nodes, searchQuery)),
        [tree, searchQuery]
    );

    const pulseNode = useCallback((messageId: number) => {
        setHighlightedMessageId(messageId);
        if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => {
            setHighlightedMessageId(null);
            highlightTimerRef.current = null;
        }, HIGHLIGHT_CLEAR_MS);
    }, []);

    const jumpToMessage = useCallback(
        (targetMessageId: number) => {
            if (tree === null) return;
            if (!nodeById.has(targetMessageId)) {
                host.ui.toast({ message: '原消息不在当前会话树中', tone: 'info' });
                return;
            }
            const ancestors = ancestorIdsOf(tree.nodes, targetMessageId);
            if (ancestors.length > 0) {
                setCollapsedIds((current) => {
                    let changed = false;
                    const next = new Set(current);
                    for (const ancestorId of ancestors) {
                        if (next.delete(ancestorId)) changed = true;
                    }
                    return changed ? next : current;
                });
            }

            const targetIndex =
                segment === 'flat'
                    ? flatNodes.findIndex((node) => node.messageId === targetMessageId)
                    : visibleTreeRowsOf(
                          allTreeRows,
                          new Set([...collapsedIds].filter((id) => !ancestors.includes(id)))
                      ).findIndex((row) => row.node.messageId === targetMessageId);

            if (targetIndex >= 0) {
                setScrollToIndex(targetIndex);
            }
            pulseNode(targetMessageId);

            if (typeof document !== 'undefined') {
                const element = document.getElementById(`conv-node-${targetMessageId}`);
                element?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        },
        [tree, nodeById, host, segment, flatNodes, allTreeRows, collapsedIds, pulseNode]
    );

    const handleSearchChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setSearchQuery(event.target.value);
        setActiveMatchIndex(0);
    }, []);

    const handleSearchStep = useCallback(
        (delta: number) => {
            if (matchIds.length === 0) return;
            const nextIndex = (activeMatchIndex + delta + matchIds.length) % matchIds.length;
            setActiveMatchIndex(nextIndex);
            const targetId = matchIds[nextIndex];
            if (targetId !== undefined) jumpToMessage(targetId);
        },
        [matchIds, activeMatchIndex, jumpToMessage]
    );

    const handleSearchKeyDown = useCallback(
        (event: KeyboardEvent<HTMLInputElement>) => {
            if (event.key !== 'Enter' || matchIds.length === 0) return;
            event.preventDefault();
            const safeIndex = activeMatchIndex < matchIds.length ? activeMatchIndex : 0;
            const targetId = matchIds[safeIndex];
            if (targetId !== undefined) jumpToMessage(targetId);
        },
        [matchIds, activeMatchIndex, jumpToMessage]
    );

    const handleSegmentChange = useCallback(
        (next: ConversationSegment) => {
            host.ui.haptic.selection();
            setChosenSegment(next);
            if (next === 'tree' || next === 'flat') {
                host.storage.writeLocal(CONV_VIEW_MODE_STORAGE_KEY, next);
                void host.storage.writeCloud(CONV_VIEW_MODE_STORAGE_KEY, next);
            }
            if (next !== 'tree' && next !== 'flat') {
                setSelecting(false);
                setOpenPanel('none');
            }
        },
        [host]
    );

    const handleToggleAllBranches = useCallback(() => {
        host.ui.haptic.impact('light');
        if (allCollapsed) {
            setCollapsedIds(new Set());
        } else {
            setCollapsedIds(new Set(collapsibleBranchIds));
        }
    }, [host, allCollapsed, collapsibleBranchIds]);

    const openReplyDetail = useCallback(
        (firstMessageId: number) => {
            if (chatId === null) return;
            if (isDesktopMasterDetail && (segment === 'tree' || segment === 'flat')) {
                host.ui.haptic.selection();
                setSelectedReplyId(firstMessageId);
                setDetailTab((current) => (current === 'files' ? 'reply' : current));
                return;
            }
            void navigate(`/c/${chatId}/replies/${firstMessageId}`);
        },
        [chatId, isDesktopMasterDetail, segment, host, navigate]
    );

    const botMessageIds = useMemo(
        () =>
            (tree?.nodes ?? [])
                .filter((node) => node.kind === 'bot' && node.reply.versionCount > 0)
                .map((node) => node.messageId),
        [tree]
    );

    // Desktop D-Workbench keyboard shortcuts: J/K step through bot replies, / focuses search, Esc closes drawer
    useEffect(() => {
        if (!isDesktopMasterDetail || selecting || (segment !== 'tree' && segment !== 'flat')) {
            return undefined;
        }
        const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
            const target = event.target;
            const isEditable =
                target instanceof HTMLElement &&
                (target.tagName === 'INPUT' ||
                    target.tagName === 'TEXTAREA' ||
                    target.tagName === 'SELECT' ||
                    target.isContentEditable);

            if (event.key === 'Escape') {
                if (searchQuery !== '') {
                    setSearchQuery('');
                } else if (selectedReplyId !== null) {
                    setSelectedReplyId(null);
                }
                return;
            }

            if (isEditable || event.metaKey || event.ctrlKey || event.altKey) return;

            if (event.key === '/') {
                event.preventDefault();
                searchInputRef.current?.focus();
                return;
            }

            if ((event.key === 'j' || event.key === 'k') && botMessageIds.length > 0) {
                event.preventDefault();
                const delta = event.key === 'j' ? 1 : -1;
                const currentIdx =
                    selectedReplyId === null ? -1 : botMessageIds.indexOf(selectedReplyId);
                const nextIdx =
                    currentIdx < 0
                        ? delta > 0
                            ? 0
                            : botMessageIds.length - 1
                        : (currentIdx + delta + botMessageIds.length) % botMessageIds.length;
                const nextId = botMessageIds[nextIdx];
                if (nextId !== undefined) {
                    setSelectedReplyId(nextId);
                    setDetailTab((current) => (current === 'files' ? 'reply' : current));
                    jumpToMessage(nextId);
                }
            }
        };
        window.addEventListener('keydown', handleWindowKeyDown);
        return () => window.removeEventListener('keydown', handleWindowKeyDown);
    }, [isDesktopMasterDetail, selecting, segment, searchQuery, selectedReplyId, botMessageIds, jumpToMessage]);

    // Single event-delegated click handler for all tree/flat nodes (zero per-row listeners)
    const handleDelegatedNodeClick = useCallback(
        (event: MouseEvent<HTMLDivElement>) => {
            const target = event.target;
            if (!(target instanceof Element)) return;
            const actionElement = target.closest('[data-node-action]');
            if (actionElement === null) return;
            const action = actionElement.getAttribute('data-node-action');

            if (action === 'open-menu') {
                const messageId = parseDataInt(actionElement.getAttribute('data-message-id'));
                if (messageId === null) return;
                host.ui.haptic.impact('light');
                setActiveMenuNodeId(messageId);
                return;
            }

            if (action === 'toggle-collapse') {
                const messageId = parseDataInt(actionElement.getAttribute('data-message-id'));
                if (messageId === null) return;
                host.ui.haptic.impact('light');
                setCollapsedIds((current) => {
                    const next = new Set(current);
                    if (next.has(messageId)) next.delete(messageId);
                    else next.add(messageId);
                    return next;
                });
                return;
            }

            if (action === 'open-reply') {
                const messageId = parseDataInt(actionElement.getAttribute('data-message-id'));
                if (messageId === null) return;
                openReplyDetail(messageId);
                return;
            }

            if (action === 'jump-target') {
                const targetId = parseDataInt(actionElement.getAttribute('data-target-message-id'));
                if (targetId === null) return;
                jumpToMessage(targetId);
            }
        },
        [host, openReplyDetail, jumpToMessage]
    );

    // Single-message exclusion mutation
    const exclusionMutation = useMutation({
        mutationFn: ({ messageId, excluded }: { readonly messageId: number; readonly excluded: boolean }) =>
            setMessageExclusion(api, chatId ?? 0, messageId, excluded, rootId ?? 0),
        onSuccess: (_data, variables) => {
            setExclusionError(null);
            host.ui.haptic.notify('success');
            host.ui.toast({
                message: variables.excluded ? '已排除消息（不进上下文）' : '已恢复消息进上下文',
                tone: 'success',
            });
            handleInvalidateTree();
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setExclusionError(describeWriteFailureMessage(error).message);
        },
    });

    const handleExcludeNode = useCallback(
        (messageId: number) => {
            exclusionMutation.mutate({ messageId, excluded: true });
        },
        [exclusionMutation]
    );

    const handleRestoreNode = useCallback(
        (messageId: number) => {
            exclusionMutation.mutate({ messageId, excluded: false });
        },
        [exclusionMutation]
    );

    // Batch exclusion mutation
    const batchMutation = useMutation({
        mutationFn: ({
            action,
            messageIds,
        }: {
            readonly action: ExclusionBatchAction;
            readonly messageIds: readonly number[];
        }) => batchMessageExclusion(api, chatId ?? 0, action, messageIds, rootId ?? 0),
        onSuccess: (response) => {
            setBatchResult(response);
            setBatchFailure(null);
            host.ui.haptic.notify('success');
            handleInvalidateTree();
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setBatchFailure(describeWriteFailureMessage(error).message);
        },
    });

    const handleSubmitBatch = useCallback(
        async (action: ExclusionBatchAction, messageIds: readonly number[]): Promise<boolean> => {
            try {
                await batchMutation.mutateAsync({ action, messageIds });
                return true;
            } catch {
                return false;
            }
        },
        [batchMutation]
    );

    const handleEnterSelection = useCallback(() => {
        host.ui.haptic.impact('medium');
        setBatchResult(null);
        setBatchFailure(null);
        setOpenPanel('none');
        setInitialSelectionIds(undefined);
        setSelecting(true);
    }, [host]);

    const handleSelectSubtree = useCallback(
        (messageId: number) => {
            if (tree === null) return;
            host.ui.haptic.impact('medium');
            setBatchResult(null);
            setBatchFailure(null);
            setOpenPanel('none');
            setInitialSelectionIds(subtreeMessageIdsOf(tree.nodes, messageId));
            setSelecting(true);
        },
        [tree, host]
    );

    const handleExitSelection = useCallback(() => {
        setSelecting(false);
        setInitialSelectionIds(undefined);
    }, []);

    const toggleToolPanel = useCallback((panel: OpenToolPanel) => {
        setOpenPanel((current) => (current === panel ? 'none' : panel));
    }, []);

    const closeToolPanel = useCallback(() => setOpenPanel('none'), []);
    const closeActionMenu = useCallback(() => setActiveMenuNodeId(null), []);
    const closeDetailPane = useCallback(() => setSelectedReplyId(null), []);
    const clearBatchFailure = useCallback(() => setBatchFailure(null), []);
    const handleRetryTree = useCallback(() => {
        void treeQuery.refetch();
    }, [treeQuery]);

    const activeMenuNode = useMemo(
        () => (activeMenuNodeId === null ? null : (nodeById.get(activeMenuNodeId) ?? null)),
        [activeMenuNodeId, nodeById]
    );

    const shareTarget = useMemo<ShareTarget | null>(
        () => (chatId === null || rootId === null ? null : { kind: 'conversation', chatId, rootId }),
        [chatId, rootId]
    );

    const getTreeRowKey = useCallback((row: TreeRow) => row.node.messageId, []);
    const renderTreeRow = useCallback(
        (row: TreeRow) => (
            <TreeNodeRow
                row={row}
                member={member}
                isOwner={isOwner}
                collapsed={collapsedIds.has(row.node.messageId)}
                selectedReplyId={selectedReplyId}
                highlightedMessageId={highlightedMessageId}
            />
        ),
        [member, isOwner, collapsedIds, selectedReplyId, highlightedMessageId]
    );

    const getFlatNodeKey = useCallback((node: TreeNode) => node.messageId, []);
    const renderFlatNode = useCallback(
        (node: TreeNode) => (
            <FlatNodeRow
                node={node}
                member={member}
                selectedReplyId={selectedReplyId}
                highlightedMessageId={highlightedMessageId}
            />
        ),
        [member, selectedReplyId, highlightedMessageId]
    );

    if (chatId === null || rootId === null) {
        return <EmptyState title="无效的会话地址" description="请返回会话列表重新选择。" />;
    }

    if (treeQuery.isPending) {
        return (
            <div className={loadingRow}>
                <Spinner size="sm" label="加载会话详情" />
                <span>正在加载会话树…</span>
            </div>
        );
    }

    if (treeQuery.isError || tree === null) {
        return (
            <ErrorState
                title="无法加载会话详情"
                message={describeReadFailureMessage(treeQuery.error)}
                onRetry={handleRetryTree}
                retrying={treeQuery.isFetching}
            />
        );
    }

    const isStreamSegment = segment === 'tree' || segment === 'flat';
    const showMasterDetail = isStreamSegment && !selecting;
    const skippedLines = batchResult === null ? [] : skippedLinesOf(batchResult);
    const effectiveDetailTab: WorkbenchDetailTab =
        (!member && detailTab === 'files') || (!isOwner && detailTab === 'trace')
            ? 'reply'
            : detailTab;
    const settingsLocked = chatDetailQuery.data?.settings.settingsLocked === true;
    const roleLabel = !member
        ? '观察者只读'
        : isOwner
          ? '机主'
          : settingsLocked
            ? '成员 · 设置已锁定'
            : '成员';

    return (
        <div className={pageStack}>
            <header className={topHeader}>
                <div className={headerTitleGroup}>
                    <Link to={`/c/${chatId}/conv`} className={breadcrumbLink}>
                        {chatName} › 对话树 <span className={monoText}>#{tree.rootId}</span>
                    </Link>
                    <div className={inlineRow}>
                        <h2 className={pageTitle}>{title}</h2>
                        <span className={joinClassNames(scopeTag, scopeTagTree)}>树级</span>
                    </div>
                    <p className={joinClassNames(pageSubtitle, monoText)}>
                        {tree.nodes.length} 条消息 · {botMessageIds.length} 回复 · {roleLabel}
                    </p>
                </div>
                <div className={headerBadges}>
                    {tree.generating ? (
                        <Badge tone="warning" pulse>
                            有回复正在生成 · 自动刷新
                        </Badge>
                    ) : null}
                    {tree.generating ? (
                        <LiveModeBadge mode={treeLive.mode} />
                    ) : null}
                    {showJbToggle ? (
                        <Button
                            variant={jbPanelOpen ? 'primary' : 'secondary'}
                            size="sm"
                            aria-expanded={jbPanelOpen}
                            onClick={handleToggleJbPanel}
                        >
                            {jbPanelOpen ? '收起 /jb' : hasJailbreak ? '展开 /jb（生效中）' : '展开 /jb'}
                        </Button>
                    ) : null}
                    {member ? (
                        <Button
                            variant={openPanel === 'share' ? 'primary' : 'secondary'}
                            size="sm"
                            onClick={() => toggleToolPanel('share')}
                        >
                            分享会话
                        </Button>
                    ) : null}
                </div>
            </header>

            {/* Tree-level /jb state: collapsed by default when inactive, expandable from header */}
            {jbPanelOpen ? (
                <TreeJailbreakPanel
                    chatId={chatId}
                    rootId={tree.rootId}
                    jailbreak={tree.jailbreak ?? null}
                    member={member}
                    chatModel={chatDetailQuery.data?.effectiveModel ?? null}
                    modelSuggestions={meQuery.data?.models}
                />
            ) : null}

            {member && openPanel === 'share' && shareTarget !== null ? (
                <ShareBar
                    target={shareTarget}
                    chatName={chatName}
                    versionLabel={null}
                    confirmMessage="链接公开，任何拿到链接的人都能查看这段对话"
                />
            ) : null}

            <div className={segmentBar} role="tablist" aria-label="会话视图">
                <button
                    type="button"
                    role="tab"
                    aria-selected={segment === 'tree'}
                    className={joinClassNames(segmentButton, segment === 'tree' && segmentButtonActive)}
                    onClick={() => handleSegmentChange('tree')}
                >
                    树
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={segment === 'flat'}
                    className={joinClassNames(segmentButton, segment === 'flat' && segmentButtonActive)}
                    onClick={() => handleSegmentChange('flat')}
                >
                    平铺
                </button>
                {member ? (
                    <button
                        type="button"
                        role="tab"
                        aria-selected={segment === 'workspace'}
                        className={joinClassNames(
                            segmentButton,
                            segment === 'workspace' && segmentButtonActive
                        )}
                        onClick={() => handleSegmentChange('workspace')}
                    >
                        {workspaceFileCount > 0 ? `文件 (${workspaceFileCount})` : '文件'}
                    </button>
                ) : null}
                <button
                    type="button"
                    role="tab"
                    aria-selected={segment === 'stats'}
                    className={joinClassNames(segmentButton, segment === 'stats' && segmentButtonActive)}
                    onClick={() => handleSegmentChange('stats')}
                >
                    统计
                </button>
                {canViewModel ? (
                    <button
                        type="button"
                        role="tab"
                        aria-selected={segment === 'model'}
                        className={joinClassNames(
                            segmentButton,
                            segment === 'model' && segmentButtonActive
                        )}
                        onClick={() => handleSegmentChange('model')}
                    >
                        模型视角
                    </button>
                ) : null}
            </div>

            {isStreamSegment && !selecting ? (
                <div className={toolbar}>
                    <div className={searchBox}>
                        <input
                            ref={searchInputRef}
                            type="search"
                            className={textInput}
                            value={searchQuery}
                            placeholder="搜索内容或输入 #N 快跳"
                            aria-label="搜索会话节点或输入 #N 跳转"
                            onChange={handleSearchChange}
                            onKeyDown={handleSearchKeyDown}
                        />
                        {searchQuery.trim() !== '' ? (
                            <span className={searchMeta}>
                                {matchIds.length === 0
                                    ? '0 命中'
                                    : `${Math.min(activeMatchIndex + 1, matchIds.length)}/${matchIds.length}`}
                                {matchIds.length > 0 ? (
                                    <>
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            aria-label="上一个命中"
                                            onClick={() => handleSearchStep(-1)}
                                        >
                                            ↑
                                        </Button>
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            aria-label="下一个命中"
                                            onClick={() => handleSearchStep(1)}
                                        >
                                            ↓
                                        </Button>
                                    </>
                                ) : null}
                            </span>
                        ) : null}
                    </div>

                    <div className={toolbarActions}>
                        {segment === 'tree' && collapsibleBranchIds.length > 0 ? (
                            <Button variant="secondary" size="sm" onClick={handleToggleAllBranches}>
                                {allCollapsed ? '全部展开' : '全部折叠'}
                            </Button>
                        ) : null}
                        {member ? (
                            <>
                                <Button
                                    variant={openPanel === 'links' ? 'primary' : 'secondary'}
                                    size="sm"
                                    onClick={() => toggleToolPanel('links')}
                                >
                                    拼接对话
                                </Button>
                                <Button
                                    variant={openPanel === 'export' ? 'primary' : 'secondary'}
                                    size="sm"
                                    onClick={() => toggleToolPanel('export')}
                                >
                                    导出
                                </Button>
                                <Button variant="secondary" size="sm" onClick={handleEnterSelection}>
                                    多选
                                </Button>
                            </>
                        ) : null}
                    </div>
                </div>
            ) : null}

            {member && openPanel === 'links' ? (
                <LinksForm
                    chatId={chatId}
                    rootId={tree.rootId}
                    onAttached={handleInvalidateTree}
                    onClose={closeToolPanel}
                />
            ) : null}

            {member && openPanel === 'export' ? (
                <ExportMenu chatId={chatId} rootId={tree.rootId} onClose={closeToolPanel} />
            ) : null}

            {exclusionError !== null ? <p className={errorText}>{exclusionError}</p> : null}

            {!selecting && skippedLines.length > 0 ? (
                <div className={joinClassNames(noticeBox, noticeWarning)} role="status">
                    {skippedLines.map((line) => (
                        <span key={line}>{line}</span>
                    ))}
                </div>
            ) : null}

            {match(segment)
                .with('workspace', () => (
                    <WorkspacePanel chatId={chatId} rootId={tree.rootId} member={member} />
                ))
                .with('stats', () => (
                    <ConversationStatsPanel
                        chatId={chatId}
                        rootId={tree.rootId}
                        onOpenReplyDetail={(firstMessageId) =>
                            void navigate(`/c/${chatId}/replies/${firstMessageId}`)
                        }
                    />
                ))
                .with('model', () =>
                    canViewModel ? (
                        <ModelViewPanel
                            chatId={chatId}
                            rootId={tree.rootId}
                            nodes={tree.nodes}
                            chatModel={chatModel}
                            models={meQuery.data?.models ?? []}
                        />
                    ) : null
                )
                .with('tree', 'flat', () =>
                    member && selecting ? (
                        <SelectionView
                            tree={tree}
                            initialSelectedIds={initialSelectionIds}
                            pending={batchMutation.isPending}
                            failureMessage={batchFailure}
                            onClearFailure={clearBatchFailure}
                            onSubmit={handleSubmitBatch}
                            onExit={handleExitSelection}
                        />
                    ) : (
                        <div
                            className={joinClassNames(
                                masterDetailLayout,
                                showMasterDetail && masterDetailActive
                            )}
                            data-layout-mode={showMasterDetail ? 'master-detail' : 'single'}
                        >
                            <div className={masterPane} onClick={handleDelegatedNodeClick}>
                                {tree.nodes.length === 0 ? (
                                    <EmptyState title="会话是空的" />
                                ) : segment === 'tree' ? (
                                    <VirtualizableList
                                        items={visibleTreeRows}
                                        estimateSize={124}
                                        scrollToIndex={scrollToIndex}
                                        getKey={getTreeRowKey}
                                        renderItem={renderTreeRow}
                                        ariaLabel="会话树"
                                    />
                                ) : (
                                    <VirtualizableList
                                        items={flatNodes}
                                        estimateSize={118}
                                        scrollToIndex={scrollToIndex}
                                        getKey={getFlatNodeKey}
                                        renderItem={renderFlatNode}
                                        ariaLabel="平铺消息流"
                                    />
                                )}
                            </div>

                            {showMasterDetail ? (
                                <aside className={detailPane} aria-label="回复详情与诊断面板">
                                    <div className={detailPaneHeader}>
                                        <div className={inlineRow}>
                                            <h3 className={joinClassNames(detailPaneTitle, monoText)}>
                                                {effectiveDetailTab === 'files'
                                                    ? `工作区 #${tree.rootId}`
                                                    : selectedReplyId !== null
                                                      ? `回复 #${selectedReplyId}`
                                                      : '工作台详情'}
                                            </h3>
                                            <span
                                                className={joinClassNames(
                                                    scopeTag,
                                                    effectiveDetailTab === 'files'
                                                        ? scopeTagTree
                                                        : scopeTagReply
                                                )}
                                            >
                                                {effectiveDetailTab === 'files' ? '树级 · 仅成员' : '回复级'}
                                            </span>
                                        </div>

                                        <div
                                            className={detailPaneTabs}
                                            role="tablist"
                                            aria-label="右侧详情视图"
                                        >
                                            <button
                                                type="button"
                                                role="tab"
                                                aria-selected={effectiveDetailTab === 'reply'}
                                                className={joinClassNames(
                                                    detailPaneTab,
                                                    effectiveDetailTab === 'reply' && detailPaneTabActive
                                                )}
                                                onClick={() => setDetailTab('reply')}
                                            >
                                                回复
                                            </button>
                                            {isOwner ? (
                                                <button
                                                    type="button"
                                                    role="tab"
                                                    aria-selected={effectiveDetailTab === 'trace'}
                                                    className={joinClassNames(
                                                        detailPaneTab,
                                                        effectiveDetailTab === 'trace' &&
                                                            detailPaneTabActive
                                                    )}
                                                    onClick={() => setDetailTab('trace')}
                                                >
                                                    追踪
                                                </button>
                                            ) : null}
                                            {member ? (
                                                <button
                                                    type="button"
                                                    role="tab"
                                                    aria-selected={effectiveDetailTab === 'files'}
                                                    className={joinClassNames(
                                                        detailPaneTab,
                                                        effectiveDetailTab === 'files' &&
                                                            detailPaneTabActive
                                                    )}
                                                    onClick={() => setDetailTab('files')}
                                                >
                                                    {workspaceFileCount > 0
                                                        ? `文件 ${workspaceFileCount}`
                                                        : '文件'}
                                                </button>
                                            ) : null}
                                        </div>
                                    </div>

                                    {effectiveDetailTab === 'files' && member ? (
                                        <WorkspacePanel
                                            chatId={chatId}
                                            rootId={tree.rootId}
                                            member={member}
                                        />
                                    ) : selectedReplyId === null ? (
                                        <Card variant="outlined">
                                            <EmptyState
                                                title="未选择回复"
                                                description="点击左侧任意 bot 回复（或按 J / K 切换），在这里查看完整版本、耗时瀑布图、工具调用、Widget 与运行时诊断。"
                                            />
                                        </Card>
                                    ) : (
                                        <>
                                            <div className={detailPaneActions}>
                                                <Link
                                                    className={detailInlineLink}
                                                    to={`/c/${chatId}/replies/${selectedReplyId}`}
                                                >
                                                    全屏展开 ↗
                                                </Link>
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    onClick={closeDetailPane}
                                                >
                                                    关闭
                                                </Button>
                                            </div>
                                            <ReplyDetailContent
                                                key={`${chatId}:${selectedReplyId}`}
                                                chatId={chatId}
                                                firstMessageId={selectedReplyId}
                                                chatName={chatName}
                                                isOwner={isOwner}
                                                member={member}
                                                showParentConversationLink={false}
                                                paneMode={
                                                    effectiveDetailTab === 'trace' ? 'trace' : 'full'
                                                }
                                                realtimeManager={realtimeManager}
                                            />
                                        </>
                                    )}
                                </aside>
                            ) : null}
                        </div>
                    )
                )
                .exhaustive()}

            {showMasterDetail ? (
                <p className={shortcutFooter}>
                    J / K 切换回复节点 · / 搜索节点 · Esc 收起 · 节点超过 60 条自动启用虚拟滚动
                </p>
            ) : null}

            <NodeActionMenu
                node={activeMenuNode}
                member={member}
                pending={exclusionMutation.isPending}
                onClose={closeActionMenu}
                onExclude={handleExcludeNode}
                onRestore={handleRestoreNode}
                onOpenReplyDetail={openReplyDetail}
                onSelectSubtree={handleSelectSubtree}
            />
        </div>
    );
};
