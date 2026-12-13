/**
 * AI Platform factory - creates platform instances based on model name
 */
import { match } from 'ts-pattern';
import type { HubCircuitHealth } from '../shared/contracts/core/index.js';
import { AppError } from '../shared/errors.js';
import type { IAIPlatform, ModelCapabilities, PlatformConfig, UnifiedMessage, StreamChunk } from './types.js';
import { GeminiPlatform } from './platforms/gemini-platform.js';
import { OpenAIPlatform } from './platforms/openai-platform.js';
import { DeepSeekPlatform } from './platforms/deepseek-platform.js';
import { GrokPlatform } from './platforms/grok-platform.js';
import { AnthropicPlatform } from './platforms/anthropic-platform.js';
import { applyModelCapabilities } from './message-transformer.js';
import { imageModelChatError, isChatShapedRequest } from './image-model-guard.js';
import { isImageOutputModel } from './model-kinds.js';
import { capabilitiesOf, resolveRuntimeTraits } from './model-traits.js';
import { platformTypeOf, type PlatformType } from './platform-routing.js';

// Lazily initialized singleton cache per platform so an unconfigured edge
// platform never blocks module import or healthy platforms.
const platformCache = new Map<PlatformType, IAIPlatform>();

const missingConfigHint = (platformType: PlatformType): string =>
    match(platformType)
        .with('gemini', () => 'GEMINI_API_KEY, GEMINI_API_URL, or GOOGLE_CLOUD_PROJECT + GOOGLE_APPLICATION_CREDENTIALS')
        .with('openai', () => 'OPENAI_API_KEY')
        .with('deepseek', () => 'DEEPSEEK_API_KEY or OPENAI_API_KEY')
        .with('grok', () => 'GROK_API_KEY or OPENAI_API_KEY')
        .with('anthropic', () => 'ANTHROPIC_API_KEY or OPENAI_API_KEY')
        .exhaustive();

const createPlatform = (platformType: PlatformType): IAIPlatform => {
    try {
        return match(platformType)
            .with('gemini', () => new GeminiPlatform())
            .with('deepseek', () => new DeepSeekPlatform())
            .with('grok', () => new GrokPlatform())
            .with('anthropic', () => new AnthropicPlatform())
            .with('openai', () => new OpenAIPlatform())
            .exhaustive();
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new AppError(
            `Platform "${platformType}" is not configured (missing ${missingConfigHint(platformType)}): ${detail}`,
            'PLATFORM_UNCONFIGURED',
            false,
            false,
            { cause: error }
        );
    }
};

/**
 * Get platform instance based on model name (routing rule: platformTypeOf).
 * Lazily instantiates and caches the singleton per platform on first access;
 * failed initialization is never cached.
 */
export const getPlatform = (model: string): IAIPlatform => {
    const platformType = platformTypeOf(model);
    const cached = platformCache.get(platformType);
    if (cached !== undefined) return cached;
    const created = createPlatform(platformType);
    platformCache.set(platformType, created);
    return created;
};

/**
 * The Hub lane breakers of the Gemini platform, for /api/health. Reads the
 * cache only: a health probe must never build a platform (that reads env,
 * may throw when unconfigured, and logs endpoints). Null before the first
 * Gemini request, when no breaker has seen anything yet.
 */
export const peekGeminiHubCircuits = (): readonly HubCircuitHealth[] | null => {
    const cached = platformCache.get('gemini');
    return cached instanceof GeminiPlatform ? cached.hubCircuitSnapshots() : null;
};

/**
 * Get model capabilities for a given model
 */
export const getModelCapabilities = (model: string): ModelCapabilities =>
    capabilitiesOf(resolveRuntimeTraits(model));

/**
 * Check if model is an image generation model
 */
export const isImageModel = (model: string): boolean => isImageOutputModel(model);

/**
 * Send message using the appropriate platform
 * This is the main entry point for sending messages to AI platforms
 */
export const sendMessage = async (
    messages: UnifiedMessage[],
    config: PlatformConfig
): Promise<AsyncIterable<StreamChunk>> => {
    const traits = config.traits ?? resolveRuntimeTraits(config.model);
    const platform = getPlatform(config.model);
    // Only the platform that made a checkpoint can go on from it; any other
    // would ignore it and send `messages` (empty on a resume) as a new turn
    const { resumeFrom } = config;
    if (resumeFrom !== undefined && resumeFrom.platform !== platform.type) {
        throw new Error(`Cannot resume a ${resumeFrom.platform} checkpoint on the ${platform.type} platform (${config.model})`);
    }
    const imageModel = isImageOutputModel(config.model, traits);
    // A resume is left to the platform: it refuses a checkpoint it cannot go on from
    if (imageModel && resumeFrom === undefined && isChatShapedRequest(config)) {
        throw imageModelChatError(config.model);
    }
    const capabilities = capabilitiesOf(traits);

    // `vision` is a chat-facing capability: reading images in a conversation,
    // not what images.edit accepts. An image model keeps its reference images.
    const processedMessages = imageModel ? messages : applyModelCapabilities(messages, capabilities);

    // Add isImageModel and pre-resolved traits to config
    const fullConfig: PlatformConfig = {
        ...config,
        traits,
        isImageModel: imageModel,
    };

    return platform.sendMessage(processedMessages, fullConfig);
};
