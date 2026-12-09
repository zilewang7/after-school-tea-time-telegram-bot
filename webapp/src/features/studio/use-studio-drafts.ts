import { useCallback, useState } from 'react';
import type { StudioGenerationItemView, StudioMediaKind, StudioWorkflowView } from '../../contracts';
import {
    createInitialPicForm,
    createInitialVidForm,
    type PicFormState,
    type StudioCreationTab,
    type StudioReferenceItem,
    type StudioTab,
    type VidFormState,
} from './studio-form-state';
import {
    addReferenceItem,
    planPicReferenceSlots,
    planVidReferenceSlots,
    type ReferenceSlotSpec,
} from './studio-reference';
import { picFormFromItem, vidFormFromItem } from './studio-reuse';
import { resolveWorkflow, workflowsOfKind } from './studio-workflows';

export type ReferenceCandidate = Omit<StudioReferenceItem, 'key' | 'slot'>;

export interface StudioDraftsHandle {
    readonly tab: StudioTab;
    /** The form shown in the creation column: the open tab, or the last one while the gallery is open. */
    readonly creationTab: StudioCreationTab;
    readonly selectTab: (next: StudioTab) => void;
    readonly picForm: PicFormState;
    readonly vidForm: VidFormState;
    readonly updatePic: (patch: Partial<PicFormState>) => void;
    readonly updateVid: (patch: Partial<VidFormState>) => void;
    readonly deliverToChat: boolean;
    readonly setDeliverToChat: (next: boolean) => void;
    readonly resetForm: (kind: StudioCreationTab) => void;
    readonly applyReuse: (item: StudioGenerationItemView, lockSeed: boolean, isOwner?: boolean) => void;
    readonly clearUnlockedSeed: (kind: StudioMediaKind) => void;
    /** Returns a Chinese reason when the reference cannot be attached. */
    readonly attachReference: (
        target: StudioCreationTab,
        spec: ReferenceSlotSpec,
        candidate: ReferenceCandidate
    ) => string | null;
    readonly attachFromGallery: (
        item: StudioGenerationItemView,
        workflows: readonly StudioWorkflowView[]
    ) => string | null;
}

export const referenceCandidateOfItem = (item: StudioGenerationItemView): ReferenceCandidate | null =>
    item.sentMessageId === null
        ? null
        : {
              messageId: item.sentMessageId,
              thumbnailUrl: item.media[0]?.url ?? null,
              label: `${item.creatorName} 的作品`,
          };

/** Page-level drafts so both forms survive tab switches and gallery round trips. */
export const useStudioDrafts = (): StudioDraftsHandle => {
    const [tab, setTab] = useState<StudioTab>('pic');
    const [lastCreationTab, setLastCreationTab] = useState<StudioCreationTab>('pic');
    const [picForm, setPicForm] = useState<PicFormState>(createInitialPicForm);
    const [vidForm, setVidForm] = useState<VidFormState>(createInitialVidForm);
    const [deliverToChat, setDeliverToChat] = useState(true);

    const selectTab = useCallback((next: StudioTab) => {
        setTab(next);
        if (next !== 'gallery') setLastCreationTab(next);
    }, []);

    const updatePic = useCallback((patch: Partial<PicFormState>) => {
        setPicForm((previous) => ({ ...previous, ...patch }));
    }, []);

    const updateVid = useCallback((patch: Partial<VidFormState>) => {
        setVidForm((previous) => ({ ...previous, ...patch }));
    }, []);

    const resetForm = useCallback((kind: StudioCreationTab) => {
        if (kind === 'pic') {
            setPicForm(createInitialPicForm());
        } else {
            setVidForm(createInitialVidForm());
        }
    }, []);

    const applyReuse = useCallback(
        (item: StudioGenerationItemView, lockSeed: boolean, isOwner = false) => {
            if (item.kind === 'image') {
                setPicForm(picFormFromItem(item, { lockSeed, isOwner }));
                selectTab('pic');
            } else {
                setVidForm(vidFormFromItem(item, { lockSeed, isOwner }));
                selectTab('vid');
            }
        },
        [selectTab]
    );

    const clearUnlockedSeed = useCallback((kind: StudioMediaKind) => {
        if (kind === 'image') {
            setPicForm((previous) => (previous.seedLocked ? previous : { ...previous, seed: '' }));
        } else {
            setVidForm((previous) => (previous.seedLocked ? previous : { ...previous, seed: '' }));
        }
    }, []);

    const attachReference = useCallback(
        (target: StudioCreationTab, spec: ReferenceSlotSpec, candidate: ReferenceCandidate): string | null => {
            const current = target === 'pic' ? picForm.references : vidForm.references;
            const result = addReferenceItem(current, spec, candidate);
            if (!result.ok) return result.reason;
            if (target === 'pic') {
                updatePic({ references: result.references });
            } else {
                updateVid({ references: result.references });
            }
            return null;
        },
        [picForm.references, updatePic, updateVid, vidForm.references]
    );

    const attachToPic = useCallback(
        (candidate: ReferenceCandidate, workflows: readonly StudioWorkflowView[]): string | null => {
            const candidates = workflowsOfKind(workflows, 'image');
            const current = resolveWorkflow(candidates, picForm.workflowId);
            let slots = planPicReferenceSlots(current);
            let workflowId = picForm.workflowId;
            // A text-to-image workflow ignores references, so switch to an edit workflow
            if (slots.length === 0) {
                const editWorkflow =
                    candidates.find((workflow) => workflow.inputImageRequired) ??
                    candidates.find((workflow) => workflow.acceptedInputs.includes('input_image'));
                if (editWorkflow === undefined) return '没有可接受参考图的画图工作流';
                workflowId = editWorkflow.id;
                slots = planPicReferenceSlots(editWorkflow);
            }
            const spec = slots[0];
            if (spec === undefined) return '没有可接受参考图的画图工作流';
            const result = addReferenceItem(picForm.references, spec, candidate);
            if (!result.ok) return result.reason;
            updatePic({ workflowId, references: result.references });
            selectTab('pic');
            return null;
        },
        [picForm.references, picForm.workflowId, selectTab, updatePic]
    );

    const attachToVid = useCallback(
        (candidate: ReferenceCandidate, workflows: readonly StudioWorkflowView[]): string | null => {
            const current = resolveWorkflow(workflowsOfKind(workflows, 'video'), vidForm.workflowId);
            const slots = planVidReferenceSlots(current, vidForm.mode);
            const spec = slots.find(
                (slot) => vidForm.references.filter((item) => item.slot === slot.slot).length < slot.capacity
            );
            if (spec === undefined) {
                return slots.length === 0
                    ? '当前视频模式不接受参考图，请先切换到 auto / i2va / fl2va / ref2va'
                    : '参考图槽位已满，请先移除一张';
            }
            const result = addReferenceItem(vidForm.references, spec, candidate);
            if (!result.ok) return result.reason;
            updateVid({ references: result.references });
            selectTab('vid');
            return null;
        },
        [selectTab, updateVid, vidForm.mode, vidForm.references, vidForm.workflowId]
    );

    const attachFromGallery = useCallback(
        (item: StudioGenerationItemView, workflows: readonly StudioWorkflowView[]): string | null => {
            const candidate = referenceCandidateOfItem(item);
            if (candidate === null) return '该作品没有发送到群里，无法按消息引用';
            return lastCreationTab === 'pic' ? attachToPic(candidate, workflows) : attachToVid(candidate, workflows);
        },
        [attachToPic, attachToVid, lastCreationTab]
    );

    return {
        tab,
        creationTab: tab === 'gallery' ? lastCreationTab : tab,
        selectTab,
        picForm,
        vidForm,
        updatePic,
        updateVid,
        deliverToChat,
        setDeliverToChat,
        resetForm,
        applyReuse,
        clearUnlockedSeed,
        attachReference,
        attachFromGallery,
    };
};
