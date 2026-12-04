/**
 * Zero-dependency text primitives shared by backend rules and the Mini App.
 *
 * Length checks count Unicode code points (`Array.from(text).length`), not
 * UTF-16 code units, so emoji and astral CJK characters count as 1 character.
 */

/** Count Unicode code points in `text` */
export const countCodePoints = (text: string): number => Array.from(text).length;

/** Normalize Windows CRLF line endings to Unix LF */
export const normalizeLineEndings = (text: string): string => text.replace(/\r\n/g, '\n');

/**
 * Whether `text` contains a C0 control character (optionally permitting LF and
 * horizontal tab), DEL (`0x7f`), or Unicode noncharacters (`0xfffe` / `0xffff`).
 */
export const hasForbiddenControlChars = (
    text: string,
    options: { readonly newlineAndTab: boolean }
): boolean => {
    for (const character of text) {
        const codePoint = character.codePointAt(0) ?? 0;
        const allowedControl = options.newlineAndTab && (codePoint === 0x09 || codePoint === 0x0a);
        if (codePoint < 0x20 && !allowedControl) return true;
        if (codePoint === 0x7f || codePoint === 0xfffe || codePoint === 0xffff) return true;
    }
    return false;
};
