/**
 * Offline tests for hub-secondary wire adapters (`parametersJsonSchema` -> `parameters`,
 * and lifting `functionResponse.parts[].inlineData` to sibling `inlineData` parts).
 *
 * Run: `pnpm test:offline gemini-secondary-wire`
 */
import { Type, type Content, type Tool } from '@google/genai';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    adaptToolsForSecondary,
    liftFunctionResponseImagesForSecondary,
} from '../../src/ai/platforms/gemini/gemini-secondary-wire.js';

const results: CaseResult[] = [];

results.push(
    await runCase('adaptToolsForSecondary converts parametersJsonSchema to parameters and strips $schema', async () => {
        const tools: Tool[] = [
            {
                functionDeclarations: [
                    {
                        name: 'send_sticker',
                        description: 'Send sticker',
                        parametersJsonSchema: {
                            $schema: 'https://json-schema.org/draft/2020-12/schema',
                            type: 'object',
                            properties: {
                                sticker: { type: 'string', description: 'index' },
                            },
                            required: ['sticker'],
                        },
                    },
                ],
            },
        ];

        const adapted = adaptToolsForSecondary(tools);
        const decl = adapted[0]?.functionDeclarations?.[0];
        expect(decl !== undefined, 'declaration preserved');
        expect(decl?.parametersJsonSchema === undefined, 'parametersJsonSchema removed');
        expect(decl?.parameters !== undefined, 'parameters populated');
        const params = decl?.parameters;
        expect(params !== undefined && !('$schema' in params), '$schema stripped');
        expect(params?.type === Type.OBJECT, `type converted to OBJECT, got ${String(params?.type)}`);
        expect(params?.properties?.sticker?.type === Type.STRING, 'sticker property type converted to STRING');
        expect(
            JSON.stringify(params?.required) === JSON.stringify(['sticker']),
            `required preserved: ${JSON.stringify(params?.required)}`
        );
    })
);

results.push(
    await runCase('liftFunctionResponseImagesForSecondary lifts inlineData to sibling parts while preserving id', async () => {
        const contents: Content[] = [
            {
                role: 'user',
                parts: [
                    {
                        functionResponse: {
                            id: 'call_123',
                            name: 'crop_image',
                            response: { output: 'cropped img1' },
                            parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }],
                        },
                    },
                ],
            },
        ];

        const lifted = liftFunctionResponseImagesForSecondary(contents);
        const parts = lifted[0]?.parts ?? [];
        expect(parts.length === 2, `expected 2 parts (functionResponse + inlineData), got ${parts.length}`);
        expect(parts[0]?.functionResponse?.id === 'call_123', 'functionResponse.id preserved');
        expect(parts[0]?.functionResponse?.parts === undefined, 'functionResponse.parts stripped');
        expect(parts[1]?.inlineData?.data === 'AAAA', 'sibling inlineData preserved');
        expect(parts[1]?.inlineData?.mimeType === 'image/png', 'sibling mimeType preserved');
    })
);

results.push(
    await runCase('liftFunctionResponseImagesForSecondary leaves non-image contents untouched by reference', async () => {
        const plain: Content = { role: 'user', parts: [{ text: 'hello' }] };
        const lifted = liftFunctionResponseImagesForSecondary([plain]);
        expect(lifted[0] === plain, 'unchanged content returned by reference');
    })
);

reportResults(results);
