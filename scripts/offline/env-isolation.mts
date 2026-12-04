/**
 * Offline cases for Fail-Closed env isolation (Batch D1):
 * - load-env.ts: compose vs local default vs K_ON_BOT_ENV_FILE
 * - gcs-service.ts: media/ vs test-media/ prefix & delete guard
 * - docker-compose.yaml: Fail-Closed barriers for k-on-bot and k-on-bot-test
 * - .env.example & src/env.d.ts: dead-key removal and key declaration sync
 *
 * Run: npx tsx scripts/offline/env-isolation.mts
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

// Prevent load-env.ts top-level side effect from reading any host .env on import.
const previousEnvSource = process.env.K_ON_BOT_ENV_SOURCE;
process.env.K_ON_BOT_ENV_SOURCE = 'compose';

const { loadEnv } = await import('../../src/config/load-env.js');
const {
    buildGcsObjectName,
    canDeleteGcsUri,
    deleteGcsObject,
    GCS_PROD_OBJECT_PREFIX,
    GCS_TEST_OBJECT_PREFIX,
} = await import('../../src/services/gcs-service.js');

if (previousEnvSource === undefined) {
    delete process.env.K_ON_BOT_ENV_SOURCE;
} else {
    process.env.K_ON_BOT_ENV_SOURCE = previousEnvSource;
}

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-env-isolation-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));

const walkTsFiles = (directory: string, out: string[] = []): string[] => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = join(directory, entry.name);
        if (entry.isDirectory()) {
            walkTsFiles(fullPath, out);
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
            out.push(fullPath);
        }
    }
    return out;
};

const COMPOSE_ONLY_ENV_KEYS: ReadonlySet<string> = new Set([
    'COMPOSE_PROFILES',
    'TG_API_ID',
    'TG_API_HASH',
]);

const DEAD_EXAMPLE_KEYS = [
    'WORKSPACE_PREVIEWS_PER_REPLY',
    'MODEL_TRAITS_SHADOW',
    'PICZIT_ENDPOINT',
] as const;

const results: CaseResult[] = [];

results.push(
    await runCase('loadEnv skips reading .env completely when K_ON_BOT_ENV_SOURCE=compose', () => {
        const prodEnvPath = join(scratch, 'prod.env');
        writeFileSync(prodEnvPath, 'SECRET_PROD_FLAG=from-disk\nGCS_BUCKET=prod-bucket\n');

        const env: NodeJS.ProcessEnv = {
            K_ON_BOT_ENV_SOURCE: 'compose',
            K_ON_BOT_ENV_FILE: prodEnvPath,
        };
        const result = loadEnv({ env, defaultPath: prodEnvPath });
        expect(result.skipped === true, 'compose mode reports skipped');
        expect(result.loadedKeys.length === 0, 'compose mode loads zero keys');
        expect(env.SECRET_PROD_FLAG === undefined, 'secret from disk was not loaded');
        expect(env.GCS_BUCKET === undefined, 'GCS_BUCKET from disk was not loaded');
    }),
);

results.push(
    await runCase('loadEnv loads defaultPath in local mode without overriding preset keys', () => {
        const localEnvPath = join(scratch, 'local.env');
        writeFileSync(localEnvPath, 'BOT_NAME=FromFile\nDEFAULT_MODEL=gemini-file\n');

        const env: NodeJS.ProcessEnv = {
            BOT_NAME: 'PresetValue',
        };
        const result = loadEnv({ env, defaultPath: localEnvPath });
        expect(result.skipped === false, 'local mode loads dotenv');
        expect(result.path === localEnvPath, 'reports loaded path');
        expect(env.BOT_NAME === 'PresetValue', 'existing env var wins over dotenv file');
        expect(env.DEFAULT_MODEL === 'gemini-file', 'missing env var populated from dotenv file');
    }),
);

results.push(
    await runCase('loadEnv respects K_ON_BOT_ENV_FILE override when not in compose mode', () => {
        const defaultPath = join(scratch, 'default.env');
        const customPath = join(scratch, 'custom.env');
        writeFileSync(defaultPath, 'DEFAULT_MODEL=from-default\n');
        writeFileSync(customPath, 'DEFAULT_MODEL=from-custom\n');

        const env: NodeJS.ProcessEnv = {
            K_ON_BOT_ENV_FILE: customPath,
        };
        const result = loadEnv({ env, defaultPath });
        expect(result.skipped === false, 'custom file mode loads dotenv');
        expect(result.path === customPath, 'uses K_ON_BOT_ENV_FILE path');
        expect(env.DEFAULT_MODEL === 'from-custom', 'reads value from K_ON_BOT_ENV_FILE');
    }),
);

results.push(
    await runCase('GCS object prefix isolates test-media/ from media/ and blocks cross-prefix deletes', async () => {
        const previousTestInstance = process.env.TEST_INSTANCE;
        try {
            delete process.env.TEST_INSTANCE;
            expect(
                buildGcsObjectName('out:sha256/abc-123') === `${GCS_PROD_OBJECT_PREFIX}out_sha256_abc-123`,
                'production uses media/<safeId>',
            );
            expect(canDeleteGcsUri('gs://my-bucket/media/abc') === true, 'production can delete media/ URIs');
            expect(canDeleteGcsUri('not-a-gs-uri') === false, 'malformed URI is rejected');

            process.env.TEST_INSTANCE = '1';
            expect(
                buildGcsObjectName('out:sha256/abc-123') === `${GCS_TEST_OBJECT_PREFIX}out_sha256_abc-123`,
                'test instance uses test-media/<safeId>',
            );
            expect(canDeleteGcsUri('gs://my-bucket/test-media/abc') === true, 'test instance can delete test-media/ URIs');
            expect(canDeleteGcsUri('gs://my-bucket/media/abc') === false, 'test instance cannot delete production media/ URIs');

            // Refusal path returns early before touching GCS Storage SDK.
            const warnings: unknown[][] = [];
            const originalWarn = console.warn;
            console.warn = (...args: unknown[]): void => {
                warnings.push(args);
            };
            try {
                await deleteGcsObject('gs://my-bucket/media/prod-file');
            } finally {
                console.warn = originalWarn;
            }
            expect(warnings.length === 1, 'test instance logs warning when refusing production object delete');
        } finally {
            if (previousTestInstance === undefined) {
                delete process.env.TEST_INSTANCE;
            } else {
                process.env.TEST_INSTANCE = previousTestInstance;
            }
        }
    }),
);

results.push(
    await runCase('docker-compose.yaml enforces Fail-Closed barriers for k-on-bot and k-on-bot-test', () => {
        const compose = readFileSync(join(REPOSITORY_ROOT, 'docker-compose.yaml'), 'utf8');
        const prodSection = compose.slice(compose.indexOf('  k-on-bot:'), compose.indexOf('  k-on-bot-test:'));
        const testSection = compose.slice(compose.indexOf('  k-on-bot-test:'), compose.indexOf('  tgs-converter:'));

        expect(prodSection.includes('K_ON_BOT_ENV_SOURCE=compose'), 'k-on-bot sets K_ON_BOT_ENV_SOURCE=compose');
        expect(!prodSection.includes('./.env:/app/k-on-bot/.env'), 'k-on-bot drops redundant .env bind mount');
        expect(!prodSection.includes('${GCS_BUCKET:-}'), 'k-on-bot drops redundant env interpolation');

        expect(testSection.includes('K_ON_BOT_ENV_SOURCE=compose'), 'k-on-bot-test sets K_ON_BOT_ENV_SOURCE=compose');
        expect(testSection.includes('TEST_INSTANCE=1'), 'k-on-bot-test hardcodes TEST_INSTANCE=1');
        expect(
            testSection.includes('/dev/null:/app/k-on-bot/.env:ro'),
            'k-on-bot-test masks host .env with /dev/null:ro',
        );
    }),
);

results.push(
    await runCase('.env.example has no dead keys and all runtime keys are declared in src/env.d.ts', () => {
        const exampleText = readFileSync(join(REPOSITORY_ROOT, '.env.example'), 'utf8');
        const envDtsText = readFileSync(join(REPOSITORY_ROOT, 'src/env.d.ts'), 'utf8');

        const exampleKeys = new Set(
            [...exampleText.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1] ?? ''),
        );
        const dtsKeys = new Set(
            [...envDtsText.matchAll(/^\s+([A-Z][A-Z0-9_]+)\?:/gm)].map((match) => match[1] ?? ''),
        );

        for (const deadKey of DEAD_EXAMPLE_KEYS) {
            expect(!exampleKeys.has(deadKey), `.env.example does not list retired key ${deadKey}`);
        }

        const missingFromDts = [...exampleKeys].filter(
            (key) => key.length > 0 && !COMPOSE_ONLY_ENV_KEYS.has(key) && !dtsKeys.has(key),
        );
        expect(
            missingFromDts.length === 0,
            `all runtime keys in .env.example are declared in src/env.d.ts (missing: ${missingFromDts.join(', ')})`,
        );

        const srcFiles = walkTsFiles(join(REPOSITORY_ROOT, 'src'));
        const undeclaredSrcKeys = new Set<string>();
        for (const file of srcFiles) {
            const text = readFileSync(file, 'utf8');
            for (const match of text.matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]+)/g)) {
                const key = match[1];
                if (key !== undefined && !dtsKeys.has(key)) {
                    undeclaredSrcKeys.add(key);
                }
            }
        }
        expect(
            undeclaredSrcKeys.size === 0,
            `all process.env.* keys read in src/ are declared in src/env.d.ts (missing: ${[...undeclaredSrcKeys].sort().join(', ')})`,
        );
    }),
);

reportResults(results);
