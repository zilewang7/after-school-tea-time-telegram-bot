/**
 * Pure offline unit cases for `src/reply/delivery/reply-delivery-plan.ts`:
 * verifies opaque rawResponse narrowing (no `as` casts), outbound text cleanup,
 * non-mutating settled picture planning (L1 inline + L2/L3 fallback budgets),
 * caption rendering, and the 4-branch terminal text delivery shape decision.
 */
import type { AIResponse } from '../../src/ai/types.js';
import type { ReplyImageDelivery } from '../../src/shared/reply-media.js';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const {
    FILE_NOT_SENT_TEXT,
    IMAGE_NOT_SENT_TEXT,
    STICKER_NOT_SENT_TEXT,
    WIDGET_NOT_SENT_TEXT,
    cleanReplyBody,
    decideTextDeliveryShape,
    extractModelParts,
    extractRawOutputText,
    mediaNotSentTextOf,
    planSettledPictures,
    replyCaptionsOf,
    replyImagePlanOf,
} = await import('../../src/reply/delivery/reply-delivery-plan.js');
const { MAX_REPLY_IMAGES, MAX_REPLY_IMAGE_TOTAL_BYTES } = await import(
    '../../src/shared/reply-media.js'
);

const results: CaseResult[] = [];

const baseResponse = (overrides: Partial<AIResponse> = {}): AIResponse => ({
    text: 'hello',
    thinkingText: '',
    images: [],
    ...overrides,
});

const deliveryOf = (label: string, bytes: Buffer, caption?: string): ReplyImageDelivery => ({
    placement: 'inline',
    id: label,
    data: bytes,
    mimeType: 'image/png',
    ...(caption === undefined ? {} : { caption }),
});

results.push(
    await runCase('extractRawOutputText narrows valid payloads and rejects non-strings', () => {
        expect(extractRawOutputText({ output_text: 'final answer' }) === 'final answer', 'valid');
        expect(extractRawOutputText({ output_text: 42 }) === undefined, 'number rejected');
        expect(extractRawOutputText(null) === undefined, 'null rejected');
        expect(extractRawOutputText(['output_text']) === undefined, 'array rejected');
    })
);

results.push(
    await runCase('extractModelParts narrows Gemini candidates[0].content.parts safely', () => {
        const parts = [{ text: 'a' }, { thought: true }];
        const extracted = extractModelParts({ candidates: [{ content: { parts } }] });
        expect(Array.isArray(extracted) && extracted.length === 2, 'valid parts extracted');
        expect(extractModelParts({ candidates: [] }) === undefined, 'empty candidates');
        expect(
            extractModelParts({ candidates: [{ content: { parts: 'bad' } }] }) === undefined,
            'non-array parts'
        );
        expect(extractModelParts('string') === undefined, 'primitive rejected');
    })
);

results.push(
    await runCase('cleanReplyBody strips leading context labels and PerQueryResult markers', () => {
        const cleaned = cleanReplyBody('[#12] Answer here [1.4.1][1.4.5].');
        expect(!cleaned.startsWith('[#12]'), 'context label stripped');
        expect(!cleaned.includes('[1.4.1]'), 'citation marker stripped');
        expect(cleaned.includes('Answer here'), 'body kept');
    })
);

results.push(
    await runCase(
        'planSettledPictures (L1 rich) dedupes, enforces count/byte budgets, and never mutates input',
        () => {
            const inlineBytes = Buffer.from('inline-same');
            const uniqueA = Buffer.from('unique-a');
            const huge = Buffer.alloc(MAX_REPLY_IMAGE_TOTAL_BYTES, 7);
            const inputImages = [inlineBytes, uniqueA, huge];
            const inputCaptions = ['dup', 'kept-a', 'too-big'];
            const response = baseResponse({
                images: inputImages,
                imageCaptions: inputCaptions,
                imageCaption: 'dup',
                imageSpoilers: [false, true, false],
            });

            const settled = planSettledPictures({
                response,
                richResult: { kind: 'delivered' },
                inlineDelivery: 'rich',
                inlineImages: [deliveryOf('img1', inlineBytes, 'inline-cap')],
            });

            // Input response stays untouched
            expect(response.images.length === 3, 'input images unmutated');
            expect(response.imageCaptions?.length === 3, 'input captions unmutated');
            expect(response.imageCaption === 'dup', 'input imageCaption unmutated');

            // Settled plan drops duplicate and byte-overflow picture, preserves spoiler
            expect(settled.pictures.length === 1, 'only uniqueA kept');
            expect(settled.pictures[0]?.data.equals(uniqueA), 'uniqueA bytes match');
            expect(settled.pictures[0]?.caption === 'kept-a', 'caption preserved');
            expect(settled.pictures[0]?.spoiler === true, 'spoiler preserved');
            expect(settled.response.images.length === 1, 'new response carries settled images');
            expect(settled.diagnostics?.duplicates === 1, '1 duplicate recorded');
            expect(settled.diagnostics?.overBytes === 1, '1 byte overflow recorded');
        }
    )
);

results.push(
    await runCase(
        'planSettledPictures (L2/L3 fallback) puts inline pictures first and respects MAX_REPLY_IMAGES',
        () => {
            const fb1 = Buffer.from('fb-1');
            const fb2 = Buffer.from('fb-2');
            const extras = Array.from({ length: MAX_REPLY_IMAGES }, (_, i) =>
                Buffer.from(`extra-${i}`)
            );
            const response = baseResponse({
                images: [fb1, ...extras],
                imageCaptions: ['dup-fb1', ...extras.map((_, i) => `cap-${i}`)],
            });

            const settled = planSettledPictures({
                response,
                richResult: {
                    kind: 'rejected',
                    fallback: {
                        images: [deliveryOf('img1', fb1, 'fb-cap-1'), deliveryOf('img2', fb2)],
                    },
                },
                inlineDelivery: 'dropped',
            });

            expect(response.images.length === MAX_REPLY_IMAGES + 1, 'input unmutated');
            expect(settled.pictures.length === MAX_REPLY_IMAGES, 'capped at MAX_REPLY_IMAGES');
            expect(settled.pictures[0]?.data.equals(fb1), 'fallback 1 first');
            expect(settled.pictures[0]?.caption === 'fb-cap-1', 'fallback caption kept');
            expect(settled.pictures[1]?.data.equals(fb2), 'fallback 2 second');
            const firstExtra = extras[0];
            expect(
                firstExtra !== undefined && settled.pictures[2]?.data.equals(firstExtra) === true,
                'first non-dup extra follows'
            );
            expect(settled.diagnostics?.where === 'fallback', 'fallback diagnostics recorded');
            expect(settled.diagnostics?.duplicates === 1, 'duplicate fb1 pruned');
            expect(settled.diagnostics?.overLimit === 2, '2 extras pruned by count budget');
        }
    )
);

results.push(
    await runCase('replyImagePlanOf and replyCaptionsOf prefer per-image captions over legacy slot', () => {
        const response = baseResponse({
            images: [Buffer.from('p1'), Buffer.from('p2')],
            imageCaption: 'legacy-first',
            imageCaptions: [undefined, 'second-cap'],
            imageSpoilers: [undefined, true],
            files: [
                {
                    data: Buffer.from('doc'),
                    name: 'a.txt',
                    mimeType: 'text/plain',
                    caption: 'file-cap',
                },
            ],
            widgets: [
                {
                    mode: 'html',
                    html: '<div/>',
                    htmlBytes: 6,
                    zlibBytes: 6,
                    caption: 'widget-cap',
                },
            ],
        });

        const plan = replyImagePlanOf(response);
        expect(plan.captions[0] === 'legacy-first', 'index 0 falls back to legacy imageCaption');
        expect(plan.captions[1] === 'second-cap', 'index 1 uses imageCaptions');
        expect(plan.uploads[1]?.spoiler === true, 'spoiler propagated to upload');

        const captions = replyCaptionsOf(response);
        expect(captions.file.caption === 'file-cap', 'file caption rendered');
        expect(captions.widget.caption === 'widget-cap', 'widget caption rendered');
    })
);

results.push(
    await runCase('decideTextDeliveryShape routes all 4 terminal branches and media-not-sent precedence', () => {
        const richShape = decideTextDeliveryShape({
            richResultKind: 'delivered',
            chunkCount: 2,
            reLayout: true,
            firstChunkHasText: true,
            response: baseResponse(),
            commandType: 'chat',
            wasStoppedByUser: false,
        });
        expect(richShape.kind === 'rich-delivered', 'rich delivered wins');

        const rejectedRelayout = decideTextDeliveryShape({
            richResultKind: 'rejected',
            chunkCount: 1,
            reLayout: false,
            skipFirstMessage: true,
            firstChunkHasText: true,
            response: baseResponse(),
            commandType: 'chat',
            wasStoppedByUser: false,
        });
        expect(
            rejectedRelayout.kind === 'relayout' && rejectedRelayout.skipFirstMessage === true,
            'rejected rich triggers relayout with skipFirstMessage'
        );

        const multiChunk = decideTextDeliveryShape({
            richResultKind: 'not-attempted',
            chunkCount: 3,
            reLayout: false,
            firstChunkHasText: true,
            response: baseResponse(),
            commandType: 'chat',
            wasStoppedByUser: false,
        });
        expect(multiChunk.kind === 'multi-chunk', 'chunkCount > 1 picks multi-chunk');

        const picMissing = decideTextDeliveryShape({
            richResultKind: 'not-attempted',
            chunkCount: 1,
            reLayout: false,
            firstChunkHasText: false,
            response: baseResponse(),
            commandType: 'picbanana',
            wasStoppedByUser: false,
        });
        expect(
            picMissing.kind === 'single-message' &&
                picMissing.isImageGenerationContext &&
                picMissing.noImageInResponse,
            'pic command without image sets noImageInResponse'
        );

        const picStopped = decideTextDeliveryShape({
            richResultKind: 'not-attempted',
            chunkCount: 1,
            reLayout: false,
            firstChunkHasText: false,
            response: baseResponse(),
            commandType: 'picgpt',
            wasStoppedByUser: true,
        });
        expect(
            picStopped.kind === 'single-message' && !picStopped.noImageInResponse,
            'user stop clears noImageInResponse'
        );

        expect(
            mediaNotSentTextOf({
                hasImages: true,
                hasStickers: true,
                hasFile: true,
                hasWidget: true,
                hasMedia: true,
            }) === WIDGET_NOT_SENT_TEXT,
            'widget placeholder priority'
        );
        expect(
            mediaNotSentTextOf({
                hasImages: true,
                hasStickers: true,
                hasFile: true,
                hasWidget: false,
                hasMedia: true,
            }) === FILE_NOT_SENT_TEXT,
            'file placeholder priority'
        );
        expect(
            mediaNotSentTextOf({
                hasImages: true,
                hasStickers: true,
                hasFile: false,
                hasWidget: false,
                hasMedia: true,
            }) === STICKER_NOT_SENT_TEXT,
            'sticker placeholder priority'
        );
        expect(
            mediaNotSentTextOf({
                hasImages: true,
                hasStickers: false,
                hasFile: false,
                hasWidget: false,
                hasMedia: true,
            }) === IMAGE_NOT_SENT_TEXT,
            'image placeholder priority'
        );
    })
);

results.push(
    await runCase('planSettledPictures preserves inline spoiler flag on L2/L3 fallback attachments', async () => {
        const fallbackImage = {
            placement: 'inline' as const,
            id: 'img1',
            data: Buffer.from('spoiler-inline-img'),
            mimeType: 'image/png',
            caption: '剧透图注',
            spoiler: true,
        };
        const baseResponse = {
            text: 'ok',
            thinkingText: '',
            images: [],
            imageCaptions: [],
            imageSpoilers: [],
            imageAsStickers: [],
            groundingData: [],
        };
        const settled = planSettledPictures({
            response: baseResponse,
            richResult: { kind: 'delivered', fallback: { images: [fallbackImage] } },
            inlineDelivery: 'attachments',
            inlineImages: [fallbackImage],
        });
        expect(settled.pictures.length === 1, 'fallback image becomes attachment');
        expect(settled.pictures[0]?.spoiler === true, 'fallback picture preserves spoiler:true');
        expect(settled.response.imageSpoilers?.[0] === true, 'settled response imageSpoilers preserves true');
    })
);

reportResults(results);
