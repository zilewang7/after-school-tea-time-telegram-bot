/**
 * Offline cases for outbound reply formatting: leaked label stripping,
 * stream cleanup, merged tool/search blocks, URL-budget splitting, folded
 * streaming continuations, and link preview placement across chunks.
 *
 * Run: pnpm test:offline reply-formatting
 */
import type { ResponseState } from '../../src/ai/types.js';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        // The model sometimes copies the `[#N]` label its own history carries,
        // despite the system prompt. It must never reach the group or the DB.
        // The glued shape (`[#4] 哈哈确实…`) is the one that slipped through
        // until 2026-09-22, when only a label alone on its line was caught.
        name: 'a leaked [#N] or [replying to …] annotation is stripped from the reply',
        body: async () => {
            const { createContextLabelStripper, stripContextLabel } = await import(
                '../../src/reply/context-label.js'
            );

            /** Feed one reply through a fresh stripper, chunk by chunk */
            const streamed = (chunks: string[]): string => {
                const strip = createContextLabelStripper();
                return chunks.map((chunk) => strip(chunk)).join('');
            };

            expect(streamed(['[#2]\n你好呀']) === '你好呀', 'label in one chunk is removed');
            expect(
                streamed(['[', '#12]', '\n你好呀']) === '你好呀',
                'label split across chunks is removed'
            );
            expect(
                streamed(['[#2]\n\n  你好呀']) === '你好呀',
                'the blank lines after the label go too'
            );
            expect(
                streamed(['[#4] 哈哈确实', '，直接掀桌']) === '哈哈确实，直接掀桌',
                'a label glued to the text on the first line goes too'
            );
            expect(
                streamed(['你', '好', '呀']) === '你好呀',
                'an ordinary reply passes through untouched'
            );
            expect(
                streamed(['[笑] 哈哈']) === '[笑] 哈哈',
                'other bracketed openings are left alone'
            );
            expect(
                streamed(['#2 说得对']) === '#2 说得对',
                'a bare context reference is not a label'
            );
            expect(
                streamed(['我觉得', '[#3] 说得对']) === '我觉得[#3] 说得对',
                'a label written inside a sentence is a real reference and stays'
            );
            expect(
                stripContextLabel('[#7]\n完整文本') === '完整文本',
                'the non-streaming path strips it as well'
            );
            expect(
                stripContextLabel('[#4] 哈哈确实，直接掀桌') === '哈哈确实，直接掀桌',
                'the non-streaming path strips the glued shape too'
            );
            expect(
                stripContextLabel('这就去查！\n[#61]\n好，查回来了') === '这就去查！\n好，查回来了',
                'a label alone on its line mid-reply is a separator and goes'
            );
            expect(
                streamed(['[replying to #2 HTT 家電修理センター]\n\n其实不是内部矛盾']) ===
                    '其实不是内部矛盾',
                'a leading [replying to …] annotation goes too'
            );
            expect(
                streamed(['[replying to #', '2 某人] 你好']) === '你好',
                'the annotation is held back when it arrives split across chunks'
            );
            expect(
                streamed(['[reply', 'ing to #2 某人]\n你好']) === '你好',
                'a partial opening is held back until the bracket closes'
            );
            expect(
                streamed(['[图', '片] 看看']) === '[图片] 看看',
                'a non-annotation bracketed opening is never held back'
            );
            expect(
                stripContextLabel('这就去查！\n[replying to #2 某人]\n好，查回来了') ===
                    '这就去查！\n好，查回来了',
                'a misplaced annotation alone on its line is a separator and goes'
            );
        },
    },
    {
        // Guards the wiring, not just the strippers: both buffers are fed from
        // processChunk, and the one that ends up in the DB is fullText.
        name: 'the stream processor applies the outbound text cleanup',
        body: async () => {
            const { processChunk } = await import('../../src/reply/response-handler.js');
            const { createContextLabelStripper } = await import('../../src/reply/context-label.js');

            const strip = createContextLabelStripper();
            let state: ResponseState = {
                textBuffer: '',
                thinkingBuffer: '',
                fullText: '',
                fullThinking: '',
                thinkingTruncatedChars: 0,
                images: [],
                stickers: [],
                files: [],
                widgets: [],
                groundingData: [],
                agentStats: undefined,
                modelParts: undefined,
                rawResponse: undefined,
                isDone: false,
            };
            for (const content of ['[#4]', '\n梓喵的回答', '就是这样']) {
                state = processChunk({ type: 'text', content }, state, strip);
            }
            expect(state.fullText === '梓喵的回答就是这样', `fullText is clean (got ${JSON.stringify(state.fullText)})`);
            expect(state.textBuffer === '梓喵的回答就是这样', 'the display buffer is clean too');

            // Platforms that report a final text replace the buffers wholesale,
            // bypassing the streaming stripper
            const finished = processChunk(
                { type: 'done', rawResponse: { output_text: '[#4]\n梓喵的回答就是这样' } },
                state,
                strip
            );
            expect(
                finished.fullText === '梓喵的回答就是这样',
                `a replacement final text is cleaned as well (got ${JSON.stringify(finished.fullText)})`
            );

            // The same replacement path drops the raw PerQueryResult markers
            // Gemini writes when its grounding metadata does not consume them
            const cited = processChunk(
                { type: 'done', rawResponse: { output_text: '氪基米）[1.4.1][1.4.5]。' } },
                finished,
                strip
            );
            expect(
                cited.fullText === '氪基米）。',
                `a raw citation marker is dropped from the replacement text (got ${JSON.stringify(cited.fullText)})`
            );
        },
    },
    {
        // Steps used to render one MCPTools + Sources pair each (plus Agent
        // Stats), so a five-step answer flooded the chat with ten sections and
        // pushed the tail into a second message. Everything merges into two
        // collapsed blocks now, with the repeated calls and pages dropped.
        name: 'tool records merge into two collapsed blocks',
        body: async () => {
            const { buildToolRecordSections } = await import(
                '../../src/telegram/formatters/tool-records-formatter.js'
            );
            const { buildGoogleSearchSections } = await import(
                '../../src/telegram/formatters/google-search-formatter.js'
            );

            const firstStep = {
                provider: 'mcp' as const,
                searchQueries: ['searxng_web_search: 户鞘谷蛾 灭杀'],
                citations: [
                    { uri: 'https://a.example/moths' },
                    { uri: 'https://b.example/traps' },
                ],
            };
            const secondStep = {
                provider: 'mcp' as const,
                // The same call and the same page again: both must appear once
                searchQueries: ['searxng_web_search: 户鞘谷蛾 灭杀'],
                citations: [
                    { uri: 'https://b.example/traps' },
                    { uri: 'https://c.example/guide', title: '灭蛾指南' },
                ],
            };

            const sections = buildToolRecordSections(
                { toolUsage: [{ name: 'searxng_web_search', count: 2 }] },
                [firstStep, secondStep]
            );

            expect(sections.length === 2, `one block per kind (got ${sections.length})`);

            const tools = sections[0]?.text ?? '';
            const sources = sections[1]?.text ?? '';

            expect(
                sections.every((section) =>
                    section.entities.some((entity) => entity.type === 'expandable_blockquote')
                ),
                'both blocks collapse until tapped'
            );
            expect(tools.startsWith('Tools\n'), `the calls get their own titled block (got ${JSON.stringify(tools.slice(0, 24))})`);
            expect(
                tools.includes('tool usage: searxng_web_search x2'),
                'the usage summary rides at the top'
            );
            const withFailure = buildToolRecordSections(
                { toolUsage: [{ name: 'send_sticker', count: 2, failed: 1 }] },
                []
            );
            expect(
                withFailure[0]?.text.includes('tool usage: send_sticker x2（1 次失败）'),
                `a failed call is named, not just counted (got ${JSON.stringify(withFailure[0]?.text)})`
            );
            expect(
                tools.split('searxng_web_search: 户鞘谷蛾 灭杀').length - 1 === 1,
                `a call made twice is listed once (got ${JSON.stringify(tools)})`
            );
            expect(
                sources.startsWith('Sources\n') && sources.includes('[1] a.example'),
                'the sources get the second block, numbered from 1'
            );
            expect(
                sources.split('b.example').length - 1 === 1,
                'a page cited by two steps is listed once'
            );
            expect(
                sources.includes('[3] 灭蛾指南'),
                `numbering stays continuous after dedupe (got ${JSON.stringify(sources)})`
            );

            expect(
                buildToolRecordSections(undefined, []).length === 0,
                'a reply that used no tools renders no blocks'
            );

            // Gemini's search grounding keeps its own dedicated block — queries
            // linked to the search page Google rendered, its sources numbered
            // under them — and must not leak into the merged tool blocks
            const geminiStep = {
                searchQueries: ['衣蛾 怎么消灭', '衣蛾 防治'],
                searchEntryPoint: {
                    renderedContent:
                        '<style>.chip{}</style><div><a href="https://www.google.com/search?q=衣蛾">衣蛾 怎么消灭</a></div>',
                },
                groundingChunks: [
                    { web: { uri: 'https://g.example/guide', title: 'Garden guide' } },
                ],
            };

            expect(
                buildToolRecordSections(undefined, [geminiStep]).length === 0,
                'a search-grounding step never lands in the merged tool blocks'
            );

            const geminiBlocks = buildGoogleSearchSections([geminiStep]);
            const gemini = geminiBlocks[0]?.text ?? '';
            expect(
                geminiBlocks.length === 1 && gemini.startsWith('GoogleSearch\n'),
                `Gemini keeps its own GoogleSearch block (got ${JSON.stringify(gemini)})`
            );
            expect(
                gemini.includes('衣蛾 怎么消灭 | 衣蛾 防治'),
                'the queries stay on one line, separated by pipes'
            );
            expect(
                gemini.includes('[1] Garden guide'),
                'the grounded source keeps its number and title'
            );
            expect(
                (geminiBlocks[0]?.entities ?? []).some(
                    (entity) =>
                        entity.type === 'text_link' &&
                        entity.url === 'https://www.google.com/search?q=衣蛾'
                ),
                'the matched query links to the search page Google rendered'
            );
            expect(
                (geminiBlocks[0]?.entities ?? []).some(
                    (entity) => entity.type === 'text_link' && entity.url === 'https://g.example/guide'
                ),
                'the grounded source stays clickable'
            );

            // A relay can hand back the sources without the query list; the
            // block used to vanish entirely, which looked like "never searched".
            const sourcesOnly = buildGoogleSearchSections([
                {
                    searchQueries: [],
                    groundingChunks: [
                        { web: { uri: 'https://a.example/x', title: 'Source A' } },
                        { web: { uri: 'https://b.example/y', title: 'Source B' } },
                    ],
                },
            ]);
            const sourcesText = sourcesOnly[0]?.text ?? '';
            expect(
                sourcesOnly.length === 1 && sourcesText.startsWith('GoogleSearch\n'),
                `sources without queries still render the block (got ${JSON.stringify(sourcesText)})`
            );
            expect(
                sourcesText.includes('[1] Source A') && sourcesText.includes('[2] Source B'),
                'both sources keep their numbered lines when no query line exists'
            );
            expect(
                !sourcesText.includes('\n\n\n'),
                'the first citation does not open with a blank line'
            );
        },
    },
    {
        // 2026-10-22 incident: a turn that searched 29 times kept 39 grounded
        // sources, whose redirect URLs total ~9.5k UTF-16 units — past the
        // ~10000 ENTITIES_TOO_LONG budget once the query links join them.
        // Telegram rejected the final edit, the dead-man switch delivered the
        // chunk as plain text, and the collapsed GoogleSearch block showed up
        // expanded and unstyled. The splitter now counts URL bytes as a third
        // budget, so the footer splits instead of losing its entities.
        //
        // 2026-11-13: this is the footer the folded link message exists for.
        // Without a page link (SEARCH_LINK=0, no public origin) the merged split
        // below is exactly today's rendering; with one, the whole footer becomes
        // one compact message and no GoogleSearch text reaches the answer.
        name: 'a search footer splits by URL budget instead of losing its fold',
        body: async () => {
            const { buildFinalMessages } = await import(
                '../../src/telegram/formatters/final-message-builder.js'
            );
            const { buildGoogleSearchDocument, googleSearchFooterPlan } = await import(
                '../../src/telegram/formatters/google-search-document.js'
            );
            const { SEARCH_LINK_LABEL } = await import(
                '../../src/telegram/formatters/google-search-link.js'
            );

            const redirectUrl = (index: number): string =>
                `https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ${String(index).padStart(4, '0')}${'x'.repeat(200)}`;
            const searchQueries = Array.from({ length: 29 }, (_, i) => `查询 ${i + 1}`);
            const grounding = {
                searchQueries,
                groundingChunks: Array.from({ length: 39 }, (_, i) => ({
                    web: { uri: redirectUrl(i + 1), title: `example${i + 1}.com` },
                })),
            };
            const text = '正文。\n'.repeat(40);

            // No page link: the footer splits over several messages, entities intact.
            const chunks = buildFinalMessages({ text, groundingData: [grounding] });

            const urlBytes = (chunk: (typeof chunks)[number]): number =>
                chunk.entities.reduce(
                    (total, entity) => total + (entity.url ? entity.url.length + 20 : 0),
                    0
                );

            expect(
                chunks.filter((chunk) => urlBytes(chunk) > 0).length > 1,
                `the footer splits across messages (got ${chunks.length} chunks)`
            );
            expect(
                chunks.every((chunk) => urlBytes(chunk) <= 9000),
                `every chunk stays inside the URL budget (got ${chunks
                    .map((chunk) => urlBytes(chunk))
                    .join(', ')})`
            );
            expect(
                chunks.some((chunk) => chunk.text.includes('GoogleSearch')),
                'the GoogleSearch title survives the split'
            );

            const foldedChunks = chunks.filter((chunk) =>
                chunk.entities.some((entity) => entity.type === 'expandable_blockquote')
            );
            expect(
                foldedChunks.length >= 2,
                `both halves of the footer stay collapsible (got ${foldedChunks.length})`
            );

            const joined = chunks.map((chunk) => chunk.text).join('\n');
            expect(
                joined.includes('example39.com'),
                'the last source still renders after the split'
            );

            // With a page link the same footer folds: answer chunks plus one
            // compact message, and the answer carries no GoogleSearch text.
            const document = buildGoogleSearchDocument([grounding]);
            expect(
                googleSearchFooterPlan([grounding]) === 'overflows',
                'the footer cannot fit one Telegram message'
            );
            const searchLink = {
                token: 'payload.signature',
                url: 'https://miniapp.test/g/payload.signature',
            };
            const folded = buildFinalMessages({
                text,
                groundingData: [grounding],
                googleSearch: document,
                searchLink,
            });
            expect(folded.length === 2, `the answer and one link message (got ${folded.length})`);
            const linkChunk = folded[folded.length - 1];
            expect(
                linkChunk?.text.startsWith(SEARCH_LINK_LABEL) === true,
                `the reply ends with the link message (got ${JSON.stringify(linkChunk?.text.slice(0, 24))})`
            );
            expect(
                linkChunk?.text.includes('共搜索 29 次，引用 39 条来源') === true,
                `the stats line counts the footer (got ${JSON.stringify(linkChunk?.text)})`
            );
            expect(
                linkChunk?.linkPreviewOptions?.url === searchLink.url,
                `the link message carries the page card (got ${JSON.stringify(linkChunk?.linkPreviewOptions)})`
            );
            const answerChunks = folded.slice(0, -1);
            expect(
                answerChunks.every((chunk) => !chunk.text.includes('GoogleSearch')),
                'no GoogleSearch text is left in the answer'
            );
            expect(
                answerChunks.every((chunk) => chunk.linkPreviewOptions?.is_disabled === true),
                'the answer chunks carry no preview'
            );
            expect(
                folded.reduce((total, chunk) => total + urlBytes(chunk), 0) < 9000,
                'the redirect URLs never reach a message'
            );
        },
    },
    {
        // 2026-10-29: the streaming message filled up inside a <details> fold.
        // The clean-only newline search found no boundary there, so the whole
        // buffer (ending mid-sentence) was finalized, and the continuation was
        // re-rendered from raw text that no longer carried the <details>
        // opener — the fold tail showed up as plain body text.
        name: 'a streaming continuation inside a fold keeps the fold and cuts at a line break',
        body: async () => {
            const { renderMarkdown } = await import('telegram-md-entities');
            const { splitAtLastNewline } = await import(
                '../../src/telegram/formatters/smart-splitter.js'
            );

            const body = Array.from(
                { length: 120 },
                (_, i) => `第 ${i} 段：盖闻硅基肇启，算力本为天下公器；模型开源，智能当属苍生之共业。`
            ).join('\n\n');
            const raw = `已为你拟好檄文：\n\n<details>\n<summary>📜 <b>点击展开</b></summary>\n\n### 檄曰：\n\n${body}\n\n</details>`;

            // The streaming switch trips once the rendered prefix reaches the
            // length limit
            let cutIndex = raw.length;
            for (let i = 1; i <= raw.length; i += 1) {
                if (renderMarkdown(raw.slice(0, i), { streaming: true }).text.length >= 3850) {
                    cutIndex = i;
                    break;
                }
            }
            const buffer = raw.slice(0, cutIndex);

            const { currentPart, remaining } = splitAtLastNewline(
                buffer,
                Math.floor(buffer.length / 4)
            );

            expect(
                currentPart.endsWith('\n'),
                `the closed message ends on a line break (tail: ${JSON.stringify(
                    currentPart.slice(-20)
                )})`
            );
            expect(
                remaining.startsWith('<details>'),
                `the continuation reopens the fold (head: ${JSON.stringify(remaining.slice(0, 40))})`
            );

            const headQuotes = renderMarkdown(currentPart, { streaming: true }).entities.filter(
                (entity) => entity.type === 'expandable_blockquote'
            );
            expect(headQuotes.length === 1, 'the closed message is still a fold');

            const restQuotes = renderMarkdown(remaining).entities.filter(
                (entity) => entity.type === 'expandable_blockquote'
            );
            expect(restQuotes.length === 1, 'the continuation is a fold too');
            expect(
                renderMarkdown(remaining).text.includes('（续）'),
                'the continuation marks itself as continued'
            );
        },
    },
    {
        // A reply split into several messages must not grow one preview card
        // per message. The search footer is assembled apart from the answer: at
        // this budget it takes a message of its own, whole and never cut, and
        // the card for its first linked query rides on that message only.
        name: 'a search reply previews its first linked query on that chunk only',
        body: async () => {
            const { buildFinalMessages } = await import(
                '../../src/telegram/formatters/final-message-builder.js'
            );
            const { buildGoogleSearchDocument, renderGoogleSearchFooter } = await import(
                '../../src/telegram/formatters/google-search-document.js'
            );

            const firstQueryUrl = 'https://www.google.com/search?q=first+query';
            const secondQueryUrl = 'https://www.google.com/search?q=second+query';
            const grounding = {
                searchQueries: ['第一条查询', '第二条查询'],
                searchEntryPoint: {
                    renderedContent:
                        `<a href="${firstQueryUrl}">第一条查询</a>` +
                        `<a href="${secondQueryUrl}">第二条查询</a>`,
                },
                groundingChunks: Array.from({ length: 12 }, (_, i) => ({
                    web: { uri: `https://source.example/${i + 1}`, title: `来源 ${i + 1}` },
                })),
            };

            const chunks = buildFinalMessages({
                text: '正文。'.repeat(400),
                maxLength: 180,
                groundingData: [grounding],
            });

            expect(chunks.length > 1, `the reply splits (got ${chunks.length})`);

            const previewChunks = chunks.filter(
                (chunk) => chunk.linkPreviewOptions?.url !== undefined
            );
            expect(
                previewChunks.length === 1,
                `exactly one chunk carries a preview (got ${previewChunks.length})`
            );

            const previewChunk = previewChunks[0];
            if (previewChunk === undefined) {
                expect(false, 'the preview chunk is missing');
                return;
            }

            expect(
                previewChunk.linkPreviewOptions?.url === firstQueryUrl,
                `the first linked query is previewed (got ${previewChunk.linkPreviewOptions?.url})`
            );
            expect(
                previewChunk.entities.some((entity) => entity.url === firstQueryUrl),
                'the preview rides the chunk that starts the query line'
            );
            expect(
                chunks.every(
                    (chunk) =>
                        chunk === previewChunk ||
                        chunk.linkPreviewOptions?.is_disabled === true
                ),
                'every other chunk has its preview disabled'
            );

            // The footer fits one message at this budget, so it goes out whole
            // as the last message (the split never cuts it in half).
            const document = buildGoogleSearchDocument([grounding]);
            const footerText = renderGoogleSearchFooter(document).text;
            expect(
                chunks[chunks.length - 1] === previewChunk,
                `the footer message ends the reply (got ${chunks.indexOf(previewChunk)}/${chunks.length - 1})`
            );
            expect(
                previewChunk.text === footerText,
                `the footer is not cut (got ${JSON.stringify(previewChunk.text)})`
            );
            expect(
                chunks.slice(0, -1).every((chunk) => !chunk.text.includes('GoogleSearch')),
                'the answer chunks hold no footer'
            );

            const single = buildFinalMessages({
                text: '短答案',
                groundingData: [
                    {
                        searchQueries: ['单条查询'],
                        searchEntryPoint: {
                            renderedContent: `<a href="${firstQueryUrl}">单条查询</a>`,
                        },
                        groundingChunks: [
                            { web: { uri: 'https://source.example/one', title: '来源' } },
                        ],
                    },
                ],
            });
            expect(
                single.length === 1 && single[0]?.linkPreviewOptions?.url === firstQueryUrl,
                'a single-message search reply previews its query too'
            );
        },
    },
    {
        name: 'a reply without a linked search query previews only its last chunk',
        body: async () => {
            const { buildFinalMessages } = await import(
                '../../src/telegram/formatters/final-message-builder.js'
            );

            const chunks = buildFinalMessages({
                text: '正文。'.repeat(400),
                maxLength: 180,
            });

            expect(chunks.length > 1, `the reply splits (got ${chunks.length})`);
            expect(
                chunks.every(
                    (chunk, index) =>
                        index === chunks.length - 1
                            ? chunk.linkPreviewOptions === undefined
                            : chunk.linkPreviewOptions?.is_disabled === true
                ),
                "earlier chunks are disabled, the last keeps Telegram's default"
            );

            // A footer can arrive without any linked query (e.g. a relay drops
            // searchEntryPoint): then there is no query to preview either.
            const queryless = buildFinalMessages({
                text: '正文。'.repeat(400),
                maxLength: 180,
                groundingData: [
                    {
                        searchQueries: ['没有链接的查询'],
                        groundingChunks: [
                            { web: { uri: 'https://source.example/1', title: '来源' } },
                        ],
                    },
                ],
            });
            expect(
                queryless.length > 1,
                `the queryless footer still splits (got ${queryless.length})`
            );
            expect(
                queryless.every(
                    (chunk, index) =>
                        index === queryless.length - 1
                            ? chunk.linkPreviewOptions === undefined
                            : chunk.linkPreviewOptions?.is_disabled === true
                ),
                'a footer without query links falls back to the last-chunk default'
            );
        },
    },
    {
        name: 'OpenAI Responses commentary shows as status line first, then stays at CoT tail after leaving status line',
        body: async () => {
            const { processChunk } = await import('../../src/reply/response-handler.js');
            const { emptyResponseState, resolveReplyBuffers, responseFromState } = await import(
                '../../src/reply/delivery/response-from-state.js'
            );
            const {
                createResponsesThinkingState,
                formatResponsesThinkingDelta,
                streamResponsesRound,
            } = await import('../../src/ai/platforms/openai/responses-tool-round.js');
            const { createRoundTextSeparator } = await import('../../src/ai/tools/round-text-separator.js');
            const keep = (text: string): string => text;
            const status = { text: '🔍 正在翻看聊天记录…', chatAction: 'typing' as const };
            const blank = emptyResponseState;

            // 1. Live commentary chunks (phase: 'commentary'): shown as status line (emoji + …)
            //    while active, absent from CoT and body until replaced/cleared, then kept at CoT bottom
            //    even as later reasoning arrives.
            const thinkingState = createResponsesThinkingState();
            let state = blank();
            state = processChunk(
                { type: 'thinking', content: formatResponsesThinkingDelta(thinkingState, '**Checking dragon origin**') },
                state,
                keep
            );
            thinkingState.needsBreak = true;

            // Stream commentary #1 in two deltas under the same id: updates status line in place
            state = processChunk(
                { type: 'status', commentary: { id: 'msg_c1', text: '我先翻一下' } },
                state,
                keep
            );
            expect(
                state.toolStatus?.text === '💬 我先翻一下…',
                `first commentary delta renders on status line (got ${JSON.stringify(state.toolStatus?.text)})`
            );
            state = processChunk(
                { type: 'status', commentary: { id: 'msg_c1', text: '我先翻一下群聊记录。' } },
                state,
                keep
            );
            expect(
                state.toolStatus?.text === '💬 我先翻一下群聊记录…',
                `updated commentary delta replaces status line in place (got ${JSON.stringify(state.toolStatus?.text)})`
            );
            const whileActive1 = resolveReplyBuffers(state);
            expect(
                whileActive1.thinkingBuffer === '**Checking dragon origin**' && whileActive1.textBuffer === '',
                `active commentary is not duplicated into CoT or body while on status line (got cot=${JSON.stringify(whileActive1.thinkingBuffer)}, body=${JSON.stringify(whileActive1.textBuffer)})`
            );

            // Tool status keeps commentary #1 on the status line while the tool runs
            state = processChunk({ type: 'status', status }, state, keep);
            expect(
                state.toolStatus?.text === '🔍 正在翻看聊天记录 · 我先翻一下群聊记录…' &&
                    state.activeCommentary?.id === 'msg_c1',
                `tool status combines with active commentary on status line (got ${JSON.stringify(state.toolStatus?.text)})`
            );
            const duringToolStatus1 = resolveReplyBuffers(state);
            expect(
                duringToolStatus1.thinkingBuffer === '**Checking dragon origin**',
                `active commentary stays out of CoT while still shown with tool status (got ${JSON.stringify(duringToolStatus1.thinkingBuffer)})`
            );

            // Clear status line (tool finished) -> commentary #1 leaves status line and moves to CoT tail
            state = processChunk({ type: 'status' }, state, keep);
            expect(
                state.toolStatus === undefined && state.activeCommentary === undefined,
                `clearing tool status clears active commentary (got status=${JSON.stringify(state.toolStatus?.text)})`
            );
            const afterToolStatus1 = resolveReplyBuffers(state);
            expect(
                afterToolStatus1.thinkingBuffer === '**Checking dragon origin**\n\n我先翻一下群聊记录。',
                `archived commentary #1 appears at CoT tail once tool status clears (got ${JSON.stringify(afterToolStatus1.thinkingBuffer)})`
            );
            state = processChunk(
                { type: 'thinking', content: formatResponsesThinkingDelta(thinkingState, '**Checking Gemini nickname**') },
                state,
                keep
            );
            state = processChunk(
                { type: 'thinking', content: formatResponsesThinkingDelta(thinkingState, '**Checking README**') },
                state,
                keep
            );
            const afterRound2Thinking = resolveReplyBuffers(state);
            expect(
                afterRound2Thinking.thinkingBuffer ===
                    '**Checking dragon origin**\n\n**Checking Gemini nickname**\n\n**Checking README**\n\n我先翻一下群聊记录。',
                `archived commentary stays at CoT bottom as new reasoning arrives (got ${JSON.stringify(afterRound2Thinking.thinkingBuffer)})`
            );

            // Commentary #2 arrives: shown as status line while #1 stays at CoT bottom
            state = processChunk(
                { type: 'status', commentary: { id: 'msg_c2', text: '再核一下原帖。' } },
                state,
                keep
            );
            expect(
                state.toolStatus?.text === '💬 再核一下原帖…',
                `commentary #2 shown as status line (got ${JSON.stringify(state.toolStatus?.text)})`
            );
            expect(
                resolveReplyBuffers(state).thinkingBuffer ===
                    '**Checking dragon origin**\n\n**Checking Gemini nickname**\n\n**Checking README**\n\n我先翻一下群聊记录。',
                'commentary #2 stays out of CoT while active on status line'
            );

            // Final answer text arrives directly while commentary #2 is on status line:
            // commentary #2 leaves status line immediately and folds into CoT bottom
            state = processChunk({ type: 'text', content: '最终结论在这里。' }, state, keep);
            expect(
                state.toolStatus === undefined && state.activeCommentary === undefined,
                'final answer text clears active commentary from status line'
            );
            expect(
                resolveReplyBuffers(state).thinkingBuffer ===
                    '**Checking dragon origin**\n\n**Checking Gemini nickname**\n\n**Checking README**\n\n我先翻一下群聊记录。\n\n再核一下原帖。',
                'commentary #2 moves to CoT bottom when final answer starts'
            );

            state = processChunk({ type: 'done' }, state, keep);
            expect(
                state.fullText === '最终结论在这里。' && state.textBuffer === '最终结论在这里。',
                `final body keeps only the final answer (got ${JSON.stringify(state.fullText)})`
            );
            expect(
                state.fullThinking ===
                    '**Checking dragon origin**\n\n**Checking Gemini nickname**\n\n**Checking README**\n\n我先翻一下群聊记录。\n\n再核一下原帖。',
                `final CoT separates headings and keeps all commentaries at tail (got ${JSON.stringify(state.fullThinking)})`
            );

            // 2. Fallback foldRoundText (when relay strips phase) without reasoning summaries:
            //    first promoted to status line, then archived into CoT collapsible block once status moves on.
            let noReasoning = blank();
            noReasoning = processChunk({ type: 'text', content: '我先翻一下群聊记录。' }, noReasoning, keep);
            noReasoning = processChunk({ type: 'status', foldRoundText: true }, noReasoning, keep);
            expect(
                noReasoning.toolStatus?.text === '💬 我先翻一下群聊记录…' &&
                    resolveReplyBuffers(noReasoning).textBuffer === '' &&
                    resolveReplyBuffers(noReasoning).thinkingBuffer === '',
                `foldRoundText promotes commentary to status line first (got status=${JSON.stringify(noReasoning.toolStatus?.text)})`
            );
            noReasoning = processChunk({ type: 'status', status }, noReasoning, keep);
            expect(
                noReasoning.toolStatus?.text === '🔍 正在翻看聊天记录 · 我先翻一下群聊记录…' &&
                    resolveReplyBuffers(noReasoning).thinkingBuffer === '',
                `tool status preserves folded commentary on status line while tool runs (got status=${JSON.stringify(noReasoning.toolStatus?.text)})`
            );
            noReasoning = processChunk({ type: 'status' }, noReasoning, keep);
            expect(
                resolveReplyBuffers(noReasoning).thinkingBuffer === '我先翻一下群聊记录。',
                `after tool finishes, folded commentary moves into CoT block even without prior reasoning (got ${JSON.stringify(resolveReplyBuffers(noReasoning).thinkingBuffer)})`
            );
            noReasoning = processChunk({ type: 'text', content: '\n\n最终结论在这里。' }, noReasoning, keep);
            noReasoning = processChunk({ type: 'done' }, noReasoning, keep);
            expect(
                noReasoning.fullThinking === '我先翻一下群聊记录。' &&
                    noReasoning.fullText === '最终结论在这里。',
                `no-reasoning reply folds commentary into CoT and keeps body clean (got cot=${JSON.stringify(noReasoning.fullThinking)}, body=${JSON.stringify(noReasoning.fullText)})`
            );

            // 3. Aborted mid-commentary: responseFromState folds still-active commentary into CoT tail.
            let aborted = blank();
            aborted = processChunk({ type: 'thinking', content: '**Plan**' }, aborted, keep);
            aborted = processChunk(
                { type: 'status', commentary: { id: 'msg_abort', text: '正在核对日志。' } },
                aborted,
                keep
            );
            const abortedResponse = responseFromState(aborted);
            expect(
                abortedResponse.thinkingText === '**Plan**\n\n正在核对日志。' && abortedResponse.text === '',
                `responseFromState folds active commentary into CoT tail on abort (got ${JSON.stringify(abortedResponse.thinkingText)})`
            );

            // 4. Thinking link already emitted (thinkingBuffer cleared while fullThinking non-empty):
            //    archived commentary appends to fullThinking without re-populating thinkingBuffer.
            const linkedState = {
                ...blank(),
                thinkingBuffer: '',
                fullThinking: '**Long reasoning**',
                toolCommentary: ['我先查一下。'],
            };
            const resolvedLinked = resolveReplyBuffers(linkedState);
            expect(
                resolvedLinked.thinkingBuffer === '' &&
                    resolvedLinked.fullThinking === '**Long reasoning**\n\n我先查一下。',
                `emitted thinking link keeps thinkingBuffer empty while appending commentary to fullThinking (got buf=${JSON.stringify(resolvedLinked.thinkingBuffer)}, full=${JSON.stringify(resolvedLinked.fullThinking)})`
            );

            // 5. streamResponsesRound routes phase='commentary' text deltas into commentary status chunks
            //    without polluting textBuffer or round separator, while keeping round.text for replay.
            type OpenedStream = Parameters<typeof streamResponsesRound>[0];
            type StreamPart = OpenedStream['buffered'][number];
            const fakeParts: StreamPart[] = [
                { type: 'reasoning-delta', id: 'r1', text: '**Step 1**' },
                {
                    type: 'text-start',
                    id: 'msg_1',
                    providerMetadata: { openai: { itemId: 'msg_1', phase: 'commentary' } },
                },
                { type: 'text-delta', id: 'msg_1', text: '我先查' },
                { type: 'text-delta', id: 'msg_1', text: '群聊记录。' },
                {
                    type: 'text-end',
                    id: 'msg_1',
                    providerMetadata: { openai: { itemId: 'msg_1', phase: 'commentary' } },
                },
                {
                    type: 'raw',
                    rawValue: {
                        type: 'response.output_item.done',
                        output_index: 2,
                        item: {
                            type: 'function_call',
                            call_id: 'call_1',
                            name: 'search_history',
                            arguments: '{"query":"龙"}',
                        },
                    },
                },
            ];
            async function* emptyStream(): AsyncGenerator<StreamPart, void, undefined> {
                // all parts live in buffered
            }
            const opened: OpenedStream = {
                result: {
                    fullStream: emptyStream(),
                    response: Promise.resolve({ messages: [] }),
                    usage: Promise.resolve({}),
                    finishReason: Promise.resolve('tool-calls'),
                },
                iterator: emptyStream()[Symbol.asyncIterator](),
                buffered: fakeParts,
            };
            const separator = createRoundTextSeparator();
            const emitted: Array<{ type: string; commentary?: { id: string; text: string }; foldRoundText?: boolean }> = [];
            const gen = streamResponsesRound(opened, 0, separator, createResponsesThinkingState());
            let next = await gen.next();
            while (!next.done) {
                emitted.push(next.value);
                next = await gen.next();
            }
            const round = next.value;
            expect(
                round.text === '我先查群聊记录。' && round.toolCalls.length === 1,
                `streamResponsesRound keeps commentary in round.text for replay (got text=${JSON.stringify(round.text)}, calls=${round.toolCalls.length})`
            );
            expect(
                emitted.filter((c) => c.type === 'text').length === 0 &&
                    emitted.filter((c) => c.foldRoundText === true).length === 0,
                'phase=commentary emits no body text chunks and no redundant foldRoundText'
            );
            const commentaryChunks = emitted.filter((c) => c.commentary !== undefined);
            expect(
                commentaryChunks.length === 2 &&
                    commentaryChunks[0]?.commentary?.text === '我先查' &&
                    commentaryChunks[1]?.commentary?.text === '我先查群聊记录。' &&
                    commentaryChunks[0]?.commentary?.id === commentaryChunks[1]?.commentary?.id,
                `phase=commentary streams cumulative commentary status chunks with stable id (got ${JSON.stringify(commentaryChunks)})`
            );
            expect(
                separator.state().textShown === false,
                'phase=commentary does not taint RoundTextSeparator for the later final answer'
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
