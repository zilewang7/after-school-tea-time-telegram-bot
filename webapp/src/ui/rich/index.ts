/*
 * Rich text rendering through telegram-md-entities. Import it lazily (dynamic
 * import): it pulls in vendor-tgmd, which must stay off the entry bundle.
 */
export { RichAnswerBody, type RenderRichMedia, type RichAnswerBodyProps } from './rich-answer-body';
export {
    parseRichAnswer,
    referencedMediaIndexes,
    richInlineOf,
    unreferencedMediaIndexes,
    type RichAnswerBlock,
    type RichAnswerListItem,
    type RichAnswerMedia,
    type RichAnswerPhotoBlock,
    type RichInline,
} from './rich-answer-model';
export { RichCodeBlock, type RichCodeBlockProps } from './rich-code-block';
export { TelegramMarkdown, type TelegramMarkdownProps } from './telegram-markdown';
export { TelegramNodes, type TelegramNodesProps } from './telegram-nodes';
export {
    isSafeRichLinkUrl,
    linkUrlsOfNodes,
    plainTextOfNodes,
    telegramNodesOf,
    telegramNodesOfRendered,
    type TelegramEntityNode,
    type TelegramNode,
    type TelegramTextNode,
} from './telegram-nodes-model';
