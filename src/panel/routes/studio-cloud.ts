/**
 * Owner-only paid cloud Studio image engines (`picbanana`, `picgpt`, `picgrok`).
 *
 * Bridges `src/panel/routes/studio.ts` to the repository's existing cloud image
 * generation pipelines (`generateImage` + `sendMessage` for Gemini/OpenAI, and
 * `generatePicgrokImage` for xAI) without duplicating provider or retry logic.
 */
import { match } from 'ts-pattern';
import {
    generateImage,
    type ImageReference,
} from '../../ai/image-generation/generate-image.js';
import { sniffImageMime } from '../../ai/image-generation/image-mime.js';
import { sendMessage } from '../../ai/index.js';
import { readCloudStudioEngineAvailability } from '../../config/ops-diagnostics.js';
import { generatePicgrokImage } from '../../reply/commands/picgrok-handler.js';
import type {
    CloudStudioEngine,
    StudioCloudEngineAvailability,
} from '../../shared/contracts/studio/studio.js';

export interface StudioCloudGenerateInput {
    readonly engine: CloudStudioEngine;
    readonly prompt: string;
    readonly references: readonly ImageReference[];
    readonly aspectRatio?: string;
    readonly signal: AbortSignal;
}

export interface StudioCloudGenerateOutput {
    readonly bytes: Buffer;
    readonly mimeType: string;
    readonly fileName: string;
}

export interface StudioCloudClient {
    readonly availability: () => readonly StudioCloudEngineAvailability[];
    readonly isConfigured: (engine: CloudStudioEngine) => boolean;
    readonly generate: (input: StudioCloudGenerateInput) => Promise<StudioCloudGenerateOutput>;
}

const CLOUD_ENGINE_DESCRIPTORS: readonly {
    readonly engine: CloudStudioEngine;
    readonly label: string;
    readonly supportsReferences: boolean;
    readonly maxReferences: number;
}[] = [
    { engine: 'picbanana', label: '/picbanana (Gemini)', supportsReferences: true, maxReferences: 9 },
    { engine: 'picgpt', label: '/picgpt (OpenAI)', supportsReferences: true, maxReferences: 9 },
    { engine: 'picgrok', label: '/picgrok (xAI)', supportsReferences: false, maxReferences: 0 },
];

export const cloudEngineLabelOf = (engine: CloudStudioEngine): string =>
    CLOUD_ENGINE_DESCRIPTORS.find((entry) => entry.engine === engine)?.label ?? engine;

const extensionForMime = (mimeType: string): string => {
    if (mimeType === 'image/jpeg') return 'jpg';
    if (mimeType === 'image/webp') return 'webp';
    return 'png';
};

const formatCloudFailureMessage = (
    engine: CloudStudioEngine,
    failure: Extract<Awaited<ReturnType<typeof generateImage>>, { readonly ok: false }>['failure']
): string =>
    match(failure)
        .with({ kind: 'stopped' }, () => '任务已取消')
        .with({ kind: 'busy' }, () => `${cloudEngineLabelOf(engine)} 当前配额繁忙，请稍后再试`)
        .with({ kind: 'timeout' }, () => `${cloudEngineLabelOf(engine)} 生成超时，请稍后重试`)
        .with({ kind: 'blocked' }, ({ reason }) => `内容被安全策略拦截（${reason}）`)
        .with({ kind: 'no-image' }, ({ reason, text }) => {
            const detail = text.trim() !== '' ? text.trim().slice(0, 200) : (reason ?? '未知原因');
            return `模型未返回图片（${detail}）`;
        })
        .with({ kind: 'text-only' }, ({ text }) =>
            text.trim() === '' ? '模型只返回了文字，未生成图片' : `模型未返回图片：${text.trim().slice(0, 200)}`
        )
        .with({ kind: 'transient' }, ({ message }) => message || '上游服务暂时不可用，请重试')
        .with({ kind: 'error' }, ({ message }) => message || '云端生图失败')
        .exhaustive();

export const createDefaultStudioCloudClient = (): StudioCloudClient => {
    const availability = (): readonly StudioCloudEngineAvailability[] => {
        const readiness = readCloudStudioEngineAvailability();
        return CLOUD_ENGINE_DESCRIPTORS.map((descriptor) => ({
            ...descriptor,
            configured: readiness[descriptor.engine],
        }));
    };

    const isConfigured = (engine: CloudStudioEngine): boolean =>
        readCloudStudioEngineAvailability()[engine];

    const generate = async (input: StudioCloudGenerateInput): Promise<StudioCloudGenerateOutput> => {
        if (input.engine === 'picgrok') {
            const bytes = await generatePicgrokImage(input.prompt, input.signal);
            const mimeType = sniffImageMime(bytes) ?? 'image/png';
            return {
                bytes,
                mimeType,
                fileName: `picgrok.${extensionForMime(mimeType)}`,
            };
        }

        const model = input.engine === 'picgpt' ? 'gpt' : 'banana';
        const outcome = await generateImage(
            {
                prompt: input.prompt,
                references: input.references,
                ...(input.aspectRatio === undefined ? {} : { aspectRatio: input.aspectRatio }),
                model,
            },
            {
                sendMessage,
                signal: input.signal,
            }
        );

        if (!outcome.ok) {
            throw new Error(formatCloudFailureMessage(input.engine, outcome.failure));
        }

        const { data, mimeType } = outcome.image;
        return {
            bytes: data,
            mimeType,
            fileName: `${input.engine}.${extensionForMime(mimeType)}`,
        };
    };

    return {
        availability,
        isConfigured,
        generate,
    };
};
