export type WorkspacePreviewKind = 'markdown' | 'html' | 'code';
export type WorkspacePreviewMode = 'source' | 'rendered';

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, string>> = {
    ts: 'typescript',
    tsx: 'tsx',
    mts: 'typescript',
    js: 'javascript',
    jsx: 'jsx',
    mjs: 'javascript',
    json: 'json',
    md: 'markdown',
    markdown: 'markdown',
    html: 'html',
    htm: 'html',
    css: 'css',
    py: 'python',
    sql: 'sql',
    sh: 'bash',
    bash: 'bash',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    xml: 'xml',
    svg: 'xml',
    txt: 'text',
    csv: 'csv',
};

const extensionOf = (path: string): string => {
    const base = path.split('/').at(-1) ?? path;
    const dot = base.lastIndexOf('.');
    return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
};

export const baseNameOf = (path: string): string => path.split('/').at(-1) ?? path;

export const languageOfPath = (path: string): string => EXTENSION_LANGUAGE_MAP[extensionOf(path)] ?? 'text';

export const previewKindOf = (path: string, mimeType: string): WorkspacePreviewKind => {
    const ext = extensionOf(path);
    if (ext === 'md' || ext === 'markdown' || mimeType.startsWith('text/markdown')) return 'markdown';
    if (ext === 'html' || ext === 'htm' || mimeType.startsWith('text/html')) return 'html';
    return 'code';
};

/** Width (in %) of a quota fill bar; a tiny non-zero usage still shows a visible sliver. */
export const quotaFillPercentOf = (ratio: number, minimumVisible: number): number =>
    Math.max(ratio > 0 ? minimumVisible : 0, Math.round(ratio * 100));
