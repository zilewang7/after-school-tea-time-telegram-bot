import { config as dotenvConfig } from 'dotenv';

export interface LoadEnvOptions {
    /** Environment map to inspect and populate (defaults to `process.env`). */
    readonly env?: NodeJS.ProcessEnv;
    /** Fallback dotenv file path when `K_ON_BOT_ENV_FILE` is unset (defaults to `.env`). */
    readonly defaultPath?: string;
}

export interface LoadEnvResult {
    readonly skipped: boolean;
    readonly path?: string;
    readonly loadedKeys: readonly string[];
}

/**
 * Loads a local dotenv file unless Docker Compose already injected the
 * environment (`K_ON_BOT_ENV_SOURCE=compose`). Keeping containers Fail-Closed
 * prevents `k-on-bot-test` from silently inheriting production `.env` values.
 */
export const loadEnv = (options: LoadEnvOptions = {}): LoadEnvResult => {
    const targetEnv = options.env ?? process.env;
    if (targetEnv.K_ON_BOT_ENV_SOURCE === 'compose') {
        return { skipped: true, loadedKeys: [] };
    }

    const explicitFile = targetEnv.K_ON_BOT_ENV_FILE?.trim();
    const envPath = explicitFile !== undefined && explicitFile.length > 0 ? explicitFile : options.defaultPath;
    const result = dotenvConfig({
        path: envPath,
        processEnv: targetEnv,
        quiet: true,
    });
    const loadedKeys = result.parsed !== undefined ? Object.keys(result.parsed) : [];
    return {
        skipped: false,
        path: envPath ?? '.env',
        loadedKeys,
    };
};

// Side-effect entry for `import './config/load-env.js'` at the top of src/index.ts.
loadEnv();
