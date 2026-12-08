import type { ImportEdge } from './import-graph.mts';
import { compareText, edgeKey, uniqueByKey, type KeyedViolation } from './violation.mts';

/**
 * Unidirectional frontend layer order inside webapp/src-v2/, lowest first:
 *
 *   F0  contracts, shared               zero-dependency shared contracts and pure helpers
 *   F1  host, api, realtime, query      host bridge, HTTP I/O, SSE/polling, query cache
 *   F2  styles, ui                      design tokens, primitives, patterns, charts, rich UI
 *   F3  features/*                      isolated lazy feature domains (no cross-feature imports)
 *   F4  app, main.tsx                   shell assembly, router, layouts (lazy() into F3 only)
 */
const WEBAPP_LAYER_BY_ENTRY: ReadonlyMap<string, number> = new Map([
    ['contracts', 0],
    ['shared', 0],
    ['host', 1],
    ['api', 1],
    ['realtime', 1],
    ['query', 1],
    ['styles', 2],
    ['ui', 2],
    ['features', 3],
    ['app', 4],
    ['main.tsx', 4],
]);

/** Internal F1 DAG: host and api are parallel roots; realtime -> api; query -> api, realtime. */
const F1_ALLOWED_INTERNAL_IMPORTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
    ['host', new Set(['host'])],
    ['api', new Set(['api'])],
    ['realtime', new Set(['realtime', 'api'])],
    ['query', new Set(['query', 'api', 'realtime'])],
]);

const F2_FORBIDDEN_F1_TARGETS = new Set(['api', 'realtime', 'query']);

const TYPE_ONLY_SUFFIX = ' (type)';

export const WEBAPP_LAYER_TABLE_FILE = 'scripts/lib/check-deps/webapp-layers.mts';
export const WEBAPP_V2_PREFIX = 'webapp/src-v2/';

export const isWebappV2File = (path: string): boolean => path.startsWith(WEBAPP_V2_PREFIX);

/** `webapp/src-v2/features/home/a.tsx` -> `features`, `webapp/src-v2/main.tsx` -> `main.tsx` */
export const webappV2EntryOf = (path: string): string | undefined => {
    if (!isWebappV2File(path)) return undefined;
    const rest = path.slice(WEBAPP_V2_PREFIX.length);
    const slashIndex = rest.indexOf('/');
    return slashIndex === -1 ? rest : rest.slice(0, slashIndex);
};

/** `webapp/src-v2/features/home/a.tsx` -> `home`; undefined outside `features/<domain>/` */
export const webappV2FeatureDomainOf = (path: string): string | undefined => {
    const prefix = `${WEBAPP_V2_PREFIX}features/`;
    if (!path.startsWith(prefix)) return undefined;
    const rest = path.slice(prefix.length);
    const slashIndex = rest.indexOf('/');
    if (slashIndex === -1) return undefined;
    return rest.slice(0, slashIndex);
};

export const webappV2LayerOf = (path: string): number | undefined => {
    const entry = webappV2EntryOf(path);
    return entry === undefined ? undefined : WEBAPP_LAYER_BY_ENTRY.get(entry);
};

const describeV2 = (path: string): string => {
    const entry = webappV2EntryOf(path) ?? path;
    const layer = webappV2LayerOf(path);
    return `${entry} (F${layer ?? '?'})`;
};

const classifyEdgeViolation = (edge: ImportEdge): { message: string; includeTypeSuffix: boolean } | undefined => {
    const fromEntry = webappV2EntryOf(edge.from);
    const toEntry = webappV2EntryOf(edge.to);
    const fromLayer = webappV2LayerOf(edge.from);
    const toLayer = webappV2LayerOf(edge.to);
    if (fromEntry === undefined || toEntry === undefined || fromLayer === undefined || toLayer === undefined) {
        return undefined;
    }

    // 1. Strict unidirectional F0 -> F1 -> F2 -> F3 -> F4 (types and dynamic imports included)
    if (fromLayer < toLayer) {
        return {
            includeTypeSuffix: true,
            message:
                `webapp/src-v2 ${describeV2(edge.from)} imports ${edge.typeOnly ? 'a type from ' : ''}${describeV2(edge.to)} via ${edge.to}; ` +
                (edge.typeOnly
                    ? 'move the shared type down to a layer at or below the importer'
                    : 'move the code down to a layer at or below the importer, or move the importer up'),
        };
    }

    // 2. F1 internal DAG: host and api are independent; realtime -> api; query -> api | realtime
    if (fromLayer === 1 && toLayer === 1 && fromEntry !== toEntry) {
        const allowed = F1_ALLOWED_INTERNAL_IMPORTS.get(fromEntry);
        if (allowed === undefined || !allowed.has(toEntry)) {
            return {
                includeTypeSuffix: true,
                message:
                    `webapp/src-v2 ${describeV2(edge.from)} cannot import ${describeV2(edge.to)} via ${edge.to}; ` +
                    'keep F1 acyclic (host and api stay independent; realtime -> api; query -> api/realtime)',
            };
        }
    }

    // 3. F2 (styles, ui) may only import host from F1, never api/realtime/query
    if (fromLayer === 2 && F2_FORBIDDEN_F1_TARGETS.has(toEntry)) {
        return {
            includeTypeSuffix: true,
            message:
                `webapp/src-v2 ${describeV2(edge.from)} cannot import ${describeV2(edge.to)} via ${edge.to}; ` +
                'F2 components stay decoupled from API/query/realtime and accept data through props',
        };
    }

    // 4. F3 cross-feature isolation: features/A may never import features/B
    if (fromEntry === 'features' && toEntry === 'features') {
        const fromDomain = webappV2FeatureDomainOf(edge.from);
        const toDomain = webappV2FeatureDomainOf(edge.to);
        if (fromDomain !== undefined && toDomain !== undefined && fromDomain !== toDomain) {
            return {
                includeTypeSuffix: true,
                message:
                    `webapp/src-v2 feature "${fromDomain}" imports ${edge.typeOnly ? 'a type from ' : ''}feature "${toDomain}" via ${edge.to}; ` +
                    'cross-feature imports are forbidden — share contracts/helpers via F0/F1/F2 instead',
            };
        }
    }

    // 5. F4 (app) must only lazy-load F3 (features/*) via dynamic import(), never statically import values
    if (fromEntry === 'app' && toEntry === 'features' && !edge.dynamic && !edge.typeOnly) {
        const toDomain = webappV2FeatureDomainOf(edge.to) ?? edge.to;
        return {
            includeTypeSuffix: false,
            message:
                `webapp/src-v2 app (F4) statically imports feature "${toDomain}" via ${edge.to}; ` +
                'use dynamic import() / lazy() so feature chunks stay out of initial entry',
        };
    }

    return undefined;
};

/** Layering, cross-feature, F1 DAG, F2 isolation, and F4 lazy-loading checks for webapp/src-v2/. */
export const findWebappV2LayerViolations = (edges: readonly ImportEdge[]): KeyedViolation[] => {
    const selected = new Map<string, { edge: ImportEdge; message: string; includeTypeSuffix: boolean }>();
    for (const edge of edges) {
        const classification = classifyEdgeViolation(edge);
        if (classification === undefined) continue;
        const pair = edgeKey(edge.from, edge.to);
        const known = selected.get(pair);
        // A value import of the same pair outweighs a type-only import
        if (known === undefined || (known.edge.typeOnly && !edge.typeOnly)) {
            selected.set(pair, { edge, ...classification });
        }
    }
    return [...selected]
        .map(([pair, item]) => ({
            key: item.includeTypeSuffix && item.edge.typeOnly ? `${pair}${TYPE_ONLY_SUFFIX}` : pair,
            path: item.edge.from,
            line: item.edge.line,
            message: item.message,
        }))
        .sort((left, right) => compareText(left.key, right.key));
};

/** Top-level webapp/src-v2/ entries missing from the F0-F4 layer table. Never baselined. */
export const findWebappV2UnlistedEntries = (paths: Iterable<string>): KeyedViolation[] => {
    const violations: KeyedViolation[] = [];
    for (const path of paths) {
        const entry = webappV2EntryOf(path);
        if (entry === undefined || webappV2LayerOf(path) !== undefined) continue;
        violations.push({
            key: `${WEBAPP_V2_PREFIX}${entry}`,
            path,
            line: 1,
            message: `${WEBAPP_V2_PREFIX}${entry} has no F0-F4 layer; place it in an F0-F4 directory or register it in ${WEBAPP_LAYER_TABLE_FILE}`,
        });
    }
    return uniqueByKey(violations);
};
