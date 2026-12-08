/**
 * Mid-reply interjection subsystem re-exports (no logic in index.ts).
 */
export {
    claimPendingInterjections,
    clearInterjectionStoreForTests,
    closeInterjectionChannel,
    getAcceptingChannelBySession,
    listAcceptingChannels,
    markClaimedInterjectionsInjected,
    openInterjectionChannel,
    takeFallbackInterjections,
    takeMissedContextOnlyInterjections,
    tryEnqueueInterjection,
    tryPromoteInterjectionToStandalone,
    type ChannelPhase,
    type EnqueueInterjectionInput,
    type EnqueueInterjectionResult,
    type InterjectionChannel,
    type InterjectionEntry,
    type InterjectionEntryStatus,
    type OpenInterjectionChannelInput,
    type PromoteInterjectionResult,
} from './interjection-store.js';
export { findTargetInterjectionChannel } from './interjection-router.js';
export { drainInterjectionsForNextRound } from './interjection-delta.js';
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
