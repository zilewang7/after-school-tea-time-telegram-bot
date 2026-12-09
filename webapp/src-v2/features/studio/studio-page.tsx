import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { useParams } from 'react-router';
import { usePanelApi, panelQueryKeys } from '../../query';
import { ErrorState, ReadOnlyBanner, Spinner } from '../../ui';
import { describeStudioReadError } from './studio-errors';
import { StudioHeader } from './studio-header';
import { StudioMemberWorkbench } from './studio-member-workbench';
import { loadingBox, page } from './studio.module.css';

const CHAT_ID_PATTERN = /^-?\d+$/;

const parseChatId = (raw: string | undefined): number | null => {
    if (raw === undefined || !CHAT_ID_PATTERN.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
};

/** Resolves access first: studio routes are member-only, so observers never hit them. */
const StudioWorkspace = ({ chatId }: { readonly chatId: number }) => {
    const api = usePanelApi();

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
    });
    const detailQuery = useQuery({
        queryKey: panelQueryKeys.chatDetail(chatId),
        queryFn: ({ signal }) => api.getChatDetail(chatId, signal),
    });

    const handleRetry = useCallback(() => {
        void detailQuery.refetch();
        void meQuery.refetch();
    }, [detailQuery, meQuery]);

    const chatTitle = detailQuery.data?.chat.title ?? `聊天 ${chatId}`;

    if (detailQuery.isPending || meQuery.isPending) {
        return (
            <>
                <StudioHeader chatId={chatId} chatTitle={chatTitle} health={null} />
                <div className={loadingBox}>
                    <Spinner size="md" label="正在加载视觉工坊" />
                    <span>正在加载视觉工坊…</span>
                </div>
            </>
        );
    }

    if (detailQuery.isError || meQuery.isError) {
        const error = detailQuery.isError ? detailQuery.error : meQuery.error;
        return (
            <>
                <StudioHeader chatId={chatId} chatTitle={chatTitle} health={null} />
                <ErrorState message={describeStudioReadError(error, '加载聊天信息失败')} onRetry={handleRetry} />
            </>
        );
    }

    const isOwner = meQuery.data.isOwner;
    if (detailQuery.data.chat.access === 'observer') {
        return (
            <>
                <StudioHeader chatId={chatId} chatTitle={chatTitle} health={null} />
                <ReadOnlyBanner
                    reason="observer"
                    message="视觉工坊仅对本群成员开放：观察者不能提交生成任务，也不能浏览群画廊。"
                />
            </>
        );
    }

    return (
        <StudioMemberWorkbench
            chatId={chatId}
            chatTitle={chatTitle}
            isOwner={isOwner}
            imageToolDisabled={!isOwner && detailQuery.data.settings.toolOverrides?.image === false}
        />
    );
};

/**
 * Visual workshop (/c/:chatId/studio): /pic and /vid parameter forms, async
 * jobs with live progress, and the group gallery with one-tap recipe reuse.
 */
export const StudioPage = () => {
    const { chatId: rawChatId } = useParams();
    const chatId = useMemo(() => parseChatId(rawChatId), [rawChatId]);

    return (
        <section className={page} aria-label="视觉工坊">
            {chatId === null ? (
                <ErrorState title="无效的聊天 ID" message={`无法解析聊天标识：${rawChatId ?? '空'}`} />
            ) : (
                <StudioWorkspace chatId={chatId} />
            )}
        </section>
    );
};
