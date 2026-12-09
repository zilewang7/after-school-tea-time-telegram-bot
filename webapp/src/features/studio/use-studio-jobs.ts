import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
    PanelSseEnvelope,
    StudioGenerateRequest,
    StudioGenerationItemView,
    StudioJobStatus,
} from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi, usePanelRealtime } from '../../query';
import { useLiveResource, type RealtimeMode } from '../../realtime';
import { isRecord } from '../../shared';
import { cancelStudioJob, getStudioGallery, getStudioJob, submitStudioGeneration } from './studio-api';
import { describeStudioWriteError } from './studio-errors';
import { isActiveJobStatus } from './studio-format';
import { studioQueryKeys } from './studio-query-keys';

const MAX_TRACKED_JOBS = 6;
const RECENT_MINE_LIMIT = 10;
const POLL_INTERVAL_MS = 2_500;
const MAX_POLL_INTERVAL_MS = 15_000;

export interface UseStudioJobsOptions {
    readonly chatId: number;
    readonly enabled: boolean;
    readonly onSubmitted: (job: StudioGenerationItemView) => void;
}

export interface StudioJobsHandle {
    readonly jobs: readonly StudioGenerationItemView[];
    readonly activeCount: number;
    readonly liveMode: RealtimeMode;
    readonly submit: (request: StudioGenerateRequest) => void;
    readonly submitPending: boolean;
    readonly submitError: string | null;
    readonly clearSubmitError: () => void;
    readonly requestCancel: (job: StudioGenerationItemView) => void;
    readonly cancellingJobId: string | null;
}

const jobIdOfEvent = (envelope: PanelSseEnvelope): string | null => {
    const payload = envelope.payload;
    if (!isRecord(payload)) return null;
    const jobId = payload['jobId'];
    return typeof jobId === 'string' ? jobId : null;
};

const isTerminalEvent = (envelope: PanelSseEnvelope): boolean => {
    const payload = envelope.payload;
    if (!isRecord(payload)) return false;
    const status = payload['status'];
    return status === 'succeeded' || status === 'failed' || status === 'cancelled';
};

const isStudioStatus = (value: unknown): value is StudioJobStatus =>
    value === 'queued' || value === 'running' || value === 'succeeded' || value === 'failed' || value === 'cancelled';

const applyEventPatch = (
    previous: readonly StudioGenerationItemView[],
    jobId: string,
    payload: Readonly<Record<string, unknown>>
): readonly StudioGenerationItemView[] =>
    previous.map((job) => {
        if (job.jobId !== jobId) return job;
        const status = isStudioStatus(payload['status']) ? payload['status'] : job.status;
        const rawProgress = payload['progress'];
        const progress =
            rawProgress === null
                ? null
                : typeof rawProgress === 'number' && Number.isFinite(rawProgress)
                  ? rawProgress
                  : job.progress;
        const rawStage = payload['stage'];
        const stage = rawStage === null ? null : typeof rawStage === 'string' ? rawStage : job.stage;
        const rawQueue = payload['queuePosition'];
        const queuePosition =
            rawQueue === null
                ? null
                : typeof rawQueue === 'number' && Number.isSafeInteger(rawQueue)
                  ? rawQueue
                  : job.queuePosition;
        return {
            ...job,
            status,
            ...(progress !== undefined ? { progress } : {}),
            ...(stage !== undefined ? { stage } : {}),
            ...(queuePosition !== undefined ? { queuePosition } : {}),
        };
    });

const upsertJob = (
    previous: readonly StudioGenerationItemView[],
    job: StudioGenerationItemView
): readonly StudioGenerationItemView[] =>
    previous.some((item) => item.jobId === job.jobId)
        ? previous.map((item) => (item.jobId === job.jobId ? job : item))
        : [job, ...previous].slice(0, MAX_TRACKED_JOBS);

/**
 * Tracks the viewer's studio jobs: submit (202), live refresh via the shared
 * `studio` SSE topic with polling fallback, cancel, and recovery of jobs that
 * were still running when the page was reopened.
 */
export const useStudioJobs = ({ chatId, enabled, onSubmitted }: UseStudioJobsOptions): StudioJobsHandle => {
    const api = usePanelApi();
    const realtime = usePanelRealtime();
    const host = useHost();
    const queryClient = useQueryClient();

    const [sessionJobs, setSessionJobs] = useState<readonly StudioGenerationItemView[]>([]);
    const [submitError, setSubmitError] = useState<string | null>(null);
    const notifiedTerminalRef = useRef(new Set<string>());

    const recentMineQuery = useQuery({
        queryKey: studioQueryKeys.recentMine(chatId),
        queryFn: ({ signal }) =>
            getStudioGallery(api, chatId, { kind: 'all', mineOnly: true, beforeId: null, limit: RECENT_MINE_LIMIT }, signal),
        enabled,
    });

    // Session jobs win over the recovered snapshot because they are refreshed live
    const jobs = useMemo(() => {
        const sessionIds = new Set(sessionJobs.map((job) => job.jobId));
        const recovered = (recentMineQuery.data?.items ?? []).filter(
            (item) => isActiveJobStatus(item.status) && !sessionIds.has(item.jobId)
        );
        return [...sessionJobs, ...recovered].sort((left, right) => right.id - left.id).slice(0, MAX_TRACKED_JOBS);
    }, [recentMineQuery.data, sessionJobs]);

    const activeJobIds = useMemo(
        () => jobs.filter((job) => isActiveJobStatus(job.status)).map((job) => job.jobId),
        [jobs]
    );
    const jobsRef = useRef(jobs);
    useEffect(() => {
        jobsRef.current = jobs;
    }, [jobs]);

    const invalidateGallery = useCallback(() => {
        void queryClient.invalidateQueries({ queryKey: studioQueryKeys.galleryAll(chatId) });
    }, [chatId, queryClient]);

    const announceTerminal = useCallback(
        (job: StudioGenerationItemView) => {
            if (isActiveJobStatus(job.status) || notifiedTerminalRef.current.has(job.jobId)) return;
            notifiedTerminalRef.current.add(job.jobId);
            invalidateGallery();
            if (job.status === 'succeeded') {
                host.ui.haptic.notify('success');
                host.ui.toast({ message: `生成完成 · ${job.workflowName}`, tone: 'success' });
            } else if (job.status === 'failed') {
                host.ui.haptic.notify('error');
                host.ui.toast({ message: `生成失败：${job.errorMessage ?? '未知错误'}`, tone: 'error' });
            }
        },
        [host.ui, invalidateGallery]
    );

    const refreshJob = useCallback(
        async (jobId: string, signal?: AbortSignal) => {
            const { job } = await getStudioJob(api, chatId, jobId, signal);
            setSessionJobs((previous) => upsertJob(previous, job));
            announceTerminal(job);
        },
        [announceTerminal, api, chatId]
    );

    const refreshActiveJobs = useCallback(
        async (signal?: AbortSignal) => {
            const ids = jobsRef.current.filter((job) => isActiveJobStatus(job.status)).map((job) => job.jobId);
            await Promise.all(ids.map((jobId) => refreshJob(jobId, signal)));
        },
        [refreshJob]
    );

    const filterStudioEvent = useCallback(
        (envelope: PanelSseEnvelope) => envelope.type === 'studio.job' && envelope.chatId === chatId,
        [chatId]
    );

    const handleStudioEvent = useCallback(
        (envelope: PanelSseEnvelope) => {
            const jobId = jobIdOfEvent(envelope);
            if (jobId !== null && jobsRef.current.some((job) => job.jobId === jobId)) {
                if (isRecord(envelope.payload)) {
                    const payload = envelope.payload;
                    setSessionJobs((previous) => applyEventPatch(previous, jobId, payload));
                }
                // Also fetch the hydrated job view so media URLs and server fields stay authoritative
                refreshJob(jobId).catch(() => undefined);
                return;
            }
            if (isTerminalEvent(envelope)) invalidateGallery();
        },
        [invalidateGallery, refreshJob]
    );

    const handleSyncRequired = useCallback(() => {
        refreshActiveJobs().catch(() => undefined);
        invalidateGallery();
    }, [invalidateGallery, refreshActiveJobs]);

    const live = useLiveResource({
        manager: realtime,
        topic: 'studio',
        chatId,
        enabled: enabled && activeJobIds.length > 0,
        pollIntervalMs: POLL_INTERVAL_MS,
        maxPollIntervalMs: MAX_POLL_INTERVAL_MS,
        immediatePoll: true,
        filter: filterStudioEvent,
        onEvent: handleStudioEvent,
        onPoll: refreshActiveJobs,
        onSyncRequired: handleSyncRequired,
    });

    const submitMutation = useMutation({
        mutationFn: (request: StudioGenerateRequest) => submitStudioGeneration(api, chatId, request),
        onSuccess: ({ job }) => {
            setSubmitError(null);
            setSessionJobs((previous) => upsertJob(previous, job));
            host.ui.haptic.notify('success');
            host.ui.toast({ message: '已提交生成任务，正在排队', tone: 'success' });
            invalidateGallery();
            onSubmitted(job);
        },
        onError: (error) => {
            setSubmitError(describeStudioWriteError(error));
            host.ui.haptic.notify('error');
        },
    });

    const cancelMutation = useMutation({
        mutationFn: (jobId: string) => cancelStudioJob(api, chatId, jobId),
        onSuccess: (result) => {
            notifiedTerminalRef.current.add(result.job.jobId);
            setSessionJobs((previous) => upsertJob(previous, result.job));
            host.ui.haptic.notify('success');
            host.ui.toast({
                message: result.cancelled ? '已取消生成任务' : '任务已结束，无需取消',
                tone: result.cancelled ? 'success' : 'info',
            });
            invalidateGallery();
        },
        onError: (error) => {
            host.ui.haptic.notify('error');
            host.ui.toast({ message: describeStudioWriteError(error), tone: 'error' });
        },
    });

    const submit = useCallback(
        (request: StudioGenerateRequest) => {
            setSubmitError(null);
            host.ui.haptic.impact('medium');
            submitMutation.mutate(request);
        },
        [host.ui.haptic, submitMutation]
    );

    const clearSubmitError = useCallback(() => {
        setSubmitError(null);
    }, []);

    const requestCancel = useCallback(
        (job: StudioGenerationItemView) => {
            const running = job.status === 'running';
            void host.ui
                .confirm({
                    title: '取消生成任务',
                    message: running
                        ? '任务正在生成，取消后本次结果不会保存。'
                        : '任务还在排队，取消后不会开始生成。',
                    confirmLabel: '取消任务',
                    cancelLabel: '继续等待',
                    intent: 'destructive',
                    level: running ? 'L2' : 'L1',
                })
                .then((result) => {
                    if (result.confirmed) cancelMutation.mutate(job.jobId);
                });
        },
        [cancelMutation, host.ui]
    );

    return {
        jobs,
        activeCount: activeJobIds.length,
        liveMode: live.mode,
        submit,
        submitPending: submitMutation.isPending,
        submitError,
        clearSubmitError,
        requestCancel,
        cancellingJobId: cancelMutation.isPending ? (cancelMutation.variables ?? null) : null,
    };
};
