import { mutationOptions, type QueryClient } from '@tanstack/react-query';
import { isPanelApiError, type PanelApiClient, type PanelApiError } from '../api';
import {
    effectiveGeminiPriorityOf,
    orderToolOverrides,
    type ChatDetailResponse,
    type ChatSettings,
    type ChatSettingsPatch,
    type ChatSettingsResponse,
    type ToolGroupEntry,
    type ToolOverrides,
} from '../contracts';
import { chatSettingsScope, panelQueryKeys } from './query-keys';

export type ChatSettingsPatchDraft = Omit<ChatSettingsPatch, 'expectedUpdatedAt'>;

export type ChatSettingsPatchInput =
    | ChatSettingsPatchDraft
    | ((current: ChatDetailResponse | undefined) => ChatSettingsPatchDraft);

export interface ChatSettingsMutationCallbacks {
    readonly onSuccess?: (response: ChatSettingsResponse, input: ChatSettingsPatchInput) => void;
    readonly onConflict?: (error: PanelApiError, input: ChatSettingsPatchInput) => void;
    readonly onError?: (error: PanelApiError, input: ChatSettingsPatchInput) => void;
}

export interface ChatSettingsMutationContext {
    readonly previous: ChatDetailResponse | undefined;
    readonly entryId: number;
}

interface PendingPatchEntry {
    readonly entryId: number;
    readonly input: ChatSettingsPatchInput;
}

interface ChatSettingsQueueState {
    authoritative: ChatDetailResponse | undefined;
    pending: PendingPatchEntry[];
}

const queueStatesByClient = new WeakMap<QueryClient, Map<number, ChatSettingsQueueState>>();
let nextPendingEntryId = 1;

const getQueueStateMap = (queryClient: QueryClient): Map<number, ChatSettingsQueueState> => {
    let map = queueStatesByClient.get(queryClient);
    if (map === undefined) {
        map = new Map();
        queueStatesByClient.set(queryClient, map);
    }
    return map;
};

const resolvePatchDraft = (
    input: ChatSettingsPatchInput,
    base: ChatDetailResponse | undefined
): ChatSettingsPatchDraft => (typeof input === 'function' ? input(base) : input);

/** Compute the canonical next ToolOverrides after flipping one tool group switch. */
export const toggleToolGroupOverride = (
    currentOverrides: ToolOverrides | null,
    group: Pick<ToolGroupEntry, 'key' | 'defaultEnabled'>,
    nextEnabled: boolean
): ToolOverrides | null => {
    const next: ToolOverrides = currentOverrides === null ? {} : { ...currentOverrides };
    if (nextEnabled === group.defaultEnabled) {
        delete next[group.key];
    } else {
        next[group.key] = nextEnabled;
    }
    const ordered = orderToolOverrides(next);
    return Object.keys(ordered).length === 0 ? null : ordered;
};

const applyToolOverridesToMatrix = (
    tools: readonly ToolGroupEntry[],
    overrides: ToolOverrides | null
): ToolGroupEntry[] =>
    tools.map((entry) => {
        const override = overrides?.[entry.key] ?? null;
        return {
            ...entry,
            override,
            enabled: entry.blocked ? false : (override ?? entry.defaultEnabled),
        };
    });

/** Apply an optimistic ChatSettingsPatch draft onto a cached ChatDetailResponse. */
export const applyOptimisticChatSettings = (
    detail: ChatDetailResponse,
    draft: ChatSettingsPatchDraft
): ChatDetailResponse => {
    const nextSettings: ChatSettings = {
        ...detail.settings,
        ...(draft.model !== undefined ? { model: draft.model } : {}),
        ...(draft.promptAddendum !== undefined ? { promptAddendum: draft.promptAddendum } : {}),
        ...(draft.promptTemplateIds !== undefined ? { promptTemplateIds: draft.promptTemplateIds } : {}),
        ...(draft.promptTemplatesAuto !== undefined ? { promptTemplatesAuto: draft.promptTemplatesAuto } : {}),
        ...(draft.paused !== undefined ? { paused: draft.paused } : {}),
        ...(draft.settingsLocked !== undefined ? { settingsLocked: draft.settingsLocked } : {}),
        ...(draft.toolOverrides !== undefined ? { toolOverrides: draft.toolOverrides } : {}),
        ...(draft.geminiPriority !== undefined ? { geminiPriority: draft.geminiPriority } : {}),
        ...(draft.thinkingEffort !== undefined ? { thinkingEffort: draft.thinkingEffort } : {}),
        ...(draft.richReplies !== undefined ? { richReplies: draft.richReplies } : {}),
        ...(draft.notepadReadOnly !== undefined ? { notepadReadOnly: draft.notepadReadOnly } : {}),
    };

    const nextEffectiveModel =
        draft.model !== undefined ? (draft.model ?? detail.globalDefaultModel) : detail.effectiveModel;

    const nextTools =
        draft.toolOverrides !== undefined
            ? applyToolOverridesToMatrix(detail.tools, nextSettings.toolOverrides)
            : detail.tools;

    const nextEffectiveGeminiPriority =
        draft.geminiPriority !== undefined
            ? effectiveGeminiPriorityOf(
                  nextSettings.geminiPriority,
                  detail.globalGeminiPriority,
                  detail.geminiPriorityCanEnable
              )
            : detail.effectiveGeminiPriority;

    return {
        ...detail,
        settings: nextSettings,
        effectiveModel: nextEffectiveModel,
        effectiveGeminiPriority: nextEffectiveGeminiPriority,
        tools: nextTools,
    };
};

/** Merge authoritative server PATCH response `{ settings, effectiveModel, tools, thinkingEffortView }` into cache. */
export const mergeChatSettingsResponse = (
    detail: ChatDetailResponse,
    response: ChatSettingsResponse
): ChatDetailResponse => ({
    ...detail,
    settings: response.settings,
    effectiveModel: response.effectiveModel,
    effectiveGeminiPriority: effectiveGeminiPriorityOf(
        response.settings.geminiPriority,
        detail.globalGeminiPriority,
        detail.geminiPriorityCanEnable
    ),
    tools: response.tools,
    thinkingEffortView: response.thinkingEffortView,
});

const foldPendingOptimisticView = (
    authoritative: ChatDetailResponse | undefined,
    pending: readonly PendingPatchEntry[]
): ChatDetailResponse | undefined => {
    if (authoritative === undefined) return undefined;
    let current = authoritative;
    for (const entry of pending) {
        current = applyOptimisticChatSettings(current, resolvePatchDraft(entry.input, current));
    }
    return current;
};

export interface CreateChatSettingsMutationOptionsParams {
    readonly queryClient: QueryClient;
    readonly api: PanelApiClient;
    readonly chatId: number;
    readonly callbacks?: ChatSettingsMutationCallbacks;
}

/**
 * Creates TanStack Query v5 mutationOptions for `PATCH /api/chats/:chatId/settings`
 * with strict FIFO serialization (`scope: { id: 'chat-settings:<chatId>' }`).
 *
 * Guarantees:
 * - Rapid consecutive clicks execute strictly one-at-a-time in FIFO order.
 * - Each turn reads the latest authoritative `settings.updatedAt` returned by
 *   the previous turn (never a stale closure) and immediately writes the server's
 *   `{ settings, effectiveModel, tools, thinkingEffortView }` back to cache.
 * - Real 409 conflicts roll back optimistic state, invalidate `chatDetail(chatId)`,
 *   and surface `PanelApiError` with `detailCode` and `currentUpdatedAt`.
 */
export const createChatSettingsMutationOptions = ({
    queryClient,
    api,
    chatId,
    callbacks,
}: CreateChatSettingsMutationOptionsParams) => {
    const detailKey = panelQueryKeys.chatDetail(chatId);
    const queueMap = getQueueStateMap(queryClient);

    return mutationOptions<ChatSettingsResponse, PanelApiError, ChatSettingsPatchInput, ChatSettingsMutationContext>({
        scope: chatSettingsScope(chatId),
        retry: false,
        onMutate: async (input): Promise<ChatSettingsMutationContext> => {
            await queryClient.cancelQueries({ queryKey: detailKey });
            const previous = queryClient.getQueryData<ChatDetailResponse>(detailKey);
            let queueState = queueMap.get(chatId);
            if (queueState === undefined || queueState.pending.length === 0) {
                queueState = {
                    authoritative: previous,
                    pending: [],
                };
                queueMap.set(chatId, queueState);
            }
            const entryId = nextPendingEntryId++;
            queueState.pending.push({ entryId, input });

            const optimistic = foldPendingOptimisticView(queueState.authoritative, queueState.pending);
            if (optimistic !== undefined) {
                queryClient.setQueryData<ChatDetailResponse>(detailKey, optimistic);
            }
            return { previous, entryId };
        },
        mutationFn: async (input): Promise<ChatSettingsResponse> => {
            const queueState = queueMap.get(chatId);
            const base = queueState?.authoritative ?? queryClient.getQueryData<ChatDetailResponse>(detailKey);
            const draft = resolvePatchDraft(input, base);
            const expectedUpdatedAt = base?.settings.updatedAt;
            const payload: ChatSettingsPatch =
                expectedUpdatedAt === undefined ? draft : { ...draft, expectedUpdatedAt };

            const response = await api.patchChatSettings(chatId, payload);

            // Synchronously advance authoritative state and cache BEFORE returning,
            // ensuring the next FIFO turn in scope.id always sees the new updatedAt.
            const latestQueue = queueMap.get(chatId);
            if (latestQueue !== undefined) {
                const matchIndex = latestQueue.pending.findIndex((entry) => entry.input === input);
                if (matchIndex !== -1) {
                    latestQueue.pending.splice(matchIndex, 1);
                } else if (latestQueue.pending.length > 0) {
                    latestQueue.pending.shift();
                }

                const nextAuthoritative =
                    latestQueue.authoritative === undefined
                        ? undefined
                        : mergeChatSettingsResponse(latestQueue.authoritative, response);
                latestQueue.authoritative = nextAuthoritative;

                if (nextAuthoritative !== undefined) {
                    const nextCacheView = foldPendingOptimisticView(nextAuthoritative, latestQueue.pending);
                    if (nextCacheView !== undefined) {
                        queryClient.setQueryData<ChatDetailResponse>(detailKey, nextCacheView);
                    }
                }
                if (latestQueue.pending.length === 0) {
                    queueMap.delete(chatId);
                }
            } else {
                queryClient.setQueryData<ChatDetailResponse>(detailKey, (current) =>
                    current === undefined ? current : mergeChatSettingsResponse(current, response)
                );
            }

            return response;
        },
        onSuccess: (response, input) => {
            callbacks?.onSuccess?.(response, input);
        },
        onError: (error, input, context) => {
            const latestQueue = queueMap.get(chatId);
            if (latestQueue !== undefined) {
                const removeIndex =
                    context === undefined
                        ? latestQueue.pending.findIndex((entry) => entry.input === input)
                        : latestQueue.pending.findIndex((entry) => entry.entryId === context.entryId);
                if (removeIndex !== -1) {
                    latestQueue.pending.splice(removeIndex, 1);
                }

                if (isPanelApiError(error) && error.isConflict()) {
                    // Conflict invalidates remaining optimistic assumptions; restore authoritative & refetch
                    const rollbackTarget = latestQueue.authoritative ?? context?.previous;
                    latestQueue.pending = [];
                    queueMap.delete(chatId);
                    if (rollbackTarget !== undefined) {
                        queryClient.setQueryData<ChatDetailResponse>(detailKey, rollbackTarget);
                    }
                } else {
                    const nextView = foldPendingOptimisticView(latestQueue.authoritative, latestQueue.pending);
                    if (nextView !== undefined) {
                        queryClient.setQueryData<ChatDetailResponse>(detailKey, nextView);
                    } else if (context?.previous !== undefined) {
                        queryClient.setQueryData<ChatDetailResponse>(detailKey, context.previous);
                    }
                    if (latestQueue.pending.length === 0) {
                        queueMap.delete(chatId);
                    }
                }
            } else if (context?.previous !== undefined) {
                queryClient.setQueryData<ChatDetailResponse>(detailKey, context.previous);
            }

            if (isPanelApiError(error) && error.isConflict()) {
                void queryClient.invalidateQueries({ queryKey: detailKey });
                callbacks?.onConflict?.(error, input);
            } else {
                callbacks?.onError?.(error, input);
            }
        },
    });
};

/**
 * Execute one serialized chat-settings PATCH directly on a QueryClient,
 * reusing TanStack Query v5's `scope.id` FIFO queue without requiring React.
 */
export const executeChatSettingsPatch = (
    params: CreateChatSettingsMutationOptionsParams,
    input: ChatSettingsPatchInput
): Promise<ChatSettingsResponse> => {
    const options = createChatSettingsMutationOptions(params);
    return params.queryClient.getMutationCache().build(params.queryClient, options).execute(input);
};
