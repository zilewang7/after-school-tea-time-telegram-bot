import { useCallback, useMemo, useState } from 'react';
import type { ChangeEvent } from 'react';
import { match } from 'ts-pattern';
import { describeWriteFailure } from '../../api';
import type { NotepadEntryView, NotepadUpsertBody } from '../../api';
import { ErrorView, LoadingView } from '../../components/status-views';
import { ToggleRow } from '../../components/toggle-row';
import { useChatScope } from '../../context/chat-scope-context';
import { useMe } from '../../context/me-context';
import { useApi } from '../../context/panel-context';
import { chatLabelOf, formatDateTime } from '../../format';
import { useApiQuery } from '../../hooks/use-api-query';
import { useConfirm, useSuccessHaptic } from '../../hooks/use-telegram-feedback';
import { NotepadAuditSection } from './notepad-audit-section';
import { NotepadEditorForm } from './notepad-editor-form';

const CLEAR_CONFIRM_TEXT = '确定清空本聊天的全部小本本条目？清空后可在审计记录中逐条恢复单条旧改动。';

/** /c/:chatId/notepad: per-chat notepad governance, read-only lock, and audit restore */
export const ChatNotepadPage = () => {
    const { chatId, header, detail } = useChatScope();
    const { me } = useMe();
    const api = useApi();
    const confirm = useConfirm();
    const notifySaved = useSuccessHaptic();

    const [searchText, setSearchText] = useState('');
    const [selectedTag, setSelectedTag] = useState('');
    const [editorMode, setEditorMode] = useState<
        { kind: 'closed' } | { kind: 'create' } | { kind: 'edit'; entry: NotepadEntryView }
    >({ kind: 'closed' });
    const [busy, setBusy] = useState(false);
    const [restoringId, setRestoringId] = useState<number | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [showAudit, setShowAudit] = useState(false);

    const loadNotepad = useCallback(
        (signal: AbortSignal) =>
            api.getNotepad(
                chatId,
                {
                    ...(searchText.trim() !== '' ? { query: searchText.trim() } : {}),
                    ...(selectedTag !== '' ? { tag: selectedTag } : {}),
                },
                signal
            ),
        [api, chatId, searchText, selectedTag]
    );
    const notepadQuery = useApiQuery(loadNotepad);

    const loadAudit = useCallback(
        (signal: AbortSignal) => api.getNotepadAudit(chatId, null, signal),
        [api, chatId]
    );
    const auditQuery = useApiQuery(loadAudit);

    const subtitle = useMemo(() => (header === null ? null : chatLabelOf(header.name)), [header]);
    const settingsLocked =
        detail.state.status === 'success' ? detail.state.data.settings.settingsLocked : false;
    const writable = !settingsLocked || me.isOwner;

    const refreshAll = useCallback(() => {
        notepadQuery.refresh();
        auditQuery.refresh();
        detail.refresh();
    }, [auditQuery, detail, notepadQuery]);

    const handleSearchChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setSearchText(event.target.value);
    }, []);

    const handleTagChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        setSelectedTag(event.target.value);
    }, []);

    const handleToggleReadOnly = useCallback(
        (nextReadOnly: boolean) => {
            if (detail.state.status !== 'success') return;
            setBusy(true);
            setActionError(null);
            void api
                .patchChatSettings(chatId, {
                    notepadReadOnly: nextReadOnly,
                    expectedUpdatedAt: detail.state.data.settings.updatedAt,
                })
                .then((result) => {
                    setBusy(false);
                    if (!result.ok) {
                        setActionError(describeWriteFailure(result.failure).message);
                        return;
                    }
                    notifySaved();
                    refreshAll();
                });
        },
        [api, chatId, detail.state, notifySaved, refreshAll]
    );

    const handleSubmitEditor = useCallback(
        (body: NotepadUpsertBody, isEdit: boolean) => {
            setBusy(true);
            setActionError(null);
            const request = isEdit
                ? api.updateNotepadEntry(chatId, body.key, {
                      title: body.title,
                      content: body.content,
                      ...(body.tags !== undefined ? { tags: body.tags } : {}),
                      ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
                      ...(body.expiresInDays !== undefined ? { expiresInDays: body.expiresInDays } : {}),
                      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
                  })
                : api.createNotepadEntry(chatId, body);
            void request.then((result) => {
                setBusy(false);
                if (!result.ok) {
                    setActionError(describeWriteFailure(result.failure).message);
                    return;
                }
                setEditorMode({ kind: 'closed' });
                notifySaved();
                refreshAll();
            });
        },
        [api, chatId, notifySaved, refreshAll]
    );

    const handleTogglePin = useCallback(
        (entry: NotepadEntryView) => {
            setBusy(true);
            setActionError(null);
            void api
                .updateNotepadEntry(chatId, entry.key, {
                    title: entry.title,
                    content: entry.content,
                    tags: entry.tags,
                    pinned: !entry.pinned,
                    expectedVersion: entry.version,
                })
                .then((result) => {
                    setBusy(false);
                    if (!result.ok) {
                        setActionError(describeWriteFailure(result.failure).message);
                        return;
                    }
                    notifySaved();
                    refreshAll();
                });
        },
        [api, chatId, notifySaved, refreshAll]
    );

    const handleDelete = useCallback(
        (entry: NotepadEntryView) => {
            void confirm(`确定删除小本本条目「${entry.title}」（${entry.key}）？`).then((confirmed) => {
                if (!confirmed) return;
                setBusy(true);
                setActionError(null);
                void api.deleteNotepadEntry(chatId, entry.key).then((result) => {
                    setBusy(false);
                    if (!result.ok) {
                        setActionError(describeWriteFailure(result.failure).message);
                        return;
                    }
                    notifySaved();
                    refreshAll();
                });
            });
        },
        [api, chatId, confirm, notifySaved, refreshAll]
    );

    const handleClear = useCallback(() => {
        void confirm(CLEAR_CONFIRM_TEXT).then((confirmed) => {
            if (!confirmed) return;
            setBusy(true);
            setActionError(null);
            void api.clearNotepad(chatId).then((result) => {
                setBusy(false);
                if (!result.ok) {
                    setActionError(describeWriteFailure(result.failure).message);
                    return;
                }
                notifySaved();
                refreshAll();
            });
        });
    }, [api, chatId, confirm, notifySaved, refreshAll]);

    const handleRestore = useCallback(
        (auditId: number) => {
            void confirm('确定用这条改前快照恢复该条目？').then((confirmed) => {
                if (!confirmed) return;
                setRestoringId(auditId);
                setActionError(null);
                void api.restoreNotepadAudit(chatId, auditId).then((result) => {
                    setRestoringId(null);
                    if (!result.ok) {
                        setActionError(describeWriteFailure(result.failure).message);
                        return;
                    }
                    notifySaved();
                    refreshAll();
                });
            });
        },
        [api, chatId, confirm, notifySaved, refreshAll]
    );

    const openCreate = useCallback(() => {
        setActionError(null);
        setEditorMode({ kind: 'create' });
    }, []);

    const closeEditor = useCallback(() => {
        setActionError(null);
        setEditorMode({ kind: 'closed' });
    }, []);

    const toggleAudit = useCallback(() => {
        setShowAudit((previous) => !previous);
    }, []);

    return (
        <>
            <header className="page-header">
                <h1>小本本</h1>
                {subtitle !== null && <p className="hint">{subtitle}</p>}
            </header>

            {!writable && (
                <section className="section">
                    <p className="notice warning">本聊天设置已被机主锁定，小本本当前只读</p>
                </section>
            )}

            {editorMode.kind !== 'closed' && (
                <NotepadEditorForm
                    key={editorMode.kind === 'edit' ? `${editorMode.entry.key}-${editorMode.entry.version}` : 'create'}
                    editing={editorMode.kind === 'edit' ? editorMode.entry : null}
                    saving={busy}
                    error={actionError}
                    onSubmit={handleSubmitEditor}
                    onCancel={closeEditor}
                />
            )}

            {match(notepadQuery.state)
                .with({ status: 'loading' }, () => (
                    <section className="section">
                        <LoadingView />
                    </section>
                ))
                .with({ status: 'error' }, ({ failure }) => (
                    <section className="section">
                        <ErrorView failure={failure} onRetry={notepadQuery.reload} />
                    </section>
                ))
                .with({ status: 'success' }, ({ data }) => (
                    <>
                        <section className="section">
                            <p className="hint">
                                已用 {data.quota.count}/{data.quota.maxEntries} 条 · 置顶{' '}
                                {data.quota.pinnedCount}/{data.quota.maxPinned} 条 ·{' '}
                                {data.quota.totalChars}/{data.quota.maxChatChars} 字
                                {!data.toolEnabled ? '（当前聊天未开启小本本工具）' : ''}
                            </p>

                            <ToggleRow
                                label="模型只读模式"
                                description="开启后模型仍可查阅小本本，但禁止自动写入、修改或删除"
                                checked={data.readOnly}
                                disabled={!writable || busy}
                                onChange={handleToggleReadOnly}
                            />

                            <div className="field-group">
                                <input
                                    type="search"
                                    className="input"
                                    value={searchText}
                                    onChange={handleSearchChange}
                                    placeholder="搜索 key、标题、正文或标签…"
                                />
                            </div>

                            {data.allTags.length > 0 && (
                                <div className="field-group">
                                    <select
                                        className="input"
                                        value={selectedTag}
                                        onChange={handleTagChange}
                                        aria-label="按标签筛选"
                                    >
                                        <option value="">全部标签</option>
                                        {data.allTags.map((tag) => (
                                            <option key={tag} value={tag}>
                                                {tag}
                                            </option>
                                        ))}
                                    </select>
                                </div>
                            )}

                            <div className="button-row">
                                {writable && editorMode.kind === 'closed' && (
                                    <button
                                        type="button"
                                        className="button primary"
                                        disabled={busy}
                                        onClick={openCreate}
                                    >
                                        新建条目
                                    </button>
                                )}
                                <button
                                    type="button"
                                    className="button secondary"
                                    onClick={toggleAudit}
                                >
                                    {showAudit ? '收起改动记录' : '改动记录与恢复'}
                                </button>
                                {writable && data.quota.count > 0 && (
                                    <button
                                        type="button"
                                        className="button danger"
                                        disabled={busy}
                                        onClick={handleClear}
                                    >
                                        清空全部
                                    </button>
                                )}
                            </div>

                            {actionError !== null && editorMode.kind === 'closed' && (
                                <p className="error-text">{actionError}</p>
                            )}
                        </section>

                        <section className="section">
                            {data.entries.length === 0 ? (
                                <p className="placeholder">暂无匹配的小本本条目</p>
                            ) : (
                                <ul className="list">
                                    {data.entries.map((entry) => (
                                        <li key={entry.id} className="list-item">
                                            <div>
                                                <p>
                                                    <strong>{entry.title}</strong>{' '}
                                                    <span className="hint">({entry.key})</span>
                                                </p>
                                                <p className="hint">
                                                    {entry.pinned ? '置顶 · ' : ''}
                                                    {entry.source === 'model' ? '模型记录' : '人工维护'} · v
                                                    {entry.version} · 更新 {formatDateTime(entry.updatedAt)}
                                                    {entry.expiresAt !== null
                                                        ? ` · 过期 ${formatDateTime(entry.expiresAt)}`
                                                        : ''}
                                                </p>
                                                {entry.tags.length > 0 && (
                                                    <p className="hint">标签：{entry.tags.join(' / ')}</p>
                                                )}
                                                <pre className="code-block">{entry.content}</pre>
                                                {writable && (
                                                    <div className="button-row">
                                                        <button
                                                            type="button"
                                                            className="button secondary"
                                                            disabled={busy}
                                                            onClick={() => {
                                                                setActionError(null);
                                                                setEditorMode({ kind: 'edit', entry });
                                                            }}
                                                        >
                                                            编辑
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="button secondary"
                                                            disabled={busy}
                                                            onClick={() => handleTogglePin(entry)}
                                                        >
                                                            {entry.pinned ? '取消置顶' : '置顶'}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="button danger"
                                                            disabled={busy}
                                                            onClick={() => handleDelete(entry)}
                                                        >
                                                            删除
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>

                        {showAudit && (
                            <NotepadAuditSection
                                query={auditQuery}
                                writable={writable}
                                restoringId={restoringId}
                                onRestore={handleRestore}
                            />
                        )}
                    </>
                ))
                .exhaustive()}
        </>
    );
};
