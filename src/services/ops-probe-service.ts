/**
 * Owner ops diagnostics & external dependency probe service (Batch 2D / §3.11).
 *
 * Lives in L2 (`src/services/`): concurrently probes all 6 external dependencies
 * under independent short timeouts, checks readiness of all 5 AI platforms,
 * gathers storage watermarks (via `fs.stat()` and L1 DB queries), and provides
 * strictly sanitized runtime configuration summaries and on-demand widget probes.
 *
 * Never opens SQLite directly, never reads `process.env` directly, and never
 * leaks secrets, tokens, or credential-bearing URLs.
 */
import { stat } from 'node:fs/promises';
import { mediaBlobMaxBytes } from '../config/media-store-config.js';
import { listModelCatalog, platformOfModelId } from '../config/model-catalog.js';
import {
    readOpsConfigSummary,
    readOpsExternalEndpoints,
    readPlatformConfigReadiness,
    resolveSqliteFilePath,
    type OpsExternalEndpoints,
} from '../config/ops-diagnostics.js';
import { readToolConfig } from '../config/tool-config.js';
import { getMediaCacheStorageStats } from '../db/queries/media-cache-queries.js';
import { getGlobalWorkspaceStorageStats } from '../db/queries/workspace-queries.js';
import type { PlatformType } from '../shared/contracts/core/common.js';
import type {
    OpsConfigSummaryResponse,
    OpsDependenciesResponse,
    OpsDependencyKey,
    OpsDependencyProbeView,
    OpsPlatformReadinessView,
    OpsStorageWatermarkView,
    OpsWidgetProbeMode,
    OpsWidgetProbeResponse,
} from '../shared/contracts/ops/status.js';
import { isJsonObject } from '../shared/json-object.js';
import { countResumableReplies } from '../state.js';
import { probeWidgetChat } from '../telegram/widget-api.js';
import { readWidgetReadiness, type WidgetReadiness } from '../telegram/widget-readiness.js';
import { createWidgetRenderClient } from '../widget-image/index.js';
import { probeGcsBucket, type GcsBucketProbeResult } from './gcs-service.js';
import { createHistoryService } from './luoxu-history-service.js';
import { measureMediaBlobStore, type MediaBlobStoreUsage } from './media-blob-store.js';

export interface WidgetChatProbeOutcome {
    readonly ok: boolean;
    readonly detail: string;
}

export const OPS_PROBE_CACHE_TTL_MS = 30_000;

const COMFY_PROBE_TIMEOUT_MS = 4_000;
const LUOXU_PROBE_TIMEOUT_MS = 3_000;
const SEARXNG_PROBE_TIMEOUT_MS = 2_500;
const TGS_PROBE_TIMEOUT_MS = 2_500;
const WIDGET_RENDER_PROBE_TIMEOUT_MS = 3_000;
const GCS_PROBE_TIMEOUT_MS = 3_500;
const MEDIA_BLOB_MEASURE_TIMEOUT_MS = 2_000;

const ERROR_DETAIL_MAX_CHARS = 140;

const CREDENTIAL_IN_URL_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi;
const BEARER_TOKEN_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;

/** Extracts `host[:port]` from a URL while stripping credentials, path, and query. */
export const sanitizeUrlHost = (rawUrl: string): string | null => {
    const trimmed = rawUrl.trim();
    if (trimmed === '') return null;
    try {
        const parsed = new URL(trimmed);
        return parsed.host || null;
    } catch {
        return null;
    }
};

/** Extracts `protocol//host[:port]` without credentials, path, or query. */
export const sanitizeUrlOrigin = (rawUrl: string): string => {
    const trimmed = rawUrl.trim();
    if (trimmed === '') return '';
    try {
        const parsed = new URL(trimmed);
        return `${parsed.protocol}//${parsed.host}`;
    } catch {
        return 'invalid-url';
    }
};

const sanitizeProbeDetail = (raw: string): string =>
    raw
        .replace(CREDENTIAL_IN_URL_RE, '$1***@')
        .replace(BEARER_TOKEN_RE, '$1 ***')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, ERROR_DETAIL_MAX_CHARS);

const errorMessageOf = (error: unknown, fallback: string): string => {
    if (error instanceof Error) {
        const name = error.name === 'TimeoutError' || error.name === 'AbortError' ? '超时' : error.name;
        const message = error.message.trim();
        if (name === '超时') return '请求超时';
        return sanitizeProbeDetail(message !== '' ? message : name) || fallback;
    }
    const text = sanitizeProbeDetail(String(error));
    return text !== '' ? text : fallback;
};

const elapsedMsSince = (startedAtMs: number): number => Math.max(0, Math.round(performance.now() - startedAtMs));

const disabledProbe = (
    key: OpsDependencyKey,
    label: string,
    detail: string,
    extra?: Readonly<Record<string, string | number | boolean | null>>
): OpsDependencyProbeView => ({
    key,
    label,
    configured: false,
    status: 'disabled',
    latencyMs: null,
    detail,
    ...(extra === undefined ? {} : { extra }),
});

const readNumericField = (record: Readonly<Record<string, unknown>>, key: string): number | null => {
    const value = record[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

const probeComfy = async (baseUrl: string, fetchImpl: typeof fetch): Promise<OpsDependencyProbeView> => {
    const label = 'ComfyUI';
    if (baseUrl === '') {
        return disabledProbe('comfy', label, 'COMFY_FORWARD_URL 未配置');
    }
    const startedAt = performance.now();
    try {
        const response = await fetchImpl(`${baseUrl}/health`, {
            method: 'GET',
            signal: AbortSignal.timeout(COMFY_PROBE_TIMEOUT_MS),
        });
        const latencyMs = elapsedMsSince(startedAt);
        if (!response.ok) {
            return {
                key: 'comfy',
                label,
                configured: true,
                status: 'down',
                latencyMs,
                detail: `HTTP ${response.status}`,
            };
        }
        const payload: unknown = await response.json().catch(() => null);
        if (!isJsonObject(payload)) {
            return {
                key: 'comfy',
                label,
                configured: true,
                status: 'degraded',
                latencyMs,
                detail: '健康检查返回了非 JSON 响应',
            };
        }
        const comfyStatus = typeof payload.comfyui === 'string' ? payload.comfyui : '';
        const queueRaw = isJsonObject(payload.queue) ? payload.queue : null;
        const running = queueRaw === null ? null : readNumericField(queueRaw, 'running');
        const pending = queueRaw === null ? null : readNumericField(queueRaw, 'pending');
        const extra: Readonly<Record<string, string | number | boolean | null>> | undefined =
            running !== null || pending !== null
                ? { running: running ?? 0, pending: pending ?? 0 }
                : undefined;

        if (comfyStatus !== 'available') {
            return {
                key: 'comfy',
                label,
                configured: true,
                status: 'degraded',
                latencyMs,
                detail: comfyStatus !== '' ? `转发服务在线，ComfyUI 状态：${sanitizeProbeDetail(comfyStatus)}` : '转发服务在线，ComfyUI 未就绪',
                ...(extra === undefined ? {} : { extra }),
            };
        }
        return {
            key: 'comfy',
            label,
            configured: true,
            status: 'ok',
            latencyMs,
            detail: running !== null || pending !== null ? `运行 ${running ?? 0} · 排队 ${pending ?? 0}` : '可用',
            ...(extra === undefined ? {} : { extra }),
        };
    } catch (error) {
        return {
            key: 'comfy',
            label,
            configured: true,
            status: 'down',
            latencyMs: elapsedMsSince(startedAt),
            detail: errorMessageOf(error, '连接失败'),
        };
    }
};

const probeLuoxu = async (
    baseUrl: string,
    fetchImpl: typeof fetch,
    refresh: boolean
): Promise<OpsDependencyProbeView> => {
    const label = 'Luoxu 归档';
    if (baseUrl === '') {
        return disabledProbe('luoxu', label, 'LUOXU_PREVIEW_URL 未配置');
    }
    const startedAt = performance.now();
    try {
        let indexedGroupsCount: number;
        if (refresh) {
            // Bypass luoxu's 10m response cache when the owner explicitly requests refresh=1
            const response = await fetchImpl(`${baseUrl}/stats`, {
                method: 'GET',
                signal: AbortSignal.timeout(LUOXU_PROBE_TIMEOUT_MS),
            });
            if (!response.ok) {
                return {
                    key: 'luoxu',
                    label,
                    configured: true,
                    status: 'down',
                    latencyMs: elapsedMsSince(startedAt),
                    detail: `HTTP ${response.status}`,
                };
            }
            const payload: unknown = await response.json().catch(() => null);
            if (!isJsonObject(payload) || !Array.isArray(payload.groups)) {
                return {
                    key: 'luoxu',
                    label,
                    configured: true,
                    status: 'degraded',
                    latencyMs: elapsedMsSince(startedAt),
                    detail: '统计响应格式异常',
                };
            }
            indexedGroupsCount = payload.groups.length;
        } else {
            const service = createHistoryService({ baseUrl, fetchImpl });
            const stats = await service.stats(null, { timeoutMs: LUOXU_PROBE_TIMEOUT_MS });
            indexedGroupsCount = stats.groups.length;
        }
        return {
            key: 'luoxu',
            label,
            configured: true,
            status: 'ok',
            latencyMs: elapsedMsSince(startedAt),
            detail: `已索引 ${indexedGroupsCount} 个群`,
            extra: { indexedGroupsCount },
        };
    } catch (error) {
        return {
            key: 'luoxu',
            label,
            configured: true,
            status: 'down',
            latencyMs: elapsedMsSince(startedAt),
            detail: errorMessageOf(error, '连接失败'),
        };
    }
};

const probeSearxng = async (baseUrl: string, fetchImpl: typeof fetch): Promise<OpsDependencyProbeView> => {
    const label = 'SearXNG';
    if (baseUrl === '') {
        return disabledProbe('searxng', label, '搜图工具已禁用或未配置');
    }
    const host = sanitizeUrlHost(baseUrl);
    const extra: Readonly<Record<string, string | number | boolean | null>> = { host };
    const startedAt = performance.now();
    try {
        let response = await fetchImpl(`${baseUrl}/healthz`, {
            method: 'GET',
            signal: AbortSignal.timeout(SEARXNG_PROBE_TIMEOUT_MS),
        });
        if (response.status === 404 || response.status === 405) {
            response = await fetchImpl(`${baseUrl}/`, {
                method: 'HEAD',
                signal: AbortSignal.timeout(SEARXNG_PROBE_TIMEOUT_MS),
            });
        }
        const latencyMs = elapsedMsSince(startedAt);
        if (!response.ok) {
            return {
                key: 'searxng',
                label,
                configured: true,
                status: 'down',
                latencyMs,
                detail: `HTTP ${response.status}`,
                extra,
            };
        }
        return {
            key: 'searxng',
            label,
            configured: true,
            status: 'ok',
            latencyMs,
            detail: host !== null ? `可用 (${host})` : '可用',
            extra,
        };
    } catch (error) {
        return {
            key: 'searxng',
            label,
            configured: true,
            status: 'down',
            latencyMs: elapsedMsSince(startedAt),
            detail: errorMessageOf(error, '连接失败'),
            extra,
        };
    }
};

const probeTgsConverter = async (baseUrl: string, fetchImpl: typeof fetch): Promise<OpsDependencyProbeView> => {
    const label = 'tgs-converter';
    if (baseUrl === '') {
        return disabledProbe('tgsConverter', label, 'TGS_CONVERTER_URL 未配置');
    }
    const startedAt = performance.now();
    try {
        const response = await fetchImpl(`${baseUrl}/health`, {
            method: 'GET',
            signal: AbortSignal.timeout(TGS_PROBE_TIMEOUT_MS),
        });
        const latencyMs = elapsedMsSince(startedAt);
        if (!response.ok) {
            return {
                key: 'tgsConverter',
                label,
                configured: true,
                status: 'down',
                latencyMs,
                detail: `HTTP ${response.status}`,
            };
        }
        return {
            key: 'tgsConverter',
            label,
            configured: true,
            status: 'ok',
            latencyMs,
            detail: '可用',
        };
    } catch (error) {
        return {
            key: 'tgsConverter',
            label,
            configured: true,
            status: 'down',
            latencyMs: elapsedMsSince(startedAt),
            detail: errorMessageOf(error, '连接失败'),
        };
    }
};

const probeWidgetRender = async (baseUrl: string, fetchImpl: typeof fetch): Promise<OpsDependencyProbeView> => {
    const label = 'widget-render';
    if (baseUrl === '') {
        return disabledProbe('widgetRender', label, 'WIDGET_RENDER_URL 未配置');
    }
    const startedAt = performance.now();
    try {
        const timedFetch: typeof fetch = (input, init) =>
            fetchImpl(input, { ...init, signal: AbortSignal.timeout(WIDGET_RENDER_PROBE_TIMEOUT_MS) });
        const client = createWidgetRenderClient({ baseUrl, fetchImpl: timedFetch });
        const health = await client.health();
        const latencyMs = elapsedMsSince(startedAt);
        return {
            key: 'widgetRender',
            label,
            configured: true,
            status: health.ok ? 'ok' : 'down',
            latencyMs,
            detail: sanitizeProbeDetail(health.detail) || (health.ok ? '可用' : '不可用'),
        };
    } catch (error) {
        return {
            key: 'widgetRender',
            label,
            configured: true,
            status: 'down',
            latencyMs: elapsedMsSince(startedAt),
            detail: errorMessageOf(error, '连接失败'),
        };
    }
};

const probeGcs = async (
    endpoints: OpsExternalEndpoints,
    probeGcsFn: (options: {
        readonly bucketName: string;
        readonly prefix: string;
        readonly timeoutMs: number;
    }) => Promise<GcsBucketProbeResult>
): Promise<OpsDependencyProbeView> => {
    const label = 'GCS 对象存储';
    if (endpoints.gcsBucket === '') {
        return disabledProbe('gcs', label, 'GCS_BUCKET 未配置', { prefix: endpoints.gcsPrefix });
    }
    const startedAt = performance.now();
    try {
        const result = await probeGcsFn({
            bucketName: endpoints.gcsBucket,
            prefix: endpoints.gcsPrefix,
            timeoutMs: GCS_PROBE_TIMEOUT_MS,
        });
        const latencyMs = elapsedMsSince(startedAt);
        if (!result.configured) {
            return disabledProbe('gcs', label, sanitizeProbeDetail(result.detail) || 'GCS_BUCKET 未配置', {
                prefix: result.prefix,
            });
        }
        return {
            key: 'gcs',
            label,
            configured: true,
            status: result.ok ? 'ok' : 'down',
            latencyMs,
            detail: sanitizeProbeDetail(result.detail) || (result.ok ? '可用' : '不可用'),
            extra: { prefix: result.prefix },
        };
    } catch (error) {
        return {
            key: 'gcs',
            label,
            configured: true,
            status: 'down',
            latencyMs: elapsedMsSince(startedAt),
            detail: errorMessageOf(error, '探测失败'),
            extra: { prefix: endpoints.gcsPrefix },
        };
    }
};

const safeStatSize = async (filePath: string): Promise<number | null> => {
    try {
        const info = await stat(filePath);
        return info.isFile() ? info.size : null;
    } catch {
        return null;
    }
};

const buildPlatformReadiness = (): readonly OpsPlatformReadinessView[] => {
    const readinessList = readPlatformConfigReadiness();
    const counts = new Map<PlatformType, number>();
    for (const entry of listModelCatalog()) {
        const platform = platformOfModelId(entry.id);
        counts.set(platform, (counts.get(platform) ?? 0) + 1);
    }
    return readinessList.map((entry) => ({
        platform: entry.platform,
        configured: entry.configured,
        modelCount: counts.get(entry.platform) ?? 0,
        ...(entry.priorityPaygoAvailable === undefined
            ? {}
            : { priorityPaygoAvailable: entry.priorityPaygoAvailable }),
    }));
};

const buildStorageWatermarks = async (options: {
    readonly sqlitePath: string | null;
    readonly mediaBlobDir?: string;
    readonly measureBlobs: (opts?: { readonly rootDir?: string; readonly timeoutMs?: number }) => Promise<MediaBlobStoreUsage>;
}): Promise<OpsStorageWatermarkView> => {
    const toolConfig = readToolConfig();
    const [sqliteBytes, sqliteWalBytes, sqliteShmBytes, blobUsage, workspaceStats, mediaCacheStats] =
        await Promise.all([
            options.sqlitePath === null ? Promise.resolve(null) : safeStatSize(options.sqlitePath),
            options.sqlitePath === null ? Promise.resolve(null) : safeStatSize(`${options.sqlitePath}-wal`),
            options.sqlitePath === null ? Promise.resolve(null) : safeStatSize(`${options.sqlitePath}-shm`),
            options.measureBlobs({
                ...(options.mediaBlobDir === undefined ? {} : { rootDir: options.mediaBlobDir }),
                timeoutMs: MEDIA_BLOB_MEASURE_TIMEOUT_MS,
            }),
            getGlobalWorkspaceStorageStats().catch(() => ({ fileCount: 0, totalBytes: 0 })),
            getMediaCacheStorageStats().catch(() => ({ rowCount: 0, totalBytes: 0 })),
        ]);

    return {
        sqliteBytes,
        sqliteWalBytes,
        sqliteShmBytes,
        mediaBlobBytes: blobUsage.bytes,
        mediaBlobFiles: blobUsage.files,
        mediaBlobMaxBytes: mediaBlobMaxBytes(),
        workspaceFiles: workspaceStats.fileCount,
        workspaceBytes: workspaceStats.totalBytes,
        workspaceMaxGlobalBytes: toolConfig.workspaceMaxGlobalBytes,
        mediaCacheRows: mediaCacheStats.rowCount,
        mediaCacheBytes: mediaCacheStats.totalBytes,
    };
};

export interface OpsProbeServiceOptions {
    readonly fetchImpl?: typeof fetch;
    readonly now?: () => number;
    readonly cacheTtlMs?: number;
    readonly endpoints?: () => OpsExternalEndpoints;
    readonly sqlitePath?: () => string | null;
    readonly mediaBlobDir?: string;
    readonly measureBlobs?: (opts?: { readonly rootDir?: string; readonly timeoutMs?: number }) => Promise<MediaBlobStoreUsage>;
    readonly probeGcs?: (options: {
        readonly bucketName: string;
        readonly prefix: string;
        readonly timeoutMs: number;
    }) => Promise<GcsBucketProbeResult>;
    readonly readWidgetReadiness?: () => Promise<WidgetReadiness>;
    readonly probeWidgetChat?: (chatId: number) => Promise<WidgetChatProbeOutcome>;
    readonly readConfigSummary?: () => OpsConfigSummaryResponse;
}

export interface OpsProbeService {
    readonly getDependencies: (options?: { readonly refresh?: boolean }) => Promise<OpsDependenciesResponse>;
    readonly getConfigSummary: () => OpsConfigSummaryResponse;
    readonly runWidgetProbe: (options: {
        readonly mode: OpsWidgetProbeMode;
        readonly chatId?: number;
    }) => Promise<OpsWidgetProbeResponse>;
    readonly clearCache: () => void;
}

export const createOpsProbeService = (options: OpsProbeServiceOptions = {}): OpsProbeService => {
    const fetchImpl = options.fetchImpl ?? fetch;
    const now = options.now ?? Date.now;
    const cacheTtlMs = options.cacheTtlMs ?? OPS_PROBE_CACHE_TTL_MS;
    const getEndpoints = options.endpoints ?? readOpsExternalEndpoints;
    const getSqlitePath = options.sqlitePath ?? resolveSqliteFilePath;
    const measureBlobs = options.measureBlobs ?? measureMediaBlobStore;
    const probeGcsFn = options.probeGcs ?? probeGcsBucket;
    const readWidgetReadinessFn = options.readWidgetReadiness ?? readWidgetReadiness;
    const probeWidgetChatFn = options.probeWidgetChat ?? probeWidgetChat;
    const readConfigSummaryFn = options.readConfigSummary ?? readOpsConfigSummary;

    let cachedEntry: { readonly expiresAt: number; readonly value: OpsDependenciesResponse } | null = null;
    let inFlight: Promise<OpsDependenciesResponse> | null = null;

    const runProbes = async (refresh: boolean): Promise<OpsDependenciesResponse> => {
        const endpoints = getEndpoints();
        const [depResults, storage] = await Promise.all([
            Promise.allSettled([
                probeComfy(endpoints.comfyBaseUrl, fetchImpl),
                probeLuoxu(endpoints.luoxuBaseUrl, fetchImpl, refresh),
                probeSearxng(endpoints.searxngBaseUrl, fetchImpl),
                probeTgsConverter(endpoints.tgsConverterBaseUrl, fetchImpl),
                probeWidgetRender(endpoints.widgetRenderBaseUrl, fetchImpl),
                probeGcs(endpoints, probeGcsFn),
            ]),
            buildStorageWatermarks({
                sqlitePath: getSqlitePath(),
                mediaBlobDir: options.mediaBlobDir,
                measureBlobs,
            }),
        ]);

        const fallbackSpecs: readonly { readonly key: OpsDependencyKey; readonly label: string }[] = [
            { key: 'comfy', label: 'ComfyUI' },
            { key: 'luoxu', label: 'Luoxu 归档' },
            { key: 'searxng', label: 'SearXNG' },
            { key: 'tgsConverter', label: 'tgs-converter' },
            { key: 'widgetRender', label: 'widget-render' },
            { key: 'gcs', label: 'GCS 对象存储' },
        ];

        const dependencies: OpsDependencyProbeView[] = depResults.map((result, index) => {
            if (result.status === 'fulfilled') return result.value;
            const fallback = fallbackSpecs[index] ?? { key: 'comfy', label: 'Unknown' };
            return {
                key: fallback.key,
                label: fallback.label,
                configured: true,
                status: 'down',
                latencyMs: null,
                detail: errorMessageOf(result.reason, '探测异常'),
            };
        });

        const checkedAtMs = now();
        const response: OpsDependenciesResponse = {
            checkedAt: new Date(checkedAtMs).toISOString(),
            cached: false,
            dependencies,
            platforms: buildPlatformReadiness(),
            storage,
            resumableReplies: countResumableReplies(checkedAtMs),
        };
        cachedEntry = { expiresAt: checkedAtMs + cacheTtlMs, value: response };
        return response;
    };

    const getDependencies = async (callOptions?: { readonly refresh?: boolean }): Promise<OpsDependenciesResponse> => {
        const refresh = callOptions?.refresh === true;
        const currentMs = now();
        if (!refresh && cachedEntry !== null && currentMs < cachedEntry.expiresAt) {
            return {
                ...cachedEntry.value,
                cached: true,
                resumableReplies: countResumableReplies(currentMs),
            };
        }
        if (!refresh && inFlight !== null) {
            return inFlight;
        }
        const pending = runProbes(refresh);
        if (!refresh) inFlight = pending;
        try {
            return await pending;
        } finally {
            if (inFlight === pending) inFlight = null;
        }
    };

    const getConfigSummary = (): OpsConfigSummaryResponse => readConfigSummaryFn();

    const runWidgetProbe = async (input: {
        readonly mode: OpsWidgetProbeMode;
        readonly chatId?: number;
    }): Promise<OpsWidgetProbeResponse> => {
        const readiness = await readWidgetReadinessFn();
        const checkedAt = new Date(now()).toISOString();
        const base: OpsWidgetProbeResponse = {
            checkedAt,
            mode: input.mode,
            apiRoot: sanitizeUrlOrigin(readiness.apiRoot),
            cloud: {
                available: readiness.cloud.available,
                detail: sanitizeProbeDetail(readiness.cloud.detail),
            },
            local:
                readiness.local === null
                    ? null
                    : {
                          available: readiness.local.available,
                          detail: sanitizeProbeDetail(readiness.local.detail),
                      },
            renderer: {
                configured: readiness.renderer.configured,
                ok: readiness.renderer.ok,
                detail: sanitizeProbeDetail(readiness.renderer.detail),
            },
        };
        if (input.mode === 'send' && input.chatId !== undefined) {
            const sendOutcome = await probeWidgetChatFn(input.chatId);
            return {
                ...base,
                sendResult: {
                    chatId: input.chatId,
                    ok: sendOutcome.ok,
                    detail: sanitizeProbeDetail(sendOutcome.detail),
                },
            };
        }
        return base;
    };

    const clearCache = (): void => {
        cachedEntry = null;
        inFlight = null;
    };

    return {
        getDependencies,
        getConfigSummary,
        runWidgetProbe,
        clearCache,
    };
};

const defaultOpsProbeService = createOpsProbeService();

export const getOpsDependencies = (options?: { readonly refresh?: boolean }): Promise<OpsDependenciesResponse> =>
    defaultOpsProbeService.getDependencies(options);

export const getOpsConfigSummary = (): OpsConfigSummaryResponse => defaultOpsProbeService.getConfigSummary();

export const runOpsWidgetProbe = (options: {
    readonly mode: OpsWidgetProbeMode;
    readonly chatId?: number;
}): Promise<OpsWidgetProbeResponse> => defaultOpsProbeService.runWidgetProbe(options);

export const clearOpsProbeCache = (): void => defaultOpsProbeService.clearCache();
