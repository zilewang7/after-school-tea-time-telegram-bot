/**
 * Compatibility facade for bot message lifecycle operations.
 * Re-exports the modular implementation under `src/services/bot-message/`.
 */
export * from './bot-message/index.js';
export { getBotResponse, findBotResponseByMessageId } from '../db/index.js';
