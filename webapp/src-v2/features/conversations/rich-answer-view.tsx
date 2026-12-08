import { Suspense, lazy } from 'react';
import type { MediaAttachment } from '../../contracts';
import { FoldableText } from './foldable-text';

const LazyRichAnswerRenderer = lazy(async () => {
    const mod = await import('./rich-answer-renderer');
    return { default: mod.RichAnswerRenderer };
});

export interface RichAnswerViewProps {
    readonly markdown: string;
    readonly media: readonly MediaAttachment[];
    readonly fallbackText?: string | null;
    readonly compact?: boolean;
    readonly showCaptions?: boolean;
}

/** Lazily loads the telegram-md-entities renderer so vendor-tgmd stays out of initial entry. */
export const RichAnswerView = ({
    markdown,
    media,
    fallbackText = null,
    compact = false,
    showCaptions = true,
}: RichAnswerViewProps) => (
    <Suspense
        fallback={
            <FoldableText
                text={fallbackText !== null && fallbackText !== '' ? fallbackText : markdown}
                foldLines={compact ? 8 : 12}
            />
        }
    >
        <LazyRichAnswerRenderer
            markdown={markdown}
            media={media}
            compact={compact}
            showCaptions={showCaptions}
        />
    </Suspense>
);
