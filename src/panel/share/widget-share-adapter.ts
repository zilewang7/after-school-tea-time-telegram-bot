/**
 * Panel-layer adapter for WidgetSharePort: reuses a stored share page or
 * ensures a system reply share so group widget links carry a preview card.
 */
import type {
    ResolvedWidgetShare,
    ResolveWidgetShareInput,
    WidgetSharePort,
} from '../../services/widget-share-port.js';
import { to } from '../../shared/result.js';
import { ensureSystemReplyShare, findActiveShare, previewLinkUrlOf } from './share-link-service.js';
import type { ShareLinkRecord } from './share-types.js';
import { shareTokenOfUrl } from './share-urls.js';

export const panelWidgetSharePort: WidgetSharePort = {
    async resolveWidgetShare(input: ResolveWidgetShareInput): Promise<ResolvedWidgetShare | null> {
        let share: ShareLinkRecord | null = null;
        const storedToken = input.storedShareUrl === undefined ? null : shareTokenOfUrl(input.storedShareUrl);
        if (storedToken !== null) share = await findActiveShare(storedToken);
        if (share === null || previewLinkUrlOf(share) === null) {
            const [error, ensured] = await to(
                ensureSystemReplyShare({
                    chatId: input.chatId,
                    firstMessageId: input.firstMessageId,
                    versionId: input.versionId,
                })
            );
            if (error !== null) {
                console.error('[widget-share-adapter] share page for the widget link failed:', error);
            }
            const ensuredShare = ensured ?? null;
            if (ensuredShare !== null) share = ensuredShare;
        }
        if (share === null) return null;
        return {
            token: share.token,
            previewUrl: previewLinkUrlOf(share),
        };
    },
};
