import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { CONVERSATION_LINK_SPLICE_MAX, type LinkSpliceResponse } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { Button, Card, SectionHeader } from '../../ui';
import { describeSpliceFailureMessage, spliceConversationLinks } from './conversation-api';
import {
    errorText,
    hintText,
    inlineRow,
    noticeBox,
    pageStack,
    textareaInput,
} from './conversations.module.css';

const linksOf = (text: string): string[] =>
    text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .slice(0, CONVERSATION_LINK_SPLICE_MAX);

const resultTextOf = (result: LinkSpliceResponse): string => {
    const lines = [`已拼接 ${result.attachedRoots} 个会话`];
    if (result.alreadyInTree.length > 0) lines.push(`${result.alreadyInTree.length} 条已在当前会话里`);
    if (result.missing.length > 0) lines.push(`${result.missing.length} 条找不到目标消息`);
    if (result.foreign.length > 0) lines.push(`${result.foreign.length} 条不属于本聊天`);
    if (result.invalid.length > 0) lines.push(`${result.invalid.length} 条不是有效的消息链接`);
    return lines.join('；');
};

export interface LinksFormProps {
    readonly chatId: number;
    readonly rootId: number;
    readonly onAttached: () => void;
    readonly onClose: () => void;
}

/** Stitch conversation panel (`/chat <link>` equivalent) with vertical swipe lock. */
export const LinksForm = ({ chatId, rootId, onAttached, onClose }: LinksFormProps) => {
    const api = usePanelApi();
    const host = useHost();
    const [text, setText] = useState('');
    const [result, setResult] = useState<LinkSpliceResponse | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    // Prevent Telegram vertical swipe-to-close while editing/pasting multi-line links
    useEffect(() => host.lifecycle.holdVerticalSwipeLock(), [host]);

    const links = useMemo(() => linksOf(text), [text]);

    const spliceMutation = useMutation({
        mutationFn: (payload: readonly string[]) =>
            spliceConversationLinks(api, chatId, rootId, payload),
        onSuccess: (response) => {
            setResult(response);
            setErrorMessage(null);
            host.ui.haptic.notify('success');
            if (response.attachedRoots > 0) onAttached();
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            setErrorMessage(describeSpliceFailureMessage(error).message);
        },
    });

    const handleInput = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
        setText(event.target.value);
    }, []);

    const handleSubmit = useCallback(() => {
        if (links.length === 0 || spliceMutation.isPending) return;
        spliceMutation.mutate(links);
    }, [links, spliceMutation]);

    return (
        <Card>
            <div className={pageStack}>
                <SectionHeader
                    title="拼接对话"
                    subtitle={`每行一个本聊天消息链接（t.me/…），最多 ${CONVERSATION_LINK_SPLICE_MAX} 条，拼接后不可撤销`}
                />
                <textarea
                    className={textareaInput}
                    value={text}
                    rows={4}
                    disabled={spliceMutation.isPending}
                    placeholder={'https://t.me/…/123\nhttps://t.me/…/456'}
                    aria-label="消息链接"
                    onChange={handleInput}
                />
                <div className={inlineRow}>
                    <Button
                        variant="primary"
                        size="sm"
                        loading={spliceMutation.isPending}
                        disabled={links.length === 0}
                        onClick={handleSubmit}
                    >
                        拼接 ({links.length})
                    </Button>
                    <Button variant="secondary" size="sm" onClick={onClose}>
                        关闭
                    </Button>
                </div>
                {errorMessage !== null ? <p className={errorText}>{errorMessage}</p> : null}
                {result !== null ? (
                    <div className={noticeBox} role="status">
                        <span>{resultTextOf(result)}</span>
                        {result.notice !== null ? <p className={hintText}>{result.notice}</p> : null}
                    </div>
                ) : null}
            </div>
        </Card>
    );
};
