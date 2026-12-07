/**
 * Compatibility facade for AI response delivery.
 * Re-exports the modular implementation under `src/reply/delivery/`.
 */
export {
    createChatContext,
    createChatContextForRetry,
    createChatContextFromTransport,
    createReplyHeartbeat,
    handleResponseError,
    processChunk,
    processStream,
    REPLY_HEARTBEAT_INTERVAL_MS,
    sendFinalResponse,
    type ChatContext,
    type CreateChatContextOptions,
    type InteractiveChatContext,
} from './delivery/index.js';
