import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { describeReadError, describeWriteError, isPanelApiError, type PanelApiError } from '../../api';
import {
    NOTEPAD_SOFT_WARN_RATIO,
    type NotepadAuditEntryView,
    type NotepadEntryView,
    type NotepadQuotaView,
    type NotepadUpsertBody,
} from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi, usePatchChatSettingsMutation } from '../../query';
import { clampNumber, formatDateTime, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, Spinner, Toggle } from '../../ui';
import {
    clearNotepadEntries,
    createNotepadEntry,
    deleteNotepadEntry,
    restoreNotepadAudit,
    updateNotepadEntry,
} from './notepad-api';
import { NotepadAuditPanel } from './notepad-audit-panel';
import { NotepadEditorSheet } from './notepad-editor-sheet';
import {
    badgesRow,
    banner,
    bannerDanger,
    bannerWarning,
    breadcrumb,
    buttonRow,
    chip,
    chipActive,
    contentBlock,
    entriesList,
    entryCard,
    entryFooter,
    entryHead,
    entryKey,
    entryTitle,
    entryTitleRow,
    errorText,
    hint,
    input,
    linkAction,
    loadingBox,
    monoMeta,
    page,
    pageHeader,
    pageHeaderLeft,
    pageTitle,
    pinIcon,
    quotaFill,
    quotaFillWarn,
    quotaGrid,
    quotaHead,
    quotaMetric,
    quotaTrack,
    quotaValue,
    scopePillChat,
    sourceModelPill,
    sourceUserPill,
    stack,
    tagScroll,
    titleRow,
} from './notepad.module.css';

const CHAT_ID_PATTERN = /^-?\d+$/;
const SEARCH_DEBOUNCE_MS = 300;

const parseChatId = (raw: string | undefined): number | null => {
    if (raw === undefined || !CHAT_ID_PATTERN.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
};

/** Debounce search input to prevent firing a network request per keystroke (Bug #6). */
const useDebouncedValue = <T,>(value: T, delayMs: number): T => {
    const [debounced, setDebounced] = useState(value);
    useEffect(() => {
        const timer = setTimeout(() => setDebounced(value), delayMs);
        return () => clearTimeout(timer);
    }, [delayMs, value]);
    return debounced;
};

const formatCompactQuota = (value: number): string =>
    value >= 10_000 ? `${(value / 1000).toFixed(1)}k` : String(value);

const QuotaStrip = ({ quota }: { readonly quota: NotepadQuotaView }) => {
    const items = useMemo(
        () => [
            {
                key: 'entries',
                label: '条目',
                display: `${quota.count}/${quota.maxEntries}`,
                ratio: quota.maxEntries > 0 ? quota.count / quota.maxEntries : 0,
            },
            {
                key: 'pinned',
                label: '置顶',
                display: `${quota.pinnedCount}/${quota.maxPinned}`,
                ratio: quota.maxPinned > 0 ? quota.pinnedCount / quota.maxPinned : 0,
            },
            {
                key: 'chars',
                label: '字数',
                display: `${formatCompactQuota(quota.totalChars)}/${formatCompactQuota(quota.maxChatChars)}`,
                ratio: quota.maxChatChars > 0 ? quota.totalChars / quota.maxChatChars : 0,
            },
        ],
        [quota]
    );

    return (
        <div className={quotaGrid} aria-label="小本本配额">
            {items.map((item) => {
                const warn = item.ratio >= NOTEPAD_SOFT_WARN_RATIO;
                return (
                    <div key={item.key} className={quotaMetric}>
                        <div className={quotaHead}>
                            <span>{item.label}</span>
                            <span className={quotaValue}>{item.display}</span>
                        </div>
                        <div className={quotaTrack}>
                            <div
                                className={joinClassNames(quotaFill, warn && quotaFillWarn)}
                                style={{ width: `${clampNumber(item.ratio * 100, 0, 100)}%` }}
                            />
                        </div>
                    </div>
                );
            })}
        </div>
    );
};

type EditorState =
    | { readonly kind: 'closed' }
    | { readonly kind: 'create' }
    | { readonly kind: 'edit'; readonly entry: NotepadEntryView };

/**
 * Per-chat notepad governance page (/c/:chatId/notepad).
 * Fixes Bug #6 with 300ms debounced search, lazy-loaded audit history, and beforeId cursor pagination,
 * and mounts swipe-lock + closing-confirmation guards while the editor sheet is open.
 */
export const NotepadPage = () => {
    const { chatId: rawChatId } = useParams();
    const chatId = useMemo(() => parseChatId(rawChatId), [rawChatId]);
    const api = usePanelApi();
    const host = useHost();
    const queryClient = useQueryClient();

    const [searchText, setSearchText] = useState('');
    const [selectedTag, setSelectedTag] = useState('');
    const [showAudit, setShowAudit] = useState(false);
    const [editorState, setEditorState] = useState<EditorState>({ kind: 'closed' });
    const [actionError, setActionError] = useState<string | null>(null);
    const [restoringAuditId, setRestoringAuditId] = useState<number | null>(null);

    const debouncedSearch = useDebouncedValue(searchText.trim(), SEARCH_DEBOUNCE_MS);
    const resolvedChatId = chatId ?? 0;

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });

    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(resolvedChatId),
        queryFn: ({ signal }) => api.getChatDetail(resolvedChatId, signal),
        enabled: chatId !== null,
    });

    const notepadFilters = useMemo(
        () => ({
            ...(debouncedSearch !== '' ? { query: debouncedSearch } : {}),
            ...(selectedTag !== '' ? { tag: selectedTag } : {}),
        }),
        [debouncedSearch, selectedTag]
    );

    const notepadQuery = useQuery({
        queryKey: panelQueryKeys.chatNotepad(resolvedChatId, notepadFilters),
        queryFn: ({ signal }) => api.getNotepad(resolvedChatId, notepadFilters, signal),
        enabled: chatId !== null,
        placeholderData: keepPreviousData,
    });

    const invalidateNotepadAndDetail = useCallback(() => {
        if (chatId === null) return;
        void queryClient.invalidateQueries({ queryKey: ['panel', 'chats', chatId, 'notepad'] });
        void queryClient.invalidateQueries({ queryKey: panelQueryKeys.chatDetail(chatId) });
    }, [chatId, queryClient]);

    const handleWriteFailure = useCallback(
        (error: unknown) => {
            const message = isPanelApiError(error) ? describeWriteError(error).message : '操作失败，请稍后重试';
            setActionError(message);
            host.ui.haptic.notify('error');
        },
        [host.ui.haptic]
    );

    const readOnlyMutation = usePatchChatSettingsMutation(resolvedChatId, {
        onSuccess: () => {
            setActionError(null);
            host.ui.haptic.notify('success');
            invalidateNotepadAndDetail();
        },
        onConflict: (error: PanelApiError) => handleWriteFailure(error),
        onError: (error: PanelApiError) => handleWriteFailure(error),
    });

    const upsertMutation = useMutation({
        mutationFn: ({ body, isEdit }: { readonly body: NotepadUpsertBody; readonly isEdit: boolean }) =>
            isEdit
                ? updateNotepadEntry(api, resolvedChatId, body.key, {
                      title: body.title,
                      content: body.content,
                      ...(body.tags !== undefined ? { tags: body.tags } : {}),
                      ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
                      ...(body.expiresInDays !== undefined ? { expiresInDays: body.expiresInDays } : {}),
                      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
                  })
                : createNotepadEntry(api, resolvedChatId, body),
        onSuccess: (_data, variables) => {
            setActionError(null);
            setEditorState({ kind: 'closed' });
            host.ui.haptic.notify('success');
            host.ui.toast({
                message: variables.isEdit ? '已保存小本本条目' : '已创建小本本条目',
                tone: 'success',
            });
            invalidateNotepadAndDetail();
        },
        onError: handleWriteFailure,
    });

    const pinMutation = useMutation({
        mutationFn: (entry: NotepadEntryView) =>
            updateNotepadEntry(api, resolvedChatId, entry.key, {
                title: entry.title,
                content: entry.content,
                tags: entry.tags,
                pinned: !entry.pinned,
                expectedVersion: entry.version,
            }),
        onSuccess: () => {
            setActionError(null);
            host.ui.haptic.notify('success');
            invalidateNotepadAndDetail();
        },
        onError: handleWriteFailure,
    });

    const deleteMutation = useMutation({
        mutationFn: (entryKey: string) => deleteNotepadEntry(api, resolvedChatId, entryKey),
        onSuccess: () => {
            setActionError(null);
            host.ui.haptic.notify('success');
            host.ui.toast({ message: '已删除小本本条目', tone: 'success' });
            invalidateNotepadAndDetail();
        },
        onError: handleWriteFailure,
    });

    const clearMutation = useMutation({
        mutationFn: () => clearNotepadEntries(api, resolvedChatId),
        onSuccess: (result) => {
            setActionError(null);
            host.ui.haptic.notify('success');
            host.ui.toast({ message: `已清空 ${result.clearedCount} 条小本本记录`, tone: 'success' });
            invalidateNotepadAndDetail();
        },
        onError: handleWriteFailure,
    });

    const restoreMutation = useMutation({
        mutationFn: (auditId: number) => restoreNotepadAudit(api, resolvedChatId, auditId),
        onMutate: (auditId) => {
            setRestoringAuditId(auditId);
        },
        onSuccess: (result) => {
            setActionError(null);
            host.ui.haptic.notify('success');
            host.ui.toast({ message: `已恢复条目「${result.entry.title}」`, tone: 'success' });
            invalidateNotepadAndDetail();
        },
        onError: handleWriteFailure,
        onSettled: () => {
            setRestoringAuditId(null);
        },
    });

    const isOwner = meQuery.data?.isOwner === true;
    const isObserver = detailQuery.data?.chat.access === 'observer';
    const settingsLocked = detailQuery.data?.settings.settingsLocked === true;
    const writable = !isObserver && (!settingsLocked || isOwner);
    const busy =
        readOnlyMutation.isPending ||
        upsertMutation.isPending ||
        pinMutation.isPending ||
        deleteMutation.isPending ||
        clearMutation.isPending;

    const handleSearchChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setSearchText(event.target.value);
    }, []);

    const handleToggleReadOnly = useCallback(
        (nextReadOnly: boolean) => {
            setActionError(null);
            host.ui.haptic.selection();
            readOnlyMutation.mutate({ notepadReadOnly: nextReadOnly });
        },
        [host.ui.haptic, readOnlyMutation]
    );

    const handleSubmitEditor = useCallback(
        (body: NotepadUpsertBody, isEdit: boolean) => {
            setActionError(null);
            upsertMutation.mutate({ body, isEdit });
        },
        [upsertMutation]
    );

    const handleDeleteEntry = useCallback(
        (entry: NotepadEntryView) => {
            void host.ui
                .confirm({
                    title: '删除小本本条目',
                    message: `确定删除「${entry.title}」（${entry.key}）？删除后可在改动记录中恢复。`,
                    confirmLabel: '确认删除',
                    cancelLabel: '取消',
                    intent: 'destructive',
                    level: 'L2',
                })
                .then((result) => {
                    if (!result.confirmed) return;
                    setActionError(null);
                    deleteMutation.mutate(entry.key);
                });
        },
        [deleteMutation, host.ui]
    );

    const handleClearAll = useCallback(() => {
        void host.ui
            .confirm({
                title: '清空全部小本本条目',
                message: '将删除本聊天的全部小本本条目（清空后可在审计记录中逐条恢复）。此操作影响所有成员。',
                confirmLabel: '确认清空',
                cancelLabel: '取消',
                intent: 'destructive',
                level: 'L3',
                typedGuard: {
                    expected: '清空',
                    label: '请输入「清空」确认执行',
                    placeholder: '输入：清空',
                },
            })
            .then((result) => {
                if (!result.confirmed) return;
                setActionError(null);
                clearMutation.mutate();
            });
    }, [clearMutation, host.ui]);

    const handleRestoreAudit = useCallback(
        (entry: NotepadAuditEntryView) => {
            void host.ui
                .confirm({
                    title: '恢复改前快照',
                    message: `确定使用 #${entry.id}（${formatDateTime(entry.createdAt)}）的改前快照恢复该条目？`,
                    confirmLabel: '确认恢复',
                    cancelLabel: '取消',
                    intent: 'default',
                    level: 'L2',
                })
                .then((result) => {
                    if (!result.confirmed) return;
                    setActionError(null);
                    restoreMutation.mutate(entry.id);
                });
        },
        [host.ui, restoreMutation]
    );

    const openCreate = useCallback(() => {
        setActionError(null);
        setEditorState({ kind: 'create' });
    }, []);

    const closeEditor = useCallback(() => {
        setActionError(null);
        setEditorState({ kind: 'closed' });
    }, []);

    const toggleAudit = useCallback(() => {
        setShowAudit((previous) => !previous);
    }, []);

    const handleRetry = useCallback(() => {
        void notepadQuery.refetch();
    }, [notepadQuery]);

    if (chatId === null) {
        return (
            <section className={page} aria-label="小本本">
                <ErrorState title="无效的聊天 ID" message={`无法解析聊天标识：${rawChatId ?? '空'}`} />
            </section>
        );
    }

    const subtitle = detailQuery.data?.chat.title ?? `聊天 ${chatId}`;

    return (
        <section className={page} aria-label="小本本">
            <header className={pageHeader}>
                <div className={pageHeaderLeft}>
                    <Link to={`/c/${chatId}/hub`} className={breadcrumb}>
                        {subtitle} › 能力
                    </Link>
                    <div className={titleRow}>
                        <h2 className={pageTitle}>小本本</h2>
                        <span className={scopePillChat}>群级 · 按聊天隔离</span>
                    </div>
                </div>
                {writable ? (
                    <Button variant="primary" size="sm" disabled={busy} onClick={openCreate}>
                        新建条目
                    </Button>
                ) : null}
            </header>

            {isObserver ? (
                <div className={`${banner} ${bannerWarning}`}>
                    <p className={hint}>当前为观察者只读模式，成员及机主观察视角均不可修改小本本条目。</p>
                </div>
            ) : !writable ? (
                <div className={`${banner} ${bannerWarning}`}>
                    <p className={hint}>
                        机主已锁定设置（settingsLocked）· 小本本对成员只读，写操作会返回 403 locked。
                    </p>
                </div>
            ) : null}

            {notepadQuery.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载小本本" />
                    <span>正在加载小本本条目…</span>
                </div>
            ) : notepadQuery.isError || notepadQuery.data === undefined ? (
                <ErrorState
                    message={
                        isPanelApiError(notepadQuery.error)
                            ? describeReadError(notepadQuery.error)
                            : '加载小本本失败'
                    }
                    onRetry={handleRetry}
                />
            ) : (
                <>
                    {!notepadQuery.data.toolEnabled ? (
                        <div className={`${banner} ${bannerWarning}`}>
                            <p className={hint}>本聊天当前未开启小本本工具，模型暂时不会读写小本本。</p>
                            <Link
                                to={`/c/${chatId}/settings/tools?highlight=notepad`}
                                className={linkAction}
                            >
                                前往工具页开启 ›
                            </Link>
                        </div>
                    ) : null}

                    <QuotaStrip quota={notepadQuery.data.quota} />

                    <Card variant="default" padding="md">
                        <div className={stack}>
                            <Toggle
                                label="模型只读（notepadReadOnly）"
                                description="开启后模型只能读，不能新增、修改或删除条目（不影响有权限的成员在此手动编辑）"
                                checked={notepadQuery.data.readOnly}
                                disabled={!writable || busy}
                                pending={readOnlyMutation.isPending}
                                onChange={handleToggleReadOnly}
                            />

                            <input
                                type="search"
                                className={input}
                                value={searchText}
                                onChange={handleSearchChange}
                                placeholder="搜标题、内容、key 或标签（300ms 防抖）…"
                                aria-label="搜索小本本"
                            />

                            {notepadQuery.data.allTags.length > 0 ? (
                                <div className={tagScroll} role="radiogroup" aria-label="按标签筛选">
                                    <button
                                        type="button"
                                        role="radio"
                                        aria-checked={selectedTag === ''}
                                        className={joinClassNames(chip, selectedTag === '' && chipActive)}
                                        onClick={() => setSelectedTag('')}
                                    >
                                        全部
                                    </button>
                                    {notepadQuery.data.allTags.map((tag) => {
                                        const active = selectedTag === tag;
                                        return (
                                            <button
                                                key={tag}
                                                type="button"
                                                role="radio"
                                                aria-checked={active}
                                                className={joinClassNames(chip, active && chipActive)}
                                                onClick={() => setSelectedTag(active ? '' : tag)}
                                            >
                                                #{tag}
                                            </button>
                                        );
                                    })}
                                </div>
                            ) : null}

                            <div className={buttonRow}>
                                <Button variant="secondary" size="sm" onClick={toggleAudit}>
                                    {showAudit ? '收起改动记录' : '改动记录与恢复'}
                                </Button>
                                {writable && notepadQuery.data.quota.count > 0 ? (
                                    <Button
                                        variant="danger"
                                        size="sm"
                                        loading={clearMutation.isPending}
                                        disabled={busy}
                                        onClick={handleClearAll}
                                    >
                                        清空全部
                                    </Button>
                                ) : null}
                            </div>

                            {actionError !== null && editorState.kind === 'closed' ? (
                                <div className={`${banner} ${bannerDanger}`} role="alert">
                                    <p className={errorText}>{actionError}</p>
                                </div>
                            ) : null}
                        </div>
                    </Card>

                    {notepadQuery.data.entries.length === 0 ? (
                        <EmptyState
                            title={
                                debouncedSearch !== '' || selectedTag !== ''
                                    ? '没有匹配的小本本条目'
                                    : '小本本还是空的'
                            }
                            description={
                                debouncedSearch !== '' || selectedTag !== ''
                                    ? '尝试修改关键词或清除标签筛选。'
                                    : '记录群内约定、成员偏好或常用资料，供模型按需检索。'
                            }
                            action={
                                debouncedSearch !== '' || selectedTag !== '' ? (
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                        onClick={() => {
                                            setSearchText('');
                                            setSelectedTag('');
                                        }}
                                    >
                                        清除筛选
                                    </Button>
                                ) : writable ? (
                                    <Button variant="primary" size="sm" onClick={openCreate}>
                                        新建第一条备忘
                                    </Button>
                                ) : null
                            }
                        />
                    ) : (
                        <ul className={entriesList}>
                            {notepadQuery.data.entries.map((entry) => (
                                <li key={entry.id} className={entryCard}>
                                    <div className={entryHead}>
                                        <div className={entryTitleRow}>
                                            {entry.pinned ? (
                                                <svg
                                                    className={pinIcon}
                                                    viewBox="0 0 24 24"
                                                    fill="none"
                                                    stroke="currentColor"
                                                    strokeWidth={2}
                                                    strokeLinecap="round"
                                                    strokeLinejoin="round"
                                                    aria-label="已置顶"
                                                    role="img"
                                                >
                                                    <path d="M9 3h6l-1 6 4 4H6l4-4zM12 13v8" />
                                                </svg>
                                            ) : null}
                                            <h3 className={entryTitle}>{entry.title}</h3>
                                        </div>
                                        <span className={entryKey}>{entry.key}</span>
                                    </div>

                                    <pre className={contentBlock}>{entry.content}</pre>

                                    <div className={entryFooter}>
                                        <div className={badgesRow}>
                                            <span
                                                className={
                                                    entry.source === 'model'
                                                        ? sourceModelPill
                                                        : sourceUserPill
                                                }
                                            >
                                                {entry.source === 'model' ? '模型' : '成员'} · v{entry.version}
                                            </span>
                                            {entry.tags.map((tag) => (
                                                <Badge key={tag} tone="neutral">
                                                    #{tag}
                                                </Badge>
                                            ))}
                                        </div>
                                        <span className={monoMeta}>
                                            {entry.expiresAt !== null
                                                ? `过期 ${formatDateTime(entry.expiresAt)}`
                                                : `长期 · ${formatDateTime(entry.updatedAt)}`}
                                        </span>
                                    </div>

                                    {writable ? (
                                        <div className={buttonRow}>
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                disabled={busy}
                                                onClick={() => {
                                                    setActionError(null);
                                                    setEditorState({ kind: 'edit', entry });
                                                }}
                                            >
                                                编辑
                                            </Button>
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                disabled={busy}
                                                onClick={() => pinMutation.mutate(entry)}
                                            >
                                                {entry.pinned ? '取消置顶' : '置顶'}
                                            </Button>
                                            <Button
                                                variant="danger"
                                                size="sm"
                                                disabled={busy}
                                                onClick={() => handleDeleteEntry(entry)}
                                            >
                                                删除
                                            </Button>
                                        </div>
                                    ) : null}
                                </li>
                            ))}
                        </ul>
                    )}

                    {/* Lazy-loaded cursor-paginated audit panel */}
                    <NotepadAuditPanel
                        chatId={chatId}
                        enabled={showAudit}
                        writable={writable}
                        restoringAuditId={restoringAuditId}
                        onRestore={handleRestoreAudit}
                    />
                </>
            )}

            <NotepadEditorSheet
                open={editorState.kind !== 'closed'}
                editing={editorState.kind === 'edit' ? editorState.entry : null}
                saving={upsertMutation.isPending}
                errorMessage={editorState.kind !== 'closed' ? actionError : null}
                onSubmit={handleSubmitEditor}
                onClose={closeEditor}
            />
        </section>
    );
};
