/**
 * Pure request parsing & validation for `/api/chats/:chatId/studio/generate`
 * (Phase 3 Slice 3B).
 *
 * Enforces the 10-param `/pic` and 13-param `/vid` constraints, strict
 * `referenceMessages`-only reference inputs (no base64 upload), and engine
 * normalization.
 */
import type { GenerationOptionValue } from '../../services/comfy-forward-service.js';
import type { VidMode } from '../../shared/vid-mode.js';
import {
    isCloudStudioEngine,
    isStudioEngine,
    type StudioEngine,
    type StudioGenerateRequest,
    type StudioMediaKind,
    type StudioReferenceMessage,
} from '../../shared/contracts/studio/studio.js';
import { isJsonRecord } from '../json.js';
import { checkBodyKeys, invalid } from '../request.js';

const GENERATE_BODY_KEYS: ReadonlySet<string> = new Set([
    'kind',
    'engine',
    'workflowId',
    'prompt',
    'negativePrompt',
    'negativePromptOverride',
    'spoiler',
    'deliverToChat',
    'options',
    'referenceMessages',
]);

const OPTION_KEYS: ReadonlySet<string> = new Set([
    'seed',
    'steps',
    'cfg',
    'batchSize',
    'megapixels',
    'width',
    'height',
    'samplerName',
    'scheduler',
    'aspectMode',
    'mode',
    'shots',
    'raw',
    'durationSeconds',
    'loraStrength',
    'refImageSize',
    'lowVram',
    'aspectRatio',
]);

const REFERENCE_KEYS: ReadonlySet<string> = new Set(['slot', 'messageId', 'mediaIndex']);
const REFERENCE_SLOTS: ReadonlySet<string> = new Set([
    'input_image',
    'first_frame',
    'last_frame',
    'reference_images',
]);
const ASPECT_MODES: ReadonlySet<string> = new Set(['auto', 'input', 'landscape']);
const VID_MODES: ReadonlySet<string> = new Set(['auto', 't2va', 'i2va', 'fl2va', 'ref2va']);
const REF_IMAGE_SIZES: ReadonlySet<string> = new Set(['match', 'max']);
const ASPECT_RATIO_PATTERN = /^(\d{1,3}):(\d{1,3})$/;

const MAX_PROMPT_LENGTH = 10_000;
const MAX_WORKFLOW_ID_LENGTH = 128;
const MAX_STRING_OPTION_LENGTH = 64;
const MAX_REFERENCE_MESSAGES = 9;
const VID_SIZE_GRID = 32;

export const STUDIO_LIMITS = {
    picSteps: [1, 100] as const,
    picCfg: [0, 100] as const,
    picBatchSize: [1, 8] as const,
    picMegapixels: [0.1, 4] as const,
    vidDurationSeconds: [1, 15] as const,
    vidShots: [1, 5] as const,
    vidLoraStrength: [0, 2] as const,
    vidSizeGrid: 32 as const,
};

export interface ParsedStudioGenerateInput {
    readonly kind: StudioMediaKind;
    readonly engine: StudioEngine;
    readonly workflowId: string;
    readonly prompt: string;
    readonly negativePrompt: string | null;
    readonly negativePromptOverride: boolean;
    readonly spoiler: boolean;
    readonly deliverToChat: boolean;
    readonly comfyOptions: Record<string, GenerationOptionValue>;
    readonly storedOptions: Record<string, number | string | boolean>;
    readonly vidMode: VidMode;
    readonly vidShots: number | null;
    readonly vidRaw: boolean;
    readonly referenceMessages: readonly StudioReferenceMessage[];
}

const checkNumberInRange = (value: unknown, name: string, min: number, max: number, integer: boolean): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw invalid(`${name} 必须是数字`);
    }
    if (integer && !Number.isSafeInteger(value)) {
        throw invalid(`${name} 必须是整数`);
    }
    if (value < min || value > max) {
        throw invalid(`${name} 必须在 ${min} 到 ${max} 之间`);
    }
    return value;
};

const checkOptionalStringOption = (value: unknown, name: string): string => {
    if (typeof value !== 'string') throw invalid(`${name} 必须是字符串`);
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.length > MAX_STRING_OPTION_LENGTH) {
        throw invalid(`${name} 长度必须在 1 到 ${MAX_STRING_OPTION_LENGTH} 之间`);
    }
    return trimmed;
};

const parseReferenceMessages = (raw: unknown): readonly StudioReferenceMessage[] => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw invalid('referenceMessages 必须是数组');
    if (raw.length > MAX_REFERENCE_MESSAGES) {
        throw invalid(`referenceMessages 最多支持 ${MAX_REFERENCE_MESSAGES} 张参考图`);
    }
    const result: StudioReferenceMessage[] = [];
    for (const item of raw) {
        if (!isJsonRecord(item)) throw invalid('referenceMessages 元素必须是对象');
        checkBodyKeys(item, REFERENCE_KEYS, ['slot', 'messageId']);
        const slot = item.slot;
        if (typeof slot !== 'string' || !REFERENCE_SLOTS.has(slot)) {
            throw invalid('referenceMessages.slot 不合法');
        }
        const messageId = item.messageId;
        if (typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || messageId < 1) {
            throw invalid('referenceMessages.messageId 必须是正整数');
        }
        let mediaIndex: number | undefined;
        if (item.mediaIndex !== undefined) {
            if (typeof item.mediaIndex !== 'number' || !Number.isSafeInteger(item.mediaIndex) || item.mediaIndex < 0) {
                throw invalid('referenceMessages.mediaIndex 必须是非负整数');
            }
            mediaIndex = item.mediaIndex;
        }
        const typedSlot: StudioReferenceMessage['slot'] =
            slot === 'first_frame'
                ? 'first_frame'
                : slot === 'last_frame'
                  ? 'last_frame'
                  : slot === 'reference_images'
                    ? 'reference_images'
                    : 'input_image';
        result.push({
            slot: typedSlot,
            messageId,
            ...(mediaIndex === undefined ? {} : { mediaIndex }),
        });
    }
    return result;
};

const parseVidMode = (raw: unknown): VidMode => {
    if (raw === undefined) return 'auto';
    if (raw === 'auto' || raw === 't2va' || raw === 'i2va' || raw === 'fl2va' || raw === 'ref2va') {
        return raw;
    }
    throw invalid(`mode 只能是 ${[...VID_MODES].join(' / ')}`);
};

export const parseStudioGenerateBody = (body: Record<string, unknown>): ParsedStudioGenerateInput => {
    checkBodyKeys(body, GENERATE_BODY_KEYS, ['kind', 'prompt']);

    const kind = body.kind;
    if (kind !== 'image' && kind !== 'video') {
        throw invalid('kind 必须是 image 或 video');
    }

    let engine: StudioEngine = 'comfy';
    if (body.engine !== undefined) {
        if (typeof body.engine !== 'string' || !isStudioEngine(body.engine)) {
            throw invalid('engine 不合法');
        }
        engine = body.engine;
    }
    if (kind === 'video' && engine !== 'comfy') {
        throw invalid('视频生成仅支持 comfy 引擎');
    }

    const rawWorkflowId = body.workflowId;
    let workflowId: string;
    if (rawWorkflowId === undefined && isCloudStudioEngine(engine)) {
        workflowId = engine;
    } else {
        if (typeof rawWorkflowId !== 'string') throw invalid('workflowId 必须是字符串');
        workflowId = rawWorkflowId.trim();
        if (workflowId === '' || workflowId.length > MAX_WORKFLOW_ID_LENGTH) {
            throw invalid('workflowId 不能为空且不能超过 128 字符');
        }
    }

    const rawPrompt = body.prompt;
    if (typeof rawPrompt !== 'string') throw invalid('prompt 必须是字符串');
    const prompt = rawPrompt.trim();
    if (prompt === '') throw invalid('请给出提示词');
    if (prompt.length > MAX_PROMPT_LENGTH) {
        throw invalid(`提示词不能超过 ${MAX_PROMPT_LENGTH} 字`);
    }

    let negativePrompt: string | null = null;
    if (body.negativePrompt !== undefined && body.negativePrompt !== null) {
        if (typeof body.negativePrompt !== 'string') throw invalid('negativePrompt 必须是字符串');
        const trimmed = body.negativePrompt.trim();
        if (trimmed.length > MAX_PROMPT_LENGTH) {
            throw invalid(`负面提示词不能超过 ${MAX_PROMPT_LENGTH} 字`);
        }
        negativePrompt = trimmed === '' ? null : trimmed;
    }

    if (body.negativePromptOverride !== undefined && typeof body.negativePromptOverride !== 'boolean') {
        throw invalid('negativePromptOverride 必须是布尔值');
    }
    if (body.spoiler !== undefined && typeof body.spoiler !== 'boolean') {
        throw invalid('spoiler 必须是布尔值');
    }
    if (body.deliverToChat !== undefined && typeof body.deliverToChat !== 'boolean') {
        throw invalid('deliverToChat 必须是布尔值');
    }

    const referenceMessages = parseReferenceMessages(body.referenceMessages);
    if (engine === 'picgrok' && referenceMessages.length > 0) {
        throw invalid('/picgrok 仅支持纯文字描述，不支持参考图');
    }

    const comfyOptions: Record<string, GenerationOptionValue> = {};
    const storedOptions: Record<string, number | string | boolean> = {};
    let vidMode: VidMode = 'auto';
    let vidShots: number | null = null;
    let vidRaw = false;

    if (body.options !== undefined && body.options !== null) {
        if (!isJsonRecord(body.options)) throw invalid('options 必须是对象');
        checkBodyKeys(body.options, OPTION_KEYS);
        const opts = body.options;

        if (opts.seed !== undefined) {
            const seed = checkNumberInRange(opts.seed, 'seed', 0, Number.MAX_SAFE_INTEGER, true);
            comfyOptions.seed = seed;
            storedOptions.seed = seed;
        }
        if (opts.steps !== undefined) {
            const steps = checkNumberInRange(opts.steps, 'steps', 1, 100, true);
            comfyOptions.steps = steps;
            storedOptions.steps = steps;
        }
        if (opts.cfg !== undefined) {
            const cfg = checkNumberInRange(opts.cfg, 'cfg', 0, 100, false);
            comfyOptions.cfg = cfg;
            storedOptions.cfg = cfg;
        }
        if (opts.batchSize !== undefined) {
            const batchSize = checkNumberInRange(opts.batchSize, 'batchSize', 1, 8, true);
            comfyOptions.batch_size = batchSize;
            storedOptions.batchSize = batchSize;
        }
        if (opts.megapixels !== undefined) {
            const megapixels = checkNumberInRange(opts.megapixels, 'megapixels', 0.1, 4, false);
            comfyOptions.megapixels = megapixels;
            storedOptions.megapixels = megapixels;
        }
        if (opts.width !== undefined || opts.height !== undefined) {
            if (opts.width === undefined || opts.height === undefined) {
                throw invalid('width 和 height 必须成对提供');
            }
            const width = checkNumberInRange(opts.width, 'width', 64, 4096, true);
            const height = checkNumberInRange(opts.height, 'height', 64, 4096, true);
            if (kind === 'video' && (width % VID_SIZE_GRID !== 0 || height % VID_SIZE_GRID !== 0)) {
                throw invalid(`视频宽高必须是 ${VID_SIZE_GRID} 的倍数`);
            }
            comfyOptions.width = width;
            comfyOptions.height = height;
            storedOptions.width = width;
            storedOptions.height = height;
        }
        if (opts.samplerName !== undefined) {
            const samplerName = checkOptionalStringOption(opts.samplerName, 'samplerName');
            comfyOptions.sampler_name = samplerName;
            storedOptions.samplerName = samplerName;
        }
        if (opts.scheduler !== undefined) {
            const scheduler = checkOptionalStringOption(opts.scheduler, 'scheduler');
            comfyOptions.scheduler = scheduler;
            storedOptions.scheduler = scheduler;
        }
        if (opts.aspectMode !== undefined) {
            if (typeof opts.aspectMode !== 'string' || !ASPECT_MODES.has(opts.aspectMode)) {
                throw invalid('aspectMode 只能是 auto / input / landscape');
            }
            comfyOptions.aspect_mode = opts.aspectMode;
            storedOptions.aspectMode = opts.aspectMode;
        }
        if (opts.mode !== undefined) {
            vidMode = parseVidMode(opts.mode);
            storedOptions.mode = vidMode;
        }
        if (opts.shots !== undefined) {
            vidShots = checkNumberInRange(opts.shots, 'shots', 1, 5, true);
            storedOptions.shots = vidShots;
        }
        if (opts.raw !== undefined) {
            if (typeof opts.raw !== 'boolean') throw invalid('raw 必须是布尔值');
            vidRaw = opts.raw;
            storedOptions.raw = vidRaw;
        }
        if (opts.durationSeconds !== undefined) {
            const durationSeconds = checkNumberInRange(opts.durationSeconds, 'durationSeconds', 1, 15, true);
            comfyOptions.duration_seconds = durationSeconds;
            storedOptions.durationSeconds = durationSeconds;
        }
        if (opts.loraStrength !== undefined) {
            const loraStrength = checkNumberInRange(opts.loraStrength, 'loraStrength', 0, 2, false);
            comfyOptions.lora_strength = loraStrength;
            storedOptions.loraStrength = loraStrength;
        }
        if (opts.refImageSize !== undefined) {
            if (typeof opts.refImageSize !== 'string' || !REF_IMAGE_SIZES.has(opts.refImageSize)) {
                throw invalid('refImageSize 只能是 match / max');
            }
            comfyOptions.ref_image_size = opts.refImageSize;
            storedOptions.refImageSize = opts.refImageSize;
        }
        if (opts.lowVram !== undefined) {
            if (typeof opts.lowVram !== 'boolean') throw invalid('lowVram 必须是布尔值');
            comfyOptions.low_vram = opts.lowVram;
            storedOptions.lowVram = opts.lowVram;
        }
        if (opts.aspectRatio !== undefined) {
            const ratio = checkOptionalStringOption(opts.aspectRatio, 'aspectRatio');
            const matched = ASPECT_RATIO_PATTERN.exec(ratio);
            if (matched === null || Number(matched[1]) < 1 || Number(matched[2]) < 1) {
                throw invalid('aspectRatio 格式必须为 宽:高（如 16:9）');
            }
            comfyOptions.aspect_ratio = ratio;
            storedOptions.aspectRatio = ratio;
        }
    }

    return {
        kind,
        engine,
        workflowId,
        prompt,
        negativePrompt,
        negativePromptOverride: body.negativePromptOverride === true,
        spoiler: body.spoiler !== false,
        deliverToChat: body.deliverToChat === true,
        comfyOptions,
        storedOptions,
        vidMode,
        vidShots,
        vidRaw,
        referenceMessages,
    };
};

/** Type helper ensuring contract alignment with `StudioGenerateRequest`. */
export type StudioGenerateBodyContract = StudioGenerateRequest;
