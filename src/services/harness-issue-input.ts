/**
 * The one check of an issue's fields, shared by the model's create tool,
 * the panel's POST /api/issues, and the Mini App via `src/shared/contracts/issues.ts`.
 */
export {
    normalizeHarnessIssueNote,
    parseHarnessIssueInput,
    type HarnessIssueInput,
    type HarnessIssueInputProblem,
    type NormalizedHarnessIssueNote,
    type ParsedHarnessIssueInput,
} from '../shared/contracts/issues.js';
