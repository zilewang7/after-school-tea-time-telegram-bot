/**
 * Snapshot & diff rendering for context messages edited while a reply is still
 * running its tool loop. Keeps the injected delta compact (line-level diff for
 * multi-line edits, inline before/after for short single-line edits) and
 * neutralizes wire-format control tokens.
 */
import type { ContextMessage } from '../../db/queries/context-queries.js';
import { neutralizeWireFormat } from '../../shared/wire-neutralize.js';

export interface RenderedMessageSnapshot {
    readonly text: string;
    readonly quoteText: string | null;
    readonly fileUniqueId: string | null;
    readonly mediaHint: string | null;
    readonly messageKind: string | null;
    readonly messageDetail: string | null;
}

export interface MessageEditDiff {
    readonly messageId: number;
    readonly contextNumber: number;
    readonly mediaChanged: boolean;
    readonly summaryText: string;
    readonly nextSnapshot: RenderedMessageSnapshot;
}

const SHORT_INLINE_LIMIT = 200;
const MAX_LCS_LINES = 120;
const DIFF_CONTEXT_LINES = 1;

/** Capture the rendered-content fingerprint of a ContextMessage */
export const snapshotOfContextMessage = (message: ContextMessage): RenderedMessageSnapshot => ({
    text: message.text ?? '',
    quoteText: message.quoteText ?? null,
    fileUniqueId: message.fileUniqueId ?? null,
    mediaHint: message.mediaHint ?? null,
    messageKind: message.messageKind ?? null,
    messageDetail: message.messageDetail ?? null,
});

interface DiffOp {
    readonly kind: 'equal' | 'remove' | 'add';
    readonly line: string;
}

/** Simple bounded LCS line diff for readable multi-line edit deltas */
const diffLines = (oldLines: readonly string[], newLines: readonly string[]): DiffOp[] | null => {
    const n = oldLines.length;
    const m = newLines.length;
    if (n > MAX_LCS_LINES || m > MAX_LCS_LINES) return null;

    const dp: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0));
    for (let i = n - 1; i >= 0; i -= 1) {
        const row = dp[i];
        const nextRow = dp[i + 1];
        if (row === undefined || nextRow === undefined) continue;
        for (let j = m - 1; j >= 0; j -= 1) {
            if (oldLines[i] === newLines[j]) {
                row[j] = (nextRow[j + 1] ?? 0) + 1;
            } else {
                const down = nextRow[j] ?? 0;
                const right = row[j + 1] ?? 0;
                row[j] = down >= right ? down : right;
            }
        }
    }

    const ops: DiffOp[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (oldLines[i] === newLines[j]) {
            ops.push({ kind: 'equal', line: oldLines[i] ?? '' });
            i += 1;
            j += 1;
        } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
            ops.push({ kind: 'remove', line: oldLines[i] ?? '' });
            i += 1;
        } else {
            ops.push({ kind: 'add', line: newLines[j] ?? '' });
            j += 1;
        }
    }
    while (i < n) {
        ops.push({ kind: 'remove', line: oldLines[i] ?? '' });
        i += 1;
    }
    while (j < m) {
        ops.push({ kind: 'add', line: newLines[j] ?? '' });
        j += 1;
    }
    return ops;
};

/** Format line diff with compact context hunks; returns null when full rewrite is clearer */
const formatLineDiff = (oldText: string, newText: string): string | null => {
    const oldLines = oldText.split('\n');
    const newLines = newText.split('\n');
    const ops = diffLines(oldLines, newLines);
    if (ops === null) return null;

    const changedIndices = new Set<number>();
    let changedCount = 0;
    for (let idx = 0; idx < ops.length; idx += 1) {
        if (ops[idx]?.kind !== 'equal') {
            changedCount += 1;
            for (
                let k = Math.max(0, idx - DIFF_CONTEXT_LINES);
                k <= Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES);
                k += 1
            ) {
                changedIndices.add(k);
            }
        }
    }
    if (changedCount === 0) return null;
    if (changedCount / ops.length > 0.75) return null;

    const out: string[] = [];
    let lastEmitted = -1;
    for (let idx = 0; idx < ops.length; idx += 1) {
        if (!changedIndices.has(idx)) continue;
        if (lastEmitted !== -1 && idx > lastEmitted + 1) {
            out.push('...');
        }
        const op = ops[idx];
        if (op === undefined) continue;
        const prefix = op.kind === 'remove' ? '- ' : op.kind === 'add' ? '+ ' : '  ';
        out.push(`${prefix}${op.line}`);
        lastEmitted = idx;
    }
    return out.join('\n');
};

const formatTextChange = (oldText: string, newText: string): string => {
    const safeOld = neutralizeWireFormat(oldText);
    const safeNew = neutralizeWireFormat(newText);
    const isShortSingleLine =
        !safeOld.includes('\n') &&
        !safeNew.includes('\n') &&
        safeOld.length <= SHORT_INLINE_LIMIT &&
        safeNew.length <= SHORT_INLINE_LIMIT;

    if (isShortSingleLine) {
        return `原内容：${safeOld.length > 0 ? safeOld : '(空)'}\n新内容：${safeNew.length > 0 ? safeNew : '(空)'}`;
    }

    const compactDiff = formatLineDiff(safeOld, safeNew);
    if (compactDiff !== null) {
        return `文本差异（- 旧 / + 新）：\n${compactDiff}`;
    }

    return `原内容：\n${safeOld.length > 0 ? safeOld : '(空)'}\n新内容：\n${safeNew.length > 0 ? safeNew : '(空)'}`;
};

const formatKind = (kind: string | null, detail: string | null): string => {
    if (kind === null) return '普通消息';
    return detail !== null && detail.length > 0 ? `${kind} (${detail})` : kind;
};

/**
 * Compute a concise edit delta between the previously rendered snapshot and the
 * latest DB row. Returns null when nothing visible changed (e.g. reverted edit).
 */
export const computeMessageEditDiff = (
    previous: RenderedMessageSnapshot | undefined,
    current: ContextMessage,
    contextNumber: number
): MessageEditDiff | null => {
    const nextSnapshot = snapshotOfContextMessage(current);
    const author = neutralizeWireFormat(current.userName || '用户');

    if (previous === undefined) {
        const safeText = neutralizeWireFormat(nextSnapshot.text);
        const sections: string[] = [
            `[system] 用户编辑了上下文中的消息 #${contextNumber}（${author}），最新内容如下：`,
        ];
        if (safeText.length > 0) sections.push(safeText);
        if (nextSnapshot.mediaHint !== null) {
            sections.push(`媒体：${neutralizeWireFormat(nextSnapshot.mediaHint)}`);
        }
        return {
            messageId: current.messageId,
            contextNumber,
            mediaChanged: nextSnapshot.fileUniqueId !== null,
            summaryText: sections.join('\n'),
            nextSnapshot,
        };
    }

    const textChanged = previous.text !== nextSnapshot.text;
    const quoteChanged = previous.quoteText !== nextSnapshot.quoteText;
    const mediaChanged =
        previous.fileUniqueId !== nextSnapshot.fileUniqueId ||
        previous.mediaHint !== nextSnapshot.mediaHint;
    const kindChanged =
        previous.messageKind !== nextSnapshot.messageKind ||
        previous.messageDetail !== nextSnapshot.messageDetail;

    if (!textChanged && !quoteChanged && !mediaChanged && !kindChanged) {
        return null;
    }

    const sections: string[] = [
        `[system] 用户编辑了上下文中的消息 #${contextNumber}（${author}），请以编辑后的最新内容为准：`,
    ];

    if (textChanged) {
        sections.push(formatTextChange(previous.text, nextSnapshot.text));
    }
    if (quoteChanged) {
        const oldQuote = previous.quoteText ? neutralizeWireFormat(previous.quoteText) : '(无)';
        const newQuote = nextSnapshot.quoteText ? neutralizeWireFormat(nextSnapshot.quoteText) : '(无)';
        sections.push(`引用内容变更：${oldQuote} → ${newQuote}`);
    }
    if (mediaChanged) {
        const oldMedia = previous.mediaHint ? neutralizeWireFormat(previous.mediaHint) : '(无)';
        const newMedia = nextSnapshot.mediaHint ? neutralizeWireFormat(nextSnapshot.mediaHint) : '(无)';
        sections.push(`媒体变更：${oldMedia} → ${newMedia}`);
    }
    if (kindChanged) {
        sections.push(
            `消息类型变更：${neutralizeWireFormat(formatKind(previous.messageKind, previous.messageDetail))} → ${neutralizeWireFormat(formatKind(nextSnapshot.messageKind, nextSnapshot.messageDetail))}`
        );
    }

    return {
        messageId: current.messageId,
        contextNumber,
        mediaChanged:
            mediaChanged &&
            nextSnapshot.fileUniqueId !== null &&
            previous.fileUniqueId !== nextSnapshot.fileUniqueId,
        summaryText: sections.join('\n'),
        nextSnapshot,
    };
};
