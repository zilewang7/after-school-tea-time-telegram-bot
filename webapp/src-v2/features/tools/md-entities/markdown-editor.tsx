import { useCallback, type ChangeEvent } from 'react';
import { fieldGroup, fieldLabel, fieldLabelRow, hint, textarea } from '../tools.module.css';

/** Telegram single-message UTF-16 length limit used for preview budget hints. */
export const TELEGRAM_MAX_LENGTH = 4096;

const PLACEHOLDER = '粘贴 Markdown：**粗体**、`行内代码`、> 引用、```代码块```、[链接](https://example.com)';

interface MarkdownEditorProps {
    readonly value: string;
    readonly onChange: (value: string) => void;
}

/** Monospace Markdown input with live character count. */
export const MarkdownEditor = ({ value, onChange }: MarkdownEditorProps) => {
    const handleChange = useCallback(
        (event: ChangeEvent<HTMLTextAreaElement>) => onChange(event.target.value),
        [onChange]
    );

    return (
        <div className={fieldGroup}>
            <div className={fieldLabelRow}>
                <label className={fieldLabel} htmlFor="tools-markdown-input">
                    Markdown
                </label>
                <span className={hint}>{value.length} 字符</span>
            </div>
            <textarea
                id="tools-markdown-input"
                className={textarea}
                value={value}
                rows={10}
                spellCheck={false}
                placeholder={PLACEHOLDER}
                onChange={handleChange}
            />
        </div>
    );
};
