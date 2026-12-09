import { useCallback, useMemo } from 'react';
import type { TreeNode } from '../../contracts';
import { useHost } from '../../host';
import { joinClassNames } from '../../shared';
import { Button, Sheet } from '../../ui';
import { copyTextToClipboard } from './conversation-format';
import { actionMenuItem, actionMenuItemDanger, actionMenuList } from './conversations.module.css';

const EXCLUDE_CONFIRM_MESSAGE =
    '排除后这条消息不再进入模型上下文（对整个聊天生效），之后可以恢复。确定排除？';
const RESTORE_CONFIRM_MESSAGE = '恢复后这条消息会重新进入模型上下文。确定恢复？';

const nodeCopyTextOf = (node: TreeNode): string | null => {
    if (node.kind === 'bot') {
        if (node.reply.text !== null && node.reply.text !== '') return node.reply.text;
        return node.reply.richAnswerMarkdown ?? null;
    }
    return node.redacted ? null : node.text;
};

const nodeTitleOf = (node: TreeNode): string => {
    const num = node.number === null ? `#${node.messageId}` : `#${node.number}`;
    if (node.kind === 'bot') return `bot 回复 ${num}`;
    if (node.redacted) return `用户消息 ${num}`;
    return `${node.author.name} ${num}`;
};

export interface NodeActionMenuProps {
    readonly node: TreeNode | null;
    readonly member: boolean;
    readonly pending: boolean;
    readonly onClose: () => void;
    readonly onExclude: (messageId: number) => void;
    readonly onRestore: (messageId: number) => void;
    readonly onOpenReplyDetail: (firstMessageId: number) => void;
    readonly onSelectSubtree: (messageId: number) => void;
}

/**
 * Single shared action sheet for conversation message nodes.
 * One delegated listener instead of a per-row `<details>` + `document.addEventListener`.
 */
export const NodeActionMenu = ({
    node,
    member,
    pending,
    onClose,
    onExclude,
    onRestore,
    onOpenReplyDetail,
    onSelectSubtree,
}: NodeActionMenuProps) => {
    const host = useHost();

    const copyText = useMemo(() => (node === null ? null : nodeCopyTextOf(node)), [node]);
    const telegramLink =
        node !== null && node.kind === 'user' && !node.redacted ? node.telegramLink : null;
    const canOpenReply = node !== null && node.kind === 'bot' && node.reply.versionCount > 0;

    const handleExclude = useCallback(() => {
        if (node === null) return;
        const messageId = node.messageId;
        onClose();
        void host.ui
            .confirm({
                title: '排除消息',
                message: EXCLUDE_CONFIRM_MESSAGE,
                confirmLabel: '排除消息',
                intent: 'destructive',
                level: 'L2',
            })
            .then((result) => {
                if (result.confirmed) onExclude(messageId);
            });
    }, [node, onClose, host, onExclude]);

    const handleRestore = useCallback(() => {
        if (node === null) return;
        const messageId = node.messageId;
        onClose();
        void host.ui
            .confirm({
                title: '恢复消息',
                message: RESTORE_CONFIRM_MESSAGE,
                confirmLabel: '恢复消息',
                level: 'L2',
            })
            .then((result) => {
                if (result.confirmed) onRestore(messageId);
            });
    }, [node, onClose, host, onRestore]);

    const handleOpenTelegram = useCallback(() => {
        if (telegramLink === null) return;
        onClose();
        host.navigation.openUrl(telegramLink);
    }, [telegramLink, onClose, host]);

    const handleCopy = useCallback(() => {
        if (copyText === null || copyText === '') return;
        onClose();
        void copyTextToClipboard(copyText).then((ok) => {
            if (!ok) return;
            host.ui.haptic.impact('light');
            host.ui.toast({ message: '已复制消息正文', tone: 'success' });
        });
    }, [copyText, onClose, host]);

    const handleOpenReply = useCallback(() => {
        if (node === null || !canOpenReply) return;
        const messageId = node.messageId;
        onClose();
        onOpenReplyDetail(messageId);
    }, [node, canOpenReply, onClose, onOpenReplyDetail]);

    const handleSelectSubtree = useCallback(() => {
        if (node === null) return;
        const messageId = node.messageId;
        onClose();
        onSelectSubtree(messageId);
    }, [node, onClose, onSelectSubtree]);

    return (
        <Sheet
            open={node !== null}
            onClose={onClose}
            title={node === null ? undefined : nodeTitleOf(node)}
            description={node?.excluded === true ? '此消息当前已排除出模型上下文' : undefined}
            footer={
                <Button variant="secondary" fullWidth onClick={onClose}>
                    关闭
                </Button>
            }
        >
            {node !== null ? (
                <div className={actionMenuList}>
                    {canOpenReply ? (
                        <button type="button" className={actionMenuItem} onClick={handleOpenReply}>
                            <span>查看回复详情与诊断</span>
                            <span>›</span>
                        </button>
                    ) : null}

                    {copyText !== null && copyText !== '' ? (
                        <button type="button" className={actionMenuItem} onClick={handleCopy}>
                            <span>复制正文</span>
                        </button>
                    ) : null}

                    {telegramLink !== null ? (
                        <button type="button" className={actionMenuItem} onClick={handleOpenTelegram}>
                            <span>在 Telegram 中打开</span>
                            <span>↗</span>
                        </button>
                    ) : null}

                    {member ? (
                        <button type="button" className={actionMenuItem} onClick={handleSelectSubtree}>
                            <span>选中此子树（进入多选）</span>
                        </button>
                    ) : null}

                    {member && !node.excluded ? (
                        <button
                            type="button"
                            disabled={pending}
                            className={joinClassNames(actionMenuItem, actionMenuItemDanger)}
                            onClick={handleExclude}
                        >
                            <span>排除（不进模型上下文）</span>
                        </button>
                    ) : null}

                    {member && node.excluded ? (
                        <button
                            type="button"
                            disabled={pending}
                            className={actionMenuItem}
                            onClick={handleRestore}
                        >
                            <span>恢复进模型上下文</span>
                        </button>
                    ) : null}
                </div>
            ) : null}
        </Sheet>
    );
};
