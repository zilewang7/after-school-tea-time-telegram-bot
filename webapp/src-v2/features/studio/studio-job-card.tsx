import { useCallback } from 'react';
import { match } from 'ts-pattern';
import type { StudioGenerationItemView, StudioJobStatus } from '../../contracts';
import { joinClassNames, truncateText } from '../../shared';
import { Badge, Button } from '../../ui';
import { formatJobElapsed, isActiveJobStatus, jobStatusLabel, jobStatusTone } from './studio-format';
import {
    expiredNote,
    jobError,
    jobFooter,
    jobFooterSpacer,
    jobHead,
    jobItem,
    jobMeta,
    jobTitle,
    progressCancelled,
    progressDeterminate,
    progressFailed,
    progressFill,
    progressQueued,
    progressRunning,
    progressSucceeded,
    progressTrack,
} from './studio-jobs.module.css';
import { StudioMediaGrid } from './studio-media-grid';

const progressClassOf = (status: StudioJobStatus): string =>
    match(status)
        .with('queued', () => progressQueued)
        .with('running', () => progressRunning)
        .with('succeeded', () => progressSucceeded)
        .with('failed', () => progressFailed)
        .with('cancelled', () => progressCancelled)
        .exhaustive();

const deliveryLabelOf = (job: StudioGenerationItemView): string | null => {
    if (job.status !== 'succeeded') return null;
    return job.sentMessageId === null ? '仅保存在画廊' : `已发送到群 #${job.sentMessageId}`;
};

export interface StudioJobCardProps {
    readonly job: StudioGenerationItemView;
    readonly nowMs: number;
    readonly cancelling: boolean;
    readonly onCancel: (job: StudioGenerationItemView) => void;
}

const determinateProgressOf = (job: StudioGenerationItemView): number | null => {
    if (job.status !== 'running') return null;
    if (typeof job.progress !== 'number' || !Number.isFinite(job.progress)) return null;
    return Math.round(Math.max(0, Math.min(100, job.progress)));
};

const statusDetailOf = (job: StudioGenerationItemView, determinateProgress: number | null): string | null => {
    if (job.status === 'queued' && typeof job.queuePosition === 'number' && job.queuePosition >= 1) {
        return `排队第 ${job.queuePosition} 位`;
    }
    if (job.status === 'running') {
        const parts: string[] = [];
        if (determinateProgress !== null) parts.push(`${determinateProgress}%`);
        if (typeof job.stage === 'string' && job.stage.trim() !== '') parts.push(job.stage.trim());
        return parts.length > 0 ? parts.join(' · ') : null;
    }
    return null;
};

/** One tracked job: status chip, elapsed time, determinate/indeterminate progress, queue position, results and cancel. */
export const StudioJobCard = ({ job, nowMs, cancelling, onCancel }: StudioJobCardProps) => {
    const handleCancel = useCallback(() => {
        onCancel(job);
    }, [job, onCancel]);

    const active = isActiveJobStatus(job.status);
    const kindLabel = job.kind === 'image' ? 'pic' : 'vid';
    const deliveryLabel = deliveryLabelOf(job);
    const determinateProgress = determinateProgressOf(job);
    const statusDetail = statusDetailOf(job, determinateProgress);
    const ariaValueText = statusDetail === null ? jobStatusLabel(job.status) : `${jobStatusLabel(job.status)} · ${statusDetail}`;

    return (
        <li className={jobItem} data-job-id={job.jobId} data-job-status={job.status}>
            <div className={jobHead}>
                <Badge tone={jobStatusTone(job.status)} pulse={job.status === 'running'}>
                    {jobStatusLabel(job.status)}
                </Badge>
                <span className={jobTitle} title={job.prompt}>
                    {truncateText(job.prompt, 60)}
                </span>
                {statusDetail !== null ? (
                    <span className={jobMeta} data-testid="studio-job-progress-detail">
                        {statusDetail}
                    </span>
                ) : null}
                <span className={jobMeta}>{formatJobElapsed(job, nowMs)}</span>
            </div>
            <div
                className={progressTrack}
                role="progressbar"
                aria-label={`${kindLabel} 任务进度`}
                aria-valuemin={determinateProgress === null ? undefined : 0}
                aria-valuemax={determinateProgress === null ? undefined : 100}
                aria-valuenow={determinateProgress === null ? undefined : determinateProgress}
                aria-valuetext={ariaValueText}
            >
                <span
                    className={joinClassNames(
                        progressFill,
                        determinateProgress === null ? progressClassOf(job.status) : progressDeterminate
                    )}
                    style={determinateProgress === null ? undefined : { width: `${determinateProgress}%` }}
                />
            </div>
            {job.status === 'failed' && job.errorMessage !== null ? (
                <p className={jobError} role="alert">
                    {job.errorMessage}
                </p>
            ) : null}
            {job.status === 'succeeded' ? <StudioMediaGrid media={job.media} spoiler={job.spoiler} /> : null}
            {job.mediaExpired ? <p className={expiredNote}>部分结果已过期，无法预览</p> : null}
            <div className={jobFooter}>
                <span className={jobMeta}>
                    {kindLabel} · {job.workflowName}
                </span>
                {deliveryLabel !== null ? <span>{deliveryLabel}</span> : null}
                <span className={jobFooterSpacer} />
                {active && job.canCancel ? (
                    <Button variant="danger" size="sm" loading={cancelling} disabled={cancelling} onClick={handleCancel}>
                        取消
                    </Button>
                ) : null}
            </div>
        </li>
    );
};
