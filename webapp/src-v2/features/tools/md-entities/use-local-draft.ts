import { useCallback, useState } from 'react';
import { useHost } from '../../../host';

const DRAFT_STORAGE_KEY = 'kob:v2:tools:md-draft-v1';

interface StoredDraft {
    readonly text: string;
    readonly savedAt: string;
}

const parseStoredDraft = (raw: string | null): StoredDraft | null => {
    if (raw === null || raw.trim() === '') return null;
    try {
        const parsed: unknown = JSON.parse(raw);
        if (
            typeof parsed === 'object' &&
            parsed !== null &&
            'text' in parsed &&
            typeof parsed.text === 'string' &&
            'savedAt' in parsed &&
            typeof parsed.savedAt === 'string'
        ) {
            return { text: parsed.text, savedAt: parsed.savedAt };
        }
        return null;
    } catch {
        return null;
    }
};

export interface LocalDraftHandle {
    readonly initialText: string;
    readonly savedAt: string | null;
    readonly hasSavedDraft: boolean;
    readonly saveDraft: (text: string) => void;
    readonly clearDraft: () => void;
}

/** Local-only draft persistence backed by `HostBridge.storage` (works offline and in guest mode). */
export const useLocalDraft = (fallbackText: string): LocalDraftHandle => {
    const host = useHost();
    const [stored, setStored] = useState<StoredDraft | null>(() =>
        parseStoredDraft(host.storage.readLocal(DRAFT_STORAGE_KEY))
    );

    const saveDraft = useCallback(
        (text: string) => {
            const next: StoredDraft = {
                text,
                savedAt: new Date().toISOString(),
            };
            host.storage.writeLocal(DRAFT_STORAGE_KEY, JSON.stringify(next));
            setStored(next);
            host.ui.haptic.notify('success');
        },
        [host]
    );

    const clearDraft = useCallback(() => {
        host.storage.removeLocal(DRAFT_STORAGE_KEY);
        setStored(null);
        host.ui.haptic.selection();
    }, [host]);

    return {
        initialText: stored?.text ?? fallbackText,
        savedAt: stored?.savedAt ?? null,
        hasSavedDraft: stored !== null,
        saveDraft,
        clearDraft,
    };
};
