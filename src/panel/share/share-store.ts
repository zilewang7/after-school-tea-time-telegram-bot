/**
 * The share_links store facade: delegates SQL persistence to
 * `src/db/queries/share-links.ts` and owns token allocation retries.
 *
 * `previewImageBase64` never leaves the server except through `/og.png`; the
 * panel API's record omits it (design §5.6).
 */
import {
    findActiveReplyShareRows,
    findActiveShareRow,
    findShareRowByToken,
    insertShareLinkRow,
    listShareLinks,
    markShareRevoked,
    recordShareView,
    summarizeShareLinks,
    updateSharePreview,
    type ShareLinkListFilter,
    type ShareLinkListPage,
    type ShareLinkListRow,
    type ShareLinkSummary,
} from '../../db/queries/share-links.js';
import type { ShareKind, ShareRow, ShareSource } from './share-types.js';
import { generateShareToken } from './token.js';

/** How many tokens to try before giving up on the (astronomically unlikely) collision */
const TOKEN_ATTEMPTS = 3;

export {
    findActiveReplyShareRows,
    findActiveShareRow,
    findShareRowByToken,
    listShareLinks,
    markShareRevoked,
    recordShareView,
    summarizeShareLinks,
    updateSharePreview,
    type ShareLinkListFilter,
    type ShareLinkListPage,
    type ShareLinkListRow,
    type ShareLinkSummary,
};

/** The one target a row names, for the reuse lookup */
export interface ShareTargetFilter {
    kind: ShareKind;
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
}

export interface NewShareRow {
    kind: ShareKind;
    chatId: number;
    firstMessageId: number | null;
    rootId: number | null;
    versionId: number | null;
    createdBy: number;
    source: ShareSource;
    createdAt: string;
}

/** Insert one row, retrying with a fresh token if the unique index says no */
export const insertShareRow = async (input: NewShareRow): Promise<ShareRow> => {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < TOKEN_ATTEMPTS; attempt += 1) {
        const token = generateShareToken();
        try {
            return await insertShareLinkRow({ ...input, token });
        } catch (error) {
            lastError = error;
            // A token collision is the only expected failure; anything else is a real error
            if ((await findShareRowByToken(token)) === null) throw error;
        }
    }
    throw lastError instanceof Error ? lastError : new Error('could not allocate a share token');
};
