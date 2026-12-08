import { match } from 'ts-pattern';
import type { TreeEdge, TreeNode } from '../../contracts';

/** Maximum visual indentation depth (4 levels = 48px on mobile); deeper nodes show an L5/L6 badge. */
export const MAX_VISUAL_INDENT_DEPTH = 4;

export interface TreeRow {
    readonly node: TreeNode;
    /** Visual indentation level capped at MAX_VISUAL_INDENT_DEPTH. */
    readonly depth: number;
    /** True depth in the tree (0-based; depth >= 5 triggers an L-level indicator). */
    readonly actualDepth: number;
    /** For levels past the indent cap: the #N of the parent message. */
    readonly parentNumber: number | null;
    /** Direct child count in the tree. */
    readonly childCount: number;
    /** Total descendant count in the subtree under this node. */
    readonly descendantCount: number;
    /** True when this node owns a branch worth collapsing (>= 2 descendants or non-root with children). */
    readonly collapsible: boolean;
}

export interface TreeEdgeLabel {
    readonly hint: string | null;
    readonly badge: string | null;
}

const hintOf = (relation: string, parentNumber: number | null): string | null =>
    parentNumber === null ? null : `↳ ${relation} #${parentNumber}`;

/** Describes how a tree row attaches to its parent when indentation alone is ambiguous. */
export const treeEdgeLabelOf = (edge: TreeEdge | null, parentNumber: number | null): TreeEdgeLabel =>
    match(edge)
        .returnType<TreeEdgeLabel>()
        .with('link', () => ({ hint: hintOf('拼接自', parentNumber), badge: '拼接' }))
        .with('reply-target', () => ({
            hint: parentNumber === null ? null : `↳ 被 #${parentNumber} 回复`,
            badge: '被回复',
        }))
        .with('reply', () => ({ hint: hintOf('回复', parentNumber), badge: null }))
        .with(null, () => ({ hint: hintOf('回复', parentNumber), badge: null }))
        .exhaustive();

const byMessageId = (left: TreeNode, right: TreeNode): number => left.messageId - right.messageId;

const buildChildrenMap = (nodes: readonly TreeNode[]): Map<number | null, TreeNode[]> => {
    const byId = new Map<number, TreeNode>(nodes.map((node) => [node.messageId, node]));
    const children = new Map<number | null, TreeNode[]>();
    for (const node of nodes) {
        const parentId = node.parentId !== null && byId.has(node.parentId) ? node.parentId : null;
        const siblings = children.get(parentId) ?? [];
        siblings.push(node);
        children.set(parentId, siblings);
    }
    for (const siblings of children.values()) {
        siblings.sort(byMessageId);
    }
    return children;
};

/**
 * Depth-first ordered tree rows with capped visual depth (4 levels),
 * descendant counts, and branch collapsibility metadata.
 */
export const layoutTree = (nodes: readonly TreeNode[]): TreeRow[] => {
    const byId = new Map<number, TreeNode>(nodes.map((node) => [node.messageId, node]));
    const children = buildChildrenMap(nodes);
    const descendantCounts = new Map<number, number>();
    const counting = new Set<number>();

    const countDescendants = (messageId: number): number => {
        const cached = descendantCounts.get(messageId);
        if (cached !== undefined) return cached;
        if (counting.has(messageId)) return 0;
        counting.add(messageId);
        let total = 0;
        for (const child of children.get(messageId) ?? []) {
            total += 1 + countDescendants(child.messageId);
        }
        counting.delete(messageId);
        descendantCounts.set(messageId, total);
        return total;
    };

    for (const node of nodes) {
        countDescendants(node.messageId);
    }

    const rows: TreeRow[] = [];
    const visited = new Set<number>();

    const walk = (parentId: number | null, actualDepth: number): void => {
        const siblings = children.get(parentId) ?? [];
        for (const node of siblings) {
            if (visited.has(node.messageId)) continue;
            visited.add(node.messageId);
            const childCount = (children.get(node.messageId) ?? []).length;
            const descendantCount = descendantCounts.get(node.messageId) ?? 0;
            const parentNumber =
                actualDepth > MAX_VISUAL_INDENT_DEPTH && node.parentId !== null
                    ? (byId.get(node.parentId)?.number ?? null)
                    : null;
            rows.push({
                node,
                depth: Math.min(actualDepth, MAX_VISUAL_INDENT_DEPTH),
                actualDepth,
                parentNumber,
                childCount,
                descendantCount,
                collapsible: descendantCount >= 2 || (actualDepth > 0 && descendantCount >= 1),
            });
            walk(node.messageId, actualDepth + 1);
        }
    };

    walk(null, 0);

    // Preserve any disconnected cycle nodes at top level rather than silently dropping them
    for (const node of [...nodes].sort(byMessageId)) {
        if (visited.has(node.messageId)) continue;
        visited.add(node.messageId);
        rows.push({
            node,
            depth: 0,
            actualDepth: 0,
            parentNumber: null,
            childCount: 0,
            descendantCount: 0,
            collapsible: false,
        });
    }

    return rows;
};

/** Filters depth-first rows to hide descendants of collapsed branch roots. */
export const visibleTreeRowsOf = (
    rows: readonly TreeRow[],
    collapsedIds: ReadonlySet<number>
): TreeRow[] => {
    if (collapsedIds.size === 0) return [...rows];
    const visible: TreeRow[] = [];
    let hiddenAboveDepth: number | null = null;
    for (const row of rows) {
        if (hiddenAboveDepth !== null) {
            if (row.actualDepth > hiddenAboveDepth) {
                continue;
            }
            hiddenAboveDepth = null;
        }
        visible.push(row);
        if (collapsedIds.has(row.node.messageId) && row.descendantCount > 0) {
            hiddenAboveDepth = row.actualDepth;
        }
    }
    return visible;
};

/** Returns all ancestor messageIds of targetMessageId so jump/search can auto-expand them. */
export const ancestorIdsOf = (nodes: readonly TreeNode[], targetMessageId: number): number[] => {
    const byId = new Map<number, TreeNode>(nodes.map((node) => [node.messageId, node]));
    const ancestors: number[] = [];
    const seen = new Set<number>([targetMessageId]);
    let current = byId.get(targetMessageId);
    while (current !== undefined && current.parentId !== null) {
        if (seen.has(current.parentId)) break;
        seen.add(current.parentId);
        ancestors.push(current.parentId);
        current = byId.get(current.parentId);
    }
    return ancestors;
};

/** Returns all messageIds in the subtree rooted at rootMessageId (inclusive). */
export const subtreeMessageIdsOf = (nodes: readonly TreeNode[], rootMessageId: number): number[] => {
    const children = buildChildrenMap(nodes);
    const ids: number[] = [];
    const visited = new Set<number>();
    const walk = (messageId: number): void => {
        if (visited.has(messageId)) return;
        visited.add(messageId);
        ids.push(messageId);
        for (const child of children.get(messageId) ?? []) {
            walk(child.messageId);
        }
    };
    walk(rootMessageId);
    return ids;
};

/** Parses `#12` or `12` quick-jump input into a positive message sequence number. */
export const parseJumpNumber = (rawQuery: string): number | null => {
    const trimmed = rawQuery.trim();
    const matched = /^#(\d+)$/.exec(trimmed);
    if (matched?.[1] === undefined) return null;
    const parsed = Number(matched[1]);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

/** Extracts searchable text fields from a TreeNode (respecting observer redaction). */
export const searchableTextOfNode = (node: TreeNode): string => {
    if (node.kind === 'bot') {
        const parts: string[] = ['bot'];
        if (node.number !== null) parts.push(`#${node.number}`);
        if (node.reply.model !== null) parts.push(node.reply.model);
        if (node.reply.text !== null) parts.push(node.reply.text);
        if (node.reply.errorMessage !== null) parts.push(node.reply.errorMessage);
        return parts.join(' ').toLowerCase();
    }
    if (node.redacted) {
        return node.number === null ? '用户消息' : `用户消息 #${node.number}`;
    }
    const parts: string[] = [node.author.name];
    if (node.author.username !== null) parts.push(`@${node.author.username}`);
    if (node.number !== null) parts.push(`#${node.number}`);
    if (node.text !== null) parts.push(node.text);
    if (node.quote !== null) parts.push(node.quote);
    if (node.mediaHint !== null) parts.push(node.mediaHint);
    return parts.join(' ').toLowerCase();
};

/** Returns matching messageIds in display order for a search string (supports `#N` exact match). */
export const findMatchingNodeIds = (nodes: readonly TreeNode[], rawQuery: string): number[] => {
    const trimmed = rawQuery.trim();
    if (trimmed === '') return [];
    const jumpNumber = parseJumpNumber(trimmed);
    if (jumpNumber !== null) {
        const exact = nodes.filter((node) => node.number === jumpNumber).map((node) => node.messageId);
        if (exact.length > 0) return exact;
    }
    const needle = trimmed.toLowerCase();
    return nodes
        .filter((node) => searchableTextOfNode(node).includes(needle))
        .map((node) => node.messageId);
};
