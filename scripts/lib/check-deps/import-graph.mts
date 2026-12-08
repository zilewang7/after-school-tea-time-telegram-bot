import type { FileFacts } from './file-facts.mts';
import { resolveImport } from './resolve-import.mts';
import { isWebappV2File } from './webapp-layers.mts';

/** An import from one file to another within the same checked root */
export interface ImportEdge {
    from: string;
    to: string;
    line: number;
    dynamic: boolean;
    typeOnly: boolean;
}

export const isSrcFile = (path: string): boolean => path.startsWith('src/');

const buildImportGraphFor = (
    factsByPath: ReadonlyMap<string, FileFacts>,
    includeFile: (path: string) => boolean
): ImportEdge[] => {
    const scopedFiles = new Set([...factsByPath.keys()].filter(includeFile));
    const edges: ImportEdge[] = [];
    for (const from of scopedFiles) {
        for (const reference of factsByPath.get(from)?.references ?? []) {
            const to = resolveImport(from, reference.specifier, scopedFiles);
            if (to === undefined) continue;
            edges.push({ from, to, line: reference.line, dynamic: reference.dynamic, typeOnly: reference.typeOnly });
        }
    }
    return edges;
};

/** Import edges between src/ files; imports of packages and of files outside src/ are dropped */
export const buildImportGraph = (factsByPath: ReadonlyMap<string, FileFacts>): ImportEdge[] =>
    buildImportGraphFor(factsByPath, isSrcFile);

/** Import edges between webapp/src-v2/ files */
export const buildWebappV2ImportGraph = (factsByPath: ReadonlyMap<string, FileFacts>): ImportEdge[] =>
    buildImportGraphFor(factsByPath, isWebappV2File);
