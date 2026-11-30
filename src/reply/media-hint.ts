/**
 * The `mediaHint` vocabulary, and the few rules that read it.
 *
 * A hint is written once by autoSave from the captured media (`a video`,
 * `a video note`, `a picture`, …) and may carry a suffix: a failure reason
 * (`a video — too large to process, you cannot see it`) or the backfilled
 * wording (`a video — recovered from history, …`). Anything that needs
 * "is this a video?" must therefore test the prefix, never the whole string.
 */

/** A video message and a round video note; a GIF is an animation, not a video */
const VIDEO_HINT_PATTERN = /^a video(?: note)?(?:$|[\s,])/;

export const isVideoMediaHint = (hint: string | null | undefined): boolean =>
    typeof hint === 'string' && VIDEO_HINT_PATTERN.test(hint);

const RICH_MULTI_MEDIA_SUFFIX = /\s*\(this rich message carries \d+ media files, only this one is attached\)$/;

const FAILURE_REASON_RULES: ReadonlyArray<readonly [RegExp, string]> = [
    [/too large to process/i, '文件过大，超出处理上限'],
    [/file type not supported|unsupported media/i, '不支持的文件类型'],
    [/failed to download/i, '下载失败'],
    [/failed to render/i, '渲染失败'],
    [/recovered from history.*no longer available|no longer available/i, '历史消息中的文件已不可用'],
];

const MEDIA_NAME_RULES: ReadonlyArray<readonly [RegExp, string]> = [
    [/^an animated sticker\b/, '动态贴纸'],
    [/^(?:a sticker image|a sticker|sticker)\b/, '贴纸'],
    [/^a picture \(live photo\)/, '实况图片'],
    [/^(?:a picture|some pictures|a photo|photo)\b/, '图片'],
    [/^(?:a video note|a video_note|video_note)\b/, '圆形视频'],
    [/^(?:a video|video)\b/, '视频'],
    [/^(?:an animation|animation)\b/, '动图'],
    [/^(?:a voice message|a voice|voice)\b/, '语音消息'],
    [/^(?:an audio file|an audio|audio)\b/, '音频'],
    [/^(?:a document|document)\b/, '文件'],
    [/^a widget\b/, '小组件'],
];

/**
 * Split a `mediaHint` into its media label and failure suffix, ignoring ` — `
 * inside parenthesized descriptions (e.g. animated sticker still frames).
 */
const splitFailureMediaHint = (hint: string): { namePart: string; reasonPart: string | null } => {
    const sep = hint.lastIndexOf(' — ');
    if (sep === -1) {
        return { namePart: hint, reasonPart: null };
    }
    const prefix = hint.slice(0, sep);
    const tail = hint.slice(sep + 3).trim();
    const openParens = (prefix.match(/\(/g) ?? []).length;
    const closeParens = (prefix.match(/\)/g) ?? []).length;
    if (openParens > closeParens && tail.endsWith(')')) {
        return { namePart: hint, reasonPart: null };
    }
    return { namePart: prefix, reasonPart: tail || null };
};

/** Whether a persisted `mediaHint` explicitly records a failed or unavailable media item */
export const isFailedMediaHint = (hint: string | null | undefined): boolean => {
    if (typeof hint !== 'string' || hint.trim() === '') return false;
    const { reasonPart } = splitFailureMediaHint(hint);
    if (reasonPart === null) return false;
    return FAILURE_REASON_RULES.some(([pattern]) => pattern.test(reasonPart));
};

const extractDocumentName = (namePart: string): string | null => {
    const fileMatch = /^a file:\s*(.+?)(?:,\s*[^,]+)?$/.exec(namePart);
    if (!fileMatch) return null;
    const fileName = fileMatch[1]?.trim() ?? '';
    if (fileName === '' || fileName === 'unknown') return '';
    return fileName.length > 40 ? `${fileName.slice(0, 39)}…` : fileName;
};

const extractAudioName = (namePart: string): string | null => {
    const audioMatch = /^an audio file:\s*(.+)$/.exec(namePart);
    if (!audioMatch) return null;
    const fileName = audioMatch[1]?.trim() ?? '';
    if (fileName === '' || fileName === 'unknown') return null;
    return fileName.length > 40 ? `${fileName.slice(0, 39)}…` : fileName;
};

/** Map an internal English `mediaHint` to a user-facing Chinese media label */
export const formatMediaNameForUser = (hint: string | null | undefined): string => {
    if (typeof hint !== 'string' || hint.trim() === '') return '媒体';
    const { namePart } = splitFailureMediaHint(hint.trim());
    const cleanName = namePart.replace(RICH_MULTI_MEDIA_SUFFIX, '').trim();

    const docName = extractDocumentName(cleanName);
    if (docName !== null) {
        return docName === '' ? '文件' : `文件（${docName}）`;
    }

    const audioName = extractAudioName(cleanName);
    if (audioName !== null) {
        return `音频（${audioName}）`;
    }

    const matched = MEDIA_NAME_RULES.find(([pattern]) => pattern.test(cleanName));
    return matched?.[1] ?? '媒体';
};

/** Map an internal failure suffix to a concise Chinese reason; never leaks raw English */
export const formatMediaFailureReasonForUser = (reasonPart: string | null): string => {
    if (!reasonPart) return '获取失败';
    const matched = FAILURE_REASON_RULES.find(([pattern]) => pattern.test(reasonPart));
    return matched?.[1] ?? '获取失败';
};

/** Format a failed `mediaHint` (or pending timeout) as a user-facing Chinese bullet item */
export const formatMediaFailureForUser = (
    hint: string | null | undefined,
    options: { timedOut?: boolean } = {}
): string => {
    const label = formatMediaNameForUser(hint);
    if (options.timedOut) return `${label}：下载超时`;
    const { reasonPart } = typeof hint === 'string'
        ? splitFailureMediaHint(hint.trim())
        : { reasonPart: null };
    return `${label}：${formatMediaFailureReasonForUser(reasonPart)}`;
};
