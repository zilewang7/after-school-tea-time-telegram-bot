// Text limits of issues, shared with the server via `src/shared/contracts/issues.ts`.

import {
    HARNESS_ISSUE_BODY_MAX,
    HARNESS_ISSUE_NOTE_MAX,
    HARNESS_ISSUE_TITLE_MAX,
    normalizeIssueNoteText,
} from '../../../src/shared/contracts/issues.js';

export const ISSUE_TITLE_MAX = HARNESS_ISSUE_TITLE_MAX;
export const ISSUE_BODY_MAX = HARNESS_ISSUE_BODY_MAX;
export const ISSUE_NOTE_MAX = HARNESS_ISSUE_NOTE_MAX;

/** UTF-16 length of the trimmed text, which is what the server compares with the limits */
export const issueTextLength = (text: string): number => text.trim().length;

/** The note to store: CRLF -> LF and trimmed; blank clears it (null) */
export const normalizeIssueNote = normalizeIssueNoteText;
