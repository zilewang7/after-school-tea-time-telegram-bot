import { EXCLUSION_BATCH_MAX, type TreeNode } from '../../contracts';

/** Maximum message IDs accepted by POST /api/chats/:chatId/exclusions. */
export const MAX_BATCH_MESSAGES = EXCLUSION_BATCH_MAX;

export const SUMMARY_CHARS = 80;

const NO_SELECTION: ReadonlySet<number> = new Set<number>();

export const emptySelection = (): ReadonlySet<number> => NO_SELECTION;

export interface SelectionMutationResult {
    readonly next: ReadonlySet<number>;
    readonly capped: boolean;
}

/** Toggles one message ID while enforcing the MAX_BATCH_MESSAGES ceiling on additions. */
export const toggleSelectedWithCap = (
    selected: ReadonlySet<number>,
    messageId: number
): SelectionMutationResult => {
    const next = new Set(selected);
    if (next.has(messageId)) {
        next.delete(messageId);
        return { next, capped: false };
    }
    if (next.size >= MAX_BATCH_MESSAGES) {
        return { next: selected, capped: true };
    }
    next.add(messageId);
    return { next, capped: false };
};

/** Caps an arbitrary list of message IDs to MAX_BATCH_MESSAGES so bulk select never blocks the user. */
export const selectIdsWithCap = (messageIds: readonly number[]): SelectionMutationResult => {
    const next = new Set<number>();
    let capped = false;
    for (const id of messageIds) {
        if (next.size >= MAX_BATCH_MESSAGES) {
            capped = true;
            break;
        }
        next.add(id);
    }
    return { next, capped };
};

export const selectAllCapped = (nodes: readonly TreeNode[]): SelectionMutationResult =>
    selectIdsWithCap(nodes.map((node) => node.messageId));

export const selectUnexcludedCapped = (nodes: readonly TreeNode[]): SelectionMutationResult =>
    selectIdsWithCap(nodes.filter((node) => !node.excluded).map((node) => node.messageId));

export const selectExcludedCapped = (nodes: readonly TreeNode[]): SelectionMutationResult =>
    selectIdsWithCap(nodes.filter((node) => node.excluded).map((node) => node.messageId));

export interface SelectionGroups {
    readonly excludable: readonly number[];
    readonly restorable: readonly number[];
}

export const selectionGroupsOf = (
    selected: ReadonlySet<number>,
    nodes: readonly TreeNode[]
): SelectionGroups => {
    const excludable: number[] = [];
    const restorable: number[] = [];
    for (const node of nodes) {
        if (!selected.has(node.messageId)) continue;
        if (node.excluded) restorable.push(node.messageId);
        else excludable.push(node.messageId);
    }
    return { excludable, restorable };
};

export const selectedCountOf = (groups: SelectionGroups): number =>
    groups.excludable.length + groups.restorable.length;

const flatten = (text: string): string => text.replace(/\s+/g, ' ').trim();

const truncateSummary = (text: string): string => {
    const characters = Array.from(text);
    if (characters.length <= SUMMARY_CHARS) return text;
    return `${characters.slice(0, SUMMARY_CHARS).join('')}…`;
};

const summaryOfText = (text: string | null): string | null => {
    const flat = text === null ? '' : flatten(text);
    return flat === '' ? null : truncateSummary(flat);
};

export const selectionSummaryOf = (node: TreeNode): string | null => {
    if (node.kind === 'bot') return summaryOfText(node.reply.text);
    if (node.redacted) return null;
    return summaryOfText(node.text !== null && node.text !== '' ? node.text : node.mediaHint);
};
