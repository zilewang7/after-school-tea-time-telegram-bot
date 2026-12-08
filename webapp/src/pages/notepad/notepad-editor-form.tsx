import { useCallback, useMemo, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import {
    NOTEPAD_CONTENT_MAX_CHARS,
    NOTEPAD_EXPIRES_MAX_DAYS,
    NOTEPAD_EXPIRES_MIN_DAYS,
    NOTEPAD_KEY_MAX_CHARS,
    NOTEPAD_TITLE_MAX_CHARS,
    countCodePoints,
} from '../../../../src/shared/contracts/index.js';
import type { NotepadEntryView, NotepadUpsertBody } from '../../api';
import { ToggleRow } from '../../components/toggle-row';

export interface NotepadEditorFormProps {
    editing: NotepadEntryView | null;
    saving: boolean;
    error: string | null;
    onSubmit: (body: NotepadUpsertBody, isEdit: boolean) => void;
    onCancel: () => void;
}

const parseTagsInput = (raw: string): string[] =>
    raw
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

/** Create or edit one notepad entry */
export const NotepadEditorForm = ({
    editing,
    saving,
    error,
    onSubmit,
    onCancel,
}: NotepadEditorFormProps) => {
    const isEdit = editing !== null;
    const [key, setKey] = useState(editing?.key ?? '');
    const [title, setTitle] = useState(editing?.title ?? '');
    const [content, setContent] = useState(editing?.content ?? '');
    const [tagsInput, setTagsInput] = useState(editing?.tags.join(', ') ?? '');
    const [pinned, setPinned] = useState(editing?.pinned ?? false);
    const [expiresInput, setExpiresInput] = useState('');
    const [clearExpires, setClearExpires] = useState(false);

    const contentChars = useMemo(() => countCodePoints(content.trim()), [content]);
    const contentTooLong = contentChars > NOTEPAD_CONTENT_MAX_CHARS;

    const handleKeyChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setKey(event.target.value);
    }, []);
    const handleTitleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setTitle(event.target.value);
    }, []);
    const handleContentChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setContent(event.target.value);
    }, []);
    const handleTagsChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setTagsInput(event.target.value);
    }, []);
    const handleExpiresChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setExpiresInput(event.target.value);
        if (event.target.value.trim() !== '') setClearExpires(false);
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const parsedDays =
                expiresInput.trim() === '' ? undefined : Number.parseInt(expiresInput.trim(), 10);
            const expiresInDays = clearExpires
                ? null
                : parsedDays !== undefined && Number.isFinite(parsedDays)
                  ? parsedDays
                  : undefined;

            const body: NotepadUpsertBody = {
                key: key.trim(),
                title: title.trim(),
                content: content.trim(),
                tags: parseTagsInput(tagsInput),
                pinned,
                ...(expiresInDays !== undefined ? { expiresInDays } : {}),
                ...(editing !== null ? { expectedVersion: editing.version } : {}),
            };
            onSubmit(body, isEdit);
        },
        [clearExpires, content, editing, expiresInput, isEdit, key, onSubmit, pinned, tagsInput, title]
    );

    return (
        <form className="section" onSubmit={handleSubmit}>
            <h2 className="section-title">{isEdit ? `编辑条目：${editing.key}` : '新建小本本条目'}</h2>

            {!isEdit && (
                <div className="field-group">
                    <label htmlFor="notepad-key" className="field-label">
                        Key（唯一主题标识，≤{NOTEPAD_KEY_MAX_CHARS} 字）
                    </label>
                    <input
                        id="notepad-key"
                        type="text"
                        className="field"
                        value={key}
                        onChange={handleKeyChange}
                        placeholder="如 alice-tz、group-glossary"
                        disabled={saving}
                        required
                    />
                </div>
            )}

            <div className="field-group">
                <label htmlFor="notepad-title" className="field-label">
                    标题（≤{NOTEPAD_TITLE_MAX_CHARS} 字）
                </label>
                <input
                    id="notepad-title"
                    type="text"
                    className="field"
                    value={title}
                    onChange={handleTitleChange}
                    placeholder="简短概括这条备忘"
                    disabled={saving}
                    required
                />
            </div>

            <div className="field-group">
                <label htmlFor="notepad-content" className="field-label">
                    正文（{contentChars}/{NOTEPAD_CONTENT_MAX_CHARS} 字）
                </label>
                <textarea
                    id="notepad-content"
                    className="field addendum-input"
                    rows={5}
                    value={content}
                    onChange={handleContentChange}
                    placeholder="记录稳定的背景事实、偏好、约定或待办"
                    disabled={saving}
                    required
                />
                {contentTooLong && (
                    <p className="error-text">超出 {NOTEPAD_CONTENT_MAX_CHARS} 字上限</p>
                )}
            </div>

            <div className="field-group">
                <label htmlFor="notepad-tags" className="field-label">
                    标签（逗号或空格分隔，最多 5 个）
                </label>
                <input
                    id="notepad-tags"
                    type="text"
                    className="field"
                    value={tagsInput}
                    onChange={handleTagsChange}
                    placeholder="如 member, 梗, 待办"
                    disabled={saving}
                />
            </div>

            <ToggleRow
                label="置顶显示"
                description="置顶条目会在每轮尾部直接展开前 250 字正文（每聊天最多 5 条）"
                checked={pinned}
                disabled={saving}
                onChange={setPinned}
            />

            <div className="field-group">
                <label htmlFor="notepad-expires" className="field-label">
                    可选过期天数（{NOTEPAD_EXPIRES_MIN_DAYS}–{NOTEPAD_EXPIRES_MAX_DAYS} 天，留空保持不变/长期）
                </label>
                <input
                    id="notepad-expires"
                    type="number"
                    min={NOTEPAD_EXPIRES_MIN_DAYS}
                    max={NOTEPAD_EXPIRES_MAX_DAYS}
                    className="field"
                    value={expiresInput}
                    onChange={handleExpiresChange}
                    placeholder="留空=长期有效"
                    disabled={saving}
                />
                {editing?.expiresAt !== null && editing !== null && (
                    <ToggleRow
                        label="清除过期时间（改为长期有效）"
                        description={null}
                        checked={clearExpires}
                        disabled={saving}
                        onChange={setClearExpires}
                    />
                )}
            </div>

            {error !== null && <p className="error-text">{error}</p>}

            <div className="button-row">
                <button
                    type="submit"
                    className="button primary"
                    disabled={saving || contentTooLong}
                >
                    {saving ? '保存中…' : isEdit ? '保存修改' : '创建条目'}
                </button>
                <button
                    type="button"
                    className="button secondary"
                    disabled={saving}
                    onClick={onCancel}
                >
                    取消
                </button>
            </div>
        </form>
    );
};
