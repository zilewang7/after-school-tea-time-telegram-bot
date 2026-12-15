/**
 * Still-frame preview fallback for models that see images but cannot take
 * native video/animation input (`supportsImageInput && !supportsMediaInput`).
 *
 * Telegram delivers GIFs (`animation`), video stickers and videos as `video/*`.
 * Without this fallback, vision-only models (e.g. GPT, Claude) only see a text
 * placeholder unless they explicitly invoke `extract_frames`. Extracting a
 * single first frame via `tgs-converter` gives them immediate visual context
 * while keeping `extract_frames` available for later moments in the clip.
 */
import type { ModelCapabilities, UnifiedContentPart } from '../ai/types.js';
import type { ContextMessage } from '../db/queries/context-queries.js';
import { getCachedMedia } from '../services/media-cache-service.js';
import {
    extractVideoFrame,
    isTgsConverterConfigured,
    type ExtractedFrame,
} from '../services/tgs-client.js';

export type VideoPreviewExtractor = (
    video: Buffer,
    mimeType: string
) => Promise<ExtractedFrame | null>;

const MAX_PREVIEW_CACHE_ENTRIES = 128;
const previewCache = new Map<string, ExtractedFrame>();

let testExtractorOverride: VideoPreviewExtractor | null = null;

/** Offline tests swap in a deterministic extractor; null restores production */
export const setVideoPreviewExtractorForTests = (extractor: VideoPreviewExtractor | null): void => {
    testExtractorOverride = extractor;
    previewCache.clear();
};

const ANIMATED_STICKER_KINDS = new Set(['video_sticker', 'animated_sticker']);

const VIDEO_PREVIEW_NOTE =
    '[system] Only a still preview frame of this animation/video is attached because this model does not take native video input. Use extract_frames if you need more frames.';

const ANIMATED_STICKER_PREVIEW_NOTE =
    '[system] Only a still preview frame of this animated sticker is attached.';

export interface VideoPreviewFallbackResult {
    readonly parts: UnifiedContentPart[];
    readonly notes: readonly string[];
}

const isExtractorReady = (): boolean => testExtractorOverride !== null || isTgsConverterConfigured();

const isPreviewableVideoPart = (part: UnifiedContentPart): boolean =>
    part.type === 'media' &&
    Boolean(part.mimeType?.startsWith('video/')) &&
    part.fileUri === undefined;

const getCachedPreview = (key: string): ExtractedFrame | undefined => {
    const hit = previewCache.get(key);
    if (hit === undefined) return undefined;
    // Refresh LRU order
    previewCache.delete(key);
    previewCache.set(key, hit);
    return hit;
};

const putCachedPreview = (key: string, frame: ExtractedFrame): void => {
    previewCache.delete(key);
    previewCache.set(key, frame);
    if (previewCache.size > MAX_PREVIEW_CACHE_ENTRIES) {
        const oldest = previewCache.keys().next().value;
        if (oldest !== undefined) previewCache.delete(oldest);
    }
};

const loadVideoBytes = async (
    msg: Pick<ContextMessage, 'fileUniqueId' | 'file' | 'fileMime'>
): Promise<{ data: Buffer; mime: string } | null> => {
    if (msg.fileUniqueId) {
        const cached = await getCachedMedia(msg.fileUniqueId);
        if (cached && !cached.fileUri && cached.data && cached.data.length > 0 && cached.mime.startsWith('video/')) {
            return { data: cached.data, mime: cached.mime };
        }
    }
    if (msg.file && msg.file.length > 0 && msg.fileMime?.startsWith('video/')) {
        return { data: msg.file, mime: msg.fileMime };
    }
    return null;
};

/**
 * Replace local `video/*` media parts with a single still preview frame when
 * the model sees pictures (`supportsImageInput`) but cannot take native video
 * (`!supportsMediaInput`). Returns the original parts unchanged when the model
 * takes native video, cannot see images, in `dryRun`, when the sidecar is not
 * configured, or when extraction fails.
 */
export const applyVideoPreviewFallback = async (
    msg: Pick<ContextMessage, 'fileUniqueId' | 'file' | 'fileMime' | 'mediaOmitted'>,
    fileContents: UnifiedContentPart[],
    capabilities: ModelCapabilities,
    dryRun: boolean
): Promise<VideoPreviewFallbackResult> => {
    if (
        dryRun ||
        msg.mediaOmitted === true ||
        !capabilities.supportsImageInput ||
        capabilities.supportsMediaInput ||
        !isExtractorReady()
    ) {
        return { parts: fileContents, notes: [] };
    }

    if (!fileContents.some(isPreviewableVideoPart)) {
        return { parts: fileContents, notes: [] };
    }

    const cacheKey = msg.fileUniqueId ?? null;
    let frame = cacheKey !== null ? getCachedPreview(cacheKey) : undefined;
    if (frame === undefined) {
        const source = await loadVideoBytes(msg);
        if (source === null) return { parts: fileContents, notes: [] };
        const extract = testExtractorOverride ?? extractVideoFrame;
        try {
            const extracted = await extract(source.data, source.mime);
            if (!extracted || extracted.data.length === 0) {
                return { parts: fileContents, notes: [] };
            }
            frame = extracted;
            if (cacheKey !== null) putCachedPreview(cacheKey, frame);
        } catch (error) {
            console.warn(
                '[video-preview] frame extraction failed:',
                error instanceof Error ? error.message : error
            );
            return { parts: fileContents, notes: [] };
        }
    }

    let hasVideoPreview = false;
    let hasStickerPreview = false;
    const base64 = frame.data.toString('base64');
    const parts = fileContents.map((part): UnifiedContentPart => {
        if (!isPreviewableVideoPart(part)) return part;
        if (part.mediaKind !== undefined && ANIMATED_STICKER_KINDS.has(part.mediaKind)) {
            hasStickerPreview = true;
        } else {
            hasVideoPreview = true;
        }
        return {
            type: 'image',
            imageData: base64,
            mimeType: frame.mimeType,
            sizeBytes: frame.data.length,
            ...(part.mediaKind === undefined ? {} : { mediaKind: part.mediaKind }),
        };
    });

    const notes: string[] = [];
    if (hasVideoPreview) notes.push(VIDEO_PREVIEW_NOTE);
    if (hasStickerPreview) notes.push(ANIMATED_STICKER_PREVIEW_NOTE);
    return { parts, notes };
};
