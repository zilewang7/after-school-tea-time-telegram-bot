/**
 * The panel's Telegram-style rendering of bot replies (`webapp/src-v2/ui/rich/`):
 * - model: telegram-md-entities' renderMarkdown → node tree, matching the
 *   server's share-page HTML (`markdownToHtml`) in text and links
 * - every Telegram entity renders: bold, italic, underline, strikethrough,
 *   spoiler (tap to reveal), inline code, pre with language + copy button,
 *   links through the host, blockquote and expandable blockquote (toggle),
 *   headings as bold lines and lists as `•` lines, like the chat
 * - XSS: markup in the text stays text, `javascript:` links stay plain text
 * - `interactive: false` (tappable preview rows) renders no controls
 * - rich answer snapshots: blocks, captions and pictures through `renderMedia`
 * - MarkdownTextView folds long text with a toggle
 *
 * Run: npx tsx scripts/offline/webapp-rich-text.mts
 */
import { readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Window, type Element as HappyElement, type HTMLDivElement as HappyDivElement } from 'happy-dom';
import { markdownToHtml } from '../../src/telegram/formatters/markdown-html.js';
import { extractCssModuleExports } from '../lib/check-css.mts';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WEBAPP_SOURCE = 'webapp/src-v2';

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

interface NodeLike {
    readonly kind: 'text' | 'entity';
    readonly text?: string;
    readonly type?: string;
    readonly url?: string;
    readonly language?: string;
    readonly children?: readonly NodeLike[];
}

interface RichExports {
    readonly TelegramMarkdown: unknown;
    readonly RichAnswerBody: unknown;
    readonly telegramNodesOf: (markdown: string) => readonly NodeLike[];
    readonly plainTextOfNodes: (nodes: readonly NodeLike[]) => string;
    readonly linkUrlsOfNodes: (nodes: readonly NodeLike[]) => string[];
    readonly isSafeRichLinkUrl: (url: string) => boolean;
}

interface MarkdownViewExports {
    readonly MarkdownTextView: unknown;
}

interface HostExports {
    readonly HostProvider: unknown;
    readonly createBrowserHostBridge: (options: { readonly window: unknown; readonly document: unknown }) => {
        readonly navigation: { readonly openUrl: (url: string) => string };
    };
}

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

const copiedTexts: string[] = [];
const DOM_GLOBALS: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: domWindow,
    document: domWindow.document,
    navigator: {
        userAgent: 'offline-test',
        clipboard: {
            writeText: async (text: string) => {
                copiedTexts.push(text);
            },
        },
    },
    Element: domWindow.Element,
    HTMLElement: domWindow.HTMLElement,
    HTMLButtonElement: domWindow.HTMLButtonElement,
    HTMLAnchorElement: domWindow.HTMLAnchorElement,
    Node: domWindow.Node,
    Event: domWindow.Event,
    KeyboardEvent: domWindow.KeyboardEvent,
    MouseEvent: domWindow.MouseEvent,
    CustomEvent: domWindow.CustomEvent,
    MutationObserver: domWindow.MutationObserver,
};
for (const [key, value] of Object.entries(DOM_GLOBALS)) {
    installGlobal(key, value);
}

const webappRequire = createRequire(pathToFileURL(join(REPOSITORY_ROOT, 'webapp/package.json')));
const React: ReactRuntime = webappRequire('react');
const ReactDomClient: ReactDomClientRuntime = webappRequire('react-dom/client');
installGlobal('React', React);

const importWebapp = async <T,>(relativePath: string): Promise<T> => {
    const loaded: T = await import(pathToFileURL(join(REPOSITORY_ROOT, WEBAPP_SOURCE, relativePath)).href);
    return loaded;
};

const rich = await importWebapp<RichExports>('ui/rich/index.ts');
const markdownView = await importWebapp<MarkdownViewExports>('features/conversations/markdown-text-view.tsx');
const hostMod = await importWebapp<HostExports>('host/index.ts');

const openedUrls: string[] = [];
const baseBridge = hostMod.createBrowserHostBridge({ window: domWindow, document: domWindow.document });
const spyBridge = {
    ...baseBridge,
    navigation: {
        ...baseBridge.navigation,
        openUrl: (url: string) => {
            openedUrls.push(url);
            return 'browser';
        },
    },
};

const flushTicks = async (count = 6): Promise<void> => {
    for (let index = 0; index < count; index += 1) {
        await React.act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
        });
    }
};

const clickElement = async (element: HappyElement): Promise<void> => {
    await React.act(async () => {
        element.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
};

const renderInHost = async (element: unknown) => {
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const root = ReactDomClient.createRoot(container);
    await React.act(async () => {
        root.render(
            React.createElement(
                hostMod.HostProvider,
                { bridge: spyBridge, autoReady: false, autoStartThemeSync: false },
                element
            )
        );
    });
    await flushTicks();
    const dispose = async (): Promise<void> => {
        await React.act(async () => {
            root.unmount();
        });
        container.remove();
    };
    return { container, dispose };
};

/** Inline HTML → the text a reader sees (as share-rich-layout reads the server output) */
const textOfHtml = (html: string): string =>
    html
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');

const hrefsOfHtml = (html: string): string[] => [...html.matchAll(/href="([^"]*)"/g)].map((match) => textOfHtml(match[1] ?? ''));

/** Line breaks around blocks are layout (block boxes), not text: compare without them */
const collapseBreaks = (text: string): string => text.replace(/\n+/g, '').trim();

const FULL_REPLY = [
    '# 标题一',
    '',
    '普通 **粗体** _斜体_ __下划线__ ~~删除线~~ ||剧透内容|| `inline()` [链接](https://example.test/a?b=1)',
    '',
    '- 第一项',
    '- 第二项',
    '  - 子项',
    '1. 有序一',
    '2. 有序二',
    '',
    '```ts',
    'const answer = 42;',
    '```',
    '',
    '> 引用第一行',
    '> 引用第二行',
    '',
    '<details><summary>思考</summary>',
    '',
    '折叠的内容',
    '',
    '</details>',
    '',
    '结尾 <img src=x onerror=alert(1)> [坏链接](javascript:alert(1))',
].join('\n');

const findNodes = (nodes: readonly NodeLike[], type: string): NodeLike[] =>
    nodes.flatMap((node) => [
        ...(node.kind === 'entity' && node.type === type ? [node] : []),
        ...findNodes(node.children ?? [], type),
    ]);

const results: CaseResult[] = [];

try {
    results.push(
        await runCase('model: renderMarkdown entities become a nested node tree', () => {
            const nodes = rich.telegramNodesOf(FULL_REPLY);
            for (const type of ['bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'code', 'pre', 'text_link', 'blockquote', 'expandable_blockquote']) {
                expect(findNodes(nodes, type).length > 0, `has a ${type} node`);
            }
            const pre = findNodes(nodes, 'pre')[0];
            expect(pre?.language === 'ts', 'pre keeps its language');
            expect(rich.plainTextOfNodes(pre?.children ?? []) === 'const answer = 42;', 'pre keeps its code verbatim');
            const headingBold = findNodes(nodes, 'bold')[0];
            expect(rich.plainTextOfNodes(headingBold?.children ?? []) === '标题一', 'a heading renders as a bold line, as in Telegram');
            const text = rich.plainTextOfNodes(nodes);
            expect(text.includes('• 第一项') && text.includes('    • 子项') && text.includes('1. 有序一'), 'lists render as Telegram bullet lines');
            expect(text.includes('<img src=x onerror=alert(1)>'), 'raw HTML stays literal text');
            expect(rich.linkUrlsOfNodes(nodes).join(',') === 'https://example.test/a?b=1', 'only the safe link survives');
            expect(text.includes('坏链接'), 'an unsafe link keeps its text');
            expect(!text.slice(0, text.indexOf('const answer')).endsWith('\n\n'), 'blank lines before a block are dropped');
            expect(!rich.isSafeRichLinkUrl('tg://photo?id=img1') && rich.isSafeRichLinkUrl('tg://resolve?domain=x'), 'internal media refs are not links');
        })
    );

    results.push(
        await runCase('model matches the server share page (markdownToHtml) in text and links', () => {
            const samples = [
                FULL_REPLY,
                '**粗体里有 [链接](https://a.test/x) 和 `code`**',
                '多行\n文本\n\n第二段 ~~删~~ ||藏||',
                '| 列A | 列B |\n|---|---|\n| 1 | 2 |',
                '纯文本，没有任何格式',
            ];
            for (const sample of samples) {
                const nodes = rich.telegramNodesOf(sample);
                const serverHtml = markdownToHtml(sample);
                expect(
                    collapseBreaks(rich.plainTextOfNodes(nodes)) === collapseBreaks(textOfHtml(serverHtml)),
                    `same text as the server for ${JSON.stringify(sample.slice(0, 24))}`
                );
                expect(
                    rich.linkUrlsOfNodes(nodes).join(' ') === hrefsOfHtml(serverHtml).join(' '),
                    `same links as the server for ${JSON.stringify(sample.slice(0, 24))}`
                );
            }
        })
    );

    results.push(
        await runCase('TelegramMarkdown renders every entity with working controls', async () => {
            copiedTexts.length = 0;
            openedUrls.length = 0;
            const view = await renderInHost(React.createElement(rich.TelegramMarkdown, { markdown: FULL_REPLY }));
            try {
                const root = view.container.querySelector('[data-rich-markdown]');
                expect(root !== null, 'renders the markdown root');
                expect(view.container.querySelector('strong')?.textContent === '标题一', 'heading is bold');
                expect(view.container.querySelector('em')?.textContent === '斜体', 'italic');
                expect(view.container.querySelector('u')?.textContent === '下划线', 'underline');
                expect(view.container.querySelector('s')?.textContent === '删除线', 'strikethrough');
                expect(view.container.querySelector('code.inlineCode')?.textContent === 'inline()', 'inline code');
                expect(view.container.querySelector('img') === null, 'markup in the text never becomes an element');
                expect(view.container.textContent?.includes('<img src=x onerror=alert(1)>') === true, 'markup shows as text');
                expect(view.container.querySelectorAll('a').length === 1, 'only the safe link is an anchor');

                const spoiler = view.container.querySelector('[data-rich-spoiler]');
                expect(spoiler?.getAttribute('data-rich-spoiler') === 'hidden' && spoiler.getAttribute('role') === 'button', 'spoiler starts hidden');
                if (spoiler !== null) await clickElement(spoiler);
                expect(spoiler?.getAttribute('data-rich-spoiler') === 'revealed', 'tapping the spoiler reveals it');

                const link = view.container.querySelector('a');
                expect(link?.getAttribute('href') === 'https://example.test/a?b=1', 'link keeps its href');
                if (link !== null) await clickElement(link);
                expect(openedUrls.join(',') === 'https://example.test/a?b=1', 'links open through HostBridge.navigation.openUrl');

                const pre = view.container.querySelector('[data-rich-block="pre"]');
                expect(pre?.querySelector('pre code')?.textContent === 'const answer = 42;', 'code block shows the code');
                expect(pre?.textContent?.includes('ts') === true, 'code block shows its language');
                const copyButton = pre?.querySelector('button');
                expect(copyButton !== null && copyButton !== undefined, 'code block has a copy button');
                if (copyButton !== null && copyButton !== undefined) await clickElement(copyButton);
                await flushTicks(2);
                expect(copiedTexts.join('') === 'const answer = 42;', 'copy button copies the code');
                expect(copyButton?.textContent === '已复制', 'copy button confirms');

                const quotes = [...view.container.querySelectorAll('blockquote')];
                expect(quotes.length === 2, `plain and expandable quotes (got ${quotes.length})`);
                const expandable = view.container.querySelector('[data-rich-quote]');
                expect(expandable?.getAttribute('data-rich-quote') === 'collapsed', 'expandable quote starts folded');
                const toggle = expandable?.querySelector('button');
                if (toggle !== null && toggle !== undefined) await clickElement(toggle);
                expect(expandable?.getAttribute('data-rich-quote') === 'expanded', 'the toggle unfolds the quote');
            } finally {
                await view.dispose();
            }
        })
    );

    results.push(
        await runCase('interactive=false renders formatting without controls (tappable preview rows)', async () => {
            const view = await renderInHost(
                React.createElement(rich.TelegramMarkdown, { markdown: FULL_REPLY, interactive: false })
            );
            try {
                expect(view.container.querySelectorAll('button').length === 0, 'no buttons inside a preview');
                expect(view.container.querySelectorAll('a').length === 0, 'no anchors inside a preview');
                expect(view.container.querySelector('[role="button"]') === null, 'spoiler is not a control');
                expect(view.container.querySelector('strong') !== null, 'formatting still shows');
            } finally {
                await view.dispose();
            }
        })
    );

    results.push(
        await runCase('RichAnswerBody lays out snapshot blocks with pictures through renderMedia', async () => {
            const media = [
                {
                    kind: 'image',
                    url: '/m/one',
                    mimeType: 'image/png',
                    sizeBytes: 10,
                    fileName: null,
                    placement: 'inline',
                    id: 'img1',
                    caption: '图注 **粗**',
                },
                {
                    kind: 'image',
                    url: '/m/two',
                    mimeType: 'image/png',
                    sizeBytes: 10,
                    fileName: null,
                    placement: 'inline',
                    id: 'img2',
                    caption: null,
                },
            ];
            const markdown = [
                '## 小标题',
                '',
                '段落 ||剧透|| [链接](https://example.test/r)',
                '',
                '![](tg://photo?id=img1 "图注")',
                '',
                '| 名称 | 值 |',
                '|---|---|',
                '| **甲** | `1` |',
                '',
                '- 列表项',
            ].join('\n');
            const rendered: string[] = [];
            const renderMedia = (item: { readonly url: string }) => {
                rendered.push(item.url);
                return React.createElement('img', { 'data-media-url': item.url, alt: '' });
            };
            const view = await renderInHost(React.createElement(rich.RichAnswerBody, { markdown, media, renderMedia }));
            try {
                expect(view.container.querySelector('h3')?.textContent === '小标题', 'heading block');
                expect(view.container.querySelector('[data-rich-spoiler]') !== null, 'spoiler inside a paragraph');
                expect(view.container.querySelector('a')?.getAttribute('href') === 'https://example.test/r', 'link inside a paragraph');
                expect(view.container.querySelector('table th strong') === null, 'header cells are plain');
                expect(view.container.querySelector('table td strong')?.textContent === '甲', 'table cell formatting');
                expect(view.container.querySelector('table td code')?.textContent === '1', 'table cell code');
                expect(view.container.querySelector('li')?.textContent === '列表项', 'list block');
                expect(rendered.join(',') === '/m/one,/m/two', `in-place picture, then the unreferenced one (got ${rendered.join(',')})`);
                expect(view.container.querySelector('figcaption strong')?.textContent === '粗', 'caption rendered with formatting');
            } finally {
                await view.dispose();
            }
        })
    );

    results.push(
        await runCase('MarkdownTextView folds long replies and unfolds on demand', async () => {
            const longText = Array.from({ length: 30 }, (_unused, index) => `第 ${index + 1} 行 **粗体**`).join('\n');
            const view = await renderInHost(
                React.createElement(markdownView.MarkdownTextView, { text: longText, foldLines: 10 })
            );
            try {
                await flushTicks(10);
                expect(view.container.querySelector('[data-rich-markdown]') !== null, 'the lazy renderer replaced the fallback');
                expect(view.container.querySelector('.markdownFolded') !== null, 'long text starts folded');
                const toggle = [...view.container.querySelectorAll('button')].find((button) => button.textContent === '展开全文');
                expect(toggle !== undefined, 'shows the unfold toggle');
                if (toggle !== undefined) await clickElement(toggle);
                expect(view.container.querySelector('.markdownFolded') === null, 'the toggle unfolds the text');
            } finally {
                await view.dispose();
            }
        })
    );
} finally {
    await domWindow.happyDOM.close();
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
