import type { FileFacts } from './file-facts.mts';
import { isSrcFile } from './import-graph.mts';
import { resolveImport } from './resolve-import.mts';
import { edgeKey, uniqueByKey, type KeyedViolation } from './violation.mts';

const DB_DIRECTORY_PREFIX = 'src/db/';
const DB_CONFIG_PATH = 'src/db/config.ts';

const isDbFile = (path: string): boolean => path.startsWith(DB_DIRECTORY_PREFIX);

const isSequelizeSpecifier = (specifier: string): boolean =>
    specifier === '@sequelize' || specifier.startsWith('@sequelize/');

/**
 * Enforces the `src/db/` ORM boundary: files in `src/` outside `src/db/` must
 * not import `@sequelize/*` packages or `src/db/config.ts` directly.
 */
export const findDbBoundaryViolations = (factsByPath: ReadonlyMap<string, FileFacts>): KeyedViolation[] => {
    const srcFiles = new Set([...factsByPath.keys()].filter(isSrcFile));
    // Include DB_CONFIG_PATH so small in-memory fixtures do not need a dummy config file
    srcFiles.add(DB_CONFIG_PATH);

    const violations: KeyedViolation[] = [];
    for (const [path, facts] of factsByPath) {
        if (!isSrcFile(path) || isDbFile(path)) continue;
        for (const reference of facts.references) {
            if (isSequelizeSpecifier(reference.specifier)) {
                violations.push({
                    key: edgeKey(path, reference.specifier),
                    path,
                    line: reference.line,
                    message:
                        `imports ${reference.specifier} directly outside src/db/; ` +
                        'move the query into src/db/queries/ or use runInTransaction/DbTransaction from src/db/',
                });
                continue;
            }
            const resolved = resolveImport(path, reference.specifier, srcFiles);
            if (resolved === DB_CONFIG_PATH) {
                violations.push({
                    key: edgeKey(path, DB_CONFIG_PATH),
                    path,
                    line: reference.line,
                    message:
                        `imports ${DB_CONFIG_PATH} directly outside src/db/; ` +
                        'use src/db/index.ts, src/db/transaction.ts, or a query module in src/db/queries/',
                });
            }
        }
    }
    return uniqueByKey(violations);
};
