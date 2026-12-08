import type {
    ApiResult,
    ChatDetailResponse,
    ChatSettings,
    ChatSettingsPatch,
    ChatSettingsResponse,
    ToolGroupEntry,
    ToolOverrides,
} from '../../api';

/** The switch object after one flip; flipping back to the env state drops the key */
export const overridesAfterFlip = (
    group: ToolGroupEntry,
    next: boolean,
    current: ToolOverrides | null
): ToolOverrides | null => {
    const overrides: ToolOverrides = { ...current };
    if (next === group.defaultEnabled) delete overrides[group.key];
    else overrides[group.key] = next;
    return Object.keys(overrides).length === 0 ? null : overrides;
};

/** The switch object after resetting one group back to the env default */
export const overridesAfterReset = (
    group: ToolGroupEntry,
    current: ToolOverrides | null
): ToolOverrides | null => {
    const overrides: ToolOverrides = { ...current };
    delete overrides[group.key];
    return Object.keys(overrides).length === 0 ? null : overrides;
};

/** Applies server-saved settings into cached chat detail so rapid toggles keep fresh updatedAt and switch state */
export const applySavedToolSettings = (
    chatDetail: ChatDetailResponse,
    settings: ChatSettings
): ChatDetailResponse => ({
    ...chatDetail,
    settings,
    tools: chatDetail.tools.map((group) => {
        const override = settings.toolOverrides?.[group.key] ?? null;
        return {
            ...group,
            override,
            enabled: group.blocked ? false : (override ?? group.defaultEnabled),
        };
    }),
});

export interface CommitToolOverridesInput {
    chatId: number;
    nextOverrides: ToolOverrides | null;
    expectedUpdatedAt: string;
    patchChatSettings: (chatId: number, patch: ChatSettingsPatch) => Promise<ApiResult<ChatSettingsResponse>>;
    updateDetail: (updater: (chatDetail: ChatDetailResponse) => ChatDetailResponse) => void;
    refreshDetail: () => void;
}

/** Sends a toolOverrides PATCH and immediately syncs cached chat detail before refreshing */
export const commitToolOverrides = async ({
    chatId,
    nextOverrides,
    expectedUpdatedAt,
    patchChatSettings,
    updateDetail,
    refreshDetail,
}: CommitToolOverridesInput): Promise<ApiResult<ChatSettingsResponse>> => {
    const result = await patchChatSettings(chatId, {
        toolOverrides: nextOverrides,
        expectedUpdatedAt,
    });
    if (!result.ok) return result;
    // Sync updatedAt and overrides immediately so rapid consecutive toggles do not send a stale updatedAt (409)
    updateDetail((chatDetail) => applySavedToolSettings(chatDetail, result.data.settings));
    refreshDetail();
    return result;
};
