/**
 * Whether a reply's request asks Vertex for Priority PayGo (design
 * 2026-1112-1123 §8): where the chat's effective switch is on. The chat
 * handler, the retry and the continue share this rule.
 */
import type { PlatformConfig } from '../ai/types.js';

export const priorityRequestOf = (chatPriority: boolean): Pick<PlatformConfig, 'serviceTier'> =>
    chatPriority ? { serviceTier: 'priority' } : {};
