/**
 * Thin facade over `src/db/queries/tool-log-pages.ts` for the public tool-log
 * pages table (design 2026-1119-1835 §13.2).
 */
export { findToolLogPage, findToolLogPageByToken, insertToolLogPage } from '../../db/queries/tool-log-pages.js';
