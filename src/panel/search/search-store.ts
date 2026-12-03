/**
 * Thin facade over `src/db/queries/search-links.ts` for the public search pages
 * table (design 2026-1113-1831 §3.6).
 */
export { findSearchLink, findSearchLinkByToken, insertSearchLink } from '../../db/queries/search-links.js';
