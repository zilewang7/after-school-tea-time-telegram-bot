/**
 * Wire adapters for `hub-secondary`, whose OpenAI-translated relay differs
 * from native Gemini / Vertex in two measured ways:
 *
 * 1. Tool declarations: ignores Vertex's `parametersJsonSchema` and only reads
 *    `parameters`, collapsing every tool's schema to `{ type: "OBJECT" }`.
 * 2. Tool results: when `functionResponse.id` is present, maps the turn to an
 *    OpenAI string-only `role: "tool"` message and drops `functionResponse.parts`
 *    (`inlineData` images from `crop_image`, `fetch_image`, `workspace`, etc.).
 *    Lifting `inlineData` to sibling parts in the same `user` turn preserves
 *    the image across the relay.
 */
import { Type, type Content, type FunctionDeclaration, type Part, type Schema, type Tool } from '@google/genai';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

const toSchemaType = (raw: unknown): Type | undefined => {
    if (typeof raw !== 'string') return undefined;
    switch (raw.toUpperCase()) {
        case 'STRING':
            return Type.STRING;
        case 'NUMBER':
            return Type.NUMBER;
        case 'INTEGER':
            return Type.INTEGER;
        case 'BOOLEAN':
            return Type.BOOLEAN;
        case 'ARRAY':
            return Type.ARRAY;
        case 'OBJECT':
            return Type.OBJECT;
        default:
            return undefined;
    }
};

const toStringArray = (raw: unknown): string[] | undefined => {
    if (!Array.isArray(raw)) return undefined;
    const out = raw.filter((item): item is string => typeof item === 'string');
    return out.length > 0 ? out : undefined;
};

const toSecondarySchema = (value: unknown): Schema => {
    if (!isRecord(value)) return { type: Type.OBJECT };
    const schema: Schema = {};
    const schemaType = toSchemaType(value.type);
    if (schemaType !== undefined) schema.type = schemaType;
    if (typeof value.description === 'string') schema.description = value.description;
    if (typeof value.format === 'string') schema.format = value.format;
    if (typeof value.nullable === 'boolean') schema.nullable = value.nullable;
    const enumValues = toStringArray(value.enum);
    if (enumValues !== undefined) schema.enum = enumValues;
    const requiredValues = toStringArray(value.required);
    if (requiredValues !== undefined) schema.required = requiredValues;
    if (isRecord(value.properties)) {
        const properties: Record<string, Schema> = {};
        for (const [key, entry] of Object.entries(value.properties)) {
            properties[key] = toSecondarySchema(entry);
        }
        schema.properties = properties;
    }
    if (isRecord(value.items)) {
        schema.items = toSecondarySchema(value.items);
    }
    if (Array.isArray(value.anyOf)) {
        const branches = value.anyOf.filter(isRecord).map(toSecondarySchema);
        if (branches.length > 0) schema.anyOf = branches;
    }
    if (typeof value.minimum === 'number') schema.minimum = value.minimum;
    if (typeof value.maximum === 'number') schema.maximum = value.maximum;
    return schema;
};

const adaptDeclarationForSecondary = (declaration: FunctionDeclaration): FunctionDeclaration => {
    if (declaration.parameters !== undefined || declaration.parametersJsonSchema === undefined) {
        return declaration;
    }
    const { parametersJsonSchema, ...rest } = declaration;
    return {
        ...rest,
        parameters: toSecondarySchema(parametersJsonSchema),
    };
};

/** Rewrites `parametersJsonSchema` to `parameters` for `hub-secondary`. */
export const adaptToolsForSecondary = (tools: readonly Tool[]): Tool[] =>
    tools.map((tool) => {
        if (tool.functionDeclarations === undefined) return tool;
        return {
            ...tool,
            functionDeclarations: tool.functionDeclarations.map(adaptDeclarationForSecondary),
        };
    });

const hasFunctionResponseInlineData = (content: Content): boolean =>
    (content.parts ?? []).some((part) =>
        (part.functionResponse?.parts ?? []).some((nested) => nested.inlineData !== undefined)
    );

/**
 * Lifts `functionResponse.parts[].inlineData` to sibling `inlineData` parts in
 * the same `user` turn so OpenAI-translated relays do not drop tool images.
 */
export const liftFunctionResponseImagesForSecondary = (contents: readonly Content[]): Content[] =>
    contents.map((content) => {
        if (!hasFunctionResponseInlineData(content)) return content;
        const lifted: Part[] = [];
        for (const part of content.parts ?? []) {
            const nestedParts = part.functionResponse?.parts;
            if (!nestedParts || nestedParts.length === 0) {
                lifted.push(part);
                continue;
            }
            const inlineParts: Part[] = [];
            const remainingParts = [];
            for (const nested of nestedParts) {
                if (nested.inlineData !== undefined) {
                    inlineParts.push({ inlineData: nested.inlineData });
                } else {
                    remainingParts.push(nested);
                }
            }
            if (inlineParts.length === 0) {
                lifted.push(part);
                continue;
            }
            const { parts: _dropped, ...responseRest } = part.functionResponse!;
            lifted.push({
                ...part,
                functionResponse:
                    remainingParts.length > 0
                        ? { ...responseRest, parts: remainingParts }
                        : responseRest,
            });
            lifted.push(...inlineParts);
        }
        return { ...content, parts: lifted };
    });
