/**
 * Context media resolution and multimodal `UnifiedContentPart` assembly (L2).
 *
 * Resolves message attachments from the content-addressed media cache (or
 * legacy BLOBs and Telegram album sub-images) into AI-ready content parts.
 */
import { match } from 'ts-pattern';
import { isInlineableDocumentMimeType } from '../ai/document-inline.js';
import type { UnifiedContentPart } from '../ai/types.js';
import { isGcsMediaExpired, type GcsRetentionFacts } from '../config/media-store-config.js';
import { getMessage } from '../db/index.js';
import type { Message } from '../db/messageDTO.js';
import type { StoredMessageMedia } from '../db/messageMediaDTO.js';
import { listSubImageMessages, type SubImageMessage } from '../db/queries/context-queries.js';
import { listMessageMedia } from '../db/queries/message-media-queries.js';
import { getCachedMedia, getCachedMediaMetadata, touchCachedMedia } from './media-cache-service.js';

const EXPIRED_MEDIA_NOTE = '[system] media expired (past its 7-day retention), not available';

/** How one attachment reaches the model */
type MediaDelivery =
    | { readonly type: 'inline'; readonly bytes: Buffer }
    | { readonly type: 'gcs'; readonly fileUri: string }
    /** The GCS object is past the retention: a note instead of a dead reference */
    | { readonly type: 'expired' }
    /**
     * Never read: the model cannot take this medium, so only its facts travel.
     * The part is dropped by applyModelCapabilities before any request; it
     * exists so headers, nudges and attachment turns stay exactly as they were.
     */
    | { readonly type: 'described' };

interface ResolvedMedia {
    readonly delivery: MediaDelivery;
    readonly sizeBytes: number | null;
    readonly durationSeconds: number | null;
    readonly mime: string | null;
    readonly kind: string | null;
}

/** Legacy rows may lack a MIME; those were always pictures */
const isImageMime = (mime: string | null): boolean => mime === null || mime.startsWith('image/');

const isAudioMime = (mime: string | null): boolean => Boolean(mime && mime.startsWith('audio/'));

/**
 * A GCS-backed entry: past its retention autoClear has (or soon will) delete
 * the object, so it reports expired rather than feeding a dead gs:// reference.
 */
const gcsDeliveryOf = (fileUri: string, retention: GcsRetentionFacts): MediaDelivery =>
    isGcsMediaExpired(retention) ? { type: 'expired' } : { type: 'gcs', fileUri };

/** One content-addressed media_cache entry, its bytes read */
const readCachedMedia = async (mediaKey: string): Promise<ResolvedMedia | null> => {
    const cached = await getCachedMedia(mediaKey);
    if (!cached) return null;
    const facts = { durationSeconds: cached.durationSeconds, mime: cached.mime, kind: cached.kind };
    if (cached.fileUri) {
        return { ...facts, sizeBytes: cached.sizeBytes, delivery: gcsDeliveryOf(cached.fileUri, cached) };
    }
    if (cached.data) {
        return {
            ...facts,
            sizeBytes: cached.sizeBytes ?? cached.data.length,
            delivery: { type: 'inline', bytes: cached.data },
        };
    }
    return null;
};

/** A read medium the model cannot take: its bytes are dropped before any encoding */
const withoutInlineBytes = (media: ResolvedMedia): ResolvedMedia =>
    media.delivery.type === 'inline' ? { ...media, delivery: { type: 'described' } } : media;

/**
 * One entry for a model that cannot take audio or video: a non-image medium
 * is described from its metadata, never read nor base64-encoded, and its
 * lastUsedAt is still renewed. Images keep their bytes, because the tool index
 * (`#N` pictures) reads them before any capability filter. An entry only a
 * read can vouch for (a legacy inline row, a blob missing on disk) is still
 * read, so a part exists exactly when it did before, but never encoded.
 */
const describeCachedMedia = async (
    mediaKey: string,
    loadAudioMedia: boolean
): Promise<ResolvedMedia | null> => {
    const metadata = await getCachedMediaMetadata(mediaKey);
    if (metadata === null) return null;
    if (isImageMime(metadata.mime) || isInlineableDocumentMimeType(metadata.mime) || (loadAudioMedia && isAudioMime(metadata.mime))) {
        return readCachedMedia(mediaKey);
    }
    if (!metadata.blobAvailable && metadata.fileUri === null) {
        const read = await readCachedMedia(mediaKey);
        return read === null ? null : withoutInlineBytes(read);
    }
    touchCachedMedia(mediaKey);
    return {
        sizeBytes: metadata.sizeBytes,
        durationSeconds: metadata.durationSeconds,
        mime: metadata.mime,
        kind: metadata.kind,
        delivery:
            metadata.fileUri === null
                ? { type: 'described' }
                : gcsDeliveryOf(metadata.fileUri, metadata),
    };
};

const resolveCachedMedia = (
    mediaKey: string,
    loadNonImageMedia: boolean,
    loadAudioMedia: boolean
): Promise<ResolvedMedia | null> =>
    loadNonImageMedia ? readCachedMedia(mediaKey) : describeCachedMedia(mediaKey, loadAudioMedia);

/** The file columns of a message row: all a media resolution reads of it */
export type MessageFileRef = Pick<Message, 'file' | 'fileMime' | 'fileUniqueId'>;

const hasFileRef = (ref: MessageFileRef): boolean => Boolean(ref.file || ref.fileUniqueId);

/** A legacy per-message BLOB; a non-image one is only described when the model cannot take it */
const legacyBlobMedia = (
    file: Buffer,
    fileMime: string | null,
    loadNonImageMedia: boolean,
    loadAudioMedia: boolean
): ResolvedMedia => ({
    sizeBytes: file.length,
    durationSeconds: null,
    mime: fileMime,
    kind: null,
    delivery:
        loadNonImageMedia || isImageMime(fileMime) || isInlineableDocumentMimeType(fileMime) || (loadAudioMedia && isAudioMime(fileMime))
            ? { type: 'inline', bytes: file }
            : { type: 'described' },
});

/**
 * Resolve the bytes + MIME for a message's file.
 * Prefers the content-addressed MediaCache (via fileUniqueId); falls back to
 * the legacy per-message `file` BLOB for older data / cache misses.
 * Returns null when the message carries no file.
 */
const resolveFileBytes = async (
    ref: MessageFileRef,
    loadNonImageMedia: boolean,
    loadAudioMedia: boolean
): Promise<ResolvedMedia | null> => {
    if (ref.fileUniqueId) {
        const cached = await resolveCachedMedia(ref.fileUniqueId, loadNonImageMedia, loadAudioMedia);
        if (cached) return cached;
    }
    if (ref.file) return legacyBlobMedia(ref.file, ref.fileMime, loadNonImageMedia, loadAudioMedia);
    return null;
};

/** Inline bytes: an image part (images / legacy null-mime) or a media part */
const inlinePartOf = (media: ResolvedMedia, bytes: Buffer): UnifiedContentPart => {
    const base64 = bytes.toString('base64');
    if (media.mime === null || media.mime.startsWith('image/')) {
        return {
            type: 'image',
            imageData: base64,
            sizeBytes: media.sizeBytes ?? bytes.length,
            mimeType: media.mime ?? 'image/png',
            // Kept on images too: a static sticker is an image, and the
            // context builder needs the kind to nudge about its pack emoji
            mediaKind: media.kind ?? undefined,
        };
    }
    return {
        type: 'media',
        mediaData: base64,
        sizeBytes: media.sizeBytes ?? bytes.length,
        durationSeconds: media.durationSeconds ?? undefined,
        mimeType: media.mime,
        mediaKind: media.kind ?? undefined,
    };
};

/**
 * One resolved media as the part the model receives:
 * - expired GCS media → short text note (won't be fed to the model)
 * - gs:// reference → media part with fileUri (large media)
 * - described → media part with facts only (filtered before any request)
 * - inline bytes → image part (images / legacy null-mime) or media part
 */
const mediaPartOf = (media: ResolvedMedia): UnifiedContentPart =>
    match(media.delivery)
        .with({ type: 'expired' }, (): UnifiedContentPart => ({ type: 'text', text: EXPIRED_MEDIA_NOTE }))
        .with({ type: 'gcs' }, ({ fileUri }): UnifiedContentPart => ({
            type: 'media',
            fileUri,
            sizeBytes: media.sizeBytes ?? undefined,
            durationSeconds: media.durationSeconds ?? undefined,
            mimeType: media.mime ?? 'application/octet-stream',
            mediaKind: media.kind ?? undefined,
        }))
        .with({ type: 'described' }, (): UnifiedContentPart => ({
            type: 'media',
            sizeBytes: media.sizeBytes ?? undefined,
            durationSeconds: media.durationSeconds ?? undefined,
            mimeType: media.mime ?? 'application/octet-stream',
            mediaKind: media.kind ?? undefined,
        }))
        .with({ type: 'inline' }, ({ bytes }) => inlinePartOf(media, bytes))
        .exhaustive();

/** One message's files as context parts, plus the captions a v5 reply keeps per picture */
export interface MessageFileContents {
    parts: UnifiedContentPart[];
    /**
     * Caption of each picture, by 1-based picture position in `parts` (`#N 的第
     * k 张图`); only a v5 bot reply stores per-picture captions, so entries are
     * holes for every other message.
     */
    captions: (string | undefined)[];
}

const EMPTY_MESSAGE_FILES: MessageFileContents = { parts: [], captions: [] };

/**
 * A v5 bot reply stores its pictures as `message_media` rows, in delivery
 * order: this is what turns an N-picture reply into N parts. The message row's
 * own file slot only mirrors the first picture, so it is not merged in (that
 * would duplicate the first one); when the retention cleared every cached
 * picture the rows produce no part and the caller falls back to the row.
 */
const storedMediaFileContents = async (
    storedMedia: readonly StoredMessageMedia[],
    loadNonImageMedia: boolean,
    loadAudioMedia: boolean
): Promise<MessageFileContents> => {
    const resolved = await Promise.all(
        storedMedia.map((item) => resolveCachedMedia(item.mediaKey, loadNonImageMedia, loadAudioMedia))
    );
    const parts: UnifiedContentPart[] = [];
    const captions: (string | undefined)[] = [];
    for (const [index, media] of resolved.entries()) {
        if (media === null) continue;
        parts.push(mediaPartOf(media));
        captions.push(storedMedia[index]?.caption);
    }
    return { parts, captions };
};

/**
 * A message row's own files: its file plus the items of its Telegram album,
 * ascending by message id (album updates may arrive out of order).
 */
const legacyFileContentsOf = async (
    message: MessageFileRef,
    albumItems: readonly SubImageMessage[],
    loadNonImageMedia: boolean,
    loadAudioMedia: boolean
): Promise<MessageFileContents> => {
    const files: ResolvedMedia[] = [];

    const mainFile = await resolveFileBytes(message, loadNonImageMedia, loadAudioMedia);
    if (mainFile) files.push(mainFile);

    const ordered = [...albumItems].sort((left, right) => left.messageId - right.messageId);
    for (const item of ordered) {
        const resolved = await resolveFileBytes(item, loadNonImageMedia, loadAudioMedia);
        if (resolved) files.push(resolved);
    }

    return { parts: files.map(mediaPartOf), captions: [] };
};

/** Rows a caller already read for one message (a context reads them per batch) */
export interface PrefetchedMessageFiles {
    /**
     * The message row's file columns. Must come from a whole-row read (the
     * `file` BLOB included even when `fileUniqueId` is set), or a row whose
     * cache entry is gone loses its legacy fallback.
     */
    readonly message: MessageFileRef;
    /** Its album items, as listSubImageMessages({ blobs: 'all' }) returns them; [] = none */
    readonly subImages: readonly SubImageMessage[];
}

export interface MessageFileOptions {
    /**
     * false: the model cannot take full non-image media (video/pdf/etc.), so those
     * media are described from metadata instead of read and encoded. Default true.
     */
    readonly loadNonImageMedia?: boolean;
    /**
     * true when `loadNonImageMedia` is false but the model still accepts native
     * inline audio (`audio/*`). Default false.
     */
    readonly loadAudioMedia?: boolean;
    /** Skips the per-message row and album reads */
    readonly prefetched?: PrefetchedMessageFiles;
}

/**
 * A message's files as context parts. A bot reply's v5 pictures come from its
 * `message_media` rows in delivery order; everything else (user messages,
 * Telegram albums, replies stored before v5) reads the message row as before.
 *
 * `storedMediaRows` is a caller's pre-loaded row list for this message (a whole
 * context reads them in one batch). It is authoritative: `[]` means "this
 * message has none", saving the per-message read on the context hot path.
 */
export const getMessageFileContents = async (
    chatId: number,
    messageId: number,
    storedMediaRows?: readonly StoredMessageMedia[],
    options: MessageFileOptions = {}
): Promise<MessageFileContents> => {
    const loadNonImageMedia = options.loadNonImageMedia ?? true;
    const loadAudioMedia = options.loadAudioMedia ?? false;
    const message = options.prefetched?.message ?? (await getMessage(chatId, messageId));
    if (!message) return EMPTY_MESSAGE_FILES;

    const storedMedia = storedMediaRows ?? (await listMessageMedia(chatId, messageId));
    if (storedMedia.length > 0) {
        const contents = await storedMediaFileContents(storedMedia, loadNonImageMedia, loadAudioMedia);
        if (contents.parts.length > 0) return contents;
    }

    const subImages =
        options.prefetched?.subImages ??
        (await listSubImageMessages(chatId, [messageId], { blobs: 'all' })).get(messageId) ??
        [];
    const albumItems = subImages.filter(hasFileRef);
    if (!hasFileRef(message) && albumItems.length === 0) return EMPTY_MESSAGE_FILES;
    return legacyFileContentsOf(message, albumItems, loadNonImageMedia, loadAudioMedia);
};

/**
 * Get file contents (images/audio/video) from a message and its sub-images
 */
export const getFileContentsOfMessage = async (
    chatId: number,
    messageId: number
): Promise<UnifiedContentPart[]> => (await getMessageFileContents(chatId, messageId)).parts;
