import { match } from 'ts-pattern';
import type { MediaAttachment, StudioGenerationItemView, StudioJobStatus, StudioMetaResponse } from '../../contracts';
import { formatDurationMs, toTimestampMs } from '../../shared';
import type { BadgeTone } from '../../ui';

export const isActiveJobStatus = (status: StudioJobStatus): boolean => status === 'queued' || status === 'running';

export const jobStatusLabel = (status: StudioJobStatus): string =>
    match(status)
        .with('queued', () => '排队中')
        .with('running', () => '生成中')
        .with('succeeded', () => '已完成')
        .with('failed', () => '失败')
        .with('cancelled', () => '已取消')
        .exhaustive();

export const jobStatusTone = (status: StudioJobStatus): BadgeTone =>
    match(status)
        .with('queued', () => 'neutral' as const)
        .with('running', () => 'accent' as const)
        .with('succeeded', () => 'success' as const)
        .with('failed', () => 'danger' as const)
        .with('cancelled', () => 'warning' as const)
        .exhaustive();

/** Running jobs count up from creation; finished jobs show their total duration. */
export const formatJobElapsed = (job: StudioGenerationItemView, nowMs: number): string => {
    const startedMs = toTimestampMs(job.createdAt);
    if (startedMs === null) return '—';
    const endMs = job.finishedAt === null ? nowMs : (toTimestampMs(job.finishedAt) ?? nowMs);
    const elapsedMs = Math.max(0, endMs - startedMs);
    return elapsedMs < 1_000 ? '0s' : formatDurationMs(elapsedMs);
};

export const seedOfItem = (item: StudioGenerationItemView): number | null => {
    const seed = item.options['seed'];
    return typeof seed === 'number' ? seed : null;
};

export const describeItemMeta = (item: StudioGenerationItemView): string => {
    const parts: string[] = [item.creatorName];
    const seed = seedOfItem(item);
    if (seed !== null) parts.push(`seed ${seed}`);
    if (item.kind === 'image') {
        const count = item.media.length;
        if (count > 0) parts.push(`${count} 张`);
    } else {
        const duration = item.options['durationSeconds'];
        if (typeof duration === 'number') parts.push(`${duration}s`);
    }
    return parts.join(' · ');
};

export const mediaFileName = (item: StudioGenerationItemView, media: MediaAttachment, index: number): string => {
    if (media.fileName !== null && media.fileName !== '') return media.fileName;
    const extension = media.mimeType.startsWith('video/') ? 'mp4' : 'png';
    return `studio-${item.jobId}-${index + 1}.${extension}`;
};

export interface HealthView {
    readonly tone: 'ok' | 'bad' | 'unknown';
    readonly label: string;
    readonly detail: string | null;
}

export const describeStudioHealth = (meta: StudioMetaResponse | undefined, failed: boolean): HealthView => {
    if (meta === undefined) {
        return failed
            ? { tone: 'bad', label: 'ComfyUI 状态未知', detail: null }
            : { tone: 'unknown', label: 'ComfyUI 检测中…', detail: null };
    }
    if (!meta.configured) return { tone: 'bad', label: 'ComfyUI 未配置', detail: meta.health.reason };
    if (!meta.health.ok) return { tone: 'bad', label: 'ComfyUI 离线', detail: meta.health.reason };
    const queue = meta.health.queue;
    return {
        tone: 'ok',
        label: queue === null ? 'ComfyUI 在线' : `ComfyUI 在线 · 运行 ${queue.running} · 排队 ${queue.pending}`,
        detail: null,
    };
};

/** Telegram's downloadFile needs an absolute https URL; media URLs are relative `/m/…` paths. */
export const toAbsoluteMediaUrl = (relativeOrAbsolute: string): string => {
    try {
        return new URL(relativeOrAbsolute, window.location.href).toString();
    } catch {
        return relativeOrAbsolute;
    }
};
