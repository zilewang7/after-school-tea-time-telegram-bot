#!/usr/bin/env node
/**
 * Manage the bucket-level grant that lets the hub's upstream Vertex project read
 * back the media we already hand it as gs:// URIs.
 *
 *   node scripts/guard/gcs-share.mjs status
 *   node scripts/guard/gcs-share.mjs grant   [--sa <email>] [--prefix media/] [--no-condition] [--dry-run]
 *   node scripts/guard/gcs-share.mjs revoke  [--sa <email>] [--dry-run]
 *   node scripts/guard/gcs-share.mjs revoke-all
 *
 * Credentials come from GOOGLE_APPLICATION_CREDENTIALS or ./gcp-sa.json.
 */
import { config as loadDotenv } from 'dotenv';
import {
    CONDITION_TITLE,
    DEFAULT_PREFIX,
    DEFAULT_ROLE,
    DEFAULT_SA,
    describeBinding,
    describePolicy,
    errorMessage,
    grantServiceAgent,
    isDirectRun,
    listShareBindings,
    readSharePolicy,
    requireCredentials,
    revokeServiceAgent,
} from './lib.mjs';

const USAGE =
    'usage: gcs-share.mjs status|grant|revoke|revoke-all [--sa <email>] [--role <role>] [--prefix <p>] [--no-condition] [--dry-run]';

export class CliUsageError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'CliUsageError';
    }
}

/**
 * @typedef {{
 *   positionals: string[],
 *   command: string,
 *   sa: string | undefined,
 *   role: string | undefined,
 *   prefix: string | undefined,
 *   dryRun: boolean,
 *   noCondition: boolean,
 * }} ParsedShareArgs
 */

/**
 * Parse CLI arguments for gcs-share with explicit boolean vs value flags so
 * boolean flags never swallow the following subcommand and value flags never
 * silently turn into booleans.
 *
 * @param {readonly string[]} argv
 * @returns {ParsedShareArgs}
 */
export const parseArgs = (argv) => {
    /** @type {string[]} */
    const positionals = [];
    /** @type {string | undefined} */
    let sa;
    /** @type {string | undefined} */
    let role;
    /** @type {string | undefined} */
    let prefix;
    let dryRun = false;
    let noCondition = false;

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === undefined) continue;
        if (arg === '--') {
            positionals.push(...argv.slice(index + 1));
            break;
        }
        if (!arg.startsWith('--')) {
            positionals.push(arg);
            continue;
        }
        const eqIndex = arg.indexOf('=');
        const rawKey = eqIndex === -1 ? arg.slice(2) : arg.slice(2, eqIndex);
        const inlineValue = eqIndex === -1 ? undefined : arg.slice(eqIndex + 1);

        if (rawKey === 'dry-run' || rawKey === 'no-condition') {
            if (inlineValue !== undefined) {
                throw new CliUsageError(`flag --${rawKey} does not take a value`);
            }
            if (rawKey === 'dry-run') dryRun = true;
            else noCondition = true;
            continue;
        }

        if (rawKey === 'sa' || rawKey === 'role' || rawKey === 'prefix') {
            /** @type {string | undefined} */
            let value;
            if (inlineValue !== undefined) {
                value = inlineValue;
            } else {
                const next = argv[index + 1];
                if (next === undefined || next.startsWith('--')) {
                    throw new CliUsageError(`missing value for --${rawKey}`);
                }
                value = next;
                index += 1;
            }
            if (value === '') {
                throw new CliUsageError(`missing value for --${rawKey}`);
            }
            if (rawKey === 'sa') sa = value;
            else if (rawKey === 'role') role = value;
            else prefix = value;
            continue;
        }

        throw new CliUsageError(`unknown flag: --${rawKey}`);
    }

    return {
        positionals,
        command: positionals[0] ?? 'status',
        sa,
        role,
        prefix,
        dryRun,
        noCondition,
    };
};

/**
 * @param {ParsedShareArgs} parsed
 * @returns {Promise<void>}
 */
const main = async (parsed) => {
    const command = parsed.command;
    const serviceAccount = parsed.sa ?? process.env.HUB_VERTEX_SA ?? DEFAULT_SA;
    const role = parsed.role ?? DEFAULT_ROLE;
    const prefix = parsed.prefix ?? DEFAULT_PREFIX;
    const dryRun = parsed.dryRun;

    if (command !== 'status' && command !== 'grant' && command !== 'revoke' && command !== 'revoke-all') {
        throw new CliUsageError(`unknown command: ${command}`);
    }

    requireCredentials();

    if (command === 'status') {
        const bindings = await listShareBindings(serviceAccount, role);
        const policy = await readSharePolicy();
        console.log(`bucket: gs://${process.env.GCS_BUCKET}`);
        console.log(`grant target: ${serviceAccount} (${role})`);
        console.log(`present: ${bindings.length > 0 ? 'YES' : 'no'}`);
        console.log('all bindings:');
        console.log(describePolicy(policy));
        return;
    }

    if (command === 'grant') {
        const result = await grantServiceAgent({
            serviceAccount,
            role,
            prefix,
            withCondition: !parsed.noCondition,
            dryRun,
        });
        if (!result.changed) {
            console.log('already granted; nothing to do');
            return;
        }
        console.log(`granting: ${describeBinding(result.binding)}`);
        console.log(dryRun ? '(--dry-run: nothing written)' : 'done; IAM propagation usually takes under 2 minutes');
        return;
    }

    if (command === 'revoke') {
        const result = await revokeServiceAgent({ serviceAccount, role, dryRun });
        if (!result.changed) {
            console.log('no matching binding; nothing to revoke');
            return;
        }
        console.log(dryRun ? `(--dry-run: would revoke ${result.removed} binding(s))` : `revoked ${result.removed} binding(s)`);
        return;
    }

    const policy = await readSharePolicy();
    const targets = (policy.bindings ?? [])
        .filter((binding) => binding.role === role && binding.condition?.title?.startsWith(CONDITION_TITLE))
        .flatMap((binding) => binding.members ?? []);
    if (targets.length === 0) {
        console.log('no hub share bindings found');
        return;
    }
    for (const member of targets) {
        await revokeServiceAgent({
            serviceAccount: member.replace(/^serviceAccount:/, ''),
            role,
            dryRun,
        });
        console.log(`${dryRun ? 'would revoke' : 'revoked'} ${member}`);
    }
};

if (isDirectRun(import.meta.url)) {
    loadDotenv();
    let parsed;
    try {
        parsed = parseArgs(process.argv.slice(2));
    } catch (error) {
        console.error(errorMessage(error));
        console.error(USAGE);
        process.exit(2);
    }
    main(parsed).catch((error) => {
        if (error instanceof CliUsageError) {
            console.error(error.message);
            console.error(USAGE);
            process.exit(2);
        }
        console.error('failed:', errorMessage(error));
        process.exit(1);
    });
}
