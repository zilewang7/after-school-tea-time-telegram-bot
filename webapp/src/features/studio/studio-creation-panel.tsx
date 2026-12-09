import { useCallback, useMemo, useState } from 'react';
import type { StudioCloudEngineAvailability, StudioWorkflowView } from '../../contracts';
import { useHost } from '../../host';
import { buildPicRequest } from './pic-request';
import { PicForm } from './pic-form';
import { ReferencePickerSheet } from './reference-picker-sheet';
import type { StudioCreationTab } from './studio-form-state';
import { formCard } from './studio-form.module.css';
import type { ReferenceSlotSpec } from './studio-reference';
import { StudioSubmitBar } from './studio-submit-bar';
import { resolveWorkflow, workflowsOfKind } from './studio-workflows';
import type { ReferenceCandidate, StudioDraftsHandle } from './use-studio-drafts';
import type { StudioJobsHandle } from './use-studio-jobs';
import { buildVidRequest } from './vid-request';
import { VidForm } from './vid-form';

export interface StudioCreationPanelProps {
    readonly chatId: number;
    readonly creationTab: StudioCreationTab;
    readonly drafts: StudioDraftsHandle;
    readonly jobs: StudioJobsHandle;
    readonly workflows: readonly StudioWorkflowView[];
    readonly cloudEngines: readonly StudioCloudEngineAvailability[];
    readonly isOwner: boolean;
    /** Non-null when the backend would refuse every submit (not configured, image switch off). */
    readonly blockedReason: string | null;
}

/** Parameter form for the active creation tab, reference picker, validation and submit wiring. */
export const StudioCreationPanel = ({
    chatId,
    creationTab,
    drafts,
    jobs,
    workflows,
    cloudEngines,
    isOwner,
    blockedReason,
}: StudioCreationPanelProps) => {
    const host = useHost();
    const [pickerSpec, setPickerSpec] = useState<ReferenceSlotSpec | null>(null);
    const [showValidation, setShowValidation] = useState(false);
    const { picForm, vidForm, updatePic, updateVid, deliverToChat, setDeliverToChat, resetForm, attachReference } =
        drafts;

    const imageCandidates = useMemo(() => workflowsOfKind(workflows, 'image'), [workflows]);
    const videoCandidates = useMemo(() => workflowsOfKind(workflows, 'video'), [workflows]);
    const picWorkflow = useMemo(
        () => resolveWorkflow(imageCandidates, picForm.workflowId),
        [imageCandidates, picForm.workflowId]
    );
    const vidWorkflow = useMemo(
        () => resolveWorkflow(videoCandidates, vidForm.workflowId),
        [videoCandidates, vidForm.workflowId]
    );

    const buildResult = useMemo(
        () =>
            creationTab === 'pic'
                ? buildPicRequest({ form: picForm, workflow: picWorkflow, deliverToChat })
                : buildVidRequest({ form: vidForm, workflow: vidWorkflow, deliverToChat }),
        [creationTab, deliverToChat, picForm, picWorkflow, vidForm, vidWorkflow]
    );

    const messages = useMemo(() => {
        const list: string[] = [];
        if (blockedReason !== null) list.push(blockedReason);
        if (showValidation && !buildResult.ok) list.push(...buildResult.errors);
        if (jobs.submitError !== null) list.push(jobs.submitError);
        return list;
    }, [blockedReason, buildResult, jobs.submitError, showValidation]);

    const { submit, clearSubmitError } = jobs;
    const handleSubmit = useCallback(() => {
        if (blockedReason !== null) return;
        if (!buildResult.ok) {
            setShowValidation(true);
            host.ui.haptic.notify('error');
            return;
        }
        setShowValidation(false);
        submit(buildResult.request);
    }, [blockedReason, buildResult, host.ui.haptic, submit]);

    const handleReset = useCallback(() => {
        void host.ui
            .confirm({
                title: '重置参数',
                message: creationTab === 'pic' ? '清空画图表单的提示词与全部参数？' : '清空视频表单的简述与全部参数？',
                confirmLabel: '重置',
                cancelLabel: '保留',
                level: 'L1',
            })
            .then((result) => {
                if (!result.confirmed) return;
                resetForm(creationTab);
                setShowValidation(false);
                clearSubmitError();
                host.ui.haptic.notify('success');
            });
    }, [clearSubmitError, creationTab, host.ui, resetForm]);

    const handleOpenPicker = useCallback(
        (spec: ReferenceSlotSpec) => {
            host.ui.haptic.impact('light');
            setPickerSpec(spec);
        },
        [host.ui.haptic]
    );
    const handleClosePicker = useCallback(() => {
        setPickerSpec(null);
    }, []);
    const handlePick = useCallback(
        (candidate: ReferenceCandidate): string | null => {
            if (pickerSpec === null) return null;
            const reason = attachReference(creationTab, pickerSpec, candidate);
            if (reason === null) {
                host.ui.haptic.notify('success');
                setPickerSpec(null);
            }
            return reason;
        },
        [attachReference, creationTab, host.ui.haptic, pickerSpec]
    );

    return (
        <section className={formCard} aria-label={creationTab === 'pic' ? '画图参数' : '视频参数'}>
            {creationTab === 'pic' ? (
                <PicForm
                    form={picForm}
                    onChange={updatePic}
                    isOwner={isOwner}
                    cloudEngines={cloudEngines}
                    candidates={imageCandidates}
                    workflow={picWorkflow}
                    onAddReference={handleOpenPicker}
                />
            ) : (
                <VidForm
                    form={vidForm}
                    onChange={updateVid}
                    candidates={videoCandidates}
                    workflow={vidWorkflow}
                    onAddReference={handleOpenPicker}
                />
            )}
            <StudioSubmitBar
                deliverToChat={deliverToChat}
                onDeliverChange={setDeliverToChat}
                enabled={blockedReason === null}
                loading={jobs.submitPending}
                onSubmit={handleSubmit}
                onReset={handleReset}
                messages={messages}
            />
            <ReferencePickerSheet
                open={pickerSpec !== null}
                chatId={chatId}
                slotLabel={pickerSpec?.label ?? '参考图'}
                onClose={handleClosePicker}
                onPick={handlePick}
            />
        </section>
    );
};
