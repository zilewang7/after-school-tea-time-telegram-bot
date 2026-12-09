import type { WorkspaceQuotaStatusView } from '../../contracts';
import { formatBytes, joinClassNames } from '../../shared';
import { quotaFillPercentOf } from './workspace-panel-helpers';
import {
    quotaCard,
    quotaCardLabel,
    quotaCardValue,
    quotaCardsGrid,
    quotaFill,
    quotaFillDanger,
    quotaFillWarn,
    quotaTrack,
} from './workspace-panel.module.css';

export interface WorkspaceQuotaGridProps {
    readonly quota: WorkspaceQuotaStatusView;
}

const fillClassOf = (ratio: number): string =>
    joinClassNames(quotaFill, ratio >= 0.9 ? quotaFillDanger : ratio >= 0.75 ? quotaFillWarn : false);

const ratioOf = (used: number, limit: number): number => (limit > 0 ? Math.min(1, used / limit) : 0);

/** Two-card quota grid (file count + tree bytes) of the conversation workspace. */
export const WorkspaceQuotaGrid = ({ quota }: WorkspaceQuotaGridProps) => {
    const filesRatio = ratioOf(quota.fileCount, quota.maxFiles);
    const bytesRatio = ratioOf(quota.totalBytes, quota.maxConversationBytes);

    return (
        <div className={quotaCardsGrid} aria-label="工作区配额">
            <div className={quotaCard}>
                <span className={quotaCardLabel}>工作区配额 · 文件</span>
                <span className={quotaCardValue}>
                    {quota.fileCount} / {quota.maxFiles}
                </span>
                <div
                    className={quotaTrack}
                    role="progressbar"
                    aria-label="工作区文件数占比"
                    aria-valuenow={Math.round(filesRatio * 100)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                >
                    <div className={fillClassOf(filesRatio)} style={{ width: `${quotaFillPercentOf(filesRatio, 3)}%` }} />
                </div>
            </div>
            <div className={quotaCard}>
                <span className={quotaCardLabel}>本树容量 · 单文件 ≤ {formatBytes(quota.maxFileBytes)}</span>
                <span className={quotaCardValue}>
                    {formatBytes(quota.totalBytes)} / {formatBytes(quota.maxConversationBytes)}
                </span>
                <div
                    className={quotaTrack}
                    role="progressbar"
                    aria-label="工作区容量占比"
                    aria-valuenow={Math.round(bytesRatio * 100)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                >
                    <div className={fillClassOf(bytesRatio)} style={{ width: `${quotaFillPercentOf(bytesRatio, 2)}%` }} />
                </div>
            </div>
        </div>
    );
};
