/**
 * Mid-reply interjection subsystem re-exports (no logic in index.ts).
 */
export {
    allMessageIdsIncluded,
    areMessagesRecentlyAbsorbed,
    botReplyHasContent,
    claimPendingInterjections,
    clearInterjectionStoreForTests,
    closeInterjectionChannel,
    getAcceptingChannelBySession,
    hasPendingDrainedEdits,
    listAcceptingChannels,
    markClaimedInterjectionsInjected,
    openInterjectionChannel,
    recordContextMessageEdit,
    recordDrainedEdits,
    recordDrainedSiblingReplyStatus,
    recordDrainedMessagesAndClaimCovered,
    takeDirtyEditedMessageIds,
    settleClaimedInterjections,
    takeFallbackInterjections,
    takeMissedContextOnlyInterjections,
    tryEnqueueInterjection,
    tryPromoteInterjectionToStandalone,
    type ChannelPhase,
    type CloseInterjectionChannelOptions,
    type EnqueueInterjectionInput,
    type EnqueueInterjectionResult,
    type InterjectionChannel,
    type InterjectionEntry,
    type InterjectionEntryStatus,
    type OpenInterjectionChannelInput,
    type PromoteInterjectionResult,
    type SiblingReplyStatus,
} from './interjection-store.js';
export { findTargetInterjectionChannel } from './interjection-router.js';
export {
    drainInterjectionsForNextRound,
    type DrainInterjectionCallbacks,
} from './interjection-delta.js';
export {
    cleanupInjectedInterjectionNotices,
    cleanupSupersededInterjectionNotices,
    createInterjectionHook,
    dispatchFallbackInterjections,
    getStandaloneReplyRunner,
    handleInterjectionSoloClick,
    INTERJECTION_INJECTED_STATUS,
    INTERJECTION_WAITING_TEXT,
    setStandaloneReplyRunner,
    tryRouteAndEnqueueInterjection,
    type RouteInterjectionOptions,
    type StandaloneReplyOptions,
    type StandaloneReplyRunner,
} from './interjection-ui.js';
export {
    computeMessageEditDiff,
    snapshotOfContextMessage,
    type MessageEditDiff,
    type RenderedMessageSnapshot,
} from './interjection-edit-diff.js';
