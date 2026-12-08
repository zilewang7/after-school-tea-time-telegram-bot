/**
 * Offline boundary & quality-gate tests for Mini App v2 (Batch 0B):
 * - Scans webapp/src-v2/** to enforce zero imports into webapp/src/ (only
 *   src/shared/contracts/ and webapp/tools-core/ allowed outside src-v2).
 * - Enforces webapp/tools-core/ purity (6 single-source files, zero UI/React/app imports).
 * - Verifies F0->F4 unidirectional layering, F1 DAG, F2 isolation, F3 cross-feature
 *   ban, F4 lazy-only imports into F3, cycle detection, and unlisted-entry checks.
 * - Verifies Typed CSS Modules sync and bare string className rejection (check:css).
 * - Smoke-tests root devDependency happy-dom resolution for Layer 3 DOM tests.
 *
 * Run: npx tsx scripts/offline/webapp-v2-boundary.mts
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    checkWebappV2Css,
    extractCssModuleExports,
    findBareClassNameLiterals,
    renderCssModuleDts,
} from '../lib/check-css.mts';
import { analyzeSources } from '../lib/check-deps/analyze-sources.mts';
import { baselineOf, EMPTY_BASELINE } from '../lib/check-deps/baseline.mts';
import { factsOf } from '../lib/check-deps/file-facts.mts';
import { findNewViolations } from '../lib/check-deps/new-violations.mts';
import { readSourceFiles } from '../lib/check-deps/source-files.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'k-on-bot-v2-boundary-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));

const EXPECTED_TOOLS_CORE_FILES = [
    'clipboard-html.ts',
    'clipboard-parse.ts',
    'entity-convert.ts',
    'platform-channel.ts',
    'telegram-markdown.ts',
    'types.ts',
] as const;

const sourcesOf = (files: Record<string, string>): Map<string, string> => new Map(Object.entries(files));
const keysOf = (violations: readonly { key: string }[]): string[] => violations.map((violation) => violation.key);

const CLEAN_V2_TREE: Record<string, string> = {
    'webapp/src-v2/contracts/index.ts': `export type { PanelErrorCode } from './types';\n`,
    'webapp/src-v2/contracts/types.ts': `export type PanelErrorCode = 'conflict';\n`,
    'webapp/src-v2/shared/text.ts': `export const trim = (value: string): string => value.trim();\n`,
    'webapp/src-v2/host/bridge.ts': `import { trim } from '../shared/text';\nexport const hostName = (): string => trim('tg');\n`,
    'webapp/src-v2/api/client.ts': `import type { PanelErrorCode } from '../contracts';\nexport type ApiCode = PanelErrorCode;\nexport const fetchData = (): string => 'ok';\n`,
    'webapp/src-v2/realtime/manager.ts': `import { fetchData } from '../api/client';\nexport const connect = (): string => fetchData();\n`,
    'webapp/src-v2/query/client.ts': `import { fetchData } from '../api/client';\nimport { connect } from '../realtime/manager';\nexport const createQuery = (): string => fetchData() + connect();\n`,
    'webapp/src-v2/ui/button.tsx': `import { hostName } from '../host/bridge';\nexport const Button = (): string => hostName();\n`,
    'webapp/src-v2/features/home/home-page.tsx': `import { Button } from '../../ui/button';\nimport { createQuery } from '../../query/client';\nexport const HomePage = (): string => Button() + createQuery();\n`,
    'webapp/src-v2/features/home/index.ts': `export { HomePage } from './home-page';\n`,
    'webapp/src-v2/features/ops/ops-page.tsx': `import { Button } from '../../ui/button';\nexport const OpsPage = (): string => Button();\n`,
    'webapp/src-v2/features/ops/index.ts': `export { OpsPage } from './ops-page';\n`,
    'webapp/src-v2/app/router.tsx': `export const loadHome = () => import('../features/home');\nexport type OpsMod = typeof import('../features/ops');\n`,
    'webapp/src-v2/main.tsx': `import { loadHome } from './app/router';\nvoid loadHome();\n`,
};

const results: CaseResult[] = [];

results.push(
    await runCase('live webapp/src-v2/** has zero imports into webapp/src/ and obeys external boundary whitelist', () => {
        const sources = readSourceFiles(REPOSITORY_ROOT, ['webapp/src-v2']);
        expect(sources.size > 0, `webapp/src-v2 contains TypeScript sources (count=${sources.size})`);

        const forbiddenExternal: string[] = [];
        for (const [repoPath, text] of sources) {
            const facts = factsOf(repoPath, text);
            for (const reference of facts.references) {
                const { specifier, line } = reference;
                if (specifier.startsWith('.')) {
                    const resolved = posix.normalize(posix.join(posix.dirname(repoPath), specifier));
                    if (resolved.startsWith('webapp/src-v2/')) continue;
                    if (resolved.startsWith('src/shared/contracts/')) continue;
                    if (resolved.startsWith('webapp/tools-core/')) {
                        if (!repoPath.startsWith('webapp/src-v2/features/tools/')) {
                            forbiddenExternal.push(`${repoPath}:${line} imports ${resolved} outside features/tools/`);
                        }
                        continue;
                    }
                    forbiddenExternal.push(`${repoPath}:${line} imports ${specifier} (-> ${resolved})`);
                    continue;
                }
                if (specifier === 'telegram-md-entities' && !repoPath.startsWith('webapp/src-v2/features/tools/')) {
                    forbiddenExternal.push(`${repoPath}:${line} imports telegram-md-entities outside features/tools/`);
                }
            }
        }

        expect(
            forbiddenExternal.length === 0,
            `zero forbidden external imports in webapp/src-v2 (found: ${forbiddenExternal.join('; ')})`
        );

        const findings = analyzeSources(sources);
        expect(
            findNewViolations(findings, EMPTY_BASELINE).length === 0,
            `live webapp/src-v2 passes all check-deps rules with zero violations`
        );
    })
);

results.push(
    await runCase('webapp/tools-core/ holds the 6 pure single-source files and legacy webapp/src/tools/ is removed', () => {
        expect(!existsSync(join(REPOSITORY_ROOT, 'webapp/src/tools')), 'legacy webapp/src/tools/ directory is gone');

        const coreDir = join(REPOSITORY_ROOT, 'webapp/tools-core');
        expect(existsSync(coreDir), 'webapp/tools-core/ exists');
        const files = readdirSync(coreDir).sort();
        expect(
            files.join(',') === [...EXPECTED_TOOLS_CORE_FILES].sort().join(','),
            `webapp/tools-core/ contains the exact 6 core files (got: ${files.join(', ')})`
        );

        const violations: string[] = [];
        for (const file of EXPECTED_TOOLS_CORE_FILES) {
            const repoPath = `webapp/tools-core/${file}`;
            const sources = readSourceFiles(REPOSITORY_ROOT, ['webapp/tools-core']);
            const text = sources.get(repoPath) ?? '';
            const facts = factsOf(repoPath, text);
            for (const reference of facts.references) {
                const { specifier, line } = reference;
                if (specifier === 'telegram-md-entities') continue;
                if (specifier.startsWith('./')) {
                    const resolved = posix.normalize(posix.join('webapp/tools-core', specifier));
                    if (resolved.startsWith('webapp/tools-core/')) continue;
                }
                violations.push(`${repoPath}:${line} forbidden import "${specifier}"`);
            }
        }
        expect(violations.length === 0, `tools-core has zero forbidden imports (found: ${violations.join('; ')})`);
    })
);

results.push(
    await runCase('webapp-layers: clean F0->F4 tree passes; upward, F1 DAG, F2 isolation, cross-feature, and F4 static imports fail', () => {
        const cleanFindings = analyzeSources(sourcesOf(CLEAN_V2_TREE));
        expect(findNewViolations(cleanFindings, EMPTY_BASELINE).length === 0, 'clean v2 F0->F4 tree has zero violations');

        // 1) Upward imports across F0->F4 (value, type, dynamic)
        const upwardFindings = analyzeSources(
            sourcesOf({
                ...CLEAN_V2_TREE,
                'webapp/src-v2/shared/text.ts': `import { hostName } from '../host/bridge';\nexport const trim = (): string => hostName();\n`,
                'webapp/src-v2/api/client.ts': `import type { Button } from '../ui/button';\nexport type B = typeof Button;\nexport const fetchData = (): string => 'ok';\n`,
                'webapp/src-v2/ui/button.tsx': `export const Button = () => import('../features/home');\n`,
            })
        );
        expect(
            keysOf(upwardFindings.upwardImports).join('|') ===
                [
                    'webapp/src-v2/api/client.ts -> webapp/src-v2/ui/button.tsx (type)',
                    'webapp/src-v2/shared/text.ts -> webapp/src-v2/host/bridge.ts',
                    'webapp/src-v2/ui/button.tsx -> webapp/src-v2/features/home/index.ts',
                ].join('|'),
            `upward value, type, and dynamic imports are all caught (got: ${keysOf(upwardFindings.upwardImports).join('|')})`
        );

        // 2) F1 internal DAG violation: api -> host and realtime -> query
        const f1Findings = analyzeSources(
            sourcesOf({
                ...CLEAN_V2_TREE,
                'webapp/src-v2/api/client.ts': `import { hostName } from '../host/bridge';\nexport const fetchData = (): string => hostName();\n`,
                'webapp/src-v2/realtime/manager.ts': `import { createQuery } from '../query/client';\nexport const connect = (): string => createQuery();\n`,
            })
        );
        expect(
            keysOf(f1Findings.upwardImports).includes('webapp/src-v2/api/client.ts -> webapp/src-v2/host/bridge.ts') &&
                keysOf(f1Findings.upwardImports).includes('webapp/src-v2/realtime/manager.ts -> webapp/src-v2/query/client.ts'),
            'F1 internal DAG rejects api->host and realtime->query'
        );

        // 3) F2 isolation: ui -> api / query forbidden while ui -> host allowed
        const f2Findings = analyzeSources(
            sourcesOf({
                ...CLEAN_V2_TREE,
                'webapp/src-v2/ui/button.tsx': `import { hostName } from '../host/bridge';\nimport { fetchData } from '../api/client';\nexport const Button = (): string => hostName() + fetchData();\n`,
            })
        );
        expect(
            keysOf(f2Findings.upwardImports).join('|') === 'webapp/src-v2/ui/button.tsx -> webapp/src-v2/api/client.ts',
            'ui->host allowed, ui->api rejected'
        );

        // 4) F3 cross-feature ban (value, type, dynamic)
        const crossFeatureFindings = analyzeSources(
            sourcesOf({
                ...CLEAN_V2_TREE,
                'webapp/src-v2/features/home/home-page.tsx': `import { OpsPage } from '../ops/ops-page';\nexport const HomePage = (): string => OpsPage();\n`,
                'webapp/src-v2/features/ops/ops-page.tsx': `import type { HomePage } from '../home/home-page';\nexport type H = typeof HomePage;\nexport const OpsPage = (): string => 'ops';\n`,
            })
        );
        expect(
            keysOf(crossFeatureFindings.upwardImports).join('|') ===
                [
                    'webapp/src-v2/features/home/home-page.tsx -> webapp/src-v2/features/ops/ops-page.tsx',
                    'webapp/src-v2/features/ops/ops-page.tsx -> webapp/src-v2/features/home/home-page.tsx (type)',
                ].join('|'),
            'cross-feature value and type imports are rejected'
        );

        // 5) F4 static import of F3 rejected; dynamic import allowed
        const f4Findings = analyzeSources(
            sourcesOf({
                ...CLEAN_V2_TREE,
                'webapp/src-v2/app/router.tsx': `import { HomePage } from '../features/home';\nexport const loadHome = (): string => HomePage();\n`,
            })
        );
        expect(
            keysOf(f4Findings.upwardImports).join('|') === 'webapp/src-v2/app/router.tsx -> webapp/src-v2/features/home/index.ts',
            'static value import from app into features is rejected'
        );

        // 6) Static cycle inside webapp/src-v2
        const cycleFindings = analyzeSources(
            sourcesOf({
                ...CLEAN_V2_TREE,
                'webapp/src-v2/shared/a.ts': `import { b } from './b';\nexport const a = (): string => b();\n`,
                'webapp/src-v2/shared/b.ts': `import { a } from './a';\nexport const b = (): string => a();\n`,
            })
        );
        expect(cycleFindings.cycleCount === 1 && cycleFindings.importCycles.length === 2, 'static cycle in webapp/src-v2 is detected');

        // 7) Unlisted entry in webapp/src-v2 cannot be baselined
        const unlistedFindings = analyzeSources(
            sourcesOf({
                ...CLEAN_V2_TREE,
                'webapp/src-v2/misc/orphan.ts': `export const x = 1;\n`,
            })
        );
        expect(keysOf(unlistedFindings.unlistedEntries).join('|') === 'webapp/src-v2/misc', 'unlisted top-level entry is reported');
        expect(
            findNewViolations(unlistedFindings, baselineOf(unlistedFindings)).length === 1,
            'unlisted webapp/src-v2 entry is never covered by baseline'
        );
    })
);

results.push(
    await runCase('check:css enforces Typed CSS Modules sync, nested @layer parsing, and bare className ban', () => {
        // 1) Live repo passes
        const liveResult = checkWebappV2Css(REPOSITORY_ROOT);
        expect(
            liveResult.violations.length === 0 && liveResult.cssModuleCount >= 1,
            `live webapp/src-v2 passes check:css (modules=${liveResult.cssModuleCount}, violations=${liveResult.violations.length})`
        );

        // 2) Extractor handles @layer, @media, url(.png), comments, @keyframes, camelCase
        const extracted = extractCssModuleExports(`
            @layer primitives {
                /* .commented-out { color: red; } */
                .card-root, .card-header:hover {
                    background: url(icon.png);
                    content: ".quoted-not-a-class";
                }
                @media (min-width: 768px) {
                    .card-wide { display: grid; }
                }
                @keyframes fade-in {
                    from { opacity: 0; }
                    to { opacity: 1; }
                }
            }
        `);
        expect(
            extracted.join(',') === 'cardHeader,cardRoot,cardWide',
            `extracted exact camelCase exports (got: ${extracted.join(',')})`
        );
        expect(
            renderCssModuleDts(extracted) ===
                'export declare const cardHeader: string;\nexport declare const cardRoot: string;\nexport declare const cardWide: string;\n',
            'renders sorted named declarations without export default'
        );

        // 3) Bare className detection + tools-quote-* whitelist
        const badTsx = findBareClassNameLiterals(
            'webapp/src-v2/ui/sample.tsx',
            `export const Sample = () => <div className="card"><span className={"row"} /><b className={\`tag\`} /><i className={styles.ok} /></div>;\n`
        );
        expect(badTsx.length === 3, `catches string, expr-string, and template bare classNames (got ${badTsx.length})`);

        const allowedToolsQuote = findBareClassNameLiterals(
            'webapp/src-v2/features/tools/md-entities/forward.tsx',
            `export const F = () => <label className="tools-quote-toggle"><span className="tools-quote-toggle-label" /></label>;\n`
        );
        expect(allowedToolsQuote.length === 0, 'tools-quote-* whitelist is permitted inside features/tools/md-entities/');

        const disallowedToolsQuoteOutside = findBareClassNameLiterals(
            'webapp/src-v2/features/home/home.tsx',
            `export const H = () => <div className="tools-quote-toggle" />;\n`
        );
        expect(disallowedToolsQuoteOutside.length === 1, 'tools-quote-* is rejected outside features/tools/md-entities/');

        // 4) Temp directory sync checks: missing .d.ts, out-of-sync .d.ts, export default, orphan .d.ts, wildcard *.css
        const fixtureRoot = join(scratch, 'css-fixture');
        const uiDir = join(fixtureRoot, 'webapp/src-v2/ui');
        mkdirSync(uiDir, { recursive: true });
        writeFileSync(join(uiDir, 'missing.module.css'), '.box-a { color: red; }\n', 'utf8');
        writeFileSync(join(uiDir, 'stale.module.css'), '.box-b { color: blue; }\n', 'utf8');
        writeFileSync(join(uiDir, 'stale.module.css.d.ts'), 'export default {} as Record<string, string>;\n', 'utf8');
        writeFileSync(join(uiDir, 'orphan.module.css.d.ts'), 'export declare const ghost: string;\n', 'utf8');
        writeFileSync(join(uiDir, 'bad-types.d.ts'), `declare module '*.css';\n`, 'utf8');

        const fixtureResult = checkWebappV2Css(fixtureRoot);
        const messages = fixtureResult.violations.map((v) => `${v.path}: ${v.message}`);
        expect(messages.some((m) => m.includes('missing.module.css') && m.includes('missing')), 'detects missing .d.ts');
        expect(messages.some((m) => m.includes('stale.module.css.d.ts') && m.includes('export default')), 'detects export default in .d.ts');
        expect(messages.some((m) => m.includes('stale.module.css.d.ts') && m.includes('out of sync')), 'detects out-of-sync .d.ts');
        expect(messages.some((m) => m.includes('orphan.module.css.d.ts') && m.includes('orphaned')), 'detects orphaned .d.ts');
        expect(messages.some((m) => m.includes('bad-types.d.ts') && m.includes('wildcard')), 'detects wildcard *.css declaration');
    })
);

results.push(
    await runCase('happy-dom resolves from root devDependencies for offline DOM tests', () => {
        const win = new Window({ url: 'https://miniapp.example.test/' });
        try {
            win.document.body.innerHTML = '<div id="root">v2-ready</div>';
            expect(win.document.getElementById('root')?.textContent === 'v2-ready', 'happy-dom renders and queries DOM');
        } finally {
            win.close();
        }
    })
);

reportResults(results);
