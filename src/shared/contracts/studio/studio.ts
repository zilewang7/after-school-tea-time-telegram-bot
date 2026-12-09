/**
 * Visual creation studio (/pic & /vid) DTOs shared between the panel API and
 * the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { MediaAttachment } from '../core/common.js';

export type StudioWorkflowKind =
    | 'text-to-image'
    | 'image-edit'
    | 'text-to-video'
    | 'image-to-video'
    | 'reference-to-video';

export type StudioMediaKind = 'image' | 'video';

export const STUDIO_ENGINES = ['comfy', 'picbanana', 'picgpt', 'picgrok'] as const;

export type StudioEngine = (typeof STUDIO_ENGINES)[number];

export type CloudStudioEngine = Exclude<StudioEngine, 'comfy'>;

export interface StudioCloudEngineAvailability {
    readonly engine: CloudStudioEngine;
    readonly label: string;
    readonly configured: boolean;
    readonly supportsReferences: boolean;
    readonly maxReferences: number;
}

const STUDIO_ENGINE_SET: ReadonlySet<string> = new Set(STUDIO_ENGINES);

export const isStudioEngine = (value: string): value is StudioEngine => STUDIO_ENGINE_SET.has(value);

/** Cloud-paid engines are restricted to Owner (Decision 3A). */
export const isCloudStudioEngine = (engine: StudioEngine): engine is CloudStudioEngine => engine !== 'comfy';

export type StudioJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export const STUDIO_GALLERY_LIMIT_DEFAULT = 20;
export const STUDIO_GALLERY_LIMIT_MAX = 50;

export interface StudioWorkflowView {
    readonly id: string;
    readonly name: string;
    readonly kind: StudioWorkflowKind;
    readonly mediaKind: StudioMediaKind;
    readonly inputImageRequired: boolean;
    readonly acceptedInputs: readonly string[];
    readonly defaultOptions: Readonly<Record<string, number | string | boolean>>;
}

export interface StudioMetaResponse {
    readonly configured: boolean;
    readonly health: {
        readonly ok: boolean;
        readonly reason: string | null;
        readonly queue: { readonly running: number; readonly pending: number } | null;
        readonly checkedAt: string;
    };
    readonly workflows: readonly StudioWorkflowView[];
    /** Paid cloud image engines and their configuration status (Owner only). */
    readonly cloudEngines?: readonly StudioCloudEngineAvailability[];
    readonly limits: {
        readonly picSteps: readonly [1, 100];
        readonly picCfg: readonly [0, 100];
        readonly picBatchSize: readonly [1, 8];
        readonly picMegapixels: readonly [0.1, 4];
        readonly vidDurationSeconds: readonly [1, 15];
        readonly vidShots: readonly [1, 5];
        readonly vidLoraStrength: readonly [0, 2];
        readonly vidSizeGrid: 32;
    };
}

export interface StudioReferenceMessage {
    readonly slot: 'input_image' | 'first_frame' | 'last_frame' | 'reference_images';
    readonly messageId: number;
    readonly mediaIndex?: number;
}

export interface StudioGenerateRequest {
    readonly kind: StudioMediaKind;
    readonly engine?: StudioEngine;
    readonly workflowId: string;
    readonly prompt: string;
    readonly negativePrompt?: string | null;
    readonly negativePromptOverride?: boolean;
    readonly spoiler?: boolean;
    readonly deliverToChat?: boolean;
    readonly options?: {
        readonly seed?: number;
        readonly steps?: number;
        readonly cfg?: number;
        readonly batchSize?: number;
        readonly megapixels?: number;
        readonly width?: number;
        readonly height?: number;
        readonly samplerName?: string;
        readonly scheduler?: string;
        readonly aspectMode?: 'auto' | 'input' | 'landscape';
        readonly mode?: 'auto' | 't2va' | 'i2va' | 'fl2va' | 'ref2va';
        readonly shots?: number;
        readonly raw?: boolean;
        readonly durationSeconds?: number;
        readonly loraStrength?: number;
        readonly refImageSize?: 'match' | 'max';
        readonly lowVram?: boolean;
        readonly aspectRatio?: string;
    };
    readonly referenceMessages?: readonly StudioReferenceMessage[];
}

export interface StudioGenerationItemView {
    readonly id: number;
    readonly jobId: string;
    readonly chatId: number;
    readonly creatorUserId: number;
    readonly creatorName: string;
    readonly kind: StudioMediaKind;
    readonly engine?: StudioEngine;
    readonly workflowId: string;
    readonly workflowName: string;
    readonly prompt: string;
    readonly expandedPrompt: string | null;
    readonly negativePrompt: string | null;
    /** Whether negativePrompt replaces the workflow's built-in negative prompt. */
    readonly negativePromptOverride?: boolean;
    /** Alias for `negativePromptOverride` for gallery/reuse callers. */
    readonly replaceNegative?: boolean;
    /** Stored chat reference message coordinates used by this generation. */
    readonly referenceMessages?: readonly StudioReferenceMessage[];
    readonly options: Readonly<Record<string, number | string | boolean>>;
    readonly spoiler: boolean;
    readonly status: StudioJobStatus;
    /** 0..100 progress percentage when available for active/completed jobs. */
    readonly progress?: number | null;
    /** Optional stage/phase text (e.g. 'sampling', 'generating'). */
    readonly stage?: string | null;
    /** 1-based queue position when waiting in the generation queue. */
    readonly queuePosition?: number | null;
    readonly errorMessage: string | null;
    readonly media: readonly MediaAttachment[];
    readonly mediaExpired: boolean;
    readonly sentMessageId: number | null;
    readonly createdAt: string;
    readonly finishedAt: string | null;
    readonly canCancel: boolean;
}

export interface StudioJobResponse {
    readonly job: StudioGenerationItemView;
}

export interface StudioCancelResponse {
    readonly job: StudioGenerationItemView;
    readonly cancelled: boolean;
}

export interface StudioGalleryResponse {
    readonly items: readonly StudioGenerationItemView[];
    readonly nextBeforeId: number | null;
}
