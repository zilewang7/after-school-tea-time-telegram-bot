import type { BindingElement, Expression, Node, ObjectBindingPattern, PropertyName, SourceFile } from '@typescript/typescript6';
import { isSrcFile } from './import-graph.mts';
import { lineOf } from './parse-source.mts';
import { ts } from './typescript.mts';

const CONFIG_DIRECTORY_PREFIX = 'src/config/';

const isConfigFile = (path: string): boolean => path.startsWith(CONFIG_DIRECTORY_PREFIX);

const unwrapParens = (expression: Expression): Expression => {
    let current = expression;
    while (ts.isParenthesizedExpression(current)) {
        current = current.expression;
    }
    return current;
};

const stringLiteralText = (expression: Expression): string | undefined => {
    const unwrapped = unwrapParens(expression);
    if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
        return unwrapped.text;
    }
    return undefined;
};

const propertyNameText = (name: PropertyName): string | undefined => {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
        return name.text;
    }
    if (ts.isComputedPropertyName(name)) {
        return stringLiteralText(name.expression);
    }
    return undefined;
};

const isGlobalThis = (expression: Expression): boolean => {
    const unwrapped = unwrapParens(expression);
    return ts.isIdentifier(unwrapped) && unwrapped.text === 'globalThis';
};

/** Matches `process`, `globalThis.process`, `globalThis?.process`, and `globalThis['process']`. */
const isProcessExpression = (expression: Expression): boolean => {
    const unwrapped = unwrapParens(expression);
    if (ts.isIdentifier(unwrapped) && unwrapped.text === 'process') return true;
    if (ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === 'process') {
        return isGlobalThis(unwrapped.expression);
    }
    if (ts.isElementAccessExpression(unwrapped) && stringLiteralText(unwrapped.argumentExpression) === 'process') {
        return isGlobalThis(unwrapped.expression);
    }
    return false;
};

const bindingElementKey = (element: BindingElement): string | undefined => {
    if (element.propertyName !== undefined) return propertyNameText(element.propertyName);
    return ts.isIdentifier(element.name) ? element.name.text : undefined;
};

const collectEnvBindingsFromProcessPattern = (
    sourceFile: SourceFile,
    pattern: ObjectBindingPattern,
    lines: number[],
): void => {
    for (const element of pattern.elements) {
        if (bindingElementKey(element) === 'env') {
            lines.push(lineOf(sourceFile, element));
        }
    }
};

const collectEnvBindingsFromGlobalThisPattern = (
    sourceFile: SourceFile,
    pattern: ObjectBindingPattern,
    lines: number[],
): void => {
    for (const element of pattern.elements) {
        if (bindingElementKey(element) === 'process' && ts.isObjectBindingPattern(element.name)) {
            collectEnvBindingsFromProcessPattern(sourceFile, element.name, lines);
        }
    }
};

const collect = (sourceFile: SourceFile, node: Node, lines: number[]): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'env' && isProcessExpression(node.expression)) {
        lines.push(lineOf(sourceFile, node));
    } else if (
        ts.isElementAccessExpression(node) &&
        stringLiteralText(node.argumentExpression) === 'env' &&
        isProcessExpression(node.expression)
    ) {
        lines.push(lineOf(sourceFile, node));
    } else if (ts.isVariableDeclaration(node) && node.initializer !== undefined && ts.isObjectBindingPattern(node.name)) {
        if (isProcessExpression(node.initializer)) {
            collectEnvBindingsFromProcessPattern(sourceFile, node.name, lines);
        } else if (isGlobalThis(node.initializer)) {
            collectEnvBindingsFromGlobalThisPattern(sourceFile, node.name, lines);
        }
    } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isObjectLiteralExpression(node.left) &&
        isProcessExpression(node.right)
    ) {
        for (const property of node.left.properties) {
            if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'env') {
                lines.push(lineOf(sourceFile, property));
            } else if (ts.isPropertyAssignment(property) && propertyNameText(property.name) === 'env') {
                lines.push(lineOf(sourceFile, property));
            }
        }
    }
    ts.forEachChild(node, (child) => collect(sourceFile, child, lines));
};

/**
 * Lines of direct `process.env` reads in `src/` outside `src/config/`.
 * Covers `process.env`, `globalThis.process.env`, bracket access, and
 * `const { env } = process` destructuring.
 */
export const findDirectEnvReads = (path: string, sourceFile: SourceFile): number[] => {
    if (!isSrcFile(path) || isConfigFile(path)) return [];
    const lines: number[] = [];
    collect(sourceFile, sourceFile, lines);
    return lines;
};
