import { useCallback, type ChangeEvent, type ClipboardEvent } from 'react';
import { joinClassNames } from '../../../shared';
import { Button } from '../../../ui';
import { fieldGroup, pasteZone, textarea } from '../tools.module.css';

interface PasteZoneProps {
    readonly value: string;
    readonly onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
    readonly onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
    readonly onReadClipboard: (() => void) | null;
    readonly reading: boolean;
}

/** Paste target supporting mobile long-press paste and optional direct clipboard read. */
export const PasteZone = ({ value, onChange, onPaste, onReadClipboard, reading }: PasteZoneProps) => {
    const handleRead = useCallback(() => {
        if (onReadClipboard !== null) onReadClipboard();
    }, [onReadClipboard]);

    return (
        <div className={fieldGroup}>
            <textarea
                aria-label="粘贴 Telegram 消息"
                className={joinClassNames(textarea, pasteZone)}
                rows={4}
                placeholder="在 Telegram 里复制一条带格式的消息，然后点这里粘贴（Ctrl/⌘+V 或长按选择粘贴）"
                value={value}
                onChange={onChange}
                onPaste={onPaste}
            />
            {onReadClipboard !== null ? (
                <Button variant="secondary" loading={reading} onClick={handleRead}>
                    {reading ? '读取中…' : '从剪贴板读取'}
                </Button>
            ) : null}
        </div>
    );
};
