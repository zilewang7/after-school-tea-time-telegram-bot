/**
 * Offline cases for thinking display formatting: streaming segmentation,
 * block-entity nesting prevention, and indentation re-anchoring.
 *
 * Pure functions only (no DB, no HTTP stubs).
 *
 * Run: pnpm test:offline thinking-formatting
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: 'streaming thinking keeps a two-segment preview and collapses the rest',
        body: async () => {
            const { segmentThinking, formatThinkingForStreaming } =
                await import('../../src/telegram/formatters/thinking-display.js');

            const quoteTypes = (rendered: { entities: readonly { type: string }[] }): string[] =>
                rendered.entities
                    .filter((entity) => entity.type === 'blockquote' || entity.type === 'expandable_blockquote')
                    .map((entity) => entity.type);

            // Segmentation: a heading adopts the paragraphs under it (Gemini shape)
            const geminiStyle =
                '**Plan**\n\nthink about the request\n\n**Execute**\n\ndo the thing\n\nkeep doing it\n\n**Review**\n\ncheck the result';
            const geminiSections = segmentThinking(geminiStyle);
            expect(
                geminiSections.length === 3 &&
                    geminiSections[1]?.startsWith('**Execute**') === true &&
                    geminiSections[1]?.includes('keep doing it') === true,
                `heading + content group into one section (got ${geminiSections.length})`
            );

            // Segmentation: headingless paragraphs group by size instead
            const paragraph = 'A reasoning paragraph without any heading in front of it.'.repeat(5); // ~290 chars
            const headingless = Array.from({ length: 6 }, () => paragraph).join('\n\n');
            const groupedSections = segmentThinking(headingless);
            expect(
                groupedSections.length >= 2 &&
                    groupedSections.length < 6 &&
                    groupedSections.every((s) => s.length <= 950),
                `headingless paragraphs merge into section-sized groups (got ${groupedSections.map((s) => s.length).join(',')})`
            );

            // Segmentation: a long run without blank lines is cut by size too
            const sentence = 'This is one reasoning sentence that keeps going for a while. ';
            const longRun = sentence.repeat(40).trim(); // ~2480 chars, no blank lines
            const fallbackSegments = segmentThinking(longRun);
            expect(
                fallbackSegments.length >= 3 && fallbackSegments.every((s) => s.length <= 950),
                `a wall of text is cut into section-sized segments (got ${fallbackSegments.map((s) => s.length).join(',')})`
            );

            // Prefix stability: appending more text never reshuffles earlier segments
            const grown = segmentThinking(longRun + sentence.repeat(5));
            expect(
                fallbackSegments
                    .slice(0, -1)
                    .every((segment, index) => grown[index] === segment),
                'already-streamed segments stay identical as more text arrives'
            );

            // <= 3 sections: everything visible in one plain blockquote
            const shortThinking = '**Alpha**\n\nalpha body\n\n**Beta**\n\nbeta body\n\n**Gamma**\n\ngamma body';
            expect(
                quoteTypes(formatThinkingForStreaming(shortThinking, { answerStarted: false }))
                    .join(',') === 'blockquote',
                'up to three sections render as one visible blockquote'
            );

            // > 3 sections: collapsed head + two-section visible preview
            const longThinking =
                shortThinking + '\n\n**Delta**\n\ndelta body\n\n**Epsilon**\n\nepsilon body';
            expect(
                segmentThinking(longThinking).length === 5,
                `five heading sections are five segments (got ${segmentThinking(longThinking).length})`
            );
            const rolling = formatThinkingForStreaming(longThinking, { answerStarted: false });
            expect(
                quoteTypes(rolling).join(',') === 'expandable_blockquote,blockquote',
                `older sections collapse, the tail stays visible (got ${quoteTypes(rolling).join(',')})`
            );
            const visibleStart = rolling.text.indexOf('Delta');
            const collapsedEntity = rolling.entities.find((e) => e.type === 'expandable_blockquote');
            const previewEntity = rolling.entities.find((e) => e.type === 'blockquote');
            expect(
                collapsedEntity !== undefined &&
                    previewEntity !== undefined &&
                    collapsedEntity.offset + collapsedEntity.length <= visibleStart &&
                    previewEntity.offset <= visibleStart &&
                    rolling.text.includes('epsilon'),
                'the preview blockquote covers exactly the last two segments'
            );

            // Answer started: the whole thinking collapses like the final render
            expect(
                quoteTypes(formatThinkingForStreaming(longThinking, { answerStarted: true }))
                    .join(',') === 'expandable_blockquote',
                'once the answer starts the whole thinking collapses'
            );

            // A paragraph-free CoT has no natural section ends: only part of its
            // visible preview stays, while the folded head stays whole
            const wallOfText = 'This is one reasoning sentence that keeps going for a while. '
                .repeat(80)
                .trim();
            const wallSections = segmentThinking(wallOfText);
            expect(
                wallSections.length > 3,
                `the wall of text needs a rolling preview (got ${wallSections.length} sections)`
            );
            const wallRendered = formatThinkingForStreaming(wallOfText, { answerStarted: false });
            const wallPreview = wallRendered.entities.find((entity) => entity.type === 'blockquote');
            const wallVisible = wallSections.slice(-2).join('\n\n');
            const wallShare = (wallPreview?.length ?? 0) / wallVisible.length;
            expect(
                wallShare > 0.5 && wallShare < 0.67,
                `a paragraph-free preview keeps about 3/5 (got ${wallPreview?.length}/${wallVisible.length})`
            );
            expect(
                wallRendered.text.includes(wallSections.at(-1)?.slice(-40) ?? 'missing'),
                'and it still ends at the newest text'
            );
            const wallFold = wallRendered.text.slice(0, wallPreview?.offset ?? 0).trimEnd();
            expect(
                wallFold.length >= wallSections.slice(0, -2).join('\n\n').length - 2,
                'the folded head keeps every earlier section'
            );
        },
    },
    {
        name: 'a thinking quote never nests a block entity, so the CoT cannot leak as body',
        body: async () => {
            const { formatThinkingForStreaming } =
                await import('../../src/telegram/formatters/thinking-display.js');
            const { buildFinalMessages } =
                await import('../../src/telegram/formatters/final-message-builder.js');
            const { renderMarkdown } = await import('telegram-md-entities');

            type AnyMessage = { text: string; entities: readonly { type: string; offset: number; length: number }[] };

            /** Block entities nested inside the outermost quote — Telegram renders none of them */
            const nestedBlocks = (rendered: AnyMessage): string[] => {
                const quote = rendered.entities.find(
                    (entity) => entity.type === 'expandable_blockquote' || entity.type === 'blockquote'
                );
                if (!quote) return ['<no quote>'];
                return rendered.entities
                    .filter(
                        (entity) =>
                            entity !== quote &&
                            entity.offset >= quote.offset &&
                            entity.offset + entity.length <= quote.offset + quote.length
                    )
                    .filter(
                        (entity) =>
                            entity.type === 'pre' ||
                            entity.type === 'blockquote' ||
                            entity.type === 'expandable_blockquote'
                    )
                    .map((entity) => entity.type);
            };

            const quoteCoversAll = (rendered: AnyMessage): boolean => {
                const quote = rendered.entities.find(
                    (entity) => entity.type === 'expandable_blockquote' || entity.type === 'blockquote'
                );
                return (
                    quote !== undefined &&
                    quote.offset === 0 &&
                    quote.length === rendered.text.length
                );
            };

            // Gemini's CoT shape: bullets whose sub-items are indented by four
            // spaces, which commonmark reads as an indented code block (pre).
            const indentedCoT =
                '**Plan**\n\ndo the thing\n\n    * **Sub point:** nested reasoning\n\n    * **Another sub point:** more of it\n\n**Execute**\n\nwrite the answer\n\n**Review**\n\ncheck it';
            expect(
                renderMarkdown(indentedCoT).entities.some((entity) => entity.type === 'pre'),
                'the trap is real: indented CoT bullets render as a pre entity'
            );

            expect(
                nestedBlocks(formatThinkingForStreaming(indentedCoT, { answerStarted: false })).length === 0,
                `streaming preview keeps its quote free of block entities (got ${nestedBlocks(formatThinkingForStreaming(indentedCoT, { answerStarted: false })).join(',')})`
            );
            expect(
                nestedBlocks(formatThinkingForStreaming(indentedCoT, { answerStarted: true })).length === 0,
                'the collapsed thinking quote contains no block entity'
            );

            // The leaked case: a CoT that *starts* with the indented block used to
            // drop the quote entirely (pre at offset 0), showing the whole CoT as body
            const leadingBlockCoT = '    * **Leading point:** starts with an indented block\n\n    * **Second point:** still inside it\n\n**After**\n\nplain prose';
            const collapsed = formatThinkingForStreaming(leadingBlockCoT, { answerStarted: true });
            expect(
                quoteCoversAll(collapsed) && nestedBlocks(collapsed).length === 0,
                'a CoT starting with an indented block still renders as one whole quote'
            );

            // Fenced code in the CoT would nest a pre the same way
            const fencedCoT = '**Draft**\n\n```js\nconst answer = 42;\n```\n\n**Ship**\n\nsend it';
            expect(
                nestedBlocks(formatThinkingForStreaming(fencedCoT, { answerStarted: true })).length === 0,
                'a fenced code block in the CoT does not nest inside the quote'
            );

            // Final render: quote(thinking) + answer, built and split for Telegram
            const finalChunks = buildFinalMessages({
                text: '正文在这里',
                thinking: indentedCoT,
            });
            expect(finalChunks.length > 0, 'the final render produced a message');
            expect(
                finalChunks.every((chunk) => nestedBlocks(chunk).length === 0),
                `no final chunk nests a block entity in its quote (got ${finalChunks.map((chunk) => nestedBlocks(chunk).join(',')).join(' | ')})`
            );
            expect(
                finalChunks.some((chunk) => chunk.text.includes('正文在这里')),
                'the answer text still lands outside the quote'
            );

            // Re-anchored indentation: the sub-points render as real bullets
            // with their bold, not as literal `*   ` markers inside a code block
            const reanchored = formatThinkingForStreaming(indentedCoT, { answerStarted: true });
            expect(
                reanchored.text.includes('• Sub point:') &&
                    !reanchored.text.includes('* **Sub point:'),
                `indented CoT sub-points render as bullets (got ${JSON.stringify(reanchored.text.slice(0, 160))})`
            );
        },
    },
    {
        name: 'thinking indentation is re-anchored: four-space sub-points stay bullets, fences stay literal',
        body: async () => {
            const { normalizeThinkingIndent } =
                await import('../../src/telegram/formatters/thinking-markdown.js');

            // Gemini's shape: a paragraph, then sub-points indented by four
            // spaces. After a blank line that indentation is an indented code
            // block, so the bullets would render as literal markers instead
            const geminiCoT = [
                '**Plan**',
                '',
                'do the thing',
                '    * **Sub point:** nested reasoning',
                '',
                '    * **Another:** more',
                '        * **Deep:** deeper still',
                '',
                '**Execute**',
                '',
                'write it',
            ].join('\n');
            expect(
                normalizeThinkingIndent(geminiCoT) ===
                    [
                        '**Plan**',
                        '',
                        'do the thing',
                        '* **Sub point:** nested reasoning',
                        '',
                        '* **Another:** more',
                        '    * **Deep:** deeper still',
                        '',
                        '**Execute**',
                        '',
                        'write it',
                    ].join('\n'),
                `sub-points are re-anchored to a legal list depth (got ${JSON.stringify(normalizeThinkingIndent(geminiCoT))})`
            );

            // Markdown that was already legal stays exactly as it is
            const legalNesting = '* top\n    * nested\n        * deeper';
            expect(
                normalizeThinkingIndent(legalNesting) === legalNesting,
                'legal nested lists are untouched'
            );

            expect(
                normalizeThinkingIndent('para\n\n    indented prose') ===
                    'para\n\nindented prose',
                'indented prose is not treated as code'
            );

            // Fenced content is literal: only the fence itself is re-anchored
            const indentedFence =
                'before\n\n    ```js\n    const x = 1;\n        deep\n    ```\n\nafter';
            expect(
                normalizeThinkingIndent(indentedFence) ===
                    'before\n\n```js\n    const x = 1;\n        deep\n```\n\nafter',
                `an indented fence moves to column 0 and keeps its content verbatim (got ${JSON.stringify(normalizeThinkingIndent(indentedFence))})`
            );

            // Streaming safety: a line's indentation never depends on later text
            const lines = geminiCoT.split('\n');
            const reference = normalizeThinkingIndent(geminiCoT).split('\n');
            expect(
                lines.every((_, index) => {
                    const prefix = normalizeThinkingIndent(
                        lines.slice(0, index + 1).join('\n')
                    ).split('\n');
                    return (
                        prefix.length === index + 1 &&
                        prefix.every((line, at) => line === reference[at])
                    );
                }),
                'every streamed prefix renders exactly like the final text'
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
