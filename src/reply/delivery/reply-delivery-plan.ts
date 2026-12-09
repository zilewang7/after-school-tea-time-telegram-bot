/**
 * Pure planning helpers for reply delivery: zero Telegram API calls, zero DB
 * writes, and zero mutation of input `AIResponse` objects.
 */
import type { AIResponse } from '../../ai/types.js';
import type { CommandType } from '../../db/index.js';
import { stripPerQueryResultCitations } from '../../shared/citation-markers.js';
import { stripContextLabel } from '../../shared/context-label.js';
import { isJsonObject } from '../../shared/json-object.js';
import {
    MAX_REPLY_IMAGES,
    MAX_REPLY_IMAGE_TOTAL_BYTES,
    replyImageBytesOf,
    replyMediaKeyOf,
    type ReplyImageDelivery,
    type ReplyImageDeliveryMode,
} from '../../shared/reply-media.js';
import type { ContextLinkResolver } from '../../telegram/formatters/context-links.js';
import { buildImageCaption, type ImageCaptionFields } from '../../telegram/image-message.js';
import type { ReplyImageUpload } from '../../telegram/reply-images-send.js';
import type { RichFinalResult } from '../rich-delivery.js';

/** Shown in place of a reply that was only an image Telegram would not take */
export const IMAGE_NOT_SENT_TEXT = '（图片发送失败）';
/** Shown in place of a reply that was only a sticker Telegram would not take */
export const STICKER_NOT_SENT_TEXT = '（贴纸发送失败）';
/** Shown in place of a reply that was only a file Telegram would not take */
export const FILE_NOT_SENT_TEXT = '（文件发送失败）';
/** Shown in place of a reply that was only a widget Telegram would not take */
export const WIDGET_NOT_SENT_TEXT = '（卡片发送失败）';

/**
 * Everything an outbound reply body must not carry: an imitated context label
 * (`[#N]`, `[replying to …]`) and the raw PerQueryResult markers Gemini writes
 * for its search results. Both are wire format, not content.
 */
export const cleanReplyBody = (text: string): string =>
    stripPerQueryResultCitations(stripContextLabel(text));

/**
 * Extract `output_text` from an opaque provider rawResponse payload without casts.
 */
export const extractRawOutputText = (rawResponse: unknown): string | undefined => {
    if (!isJsonObject(rawResponse)) return undefined;
    const outputText = rawResponse['output_text'];
    return typeof outputText === 'string' ? outputText : undefined;
};

/**
 * Extract `candidates[0].content.parts` from an opaque Gemini rawResponse without casts.
 */
export const extractModelParts = (rawResponse: unknown): unknown[] | undefined => {
    if (!isJsonObject(rawResponse)) return undefined;
    const candidates = rawResponse['candidates'];
    if (!Array.isArray(candidates) || candidates.length === 0) return undefined;
    const firstCandidate: unknown = candidates[0];
    if (!isJsonObject(firstCandidate)) return undefined;
    const content = firstCandidate['content'];
    if (!isJsonObject(content)) return undefined;
    const parts = content['parts'];
    return Array.isArray(parts) ? parts : undefined;
};

/** One picture of the reply as the response carries it: bytes plus optional caption and spoiler */
export interface ReplyPicture {
    readonly data: Buffer;
    readonly caption?: string;
    readonly spoiler?: boolean;
    readonly asSticker?: boolean;
}

/** The reply's attachment pictures, with the per-image caption list as authority */
export const replyPicturesOf = (response: AIResponse): ReplyPicture[] =>
    response.images.map((data, index) => {
        const caption =
            response.imageCaptions?.[index] ?? (index === 0 ? response.imageCaption : undefined);
        const spoiler = response.imageSpoilers?.[index] === true ? true : undefined;
        const asSticker = response.imageAsStickers?.[index] === true ? true : undefined;
        return {
            data,
            ...(caption === undefined ? {} : { caption }),
            ...(spoiler === true ? { spoiler: true } : {}),
            ...(asSticker === true ? { asSticker: true } : {}),
        };
    });

/** Shallow copy of an AIResponse carrying a new picture list (never mutates the input) */
export const withSettledPictures = (
    response: AIResponse,
    pictures: readonly ReplyPicture[]
): AIResponse => {
    const hasAnySpoiler = pictures.some((picture) => picture.spoiler === true);
    const hasAnyAsSticker = pictures.some((picture) => picture.asSticker === true);
    return {
        ...response,
        images: pictures.map((picture) => picture.data),
        imageCaptions: pictures.map((picture) => picture.caption),
        imageCaption: pictures[0]?.caption,
        ...(hasAnySpoiler || response.imageSpoilers !== undefined
            ? {
                  imageSpoilers: pictures.map((picture) =>
                      picture.spoiler === true ? true : undefined
                  ),
              }
            : {}),
        ...(hasAnyAsSticker || response.imageAsStickers !== undefined
            ? {
                  imageAsStickers: pictures.map((picture) =>
                      picture.asSticker === true ? true : undefined
                  ),
              }
            : {}),
    };
};

/** Counters describing what picture pruning dropped, for caller logging */
export interface PicturePruneDiagnostics {
    readonly where: 'inline body' | 'fallback';
    readonly duplicates: number;
    readonly overLimit: number;
    readonly overBytes: number;
    readonly placedCount: number;
    readonly placedBytes: number;
}

/** Pure output of settling trailing attachment pictures after rich delivery */
export interface SettledPicturePlan {
    /** Trailing attachment pictures to deliver, in order, within count and byte budgets */
    readonly pictures: readonly ReplyPicture[];
    /** Non-mutated AIResponse carrying the settled picture arrays */
    readonly response: AIResponse;
    /** Prune counters when placed inline/fallback pictures competed with attachments */
    readonly diagnostics?: PicturePruneDiagnostics;
}

export interface PlanSettledPicturesInput {
    readonly response: AIResponse;
    readonly richResult: RichFinalResult;
    readonly inlineDelivery?: ReplyImageDeliveryMode;
    readonly inlineImages?: readonly ReplyImageDelivery[];
}

interface PrunedAttachments {
    readonly pictures: readonly ReplyPicture[];
    readonly diagnostics: PicturePruneDiagnostics;
}

/**
 * Pure pruning against pictures the reply already carries elsewhere:
 * the same bytes are never sent twice, and attachments fill only the remaining
 * count and total byte budgets after the placed pictures.
 */
const pruneAttachmentsPure = (
    response: AIResponse,
    placed: readonly ReplyImageDelivery[],
    countBudget: number,
    where: 'inline body' | 'fallback'
): PrunedAttachments => {
    const placedKeys = new Set(placed.map((image) => replyMediaKeyOf(image.data)));
    let duplicates = 0;
    const kept = replyPicturesOf(response).filter((picture) => {
        if (!placedKeys.has(replyMediaKeyOf(picture.data))) return true;
        duplicates += 1;
        return false;
    });
    const countLimited = kept.slice(0, Math.max(0, countBudget));
    const overLimit = kept.length - countLimited.length;
    // The reply has one byte budget: the placed pictures have spent theirs first
    const placedBytes = replyImageBytesOf(placed);
    const byteBudget = Math.max(0, MAX_REPLY_IMAGE_TOTAL_BYTES - placedBytes);
    const limited: ReplyPicture[] = [];
    let bytes = 0;
    let overBytes = 0;
    for (const picture of countLimited) {
        // Telegram takes the pictures in order: the first one over the byte
        // budget ends the attachment list
        if (overBytes > 0 || bytes + picture.data.length > byteBudget) {
            overBytes += 1;
            continue;
        }
        limited.push(picture);
        bytes += picture.data.length;
    }
    return {
        pictures: limited,
        diagnostics: {
            where,
            duplicates,
            overLimit,
            overBytes,
            placedCount: placed.length,
            placedBytes,
        },
    };
};

/**
 * Plan the trailing attachment pictures after rich delivery without mutating
 * the input `AIResponse`.
 *
 * - L1 (rich body kept inline pictures): attachments dedupe and fill remaining budget.
 * - L2/L3 (fallback or demoted/rejected): inline pictures lead the attachment list,
 *   followed by pruned `send_image` attachments within count and byte budgets.
 */
export const planSettledPictures = (input: PlanSettledPicturesInput): SettledPicturePlan => {
    const { response, richResult, inlineDelivery, inlineImages } = input;

    // L1: the body holds them; attachments only fill the remaining budget
    if (richResult.kind === 'delivered' && inlineDelivery === 'rich') {
        const inBody = inlineImages ?? [];
        if (inBody.length === 0) {
            return { pictures: replyPicturesOf(response), response };
        }
        const pruned = pruneAttachmentsPure(
            response,
            inBody,
            MAX_REPLY_IMAGES - inBody.length,
            'inline body'
        );
        return {
            pictures: pruned.pictures,
            response: withSettledPictures(response, pruned.pictures),
            diagnostics: pruned.diagnostics,
        };
    }

    const fallback =
        richResult.fallback?.images ??
        (richResult.kind === 'delivered' ? [] : inlineImages ?? []);
    if (fallback.length === 0) {
        return { pictures: replyPicturesOf(response), response };
    }

    // The body could not take them: they lead the attachment list (inline first)
    const pruned = pruneAttachmentsPure(
        response,
        fallback,
        MAX_REPLY_IMAGES - fallback.length,
        'fallback'
    );
    const merged: ReplyPicture[] = [
        ...fallback.map(
            (image): ReplyPicture => ({
                data: image.data,
                ...(image.caption === undefined ? {} : { caption: image.caption }),
                ...(image.spoiler === true ? { spoiler: true } : {}),
            })
        ),
        ...pruned.pictures,
    ].slice(0, MAX_REPLY_IMAGES);

    return {
        pictures: merged,
        response: withSettledPictures(response, merged),
        diagnostics: pruned.diagnostics,
    };
};

/** The reply's pictures: the caption text the model wrote, and the rendered uploads */
export interface ReplyImagePlan {
    /** Raw caption per picture, same order (`undefined` = none), for storage/context */
    readonly captions: readonly (string | undefined)[];
    /** Rendered caption fields per picture, same order */
    readonly uploads: readonly ReplyImageUpload[];
}

/**
 * The reply's pictures and their captions, rendered once for whichever layout
 * delivers them. The per-image list is the authority; the single `imageCaption`
 * is the pre-multi-picture field old versions and old callers still use.
 */
export const replyImagePlanOf = (
    response: AIResponse,
    resolveContextLink?: ContextLinkResolver
): ReplyImagePlan => {
    const captions = response.images.map(
        (_, index) => response.imageCaptions?.[index] ?? (index === 0 ? response.imageCaption : undefined)
    );
    return {
        captions,
        uploads: response.images.map((data, index) => ({
            data,
            captionFields: buildImageCaption(captions[index], resolveContextLink),
            ...(response.imageSpoilers?.[index] === true ? { spoiler: true } : {}),
            ...(response.imageAsStickers?.[index] === true ? { asSticker: true } : {}),
        })),
    };
};

/** The reply's attachment captions, rendered once */
export interface ReplyCaptions {
    readonly images: ReplyImagePlan;
    readonly file: ImageCaptionFields;
    readonly widget: ImageCaptionFields;
}

/** Every attachment caption of the reply, from its settled response */
export const replyCaptionsOf = (
    response: AIResponse,
    resolveContextLink?: ContextLinkResolver
): ReplyCaptions => ({
    images: replyImagePlanOf(response, resolveContextLink),
    file: buildImageCaption(response.files?.[0]?.caption, resolveContextLink),
    widget: buildImageCaption(response.widgets?.[0]?.caption, resolveContextLink),
});

/** Summary of which trailing attachment categories a reply carries */
export interface ReplyMediaPresence {
    readonly hasImages: boolean;
    readonly hasStickers: boolean;
    readonly hasFile: boolean;
    readonly hasWidget: boolean;
    readonly hasMedia: boolean;
}

export const replyMediaPresenceOf = (response: AIResponse): ReplyMediaPresence => {
    const hasImages = response.images.length > 0;
    const hasStickers = (response.stickers?.length ?? 0) > 0;
    const hasFile = (response.files?.length ?? 0) > 0;
    const hasWidget = (response.widgets?.length ?? 0) > 0;
    return {
        hasImages,
        hasStickers,
        hasFile,
        hasWidget,
        hasMedia: hasImages || hasStickers || hasFile || hasWidget,
    };
};

export const isImageGenerationCommand = (commandType: CommandType): boolean =>
    commandType === 'picbanana' || commandType === 'picgpt' || commandType === 'picgrok';

/** Fallback placeholder shown when a media-only reply fails to deliver its attachment */
export const mediaNotSentTextOf = (presence: ReplyMediaPresence): string =>
    presence.hasWidget
        ? WIDGET_NOT_SENT_TEXT
        : presence.hasFile
          ? FILE_NOT_SENT_TEXT
          : presence.hasStickers
            ? STICKER_NOT_SENT_TEXT
            : IMAGE_NOT_SENT_TEXT;

export interface DecideTextDeliveryShapeInput {
    readonly richResultKind: RichFinalResult['kind'];
    readonly chunkCount: number;
    readonly reLayout: boolean;
    readonly skipFirstMessage?: boolean;
    readonly firstChunkHasText: boolean;
    readonly response: AIResponse;
    readonly commandType: CommandType;
    readonly wasStoppedByUser: boolean;
}

/** Discriminated union describing the 4 terminal text-delivery branches */
export type TextDeliveryShape =
    | {
          readonly kind: 'rich-delivered';
          readonly media: ReplyMediaPresence;
      }
    | {
          readonly kind: 'relayout';
          readonly skipFirstMessage: boolean;
          readonly media: ReplyMediaPresence;
      }
    | {
          readonly kind: 'multi-chunk';
          readonly media: ReplyMediaPresence;
      }
    | {
          readonly kind: 'single-message';
          readonly hasText: boolean;
          readonly media: ReplyMediaPresence;
          readonly isImageGenerationContext: boolean;
          readonly noImageInResponse: boolean;
          readonly notSentText: string;
      };

/**
 * Pure decision for which of the 4 terminal delivery branches owns the reply:
 * rich-delivered, relayout over streamed messages, multi-chunk direct send,
 * or single-message (with or without trailing media).
 */
export const decideTextDeliveryShape = (
    input: DecideTextDeliveryShapeInput
): TextDeliveryShape => {
    const media = replyMediaPresenceOf(input.response);
    if (input.richResultKind === 'delivered') {
        return { kind: 'rich-delivered', media };
    }
    if ((input.reLayout || input.richResultKind === 'rejected') && input.chunkCount > 0) {
        return {
            kind: 'relayout',
            skipFirstMessage: input.skipFirstMessage === true,
            media,
        };
    }
    if (input.chunkCount > 1) {
        return { kind: 'multi-chunk', media };
    }
    const isImageGenerationContext = isImageGenerationCommand(input.commandType);
    const noImageInResponse =
        isImageGenerationContext && !media.hasImages && !input.wasStoppedByUser;
    return {
        kind: 'single-message',
        hasText: input.firstChunkHasText,
        media,
        isImageGenerationContext,
        noImageInResponse,
        notSentText: mediaNotSentTextOf(media),
    };
};

/** Complete pure delivery plan combining settled pictures, captions, and text delivery shape */
export interface ReplyDeliveryPlan {
    readonly settled: SettledPicturePlan;
    readonly captions: ReplyCaptions;
    readonly shape: TextDeliveryShape;
}
