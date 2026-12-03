/**
 * Port for resolving or creating the public share page backing a group-chat
 * widget link fallback. Keeps L2 services decoupled from L3 panel/share.
 */

export interface ResolvedWidgetShare {
    readonly token: string;
    readonly previewUrl: string | null;
}

export interface ResolveWidgetShareInput {
    readonly chatId: number;
    readonly firstMessageId: number;
    readonly versionId: number;
    readonly storedShareUrl?: string;
}

export interface WidgetSharePort {
    resolveWidgetShare(input: ResolveWidgetShareInput): Promise<ResolvedWidgetShare | null>;
}

let activePort: WidgetSharePort | null = null;

export const registerWidgetSharePort = (port: WidgetSharePort): void => {
    activePort = port;
};

export const resetWidgetSharePort = (): void => {
    activePort = null;
};

/** Falls back to null when unregistered or on failure so callers degrade to direct Mini App reply links. */
export const resolveWidgetShare = async (
    input: ResolveWidgetShareInput
): Promise<ResolvedWidgetShare | null> => {
    if (activePort === null) return null;
    try {
        return await activePort.resolveWidgetShare(input);
    } catch (error) {
        console.warn('[widget-share-port] failed to resolve widget share:', error);
        return null;
    }
};
