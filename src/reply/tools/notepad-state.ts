/**
 * Per-reply notepad write counter, carried in ReplyToolState across resume
 * checkpoints so a model loop cannot flood the chat's notepad in one reply.
 */
import { MAX_NOTEPAD_WRITES_PER_REPLY } from '../../shared/contracts/notepad.js';

export { MAX_NOTEPAD_WRITES_PER_REPLY };

export interface NotepadToolState {
    canWrite(): boolean;
    noteWrite(): void;
    writesCount(): number;
}

export const createNotepadToolState = (
    maxWrites: number = MAX_NOTEPAD_WRITES_PER_REPLY
): NotepadToolState => {
    let writes = 0;
    return {
        canWrite: () => writes < maxWrites,
        noteWrite: () => {
            writes += 1;
        },
        writesCount: () => writes,
    };
};
