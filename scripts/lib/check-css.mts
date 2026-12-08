import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Node } from '@typescript/typescript6';
import { ts } from './check-deps/typescript.mts';

export interface CssViolation {
    path: string;
    line: number;
    message: string;
}

export interface CssCheckResult {
    cssModuleCount: number;
    tsxFileCount: number;
    updatedFiles: string[];
    violations: CssViolation[];
}

type BlockKind = 'at-rule' | 'style' | 'skip';

const CONTAINER_AT_RULES = new Set(['@layer', '@media', '@supports', '@container', '@scope', '@starting-style', '@document']);
const VALID_JS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const TOOLS_QUOTE_WHITELIST_PREFIX = 'webapp/src-v2/features/tools/md-entities/';
const TOOLS_QUOTE_CLASS = /^tools-quote-[a-z0-9-]+$/;
const WILDCARD_CSS_MODULE_DECL = /declare\s+module\s+['"]\*(?:\.module)?\.css['"]/;

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Matches Vite `css.modules.localsConvention: 'camelCaseOnly'` naming. */
export const cssClassToCamelCase = (className: string): string =>
    className.replace(/-+([a-zA-Z0-9])/g, (_match, next: string) => next.toUpperCase());

const classifyAtRulePrelude = (prelude: string): BlockKind => {
    const match = /^\s*(@[a-zA-Z-]+)/.exec(prelude);
    if (match?.[1] === undefined) return 'style';
    const name = match[1].toLowerCase();
    return CONTAINER_AT_RULES.has(name) ? 'at-rule' : 'skip';
};

/**
 * Extracts exported camelCase class names from a CSS Module stylesheet,
 * respecting strings, comments, url(...), and nested @layer/@media blocks.
 */
export const extractCssModuleExports = (cssText: string): string[] => {
    const exports = new Set<string>();
    const stack: BlockKind[] = [];
    let prelude = '';
    let parenDepth = 0;

    const inSelectorContext = (): boolean => stack.every((kind) => kind === 'at-rule');

    const collectClassesFromPrelude = (selectorText: string): void => {
        const classRe = /\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g;
        for (const match of selectorText.matchAll(classRe)) {
            const rawName = match[1];
            if (rawName === undefined) continue;
            const camel = cssClassToCamelCase(rawName);
            if (VALID_JS_IDENTIFIER.test(camel)) {
                exports.add(camel);
            }
        }
    };

    for (let index = 0; index < cssText.length; index += 1) {
        const ch = cssText[index];
        const next = cssText[index + 1];

        // Skip /* ... */ comments
        if (ch === '/' && next === '*') {
            const end = cssText.indexOf('*/', index + 2);
            index = end === -1 ? cssText.length : end + 1;
            continue;
        }

        // Skip quoted strings
        if (ch === '"' || ch === "'") {
            const quote = ch;
            index += 1;
            while (index < cssText.length) {
                if (cssText[index] === '\\') {
                    index += 2;
                    continue;
                }
                if (cssText[index] === quote) break;
                index += 1;
            }
            continue;
        }

        // Skip url(...) arguments so filenames like `.png` never look like class selectors
        if (
            (ch === 'u' || ch === 'U') &&
            cssText.slice(index, index + 4).toLowerCase() === 'url('
        ) {
            index += 4;
            while (index < cssText.length && cssText[index] !== ')') {
                if (cssText[index] === '\\') {
                    index += 2;
                    continue;
                }
                index += 1;
            }
            continue;
        }

        if (ch === '(') {
            parenDepth += 1;
            if (inSelectorContext()) prelude += ch;
            continue;
        }
        if (ch === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
            if (inSelectorContext()) prelude += ch;
            continue;
        }

        if (ch === '{' && parenDepth === 0) {
            if (inSelectorContext()) {
                const blockKind = classifyAtRulePrelude(prelude);
                if (blockKind === 'style') {
                    collectClassesFromPrelude(prelude);
                }
                stack.push(blockKind);
                prelude = '';
            } else {
                stack.push('skip');
            }
            continue;
        }

        if (ch === '}' && parenDepth === 0) {
            stack.pop();
            prelude = '';
            continue;
        }

        if (ch === ';' && parenDepth === 0) {
            prelude = '';
            continue;
        }

        if (inSelectorContext()) {
            prelude += ch;
        }
    }

    return [...exports].sort(compareText);
};

export const renderCssModuleDts = (exportNames: readonly string[]): string => {
    if (exportNames.length === 0) return 'export {};\n';
    return `${exportNames.map((name) => `export declare const ${name}: string;`).join('\n')}\n`;
};

const isWhitelistedBareClassName = (repoPath: string, rawClassName: string): boolean => {
    const tokens = rawClassName.trim().split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length === 0) return true;
    if (!repoPath.startsWith(TOOLS_QUOTE_WHITELIST_PREFIX)) return false;
    return tokens.every((token) => TOOLS_QUOTE_CLASS.test(token));
};

/** Rejects unregistered static string `className="..."` literals in v2 TSX files. */
export const findBareClassNameLiterals = (repoPath: string, sourceText: string): CssViolation[] => {
    const sourceFile = ts.createSourceFile(repoPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const violations: CssViolation[] = [];

    const visit = (node: Node): void => {
        if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === 'className') {
            const init = node.initializer;
            let literalValue: string | undefined;
            if (init !== undefined && ts.isStringLiteral(init)) {
                literalValue = init.text;
            } else if (init !== undefined && ts.isJsxExpression(init) && init.expression !== undefined) {
                if (ts.isStringLiteral(init.expression) || ts.isNoSubstitutionTemplateLiteral(init.expression)) {
                    literalValue = init.expression.text;
                }
            }

            if (literalValue !== undefined && !isWhitelistedBareClassName(repoPath, literalValue)) {
                const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
                violations.push({
                    path: repoPath,
                    line: line + 1,
                    message:
                        `bare string className="${literalValue}" is forbidden in webapp/src-v2; ` +
                        'import typed classes from a sibling *.module.css file instead',
                });
            }
        }
        ts.forEachChild(node, visit);
    };

    visit(sourceFile);
    return violations;
};

export const findWildcardCssModuleDeclarations = (repoPath: string, dtsText: string): CssViolation[] => {
    const violations: CssViolation[] = [];
    const lines = dtsText.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? '';
        if (WILDCARD_CSS_MODULE_DECL.test(line)) {
            violations.push({
                path: repoPath,
                line: index + 1,
                message: 'wildcard `declare module "*.css"` is forbidden in webapp/src-v2; use sibling *.module.css.d.ts files',
            });
        }
    }
    return violations;
};

const walkFiles = (rootDir: string, relativeDir: string, collected: string[]): void => {
    const absoluteDir = join(rootDir, relativeDir);
    if (!existsSync(absoluteDir)) return;
    for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
        const relPath = posix.join(relativeDir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== 'node_modules' && entry.name !== 'dist' && !entry.name.startsWith('.')) {
                walkFiles(rootDir, relPath, collected);
            }
        } else if (entry.isFile()) {
            collected.push(relPath);
        }
    }
};

export const checkWebappV2Css = (
    repositoryRoot: string,
    options: { targetDir?: string; write?: boolean } = {}
): CssCheckResult => {
    const targetDir = options.targetDir ?? 'webapp/src-v2';
    const write = options.write ?? false;
    const allFiles: string[] = [];
    walkFiles(repositoryRoot, targetDir, allFiles);
    allFiles.sort(compareText);

    const fileSet = new Set(allFiles);
    const violations: CssViolation[] = [];
    const updatedFiles: string[] = [];
    let cssModuleCount = 0;
    let tsxFileCount = 0;

    for (const relPath of allFiles) {
        const fullPath = join(repositoryRoot, relPath);

        if (relPath.endsWith('.module.css')) {
            cssModuleCount += 1;
            const cssText = readFileSync(fullPath, 'utf8');
            const expectedDts = renderCssModuleDts(extractCssModuleExports(cssText));
            const dtsRelPath = `${relPath}.d.ts`;
            const dtsFullPath = join(repositoryRoot, dtsRelPath);

            if (!existsSync(dtsFullPath)) {
                if (write) {
                    writeFileSync(dtsFullPath, expectedDts, 'utf8');
                    updatedFiles.push(dtsRelPath);
                } else {
                    violations.push({
                        path: relPath,
                        line: 1,
                        message: `missing typed CSS Module declaration ${dtsRelPath}; run \`pnpm check:css --write\` to generate it`,
                    });
                }
                continue;
            }

            const actualDts = readFileSync(dtsFullPath, 'utf8');
            if (/\bexport\s+default\b/.test(actualDts)) {
                violations.push({
                    path: dtsRelPath,
                    line: 1,
                    message: 'CSS Module declaration must use named exports only (no `export default`)',
                });
            }
            if (actualDts !== expectedDts) {
                if (write) {
                    writeFileSync(dtsFullPath, expectedDts, 'utf8');
                    updatedFiles.push(dtsRelPath);
                } else {
                    violations.push({
                        path: dtsRelPath,
                        line: 1,
                        message: `CSS Module declaration is out of sync with ${relPath}; run \`pnpm check:css --write\` to update it`,
                    });
                }
            }
            continue;
        }

        if (relPath.endsWith('.module.css.d.ts')) {
            const sourceCssRelPath = relPath.slice(0, -'.d.ts'.length);
            if (!fileSet.has(sourceCssRelPath)) {
                violations.push({
                    path: relPath,
                    line: 1,
                    message: `orphaned CSS Module declaration without matching ${sourceCssRelPath}; delete it`,
                });
            }
            continue;
        }

        if (relPath.endsWith('.d.ts')) {
            violations.push(...findWildcardCssModuleDeclarations(relPath, readFileSync(fullPath, 'utf8')));
            continue;
        }

        if (relPath.endsWith('.tsx')) {
            tsxFileCount += 1;
            violations.push(...findBareClassNameLiterals(relPath, readFileSync(fullPath, 'utf8')));
        }
    }

    violations.sort((left, right) =>
        left.path === right.path ? left.line - right.line : compareText(left.path, right.path)
    );

    return { cssModuleCount, tsxFileCount, updatedFiles, violations };
};
