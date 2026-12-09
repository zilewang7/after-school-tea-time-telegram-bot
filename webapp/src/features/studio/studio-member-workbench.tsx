import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useRef } from 'react';
import { isCloudStudioEngine, type StudioGenerationItemView } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { ErrorState, Spinner } from '../../ui';
import { getStudioMeta } from './studio-api';
import { StudioCreationPanel } from './studio-creation-panel';
import { describeStudioReadError } from './studio-errors';
import { describeStudioHealth } from './studio-format';
import { StudioGallery } from './studio-gallery';
import { StudioHeader, StudioTabs } from './studio-header';
import { StudioJobsPanel } from './studio-jobs-panel';
import { studioQueryKeys } from './studio-query-keys';
import { formColumn, hiddenOnMobile, loadingBox, sideColumn, workbench } from './studio.module.css';
import { useStudioDrafts } from './use-studio-drafts';
import { useStudioJobs } from './use-studio-jobs';

const META_REFRESH_INTERVAL_MS = 30_000;

export interface StudioMemberWorkbenchProps {
    readonly chatId: number;
    readonly chatTitle: string;
    readonly isOwner: boolean;
    /** Members are refused when the chat turned the image tool group off. */
    readonly imageToolDisabled: boolean;
}

/** Member view: header + health pill, tabs, parameter form, live job queue and the group gallery. */
export const StudioMemberWorkbench = ({ chatId, chatTitle, isOwner, imageToolDisabled }: StudioMemberWorkbenchProps) => {
    const api = usePanelApi();
    const host = useHost();
    const formColumnRef = useRef<HTMLDivElement | null>(null);
    const drafts = useStudioDrafts();
    const { applyReuse, attachFromGallery, clearUnlockedSeed, selectTab } = drafts;

    const metaQuery = useQuery({
        queryKey: studioQueryKeys.meta(chatId),
        queryFn: ({ signal }) => getStudioMeta(api, chatId, signal),
        refetchInterval: META_REFRESH_INTERVAL_MS,
    });

    const handleSubmitted = useCallback(
        (job: StudioGenerationItemView) => {
            clearUnlockedSeed(job.kind);
        },
        [clearUnlockedSeed]
    );
    const jobs = useStudioJobs({ chatId, enabled: true, onSubmitted: handleSubmitted });

    const health = useMemo(
        () => describeStudioHealth(metaQuery.data, metaQuery.isError),
        [metaQuery.data, metaQuery.isError]
    );

    const cloudEngines = useMemo(() => metaQuery.data?.cloudEngines ?? [], [metaQuery.data]);

    const blockedReason = useMemo(() => {
        if (imageToolDisabled) return '本聊天已关闭生图能力，请联系机主在工具开关中启用';
        if (metaQuery.data === undefined) return null;
        if (drafts.creationTab === 'pic' && isCloudStudioEngine(drafts.picForm.engine)) {
            const matched = cloudEngines.find((entry) => entry.engine === drafts.picForm.engine);
            if (matched === undefined || !matched.configured) {
                return `云端引擎 ${drafts.picForm.engine} 未配置，暂时无法提交`;
            }
            return null;
        }
        if (!metaQuery.data.configured) {
            return '视觉创作服务（ComfyUI）未配置，暂时无法提交';
        }
        return null;
    }, [cloudEngines, drafts.creationTab, drafts.picForm.engine, imageToolDisabled, metaQuery.data]);

    const workflows = useMemo(() => metaQuery.data?.workflows ?? [], [metaQuery.data]);

    const scrollFormIntoView = useCallback(() => {
        formColumnRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    }, []);

    const handleReuse = useCallback(
        (item: StudioGenerationItemView, lockSeed: boolean) => {
            applyReuse(item, lockSeed, isOwner);
            host.ui.haptic.notify('success');
            host.ui.toast({ message: lockSeed ? '已回填参数并锁定 Seed' : '已回填全部参数', tone: 'success' });
            scrollFormIntoView();
        },
        [applyReuse, host.ui, isOwner, scrollFormIntoView]
    );

    const handleUseAsReference = useCallback(
        (item: StudioGenerationItemView) => {
            const reason = attachFromGallery(item, workflows);
            if (reason !== null) {
                host.ui.haptic.notify('warning');
                host.ui.toast({ message: reason, tone: 'warning' });
                return;
            }
            host.ui.haptic.notify('success');
            host.ui.toast({ message: `已引用 #${item.sentMessageId} 作为参考图`, tone: 'success' });
            scrollFormIntoView();
        },
        [attachFromGallery, host.ui, scrollFormIntoView, workflows]
    );

    const handleRetryMeta = useCallback(() => {
        void metaQuery.refetch();
    }, [metaQuery]);

    return (
        <>
            <StudioHeader chatId={chatId} chatTitle={chatTitle} health={health} />
            <StudioTabs active={drafts.tab} onSelect={selectTab} />
            <div className={workbench}>
                <div
                    ref={formColumnRef}
                    className={joinClassNames(formColumn, drafts.tab === 'gallery' && hiddenOnMobile)}
                >
                    {metaQuery.isPending ? (
                        <div className={loadingBox}>
                            <Spinner size="md" label="正在读取工作流" />
                            <span>正在读取 ComfyUI 工作流…</span>
                        </div>
                    ) : metaQuery.isError ? (
                        <ErrorState
                            message={describeStudioReadError(metaQuery.error, '读取工坊配置失败')}
                            onRetry={handleRetryMeta}
                        />
                    ) : (
                        <StudioCreationPanel
                            chatId={chatId}
                            creationTab={drafts.creationTab}
                            drafts={drafts}
                            jobs={jobs}
                            workflows={workflows}
                            cloudEngines={cloudEngines}
                            isOwner={isOwner}
                            blockedReason={blockedReason}
                        />
                    )}
                </div>
                <div className={sideColumn}>
                    <StudioJobsPanel
                        jobs={jobs.jobs}
                        activeCount={jobs.activeCount}
                        liveMode={jobs.liveMode}
                        cancellingJobId={jobs.cancellingJobId}
                        onCancel={jobs.requestCancel}
                    />
                    <StudioGallery
                        chatId={chatId}
                        enabled
                        canReuse
                        onReuse={handleReuse}
                        onUseAsReference={handleUseAsReference}
                    />
                </div>
            </div>
        </>
    );
};
