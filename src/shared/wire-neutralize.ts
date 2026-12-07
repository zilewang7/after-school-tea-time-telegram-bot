/**
 * Shared wire-format neutralization for untrusted text injected into or
 * returned to model contexts (history archives, workspace handoff, notepad,
 * interjection increments).
 *
 * Pure TypeScript with zero Node/DOM dependencies so every layer can import it.
 */

/** Control characters except tab and newline */
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Lines that would read as context message labels once injected */
const NUMBERED_LINE = /^(\s*)(#\d+\s)/;
const LEADING_BOT_LABEL_LINE = /^([ \t]*)(\[#\d+\])/gm;
const LEADING_REPLYING_LINE = /^([ \t]*)\[(?=replying to\b)/gim;

/** Delimiter lines of the notepad tail block */
export const NOTEPAD_BODY_START = '【小本本内容开始】';
export const NOTEPAD_BODY_END = '【小本本内容结束】';

const NOTEPAD_MARKER = /【小本本内容(?:开始|结束)】/g;

/**
 * Break system/wire tags (`[system]`, `[工具轮次]`, `[时间]`, `<<EOF`) and
 * forged leading protocol lines (`[#N]`, `[replying to ...]`) so untrusted text
 * cannot mimic system blocks, message delimiters, or synthetic turn headers.
 */
export const neutralizeWireFormat = (text: string): string =>
    text
        .replace(/\[system\]/gi, '[ system ]')
        .replace(/\[工具轮次\]/g, '[ 工具轮次 ]')
        .replace(/\[时间\]/g, '[ 时间 ]')
        .replace(/<<EOF/g, '<< EOF')
        .replace(LEADING_BOT_LABEL_LINE, '$1\\$2')
        .replace(LEADING_REPLYING_LINE, '$1[ ');

const escapeNumberedLine = (line: string): string => {
    const message = NUMBERED_LINE.exec(line);
    if (message !== null) {
        const indent = message[1] ?? '';
        return `${indent}\\${line.slice(indent.length)}`;
    }
    return line;
};

/**
 * Neutralize untrusted multi-line text: normalize CRLF/CR, strip control chars,
 * break wire tags, optionally escape block delimiters, and escape leading `#N` /
 * `[#N]` message labels.
 */
export const neutralizeUntrustedBlockText = (
    text: string,
    extraMarker?: { readonly pattern: RegExp; readonly replacement: string }
): string => {
    const normalized = neutralizeWireFormat(
        text.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, ' ')
    );
    const escaped =
        extraMarker === undefined
            ? normalized
            : normalized.replace(extraMarker.pattern, extraMarker.replacement);
    return escaped.split('\n').map(escapeNumberedLine).join('\n');
};

/** Neutralize notepad text for both volatile-tail injection and tool read/search results */
export const neutralizeNotepadText = (text: string): string =>
    neutralizeUntrustedBlockText(text, {
        pattern: NOTEPAD_MARKER,
        replacement: '【小本本内容（标记已转义）】',
    });

/** Collapse single-line fields (key, title, tags) and break any wire markers */
export const neutralizeNotepadInline = (text: string): string =>
    neutralizeNotepadText(text).replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
