import { match } from 'ts-pattern';
import type { StudioGenerationItemView } from '../../contracts';
import type { RealtimeMode } from '../../realtime';
import { StudioJobCard } from './studio-job-card';
import { emptyJobs, jobList, jobsCard, jobsHeader, jobsTitle, liveLabel } from './studio-jobs.module.css';
import { useNowTicker } from './use-now-ticker';

const liveLabelOf = (activeCount: number, mode: RealtimeMode): string => {
    if (activeCount === 0) return '没有进行中的任务';
    return match(mode)
        .with('sse', () => '实时推送')
        .with('polling', () => '轮询刷新中')
        .with('idle', () => '连接中…')
        .exhaustive();
};

export interface StudioJobsPanelProps {
    readonly jobs: readonly StudioGenerationItemView[];
    readonly activeCount: number;
    readonly liveMode: RealtimeMode;
    readonly cancellingJobId: string | null;
    readonly onCancel: (job: StudioGenerationItemView) => void;
}

export const StudioJobsPanel = ({ jobs, activeCount, liveMode, cancellingJobId, onCancel }: StudioJobsPanelProps) => {
    // The elapsed clock only ticks while something is queued or running
    const nowMs = useNowTicker(activeCount > 0);

    return (
        <section className={jobsCard} aria-label="我的任务">
            <div className={jobsHeader}>
                <h2 className={jobsTitle}>我的任务</h2>
                <span className={liveLabel}>{liveLabelOf(activeCount, liveMode)}</span>
            </div>
            {jobs.length === 0 ? (
                <p className={emptyJobs}>提交后任务会出现在这里，完成时自动刷新结果。</p>
            ) : (
                <ul className={jobList}>
                    {jobs.map((job) => (
                        <StudioJobCard
                            key={job.jobId}
                            job={job}
                            nowMs={nowMs}
                            cancelling={cancellingJobId === job.jobId}
                            onCancel={onCancel}
                        />
                    ))}
                </ul>
            )}
        </section>
    );
};
