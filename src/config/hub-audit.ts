import { dirname, join } from 'node:path';
import { getDbPathEnv } from './runtime.js';

const DEFAULT_ADMIN_URL = 'https://hub.linux.do';
const DEFAULT_PROJECT_ID = 'gid://axonhub/Project/1';
const DEFAULT_TARGET_API_KEY_ID = 112039;
const DEFAULT_MODEL_ID = 'gemini-helium';
const DEFAULT_SCAN_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_ALERT_THRESHOLD = 3;
const DEFAULT_ALERT_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const STATE_FILENAME = 'hub-channel-audit-state.json';

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
    const trimmed = raw?.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

export const getHubAuditAdminUrl = (): string => {
    const raw = process.env.HUB_AUDIT_ADMIN_URL?.trim();
    return raw ? raw.replace(/\/+$/, '') : DEFAULT_ADMIN_URL;
};

export const getHubAuditProjectId = (): string =>
    process.env.HUB_AUDIT_PROJECT_ID?.trim() || DEFAULT_PROJECT_ID;

export const getHubAuditTargetApiKeyId = (): number =>
    parsePositiveInt(process.env.HUB_AUDIT_TARGET_API_KEY_ID, DEFAULT_TARGET_API_KEY_ID);

export const getHubAuditModelId = (): string =>
    process.env.HUB_AUDIT_MODEL_ID?.trim() || DEFAULT_MODEL_ID;

export const getHubAuditStatePath = (): string => {
    const explicit = process.env.HUB_AUDIT_STATE_PATH?.trim();
    if (explicit) return explicit;
    const dbPath = getDbPathEnv()?.trim();
    return join(dirname(dbPath || 'database.sqlite'), STATE_FILENAME);
};

export const getHubAuditIntervalMs = (): number =>
    parsePositiveInt(process.env.HUB_AUDIT_INTERVAL_MS, DEFAULT_SCAN_INTERVAL_MS);

export const getHubAuditAlertThreshold = (): number =>
    parsePositiveInt(process.env.HUB_AUDIT_ALERT_THRESHOLD, DEFAULT_ALERT_THRESHOLD);

export const getHubAuditAlertWindowMs = (): number =>
    parsePositiveInt(process.env.HUB_AUDIT_ALERT_WINDOW_MS, DEFAULT_ALERT_WINDOW_MS);

export const getHubAuditAlertCooldownMs = (): number =>
    parsePositiveInt(process.env.HUB_AUDIT_ALERT_COOLDOWN_MS, DEFAULT_ALERT_COOLDOWN_MS);
