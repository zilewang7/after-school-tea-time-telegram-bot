import { useCallback, useState } from 'react';
import type { StudioGenerationItemView } from '../../contracts';
import { useHostHaptics } from '../../host';
import { joinClassNames } from '../../shared';
import { Button } from '../../ui';
import { describeItemMeta, jobStatusLabel } from './studio-format';
import {
    galleryItem,
    itemMeta,
    itemPrompt,
    thumbBlurred,
    thumbButton,
    thumbMedia,
    thumbOverlay,
    thumbPlaceholder,
} from './studio-gallery.module.css';

export interface StudioGalleryCardProps {
    readonly item: StudioGenerationItemView;
    readonly canReuse: boolean;
    readonly onOpen: (item: StudioGenerationItemView) => void;
    readonly onReuse: (item: StudioGenerationItemView) => void;
}

const overlayTextOf = (item: StudioGenerationItemView, hidden: boolean): string | null => {
    if (item.status !== 'succeeded') return jobStatusLabel(item.status);
    if (item.mediaExpired && item.media.length === 0) return '结果已过期';
    return hidden ? '剧透 · 点按揭开' : null;
};

/** Gallery tile: a spoiler thumbnail needs one tap to reveal before the next opens the recipe. */
export const StudioGalleryCard = ({ item, canReuse, onOpen, onReuse }: StudioGalleryCardProps) => {
    const haptics = useHostHaptics();
    const [revealed, setRevealed] = useState(false);
    const preview = item.media[0];
    const hidden = item.spoiler && !revealed && preview !== undefined;
    const overlayText = overlayTextOf(item, hidden);

    const handleThumbClick = useCallback(() => {
        if (hidden) {
            haptics.impact('light');
            setRevealed(true);
            return;
        }
        haptics.impact('light');
        onOpen(item);
    }, [haptics, hidden, item, onOpen]);
    const handleOpen = useCallback(() => {
        haptics.impact('light');
        onOpen(item);
    }, [haptics, item, onOpen]);
    const handleReuse = useCallback(() => {
        onReuse(item);
    }, [item, onReuse]);

    const mediaClass = joinClassNames(thumbMedia, hidden && thumbBlurred);

    return (
        <li className={galleryItem} data-gallery-id={item.id}>
            <button
                type="button"
                className={thumbButton}
                aria-label={hidden ? '揭开剧透预览' : `查看作品 ${item.id}`}
                onClick={handleThumbClick}
            >
                {preview === undefined ? (
                    <span className={thumbPlaceholder}>{item.kind === 'video' ? '视频' : '图片'}</span>
                ) : preview.kind === 'video' ? (
                    <video className={mediaClass} src={preview.url} muted playsInline preload="metadata" />
                ) : (
                    <img className={mediaClass} src={preview.url} alt={item.prompt} loading="lazy" />
                )}
                {overlayText !== null ? <span className={thumbOverlay}>{overlayText}</span> : null}
            </button>
            <span className={itemPrompt} title={item.prompt}>
                {item.kind === 'video' ? `vid · ${item.prompt}` : item.prompt}
            </span>
            <span className={itemMeta}>{describeItemMeta(item)}</span>
            {canReuse ? (
                <Button variant="secondary" size="sm" onClick={handleReuse}>
                    复用参数
                </Button>
            ) : null}
            <Button variant="ghost" size="sm" onClick={handleOpen}>
                详情
            </Button>
        </li>
    );
};
