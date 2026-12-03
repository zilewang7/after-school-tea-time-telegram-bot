/**
 * Compatibility facade for AI response delivery.
 * Re-exports the modular implementation under `src/reply/delivery/`.
 */
export {
    createChatContext,
    createChatContextForRetry,
    createReplyHeartbeat,
    handleResponseError,
    processChunk,
    processStream,
    REPLY_HEARTBEAT_INTERVAL_MS,
    sendFinalResponse,
    type ChatContext,
    type CreateChatContextOptions,
} from './delivery/index.js';
