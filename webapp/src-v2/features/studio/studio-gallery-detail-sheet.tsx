import { useCallback } from 'react';
import type { MediaAttachment, StudioGenerationItemView } from '../../contracts';
import { useHost } from '../../host';
import { usePanelApi } from '../../query';
import { Button, Sheet } from '../../ui';
import { mediaFileName, seedOfItem, toAbsoluteMediaUrl } from './studio-format';
import { detailActions, detailStack } from './studio-gallery.module.css';
import { StudioMediaGrid } from './studio-media-grid';
import { StudioRecipeList } from './studio-recipe-list';
import { expiredNote } from './studio-jobs.module.css';

interface DownloadButtonProps {
    readonly item: StudioGenerationItemView;
    readonly media: MediaAttachment;
    readonly index: number;
    readonly total: number;
}

const DownloadButton = ({ item, media, index, total }: DownloadButtonProps) => {
    const host = useHost();
    const api = usePanelApi();
    const handleDownload = useCallback(() => {
        host.ui.haptic.impact('light');
        void host.files
            .download({
                kind: 'signed-url',
                url: toAbsoluteMediaUrl(api.resolveUrl(media.url)),
                fileName: mediaFileName(item, media, index),
            })
            .then((outcome) => {
                if (outcome.status === 'failed') {
                    host.ui.toast({ message: '保存失败，请长按预览手动保存', tone: 'error' });
                }
            });
    }, [api, host, index, item, media]);

    const noun = media.kind === 'video' ? '视频' : '原图';
    return (
        <Button variant="secondary" size="sm" onClick={handleDownload}>
            {total > 1 ? `保存${noun} ${index + 1}` : `保存${noun}`}
        </Button>
    );
};

export interface StudioGalleryDetailSheetProps {
    readonly item: StudioGenerationItemView | null;
    readonly canReuse: boolean;
    readonly onClose: () => void;
    readonly onReuse: (item: StudioGenerationItemView, lockSeed: boolean) => void;
    readonly onUseAsReference: (item: StudioGenerationItemView) => void;
}

/** Recipe + previews + one-tap refill (all params / same seed), save, and reuse as a reference. */
export const StudioGalleryDetailSheet = ({
    item,
    canReuse,
    onClose,
    onReuse,
    onUseAsReference,
}: StudioGalleryDetailSheetProps) => {
    const handleReuseAll = useCallback(() => {
        if (item !== null) onReuse(item, false);
    }, [item, onReuse]);
    const handleReuseSeed = useCallback(() => {
        if (item !== null) onReuse(item, true);
    }, [item, onReuse]);
    const handleUseAsReference = useCallback(() => {
        if (item !== null) onUseAsReference(item);
    }, [item, onUseAsReference]);

    if (item === null) return null;

    const hasSeed = seedOfItem(item) !== null;
    const referenceable = item.kind === 'image' && item.sentMessageId !== null && item.media.length > 0;

    return (
        <Sheet open onClose={onClose} title="作品详情" description={`${item.creatorName} · ${item.workflowName}`}>
            <div className={detailStack}>
                <StudioMediaGrid media={item.media} spoiler={item.spoiler} />
                {item.mediaExpired ? <p className={expiredNote}>部分结果已过期，无法预览或保存</p> : null}
                <StudioRecipeList item={item} />
                <div className={detailActions}>
                    {canReuse ? (
                        <>
                            <Button variant="primary" size="sm" onClick={handleReuseAll}>
                                复用全部参数
                            </Button>
                            <Button variant="secondary" size="sm" disabled={!hasSeed} onClick={handleReuseSeed}>
                                同 Seed 微调
                            </Button>
                        </>
                    ) : null}
                    {item.media.map((media, index) => (
                        <DownloadButton
                            key={media.url}
                            item={item}
                            media={media}
                            index={index}
                            total={item.media.length}
                        />
                    ))}
                    {canReuse && referenceable ? (
                        <Button variant="ghost" size="sm" onClick={handleUseAsReference}>
                            用作参考图
                        </Button>
                    ) : null}
                </div>
            </div>
        </Sheet>
    );
};
