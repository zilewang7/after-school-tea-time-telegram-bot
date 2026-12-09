import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import type { StudioGenerationItemView } from '../../contracts';
import { usePanelApi } from '../../query';
import { Button, Sheet, Spinner } from '../../ui';
import { getStudioGallery } from './studio-api';
import { describeStudioReadError } from './studio-errors';
import {
    manualInput,
    manualRow,
    pickerError,
    pickerGrid,
    pickerHeading,
    pickerHint,
    pickerItem,
    pickerLabel,
    pickerSection,
    pickerThumb,
} from './studio-gallery.module.css';
import { studioQueryKeys } from './studio-query-keys';
import { parseMessageReferenceInput } from './studio-reference';
import { referenceCandidateOfItem, type ReferenceCandidate } from './use-studio-drafts';

const CANDIDATE_LIMIT = 30;

interface CandidateButtonProps {
    readonly item: StudioGenerationItemView;
    readonly onPick: (item: StudioGenerationItemView) => void;
}

const CandidateButton = ({ item, onPick }: CandidateButtonProps) => {
    const handleClick = useCallback(() => {
        onPick(item);
    }, [item, onPick]);
    const preview = item.media[0];
    return (
        <button type="button" className={pickerItem} aria-label={`引用 #${item.sentMessageId}`} onClick={handleClick}>
            {preview === undefined ? null : <img className={pickerThumb} src={preview.url} alt="" loading="lazy" />}
            <span className={pickerLabel}>
                #{item.sentMessageId} · {item.creatorName}
            </span>
        </button>
    );
};

export interface ReferencePickerSheetProps {
    readonly open: boolean;
    readonly chatId: number;
    readonly slotLabel: string;
    readonly onClose: () => void;
    /** Returns a Chinese reason when the pick is rejected; null closes the sheet. */
    readonly onPick: (candidate: ReferenceCandidate) => string | null;
}

/** Picks a chat message as a reference: delivered gallery works, or a typed #number / t.me link. */
export const ReferencePickerSheet = ({ open, chatId, slotLabel, onClose, onPick }: ReferencePickerSheetProps) => {
    const api = usePanelApi();
    const [manualText, setManualText] = useState('');
    const [pickError, setPickError] = useState<string | null>(null);

    const candidatesQuery = useQuery({
        queryKey: studioQueryKeys.referenceCandidates(chatId),
        queryFn: ({ signal }) =>
            getStudioGallery(api, chatId, { kind: 'image', mineOnly: false, beforeId: null, limit: CANDIDATE_LIMIT }, signal),
        enabled: open,
    });

    const candidates = useMemo(
        () =>
            (candidatesQuery.data?.items ?? []).filter(
                (item) => item.status === 'succeeded' && item.sentMessageId !== null && item.media.length > 0
            ),
        [candidatesQuery.data]
    );

    const submitCandidate = useCallback(
        (candidate: ReferenceCandidate) => {
            const reason = onPick(candidate);
            setPickError(reason);
            if (reason === null) setManualText('');
        },
        [onPick]
    );

    const handlePickItem = useCallback(
        (item: StudioGenerationItemView) => {
            const candidate = referenceCandidateOfItem(item);
            if (candidate !== null) submitCandidate(candidate);
        },
        [submitCandidate]
    );
    const handleManualChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setManualText(event.target.value);
    }, []);
    const handleManualSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const parsed = parseMessageReferenceInput(manualText, chatId);
            if (!parsed.ok) {
                setPickError(parsed.reason);
                return;
            }
            submitCandidate({ messageId: parsed.messageId, thumbnailUrl: null, label: `#${parsed.messageId}` });
        },
        [chatId, manualText, submitCandidate]
    );
    const handleClose = useCallback(() => {
        setPickError(null);
        onClose();
    }, [onClose]);

    return (
        <Sheet open={open} onClose={handleClose} title={`引用${slotLabel}`} description="只能引用本群消息里的图片">
            <div className={pickerSection}>
                <h3 className={pickerHeading}>从画廊选择（已发到群的作品）</h3>
                {candidatesQuery.isPending ? (
                    <Spinner size="sm" label="正在加载可引用作品" />
                ) : candidatesQuery.isError ? (
                    <p className={pickerError}>{describeStudioReadError(candidatesQuery.error, '加载画廊失败')}</p>
                ) : candidates.length === 0 ? (
                    <p className={pickerHint}>还没有发到群里的工坊作品，可以在下方输入消息编号。</p>
                ) : (
                    <div className={pickerGrid}>
                        {candidates.map((item) => (
                            <CandidateButton key={item.id} item={item} onPick={handlePickItem} />
                        ))}
                    </div>
                )}
            </div>
            <form className={pickerSection} onSubmit={handleManualSubmit}>
                <h3 className={pickerHeading}>按消息编号或链接引用</h3>
                <div className={manualRow}>
                    <input
                        type="text"
                        className={manualInput}
                        aria-label="消息编号或链接"
                        placeholder="#4688 或 t.me/c/…/4688"
                        value={manualText}
                        onChange={handleManualChange}
                    />
                    <Button type="submit" variant="primary" size="sm">
                        引用
                    </Button>
                </div>
                <p className={pickerHint}>本地上传以后再做；消息需包含图片且仍可读取，否则提交时会提示。</p>
            </form>
            {pickError !== null ? (
                <p className={pickerError} role="alert">
                    {pickError}
                </p>
            ) : null}
        </Sheet>
    );
};
