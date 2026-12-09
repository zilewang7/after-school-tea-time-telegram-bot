import { Suspense, lazy, useCallback } from 'react';
import type { MediaAttachment } from '../../contracts';
import { FoldableText } from './foldable-text';
import { MediaAttachmentView } from './media-attachment';

// ui/rich pulls in telegram-md-entities: loaded on demand so vendor-tgmd stays off the entry
const LazyRichAnswerBody = lazy(async () => {
    const mod = await import('../../ui/rich/rich-answer-body');
    return { default: mod.RichAnswerBody };
});

export interface RichAnswerViewProps {
    readonly markdown: string;
    readonly media: readonly MediaAttachment[];
    readonly fallbackText?: string | null;
    readonly compact?: boolean;
    readonly showCaptions?: boolean;
}

/** A rich answer snapshot rendered through telegram-md-entities; plain text while it loads. */
export const RichAnswerView = ({
    markdown,
    media,
    fallbackText = null,
    compact = false,
    showCaptions = true,
}: RichAnswerViewProps) => {
    const renderMedia = useCallback(
        (item: MediaAttachment, compactMedia: boolean) => <MediaAttachmentView media={item} compact={compactMedia} />,
        []
    );
    return (
        <Suspense
            fallback={
                <FoldableText
                    text={fallbackText !== null && fallbackText !== '' ? fallbackText : markdown}
                    foldLines={compact ? 8 : 12}
                />
            }
        >
            <LazyRichAnswerBody
                markdown={markdown}
                media={media}
                renderMedia={renderMedia}
                compact={compact}
                showCaptions={showCaptions}
            />
        </Suspense>
    );
};
