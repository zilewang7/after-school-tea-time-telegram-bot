/**
 * Regression tests for long conversation lists (>= 60 rows) in the panel:
 * - `.virtualContainer` must not use size containment (`contain: strict` / `contain: size`)
 *   without a definite height; with only max-height it collapsed to 0px once the lazy
 *   virtual list replaced the Suspense fallback (the "flash then disappear" bug).
 * - No CSS module anywhere in the webapp uses size containment without a definite height.
 * - VirtualizableList renders a plain list below the threshold and, above it, swaps the
 *   Suspense fallback for a windowed list that renders only the visible rows.
 *
 * Run: npx tsx scripts/offline/webapp-virtual-list.mts
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window, type HTMLDivElement as HappyDivElement } from 'happy-dom';
import { extractCssModuleExports } from '../lib/check-css.mts';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WEBAPP_SOURCE_DIR = join(REPOSITORY_ROOT, 'webapp/src-v2');
const CONVERSATIONS_CSS = join(WEBAPP_SOURCE_DIR, 'features/conversations/conversations.module.css');
const VIEWPORT_HEIGHT_PX = 720;
const ROW_HEIGHT_PX = 112;

interface ReactRuntime {
    createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
    act: (callback: () => void | Promise<void>) => Promise<void>;
}

interface ReactRootHandle {
    render: (element: unknown) => void;
    unmount: () => void;
}

interface ReactDomClientRuntime {
    createRoot: (container: HappyDivElement) => ReactRootHandle;
}

interface VirtualizableListExports {
    readonly VirtualizableList: unknown;
    readonly VIRTUALIZATION_THRESHOLD: number;
}

interface CssRuleBlock {
    readonly selector: string;
    readonly declarations: ReadonlyMap<string, string>;
}

/** Flat list of `selector { declarations }` blocks; nested at-rules are walked through. */
const parseCssRuleBlocks = (cssText: string): CssRuleBlock[] => {
    const withoutComments = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
    const blocks: CssRuleBlock[] = [];
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    for (const match of withoutComments.matchAll(ruleRe)) {
        const selector = (match[1] ?? '').trim();
        const declarations = new Map<string, string>();
        for (const declaration of (match[2] ?? '').split(';')) {
            const colon = declaration.indexOf(':');
            if (colon < 0) continue;
            declarations.set(declaration.slice(0, colon).trim().toLowerCase(), declaration.slice(colon + 1).trim().toLowerCase());
        }
        blocks.push({ selector, declarations });
    }
    return blocks;
};

const usesSizeContainment = (block: CssRuleBlock): boolean => {
    const contain = block.declarations.get('contain');
    return contain !== undefined && /\b(strict|size)\b/.test(contain);
};

const hasDefiniteHeight = (block: CssRuleBlock): boolean => {
    const height = block.declarations.get('height') ?? block.declarations.get('block-size');
    return height !== undefined && height !== 'auto' && height !== '';
};

const listCssModules = (directory: string): string[] => {
    const found: string[] = [];
    for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        if (statSync(path).isDirectory()) {
            found.push(...listCssModules(path));
        } else if (name.endsWith('.module.css')) {
            found.push(path);
        }
    }
    return found;
};

const cssModuleHooks = registerHooks({
    load(url, context, nextLoad) {
        const cleanUrl = url.split('?')[0] ?? url;
        if (cleanUrl.endsWith('.module.css')) {
            const exportNames = extractCssModuleExports(readFileSync(fileURLToPath(cleanUrl), 'utf8'));
            const source = exportNames.map((name) => `export const ${name} = ${JSON.stringify(name)};`).join('\n');
            return { format: 'module', shortCircuit: true, source };
        }
        if (cleanUrl.endsWith('.css')) {
            return { format: 'module', shortCircuit: true, source: 'export {};' };
        }
        return nextLoad(url, context);
    },
});

const domWindow = new Window({ url: 'https://miniapp.example.test/' });
const previousDescriptors = new Map<string, PropertyDescriptor | undefined>();

const installGlobal = (key: string, value: unknown): void => {
    if (!previousDescriptors.has(key)) {
        previousDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
};

const DOM_GLOBALS: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: domWindow,
    document: domWindow.document,
    navigator: domWindow.navigator,
    Element: domWindow.Element,
    HTMLElement: domWindow.HTMLElement,
    Node: domWindow.Node,
    Event: domWindow.Event,
    MouseEvent: domWindow.MouseEvent,
    MutationObserver: domWindow.MutationObserver,
};
for (const [key, value] of Object.entries(DOM_GLOBALS)) {
    installGlobal(key, value);
}

/*
 * happy-dom has no layout engine. Give the scroll viewport the height a browser
 * computes from `.virtualContainer` (0px when size containment meets a fluid height,
 * the old bug), and every measured row a fixed height, so the virtualizer windows
 * the rows the same way it does in a browser.
 */
const virtualContainerRule = parseCssRuleBlocks(readFileSync(CONVERSATIONS_CSS, 'utf8')).find(
    (block) => block.selector === '.virtualContainer'
);
const viewportHeightPx =
    virtualContainerRule === undefined || (usesSizeContainment(virtualContainerRule) && !hasDefiniteHeight(virtualContainerRule))
        ? 0
        : VIEWPORT_HEIGHT_PX;

const layoutHeightOf = (element: unknown): number =>
    element instanceof domWindow.HTMLElement && element.classList.contains('virtualContainer')
        ? viewportHeightPx
        : element instanceof domWindow.HTMLElement && element.hasAttribute('data-index')
          ? ROW_HEIGHT_PX
          : 0;

/** [prototype, property] pairs the virtualizer reads sizes from */
const LAYOUT_PROPERTIES = [
    [domWindow.HTMLElement.prototype, 'clientHeight'],
    [domWindow.HTMLElement.prototype, 'offsetHeight'],
] as const;
const originalLayoutDescriptors = LAYOUT_PROPERTIES.map(
    ([prototype, property]) => [prototype, property, Object.getOwnPropertyDescriptor(prototype, property)] as const
);
const originalRect = Object.getOwnPropertyDescriptor(domWindow.Element.prototype, 'getBoundingClientRect');

for (const [prototype, property] of LAYOUT_PROPERTIES) {
    Object.defineProperty(prototype, property, {
        configurable: true,
        get(this: unknown) {
            return layoutHeightOf(this);
        },
    });
}
Object.defineProperty(domWindow.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: unknown) {
        return new domWindow.DOMRect(0, 0, 480, layoutHeightOf(this));
    },
});

const webappRequire = createRequire(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/package.json')));
const React: ReactRuntime = webappRequire('react');
const ReactDomClient: ReactDomClientRuntime = webappRequire('react-dom/client');
installGlobal('React', React);

const flushLazyImports = async (rounds = 12): Promise<void> => {
    for (let index = 0; index < rounds; index += 1) {
        await React.act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
    }
};

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('.virtualContainer has a definite height and no size containment', () => {
            const blocks = parseCssRuleBlocks(readFileSync(CONVERSATIONS_CSS, 'utf8'));
            const container = blocks.find((block) => block.selector === '.virtualContainer');
            expect(container !== undefined, '.virtualContainer rule exists');
            if (container === undefined) return;
            expect(!usesSizeContainment(container), `.virtualContainer avoids contain: strict/size (got "${container.declarations.get('contain') ?? ''}")`);
            expect(hasDefiniteHeight(container), `.virtualContainer declares a definite height (got "${container.declarations.get('height') ?? ''}")`);
            expect(container.declarations.get('overflow-y') === 'auto', '.virtualContainer scrolls vertically');
            const minHeight = container.declarations.get('min-height');
            expect(minHeight !== undefined && minHeight !== '0' && minHeight !== '0px', '.virtualContainer keeps a non-zero min-height');
        })
    );

    results.push(
        await runCase('no webapp CSS module combines size containment with a fluid height', () => {
            const offenders: string[] = [];
            for (const path of listCssModules(WEBAPP_SOURCE_DIR)) {
                for (const block of parseCssRuleBlocks(readFileSync(path, 'utf8'))) {
                    if (usesSizeContainment(block) && !hasDefiniteHeight(block)) {
                        offenders.push(`${relative(REPOSITORY_ROOT, path)} ${block.selector}`);
                    }
                }
            }
            expect(offenders.length === 0, `size containment always comes with a definite height (offenders: ${offenders.join(', ') || 'none'})`);
        })
    );

    const listModule = await import(
        pathToFileURL(join(WEBAPP_SOURCE_DIR, 'features/conversations/virtualizable-list.tsx')).href
    );
    const { VirtualizableList, VIRTUALIZATION_THRESHOLD }: VirtualizableListExports = listModule;

    const renderList = async (count: number) => {
        const host = domWindow.document.createElement('div');
        domWindow.document.body.appendChild(host);
        const root = ReactDomClient.createRoot(host);
        const items = Array.from({ length: count }, (_unused, index) => ({ id: 1000 + index, text: `消息 ${index + 1}` }));
        const getKey = (item: { readonly id: number }): number => item.id;
        const renderItem = (item: { readonly id: number; readonly text: string }) =>
            React.createElement('article', { 'data-row-id': String(item.id) }, item.text);
        await React.act(async () => {
            root.render(React.createElement(VirtualizableList, { items, getKey, renderItem, ariaLabel: '会话树' }));
        });
        await flushLazyImports();
        const dispose = async (): Promise<void> => {
            await React.act(async () => {
                root.unmount();
            });
            host.remove();
        };
        return { host, dispose };
    };

    results.push(
        await runCase('short lists render every row as a plain list', async () => {
            const { host, dispose } = await renderList(VIRTUALIZATION_THRESHOLD - 1);
            try {
                expect(host.querySelector('.virtualContainer') === null, 'no virtual scroll viewport below the threshold');
                expect(host.querySelectorAll('[data-row-id]').length === VIRTUALIZATION_THRESHOLD - 1, 'all rows rendered');
            } finally {
                await dispose();
            }
        })
    );

    results.push(
        await runCase('lists above the threshold swap the fallback for a windowed virtual list', async () => {
            const rowCount = 240;
            const { host, dispose } = await renderList(rowCount);
            try {
                const viewport = host.querySelector('.virtualContainer');
                expect(viewport !== null, 'lazy VirtualNodeList replaced the Suspense fallback');
                expect(host.querySelector('ul') === null, 'plain fallback list is gone after the lazy chunk loads');
                const inner = viewport?.querySelector('.virtualInner');
                const innerHeight = Number.parseInt(inner?.getAttribute('style')?.match(/height:\s*(\d+)px/)?.[1] ?? '0', 10);
                expect(innerHeight >= rowCount * ROW_HEIGHT_PX * 0.9, `inner spacer spans the whole list (${innerHeight}px)`);
                const renderedRows = host.querySelectorAll('[data-row-id]');
                expect(renderedRows.length > 0, `visible rows are rendered (${renderedRows.length})`);
                expect(renderedRows.length < rowCount / 4, `only a window of rows is mounted (${renderedRows.length} of ${rowCount})`);
                expect(renderedRows[0]?.getAttribute('data-row-id') === '1000', 'the window starts at the first row');
                const positioned = [...host.querySelectorAll('[data-index]')].every((row) =>
                    /translateY\(\d+px\)/.test(row.getAttribute('style') ?? '')
                );
                expect(positioned, 'every mounted row is absolutely positioned by translateY');
            } finally {
                await dispose();
            }
        })
    );
} finally {
    await domWindow.happyDOM.close();
    if (originalRect !== undefined) Object.defineProperty(domWindow.Element.prototype, 'getBoundingClientRect', originalRect);
    for (const [prototype, property, descriptor] of originalLayoutDescriptors) {
        if (descriptor !== undefined) Object.defineProperty(prototype, property, descriptor);
    }
    for (const [key, descriptor] of previousDescriptors) {
        if (descriptor === undefined) {
            Reflect.deleteProperty(globalThis, key);
        } else {
            Object.defineProperty(globalThis, key, descriptor);
        }
    }
    cssModuleHooks.deregister();
}

reportResults(results);
