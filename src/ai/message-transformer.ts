/**
 * Message format transformer between unified format and platform-specific formats
 */
import { match } from 'ts-pattern';
import type { UnifiedMessage, UnifiedContentPart, ModelCapabilities } from './types.js';
import { modelImageOf } from './model-image-part.js';
import { isGeminiSupportedMimeType, normalizeMimeType } from './supported-mime.js';

// Gemini content types
export interface GeminiPart {
    text?: string;
    inlineData?: {
        mimeType: string;
        data: string;
    };
    fileData?: {
        mimeType: string;
        fileUri: string;
    };
    videoMetadata?: {
        fps?: number;
    };
    thought?: boolean;
    thoughtSignature?: string;
}

// Short sticker clips (video/animated) are sampled above Gemini's default 1.0 fps
// so the model sees the whole animation, not just the first frame. Regular videos
// are sampled by their LENGTH instead of their file size, because Gemini's ingest
// cost grows with the number of sampled frames: the same 98MB clip answered in 57s
// at 0.5 fps, while the 1.0 fps default ran past the 300s request cap and never
// answered (measured 2026-10-10).
const STICKER_SAMPLING_FPS = 5;
const SHORT_VIDEO_MAX_SECONDS = 120; // up to 2min: Gemini's 1 fps default is enough
const MEDIUM_VIDEO_MAX_SECONDS = 300;
const LONG_VIDEO_MAX_SECONDS = 900;
const MEDIUM_VIDEO_SAMPLING_FPS = 0.5;
const LONG_VIDEO_SAMPLING_FPS = 0.3;
const EXTRA_LONG_VIDEO_SAMPLING_FPS = 0.2;
const STICKER_MEDIA_KINDS = new Set(['video_sticker', 'animated_sticker']);

/**
 * Sampling rate for a video part, or null to leave Gemini's own 1 fps default in
 * place (short clips: the default is both the most accurate and cheap enough).
 *
 * The duration is what Telegram reported when the media was cached, so it is
 * unknown for rows written before that column existed and for media carrying no
 * Telegram metadata at all (luoxu previews). An unknown length keeps the value
 * measured for gs:// references — those are >20MB and therefore usually long —
 * and the default for anything small enough to inline.
 */
export const samplingFpsForVideo = (
    durationSeconds: number | null | undefined,
    hasFileUri: boolean
): number | null =>
    match(durationSeconds)
        .returnType<number | null>()
        .with(null, undefined, () => (hasFileUri ? MEDIUM_VIDEO_SAMPLING_FPS : null))
        .when((seconds) => seconds <= SHORT_VIDEO_MAX_SECONDS, () => null)
        .when((seconds) => seconds <= MEDIUM_VIDEO_MAX_SECONDS, () => MEDIUM_VIDEO_SAMPLING_FPS)
        .when((seconds) => seconds <= LONG_VIDEO_MAX_SECONDS, () => LONG_VIDEO_SAMPLING_FPS)
        .otherwise(() => EXTRA_LONG_VIDEO_SAMPLING_FPS);

export interface GeminiContent {
    role: 'user' | 'model';
    parts: GeminiPart[];
}

/**
 * The MIME a part reaches Gemini with, or null for text. An image is judged
 * by the bytes the model actually gets: a GIF whose first frame was derived
 * travels as that JPEG, a GIF without one stays image/gif. Inline images
 * default to image/png (legacy null-mime rows).
 */
const wireMimeOf = (part: UnifiedContentPart): string | null =>
    match(part)
        .returnType<string | null>()
        .with({ type: 'text' }, () => null)
        .with({ type: 'image' }, (p) => modelImageOf(p).mimeType ?? 'image/png')
        .with({ type: 'media' }, (p) => p.mimeType ?? 'application/octet-stream')
        .exhaustive();

const DROPPED_GIF_NOTE_PREFIX = '[system] animated GIF not shown (image/gif):';
const DROPPED_PART_NOTE_PREFIX = '[system] attachment not shown';

/**
 * The text that stands where a part Gemini cannot ingest was. Without it the
 * turn reads as if nothing had been attached (a bot reply's GIF used to leave
 * its carrier turn with only the "attachments below" note).
 */
export const geminiDroppedPartNote = (mimeType: string): string =>
    normalizeMimeType(mimeType) === 'image/gif'
        ? `${DROPPED_GIF_NOTE_PREFIX} no still frame of it is available right now.`
        : `${DROPPED_PART_NOTE_PREFIX} (${mimeType}): this model cannot read this file type.`;

/**
 * True for a line `geminiDroppedPartNote` wrote: the interjection downgrade
 * keeps it when it folds sibling parts into a function response.
 */
export const isGeminiDroppedPartNote = (text: string): boolean =>
    text.startsWith(DROPPED_GIF_NOTE_PREFIX) || text.startsWith(DROPPED_PART_NOTE_PREFIX);

/** One part Gemini can ingest, in its wire shape */
const toGeminiPart = (part: UnifiedContentPart): GeminiPart =>
    match(part)
        .with({ type: 'text' }, (p): GeminiPart => ({ text: p.text ?? '' }))
        .with({ type: 'image' }, (p): GeminiPart => {
            // The model-facing derivative when one was made, else the original
            const image = modelImageOf(p);
            return {
                inlineData: {
                    mimeType: normalizeMimeType(image.mimeType ?? 'image/png'),
                    data: image.data,
                },
            };
        })
        .with({ type: 'media' }, (p) => {
            const mimeType = normalizeMimeType(p.mimeType ?? 'application/octet-stream');
            // Large media is referenced by gs:// URI (fileData); small media
            // is inlined as base64 (inlineData).
            const mediaPart: GeminiPart = p.fileUri
                ? { fileData: { mimeType, fileUri: p.fileUri } }
                : { inlineData: { mimeType, data: p.mediaData ?? '' } };
            // Video sampling: dense for stickers (short, fast motion), by
            // length for regular videos so a long clip still answers.
            if (mimeType.startsWith('video/')) {
                const isStickerClip = Boolean(p.mediaKind && STICKER_MEDIA_KINDS.has(p.mediaKind));
                const fps = isStickerClip
                    ? STICKER_SAMPLING_FPS
                    : samplingFpsForVideo(p.durationSeconds, Boolean(p.fileUri));
                // null = keep Gemini's default sampling
                if (fps !== null) {
                    mediaPart.videoMetadata = { fps };
                }
            }
            return mediaPart;
        })
        .exhaustive();

/**
 * Transform unified content parts to Gemini parts. A part whose MIME Vertex
 * does not accept would 400 the whole context chain, so it becomes a
 * placeholder line instead of being sent.
 */
const transformToGeminiParts = (parts: UnifiedContentPart[]): GeminiPart[] =>
    parts.map((part) => {
        const wireMime = wireMimeOf(part);
        if (wireMime !== null && !isGeminiSupportedMimeType(wireMime)) {
            console.warn(`[gemini] replacing unsupported part with a placeholder (mime=${wireMime})`);
            return { text: geminiDroppedPartNote(wireMime) };
        }
        return toGeminiPart(part);
    });

/**
 * The bot's own turn: its actual reply text (and images) plus whatever the
 * stored modelParts carry.
 *
 * modelParts is NOT the reply — it is the last streamed chunk's parts, so in
 * practice a single `{ text: '', thoughtSignature }`. Using it alone (as this
 * did) replayed every past reply as empty, leaving the model blind to what it
 * had said. It is appended verbatim, purely to carry the thought signature
 * back: rewriting a signed part is what would risk rejection, sitting next to
 * one does not. On a custom endpoint (GEMINI_API_URL) the signature is not
 * portable — it may have been issued by Vertex — and replaying it gets the
 * request rejected once tools are declared; the part is kept but its signature
 * is rewritten to the skip sentinel, which turns validation off for it.
 */
const buildGeminiModelParts = (
    message: UnifiedMessage,
    options?: { skipStoredSignatures?: boolean }
): GeminiPart[] => {
    const contentParts = transformToGeminiParts(message.content);
    const storedParts = (message.modelParts ?? []) as GeminiPart[];
    // On a custom endpoint the stored signature may have been issued by another
    // serving backend (e.g. Vertex): a foreign signature gets the whole request
    // rejected (400 INVALID_ARGUMENT) as soon as tools are declared, so it is
    // replaced with the API's skip sentinel instead of being replayed verbatim.
    const replayedParts = options?.skipStoredSignatures
        ? storedParts.map((part) =>
              part.thoughtSignature
                  ? { ...part, thoughtSignature: 'skip_thought_signature_validator' }
                  : part
          )
        : storedParts;
    return [...contentParts, ...replayedParts];
};

/**
 * Transform unified messages to Gemini format
 */
export const transformToGemini = (
    messages: UnifiedMessage[],
    options?: { skipStoredSignatures?: boolean }
): GeminiContent[] => {
    return messages
        .filter((msg) => msg.role !== 'system') // System messages handled separately
        .map((msg) =>
            match(msg)
                .with({ role: 'user' }, (m) => ({
                    role: 'user' as const,
                    parts: transformToGeminiParts(m.content),
                }))
                .with({ role: 'assistant' }, (m) => ({
                    role: 'model' as const,
                    parts: buildGeminiModelParts(m, options),
                }))
                .otherwise(() => ({
                    role: 'user' as const,
                    parts: transformToGeminiParts(msg.content),
                }))
        );
};

/**
 * Merge consecutive messages of the same role (required for DeepSeek)
 */
export const mergeConsecutiveMessages = (messages: UnifiedMessage[]): UnifiedMessage[] => {
    const result: UnifiedMessage[] = [];
    let currentRole: 'user' | 'assistant' | null = null;
    let currentUserParts: UnifiedContentPart[] = [];
    let currentAssistantText = '';

    const flushCurrent = () => {
        if (currentRole === 'user' && currentUserParts.length > 0) {
            result.push({ role: 'user', content: currentUserParts });
            currentUserParts = [];
        } else if (currentRole === 'assistant' && currentAssistantText.length > 0) {
            result.push({
                role: 'assistant',
                content: [{ type: 'text', text: currentAssistantText }],
            });
            currentAssistantText = '';
        }
    };

    for (const msg of messages) {
        if (msg.role === 'system') continue; // Skip system messages

        if (msg.role !== currentRole) {
            flushCurrent();
            currentRole = msg.role;
        }

        if (msg.role === 'user') {
            currentUserParts = currentUserParts.concat(msg.content);
        } else if (msg.role === 'assistant') {
            const text = msg.content
                .filter((p) => p.type === 'text')
                .map((p) => p.text ?? '')
                .join('');

            if (currentAssistantText.length > 0) {
                currentAssistantText += '\n\n\n';
            }
            currentAssistantText += text;
        }
    }

    flushCurrent();
    return result;
};

/**
 * Filter out image content for models that don't support images
 */
const filterImageContent = (messages: UnifiedMessage[]): UnifiedMessage[] => {
    return messages.map((msg) => ({
        ...msg,
        content: msg.content.filter((part) => part.type === 'text'),
        modelParts: undefined,
    }));
};

/**
 * Filter out media (audio/video/other) content for models that don't support it.
 * Keeps text and image parts intact.
 */
const isAudioMediaPart = (part: UnifiedContentPart): boolean =>
    part.type === 'media' && Boolean(part.mimeType?.startsWith('audio/'));

const filterMediaContent = (
    messages: UnifiedMessage[],
    keepAudio: boolean
): UnifiedMessage[] => {
    return messages.map((msg) => ({
        ...msg,
        content: msg.content.filter(
            (part) => part.type !== 'media' || (keepAudio && isAudioMediaPart(part))
        ),
    }));
};

/**
 * Apply model capabilities to messages
 */
export const applyModelCapabilities = (
    messages: UnifiedMessage[],
    capabilities: ModelCapabilities
): UnifiedMessage[] => {
    let result = messages;

    // Strip media (audio/video) first if not supported, preserving audio when native audio input is enabled
    if (!capabilities.supportsMediaInput) {
        result = filterMediaContent(result, capabilities.supportsAudioInput === true);
    }

    // Filter images if not supported
    if (!capabilities.supportsImageInput) {
        result = filterImageContent(result);
    }

    // Merge consecutive messages if required
    if (capabilities.requiresMessageMerge) {
        result = mergeConsecutiveMessages(result);
    }

    return result;
};
