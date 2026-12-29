/**
 * Single-source user-facing Chinese copy for reply streaming, terminal
 * placeholders and fallback states.
 *
 * Layer: shared (L0) so `telegram`, `services`, `reply` and `panel` can all
 * import from one place without upward imports or string drift.
 */

/** Twelve rotating streaming status frames; index 0 is the initial placeholder */
export const STREAM_STATUS_FRAMES = [
    '✽ 思考中…',
    '◐ 处理中…',
    '◑ 分析中…',
    '◒ 推演中…',
    '◓ 整合中…',
    '● 推理中…',
    '◯ 生成中…',
    '◈ 组织回复中…',
    '◇ 推敲中…',
    '◆ 完善中…',
    '▲ 润色中…',
    '▼ 收尾中…',
] as const;

/** Initial placeholder sent when a reply starts; matches STREAM_STATUS_FRAMES[0] */
export const INITIAL_STREAM_STATUS = STREAM_STATUS_FRAMES[0];

/** Placeholder sent when a long streaming reply splits into a continuation message */
export const CONTINUATION_PLACEHOLDER = '（续）';

/** Fallback text shown when a reply completes with no text, media or stop signal */
export const EMPTY_FALLBACK_TEXT = '（未生成回复内容）';

/** Display-only placeholder for an empty version during version switching or state refresh */
export const EMPTY_RESPONSE_TEXT = '（空回复）';

/** Marker appended/shown when a user stops a reply mid-generation */
export const STOPPED_RESPONSE_TEXT = '（已停止）';

/** Marker shown when an image-generation command returns no image */
export const NO_IMAGE_RESPONSE_TEXT = '（未生成图片）';

/** Notice prepended when the streaming thinking preview buffer is truncated */
export const formatReasoningTruncatedNotice = (omittedChars: number): string =>
    `（思考过程较长，已省略前 ${omittedChars} 字）\n`;

/** Maximum characters of progress commentary shown on the single-line status bar */
const COMMENTARY_STATUS_MAX_CHARS = 80;

const clipCommentaryText = (raw: string): string | undefined => {
    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (normalized === '') return undefined;
    const withoutTrailingPunct = normalized.replace(/[。！？.!?…]+$/u, '').trim();
    const base = withoutTrailingPunct === '' ? normalized : withoutTrailingPunct;
    const chars = Array.from(base);
    return chars.length > COMMENTARY_STATUS_MAX_CHARS
        ? chars.slice(0, COMMENTARY_STATUS_MAX_CHARS).join('').trimEnd()
        : base;
};

/**
 * Format a model's progress commentary as a single-line status bar (`emoji + …`).
 * Returns undefined when the commentary has no visible text yet.
 */
export const formatCommentaryStatusText = (raw: string): string | undefined => {
    const clipped = clipCommentaryText(raw);
    return clipped === undefined ? undefined : `💬 ${clipped}…`;
};

/**
 * Combine an active tool's status label with the round's progress commentary
 * so a short commentary stays visible on the status line while the tool runs.
 */
export const formatToolWithCommentaryStatusText = (
    toolStatusText: string,
    rawCommentary: string
): string => {
    const clipped = clipCommentaryText(rawCommentary);
    if (clipped === undefined) return toolStatusText;
    const baseTool = toolStatusText.replace(/[…]+$/u, '').trimEnd();
    return baseTool === '' ? `💬 ${clipped}…` : `${baseTool} · ${clipped}…`;
};
