#!/usr/bin/env node
/**
 * Watch how many bytes this project's own clients read from the private media
 * bucket and SMS the operator when it looks abnormal.
 *
 * BLIND SPOT (measured 2026-10-10): the Cloud Monitoring network/* metrics only
 * report traffic from clients in THIS project. Reads by any other project are
 * invisible here, including the Hub's upstream Vertex projects that read
 * gs:// large media sent through GEMINI_LARGE_MEDIA_API_KEY (a day of Hub
 * reads stayed invisible while one read of ours showed as 62MB). This guard
 * says nothing about the Hub large-media lane. gcs-share-watch.mjs is the
 * probe for that lane: it alerts when a Hub upstream service agent lacks
 * bucket access. Neither script measures how much the Hub side reads; that
 * would need Cloud Storage data-access audit logs.
 *
 *   node scripts/guard/gcs-egress-guard.mjs             # normal run (timer)
 *   node scripts/guard/gcs-egress-guard.mjs --dry-run   # print numbers, never send
 *   node scripts/guard/gcs-egress-guard.mjs --test-alert
 *
 * Thresholds (rolling windows, GB) and cooldowns are env-overridable:
 *   GUARD_10MIN_GB=1  GUARD_1H_GB=2  GUARD_24H_GB=5
 *   GUARD_COOLDOWN_10MIN_MIN=30  GUARD_COOLDOWN_1H_MIN=180  GUARD_COOLDOWN_24H_MIN=1440
 */
import { config as loadDotenv } from 'dotenv';
import {
    BYTES_PER_GB,
    REVOKE_HINT,
    envNumber,
    errorMessage,
    fetchAccessToken,
    formatGb,
    isDirectRun,
    isRecord,
    readState,
    requireCredentials,
    sendAlert,
    writeState,
} from './lib.mjs';

/**
 * @typedef {{
 *   key: string,
 *   seconds: number,
 *   threshold: string,
 *   cooldown: string,
 *   defaultThreshold: number,
 *   defaultCooldown: number,
 * }} EgressWindow
 * @typedef {EgressWindow & { bytes: number, thresholdGb: number, exceeded: boolean }} MeasuredWindow
 */

/** @type {readonly EgressWindow[]} */
const WINDOWS = [
    { key: '10min', seconds: 600, threshold: 'GUARD_10MIN_GB', cooldown: 'GUARD_COOLDOWN_10MIN_MIN', defaultThreshold: 1, defaultCooldown: 30 },
    { key: '1h', seconds: 3600, threshold: 'GUARD_1H_GB', cooldown: 'GUARD_COOLDOWN_1H_MIN', defaultThreshold: 2, defaultCooldown: 180 },
    { key: '24h', seconds: 86400, threshold: 'GUARD_24H_GB', cooldown: 'GUARD_COOLDOWN_24H_MIN', defaultThreshold: 5, defaultCooldown: 1440 },
];
const ERROR_COOLDOWN_MS = 12 * 3600 * 1000;
const MONITORING_API_BASE = 'https://monitoring.googleapis.com';
const MONITORING_MAX_ATTEMPTS = 3;
const DEFAULT_MONITORING_RETRY_DELAY_MS = 3000;

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {number} windowSeconds
 * @param {string} monitoringBase
 * @returns {URL}
 */
const metricUrl = (windowSeconds, monitoringBase) => {
    const end = new Date();
    const start = new Date(end.getTime() - windowSeconds * 1000);
    const url = new URL(`${monitoringBase}/v3/projects/${process.env.GOOGLE_CLOUD_PROJECT}/timeSeries`);
    url.searchParams.set(
        'filter',
        `metric.type="storage.googleapis.com/network/sent_bytes_count" AND resource.label.bucket_name="${process.env.GCS_BUCKET}"`
    );
    url.searchParams.set('interval.startTime', start.toISOString());
    url.searchParams.set('interval.endTime', end.toISOString());
    url.searchParams.set('aggregation.alignmentPeriod', `${windowSeconds}s`);
    url.searchParams.set('aggregation.perSeriesAligner', 'ALIGN_SUM');
    return url;
};

/**
 * Bytes sent from the bucket over the last `windowSeconds`, via Cloud Monitoring.
 * @param {string} token
 * @param {number} windowSeconds
 * @param {string} monitoringBase
 * @returns {Promise<number>}
 */
const fetchEgressBytes = async (token, windowSeconds, monitoringBase) => {
    const retryDelayMs = envNumber('GUARD_MONITORING_RETRY_DELAY_MS', DEFAULT_MONITORING_RETRY_DELAY_MS);
    /** @type {unknown} */
    let lastError;
    for (let attempt = 1; attempt <= MONITORING_MAX_ATTEMPTS; attempt += 1) {
        try {
            const response = await fetch(metricUrl(windowSeconds, monitoringBase), {
                headers: { Authorization: `Bearer ${token}` },
            });
            const rawText = await response.text();
            /** @type {unknown} */
            let payload;
            try {
                payload = JSON.parse(rawText);
            } catch {
                payload = rawText;
            }
            if (!response.ok) {
                const detail = typeof payload === 'string' ? payload.slice(0, 200) : JSON.stringify(payload).slice(0, 200);
                const err = new Error(`monitoring API HTTP ${response.status}: ${detail}`);
                const retryable = response.status === 429 || (response.status >= 500 && response.status <= 599);
                if (retryable && attempt < MONITORING_MAX_ATTEMPTS) {
                    lastError = err;
                    console.warn(`monitoring API transient error (attempt ${attempt}/${MONITORING_MAX_ATTEMPTS}), retrying in ${retryDelayMs}ms: ${err.message}`);
                    await sleep(retryDelayMs);
                    continue;
                }
                throw err;
            }
            if (isRecord(payload) && isRecord(payload.error)) {
                const errorText = typeof payload.error.message === 'string' ? payload.error.message : JSON.stringify(payload.error);
                throw new Error(`monitoring API: ${errorText}`);
            }

            const timeSeries = isRecord(payload) && Array.isArray(payload.timeSeries) ? payload.timeSeries : [];
            let total = 0;
            for (const series of timeSeries) {
                if (!isRecord(series) || !Array.isArray(series.points)) continue;
                const latest = series.points[0];
                if (!isRecord(latest) || !isRecord(latest.value)) continue;
                const rawValue = latest.value.int64Value ?? latest.value.doubleValue ?? 0;
                const parsed = Number(rawValue);
                if (Number.isFinite(parsed)) total += parsed;
            }
            return total;
        } catch (error) {
            lastError = error;
            // Non-retryable HTTP/API errors thrown above already carry the "monitoring API" prefix
            const isMonitoringApiError = error instanceof Error && error.message.startsWith('monitoring API');
            if (!isMonitoringApiError && attempt < MONITORING_MAX_ATTEMPTS) {
                console.warn(`monitoring API network error (attempt ${attempt}/${MONITORING_MAX_ATTEMPTS}), retrying in ${retryDelayMs}ms: ${errorMessage(error)}`);
                await sleep(retryDelayMs);
                continue;
            }
            throw error;
        }
    }
    throw lastError;
};

/**
 * @param {string} token
 * @param {string} monitoringBase
 * @returns {Promise<MeasuredWindow[]>}
 */
const measure = async (token, monitoringBase) => {
    /** @type {MeasuredWindow[]} */
    const results = [];
    for (const window of WINDOWS) {
        const bytes = await fetchEgressBytes(token, window.seconds, monitoringBase);
        const thresholdGb = envNumber(window.threshold, window.defaultThreshold);
        results.push({ ...window, bytes, thresholdGb, exceeded: bytes >= thresholdGb * BYTES_PER_GB });
    }
    return results;
};

/**
 * @param {{
 *   dryRun: boolean,
 *   testAlert: boolean,
 *   getAccessToken?: () => Promise<string>,
 *   monitoringBase?: string,
 * }} options
 * @returns {Promise<void>}
 */
export const runEgressGuard = async ({
    dryRun,
    testAlert,
    getAccessToken = fetchAccessToken,
    monitoringBase = MONITORING_API_BASE,
}) => {
    requireCredentials();
    if (!process.env.GCS_BUCKET || !process.env.GOOGLE_CLOUD_PROJECT) {
        throw new Error('GCS_BUCKET and GOOGLE_CLOUD_PROJECT are required');
    }

    const measured = await measure(await getAccessToken(), monitoringBase);
    const summary = measured.map((entry) => `${entry.key} ${formatGb(entry.bytes)}/${entry.thresholdGb}GB`).join(' | ');
    console.log(`${new Date().toISOString()} egress ${summary}`);

    if (testAlert) {
        if (dryRun) console.log('[dry-run] would send the test alert');
        else await sendAlert('k-on-bot 出流量护栏测试', `测试告警（非异常）。当前桶出流量：${summary}。`);
        return;
    }

    const state = readState();
    const now = Date.now();
    /** @type {Array<{ hit: MeasuredWindow, count: number }>} */
    const toSend = [];

    for (const hit of measured.filter((entry) => entry.exceeded)) {
        const cooldownMs = envNumber(hit.cooldown, hit.defaultCooldown) * 60 * 1000;
        const previous = state.alerts?.[hit.key] ?? { lastSentAt: 0, count: 0 };
        if (now - previous.lastSentAt < cooldownMs) {
            console.log(`  ${hit.key} over threshold but inside cooldown; skip`);
            continue;
        }
        const nextCount = (previous.count ?? 0) + 1;
        state.alerts = { ...state.alerts, [hit.key]: { lastSentAt: now, count: nextCount } };
        toSend.push({ hit, count: nextCount });
    }

    if (toSend.length === 0) return;
    const lines = toSend.map(({ hit, count }) => `${hit.key}: ${formatGb(hit.bytes)}（阈值 ${hit.thresholdGb}GB，第 ${count} 次）`);
    if (dryRun) {
        console.log(`[dry-run] would alert:\n${lines.join('\n')}`);
        return;
    }
    writeState(state);
    await sendAlert(
        'k-on-bot 桶出流量异常',
        [`桶 ${process.env.GCS_BUCKET} 出流量超阈值：`, ...lines, `全部窗口：${summary}`, `如确认异常，立即撤权：${REVOKE_HINT}`].join('\n')
    );
};

if (isDirectRun(import.meta.url)) {
    loadDotenv();
    const flags = new Set(process.argv.slice(2));
    const dryRun = flags.has('--dry-run');
    const testAlert = flags.has('--test-alert');

    runEgressGuard({ dryRun, testAlert }).catch(async (error) => {
        const message = errorMessage(error);
        console.error(`guard failed: ${message}`);
        if (!dryRun) {
            try {
                const state = readState();
                if (Date.now() - (state.lastErrorAt ?? 0) > ERROR_COOLDOWN_MS) {
                    state.lastErrorAt = Date.now();
                    writeState(state);
                    await sendAlert('k-on-bot 出流量护栏自身异常', `监控脚本运行失败，请检查：${message}`);
                }
            } catch (nested) {
                console.error(`could not raise an alert for the failure: ${errorMessage(nested)}`);
            }
        }
        process.exit(1);
    });
}
