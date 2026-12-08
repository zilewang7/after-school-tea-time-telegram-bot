import { match } from 'ts-pattern';
import type {
    ScheduleKind,
    ScheduleMode,
    ScheduleStatus,
    ScheduleStatusFilter,
    ScheduledTaskView,
} from '../../contracts';
import type { BadgeTone } from '../../ui';

export const STATUS_FILTER_OPTIONS: readonly { readonly value: ScheduleStatusFilter; readonly label: string }[] = [
    { value: 'active', label: '待执行' },
    { value: 'terminal', label: '历史记录' },
    { value: 'all', label: '全部' },
];

export const SCHEDULE_KIND_OPTIONS: readonly {
    readonly value: ScheduleKind;
    readonly label: string;
    readonly hint: string;
}[] = [
    { value: 'once', label: '一次性', hint: '延迟一段时间或在指定时间触发一次' },
    { value: 'interval', label: '固定间隔', hint: '每隔固定时长重复触发（最短 15 分钟）' },
    { value: 'cron', label: 'Cron 计划', hint: '按 5 段 Cron 表达式在指定时区触发' },
];

export const MODE_OPTIONS: readonly {
    readonly value: ScheduleMode;
    readonly label: string;
    readonly description: string;
}[] = [
    { value: 'static', label: '直发提醒', description: '到点直接发送正文文本，不消耗模型 token' },
    { value: 'agent', label: 'AI 会话', description: '到点唤醒 AI 执行提示词并在群内主动回复' },
];

export const DELAY_PRESETS: readonly { readonly seconds: number; readonly label: string }[] = [
    { seconds: 300, label: '5 分钟后' },
    { seconds: 900, label: '15 分钟后' },
    { seconds: 1800, label: '30 分钟后' },
    { seconds: 3600, label: '1 小时后' },
    { seconds: 21_600, label: '6 小时后' },
    { seconds: 86_400, label: '24 小时后' },
];

export const INTERVAL_PRESETS: readonly { readonly minutes: number; readonly label: string }[] = [
    { minutes: 15, label: '每 15 分钟' },
    { minutes: 30, label: '每 30 分钟' },
    { minutes: 60, label: '每 1 小时' },
    { minutes: 360, label: '每 6 小时' },
    { minutes: 1440, label: '每 24 小时' },
];

export const CRON_PRESETS: readonly { readonly expr: string; readonly label: string }[] = [
    { expr: '0 9 * * *', label: '每天 09:00' },
    { expr: '30 9 * * 1-5', label: '工作日 09:30' },
    { expr: '0 22 * * *', label: '每晚 22:00' },
    { expr: '0 10 * * 1', label: '每周一 10:00' },
    { expr: '0 * * * *', label: '每小时整点' },
];

export const COMMON_TIMEZONES: readonly { readonly value: string; readonly label: string }[] = [
    { value: 'Asia/Shanghai', label: 'Asia/Shanghai (北京时间 UTC+8)' },
    { value: 'Asia/Tokyo', label: 'Asia/Tokyo (东京 UTC+9)' },
    { value: 'Asia/Hong_Kong', label: 'Asia/Hong_Kong (香港 UTC+8)' },
    { value: 'Asia/Taipei', label: 'Asia/Taipei (台北 UTC+8)' },
    { value: 'Asia/Singapore', label: 'Asia/Singapore (新加坡 UTC+8)' },
    { value: 'UTC', label: 'UTC (协调世界时)' },
    { value: 'America/New_York', label: 'America/New_York (美东)' },
    { value: 'America/Los_Angeles', label: 'America/Los_Angeles (美西)' },
    { value: 'Europe/London', label: 'Europe/London (伦敦)' },
    { value: 'Europe/Berlin', label: 'Europe/Berlin (柏林)' },
];

export const formatIsoInTimeZone = (iso: string, timeZone: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    try {
        return new Intl.DateTimeFormat('zh-CN', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
        }).format(date);
    } catch {
        return date.toLocaleString('zh-CN', { hour12: false });
    }
};

/** Format an ISO timestamp into `YYYY-MM-DDTHH:mm` in `timeZone` for `<input type="datetime-local">` */
export const toZonedDateTimeLocalValue = (iso: string, timeZone: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(date);
        const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? '00';
        const hour = pick('hour') === '24' ? '00' : pick('hour');
        return `${pick('year')}-${pick('month')}-${pick('day')}T${hour}:${pick('minute')}`;
    } catch {
        return '';
    }
};

export const statusMetaOf = (
    status: ScheduleStatus
): { readonly label: string; readonly tone: BadgeTone; readonly pulse: boolean } =>
    match(status)
        .with('pending', () => ({ label: '待执行', tone: 'accent' as const, pulse: false }))
        .with('running', () => ({ label: '执行中', tone: 'accent' as const, pulse: true }))
        .with('completed', () => ({ label: '已完成', tone: 'success' as const, pulse: false }))
        .with('failed', () => ({ label: '失败', tone: 'danger' as const, pulse: false }))
        .with('missed', () => ({ label: '已错过', tone: 'warning' as const, pulse: false }))
        .with('cancelled', () => ({ label: '已取消', tone: 'neutral' as const, pulse: false }))
        .exhaustive();

export const modeLabelOf = (mode: ScheduledTaskView['mode']): string =>
    match(mode)
        .with('static', () => '直发提醒')
        .with('agent', () => 'AI 会话')
        .exhaustive();

export const scheduleLabelOf = (task: ScheduledTaskView): string =>
    match(task.scheduleKind)
        .with('once', () => '一次性')
        .with('interval', () => {
            const mins = Math.round((task.intervalSeconds ?? 0) / 60);
            if (mins >= 60 && mins % 60 === 0) return `每 ${mins / 60} 小时`;
            return `每 ${mins} 分钟`;
        })
        .with('cron', () => `cron: ${task.cronExpr ?? ''}`)
        .exhaustive();
