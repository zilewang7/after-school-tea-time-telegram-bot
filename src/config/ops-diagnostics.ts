/**
 * Environment readers for the owner ops diagnostics center (Batch 2D / §3.11).
 *
 * Lives in `src/config/` (L0) so `src/services/ops-probe-service.ts` never reads
 * `process.env` directly and every runtime summary field is strictly sanitized
 * (booleans, counts, quotas, and timezone only — never API keys, tokens, or
 * credential-bearing URLs).
 */
import { existsSync, statSync } from 'node:fs';
import type { PlatformType } from '../shared/contracts/core/common.js';
import type { OpsConfigSummaryResponse } from '../shared/contracts/ops/status.js';
import { envFlagOf } from './env-flag.js';
import type { EnvSource } from './env-source.js';
import { getAllowedChatIds, isTestInstance } from './instance.js';
import {
    getTimeZone,
    getWebappPublicUrl,
    isSearchLinkFlagEnabled,
    isThinkingLinkFlagEnabled,
    isToolLogLinkFlagEnabled,
} from './runtime.js';
import { readToolConfig } from './tool-config.js';
import { webLoginEnabled } from './web-login.js';

const PRODUCTION_DB_FILE = 'database.sqlite';
const DEFAULT_IMAGE_SEARCH_URL = 'http://searxng:8080';
const DEFAULT_WIDGET_RENDER_URL = 'http://widget-render:8099';
const GCS_PROD_PREFIX = 'media/';
const GCS_TEST_PREFIX = 'test-media/';

const trimBaseUrl = (raw: string | undefined): string => (raw ?? '').trim().replace(/\/+$/, '');

const hasNonEmptyString = (raw: string | undefined): boolean => (raw ?? '').trim().length > 0;

const hasNonEmptyFile = (filePath: string | undefined): boolean => {
    const trimmed = (filePath ?? '').trim();
    if (trimmed === '') return false;
    try {
        return existsSync(trimmed) && statSync(trimmed).size > 0;
    } catch {
        return false;
    }
};

export interface OpsExternalEndpoints {
    readonly comfyBaseUrl: string;
    readonly luoxuBaseUrl: string;
    readonly searxngBaseUrl: string;
    readonly tgsConverterBaseUrl: string;
    readonly widgetRenderBaseUrl: string;
    readonly gcsBucket: string;
    readonly gcsPrefix: string;
}

/**
 * Reads external dependency base URLs and GCS bucket coordinates lazily from
 * `env` for read-only health probes. Callers must never return raw URLs
 * verbatim to clients without stripping credentials/paths.
 */
export const readOpsExternalEndpoints = (env: EnvSource = process.env): OpsExternalEndpoints => {
    const comfyBaseUrl = trimBaseUrl(env.COMFY_FORWARD_URL ?? env.PICZIT_ENDPOINT);
    const luoxuBaseUrl = trimBaseUrl(env.LUOXU_PREVIEW_URL);
    const imageToolsDisabled = !envFlagOf(env, 'IMAGE_TOOLS', true);
    const searxngBaseUrl =
        imageToolsDisabled || env.IMAGE_SEARCH_URL === ''
            ? ''
            : trimBaseUrl(env.IMAGE_SEARCH_URL) || DEFAULT_IMAGE_SEARCH_URL;
    const tgsConverterBaseUrl = trimBaseUrl(env.TGS_CONVERTER_URL);
    const widgetRenderBaseUrl =
        env.WIDGET_RENDER_URL === undefined
            ? DEFAULT_WIDGET_RENDER_URL
            : trimBaseUrl(env.WIDGET_RENDER_URL);
    const gcsBucket = (env.GCS_BUCKET ?? '').trim();
    const gcsPrefix = env.TEST_INSTANCE === '1' ? GCS_TEST_PREFIX : GCS_PROD_PREFIX;

    return {
        comfyBaseUrl,
        luoxuBaseUrl,
        searxngBaseUrl,
        tgsConverterBaseUrl,
        widgetRenderBaseUrl,
        gcsBucket,
        gcsPrefix,
    };
};

export interface PlatformConfigReadiness {
    readonly platform: PlatformType;
    readonly configured: boolean;
    readonly priorityPaygoAvailable?: boolean;
}

/**
 * Checks whether each of the 5 AI platforms has the required credentials
 * configured, without ever returning keys, credential paths, or endpoints.
 */
export const readPlatformConfigReadiness = (
    env: EnvSource = process.env
): readonly PlatformConfigReadiness[] => {
    const hasOpenAiKey = hasNonEmptyString(env.OPENAI_API_KEY);
    const hasGeminiKey = hasNonEmptyString(env.GEMINI_API_KEY);
    const hasGeminiCustomEndpoint = hasNonEmptyString(env.GEMINI_API_URL);
    const hasVertexServiceAccount =
        hasNonEmptyString(env.GOOGLE_CLOUD_PROJECT) && hasNonEmptyFile(env.GOOGLE_APPLICATION_CREDENTIALS);
    const geminiConfigured = hasGeminiKey || hasVertexServiceAccount;
    // Priority PayGo only applies to direct Vertex traffic (never custom relay endpoints).
    const geminiPriorityPaygoAvailable = geminiConfigured && !hasGeminiCustomEndpoint;

    return [
        {
            platform: 'gemini',
            configured: geminiConfigured,
            priorityPaygoAvailable: geminiPriorityPaygoAvailable,
        },
        {
            platform: 'openai',
            configured: hasOpenAiKey,
        },
        {
            platform: 'anthropic',
            configured: hasNonEmptyString(env.ANTHROPIC_API_KEY) || hasOpenAiKey,
        },
        {
            platform: 'grok',
            configured: hasNonEmptyString(env.GROK_API_KEY) || hasOpenAiKey,
        },
        {
            platform: 'deepseek',
            configured: hasNonEmptyString(env.DEEPSEEK_API_KEY) || hasOpenAiKey,
        },
    ];
};

export interface CloudStudioEngineReadiness {
    readonly picbanana: boolean;
    readonly picgpt: boolean;
    readonly picgrok: boolean;
}

/**
 * Checks whether each Owner-only paid cloud Studio image engine has its
 * required provider credentials configured in env (never leaks secrets).
 */
export const readCloudStudioEngineAvailability = (
    env: EnvSource = process.env
): CloudStudioEngineReadiness => {
    const platforms = readPlatformConfigReadiness(env);
    const geminiConfigured = platforms.some((entry) => entry.platform === 'gemini' && entry.configured);
    const openaiConfigured = platforms.some((entry) => entry.platform === 'openai' && entry.configured);
    // /picgrok calls xAI's OpenAI-compatible images endpoint directly, requiring both key and URL.
    const grokImageConfigured = hasNonEmptyString(env.GROK_API_KEY) && hasNonEmptyString(env.GROK_API_URL);
    return {
        picbanana: geminiConfigured,
        picgpt: openaiConfigured,
        picgrok: grokImageConfigured,
    };
};

/**
 * Resolves the SQLite database file path solely for `fs.stat()` watermark checks.
 * Never opens the database; returns `null` when `DB_PATH` is unset outside production.
 */
export const resolveSqliteFilePath = (env: EnvSource = process.env): string | null => {
    const configured = env.DB_PATH?.trim();
    if (configured !== undefined && configured !== '') return configured;
    if (existsSync('/.dockerenv') && env.TEST_INSTANCE !== '1') return PRODUCTION_DB_FILE;
    return null;
};

/**
 * Strictly sanitized effective runtime configuration overview (0 I/O).
 * Never emits API keys, tokens, secrets, webhook/relay URLs, or raw `.env` strings.
 */
export const readOpsConfigSummary = (env: EnvSource = process.env): OpsConfigSummaryResponse => {
    const tools = readToolConfig(env);
    const usingProcessEnv = env === process.env;
    const publicOriginConfigured = usingProcessEnv
        ? getWebappPublicUrl() !== ''
        : trimBaseUrl(env.WEBAPP_PUBLIC_URL) !== '';
    const testInstance = usingProcessEnv ? isTestInstance() : env.TEST_INSTANCE === '1';
    const timeZone = usingProcessEnv ? getTimeZone() : (env.TZ || 'Asia/Shanghai');
    const allowedChatCount = usingProcessEnv
        ? getAllowedChatIds().length
        : (env.ALLOWED_CHAT_IDS ?? '')
              .split(',')
              .map((item) => item.trim())
              .filter((item) => item !== '' && Number.isFinite(Number(item))).length;
    // The env-object branches parse like the process.env getters (env-flag.ts);
    // TEST_INSTANCE above stays strict on purpose
    const webLogin = usingProcessEnv ? webLoginEnabled() : envFlagOf(env, 'WEB_LOGIN', true);
    const thinkingFlag = usingProcessEnv ? isThinkingLinkFlagEnabled() : envFlagOf(env, 'THINKING_LINK', true);
    const searchFlag = usingProcessEnv ? isSearchLinkFlagEnabled() : envFlagOf(env, 'SEARCH_LINK', true);
    const toolLogFlag = usingProcessEnv ? isToolLogLinkFlagEnabled() : envFlagOf(env, 'TOOL_LOG_LINK', true);

    return {
        instance: {
            testInstance,
            timeZone,
            allowedChatCount,
            webLoginEnabled: webLogin,
            shareEnabled: tools.shareEnabled,
            thinkingLinkEnabled: thinkingFlag && publicOriginConfigured,
            searchLinkEnabled: searchFlag && publicOriginConfigured,
            toolLogLinkEnabled: toolLogFlag && publicOriginConfigured,
        },
        features: {
            geminiClientTools: tools.geminiClientTools,
            imageTools: tools.imageTools,
            imageReverseSearch: tools.imageReverseSearch,
            historyTools: tools.historyTools && tools.historyBaseUrl !== '',
            historyChatCount: tools.historyChatIds.size,
            stickerTools: tools.stickerTools && tools.stickerSetName !== '',
            fileTools: tools.fileTools,
            harnessIssues: tools.harnessIssues,
            widgetAllowHtml: tools.widgetAllowHtml,
            widgetGroupFallback: tools.widgetGroupFallback,
        },
        quotas: {
            workspaceMaxFileBytes: tools.workspaceMaxFileBytes,
            workspaceMaxConversationBytes: tools.workspaceMaxConversationBytes,
            workspaceMaxFiles: tools.workspaceMaxFiles,
            workspaceMaxGlobalBytes: tools.workspaceMaxGlobalBytes,
            notepadMaxEntries: tools.notepadMaxEntries,
            notepadMaxChatChars: tools.notepadMaxChatChars,
            schedulerMaxPerChat: tools.schedulerMaxPerChat,
            schedulerMaxPerUser: tools.schedulerMaxPerUser,
            schedulerMaxGlobal: tools.schedulerMaxGlobal,
        },
    };
};
