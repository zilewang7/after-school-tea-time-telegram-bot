/**
 * The `thinking_links` store facade (design §5.1): delegates SQL persistence to
 * `src/db/queries/thinking-links.ts` and owns token allocation retries.
 *
 * One row per reply version; a version that activates the link mode again (a
 * re-render of the same version) reuses its row and therefore its token.
 */
import {
    findThinkingLink,
    findThinkingLinkByToken,
    insertThinkingLinkRow,
} from '../../db/queries/thinking-links.js';
import { generateShareToken } from '../share/token.js';
import type { BeginThinkingLinkInput, ThinkingLinkRow } from './thinking-types.js';

/** How many tokens to try before giving up on the (astronomically unlikely) collision */
const TOKEN_ATTEMPTS = 3;

export { findThinkingLink, findThinkingLinkByToken };

/**
 * Insert the row of one version, retrying with a fresh token on a token
 * collision. A unique-target violation means a concurrent call created the row
 * first: that row is returned instead (one token per version, design §5.1).
 */
export const insertThinkingLink = async (
    input: BeginThinkingLinkInput,
    createdAt: string
): Promise<ThinkingLinkRow> => {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < TOKEN_ATTEMPTS; attempt += 1) {
        const token = generateShareToken();
        try {
            return await insertThinkingLinkRow({
                token,
                chatId: input.chatId,
                firstMessageId: input.firstMessageId,
                versionId: input.versionId,
                model: input.model,
                createdAt,
            });
        } catch (error) {
            lastError = error;
            const existing = await findThinkingLink(input);
            if (existing !== null) return existing;
        }
    }
    throw lastError instanceof Error ? lastError : new Error('could not allocate a thinking link token');
};
