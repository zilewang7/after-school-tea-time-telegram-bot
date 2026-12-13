/**
 * Shared helpers for the bucket-sharing guard scripts: env parsing, the SMS
 * alert channel, the local state file, and the IAM grant itself.
 *
 * The grant is deliberately narrow -- `legacyObjectReader` carries
 * storage.objects.get but no storage.objects.list, so the other side can read
 * exactly the objects we name in a request and cannot enumerate the bucket.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Storage } from '@google-cloud/storage';

/**
 * @typedef {import('@google-cloud/storage').Bucket} GcsBucket
 * @typedef {import('@google-cloud/storage').Policy} GcsPolicy
 * @typedef {NonNullable<GcsPolicy['bindings']>[number]} GcsPolicyBinding
 * @typedef {{ lastSentAt: number, count: number }} AlertWindowState
 * @typedef {{ lastRunAt?: number, lastKind?: string, pendingServiceAgents?: string[] }} ShareWatchState
 * @typedef {{
 *   alerts?: Record<string, AlertWindowState>,
 *   lastErrorAt?: number,
 *   lastDeliveryFailureAt?: number,
 *   shareWatch?: ShareWatchState,
 * }} GuardState
 */

export const BYTES_PER_GB = 1024 ** 3;
export const DEFAULT_SA = 'service-498043028993@gcp-sa-aiplatform.iam.gserviceaccount.com';
export const DEFAULT_ROLE = 'roles/storage.legacyObjectReader';
export const DEFAULT_PREFIX = 'media/';
export const CONDITION_TITLE = 'hub-vertex-media-read';
export const SA_PATTERN = /(service-\d+)@gcp-sa-aiplatform\.iam\.gserviceaccount\.com/;

export const STATE_FILE = resolve(process.cwd(), 'tmp/gcs-guard-state.json');
export const REVOKE_HINT = 'cd ~/dockers/k-on-bot && node scripts/guard/gcs-share.mjs revoke';

const ALERT_TIMEOUT_MS = 15_000;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * @param {unknown} error
 * @returns {string}
 */
export const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

/**
 * True when `moduleUrl` is the entrypoint executed directly by Node.
 * @param {string} moduleUrl
 * @returns {boolean}
 */
export const isDirectRun = (moduleUrl) => {
    const entry = process.argv[1];
    if (!entry) return false;
    const modulePath = fileURLToPath(moduleUrl);
    try {
        return realpathSync(entry) === realpathSync(modulePath);
    } catch {
        return resolve(entry) === modulePath;
    }
};

/**
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
export const envNumber = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
};

/**
 * @param {number} bytes
 * @returns {string}
 */
export const formatGb = (bytes) => `${(bytes / BYTES_PER_GB).toFixed(2)}GB`;

/**
 * @param {string} [overridePath]
 * @returns {string}
 */
const resolveStateFile = (overridePath) =>
    overridePath ?? resolve(process.cwd(), process.env.GCS_GUARD_STATE_FILE ?? 'tmp/gcs-guard-state.json');

/**
 * @param {unknown} raw
 * @returns {GuardState}
 */
const parseGuardState = (raw) => {
    if (!isRecord(raw)) return { alerts: {} };
    /** @type {GuardState} */
    const state = {};
    if (isRecord(raw.alerts)) {
        /** @type {Record<string, AlertWindowState>} */
        const alerts = {};
        for (const [key, entry] of Object.entries(raw.alerts)) {
            if (isRecord(entry) && typeof entry.lastSentAt === 'number' && typeof entry.count === 'number') {
                alerts[key] = { lastSentAt: entry.lastSentAt, count: entry.count };
            }
        }
        state.alerts = alerts;
    } else {
        state.alerts = {};
    }
    if (typeof raw.lastErrorAt === 'number') {
        state.lastErrorAt = raw.lastErrorAt;
    }
    if (typeof raw.lastDeliveryFailureAt === 'number') {
        state.lastDeliveryFailureAt = raw.lastDeliveryFailureAt;
    }
    if (isRecord(raw.shareWatch)) {
        /** @type {ShareWatchState} */
        const shareWatch = {};
        if (typeof raw.shareWatch.lastRunAt === 'number') shareWatch.lastRunAt = raw.shareWatch.lastRunAt;
        if (typeof raw.shareWatch.lastKind === 'string') shareWatch.lastKind = raw.shareWatch.lastKind;
        const pending = raw.shareWatch.pendingServiceAgents;
        if (Array.isArray(pending)) {
            shareWatch.pendingServiceAgents = pending.filter((entry) => typeof entry === 'string');
        }
        state.shareWatch = shareWatch;
    }
    return state;
};

/**
 * @param {string} [stateFile]
 * @returns {GuardState}
 */
export const readState = (stateFile) => {
    try {
        /** @type {unknown} */
        const parsed = JSON.parse(readFileSync(resolveStateFile(stateFile), 'utf8'));
        return parseGuardState(parsed);
    } catch {
        return { alerts: {} };
    }
};

/**
 * @param {GuardState} state
 * @param {string} [stateFile]
 * @returns {void}
 */
export const writeState = (state, stateFile) => {
    const path = resolveStateFile(stateFile);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(state, null, 2));
};

/**
 * Read, change and write the state file in one step. Re-reading right before
 * the write keeps what another guard wrote while this one waited on the network.
 * @param {(state: GuardState) => GuardState} change
 * @param {string} [stateFile]
 * @returns {void}
 */
export const updateState = (change, stateFile) => writeState(change(readState(stateFile)), stateFile);

/**
 * The alert channel itself failed (unset or unsupported URL, unreachable,
 * timed out, non-2xx). Callers keep it apart from the failure being reported:
 * re-alerting through the same channel cannot work, and a cooldown must only
 * start once an alert was really delivered.
 */
export class AlertDeliveryError extends Error {
    /**
     * @param {string} message
     * @param {ErrorOptions} [options]
     */
    constructor(message, options) {
        super(message, options);
        this.name = 'AlertDeliveryError';
    }
}

/**
 * @param {string | undefined} raw
 * @returns {string}
 */
const normalizeAlertUrl = (raw) => {
    if (!raw) throw new AlertDeliveryError('SHOUTRRR_ALERT_URL is not set');
    if (raw.startsWith('generic://')) return `https://${raw.slice('generic://'.length)}`;
    if (raw.startsWith('https://') || raw.startsWith('http://')) return raw;
    throw new AlertDeliveryError(`unsupported alert url (expected generic:// or https://): ${raw.slice(0, 24)}`);
};

/**
 * @param {string} title
 * @param {string} message
 * @returns {Promise<void>} rejects with AlertDeliveryError when the alert did not go out
 */
export const sendAlert = async (title, message) => {
    const url = normalizeAlertUrl(process.env.SHOUTRRR_ALERT_URL);
    /** @type {Response} */
    let response;
    /** @type {string} */
    let text;
    try {
        response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, message }),
            signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
        });
        text = await response.text();
    } catch (error) {
        throw new AlertDeliveryError(`alert webhook unreachable: ${errorMessage(error)}`, { cause: error });
    }
    if (!response.ok) throw new AlertDeliveryError(`alert webhook HTTP ${response.status}: ${text.slice(0, 200)}`);
    console.log(`alert sent: ${title}`);
};

/**
 * Run an alert sender and report any failure as AlertDeliveryError, so an
 * injected sender that throws a plain error is classified like sendAlert.
 * @param {typeof sendAlert} alert
 * @param {string} title
 * @param {string} message
 * @returns {Promise<void>}
 */
export const deliverAlert = async (alert, title, message) => {
    try {
        await alert(title, message);
    } catch (error) {
        throw error instanceof AlertDeliveryError ? error : new AlertDeliveryError(errorMessage(error), { cause: error });
    }
};

/** @returns {string} */
export const credentialPath = () =>
    process.env.GOOGLE_APPLICATION_CREDENTIALS ?? resolve(process.cwd(), 'gcp-sa.json');

/** @returns {string} */
export const requireCredentials = () => {
    const path = credentialPath();
    if (!existsSync(path)) throw new Error(`credentials not found: ${path}`);
    return path;
};

/**
 * @param {string} path
 * @returns {GcsBucket}
 */
const bucketOf = (path) => {
    const name = process.env.GCS_BUCKET;
    if (!name) throw new Error('GCS_BUCKET is required (.env)');
    return new Storage({ keyFilename: path }).bucket(name);
};

/**
 * @param {string} serviceAccount
 * @returns {string}
 */
const asMember = (serviceAccount) =>
    serviceAccount.startsWith('serviceAccount:') ? serviceAccount : `serviceAccount:${serviceAccount}`;

/**
 * @param {string} [prefix]
 * @returns {{ title: string, description: string, expression: string }}
 */
export const buildCondition = (prefix = DEFAULT_PREFIX) => ({
    title: CONDITION_TITLE,
    description: `Read ${process.env.GCS_BUCKET} objects under ${prefix} for the hub's Vertex project`,
    expression: `resource.name.startsWith("projects/_/buckets/${process.env.GCS_BUCKET}/objects/${prefix}")`,
});

/**
 * @param {GcsPolicyBinding} binding
 * @param {string} member
 * @param {string} role
 * @returns {boolean}
 */
const matches = (binding, member, role) => binding.role === role && (binding.members ?? []).includes(member);

/**
 * @param {GcsPolicyBinding} binding
 * @returns {string}
 */
export const describeBinding = (binding) =>
    `${binding.role} <- ${(binding.members ?? []).join(', ')}` +
    (binding.condition ? ` [${binding.condition.expression}]` : '');

/**
 * @param {GcsBucket} bucket
 * @returns {Promise<GcsPolicy>}
 */
const readPolicy = async (bucket) => {
    const [policy] = await bucket.iam.getPolicy({ requestedPolicyVersion: 3 });
    return policy;
};

/**
 * @param {GcsBucket} bucket
 * @param {GcsPolicy} policy
 * @returns {Promise<void>}
 */
const writePolicy = async (bucket, policy) => {
    policy.version = 3;
    await bucket.iam.setPolicy(policy);
};

/**
 * @param {string} [serviceAccount]
 * @param {string} [role]
 * @returns {Promise<GcsPolicyBinding[]>}
 */
export const listShareBindings = async (serviceAccount = DEFAULT_SA, role = DEFAULT_ROLE) => {
    const bucket = bucketOf(requireCredentials());
    const policy = await readPolicy(bucket);
    const member = asMember(serviceAccount);
    return (policy.bindings ?? []).filter((binding) => matches(binding, member, role));
};

/** @returns {Promise<GcsPolicy>} */
export const readSharePolicy = async () => {
    const bucket = bucketOf(requireCredentials());
    return readPolicy(bucket);
};

/**
 * @param {GcsPolicy} policy
 * @returns {string}
 */
export const describePolicy = (policy) => {
    const bindings = policy.bindings ?? [];
    return bindings.length === 0 ? '  (no bindings)' : bindings.map((binding) => `  ${describeBinding(binding)}`).join('\n');
};

/**
 * @param {{ serviceAccount: string, role?: string, prefix?: string, withCondition?: boolean, dryRun?: boolean }} options
 * @returns {Promise<{ changed: false, binding: null } | { changed: true, binding: GcsPolicyBinding }>}
 */
export const grantServiceAgent = async ({
    serviceAccount,
    role = DEFAULT_ROLE,
    prefix = DEFAULT_PREFIX,
    withCondition = true,
    dryRun = false,
}) => {
    const bucket = bucketOf(requireCredentials());
    const policy = await readPolicy(bucket);
    const member = asMember(serviceAccount);
    if ((policy.bindings ?? []).some((binding) => matches(binding, member, role))) {
        return { changed: false, binding: null };
    }
    /** @type {GcsPolicyBinding} */
    const binding = { role, members: [member], ...(withCondition ? { condition: buildCondition(prefix) } : {}) };
    if (!dryRun) await writePolicy(bucket, { ...policy, bindings: [...(policy.bindings ?? []), binding] });
    return { changed: true, binding };
};

/**
 * @param {{ serviceAccount: string, role?: string, dryRun?: boolean }} options
 * @returns {Promise<{ changed: boolean, removed: number }>}
 */
export const revokeServiceAgent = async ({ serviceAccount, role = DEFAULT_ROLE, dryRun = false }) => {
    const bucket = bucketOf(requireCredentials());
    const policy = await readPolicy(bucket);
    const member = asMember(serviceAccount);
    const affected = (policy.bindings ?? []).filter((binding) => matches(binding, member, role));
    if (affected.length === 0) return { changed: false, removed: 0 };
    // Storage merges equal role+condition bindings into one member list, so only
    // this member is dropped -- never the whole binding.
    const bindings = (policy.bindings ?? [])
        .map((binding) =>
            matches(binding, member, role)
                ? { ...binding, members: (binding.members ?? []).filter((entry) => entry !== member) }
                : binding
        )
        .filter((binding) => (binding.members ?? []).length > 0);
    if (!dryRun) await writePolicy(bucket, { ...policy, bindings });
    return { changed: true, removed: affected.length };
};

/**
 * Mint an access token for the guard's own service account.
 * @param {string} [path]
 * @returns {Promise<string>}
 */
export const fetchAccessToken = async (path = requireCredentials()) => {
    const storage = new Storage({ keyFilename: path });
    /** @type {unknown} */
    const result = await storage.authClient.getAccessToken();
    const token =
        typeof result === 'string'
            ? result
            : isRecord(result) && typeof result.token === 'string'
              ? result.token
              : null;
    if (!token) throw new Error('could not acquire an access token');
    return token;
};
