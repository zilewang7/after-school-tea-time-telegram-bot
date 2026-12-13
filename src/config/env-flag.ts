/**
 * The one parser of boolean env switches (audit P2-8). Spellings, in any case
 * and with surrounding blanks ignored:
 *
 * - on: 1, true, yes, on
 * - off: 0, false, no, off
 *
 * Anything else, a blank value or an unset key keeps the reader's default, so
 * a typo never flips a switch away from its default.
 *
 * Deliberate exception: TEST_INSTANCE stays strict (`=== '1'`, see
 * instance.ts, media-store-config.ts, ops-diagnostics.ts). It picks the
 * database file and the GCS prefix, so only the exact value the compose file
 * sets may mark a container as the test instance.
 */
import type { EnvSource } from './env-source.js';

const ON_SPELLINGS: ReadonlySet<string> = new Set(['1', 'true', 'yes', 'on']);
const OFF_SPELLINGS: ReadonlySet<string> = new Set(['0', 'false', 'no', 'off']);

/** One raw env value as a switch; unset or unrecognised = `defaultValue` */
export const parseEnvFlag = (raw: string | undefined, defaultValue: boolean): boolean => {
    const normalized = raw?.trim().toLowerCase();
    if (normalized === undefined) return defaultValue;
    if (ON_SPELLINGS.has(normalized)) return true;
    if (OFF_SPELLINGS.has(normalized)) return false;
    return defaultValue;
};

/** A switch of an env object, for the readers that take `env` (tests, read-only probes) */
export const envFlagOf = (env: EnvSource, name: string, defaultValue: boolean): boolean =>
    parseEnvFlag(env[name], defaultValue);

/** A switch of `process.env`, read at call time so tests can flip it */
export const envFlag = (name: string, defaultValue: boolean): boolean =>
    envFlagOf(process.env, name, defaultValue);
