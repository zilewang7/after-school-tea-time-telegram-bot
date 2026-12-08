import { useCallback, useMemo } from 'react';
import { match } from 'ts-pattern';
import type { MediaAttachment } from '../../contracts';
import { useHost } from '../../host';
import { formatBytes, joinClassNames } from '../../shared';
import {
    mediaAudio,
    mediaFigure,
    mediaFileButton,
    mediaImage,
    mediaImageButton,
    mediaImageCompact,
    mediaSticker,
    mediaVideo,
} from './reply-detail.module.css';

export interface MediaAttachmentViewProps {
    readonly media: MediaAttachment;
    readonly compact?: boolean;
}

const fileNameOf = (media: MediaAttachment): string =>
    media.fileName === null || media.fileName === '' ? '文件' : media.fileName;

/** Renders image/sticker/video/audio/file attachments; external opens route via HostBridge. */
export const MediaAttachmentView = ({ media, compact = false }: MediaAttachmentViewProps) => {
    const host = useHost();
    const imageClasses = useMemo(
        () => joinClassNames(mediaImage, compact && mediaImageCompact),
        [compact]
    );
    const fileLabel = useMemo(() => {
        const name = fileNameOf(media);
        return media.sizeBytes === null ? name : `${name} · ${formatBytes(media.sizeBytes)}`;
    }, [media]);

    const handleOpenMedia = useCallback(() => {
        host.navigation.openUrl(media.url);
    }, [host, media.url]);

    const handleDownloadFile = useCallback(() => {
        void host.files.download({
            kind: 'signed-url',
            url: media.url,
            fileName: fileNameOf(media),
        });
    }, [host, media]);

    return match(media.kind)
        .with('image', () => (
            <figure className={mediaFigure}>
                <button
                    type="button"
                    className={mediaImageButton}
                    aria-label="查看大图"
                    onClick={handleOpenMedia}
                >
                    <img className={imageClasses} src={media.url} alt="图片" loading="lazy" />
                </button>
            </figure>
        ))
        .with('sticker', () => (
            <figure className={mediaFigure}>
                <video
                    className={mediaSticker}
                    src={media.url}
                    autoPlay
                    loop
                    muted
                    playsInline
                    preload="metadata"
                />
            </figure>
        ))
        .with('video', () => (
            <figure className={mediaFigure}>
                <video className={mediaVideo} src={media.url} controls playsInline preload="metadata" />
            </figure>
        ))
        .with('audio', () => (
            <figure className={mediaFigure}>
                <audio className={mediaAudio} src={media.url} controls preload="metadata" />
            </figure>
        ))
        .with('file', () => (
            <button type="button" className={mediaFileButton} onClick={handleDownloadFile}>
                📎 {fileLabel}
            </button>
        ))
        .exhaustive();
};
