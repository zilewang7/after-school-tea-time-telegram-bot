import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import type { ModelCapabilities } from '../../src/ai/types.js';

delete process.env.LUOXU_PREVIEW_URL;

const db = await setupOfflineDb();
const { Message, putCachedMedia } = db;
const { buildContext } = await import('../../src/reply/context-builder.js');
const { transformToGemini } = await import('../../src/ai/message-transformer.js');
const { inlineDocumentParts } = await import('../../src/ai/document-inline.js');
const { stripNonImageMedia } = await import('../../src/ai/platforms/gemini/gemini-media-fallback.js');

const VISION_ONLY: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: false,
    supportsMediaInput: false,
};
const ALL_MODAL: ModelCapabilities = { ...VISION_ONLY, supportsMediaInput: true };

const MINIMAL_PDF = Buffer.from(
    '%PDF-1.4\n' +
        '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
        '2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n' +
        '4 0 obj<</Length 44>>stream\nBT /F1 12 Tf 10 100 Td (Hello K-On PDF!) Tj ET\nendstream\nendobj\n' +
        '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n' +
        'xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000054 00000 n \n0000000105 00000 n \n0000000211 00000 n \n0000000304 00000 n \n' +
        'trailer<</Size 6/Root 1 0 R>>\nstartxref\n372\n%%EOF\n'
);

const seedFileMessage = async (
    bytes: Buffer,
    mime: string,
    hint: string
) => {
    const messageId = takeMessageId();
    const fileUniqueId = `doc-inline-${messageId}`;
    await putCachedMedia({
        fileUniqueId,
        data: bytes,
        sizeBytes: bytes.length,
        durationSeconds: null,
        mime,
        kind: 'document',
    });
    return Message.create({
        chatId: OFFLINE_CHAT_ID,
        messageId,
        fromBotSelf: false,
        userId: 42,
        date: new Date(messageId * 1000),
        userName: 'tester',
        text: '',
        quoteText: null,
        file: null,
        fileMime: mime,
        fileUniqueId,
        replyToId: null,
        chatCommand: null,
        modelParts: null,
        mediaHint: hint,
        forwardOrigin: null,
        forwardFromId: null,
        viaBot: null,
        ocrText: null,
    });
};

const results: CaseResult[] = [];

results.push(
    await runCase('markdown document is inlined as text for Gemini and non-media models', async () => {
        const md = '# 实操指南\n带长辈跑步进入 Agent 时代';
        const row = await seedFileMessage(
            Buffer.from(md, 'utf8'),
            'text/markdown',
            'a file: guide.md, text/markdown'
        );

        for (const caps of [ALL_MODAL, VISION_ONLY]) {
            const built = await buildContext(row, {
                capabilities: caps,
                dryRun: true,
            });
            const allParts = built.messages.flatMap((m) => m.content);
            const texts = allParts.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n');
            expect(texts.includes('<file_content mime="text/markdown">'), 'wrapped with file_content tag');
            expect(texts.includes('带长辈跑步进入 Agent 时代'), 'body decoded as UTF-8 text');
            expect(!texts.includes('not visible to you'), 'header does not mark file invisible');
            expect(allParts.every((p) => p.type !== 'media'), 'no binary media part left');

            const geminiContents = transformToGemini(built.messages);
            const hasInlineData = geminiContents.some((c) => c.parts.some((p) => p.inlineData !== undefined));
            expect(!hasInlineData, 'Gemini wire format carries no inlineData for markdown');
        }
    })
);

results.push(
    await runCase('PDF document extracts text and inlines for Gemini and non-media models', async () => {
        const row = await seedFileMessage(
            MINIMAL_PDF,
            'application/pdf',
            'a file: demo.pdf, application/pdf'
        );

        for (const caps of [ALL_MODAL, VISION_ONLY]) {
            const built = await buildContext(row, {
                capabilities: caps,
                dryRun: true,
            });
            const allParts = built.messages.flatMap((m) => m.content);
            const texts = allParts.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n');
            expect(texts.includes('<file_content mime="application/pdf" pages="1">'), 'PDF wrapper with page count');
            expect(texts.includes('Hello K-On PDF!'), 'extracted PDF text present');
            expect(!texts.includes('not visible to you'), 'header marks PDF visible');
            expect(allParts.every((p) => p.type !== 'media'), 'PDF no longer sent as binary media');
        }
    })
);

results.push(
    await runCase('corrupt PDF and binary-with-text-mime fall back safely without throwing', async () => {
        const parts = await inlineDocumentParts([
            {
                type: 'media',
                mimeType: 'application/pdf',
                mediaData: Buffer.from('not a real pdf').toString('base64'),
            },
            {
                type: 'media',
                mimeType: 'text/plain',
                mediaData: Buffer.from([0x61, 0x00, 0x62]).toString('base64'),
            },
        ]);
        expect(parts.length === 2, 'both parts preserved');
        expect(parts[0]?.type === 'media' && parts[0].mimeType === 'application/pdf', 'corrupt PDF stays media');
        expect(parts[1]?.type === 'media' && parts[1].mimeType === 'text/plain', 'NUL-containing bytes stay media');
    })
);

results.push(
    await runCase('oversized text document is truncated with a notice', async () => {
        const big = 'A'.repeat(90_000);
        const parts = await inlineDocumentParts([
            {
                type: 'media',
                mimeType: 'text/plain; charset=utf-8',
                mediaData: Buffer.from(big, 'utf8').toString('base64'),
            },
        ]);
        const text = parts[0]?.type === 'text' ? parts[0].text ?? '' : '';
        expect(text.includes('<file_content mime="text/plain">'), 'charset stripped in normalized mime');
        expect(text.includes('[... truncated, showing first 80000 of 90000 chars]'), 'truncation notice appended');
    })
);

results.push(
    await runCase('stripNonImageMedia replaces rejected non-image media with dropped note and keeps images', async () => {
        const stripped = stripNonImageMedia([
            {
                role: 'user',
                parts: [
                    { text: '#1 user' },
                    { inlineData: { mimeType: 'image/png', data: 'aW1n' } },
                    { inlineData: { mimeType: 'application/pdf', data: 'cGRm' } },
                ],
            },
        ]);
        const outParts = stripped[0]?.parts ?? [];
        expect(outParts.length === 3, 'part count preserved');
        expect(outParts[1]?.inlineData?.mimeType === 'image/png', 'image kept');
        expect(
            typeof outParts[2]?.text === 'string' && outParts[2].text.includes('application/pdf'),
            'non-image replaced with dropped part note'
        );
    })
);

reportResults(results);
