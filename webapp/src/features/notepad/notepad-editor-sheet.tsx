import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
    NOTEPAD_CONTENT_MAX_CHARS,
    NOTEPAD_EXPIRES_MAX_DAYS,
    NOTEPAD_EXPIRES_MIN_DAYS,
    NOTEPAD_KEY_MAX_CHARS,
    NOTEPAD_MAX_TAGS,
    NOTEPAD_TITLE_MAX_CHARS,
    countCodePoints,
    normalizeNoteContent,
    normalizeNoteExpiresInDays,
    normalizeNoteKey,
    normalizeNoteTags,
    normalizeNoteTitle,
    type NotepadEntryView,
    type NotepadUpsertBody,
} from '../../contracts';
import { useHost } from '../../host';
import { Button, Sheet, Toggle } from '../../ui';
import {
    buttonRow,
    errorText,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    hint,
    input,
    stack,
    textarea,
} from './notepad.module.css';

export interface NotepadEditorSheetProps {
    readonly open: boolean;
    readonly editing: NotepadEntryView | null;
    readonly saving: boolean;
    readonly errorMessage: string | null;
    readonly onSubmit: (body: NotepadUpsertBody, isEdit: boolean) => void;
    readonly onClose: () => void;
}

const parseTagsInput = (raw: string): string[] =>
    raw
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

const NotepadEditorFormContent = ({
    editing,
    saving,
    errorMessage,
    onSubmit,
    onDirtyChange,
    onRequestClose,
}: {
    readonly editing: NotepadEntryView | null;
    readonly saving: boolean;
    readonly errorMessage: string | null;
    readonly onSubmit: (body: NotepadUpsertBody, isEdit: boolean) => void;
    readonly onDirtyChange: (dirty: boolean) => void;
    readonly onRequestClose: (dirty: boolean) => void;
}) => {
    const host = useHost();
    const isEdit = editing !== null;

    const initialTagsText = editing?.tags.join(', ') ?? '';
    const [key, setKey] = useState(editing?.key ?? '');
    const [title, setTitle] = useState(editing?.title ?? '');
    const [content, setContent] = useState(editing?.content ?? '');
    const [tagsInput, setTagsInput] = useState(initialTagsText);
    const [pinned, setPinned] = useState(editing?.pinned ?? false);
    const [expiresInput, setExpiresInput] = useState('');
    const [clearExpires, setClearExpires] = useState(false);
    const [validationError, setValidationError] = useState<string | null>(null);

    const dirty = useMemo(() => {
        if (!isEdit) {
            return (
                key.trim() !== '' ||
                title.trim() !== '' ||
                content.trim() !== '' ||
                tagsInput.trim() !== '' ||
                pinned ||
                expiresInput.trim() !== ''
            );
        }
        return (
            title !== editing.title ||
            content !== editing.content ||
            tagsInput !== initialTagsText ||
            pinned !== editing.pinned ||
            expiresInput.trim() !== '' ||
            clearExpires
        );
    }, [clearExpires, content, editing, expiresInput, initialTagsText, isEdit, key, pinned, tagsInput, title]);

    useEffect(() => {
        onDirtyChange(dirty);
    }, [dirty, onDirtyChange]);

    // Required lifecycle locks: hold both vertical swipe lock & closing confirmation while editor is open/dirty
    useEffect(() => {
        const releaseSwipeLock = host.lifecycle.holdVerticalSwipeLock();
        const releaseClosingGuard = host.lifecycle.holdClosingConfirmation();
        return () => {
            releaseSwipeLock();
            releaseClosingGuard();
        };
    }, [host]);

    const contentChars = useMemo(() => countCodePoints(content.trim()), [content]);
    const contentTooLong = contentChars > NOTEPAD_CONTENT_MAX_CHARS;

    const handleKeyChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setValidationError(null);
        setKey(event.target.value);
    }, []);
    const handleTitleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setValidationError(null);
        setTitle(event.target.value);
    }, []);
    const handleContentChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setValidationError(null);
        setContent(event.target.value);
    }, []);
    const handleTagsChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setValidationError(null);
        setTagsInput(event.target.value);
    }, []);
    const handleExpiresChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setValidationError(null);
        setExpiresInput(event.target.value);
        if (event.target.value.trim() !== '') setClearExpires(false);
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            setValidationError(null);

            const keyResult = normalizeNoteKey(isEdit ? editing.key : key);
            if (!keyResult.ok) {
                setValidationError(keyResult.message);
                return;
            }
            const titleResult = normalizeNoteTitle(title);
            if (!titleResult.ok) {
                setValidationError(titleResult.message);
                return;
            }
            const contentResult = normalizeNoteContent(content);
            if (!contentResult.ok) {
                setValidationError(contentResult.message);
                return;
            }
            const tagsResult = normalizeNoteTags(parseTagsInput(tagsInput));
            if (!tagsResult.ok) {
                setValidationError(tagsResult.message);
                return;
            }

            let expiresInDays: number | null | undefined;
            if (clearExpires) {
                expiresInDays = null;
            } else if (expiresInput.trim() !== '') {
                const parsed = Number(expiresInput.trim());
                const expiresResult = normalizeNoteExpiresInDays(parsed);
                if (!expiresResult.ok) {
                    setValidationError(expiresResult.message);
                    return;
                }
                expiresInDays = expiresResult.value;
            }

            const body: NotepadUpsertBody = {
                key: keyResult.value,
                title: titleResult.value,
                content: contentResult.value,
                tags: tagsResult.value,
                pinned,
                ...(expiresInDays !== undefined ? { expiresInDays } : {}),
                ...(editing !== null ? { expectedVersion: editing.version } : {}),
            };
            onSubmit(body, isEdit);
        },
        [clearExpires, content, editing, expiresInput, isEdit, key, onSubmit, pinned, tagsInput, title]
    );

    const handleCancelClick = useCallback(() => {
        onRequestClose(dirty);
    }, [dirty, onRequestClose]);

    const displayedError = validationError ?? errorMessage;

    return (
        <form id="kob-notepad-editor-form" className={stack} onSubmit={handleSubmit}>
            {!isEdit ? (
                <div className={fieldGroup}>
                    <label htmlFor="kob-notepad-key" className={fieldLabel}>
                        Key（唯一标识，≤{NOTEPAD_KEY_MAX_CHARS} 字）
                    </label>
                    <input
                        id="kob-notepad-key"
                        type="text"
                        className={input}
                        value={key}
                        onChange={handleKeyChange}
                        placeholder="如 alice-tz、group-glossary"
                        disabled={saving}
                        required
                    />
                </div>
            ) : null}

            <div className={fieldGroup}>
                <label htmlFor="kob-notepad-title" className={fieldLabel}>
                    标题（≤{NOTEPAD_TITLE_MAX_CHARS} 字）
                </label>
                <input
                    id="kob-notepad-title"
                    type="text"
                    className={input}
                    value={title}
                    onChange={handleTitleChange}
                    placeholder="简短概括这条备忘"
                    disabled={saving}
                    required
                />
            </div>

            <div className={fieldGroup}>
                <div className={fieldLabelRow}>
                    <label htmlFor="kob-notepad-content" className={fieldLabel}>
                        正文
                    </label>
                    <span className={contentTooLong ? errorText : hint}>
                        {contentChars}/{NOTEPAD_CONTENT_MAX_CHARS} 字
                    </span>
                </div>
                <textarea
                    id="kob-notepad-content"
                    className={textarea}
                    rows={6}
                    value={content}
                    onChange={handleContentChange}
                    placeholder="记录稳定的背景事实、偏好、约定或待办"
                    disabled={saving}
                    required
                />
            </div>

            <div className={fieldGroup}>
                <label htmlFor="kob-notepad-tags" className={fieldLabel}>
                    标签（逗号或空格分隔，最多 {NOTEPAD_MAX_TAGS} 个）
                </label>
                <input
                    id="kob-notepad-tags"
                    type="text"
                    className={input}
                    value={tagsInput}
                    onChange={handleTagsChange}
                    placeholder="如 member, 梗, 待办"
                    disabled={saving}
                />
            </div>

            <Toggle
                label="置顶显示"
                description="置顶条目会在每轮尾部展开摘要（每聊天最多 5 条）"
                checked={pinned}
                disabled={saving}
                onChange={setPinned}
            />

            <div className={fieldGroup}>
                <label htmlFor="kob-notepad-expires" className={fieldLabel}>
                    可选过期天数（{NOTEPAD_EXPIRES_MIN_DAYS}–{NOTEPAD_EXPIRES_MAX_DAYS} 天，留空长期有效）
                </label>
                <input
                    id="kob-notepad-expires"
                    type="number"
                    min={NOTEPAD_EXPIRES_MIN_DAYS}
                    max={NOTEPAD_EXPIRES_MAX_DAYS}
                    className={input}
                    value={expiresInput}
                    onChange={handleExpiresChange}
                    placeholder="留空=保持不变或长期有效"
                    disabled={saving}
                />
                {editing !== null && editing.expiresAt !== null ? (
                    <Toggle
                        label="清除过期时间（改为长期有效）"
                        checked={clearExpires}
                        disabled={saving}
                        onChange={setClearExpires}
                    />
                ) : null}
            </div>

            {displayedError !== null ? (
                <p className={errorText} role="alert">
                    {displayedError}
                </p>
            ) : null}

            <div className={buttonRow}>
                <Button type="submit" variant="primary" loading={saving} disabled={contentTooLong}>
                    {isEdit ? '保存修改' : '创建条目'}
                </Button>
                <Button variant="secondary" disabled={saving} onClick={handleCancelClick}>
                    取消
                </Button>
            </div>
        </form>
    );
};

/** Modal sheet hosting Notepad create/edit form with swipe-lock and closing-confirmation guards. */
export const NotepadEditorSheet = ({
    open,
    editing,
    saving,
    errorMessage,
    onSubmit,
    onClose,
}: NotepadEditorSheetProps) => {
    const host = useHost();
    const dirtyRef = useRef(false);

    const handleDirtyChange = useCallback((nextDirty: boolean) => {
        dirtyRef.current = nextDirty;
    }, []);

    const handleRequestClose = useCallback(
        (dirty: boolean) => {
            if (saving) return;
            if (!dirty) {
                onClose();
                return;
            }
            void host.ui
                .confirm({
                    title: '放弃未保存的修改？',
                    message: '当前表单还有未保存的内容，关闭后会丢失。',
                    confirmLabel: '放弃修改',
                    cancelLabel: '继续编辑',
                    intent: 'destructive',
                    level: 'L1',
                })
                .then((result) => {
                    if (result.confirmed) onClose();
                });
        },
        [host.ui, onClose, saving]
    );

    const handleSheetBackdropOrEsc = useCallback(() => {
        handleRequestClose(dirtyRef.current);
    }, [handleRequestClose]);

    return (
        <Sheet
            open={open}
            onClose={handleSheetBackdropOrEsc}
            title={editing !== null ? `编辑条目：${editing.key}` : '新建小本本条目'}
            description={editing !== null ? `当前版本 v${editing.version}` : '按聊天隔离的长期备忘'}
            closeOnBackdrop={!saving}
            closeOnEscape={!saving}
        >
            <NotepadEditorFormContent
                key={editing !== null ? `${editing.key}:${editing.version}` : 'create'}
                editing={editing}
                saving={saving}
                errorMessage={errorMessage}
                onSubmit={onSubmit}
                onDirtyChange={handleDirtyChange}
                onRequestClose={handleRequestClose}
            />
        </Sheet>
    );
};
