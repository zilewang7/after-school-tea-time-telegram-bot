import type { ConversationListItem } from '../../../api';
import type { CursorListData } from '../../../hooks/cursor-list-state';
import { createSnapshotStore } from '../../../snapshot-store';

export type ConversationListData = CursorListData<ConversationListItem, string | null, number>;

const SNAPSHOT_CAPACITY = 20;

// Rows on screen per history entry, so Back returns to them without a request
export const conversationListSnapshots = createSnapshotStore<ConversationListData>(SNAPSHOT_CAPACITY);
