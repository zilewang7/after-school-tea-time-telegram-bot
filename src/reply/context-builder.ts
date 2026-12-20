/**
 * Context builder for AI chat
 * Builds unified message context from database messages
 */
import { match } from 'ts-pattern';
import type { Message } from '../db/messageDTO.js';
import {
    getContextMessage,
    loadAbsorbedInterjectionIds,
    loadWidgetSurfaces,
    toContextMessage,
    type ContextMessage,
    type WidgetSurfaceInfo,
} from '../db/queries/context-queries.js';
import type { MessageFileContents } from '../services/context-media-service.js';
import { findBotReplyBodyMessageIds } from '../db/queries/bot-reply-body-queries.js';
import { listMessageLinksForSources } from '../db/queries/chat-command-queries.js';
import { listReactionsForMessages } from '../db/queries/reaction-queries.js';
import { loadMessageFileBatch, loadMessageFiles } from './context-message-files.js';
import { assembleContextMessages, isSubImage, type ContextNumbering } from './context-assembly.js';
import {
    findPriorReplyVideoIds,
    hasRetainableVideoCandidates,
    omitPriorTurnVideos,
} from './context-video-retention.js';
import { applyVideoPreviewFallback } from './context-video-preview.js';
import {
    extractFirstUrl,
    getLinkPreviewOutcome,
    type LinkPreviewUnavailableReason,
} from '../services/luoxu-preview-service.js';
import {
    getTgMessageLinkPreviewParts,
    planTgMessageLinkPreviews,
    type TgMessageLinkPlan,
} from '../services/tg-message-link-service.js';
import { getBilibiliDanmakuPart } from '../services/bilibili-danmaku-service.js';
import {
    createShareContextBudget,
    expandShareLinksInMessage,
    shareContextExpansionEnabled,
    type ShareContextBudget,
} from '../panel/share/share-context-block.js';
import { ownShareTokenOfUrl } from '../panel/share/share-urls.js';
import { readStoredChatCommand } from './commands/chat-command-parser.js';
import { buildOcrFallbackPart } from '../services/luoxu-ocr-service.js';
import { inlineDocumentParts } from '../ai/document-inline.js';
import { applyModelCapabilities } from '../ai/message-transformer.js';
import { renderFormatLegend } from '../ai/system-prompt/format-legend.js';
import {
    buildRuntimeContext,
    type RuntimeReactionGroup,
} from '../ai/system-prompt/runtime-context.js';
import { isFormatLegendEnabled } from '../config/prompt-disclosure.js';
import { getRepliesInFlight, isBotReplyInFlight, setContextNumbering } from '../state.js';
import { getGlobalDefaultModel, getGlobalKeepVideosInContext } from '../services/chat-settings-service.js';
import { stripPerQueryResultCitations } from '../shared/citation-markers.js';
import { countCodePoints } from '../shared/code-points.js';
import { neutralizeWireFormat } from '../shared/wire-neutralize.js';
import {
    A2UI_SURFACE_PREFIX,
    FORMAT_LEGEND_ORDER,
    LINK_PREVIEW_ERROR_NOTICE,
    LINK_PREVIEW_NONE_NOTICE,
    UNSUPPORTED_MESSAGE_ANNOTATION,
    WIDGET_SENT_ANNOTATION,
    type LegendKey,
} from '../shared/context-markers.js';
import { buildInFlightOwnReplyNote, buildInFlightReplyNote, buildInterruptedOwnReplyNote } from './inflight-reply-note.js';
import { collectContextUsers, type ContextUser } from './context-users.js';
import { buildRuntimeReactionView, reactionParticipantsOf } from './reaction-context-view.js';
import { getModelCapabilities } from '../ai/platform-factory.js';
import { buildCustomEmojiContextPlan } from '../services/custom-emoji-context-service.js';
import { deriveMessageImages } from '../services/model-image/message-images.js';
import { contextImagesOf, type ContextImage } from './context-images.js';
import { dedupeContextMedia, type MediaDedupeInput } from './media-dedupe.js';
import type { ContextIndex, ContextIndexEntry } from './context-index.js';
import type { UnifiedMessage, UnifiedContentPart, ModelCapabilities } from '../ai/types.js';
import { messageKindAnnotationOf, messageKindLegendKeyOf, messageKindMediumLabelOf } from '../db/message-kind.js';

// The side-effect-free half of buildContext, shared with the panel's tree view
export {
    assembleContextMessages,
    type AssembleContextOptions,
    type AssembledContext,
    type ContextNumbering,
} from './context-assembly.js';

/** Sticker kinds as recorded by autoSave when the media was captured */
const STICKER_KINDS = new Set(['sticker', 'video_sticker', 'animated_sticker', 'animated_sticker_still']);
/** Stickers that are short video clips rather than a single still frame */
const ANIMATED_STICKER_KINDS = new Set(['video_sticker', 'animated_sticker']);

/** One-line excerpt caps for the header annotations */
const REPLY_EXCERPT_CHARS = 40;
const QUOTE_EXCERPT_CHARS = 300;

/**
 * Cap on one replayed A2UI surface. A card's source is replayed so a later turn
 * can revise it, not to be re-read whole; bigger surfaces are cut and marked.
 */
const A2UI_SURFACE_MAX_CHARS = 4000;
const A2UI_SURFACE_TRUNCATED_MARK = '…（已截断）';

/** What a reply to an excluded or unknown message reads as */
const UNSEEN_REPLY_TARGET = '[replying to a message you cannot see]';

const isSticker = (part: UnifiedContentPart): boolean =>
    Boolean(part.mediaKind && STICKER_KINDS.has(part.mediaKind));

const isAnimatedSticker = (part: UnifiedContentPart): boolean =>
    Boolean(part.mediaKind && ANIMATED_STICKER_KINDS.has(part.mediaKind));

/**
 * The words a message carries. Rows older than the header change kept the
 * `<<EOF` marker inside their text, so it is stripped before deciding whether
 * a message says anything at all.
 */
const bodyTextOf = (msg: ContextMessage): string =>
    (msg.text ?? '').replace(/<<EOF\s*$/, '').trim();

/**
 * One stored media hint reduced to the short form a reply annotation names.
 * Bot rows carry the short 'sticker', user rows the longer hints (and
 * backfilled rows the recovered-history wording).
 */
const MEDIUM_LABELS: ReadonlyArray<readonly [string, string]> = [
    ['sticker', 'a sticker'],
    ['a sticker', 'a sticker'],
    ['an animated sticker', 'a sticker'],
    ['a picture', 'a picture'],
    ['some pictures', 'some pictures'],
    ['a file: ', 'a file'],
    ['a widget', 'a widget'],
    ['a video note', 'a video note'],
    ['a video', 'a video'],
    ['an animation', 'an animation'],
    ['a voice message', 'a voice message'],
    ['an audio file', 'an audio file'],
];

const mediumLabelOf = (hint: string | null): string | undefined =>
    hint === null
        ? undefined
        : MEDIUM_LABELS.find(([prefix]) => hint === prefix || hint.startsWith(prefix))?.[1];

/**
 * The medium a reply annotation names, if any. A user message is a single
 * Telegram message, so a caption belongs to its photo or file: what the reply
 * answers is still that medium. Our own replies span two messages (text first,
 * attachment second), so only a reply with no words of its own is answered by
 * its medium — naming the sticker there would hide the words.
 */
const replyMediumOf = (msg: ContextMessage): string | undefined => {
    if (msg.fromBotSelf && bodyTextOf(msg)) return undefined;
    // A non-text message (poll, service event, …) answers by its type when it
    // has no media hint that names a medium
    return mediumLabelOf(msg.mediaHint) ?? messageKindMediumLabelOf(msg.messageKind) ?? undefined;
};

/** Audio/visual media kinds present in the parts, for a type-specific nudge */
const audioVisualKinds = (parts: UnifiedContentPart[]): Array<'video' | 'audio'> => {
    const kinds = new Set<'video' | 'audio'>();
    for (const part of parts) {
        if (part.type !== 'media') continue;
        if (part.mimeType?.startsWith('video/')) kinds.add('video');
        if (part.mimeType?.startsWith('audio/')) kinds.add('audio');
    }
    return [...kinds];
};

// Models tend to reply from the surrounding text and skip attached video/audio,
// and to repeat the same description in every following reply.
const buildAudioVisualNudge = (
    kinds: Array<'video' | 'audio'>,
    requireVideoDescription: boolean
): string => {
    const noun = kinds.join(' and ');
    const base = `[system] A ${noun} file is attached to this message and visible to you.`;
    if (!requireVideoDescription || !kinds.includes('video')) return base;
    return `${base} Because videos are only kept in the first turn they enter context, actually watch the video and include a concrete description of its real content in your reply so later turns can rely on it — weave it in naturally when brief, or put longer details that don't fit cleanly into the main reply inside a collapsible <details><summary>...</summary>...</details> block so they don't clutter the message.`;
};

/** Whether a non-sticker video part is a regular video/video_note (not a GIF animation) */
const isRetainedVideoPart = (part: UnifiedContentPart): boolean =>
    part.type === 'media' &&
    Boolean(part.mimeType?.startsWith('video/')) &&
    !isAnimatedSticker(part) &&
    part.mediaKind !== 'animation';

// Sticker clips are tone, not content: describing them is optional, and the
// description must not be repeated in every following reply.
const ANIMATED_STICKER_NUDGE =
    '[system] The attached sticker is a short video clip — play it through to know what it really shows.';

// The pack emoji rides along in the media hint but says little about the artwork.
const STICKER_EMOJI_NUDGE =
    "[system] A sticker's pack emoji is loose metadata often assigned automatically by Telegram and may be unrelated to the actual image/clip.";

/** Whether one content part survives the model's capability filter */
const partVisibleToModel = (
    part: UnifiedContentPart,
    capabilities: ModelCapabilities
): boolean =>
    match(part.type)
        .with('image', () => capabilities.supportsImageInput)
        .with(
            'media',
            () =>
                capabilities.supportsMediaInput ||
                (capabilities.supportsAudioInput === true && Boolean(part.mimeType?.startsWith('audio/')))
        )
        .with('text', () => true)
        .exhaustive();

/** Whether every attached media part survives the model's capability filter */
const mediaVisibleToModel = (
    mediaParts: UnifiedContentPart[],
    capabilities: ModelCapabilities
): boolean =>
    mediaParts.length > 0 &&
    mediaParts.every((part) => partVisibleToModel(part, capabilities));

/**
 * `[system]` nudges for one message's attachments. Computed from the parts the
 * model will actually receive, so a filtered-out attachment never gets a nudge
 * that talks about media the model cannot see.
 */
const buildMediaNudges = (
    visibleParts: UnifiedContentPart[],
    requireVideoDescription = false
): string[] => {
    const nudges: string[] = [];

    // Plain video/audio files; sticker clips get their own softer nudge below.
    // When video retention is off, only regular videos/video_notes (not GIFs) are
    // omitted on later turns and therefore need a description in their first turn.
    const nonStickerParts = visibleParts.filter((part) => !isAnimatedSticker(part));
    const kinds = audioVisualKinds(nonStickerParts);
    if (kinds.length) {
        const needsDescription = requireVideoDescription && nonStickerParts.some(isRetainedVideoPart);
        nudges.push(buildAudioVisualNudge(kinds, needsDescription));
    }

    if (visibleParts.some(isAnimatedSticker)) {
        nudges.push(ANIMATED_STICKER_NUDGE);
    }
    if (visibleParts.some(isSticker)) {
        nudges.push(STICKER_EMOJI_NUDGE);
    }

    return nudges;
};

/** Collapse to a single line and cap by codepoints (avoids breaking emoji) */
const oneLineExcerpt = (text: string, maxChars: number): string => {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    const chars = Array.from(collapsed);
    return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : collapsed;
};

/**
 * Publish `#N → messageId` for the display layer, which turns the `#N` the
 * model writes back into clickable message links. Display-only: the reply that
 * gets persisted keeps the plain numbers.
 *
 * A bot reply is stored under its first message id alone (see session.finalize),
 * but that message is not always the answer: a long-CoT reply leads with the
 * link message that hides the thinking, so its number opens the message the
 * body starts in (see findBotReplyBodyMessageIds).
 */
const publishContextNumbering = async (
    chatId: number,
    userMessageId: number,
    index: ContextNumbering
): Promise<void> => {
    const botReplyIds = [...index.byId.values()]
        .filter((message) => message.fromBotSelf)
        .map((message) => message.messageId);
    // Display-only: a failed read must not fail the reply. Its bot numbers then
    // open the stored reply ids, as they did before the body layout was known.
    let bodyMessageIds = new Map<number, number>();
    try {
        bodyMessageIds = await findBotReplyBodyMessageIds(chatId, botReplyIds);
    } catch (error) {
        console.warn('[context-builder] bot reply link targets failed, keeping the stored ids:', error);
    }
    const messageIdOf = new Map<number, number>();
    for (const [messageId, contextNumber] of index.numberOf) {
        // A bot reply's link target is its first body message; everything else
        // links to the message the number stands for.
        messageIdOf.set(contextNumber, bodyMessageIds.get(messageId) ?? messageId);
    }
    setContextNumbering(chatId, userMessageId, messageIdOf);
};

/**
 * Render `[replying to …]` for one reply target: by context number when the
 * target is in the context, otherwise by a short excerpt of it. An excluded
 * target is never quoted: the model only learns that something it cannot see
 * was answered.
 */
const renderReplyTarget = async (
    chatId: number,
    replyToId: number,
    index: ContextNumbering,
    exclusions: ReadonlySet<number>
): Promise<string> => {
    const target = index.byId.get(replyToId);

    if (target) {
        const targetNumber = index.numberOf.get(replyToId);
        // Telegram lets a user swipe-reply to any message, including a sticker
        // it merely scrolled past: state the medium, infer nothing from it.
        const medium = replyMediumOf(target);
        const mediumNote = medium ? ` (${medium})` : '';
        return target.fromBotSelf
            ? `[replying to your reply #${targetNumber}${mediumNote}]`
            : `[replying to #${targetNumber} ${target.userName}${mediumNote}]`;
    }

    if (exclusions.has(replyToId)) return UNSEEN_REPLY_TARGET;
    const replyMsg = await getContextMessage(chatId, replyToId);
    // A continuation id resolves to its reply's first message, the excluded id
    if (replyMsg && exclusions.has(replyMsg.messageId)) return UNSEEN_REPLY_TARGET;
    if (replyMsg && isSubImage(replyMsg)) {
        return `[replying to one of ${replyMsg.userName}'s attached media]`;
    }
    // Out of the context the words are the only clue: quote them rather than
    // naming the medium the words belong to.
    const replyText = replyMsg ? bodyTextOf(replyMsg) : '';
    if (replyMsg && replyText) {
        return `[replying to ${replyMsg.userName}: "${oneLineExcerpt(replyText, REPLY_EXCERPT_CHARS)}"]`;
    }
    const medium = replyMsg ? replyMediumOf(replyMsg) : undefined;
    if (replyMsg && medium) {
        return `[replying to ${replyMsg.userName}: ${medium}]`;
    }
    return UNSEEN_REPLY_TARGET;
};

/**
 * `/chat <link>` spliced other conversations in without asking for a reply. The
 * linked messages are in the context whenever their conversation came along,
 * so `#N` tells the model which stretch was brought in; a link that could not
 * be followed at build time gets the vague form.
 */
const renderLinkedConversationAnnotation = (
    linkedMessageIds: number[],
    index: ContextNumbering
): string => {
    const numbers = linkedMessageIds
        .map((messageId) => index.numberOf.get(messageId))
        .filter((number): number is number => number !== undefined);
    if (!numbers.length) return '[attached another conversation to the context]';
    return `[attached the conversation around ${numbers.map((number) => `#${number}`).join(', ')} to the context]`;
};

/**
 * Render the annotation of a `/chat` summon, which replaces `[replying to …]`:
 * the reply was only how the user picked a starting point, not something they
 * were answering.
 *
 * When the target sits mid-context, `#N` is the useful part — it tells the model
 * which stretch of the context the user pulled in by hand. When the target *is*
 * the start of the context (`#1`, by far the common case), "the messages after
 * #1" describes the whole context and says nothing, so it collapses to a plain
 * summon.
 */
const renderChatCommandAnnotation = (
    msg: ContextMessage,
    index: ContextNumbering
): string | null => {
    const stored = readStoredChatCommand(msg.chatCommand ?? '');
    if (stored.mode === 'link') {
        return renderLinkedConversationAnnotation(stored.linkedMessageIds, index);
    }

    const targetNumber = msg.replyToId === null ? undefined : index.numberOf.get(msg.replyToId);
    const pulledInPart = targetNumber !== undefined && targetNumber > 1;
    const hasWords = Boolean(msg.text?.trim());

    if (stored.mode === 'add') {
        if (pulledInPart) {
            return `[added the messages after #${targetNumber} to the context]`;
        }
        return hasWords ? null : '[added messages to the context]';
    }

    if (pulledInPart) {
        // Without words of their own the annotation is the whole message, so it
        // has to say what the user wants, not just what they did
        const summons = hasWords ? '' : ', and summons you to reply';
        return `[added the messages after #${targetNumber} to the context${summons}]`;
    }

    // The target starts the context: nothing to point at. A summon with words of
    // its own is then indistinguishable from an ordinary message — say nothing.
    return hasWords ? null : '[summons you to reply based on the current context]';
};

/**
 * Build reply annotations for one message,
 * e.g. `[replying to #2 某某]` and `[quote: "引文"]`.
 */
const buildReplyAnnotations = async (
    msg: ContextMessage,
    index: ContextNumbering,
    exclusions: ReadonlySet<number>
): Promise<string[]> => {
    const annotations: string[] = [];

    if (msg.chatCommand) {
        // A /chat summon describes itself; it is never "replying to" its target
        const annotation = renderChatCommandAnnotation(msg, index);
        if (annotation) annotations.push(annotation);
    } else if (msg.replyToId) {
        annotations.push(await renderReplyTarget(msg.chatId, msg.replyToId, index, exclusions));
    }

    if (msg.quoteText) {
        annotations.push(`[quote: "${oneLineExcerpt(msg.quoteText, QUOTE_EXCERPT_CHARS)}"]`);
    }

    return annotations;
};

/**
 * The square-bracket annotations of a user message's header, in header order:
 * deletion, forward origin, inline bot, reply context, message type
 * (`[service: …]` / `[sent a poll: …]`), attached media, and the content-free
 * fallback.
 *
 * `[deleted]` is only a marker: the message keeps its body, media, previews and
 * reply edges — the model is told that whoever it answers can no longer see
 * the original message, nothing about the content changes.
 */
const headerAnnotationsOf = (
    msg: ContextMessage,
    replyAnnotations: string[],
    mediaVisible: boolean,
    legends?: Set<LegendKey>,
    omittedAfterFirstTurn = false
): string[] => {
    const annotations: string[] = [];
    if (msg.fromBotSelf) {
        // Only reached when a historical bot reply is injected inside a user
        // turn (e.g. `/add <link>` or `/add N` mid-reply interjection).
        annotations.push('[your earlier reply]');
    }
    if (msg.deletedAt) {
        annotations.push('[deleted]');
    }
    if (msg.forwardOrigin) {
        annotations.push(`[forwarded from ${msg.forwardOrigin}]`);
    }
    if (msg.viaBot) {
        annotations.push(`[via inline bot ${msg.viaBot}]`);
    }
    annotations.push(...replyAnnotations);
    // The Telegram type of a message that carries no text of its own: a group
    // event ([service: …]) or content the model cannot read as text (a poll,
    // a dice roll, a contact card, …). Never in the body: the body means what
    // the user wrote.
    const kindAnnotation = messageKindAnnotationOf(msg.messageKind, msg.messageDetail);
    if (kindAnnotation !== null) {
        annotations.push(kindAnnotation);
        const legendKey = messageKindLegendKeyOf(msg.messageKind);
        if (legendKey !== null) legends?.add(legendKey);
    }
    if (msg.mediaHint) {
        // A `/chat r` video or a video omitted after its first turn is here for
        // its words only; a failure hint already says "you cannot see it" and
        // must not collect a second suffix
        const hint =
            msg.mediaOmitted && !msg.mediaHint.includes('you cannot see it')
                ? omittedAfterFirstTurn
                    ? `${msg.mediaHint} — omitted in later turns, rely on earlier replies`
                    : `${msg.mediaHint} — not included in this context, you cannot see it`
                : msg.mediaHint;
        // failure / omission hints already explain invisibility — don't double up
        const invisible =
            !mediaVisible &&
            !hint.includes('you cannot see it') &&
            !omittedAfterFirstTurn;
        annotations.push(`[sent ${hint}${invisible ? ' — not visible to you' : ''}]`);
    }
    // Every user message says something about itself. A header with no body, no
    // attachment and no /chat annotation is either a row stored before the kind
    // column existed or a type this build cannot read; Telegram never sends a
    // content-free message, so the fallback cannot swallow real content.
    if (
        !msg.fromBotSelf &&
        kindAnnotation === null &&
        !msg.chatCommand &&
        !msg.mediaHint &&
        !msg.file &&
        !msg.fileUniqueId &&
        bodyTextOf(msg) === ''
    ) {
        annotations.push(UNSUPPORTED_MESSAGE_ANNOTATION);
        legends?.add('unsupported');
    }
    return annotations;
};

/**
 * Render the model-facing header: `#N 用户名 [annotation…]`, without the colon.
 * All metadata (context number, forward origin, reply context, attached media)
 * becomes a prefix / square-bracket annotations after the name. The colon is
 * added by renderUserTextParts, and only when there is a body to follow it.
 */
const renderMessageHeader = (
    msg: ContextMessage,
    contextNumber: number | undefined,
    replyAnnotations: string[],
    mediaVisible: boolean,
    legends?: Set<LegendKey>,
    omittedAfterFirstTurn = false
): string => {
    const annotations = headerAnnotationsOf(
        msg,
        replyAnnotations,
        mediaVisible,
        legends,
        omittedAfterFirstTurn
    );
    const numberPrefix = contextNumber === undefined ? '' : `#${contextNumber} `;
    return `${numberPrefix}${msg.userName}${annotations.length ? ' ' + annotations.join(' ') : ''}`;
};

/**
 * The header annotations of one user message as the model reads them in the
 * given context, for the panel's tree view. Media are taken as visible: the
 * tree is not built for one model and never loads media bytes.
 */
export const describeMessageAnnotations = async (
    msg: ContextMessage,
    context: { numbering: ContextNumbering; exclusions: ReadonlySet<number> }
): Promise<string[]> =>
    headerAnnotationsOf(msg, await buildReplyAnnotations(msg, context.numbering, context.exclusions), true);

/**
 * Assemble the text parts of one user message around its media.
 *
 * A message's own media parts (its picture, video, file or custom-emoji atlas)
 * belong *inside* its block: an image part left between the previous message's
 * `<<EOF` and this message's `#N 用户名` header reads as the previous message's
 * attachment, so the model asks for the picture of the wrong message and is
 * told that message has none (harness issue #10, 2026-11-13). The header and
 * body therefore open the block, the media follow as their own parts, and the
 * `<<EOF` terminator closes it after them.
 *
 * A message whose media the model cannot see keeps one text part, exactly as
 * before, so a text-only model's wire format does not change.
 *
 * The colon appears only when a body follows it, so a message that carries no
 * text of its own (a sticker, or a `/chat` summon whose annotation *is* its
 * content) reads as a complete line instead of trailing off after `用户名: `.
 * Stored text from before 2026-07-17 could carry its own `<<EOF`; messages are
 * kept for a week, so no such row can reach a context now — the branch is
 * defensive and keeps the body verbatim, with its media after it.
 */
const renderUserTextParts = (
    header: string,
    text: string | null,
    mediaParts: readonly UnifiedContentPart[]
): UnifiedContentPart[] => {
    // Whitespace-only is empty: rows stored before this change kept a single
    // space as the body of a `/chat` that carried no words of its own
    const content = text?.trim() ? text : '';
    if (content.includes('<<EOF')) {
        return [{ type: 'text', text: `${header}: ${content}` }, ...mediaParts];
    }
    const body = content ? `${header}: ${content}` : header;
    if (mediaParts.length === 0) {
        return [{ type: 'text', text: `${body}\n<<EOF\n` }];
    }
    return [{ type: 'text', text: body }, ...mediaParts, { type: 'text', text: '\n<<EOF\n' }];
};

/**
 * A stored reply of ours can leak the wire format (`[replying to #2 某某]` or
 * `[#7]` on the first line). Replayed as an example it teaches the model to
 * emit it again — the one thing the format section forbids outright — so those
 * leading lines are stripped whenever our own turn is rebuilt. Raw
 * PerQueryResult citation markers from replies stored before the outbound
 * cleanup are dropped for the same reason: the model would copy the shape.
 */
const LEAKED_WIRE_FORMAT_LINE = /^[ \t]*(?:\[replying to[^\]\n]*\]|\[#\d+\])[ \t]*\n?/;

export const stripLeakedWireFormat = (text: string): string => {
    let cleaned = text;
    while (LEAKED_WIRE_FORMAT_LINE.test(cleaned)) {
        cleaned = cleaned.replace(LEAKED_WIRE_FORMAT_LINE, '');
    }
    return stripPerQueryResultCitations(cleaned.replace(/^\n+/, ''));
};

/**
 * One assembled turn plus the pictures the model sees in it, in reading order:
 * the message's own attachments first, then the media of its link previews.
 * Tools resolve `#N` image references against this list.
 */
interface BuiltTurn {
    readonly message: UnifiedMessage;
    readonly images: ContextImage[];
}

/**
 * What an assistant turn with no text says.
 *
 * Two different situations reach this point, and the model must be able to tell
 * them apart: a reply that is still streaming (a stored row exists, its text is
 * written at finalize) and one that ended without any text at all. Calling
 * either of them lost made the model believe its own answer had been corrupted.
 */
const missingAssistantText = (
    msg: ContextMessage,
    contextNumber: number | undefined,
    legends: Set<LegendKey>
): string => {
    if (contextNumber === undefined) return '[system] message lost';
    legends.add('in-flight');
    return isBotReplyInFlight(msg.chatId, msg.messageId)
        ? buildInFlightOwnReplyNote(contextNumber)
        : buildInterruptedOwnReplyNote(contextNumber);
};

/**
 * Minified JSON of a stored surface. send_widget accepts either a JSON string
 * or an object, so both shapes reach the database; a string is normalized
 * through JSON.parse so the replay never shows escaped quotes.
 */
const surfaceJsonOf = (surface: unknown): string | null => {
    if (typeof surface === 'string') {
        const trimmed = surface.trim();
        if (!trimmed) return null;
        try {
            return JSON.stringify(JSON.parse(trimmed)) ?? null;
        } catch {
            return trimmed;
        }
    }
    try {
        return JSON.stringify(surface) ?? null;
    } catch {
        return null;
    }
};

/**
 * The `[a2ui surface] …` line replayed right after `[sent a widget]`: the A2UI
 * source the card was built from, so a later turn can revise or reuse it.
 * HTML mode replays no source (size, and the HTML is not worth re-reading).
 */
export const renderA2uiSurfaceNote = (widget: WidgetSurfaceInfo | undefined): string => {
    if (
        widget === undefined ||
        widget.mode !== 'a2ui' ||
        widget.surface === undefined ||
        widget.surface === null
    ) {
        return '';
    }
    const json = surfaceJsonOf(widget.surface);
    if (json === null) return '';
    const chars = Array.from(json);
    const body =
        chars.length > A2UI_SURFACE_MAX_CHARS
            ? `${chars.slice(0, A2UI_SURFACE_MAX_CHARS).join('')}${A2UI_SURFACE_TRUNCATED_MARK}`
            : json;
    return `${A2UI_SURFACE_PREFIX}${body}\n`;
};

/**
 * Render a one-line note on a historical assistant turn when it absorbed
 * mid-reply interjections during generation. Maps stored message IDs to this
 * context's `#N` numbers so the model sees that those messages (which may
 * appear later in message-ID order) were already visible when the reply was
 * written.
 */
export const renderAbsorbedInterjectionsNote = (
    absorbedIds: readonly number[] | undefined,
    index: ContextNumbering,
    contextNumber: number | undefined
): string => {
    if (absorbedIds === undefined || absorbedIds.length === 0) return '';
    const numbers = [
        ...new Set(
            absorbedIds
                .map((id) => index.numberOf.get(id))
                .filter((num): num is number => num !== undefined)
        ),
    ].sort((left, right) => left - right);
    if (numbers.length === 0) return '';

    const list = numbers.map((num) => `#${num}`).join('、');
    const allAfter =
        contextNumber === undefined || numbers.every((num) => num > contextNumber);
    return allAfter
        ? `[system] 生成这条回复期间已收到后续插话 ${list}（虽按消息顺序排在后面，但生成这条回复时已看到）。\n`
        : `[system] 生成这条回复期间已收到插话 ${list}（生成这条回复时已看到）。\n`;
};

/**
 * Build the text turn of one of the bot's own messages: `[#N]`, the fact lines
 * about what the reply carried, and its body. The reply's attachment bytes are
 * never part of this turn — see buildAssistantAttachmentTurn for why.
 *
 * The context number is prefixed as `[#5]` on its own line — deliberately a
 * different shape from the `#5 用户名:` header of user messages, so the model is
 * less tempted to imitate it (the system prompt also forbids it outright).
 */
const buildAssistantTextTurn = (
    msg: ContextMessage,
    inputs: TurnInputs,
    carriesAttachments: boolean
): BuiltTurn => {
    // Parse modelParts if available
    const modelParts = (() => {
        try {
            return msg.modelParts
                ? JSON.parse(JSON.stringify(msg.modelParts))
                : undefined;
        } catch {
            return undefined;
        }
    })();

    const contextNumber = inputs.index.numberOf.get(msg.messageId);
    // A deleted reply keeps its body and attachments; only the mark is added
    const deletionMark = msg.deletedAt ? ' [deleted]' : '';
    const numberLabel = contextNumber === undefined ? '' : `[#${contextNumber}]${deletionMark}\n`;
    // The file message itself, named (the bytes are not replayed)
    const fileNote = msg.mediaHint?.startsWith('a file: ') ? `[sent ${msg.mediaHint}]\n` : '';
    // A card's HTML is never replayed either. What the model reads back is the
    // rendered PNG (the row's file, replayed by the attachment turn), the
    // caption (stored as text), this fact line and, for A2UI mode, the source
    // surface it was built from.
    const widgetNote = msg.mediaHint?.startsWith('a widget') ? `${WIDGET_SENT_ANNOTATION}\n` : '';
    const surfaceNote = widgetNote
        ? renderA2uiSurfaceNote(inputs.widgetSurfaces.get(msg.messageId))
        : '';
    if (widgetNote) {
        inputs.legends.add('widget');
    }
    const interjectionNote = renderAbsorbedInterjectionsNote(
        inputs.absorbedInterjections.get(msg.messageId),
        inputs.index,
        contextNumber
    );

    const parts: UnifiedContentPart[] = [];

    // An attachment-only reply still needs the label, so the model can refer to it
    const body =
        stripLeakedWireFormat(msg.text ?? '') ||
        (carriesAttachments || fileNote || widgetNote ? '' : missingAssistantText(msg, contextNumber, inputs.legends));
    if (numberLabel || fileNote || widgetNote || interjectionNote || body) {
        parts.push({
            type: 'text',
            text: `${numberLabel}${fileNote}${widgetNote}${surfaceNote}${interjectionNote}${body}`,
        });
    }

    return {
        message: {
            role: 'assistant',
            content: parts,
            modelParts: modelParts && Array.isArray(modelParts) ? modelParts : undefined,
        },
        images: [],
    };
};

/**
 * The pictures' captions as one short line: the model wrote them in the reply,
 * so it must be able to tell which picture carried which words (`#N 的第 k 张图`).
 * Only pictures that kept a caption are named; no captions means no line.
 */
const captionNoteOf = (captions: readonly (string | undefined)[]): string => {
    const named = captions.flatMap((caption, index) => {
        const text = caption?.trim().replace(/\s+/g, ' ');
        return text === undefined || text === '' ? [] : [`第 ${index + 1} 张「${text}」`];
    });
    return named.length === 0 ? '' : `\n[system] 图注：${named.join('；')}`;
};

/**
 * The reply's attachment bytes, replayed in their own **user-role** turn.
 *
 * Pictures must not ride an assistant turn: Gemini reads assistant inlineData as
 * images the model itself produced, and a model without an image-output channel
 * answers such a context by continuing that format — on 2026-11-11
 * gemini-4-carbon turned eleven replies into nothing but `<end_of_image>`
 * control tokens because the reply it was following had a sticker replayed on
 * the assistant side. The bytes are the same either way; only the role changes,
 * and a user turn is where Gemini accepts input media.
 */
const buildAssistantAttachmentTurn = (
    msg: ContextMessage,
    contents: MessageFileContents,
    messageLinkParts: UnifiedContentPart[],
    inputs: TurnInputs
): BuiltTurn => {
    const contextNumber = inputs.index.numberOf.get(msg.messageId);
    const hasAttachments = contents.parts.length > 0;
    const hasMessageLinks = messageLinkParts.length > 0;
    const note = hasAttachments && hasMessageLinks
        ? contextNumber === undefined
            ? '[system] 以下是你在对话中发出的附件与引用的消息链接预览。'
            : `[system] 以下是你在 #${contextNumber} 那条回复里发出的附件与引用的消息链接预览。`
        : hasMessageLinks
          ? contextNumber === undefined
              ? '[system] 以下是你在对话中引用的消息链接预览。'
              : `[system] 以下是你在 #${contextNumber} 那条回复中引用的消息链接预览。`
          : contextNumber === undefined
            ? '[system] 以下是你在对话中发出的附件。'
            : `[system] 以下是你在 #${contextNumber} 那条回复里发出的附件。`;
    const captions = hasAttachments ? captionNoteOf(contents.captions) : '';
    const visibleLinkParts = messageLinkParts.filter((part) =>
        partVisibleToModel(part, inputs.capabilities)
    );
    const linkNudges: UnifiedContentPart[] = buildMediaNudges(
        visibleLinkParts,
        inputs.requireVideoDescription === true
    ).map((nudge) => ({ type: 'text', text: nudge }));
    return {
        message: {
            role: 'user',
            content: [
                { type: 'text', text: `${note}${captions}` },
                ...contents.parts,
                ...messageLinkParts,
                ...linkNudges,
            ],
        },
        // Both attachments and linked-message pictures stay this message's for tools (#N 的第 k 张图)
        images: [
            ...contextImagesOf(contents.parts, 'attachment'),
            ...contextImagesOf(messageLinkParts, 'messageLink'),
        ],
    };
};

/** What one turn is built from besides the message and its files */
interface TurnInputs {
    capabilities: ModelCapabilities;
    index: ContextNumbering;
    /** The chat's excluded messages: never quoted as reply targets */
    exclusions: ReadonlySet<number>;
    customEmojiAnnotation?: string;
    customEmojiAtlasParts: UnifiedContentPart[];
    answeredElsewhereNumber?: number;
    /** Optional per-message [system] note for an active mid-reply interjection */
    activeInterjectionNote?: string;
    messageLinkPlan?: TgMessageLinkPlan;
    /**
     * Link previews already injected in this context, by content identity →
     * the `#N` that carries them. Shared across the messages of one build so a
     * preview repeated by several messages is paid for once.
     */
    seenLinkPreviews: Map<string, number>;
    /**
     * Own share links (`/s/<token>`) expanded in this build, when the feature is
     * on; undefined turns both the expansion and the preview suppression off.
     */
    shareExpansion?: ShareContextBudget;
    /** The widget each bot message of the context carried, by message id */
    widgetSurfaces: ReadonlyMap<number, WidgetSurfaceInfo>;
    /** Mid-reply interjection message IDs each bot message absorbed, by message id */
    absorbedInterjections: ReadonlyMap<number, readonly number[]>;
    chatTitle: string | null;
    /** Panel model view: previews come from caches only, never the network */
    dryRun: boolean;
    /** Server-generated marker families actually emitted in this context */
    legends: Set<LegendKey>;
    /** True when global video retention is off: first-turn videos must be described */
    requireVideoDescription?: boolean;
    /** Video message ids omitted because an earlier completed bot reply already saw them */
    priorTurnOmittedVideoIds?: ReadonlySet<number>;
}

/**
 * One-line [system] note for a link whose preview is unavailable. Only the two
 * definite outcomes get one: 'none' (Telegram has no preview) and 'error' (the
 * fetch failed); 'unknown' (not triggered, t.me link) and 'disabled' would
 * only be noise.
 */
const linkPreviewStatusNoticeOf = (reason: LinkPreviewUnavailableReason): string | null =>
    match(reason)
        .with('none', () => LINK_PREVIEW_NONE_NOTICE)
        .with('error', () => LINK_PREVIEW_ERROR_NOTICE)
        .with('unknown', 'disabled', () => null)
        .exhaustive();

/**
 * Build the user turn: the message's media inside its block (header → media →
 * terminator), then its link previews, capability-aware media nudges and the
 * remaining system annotations.
 */
const buildUserMessage = async (
    msg: ContextMessage,
    fileContents: UnifiedContentPart[],
    inputs: TurnInputs
): Promise<BuiltTurn> => {
    const {
        capabilities,
        index,
        customEmojiAnnotation,
        customEmojiAtlasParts,
        answeredElsewhereNumber,
        activeInterjectionNote,
        messageLinkPlan,
        seenLinkPreviews,
        chatTitle,
    } = inputs;
    const replyAnnotations = await buildReplyAnnotations(msg, index, inputs.exclusions);
    const previewFallback = await applyVideoPreviewFallback(
        msg,
        fileContents,
        capabilities,
        inputs.dryRun
    );
    const effectiveFileContents = await inlineDocumentParts(previewFallback.parts);
    const mediaVisible = mediaVisibleToModel(effectiveFileContents, capabilities);

    const header = renderMessageHeader(
        msg,
        index.numberOf.get(msg.messageId),
        replyAnnotations,
        mediaVisible,
        inputs.legends,
        inputs.priorTurnOmittedVideoIds?.has(msg.messageId) === true
    );

    // Every part that carries bytes the model looks at (the message's own
    // attachments and its custom-emoji atlas) belongs inside the message block.
    // Parts this model cannot see are filtered downstream, so they stay out of
    // the block: moving a note that will never be shown next to the media would
    // only split the text for nothing.
    const attachedMedia: UnifiedContentPart[] = [...effectiveFileContents, ...customEmojiAtlasParts];
    // A text part among the file contents is a system note (an expired media
    // file), not media: it keeps to the metadata after the block instead of
    // splitting the message text.
    const carriedMedia = attachedMedia.filter((part) => part.type !== 'text');
    const mediaNotes = attachedMedia.filter((part) => part.type === 'text');
    const receivesMedia = carriedMedia.some((part) => partVisibleToModel(part, capabilities));
    const parts: UnifiedContentPart[] = renderUserTextParts(
        header,
        msg.text,
        receivesMedia ? carriedMedia : []
    );
    if (!receivesMedia) {
        parts.push(...carriedMedia);
    }
    parts.push(...mediaNotes);
    if (customEmojiAnnotation) {
        parts.push({ type: 'text', text: customEmojiAnnotation });
    }

    // Images the model can't see are dropped downstream, so their recognized
    // text is all it will ever get about them.
    if (msg.ocrText && !mediaVisible) {
        parts.push({ type: 'text', text: buildOcrFallbackPart(msg.ocrText) });
    }

    // Own share links: the server reads the shared conversation itself, so the
    // model sees its content instead of the preview card's one-line summary.
    // The budget is the build's (one share expands once), and reading is local.
    const shareExpansion =
        inputs.shareExpansion === undefined
            ? undefined
            : await expandShareLinksInMessage(
                  msg.text ?? '',
                  index.numberOf.get(msg.messageId) ?? 0,
                  inputs.shareExpansion
              );
    // When the message's own share link did expand, its luoxu preview would
    // only repeat a link card next to the content: keep the preview's pictures,
    // drop its text (design §4.1.6). A link that failed to expand keeps the
    // preview exactly as before.
    const firstUrl = extractFirstUrl(msg.text);
    const firstOwnShare = firstUrl === null ? null : ownShareTokenOfUrl(firstUrl);
    const firstShareExpanded =
        firstOwnShare !== null &&
        shareExpansion !== undefined &&
        shareExpansion.expandedTokens.includes(firstOwnShare.token);

    // Link preview (text + media) for the first URL, served from the
    // URL-addressed cache filled by autoSave via luoxu. The same preview
    // content reached through several messages (a link re-posted, or the
    // group's x.com → fxtwitter conversion pulled in beside the original) is
    // injected once: the first occurrence keeps the block, later ones get one
    // pointer line, and their preview media never reaches the context a second
    // time.
    let previewParts: UnifiedContentPart[] = [];
    // The panel's dry run reads caches only: no live IV recheck, no cache write
    const previewOutcome = await getLinkPreviewOutcome(msg.text, {
        includeOcrFallback: !capabilities.supportsImageInput,
        includeMediaStatus: true,
        refreshIncompleteIv: !inputs.dryRun,
    });
    if (previewOutcome.kind === 'ready') {
        const linkPreview = previewOutcome.content;
        const keptAt = seenLinkPreviews.get(linkPreview.identity);
        if (keptAt !== undefined) {
            // An expanded share already reports its own duplicate; a second
            // pointer line would say the same thing twice.
            if (!firstShareExpanded) {
                parts.push({
                    type: 'text',
                    text: `[system] 链接预览与 #${keptAt} 相同，不再重复。`,
                });
            }
        } else {
            const contextNumber = index.numberOf.get(msg.messageId);
            if (contextNumber !== undefined) {
                seenLinkPreviews.set(linkPreview.identity, contextNumber);
            }
            // Keep the preview's pictures: they are what the message came with,
            // not a copy of the share's text block.
            previewParts = firstShareExpanded
                ? linkPreview.parts.filter((part) => part.type !== 'text')
                : linkPreview.parts;
            parts.push(...previewParts);
        }
    } else {
        // The model must know whether Telegram has no preview or the fetch
        // failed, instead of guessing from the bare URL (harness issue #12).
        // An expanded share already carries the content, so its preview status
        // would only be a stale line about the card (design §4.1.6).
        const notice = firstShareExpanded ? null : linkPreviewStatusNoticeOf(previewOutcome.reason);
        if (notice !== null) {
            parts.push({ type: 'text', text: notice });
            inputs.legends.add('link-preview-status');
        }
    }

    // The expanded share content follows the preview card of the same message
    if (shareExpansion !== undefined && shareExpansion.text !== null) {
        parts.push({ type: 'text', text: shareExpansion.text });
        inputs.legends.add('share-link');
    }

    // t.me message links: the linked message (+ the one it replies to) and its
    // media, read from the snapshot cache or our own database.
    const messageLinkParts = await inlineDocumentParts(
        await getTgMessageLinkPreviewParts(
            msg.chatId,
            messageLinkPlan,
            index.numberOf,
            { chatTitle }
        )
    );
    if (messageLinkParts.length > 0) {
        inputs.legends.add('tg-message-link');
    }
    parts.push(...messageLinkParts);

    // Viewer danmaku for a bilibili video shared through @bilifeedbot.
    const danmakuPart = await getBilibiliDanmakuPart(msg, { offline: inputs.dryRun });
    if (danmakuPart) {
        parts.push(danmakuPart);
    }

    // Nudges about the attachments the model can really see (watch/listen,
    // sticker emoji, sticker clips).
    const visibleParts = [...effectiveFileContents, ...previewParts, ...messageLinkParts].filter((part) =>
        partVisibleToModel(part, capabilities)
    );
    for (const nudge of buildMediaNudges(visibleParts, inputs.requireVideoDescription === true)) {
        parts.push({ type: 'text', text: nudge });
    }
    for (const note of previewFallback.notes) {
        parts.push({ type: 'text', text: note });
    }

    // Another session is generating the reply this message asks for
    if (answeredElsewhereNumber !== undefined) {
        parts.push({ type: 'text', text: buildInFlightReplyNote(answeredElsewhereNumber) });
        inputs.legends.add('in-flight');
    } else if (activeInterjectionNote !== undefined) {
        parts.push({ type: 'text', text: activeInterjectionNote });
    }

    return {
        message: {
            role: 'user',
            content: parts,
        },
        // In the same order the parts appear: attachments, then the two preview kinds.
        // The custom emoji atlas stays out on purpose — it is a contact sheet of
        // emoji the system added, not a picture the conversation is about.
        images: [
            ...contextImagesOf(fileContents, 'attachment'),
            ...contextImagesOf(previewParts, 'linkPreview'),
            ...contextImagesOf(messageLinkParts, 'messageLink'),
        ],
    };
};

/**
 * Build context from a single message
 */
const buildMessageContent = async (
    msg: ContextMessage,
    contents: MessageFileContents,
    inputs: TurnInputs
): Promise<BuiltTurn[]> => {
    if (!msg.fromBotSelf) return [await buildUserMessage(msg, contents.parts, inputs)];
    const messageLinkParts = await inlineDocumentParts(
        await getTgMessageLinkPreviewParts(
            msg.chatId,
            inputs.messageLinkPlan,
            inputs.index.numberOf,
            { chatTitle: inputs.chatTitle }
        )
    );
    if (messageLinkParts.length > 0) {
        inputs.legends.add('tg-message-link');
    }
    const inlinedContents: MessageFileContents = {
        ...contents,
        parts: await inlineDocumentParts(contents.parts),
    };
    const textTurn = buildAssistantTextTurn(msg, inputs, inlinedContents.parts.length > 0);
    if (inlinedContents.parts.length === 0 && messageLinkParts.length === 0) return [textTurn];
    const carrierTurn = buildAssistantAttachmentTurn(msg, inlinedContents, messageLinkParts, inputs);
    // A reply that carried nothing but attachments has no text turn to keep
    return textTurn.message.content.length === 0 ? [carrierTurn] : [textTurn, carrierTurn];
};

/**
 * Options for building context
 */
export interface BuildContextOptions {
    /** Model capabilities for filtering */
    capabilities?: ModelCapabilities;
    /** Model id rendered into the runtime block (defaults to the global default model) */
    model?: string;
    /** Title of the chat this reply happens in (runtime block); null for private chats */
    chatTitle?: string | null;
    /**
     * The chat's prompt addendum, from the caller's settings snapshot (never
     * read here: the context may be built minutes after the reply started).
     * Closes the runtime block; left out for models whose chat system prompt
     * is replaced, where it would read as part of the image description.
     */
    chatAddendum?: string | null;
    /** Message IDs to exclude from context (e.g., current bot response when retrying) */
    excludeMessageIds?: number[];
    /**
     * The panel's model view: build exactly what a retry would send, without
     * any side effect. The tree is read without luoxu backfill, the `#N`
     * numbering is not published (it would overwrite a running reply's), and
     * previews come from caches and snapshots only — never the network.
     * Media are still read as usual (that renews their cache entries).
     */
    dryRun?: boolean;
    /**
     * Text the trigger turn is built from instead of the stored message text.
     * `/jb` uses it: the command line (policy/model options) must not reach the
     * model, only the prompt that followed it.
     */
    triggerText?: string;
    /** The reply's stop signal: abandons the model-image derivatives of this build */
    signal?: AbortSignal;
    /** Override global `keepVideosInContext` setting (defaults to getGlobalKeepVideosInContext()) */
    keepVideosInContext?: boolean;
}

/**
 * The turns as the model receives them: every picture gets its bounded
 * model-facing derivative beside the original (design 2026-1213-0215). A dry
 * run (the panel) never asks the sidecar.
 */
const withModelImages = async (
    messages: UnifiedMessage[],
    dryRun: boolean,
    signal: AbortSignal | undefined
): Promise<UnifiedMessage[]> =>
    dryRun
        ? messages
        : deriveMessageImages(messages, { label: 'context', ...(signal === undefined ? {} : { signal }) });

/** Distinguish the options object from a bare ModelCapabilities argument. */
const isBuildContextOptions = (
    value: BuildContextOptions | ModelCapabilities | undefined
): value is BuildContextOptions =>
    typeof value === 'object' &&
    value !== null &&
    ('capabilities' in value ||
        'excludeMessageIds' in value ||
        'model' in value ||
        'chatTitle' in value ||
        'chatAddendum' in value ||
        'dryRun' in value);

/** Assembled context: the model-facing turns plus the user roster they involve */
export interface BuiltContext {
    messages: UnifiedMessage[];
    /** Authors and mentioned users, for the system prompt's roster section */
    contextUsers: ContextUser[];
    /** `#N` → message, for tools that take context numbers */
    contextIndex: ContextIndex;
    /** Backing mutable map shared with contextIndex so mid-reply interjections can append #N+1 */
    mutableContextIndex: Map<number, ContextIndexEntry>;
    /** Context numbering snapshot (`#N` ↔ messageId) for incremental interjection numbering */
    contextNumbering: ContextNumbering;
    /** Message IDs already included in this context build (for interjection dedupe) */
    includedMessageIds: Set<number>;
    /**
     * Index of the trigger message in the final `messages` array. A volatile
     * block (the workspace manifest) is appended there after the tool snapshot
     * is known; the index is computed after capability merging, because
     * `requiresMessageMerge` platforms (deepseek-reasoner) shorten the array.
     */
    triggerTurnIndex: number;
    /**
     * Reply-tree roots represented in this context, the trigger's conversation
     * first: the workspace tools address one of these.
     */
    conversationRootIds: number[];
    /**
     * Character count (code points) of the conditional format legend block
     * injected into the runtime block; 0 when no legend was triggered or off.
     */
    legendChars: number;
    /**
     * Legend entries the runtime block carries, in legend order; empty when no
     * marker was emitted or PROMPT_FORMAT_LEGEND=0. Mid-reply interjections
     * start from these and announce only what they add.
     */
    legendKeys: readonly LegendKey[];
}

/**
 * The legend entries a context announces for the marker families it emitted,
 * in legend order. None when the legends are off: the static head then carries
 * the full format section.
 */
const announcedLegendKeysOf = (legends: ReadonlySet<LegendKey>): LegendKey[] =>
    isFormatLegendEnabled() ? FORMAT_LEGEND_ORDER.filter((key) => legends.has(key)) : [];

const legendCharsOf = (legendKeys: readonly LegendKey[]): number => {
    const renderedLegend = legendKeys.length > 0 ? renderFormatLegend(legendKeys) : null;
    return renderedLegend === null ? 0 : countCodePoints(renderedLegend);
};

/** The numbering as tools see it: keyed by `#N`, with each message's pictures */
const buildToolContextIndex = (
    numbering: ContextNumbering,
    imagesByMessageId: ReadonlyMap<number, readonly ContextImage[]>
): Map<number, ContextIndexEntry> => {
    const contextIndex = new Map<number, ContextIndexEntry>();
    for (const [messageId, number] of numbering.numberOf) {
        const images = imagesByMessageId.get(messageId) ?? [];
        const message = numbering.byId.get(messageId);
        contextIndex.set(number, {
            number,
            messageId,
            fromBot: message?.fromBotSelf ?? false,
            // The author is what `avatar='#N'` means
            authorUserId: message?.userId ?? null,
            ...(message === undefined ? {} : { authorName: message.userName }),
            images,
            imageCount: images.length,
        });
    }
    return contextIndex;
};

/**
 * Messages in this context whose reply is already being generated by another
 * session, mapped to the `#N` that context gave them. Only messages that really
 * are in the context qualify — a reply running somewhere else in the chat is
 * none of this reply's business. The current message is skipped: its own reply
 * is the one being built.
 */
const findRepliesInFlightElsewhere = (
    chatId: number,
    currentMessageId: number,
    index: ContextNumbering
): Map<number, number> => {
    const answeredElsewhere = new Map<number, number>();

    for (const messageId of getRepliesInFlight(chatId)) {
        if (messageId === currentMessageId) continue;
        const contextNumber = index.numberOf.get(messageId);
        if (contextNumber !== undefined) {
            answeredElsewhere.set(messageId, contextNumber);
        }
    }

    return answeredElsewhere;
};

/**
 * Index of the message carrying the runtime block, on the final (capability-
 * filtered, possibly merged) message array. The block is a text part with an
 * exact, unique string, so locating it is cheaper and safer than tracking the
 * pre-merge index. Falls back to the last message.
 */
const findTriggerTurnIndex = (messages: readonly UnifiedMessage[], runtimeText: string): number => {
    if (messages.length === 0) return 0;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const content = messages[index]?.content ?? [];
        if (content.some((part) => part.type === 'text' && part.text === runtimeText)) return index;
    }
    return messages.length - 1;
};

/**
 * Build complete chat context from a message
 * This is the main entry point for building AI request context
 */
export const buildContext = async (
    msg: Message,
    options?: BuildContextOptions | ModelCapabilities
): Promise<BuiltContext> => {
    const { chatId, messageId } = msg;

    // Handle both old signature (capabilities) and new signature (options)
    const opts: BuildContextOptions = isBuildContextOptions(options)
        ? options
        : { capabilities: options };

    // Get capabilities for current model if not provided
    const model = opts.model ?? getGlobalDefaultModel();
    const modelCapabilities = opts.capabilities ?? getModelCapabilities(model);
    const dryRun = opts.dryRun === true;

    // The reply tree, the current message closing it, and the replied-to
    // messages the tree misses. Resolved fresh here (not reused from a caller
    // snapshot) so any media that finished downloading during an upstream wait
    // is reflected — fileUniqueId is read up to date.
    const triggerMessage = toContextMessage(msg);
    const assembled = await assembleContextMessages(chatId, messageId, {
        trigger: opts.triggerText === undefined ? triggerMessage : { ...triggerMessage, text: opts.triggerText },
        excludeMessageIds: opts.excludeMessageIds ?? [],
        recover: !dryRun,
    });
    const contextMessages = assembled.messages;
    const index = assembled.numbering;
    // Newest-first budget (user messages prioritized over bot replies): keeps
    // the current exchange covered when a long history carries many pasted links.
    const messageLinkPlan = planTgMessageLinkPreviews(
        chatId,
        contextMessages.map((contextMessage) => ({
            messageId: contextMessage.messageId,
            text: contextMessage.text,
            fromBotSelf: contextMessage.fromBotSelf,
        }))
    );
    if (!dryRun) await publishContextNumbering(chatId, messageId, index);
    const repliesInFlightElsewhere = findRepliesInFlightElsewhere(chatId, messageId, index);

    // One read per source for the whole context. The reaction rows also decide
    // who joins the roster, so the users are collected after this batch (one
    // short serial query, see collectContextUsers).
    const keepVideosInContext = opts.keepVideosInContext ?? getGlobalKeepVideosInContext();
    const contextMessageIds = contextMessages.map((contextMessage) => contextMessage.messageId);
    const botReplyIds = contextMessages
        .filter((contextMessage) => contextMessage.fromBotSelf)
        .map((contextMessage) => contextMessage.messageId);
    const checkVideoRetention = !keepVideosInContext && hasRetainableVideoCandidates(contextMessages);
    const [
        storedReactions,
        customEmojiPlan,
        widgetSurfaces,
        absorbedInterjections,
        retentionLinks,
    ] = await Promise.all([
        // Reactions of the messages this context really renders; excluded
        // messages are not in contextMessages and their reactions stay hidden.
        listReactionsForMessages(chatId, contextMessageIds),
        buildCustomEmojiContextPlan(chatId, contextMessageIds, modelCapabilities.supportsImageInput),
        // Only the cards in this context are read; their rendered PNG needs no
        // query (it is the bot row's file), the A2UI source does
        loadWidgetSurfaces(
            chatId,
            contextMessages
                .filter(
                    (contextMessage) =>
                        contextMessage.fromBotSelf && contextMessage.mediaHint?.startsWith('a widget')
                )
                .map((contextMessage) => contextMessage.messageId)
        ),
        loadAbsorbedInterjectionIds(chatId, botReplyIds),
        checkVideoRetention ? listMessageLinksForSources(chatId, contextMessageIds) : Promise.resolve([]),
    ]);
    const priorTurnOmittedVideoIds = checkVideoRetention
        ? findPriorReplyVideoIds({
              messages: contextMessages,
              links: retentionLinks,
              absorbedInterjections,
              inFlightBotReplyIds: new Set(
                  botReplyIds.filter((replyId) => isBotReplyInFlight(chatId, replyId))
              ),
          })
        : new Set<number>();
    const effectiveMessages = omitPriorTurnVideos(contextMessages, priorTurnOmittedVideoIds);
    // One read per attachment source for the whole context (v5 reply
    // pictures, album items); prior-turn omitted videos are skipped before I/O
    const messageFiles = await loadMessageFileBatch(chatId, effectiveMessages, modelCapabilities);
    const contextUsers = await collectContextUsers(contextMessages, reactionParticipantsOf(storedReactions));
    // Grouped and ordered in the reply layer: the ai layer renders the view and
    // never reads the database (design 2026-1120-1312 §4.3).
    const runtimeReactions = buildRuntimeReactionView(storedReactions, index);

    const turns: MediaDedupeInput[] = [];
    // One preview block per distinct preview content in this build (see
    // buildUserMessage): the first message that carries it keeps the parts,
    // every later one gets a pointer line.
    const seenLinkPreviews = new Map<string, number>();
    // One expansion budget for the whole build: a share linked from several
    // messages is injected once, and the context's share ceiling is shared.
    // Undefined when SHARE_CONTEXT_EXPAND=0 (or the feature is off): no
    // expansion and no preview suppression at all.
    const shareExpansion = shareContextExpansionEnabled() ? createShareContextBudget() : undefined;
    const legends = new Set<LegendKey>();
    for (const contextMsg of effectiveMessages) {
        // Loaded once: the turn is built from these parts, and the tool index
        // keeps the pictures among them before any capability filtering
        const contents = await loadMessageFiles(contextMsg, messageFiles);
        const builtTurns = await buildMessageContent(contextMsg, contents, {
            capabilities: modelCapabilities,
            index,
            exclusions: assembled.exclusions,
            customEmojiAnnotation: customEmojiPlan.annotations.get(contextMsg.messageId),
            customEmojiAtlasParts: contextMsg.messageId === messageId ? customEmojiPlan.atlasParts : [],
            answeredElsewhereNumber: repliesInFlightElsewhere.get(contextMsg.messageId),
            messageLinkPlan: messageLinkPlan.get(contextMsg.messageId),
            seenLinkPreviews,
            ...(shareExpansion === undefined ? {} : { shareExpansion }),
            widgetSurfaces,
            absorbedInterjections,
            chatTitle: opts.chatTitle ?? null,
            dryRun,
            legends,
            requireVideoDescription: !keepVideosInContext,
            priorTurnOmittedVideoIds,
        });
        // One message can build two turns (a bot reply's text, then its
        // attachments in a user-role carrier); both belong to the same message
        for (const built of builtTurns) {
            turns.push({ messageId: contextMsg.messageId, message: built.message, images: built.images });
        }
    }

    // The same file can arrive twice (a repost, a forward, a linked message):
    // keep the first copy and say where it is instead of paying for it twice
    const deduped = dedupeContextMedia(turns, {
        supportsImageInput: modelCapabilities.supportsImageInput === true,
        supportsMediaInput: modelCapabilities.supportsMediaInput === true,
        supportsAudioInput: modelCapabilities.supportsAudioInput === true,
        contextNumbers: index.numberOf,
    });
    if (deduped.removed > 0) {
        legends.add('media-dedupe');
        console.log(`[context-builder] ${deduped.removed} duplicate media part(s) replaced by a note`);
    }

    const chatContents: UnifiedMessage[] = [];
    // The message each turn came from: a message can own two turns, and the
    // runtime block below must still find the trigger by id, not by position
    const turnMessageIds: number[] = [];
    const imagesByMessageId = new Map<number, readonly ContextImage[]>();
    for (const turn of deduped.turns) {
        chatContents.push(turn.message);
        turnMessageIds.push(turn.messageId);
        const previous = imagesByMessageId.get(turn.messageId);
        imagesByMessageId.set(
            turn.messageId,
            previous === undefined ? turn.images : [...previous, ...turn.images]
        );
    }

    // Runtime info (time, model, roster) rides the newest message instead of
    // heading the prompt: it is the only part that changes between requests, so
    // keeping it last leaves the cacheable prefix byte-identical. The next
    // request in this tree diverges at this very message and no earlier.
    const chatAddendum = opts.chatAddendum ?? null;
    const legendKeys = announcedLegendKeysOf(legends);
    const legendChars = legendCharsOf(legendKeys);
    const runtimeBlock: UnifiedContentPart = {
        type: 'text',
        text: buildRuntimeContext(
            model,
            contextUsers,
            opts.chatTitle ?? null,
            chatAddendum,
            runtimeReactions,
            legendKeys
        ),
    };
    const newestIndex = Math.max(0, turnMessageIds.indexOf(messageId));
    const withRuntime = chatContents.map((content, contentIndex) =>
        contentIndex === newestIndex
            ? { ...content, content: [...content.content, runtimeBlock] }
            : content
    );

    // Apply model capabilities (filter images, merge messages if needed). The
    // trigger index is located on the FINAL array: a merging platform may have
    // concatenated adjacent user turns, and the runtime block part survives
    // that concatenation unchanged.
    const finalMessages = await withModelImages(
        applyModelCapabilities(withRuntime, modelCapabilities),
        dryRun,
        opts.signal
    );
    const mutableContextIndex = buildToolContextIndex(index, imagesByMessageId);
    return {
        messages: finalMessages,
        contextUsers,
        contextIndex: mutableContextIndex,
        mutableContextIndex,
        contextNumbering: index,
        includedMessageIds: new Set(contextMessageIds),
        triggerTurnIndex: findTriggerTurnIndex(finalMessages, runtimeBlock.text ?? ''),
        conversationRootIds: assembled.conversationRootIds,
        legendChars,
        legendKeys,
    };
};

export interface BuildInterjectionTurnsInput {
    readonly chatId: number;
    readonly messages: readonly ContextMessage[];
    /** Shared numbering map mutated in place to assign `#N+1`, `#N+2`, ... */
    readonly numbering: ContextNumbering;
    readonly exclusions: ReadonlySet<number>;
    readonly capabilities: ModelCapabilities;
    readonly chatTitle: string | null;
    readonly introText: string;
    /** Messages handled by another session (promoted `[单独回复]` or concurrent in-flight) */
    readonly answeredElsewhereIds?: ReadonlySet<number>;
    /** Trigger messages directly interjecting into the current active reply */
    readonly activeInterjectionIds?: ReadonlySet<number>;
    /** Per-message `[system]` note appended to `activeInterjectionIds` */
    readonly activeInterjectionNote?: string;
}

export interface BuiltInterjectionTurns {
    readonly messages: UnifiedMessage[];
    readonly appendedEntries: readonly ContextIndexEntry[];
    /** Legend entries the markers of these turns call for (announcedLegendKeysOf) */
    readonly legendKeys: readonly LegendKey[];
}

/**
 * Render newly arrived reply-tree messages (active interjections + passive tree
 * additions) using the exact same user-message renderer as `buildContext`,
 * continuing `#N` numbering and neutralizing wire-format control tokens.
 */
export const buildInterjectionUserTurns = async (
    input: BuildInterjectionTurnsInput
): Promise<BuiltInterjectionTurns> => {
    const { chatId, messages, numbering, exclusions, capabilities, chatTitle, introText } = input;
    if (messages.length === 0) {
        return { messages: [], appendedEntries: [], legendKeys: [] };
    }

    const sanitizedMessages = messages.map((message): ContextMessage => ({
        ...message,
        text: message.text === null ? null : neutralizeWireFormat(message.text),
    }));

    const assignedNumbers = new Map<number, number>();
    for (const message of sanitizedMessages) {
        numbering.byId.set(message.messageId, message);
        const existing = numbering.numberOf.get(message.messageId);
        const assigned = existing ?? numbering.numberOf.size + 1;
        numbering.numberOf.set(message.messageId, assigned);
        assignedNumbers.set(message.messageId, assigned);
    }

    const messageIds = sanitizedMessages.map((message) => message.messageId);
    const messageLinkPlan = planTgMessageLinkPreviews(
        chatId,
        sanitizedMessages.map((message) => ({
            messageId: message.messageId,
            text: message.text,
            fromBotSelf: message.fromBotSelf,
        }))
    );
    const [customEmojiPlan, messageFiles] = await Promise.all([
        buildCustomEmojiContextPlan(chatId, messageIds, capabilities.supportsImageInput),
        loadMessageFileBatch(chatId, sanitizedMessages, capabilities),
    ]);

    const seenLinkPreviews = new Map<string, number>();
    const shareExpansion = shareContextExpansionEnabled() ? createShareContextBudget() : undefined;
    const legends = new Set<LegendKey>();
    const turns: MediaDedupeInput[] = [];
    const newestMessageId = sanitizedMessages.at(-1)?.messageId;

    for (const message of sanitizedMessages) {
        const contents = await loadMessageFiles(message, messageFiles);
        const contextNumber =
            assignedNumbers.get(message.messageId) ?? numbering.numberOf.get(message.messageId);
        const answeredElsewhereNumber =
            input.answeredElsewhereIds?.has(message.messageId) ? contextNumber : undefined;
        const activeInterjectionNote =
            answeredElsewhereNumber === undefined &&
            input.activeInterjectionIds?.has(message.messageId)
                ? input.activeInterjectionNote
                : undefined;
        const built = await buildUserMessage(message, contents.parts, {
            capabilities,
            index: numbering,
            exclusions,
            customEmojiAnnotation: customEmojiPlan.annotations.get(message.messageId),
            customEmojiAtlasParts:
                message.messageId === newestMessageId ? customEmojiPlan.atlasParts : [],
            answeredElsewhereNumber,
            activeInterjectionNote,
            messageLinkPlan: messageLinkPlan.get(message.messageId),
            seenLinkPreviews,
            ...(shareExpansion === undefined ? {} : { shareExpansion }),
            widgetSurfaces: new Map(),
            absorbedInterjections: new Map(),
            chatTitle,
            dryRun: false,
            legends,
            requireVideoDescription: !getGlobalKeepVideosInContext(),
        });
        turns.push({ messageId: message.messageId, message: built.message, images: built.images });
    }

    const deduped = dedupeContextMedia(turns, {
        supportsImageInput: capabilities.supportsImageInput === true,
        supportsMediaInput: capabilities.supportsMediaInput === true,
        supportsAudioInput: capabilities.supportsAudioInput === true,
        contextNumbers: numbering.numberOf,
    });
    if (deduped.removed > 0) {
        legends.add('media-dedupe');
    }

    const rawMessages: UnifiedMessage[] = [];
    const imagesByMessageId = new Map<number, readonly ContextImage[]>();
    for (const turn of deduped.turns) {
        rawMessages.push(turn.message);
        const previous = imagesByMessageId.get(turn.messageId);
        imagesByMessageId.set(
            turn.messageId,
            previous === undefined ? turn.images : [...previous, ...turn.images]
        );
    }

    const withIntro = rawMessages.map((turn, index) =>
        index === 0
            ? {
                  ...turn,
                  content: [{ type: 'text' as const, text: introText }, ...turn.content],
              }
            : turn
    );

    const appendedEntries: ContextIndexEntry[] = sanitizedMessages.map((message) => {
        const number = assignedNumbers.get(message.messageId) ?? numbering.numberOf.get(message.messageId) ?? 0;
        const images = imagesByMessageId.get(message.messageId) ?? [];
        return {
            number,
            messageId: message.messageId,
            fromBot: message.fromBotSelf,
            authorUserId: message.userId,
            authorName: message.userName,
            images,
            imageCount: images.length,
        };
    });

    return {
        messages: applyModelCapabilities(withIntro, capabilities),
        appendedEntries,
        legendKeys: announcedLegendKeysOf(legends),
    };
};

export interface InterjectionEditItem {
    readonly message: ContextMessage;
    readonly contextNumber: number;
    readonly summaryText: string;
    readonly mediaChanged: boolean;
}

export interface BuildInterjectionEditTurnsInput {
    readonly chatId: number;
    readonly edits: readonly InterjectionEditItem[];
    readonly capabilities: ModelCapabilities;
}

export interface BuiltInterjectionEditTurns {
    readonly messages: UnifiedMessage[];
    /** Updated context images by `#N` number when an edit replaced a message's media */
    readonly updatedImagesByNumber: ReadonlyMap<number, readonly ContextImage[]>;
}

/**
 * Render mid-reply edits to already-included context messages as compact diff
 * user turns, attaching replacement media when an edited message changed its
 * file so the model and subsequent image tools see the updated picture.
 */
export const buildInterjectionEditTurns = async (
    input: BuildInterjectionEditTurnsInput
): Promise<BuiltInterjectionEditTurns> => {
    const { chatId, edits, capabilities } = input;
    if (edits.length === 0) {
        return { messages: [], updatedImagesByNumber: new Map() };
    }

    const mediaChangedMessages = edits
        .filter((item) => item.mediaChanged)
        .map((item) => item.message);
    const messageFiles = await loadMessageFileBatch(chatId, mediaChangedMessages, capabilities);

    const updatedImagesByNumber = new Map<number, readonly ContextImage[]>();
    const rawMessages: UnifiedMessage[] = [];

    for (const item of edits) {
        const parts: UnifiedContentPart[] = [{ type: 'text', text: item.summaryText }];
        if (item.mediaChanged) {
            const contents = await loadMessageFiles(item.message, messageFiles);
            parts.push(...contents.parts);
            updatedImagesByNumber.set(
                item.contextNumber,
                contextImagesOf(contents.parts, 'attachment')
            );
        }
        rawMessages.push({ role: 'user', content: parts });
    }

    return {
        messages: applyModelCapabilities(rawMessages, capabilities),
        updatedImagesByNumber,
    };
};

export interface BuildScheduledContextInput {
    readonly chatId: number;
    /** Optional existing message in DB whose reply tree should precede the scheduled trigger */
    readonly anchorMessage: Message | null;
    /** Formatted scheduled-task wakeup prompt for the synthetic trailing user turn */
    readonly promptText: string;
    /** Additional users (creator / mention targets) merged into the runtime roster */
    readonly extraUsers?: readonly ContextUser[];
    /** Conversation root ids to keep when no anchor message remains in DB */
    readonly fallbackRootIds?: readonly number[];
    /** Key under which `#N` context numbering is published (negative synthetic id avoids collisions) */
    readonly numberingKey?: number;
    readonly capabilities: ModelCapabilities;
    readonly model: string;
    readonly chatTitle?: string | null;
    readonly chatAddendum?: string | null;
    readonly dryRun?: boolean;
}

const mergeContextUsers = (
    base: readonly ContextUser[],
    extras: readonly ContextUser[]
): ContextUser[] => {
    if (extras.length === 0) return [...base];
    const merged: ContextUser[] = [...base];
    const seenIds = new Set<number>();
    for (const user of base) {
        if (user.userId !== undefined) seenIds.add(user.userId);
    }
    for (const extra of extras) {
        if (extra.userId !== undefined && seenIds.has(extra.userId)) continue;
        if (extra.userId !== undefined) seenIds.add(extra.userId);
        merged.push(extra);
    }
    return merged;
};

/**
 * Build AI context for a scheduled `mode: 'agent'` wakeup.
 *
 * When an anchor message (`targetMessageId` / `sourceMessageId` / `sourceRootId`)
 * still exists in `telegram_messages`, its full reply tree is rendered ahead of
 * the synthetic scheduled trigger turn so the model sees prior context and `#N`
 * references. When the anchor has expired (>7 days `autoClear`) or the task is
 * standalone, it gracefully degrades to the synthetic trigger turn carrying
 * `contextSnapshot` + `payloadText` with the runtime block and volatile tail
 * (notepad / skills / workspace) attached to the final turn.
 */
export const buildScheduledContext = async (
    input: BuildScheduledContextInput
): Promise<BuiltContext> => {
    const {
        chatId,
        anchorMessage,
        promptText,
        extraUsers = [],
        fallbackRootIds = [],
        numberingKey,
        capabilities,
        model,
        chatTitle = null,
        chatAddendum = null,
        dryRun = false,
    } = input;

    let contextMessages: ContextMessage[] = [];
    let index: ContextNumbering = { numberOf: new Map(), byId: new Map() };
    let conversationRootIds: number[] = [...fallbackRootIds];
    let contextUsers: ContextUser[] = [];
    let runtimeReactions: readonly RuntimeReactionGroup[] = [];
    const legends = new Set<LegendKey>();
    const chatContents: UnifiedMessage[] = [];
    const imagesByMessageId = new Map<number, readonly ContextImage[]>();

    if (anchorMessage !== null) {
        const anchorContextMessage = toContextMessage(anchorMessage);
        const assembled = await assembleContextMessages(chatId, anchorMessage.messageId, {
            trigger: anchorContextMessage,
            excludeMessageIds: [],
            recover: !dryRun,
        });
        contextMessages = assembled.messages;
        index = assembled.numbering;
        conversationRootIds = assembled.conversationRootIds;

        const messageLinkPlan = planTgMessageLinkPreviews(
            chatId,
            contextMessages.map((contextMessage) => ({
                messageId: contextMessage.messageId,
                text: contextMessage.text,
                fromBotSelf: contextMessage.fromBotSelf,
            }))
        );
        if (!dryRun && numberingKey !== undefined) {
            await publishContextNumbering(chatId, numberingKey, index);
        }

        const keepVideosInContext = getGlobalKeepVideosInContext();
        const contextMessageIds = contextMessages.map((contextMessage) => contextMessage.messageId);
        const botReplyIds = contextMessages
            .filter((contextMessage) => contextMessage.fromBotSelf)
            .map((contextMessage) => contextMessage.messageId);
        const checkVideoRetention = !keepVideosInContext && hasRetainableVideoCandidates(contextMessages);
        const [
            storedReactions,
            customEmojiPlan,
            widgetSurfaces,
            absorbedInterjections,
            retentionLinks,
        ] = await Promise.all([
            listReactionsForMessages(chatId, contextMessageIds),
            buildCustomEmojiContextPlan(chatId, contextMessageIds, capabilities.supportsImageInput),
            loadWidgetSurfaces(
                chatId,
                contextMessages
                    .filter(
                        (contextMessage) =>
                            contextMessage.fromBotSelf && contextMessage.mediaHint?.startsWith('a widget')
                    )
                    .map((contextMessage) => contextMessage.messageId)
            ),
            loadAbsorbedInterjectionIds(chatId, botReplyIds),
            checkVideoRetention ? listMessageLinksForSources(chatId, contextMessageIds) : Promise.resolve([]),
        ]);
        const priorTurnOmittedVideoIds = checkVideoRetention
            ? findPriorReplyVideoIds({
                  messages: contextMessages,
                  links: retentionLinks,
                  absorbedInterjections,
                  inFlightBotReplyIds: new Set(
                      botReplyIds.filter((replyId) => isBotReplyInFlight(chatId, replyId))
                  ),
              })
            : new Set<number>();
        const effectiveMessages = omitPriorTurnVideos(contextMessages, priorTurnOmittedVideoIds);
        const messageFiles = await loadMessageFileBatch(chatId, effectiveMessages, capabilities);
        contextUsers = await collectContextUsers(contextMessages, reactionParticipantsOf(storedReactions));
        runtimeReactions = buildRuntimeReactionView(storedReactions, index);

        const turns: MediaDedupeInput[] = [];
        const seenLinkPreviews = new Map<string, number>();
        const shareExpansion = shareContextExpansionEnabled() ? createShareContextBudget() : undefined;

        for (const contextMsg of effectiveMessages) {
            const contents = await loadMessageFiles(contextMsg, messageFiles);
            const builtTurns = await buildMessageContent(contextMsg, contents, {
                capabilities,
                index,
                exclusions: assembled.exclusions,
                customEmojiAnnotation: customEmojiPlan.annotations.get(contextMsg.messageId),
                customEmojiAtlasParts:
                    contextMsg.messageId === anchorMessage.messageId ? customEmojiPlan.atlasParts : [],
                messageLinkPlan: messageLinkPlan.get(contextMsg.messageId),
                seenLinkPreviews,
                ...(shareExpansion === undefined ? {} : { shareExpansion }),
                widgetSurfaces,
                absorbedInterjections,
                chatTitle,
                dryRun,
                legends,
                requireVideoDescription: !keepVideosInContext,
                priorTurnOmittedVideoIds,
            });
            for (const built of builtTurns) {
                turns.push({ messageId: contextMsg.messageId, message: built.message, images: built.images });
            }
        }

        const deduped = dedupeContextMedia(turns, {
            supportsImageInput: capabilities.supportsImageInput === true,
            supportsMediaInput: capabilities.supportsMediaInput === true,
            supportsAudioInput: capabilities.supportsAudioInput === true,
            contextNumbers: index.numberOf,
        });
        if (deduped.removed > 0) {
            legends.add('media-dedupe');
        }

        for (const turn of deduped.turns) {
            chatContents.push(turn.message);
            const previous = imagesByMessageId.get(turn.messageId);
            imagesByMessageId.set(
                turn.messageId,
                previous === undefined ? turn.images : [...previous, ...turn.images]
            );
        }
    }

    const mergedUsers = mergeContextUsers(contextUsers, extraUsers);
    const legendKeys = announcedLegendKeysOf(legends);
    const legendChars = legendCharsOf(legendKeys);
    const runtimeBlock: UnifiedContentPart = {
        type: 'text',
        text: buildRuntimeContext(
            model,
            mergedUsers,
            chatTitle,
            chatAddendum,
            runtimeReactions,
            legendKeys
        ),
    };

    const scheduledTriggerTurn: UnifiedMessage = {
        role: 'user',
        content: [{ type: 'text', text: promptText }, runtimeBlock],
    };

    const finalMessages = await withModelImages(
        applyModelCapabilities([...chatContents, scheduledTriggerTurn], capabilities),
        dryRun,
        undefined
    );
    const mutableContextIndex = buildToolContextIndex(index, imagesByMessageId);

    return {
        messages: finalMessages,
        contextUsers: mergedUsers,
        contextIndex: mutableContextIndex,
        mutableContextIndex,
        contextNumbering: index,
        includedMessageIds: new Set(contextMessages.map((message) => message.messageId)),
        triggerTurnIndex: findTriggerTurnIndex(finalMessages, runtimeBlock.text ?? ''),
        conversationRootIds,
        legendChars,
        legendKeys,
    };
};

/**
 * Build context for a simple prompt without history
 */
export const buildSimpleContext = (
    prompt: string,
    images?: string[]
): UnifiedMessage[] => {
    const parts: UnifiedContentPart[] = [{ type: 'text', text: prompt }];

    if (images) {
        images.forEach((imageData) => {
            parts.push({ type: 'image', imageData });
        });
    }

    return [{ role: 'user', content: parts }];
};

/**
 * Build context from content parts (for picbanana etc.)
 */
export const buildContextFromParts = (
    parts: UnifiedContentPart[]
): UnifiedMessage[] => {
    return [{ role: 'user', content: parts }];
};
