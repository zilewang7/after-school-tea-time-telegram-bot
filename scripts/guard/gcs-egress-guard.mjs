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
 * Each Monitoring API request gets up to 3 attempts:
 *   GUARD_MONITORING_TIMEOUT_MS=20000 (per attempt, body included)
 *   GUARD_MONITORING_RETRY_DELAY_MS=3000
 *
 * Failure semantics: 429/5xx, network errors, timeouts and an HTTP 200 whose
 * body is not a JSON object are retried, then reported (never read as 0 bytes);
 * other 4xx and API error objects are reported at once. A cooldown is written
 * only after its alert was delivered. A failed delivery leaves every cooldown
 * alone (the next run alerts again), is never re-alerted through the same
 * channel, and is recorded as lastDeliveryFailureAt. A guard failure is
 * alerted at most once per 12 h (lastErrorAt).
 */
import { config as loadDotenv } from 'dotenv';
import {
    AlertDeliveryError,
    BYTES_PER_GB,
    REVOKE_HINT,
    deliverAlert,
    envNumber,
    errorMessage,
    fetchAccessToken,
    formatGb,
    isDirectRun,
    isRecord,
    readState,
    requireCredentials,
    sendAlert,
    updateState,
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
 * @typedef {{ hit: MeasuredWindow, count: number }} DueAlert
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
const DEFAULT_MONITORING_TIMEOUT_MS = 20_000;
const EGRESS_ALERT_TITLE = 'k-on-bot 桶出流量异常';
const GUARD_FAILURE_ALERT_TITLE = 'k-on-bot 出流量护栏自身异常';

/**
 * A failed Monitoring API attempt. `retryable` says whether another attempt
 * can help: 429/5xx, network errors, timeouts and a 200 body that is not a
 * JSON object can; other 4xx and API error objects cannot.
 */
export class MonitoringApiError extends Error {
    /**
     * @param {string} message
     * @param {{ retryable: boolean, cause?: unknown }} options
     */
    constructor(message, { retryable, cause }) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = 'MonitoringApiError';
        /** @readonly */
        this.retryable = retryable;
    }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {unknown} error
 * @returns {boolean}
 */
const isTimeoutError = (error) => error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

/**
 * @param {number} status
 * @returns {boolean}
 */
const isRetryableStatus = (status) => status === 429 || (status >= 500 && status <= 599);

/**
 * @param {string} text
 * @returns {unknown} undefined when the text is not JSON
 */
const parseJsonOrUndefined = (text) => {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
};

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
 * Sum of the latest point of every series in a timeSeries.list payload. A
 * valid payload without `timeSeries` (`{}`) means no traffic: 0.
 * @param {Record<string, unknown>} payload
 * @returns {number}
 */
const sumSentBytes = (payload) => {
    const timeSeries = Array.isArray(payload.timeSeries) ? payload.timeSeries : [];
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
};

/**
 * One Monitoring API attempt; `timeoutMs` bounds the headers and the body read.
 * @param {URL} url
 * @param {string} token
 * @param {number} timeoutMs
 * @returns {Promise<number>}
 */
const fetchEgressBytesOnce = async (url, token, timeoutMs) => {
    /** @type {Response} */
    let response;
    /** @type {string} */
    let rawText;
    try {
        response = await fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(timeoutMs),
        });
        rawText = await response.text();
    } catch (error) {
        const message = isTimeoutError(error)
            ? `monitoring API timed out after ${timeoutMs}ms`
            : `monitoring API network error: ${errorMessage(error)}`;
        throw new MonitoringApiError(message, { retryable: true, cause: error });
    }
    if (!response.ok) {
        throw new MonitoringApiError(`monitoring API HTTP ${response.status}: ${rawText.slice(0, 200)}`, {
            retryable: isRetryableStatus(response.status),
        });
    }
    const payload = parseJsonOrUndefined(rawText);
    // An HTML or truncated 200 must not read as "no egress"
    if (!isRecord(payload)) {
        throw new MonitoringApiError(
            `monitoring API HTTP ${response.status} returned a non-JSON-object body: ${rawText.slice(0, 200)}`,
            { retryable: true }
        );
    }
    if (isRecord(payload.error)) {
        const errorText = typeof payload.error.message === 'string' ? payload.error.message : JSON.stringify(payload.error);
        throw new MonitoringApiError(`monitoring API: ${errorText}`, { retryable: false });
    }
    return sumSentBytes(payload);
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
    const timeoutMs = envNumber('GUARD_MONITORING_TIMEOUT_MS', DEFAULT_MONITORING_TIMEOUT_MS);
    /** @type {MonitoringApiError | undefined} */
    let lastError;
    for (let attempt = 1; attempt <= MONITORING_MAX_ATTEMPTS; attempt += 1) {
        try {
            return await fetchEgressBytesOnce(metricUrl(windowSeconds, monitoringBase), token, timeoutMs);
        } catch (error) {
            if (!(error instanceof MonitoringApiError) || !error.retryable) throw error;
            lastError = error;
        }
        if (attempt < MONITORING_MAX_ATTEMPTS) {
            console.warn(
                `monitoring API attempt ${attempt}/${MONITORING_MAX_ATTEMPTS} failed, retrying in ${retryDelayMs}ms: ${lastError.message}`
            );
            await sleep(retryDelayMs);
        }
    }
    throw new MonitoringApiError(`${lastError?.message ?? 'monitoring API failed'} (all ${MONITORING_MAX_ATTEMPTS} attempts failed)`, {
        retryable: true,
        cause: lastError,
    });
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
 * Exceeded windows whose cooldown has passed, with the count each would carry.
 * Pure: the state changes only after the alert was delivered.
 * @param {MeasuredWindow[]} measured
 * @param {import('./lib.mjs').GuardState} state
 * @param {number} now
 * @returns {DueAlert[]}
 */
const dueAlertsOf = (measured, state, now) => {
    /** @type {DueAlert[]} */
    const due = [];
    for (const hit of measured.filter((entry) => entry.exceeded)) {
        const cooldownMs = envNumber(hit.cooldown, hit.defaultCooldown) * 60 * 1000;
        const previous = state.alerts?.[hit.key] ?? { lastSentAt: 0, count: 0 };
        if (now - previous.lastSentAt < cooldownMs) {
            console.log(`  ${hit.key} over threshold but inside cooldown; skip`);
            continue;
        }
        due.push({ hit, count: (previous.count ?? 0) + 1 });
    }
    return due;
};

/**
 * @param {{
 *   dryRun: boolean,
 *   testAlert: boolean,
 *   getAccessToken?: () => Promise<string>,
 *   monitoringBase?: string,
 *   alert?: typeof sendAlert,
 * }} options
 * @returns {Promise<void>}
 */
export const runEgressGuard = async ({
    dryRun,
    testAlert,
    getAccessToken = fetchAccessToken,
    monitoringBase = MONITORING_API_BASE,
    alert = sendAlert,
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
        else await deliverAlert(alert, 'k-on-bot 出流量护栏测试', `测试告警（非异常）。当前桶出流量：${summary}。`);
        return;
    }

    const now = Date.now();
    const due = dueAlertsOf(measured, readState(), now);
    if (due.length === 0) return;
    const lines = due.map(({ hit, count }) => `${hit.key}: ${formatGb(hit.bytes)}（阈值 ${hit.thresholdGb}GB，第 ${count} 次）`);
    if (dryRun) {
        console.log(`[dry-run] would alert:\n${lines.join('\n')}`);
        return;
    }
    await deliverAlert(
        alert,
        EGRESS_ALERT_TITLE,
        [`桶 ${process.env.GCS_BUCKET} 出流量超阈值：`, ...lines, `全部窗口：${summary}`, `如确认异常，立即撤权：${REVOKE_HINT}`].join('\n')
    );
    // Only now does each window's cooldown start: a failed send is retried next run
    const sent = Object.fromEntries(due.map(({ hit, count }) => [hit.key, { lastSentAt: now, count }]));
    updateState((state) => ({ ...state, alerts: { ...state.alerts, ...sent } }));
};

/**
 * @param {number} now
 * @returns {void}
 */
const recordDeliveryFailure = (now) => updateState((state) => ({ ...state, lastDeliveryFailureAt: now }));

/**
 * Failure handler of a run. A failed alert delivery is recorded and never
 * re-alerted through the same broken channel; it leaves lastErrorAt alone.
 * Any other failure (Monitoring API, config) is alerted at most once per
 * ERROR_COOLDOWN_MS, and that cooldown starts only after the alert went out.
 * @param {unknown} error
 * @param {{ dryRun: boolean, alert?: typeof sendAlert, now?: number }} options
 * @returns {Promise<void>}
 */
export const reportGuardFailure = async (error, { dryRun, alert = sendAlert, now = Date.now() }) => {
    if (dryRun) return;
    if (error instanceof AlertDeliveryError) {
        console.error('alert delivery failed; not re-alerting through the same channel');
        recordDeliveryFailure(now);
        return;
    }
    const lastErrorAt = readState().lastErrorAt ?? 0;
    if (now - lastErrorAt < ERROR_COOLDOWN_MS) {
        console.error('guard failure alert is inside its cooldown; skip');
        return;
    }
    try {
        await deliverAlert(alert, GUARD_FAILURE_ALERT_TITLE, `监控脚本运行失败，请检查：${errorMessage(error)}`);
    } catch (deliveryError) {
        console.error(`could not raise an alert for the failure: ${errorMessage(deliveryError)}`);
        recordDeliveryFailure(now);
        return;
    }
    updateState((state) => ({ ...state, lastErrorAt: now }));
};

if (isDirectRun(import.meta.url)) {
    loadDotenv();
    const flags = new Set(process.argv.slice(2));
    const dryRun = flags.has('--dry-run');
    const testAlert = flags.has('--test-alert');

    runEgressGuard({ dryRun, testAlert }).catch(async (error) => {
        console.error(`guard failed: ${errorMessage(error)}`);
        try {
            await reportGuardFailure(error, { dryRun });
        } catch (nested) {
            console.error(`could not record the failure: ${errorMessage(nested)}`);
        }
        process.exit(1);
    });
}
