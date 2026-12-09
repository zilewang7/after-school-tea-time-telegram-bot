import { match } from 'ts-pattern';
import type { RealtimeMode } from '../../realtime';
import { Badge } from '../../ui';

export interface LiveModeBadgeProps {
    readonly mode: RealtimeMode;
}

/** Small "实时 / 轮询" indicator for how a live view currently receives updates. */
export const LiveModeBadge = ({ mode }: LiveModeBadgeProps) =>
    match(mode)
        .with('sse', () => <Badge tone="success">实时</Badge>)
        .with('polling', () => <Badge tone="neutral">轮询</Badge>)
        .with('idle', () => <Badge tone="neutral">已暂停</Badge>)
        .exhaustive();
