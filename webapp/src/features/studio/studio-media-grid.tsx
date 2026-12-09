import { useCallback, useState } from 'react';
import type { MediaAttachment } from '../../contracts';
import { useHostHaptics } from '../../host';
import { joinClassNames } from '../../shared';
import { mediaBlurred, mediaElement, mediaGrid, mediaTile, spoilerCover } from './studio-jobs.module.css';

interface MediaTileProps {
    readonly media: MediaAttachment;
    readonly index: number;
    readonly spoiler: boolean;
}

const MediaTile = ({ media, index, spoiler }: MediaTileProps) => {
    const haptics = useHostHaptics();
    const [revealed, setRevealed] = useState(false);
    const hidden = spoiler && !revealed;

    const handleReveal = useCallback(() => {
        haptics.impact('light');
        setRevealed(true);
    }, [haptics]);

    const elementClass = joinClassNames(mediaElement, hidden && mediaBlurred);

    return (
        <div className={mediaTile}>
            {media.kind === 'video' ? (
                <video className={elementClass} src={media.url} controls={!hidden} playsInline preload="metadata" />
            ) : (
                <img className={elementClass} src={media.url} alt={`生成结果 ${index + 1}`} loading="lazy" />
            )}
            {hidden ? (
                <button type="button" className={spoilerCover} onClick={handleReveal}>
                    剧透遮罩 · 点按揭开
                </button>
            ) : null}
        </div>
    );
};

export interface StudioMediaGridProps {
    readonly media: readonly MediaAttachment[];
    readonly spoiler: boolean;
}

/** Previews served from signed `/m/…` URLs; spoiler items stay blurred until tapped. */
export const StudioMediaGrid = ({ media, spoiler }: StudioMediaGridProps) => {
    if (media.length === 0) return null;
    return (
        <div className={mediaGrid}>
            {media.map((item, index) => (
                <MediaTile key={item.url} media={item} index={index} spoiler={spoiler} />
            ))}
        </div>
    );
};
