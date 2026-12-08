/**
 * Typed CSS Modules and bare className guard for webapp/src-v2/.
 *
 *   pnpm check:css          read-only verification (exits 1 on any violation)
 *   pnpm check:css --write  sync sibling *.module.css.d.ts declarations
 */
import { fileURLToPath } from 'node:url';
import { checkWebappV2Css } from './lib/check-css.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../', import.meta.url));
const writeMode = process.argv.includes('--write');

const startedAt = performance.now();
const result = checkWebappV2Css(REPOSITORY_ROOT, { write: writeMode });
const seconds = ((performance.now() - startedAt) / 1000).toFixed(2);

if (result.updatedFiles.length > 0) {
    console.log(`check:css: updated ${result.updatedFiles.length} declaration file(s):`);
    for (const file of result.updatedFiles) console.log(`  ${file}`);
}

if (result.violations.length > 0) {
    for (const violation of result.violations) {
        console.error(`${violation.path}:${violation.line}  ${violation.message}`);
    }
    console.error(`check:css: ${result.violations.length} violation(s) found in ${seconds} s`);
    process.exit(1);
}

console.log(
    `check:css: ${result.cssModuleCount} CSS module(s) and ${result.tsxFileCount} TSX file(s) clean in ${seconds} s`
);
