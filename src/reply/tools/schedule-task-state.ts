/**
 * Per-reply rate cap for `schedule_task(action="create")` so a single turn
 * (including resumed checkpoints) cannot flood a chat with scheduled jobs.
 */
import { SCHEDULE_MAX_PER_REPLY } from '../../shared/contracts/scheduled-tasks.js';

export interface ScheduleTaskToolState {
    readonly createdCount: () => number;
    readonly canCreateMore: () => boolean;
    readonly recordCreated: () => void;
    readonly maxPerReply: number;
}

export const createScheduleTaskToolState = (
    maxPerReply: number = SCHEDULE_MAX_PER_REPLY
): ScheduleTaskToolState => {
    let created = 0;
    return {
        createdCount: () => created,
        canCreateMore: () => created < maxPerReply,
        recordCreated: () => {
            created += 1;
        },
        maxPerReply,
    };
};
