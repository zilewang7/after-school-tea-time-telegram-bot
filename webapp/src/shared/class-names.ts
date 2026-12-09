/** Joins defined, non-empty CSS class tokens into a single className string. */
export const joinClassNames = (...tokens: readonly (string | false | null | undefined)[]): string =>
    tokens.filter((token): token is string => typeof token === 'string' && token.length > 0).join(' ');
