/**
 * Cascade layer order declared in `layers.css`.
 * Entrypoint `webapp/src-v2/main.tsx` loads `./styles/index.css` as the single
 * global stylesheet entry (`layers.css` -> `reset.css` -> `tokens.css` -> `base.css`).
 */
export const STYLE_LAYERS = [
    'reset',
    'tokens',
    'base',
    'primitives',
    'components',
    'patterns',
    'features',
    'utilities',
    'overrides',
] as const;

export type StyleLayer = (typeof STYLE_LAYERS)[number];

/** Ordered stylesheet files bundled by `styles/index.css`. */
export const STYLE_SHEETS = ['layers.css', 'reset.css', 'tokens.css', 'base.css'] as const;
