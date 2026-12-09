import { match } from 'ts-pattern';
import type { StudioEngine, StudioWorkflowView } from '../../contracts';
import type { StudioReferenceItem, StudioReferenceSlot, StudioVidMode } from './studio-form-state';

/** Backend cap on `referenceMessages` per request. */
export const MAX_REFERENCE_MESSAGES = 9;

export interface ReferenceSlotSpec {
    readonly slot: StudioReferenceSlot;
    readonly label: string;
    readonly capacity: number;
    readonly required: boolean;
    readonly hint: string | null;
}

export const workflowAccepts = (workflow: StudioWorkflowView, input: string): boolean =>
    workflow.acceptedInputs.includes(input);

/**
 * Plan `/pic` reference slots for either a ComfyUI workflow or an Owner cloud
 * engine (`picbanana`/`picgpt` accept up to 9 optional references; `picgrok` is
 * prompt-only).
 */
export const planPicReferenceSlots = (
    workflow: StudioWorkflowView | null,
    engine: StudioEngine = 'comfy'
): readonly ReferenceSlotSpec[] => {
    if (engine === 'picgrok') return [];
    if (engine === 'picbanana' || engine === 'picgpt') {
        return [
            {
                slot: 'reference_images',
                label: '参考图',
                capacity: MAX_REFERENCE_MESSAGES,
                required: false,
                hint: '可选；支持引用群内图片用于风格参考或图像编辑',
            },
        ];
    }
    if (workflow === null) return [];
    if (!workflow.inputImageRequired && !workflowAccepts(workflow, 'input_image')) return [];
    return [
        {
            slot: 'input_image',
            label: '参考图',
            capacity: 1,
            required: workflow.inputImageRequired,
            hint: workflow.inputImageRequired ? '改图工作流必须引用一张图片' : '可选；后端只在改图类工作流中读取参考图',
        },
    ];
};

/** Mirrors `imageCapacityOf` in vid-request-builder for the reference-conditioned modes. */
const referenceCapacityOf = (workflow: StudioWorkflowView, mode: 'auto' | 'ref2va'): number => {
    if (workflowAccepts(workflow, 'reference_images')) return MAX_REFERENCE_MESSAGES;
    if (mode === 'auto' && workflowAccepts(workflow, 'first_frame')) {
        return workflowAccepts(workflow, 'last_frame') ? 2 : 1;
    }
    return workflowAccepts(workflow, 'input_image') ? 1 : 0;
};

export const planVidReferenceSlots = (
    workflow: StudioWorkflowView | null,
    mode: StudioVidMode
): readonly ReferenceSlotSpec[] => {
    if (workflow === null) return [];
    return match(mode)
        .with('t2va', (): readonly ReferenceSlotSpec[] => [])
        .with('i2va', (): readonly ReferenceSlotSpec[] => [
            { slot: 'first_frame', label: '首帧', capacity: 1, required: true, hint: '锁定视频第一帧' },
        ])
        .with('fl2va', (): readonly ReferenceSlotSpec[] => [
            { slot: 'first_frame', label: '首帧', capacity: 1, required: true, hint: '锁定视频第一帧' },
            { slot: 'last_frame', label: '尾帧', capacity: 1, required: true, hint: '锁定视频最后一帧' },
        ])
        .with('auto', 'ref2va', (referenceMode): readonly ReferenceSlotSpec[] => {
            const capacity = referenceCapacityOf(workflow, referenceMode);
            if (capacity === 0) return [];
            return [
                {
                    slot: 'reference_images',
                    label: '参考图',
                    capacity,
                    required: workflow.inputImageRequired,
                    hint:
                        referenceMode === 'auto'
                            ? '可选；auto 模式按图片数量自动决定首帧或参考图条件'
                            : '约束角色、外观和场景，不锁定画面帧',
                },
            ];
        })
        .exhaustive();
};

/** References that the current slot plan actually sends, in slot order and within capacity. */
export const selectActiveReferences = (
    references: readonly StudioReferenceItem[],
    slots: readonly ReferenceSlotSpec[]
): readonly StudioReferenceItem[] =>
    slots.flatMap((spec) => references.filter((item) => item.slot === spec.slot).slice(0, spec.capacity));

export type AddReferenceResult =
    | { readonly ok: true; readonly references: readonly StudioReferenceItem[] }
    | { readonly ok: false; readonly reason: string };

export const addReferenceItem = (
    references: readonly StudioReferenceItem[],
    spec: ReferenceSlotSpec,
    candidate: Omit<StudioReferenceItem, 'key' | 'slot'>
): AddReferenceResult => {
    const inSlot = references.filter((item) => item.slot === spec.slot);
    if (inSlot.some((item) => item.messageId === candidate.messageId)) {
        return { ok: false, reason: `#${candidate.messageId} 已在「${spec.label}」中` };
    }
    const nextItem: StudioReferenceItem = {
        ...candidate,
        slot: spec.slot,
        key: `${spec.slot}-${candidate.messageId}`,
    };
    // A single-image slot swaps its picture instead of refusing
    if (spec.capacity === 1) {
        return { ok: true, references: [...references.filter((item) => item.slot !== spec.slot), nextItem] };
    }
    if (inSlot.length >= spec.capacity) {
        return { ok: false, reason: `「${spec.label}」最多引用 ${spec.capacity} 张` };
    }
    if (references.length >= MAX_REFERENCE_MESSAGES) {
        return { ok: false, reason: `最多引用 ${MAX_REFERENCE_MESSAGES} 张参考图` };
    }
    return { ok: true, references: [...references, nextItem] };
};

export const removeReferenceItem = (
    references: readonly StudioReferenceItem[],
    key: string
): readonly StudioReferenceItem[] => references.filter((item) => item.key !== key);

export type ParsedMessageReference =
    | { readonly ok: true; readonly messageId: number }
    | { readonly ok: false; readonly reason: string };

const PLAIN_MESSAGE_PATTERN = /^#?(\d{1,15})$/;
// t.me/c/<internalId>/[<thread>/]<message> or t.me/<username>/[<thread>/]<message>
const LINK_MESSAGE_PATTERN =
    /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:c\/(\d+)|[A-Za-z][A-Za-z0-9_]{2,63})\/(?:\d+\/)?(\d{1,15})\/?(?:\?\S*)?$/;

const toMessageId = (digits: string | undefined): ParsedMessageReference => {
    const value = Number(digits);
    if (digits === undefined || !Number.isSafeInteger(value) || value < 1) {
        return { ok: false, reason: '消息编号必须是正整数' };
    }
    return { ok: true, messageId: value };
};

/** Accepts `#4688`, `4688`, `t.me/c/<id>/4688` (same chat only) and `t.me/<username>/4688`. */
export const parseMessageReferenceInput = (rawInput: string, chatId: number): ParsedMessageReference => {
    const input = rawInput.trim();
    if (input === '') return { ok: false, reason: '请输入消息编号或消息链接' };

    const plain = PLAIN_MESSAGE_PATTERN.exec(input);
    if (plain !== null) return toMessageId(plain[1]);

    const link = LINK_MESSAGE_PATTERN.exec(input);
    if (link === null) {
        return { ok: false, reason: '无法识别，请输入 #编号 或 t.me 消息链接' };
    }
    const internalChatId = link[1];
    if (internalChatId !== undefined && String(chatId) !== `-100${internalChatId}`) {
        return { ok: false, reason: '该链接不属于本群，只能引用本群消息' };
    }
    return toMessageId(link[2]);
};
