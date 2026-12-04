/**
 * Offline cases for context rendering: `/chat` summons, reply-medium annotations,
 * via-bot headers, user roster, runtime block placement, wire-format stripping,
 * OCR fallback, reply-tree root identity, and in-flight reply notes.
 *
 * Run: pnpm test:offline context-rendering
 */
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
    type OfflineDb,
} from './harness.mts';
import {
    seedChatCommand as seedChatCommandWithDb,
    seedMessage as seedMessageWithDb,
    type SeedChatCommandOptions,
    type SeedMessageOptions,
} from './support/seed-message.mts';

process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';

const db: OfflineDb = await setupOfflineDb();
const { Message } = db;

const seedMessage = (options?: SeedMessageOptions): Promise<number> => seedMessageWithDb(db, options);
const seedChatCommand = (options: SeedChatCommandOptions): Promise<number> =>
    seedChatCommandWithDb(db, options);

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        // The point of the rendering: a summon that carries no words of its own
        // must never reach the model as an empty user turn it has to guess at.
        name: 'a /chat summon renders as what the user did, never as a blank message',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');

            const contextOf = async (messageId: number) => {
                const row = await Message.findOne({
                    where: { chatId: OFFLINE_CHAT_ID, messageId },
                });
                if (!row) throw new Error(`seeded message ${messageId} not found`);
                const { messages: turns } = await buildContext(row);
                const textOfTurn = (turn: (typeof turns)[number]): string =>
                    turn.content.map((part) => part.text ?? '').join('\n');
                return {
                    whole: turns.map(textOfTurn).join('\n'),
                    /** Just the trigger's own turn, minus the runtime block riding it */
                    last: textOfTurn(turns[turns.length - 1]!).replace(/\n*\[system\] 运行时信息[\s\S]*$/, ''),
                };
            };

            // The target starts the context (#1): "after #1" would describe the
            // whole context, so a wordless summon is just a summon
            const root = await seedMessage({ text: 'the starting point', userName: 'Kuro' });
            const bystander = await seedMessage({ text: 'a bystander line', userName: 'Enren' });
            const atRoot = await seedChatCommand({
                target: root,
                links: [bystander],
                userName: 'Kuro',
            });
            const atRootContext = await contextOf(atRoot);
            expect(
                atRootContext.last.includes('[summons you to reply based on the current context]'),
                `a summon on #1 says just that (got ${JSON.stringify(atRootContext.last)})`
            );
            expect(!atRootContext.last.includes('[replying to'), 'and is not rendered as a reply');
            expect(
                !atRootContext.whole.includes(': \n<<EOF'),
                'no message in the context trails off after an empty colon'
            );
            expect(
                atRootContext.whole.includes('a bystander line'),
                'the pulled-in bystander is in the context'
            );

            // The target sits mid-context: #N tells the model which stretch of
            // the context the user pulled in by hand
            await seedMessage({
                replyToId: root,
                text: 'the answer',
                userName: 'K-ON',
                fromBotSelf: true,
            });
            const answer = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, replyToId: root, fromBotSelf: true },
            });
            if (!answer) throw new Error('seeded bot answer not found');
            const later = await seedMessage({ text: 'later chatter', userName: 'Enren' });
            const midChain = await seedChatCommand({
                target: answer.messageId,
                links: [later],
                userName: 'Kuro',
            });
            const midContext = await contextOf(midChain);
            expect(
                /\[added the messages after #\d+ to the context, and summons you to reply\]/.test(
                    midContext.last
                ),
                `a summon mid-chain points at its target (got ${JSON.stringify(midContext.last)})`
            );
            expect(!midContext.last.includes('[replying to'), 'still never rendered as a reply');

            // With words of its own, a summon on #1 is an ordinary message
            const withWords = await seedChatCommand({
                target: root,
                links: [bystander],
                text: 'what are they talking about',
                userName: 'Kuro',
            });
            const withWordsContext = await contextOf(withWords);
            expect(
                withWordsContext.last.includes('Kuro: what are they talking about'),
                `it reads like any other message (got ${JSON.stringify(withWordsContext.last)})`
            );
            expect(
                !withWordsContext.last.includes('['),
                'and carries no annotation it does not need'
            );
        },
    },
    {
        // A user message is one Telegram message, so its caption belongs to the
        // photo and the reply still answers the picture. Our own replies are two
        // messages (words + attachment), so naming the sticker there hides the
        // words the user actually replied to.
        name: 'a reply names what it answers: the medium or the words',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');
            const contextOf = async (messageId: number, exclude?: number[]): Promise<string> => {
                const row = await Message.findOne({
                    where: { chatId: OFFLINE_CHAT_ID, messageId },
                });
                if (!row) throw new Error(`seeded message ${messageId} not found`);
                const { messages: turns } = await buildContext(
                    row,
                    exclude ? { excludeMessageIds: exclude } : undefined
                );
                return turns
                    .map((turn) => turn.content.map((part) => part.text ?? '').join('\n'))
                    .join('\n');
            };

            const sticker = await seedMessage({
                text: null,
                userName: 'Enren',
                mediaHint: 'a sticker image',
            });
            const replyToSticker = await seedMessage({
                replyToId: sticker,
                text: '这是什么',
                userName: 'Kuro',
            });
            const userText = await contextOf(replyToSticker);
            expect(
                /\[replying to #\d+ Enren \(a sticker\)\](?=[:\n ])/.test(userText),
                `the reply annotation names the sticker (got ${JSON.stringify(userText.slice(0, 220))})`
            );

            const botSticker = await seedMessage({
                text: null,
                fromBotSelf: true,
                userId: 7777,
                userName: 'K-ON',
                mediaHint: 'sticker',
            });
            const replyToBotSticker = await seedMessage({
                replyToId: botSticker,
                text: '哈哈',
                userName: 'Kuro',
            });
            const botText = await contextOf(replyToBotSticker);
            expect(
                /\[replying to your reply #\d+ \(a sticker\)\](?=[:\n ])/.test(botText),
                `the bot's own bare sticker is named too (got ${JSON.stringify(botText.slice(0, 220))})`
            );

            // A bot reply carrying both words and a sticker: the user answered
            // the words, so the sticker must not be named
            const botStickerWithWords = await seedMessage({
                text: '这是我随手配的贴纸',
                fromBotSelf: true,
                userId: 7777,
                userName: 'K-ON',
                mediaHint: 'sticker',
            });
            const replyToBotWords = await seedMessage({
                replyToId: botStickerWithWords,
                text: '哈哈',
                userName: 'Kuro',
            });
            const botWordsText = await contextOf(replyToBotWords);
            expect(
                /\[replying to your reply #\d+\](?=[:\n ])/.test(botWordsText),
                `a reply to our words carries no medium (got ${JSON.stringify(botWordsText.slice(0, 220))})`
            );
            expect(
                !botWordsText.includes('(a sticker)'),
                'and never calls that reply a sticker'
            );

            // Pictures and files are named the same way
            const picture = await seedMessage({
                text: null,
                userName: 'Enren',
                mediaHint: 'a picture',
            });
            const replyToPicture = await seedMessage({
                replyToId: picture,
                text: '这是什么',
                userName: 'Kuro',
            });
            expect(
                /\[replying to #\d+ Enren \(a picture\)\](?=[:\n ])/.test(await contextOf(replyToPicture)),
                'a bare picture is named as such'
            );

            const file = await seedMessage({
                text: null,
                userName: 'Enren',
                mediaHint: 'a file: notes.md, text/markdown',
            });
            const replyToFile = await seedMessage({
                replyToId: file,
                text: '总结一下',
                userName: 'Kuro',
            });
            expect(
                /\[replying to #\d+ Enren \(a file\)\](?=[:\n ])/.test(await contextOf(replyToFile)),
                'a bare file is named as such'
            );

            // A caption belongs to the photo: the user replied to the picture
            const captionedPicture = await seedMessage({
                text: '看这个',
                userName: 'Enren',
                mediaHint: 'a picture',
            });
            const replyToCaptioned = await seedMessage({
                replyToId: captionedPicture,
                text: '好',
                userName: 'Kuro',
            });
            const captionedText = await contextOf(replyToCaptioned);
            expect(
                /\[replying to #\d+ Enren \(a picture\)\](?=[:\n ])/.test(captionedText),
                `a captioned picture still reads as a reply to the picture (got ${JSON.stringify(captionedText.slice(0, 220))})`
            );

            // ...but our own picture reply spells its words out, so it stays words
            const botPictureWithWords = await seedMessage({
                text: '喏，画好了',
                fromBotSelf: true,
                userId: 7777,
                userName: 'K-ON',
                mediaHint: 'a picture',
            });
            const replyToBotPicture = await seedMessage({
                replyToId: botPictureWithWords,
                text: '好看',
                userName: 'Kuro',
            });
            const botPictureText = await contextOf(replyToBotPicture);
            expect(
                /\[replying to your reply #\d+\](?=[:\n ])/.test(botPictureText) &&
                    !botPictureText.includes('(a picture)'),
                `a reply to our words stays words even with a picture attached (got ${JSON.stringify(botPictureText.slice(0, 220))})`
            );

            // Outside the context the medium is the whole annotation
            const loneSticker = await seedMessage({
                text: null,
                userName: 'Enren',
                mediaHint: 'a sticker image',
            });
            const replyOutside = await seedMessage({
                replyToId: loneSticker,
                text: '??',
                userName: 'Kuro',
            });
            const outsideText = await contextOf(replyOutside, [loneSticker]);
            expect(
                /\[replying to Enren: a sticker\](?=[:\n ])/.test(outsideText),
                `a target outside the context is named by its medium (got ${JSON.stringify(outsideText.slice(0, 220))})`
            );

            // ...and a captioned one is quoted, because its words are the clue
            const captionedOutside = await seedMessage({
                text: '这张是原图',
                userName: 'Enren',
                mediaHint: 'a picture',
            });
            const replyToCaptionedOutside = await seedMessage({
                replyToId: captionedOutside,
                text: '?',
                userName: 'Kuro',
            });
            const captionedOutsideText = await contextOf(replyToCaptionedOutside, [captionedOutside]);
            expect(
                /\[replying to Enren: "这张是原图"\]/.test(captionedOutsideText),
                `a captioned target outside the context is quoted (got ${JSON.stringify(captionedOutsideText.slice(0, 220))})`
            );
        },
    },
    {
        // Inline-mode messages carry the sending bot in a header annotation, so
        // the model knows the content came out of that bot's results.
        name: 'a via-bot message is annotated in the header',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');

            const messageId = await seedMessage({ text: '看这个', viaBot: '@gif' });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId },
            });
            if (!row) throw new Error('seeded message not found');

            const { messages: context } = await buildContext(row, {
                supportsImageInput: true,
                supportsImageOutput: false,
                supportsSystemPrompt: true,
                requiresMessageMerge: false,
                supportsThinking: false,
                supportsMediaInput: false,
            });
            const texts = context.flatMap((message) =>
                message.content.filter((part) => part.type === 'text').map((part) => part.text ?? '')
            );
            expect(
                texts.some((text) => text.includes('[via inline bot @gif]')),
                `the header carries the inline bot (got ${JSON.stringify(texts)})`
            );
        },
    },
    {
        // The roster feeds the runtime block: authors carry their id/@username
        // from telegram_users, mentioned users are resolved out of the text
        // (both tg://user links and plain @handles), the bot stays out.
        name: 'the context user roster resolves authors and mentions',
        body: async () => {
            const { TelegramUser } = await import('../../src/db/telegramUserDTO.js');
            const { buildContext } = await import('../../src/reply/context-builder.js');
            const { buildStaticSystemPrompt, buildRuntimeContext } = await import(
                '../../src/ai/system-prompt/index.js'
            );

            const now = new Date();
            await TelegramUser.upsert({ userId: 1001, username: 'alice_a', firstName: 'Alice', lastName: null, updatedAt: now });
            await TelegramUser.upsert({ userId: 1002, username: null, firstName: '李四', lastName: null, updatedAt: now });
            await TelegramUser.upsert({ userId: 1003, username: 'carol_c', firstName: 'Carol', lastName: null, updatedAt: now });
            await TelegramUser.upsert({ userId: 1004, username: 'dave_d', firstName: 'Dave', lastName: null, updatedAt: now });
            await TelegramUser.upsert({ userId: 1005, username: 'helper_bot', firstName: 'Helper', lastName: null, isBot: true, updatedAt: now });

            const first = await seedMessage({
                text: '问问 @carol_c 和 @helper_bot 还有 [李四](tg://user?id=1002)，邮箱 someone@example.com 别管',
                userId: 1001,
                userName: 'Alice',
            });
            await seedMessage({ text: '我插一句', fromBotSelf: true, replyToId: first });
            await seedMessage({
                text: '这条是转来的',
                userId: 1001,
                userName: 'Alice',
                replyToId: first,
                forwardOrigin: 'user Dave',
                forwardFromId: 1004,
            });
            const messageId = await seedMessage({
                text: '好',
                userId: 9999,
                userName: '路人',
                replyToId: first,
            });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId },
            });
            if (!row) throw new Error('seeded message not found');

            const { contextUsers } = await buildContext(row, {
                supportsImageInput: true,
                supportsImageOutput: false,
                supportsSystemPrompt: true,
                requiresMessageMerge: false,
                supportsThinking: false,
                supportsMediaInput: false,
            });

            const alice = contextUsers.find((user) => user.userId === 1001);
            expect(
                alice?.username === 'alice_a' && alice.mentionedOnly === false,
                `the author is resolved against the roster table (got ${JSON.stringify(contextUsers)})`
            );
            const passerby = contextUsers.find((user) => user.userId === 9999);
            expect(
                passerby?.firstName === '路人' && passerby.username === undefined,
                'an author without a roster row falls back to the stored first name'
            );
            const lisi = contextUsers.find((user) => user.userId === 1002);
            expect(
                lisi?.mentionedOnly === true && lisi.username === undefined,
                'a tg://user mention is collected with its id'
            );
            const carol = contextUsers.find((user) => user.userId === 1003);
            expect(
                carol?.mentionedOnly === true && carol.username === 'carol_c',
                'a plain @handle mention resolves through the roster table'
            );
            const dave = contextUsers.find((user) => user.userId === 1004);
            expect(
                dave?.mentionedOnly === true && dave.username === 'dave_d',
                'the original sender of a forwarded message joins the roster'
            );
            const helperBot = contextUsers.find((user) => user.userId === 1005);
            expect(
                helperBot?.isBot === true,
                `a mentioned bot carries its is_bot flag (got ${JSON.stringify(helperBot)})`
            );
            expect(
                !contextUsers.some((user) => user.username === 'example'),
                'an email address is not mistaken for a mention'
            );
            expect(
                contextUsers.every((user) => user.userId !== undefined || user.username !== undefined),
                'no information-free entries'
            );

            const prompt = buildStaticSystemPrompt('gemini-3.1-pro-preview');
            expect(
                prompt.includes('# 上下文中的用户') &&
                    prompt.includes('无需再 @ 它的作者') &&
                    prompt.includes('优先写 `[名字](tg://user?id=数字)`') &&
                    !prompt.includes('- Alice：id 1001，@alice_a'),
                `the mention rules stay in the static prompt while the roster itself moves out (got ${JSON.stringify(prompt.match(/# 上下文中的用户[\s\S]*?(?=\n\n# )/)?.[0])})`
            );
            const runtime = buildRuntimeContext('gemini-3.1-pro-preview', contextUsers);
            const botLine = runtime.indexOf('- [bot] Helper：id 1005，@helper_bot');
            expect(
                runtime.includes('- Alice：id 1001，@alice_a') && botLine > 0,
                `the roster lands in the runtime block (got ${JSON.stringify(runtime)})`
            );
            expect(
                runtime.indexOf('- Alice：id 1001，@alice_a') < botLine,
                'bots are listed after the humans and marked [bot]'
            );
            expect(
                !buildRuntimeContext('gemini-3.1-pro-preview', []).includes('本次回复涉及的用户'),
                'no roster, no list'
            );
        },
    },
    {
        // The split exists so upstream prefix caches can hit: the head must be
        // byte-identical between requests (no clock, no roster inside it) and the
        // one volatile block has to ride the newest message, after every byte
        // that the next request of the same tree will reuse.
        name: 'runtime info rides the newest message and never the cacheable prompt head',
        body: async () => {
            const { buildStaticSystemPrompt, buildRuntimeContext } = await import(
                '../../src/ai/system-prompt/index.js'
            );
            const { buildContext } = await import('../../src/reply/context-builder.js');

            const head = buildStaticSystemPrompt('gemini-3.1-pro-preview');
            expect(
                head === buildStaticSystemPrompt('gemini-3.1-pro-preview') &&
                    !/当前时间：\d/.test(head) &&
                    !head.includes('[system] 运行时信息'),
                'the cacheable head carries nothing that changes between requests'
            );
            const runtime = buildRuntimeContext('gemini-3.1-pro-preview', []);
            expect(
                runtime.startsWith('[system] 运行时信息') && runtime.includes('当前时间：'),
                `the volatile block is rendered per request (got ${JSON.stringify(runtime)})`
            );

            const messageId = await seedMessage({ text: '在吗', userId: 1001, userName: 'Alice' });
            const row = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId } });
            if (!row) throw new Error('seeded message not found');

            const { messages } = await buildContext(row, {
                model: 'gemini-3.1-pro-preview',
                capabilities: {
                    supportsImageInput: true,
                    supportsImageOutput: false,
                    supportsSystemPrompt: true,
                    requiresMessageMerge: false,
                    supportsThinking: false,
                    supportsMediaInput: false,
                },
            });

            const lastPart = messages.at(-1)?.content.at(-1);
            expect(
                lastPart?.type === 'text' && (lastPart.text ?? '').startsWith('[system] 运行时信息'),
                `the runtime block is the last part of the newest message (got ${JSON.stringify(lastPart)})`
            );
            const runtimeParts = messages.flatMap((message) =>
                message.content.filter(
                    (part) => part.type === 'text' && (part.text ?? '').includes('[system] 运行时信息')
                )
            );
            expect(
                runtimeParts.length === 1,
                `the runtime block appears exactly once (got ${runtimeParts.length})`
            );
        },
    },
    {
        // Our own replies ride the context as assistant turns; one that leaked the
        // wire format used to come back as an example the model then copied.
        name: 'a leaked wire-format prefix in our own past reply never reaches the model',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');

            const askerId = await seedMessage({ text: '在吗', userId: 1001, userName: 'Alice' });
            const leakedReplyId = await seedMessage({
                fromBotSelf: true,
                text: '[replying to #1 Alice]\n\n我看着还行呀～',
                replyToId: askerId,
            });
            const followUpId = await seedMessage({
                text: '再看看呢',
                userId: 1001,
                userName: 'Alice',
                replyToId: leakedReplyId,
            });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId: followUpId },
            });
            if (!row) throw new Error('seeded message not found');

            const { messages } = await buildContext(row, {
                model: 'gemini-3.1-pro-preview',
                capabilities: {
                    supportsImageInput: true,
                    supportsImageOutput: false,
                    supportsSystemPrompt: true,
                    requiresMessageMerge: false,
                    supportsThinking: false,
                    supportsMediaInput: false,
                },
            });

            const assistantTexts = messages
                .filter((message) => message.role === 'assistant')
                .flatMap((message) =>
                    message.content
                        .filter((part) => part.type === 'text')
                        .map((part) => part.text ?? '')
                );
            expect(
                assistantTexts.some((text) => text.includes('我看着还行呀')),
                `the reply body survives (got ${JSON.stringify(assistantTexts)})`
            );
            expect(
                assistantTexts.every((text) => !/\[replying to/i.test(text)),
                `no leaked annotation is replayed (got ${JSON.stringify(assistantTexts)})`
            );
        },
    },
    {
        // A model that cannot see images gets the OCR text instead; one that can
        // must not get it, or it would pay for the same content twice.
        name: 'OCR text is offered only to models that cannot see images',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');

            const uniqueId = `offline-ocr-${takeMessageId()}`;
            await db.putCachedMedia({
                fileUniqueId: uniqueId,
                data: Buffer.from('screenshot-bytes'),
                sizeBytes: 16,
                mime: 'image/png',
                kind: 'photo',
            });
            const messageId = await seedMessage({
                text: '这图里写了什么',
                fileUniqueId: uniqueId,
                ocrText: 'OCR-TEST-XYZ789',
            });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId },
            });
            if (!row) throw new Error('seeded message not found');

            const capabilities = {
                supportsImageInput: false,
                supportsImageOutput: false,
                supportsSystemPrompt: true,
                requiresMessageMerge: false,
                supportsThinking: false,
                supportsMediaInput: false,
            };

            const { messages: blind } = await buildContext(row, capabilities);
            const blindTexts = blind.flatMap((message) =>
                message.content.filter((part) => part.type === 'text').map((part) => part.text ?? '')
            );
            expect(
                blind.every((message) => message.content.every((part) => part.type === 'text')),
                'the image itself is filtered out for a text-only model'
            );
            expect(
                blindTexts.some((text) => text.includes('OCR-TEST-XYZ789')),
                'the recognized text reaches the model'
            );
            expect(
                blindTexts.some((text) => text.includes('可能有错字')),
                'it is labelled as machine-recognized'
            );

            const { messages: seeing } = await buildContext(row, {
                ...capabilities,
                supportsImageInput: true,
            });
            const seeingParts = seeing.flatMap((message) => message.content);
            expect(
                seeingParts.some((part) => part.type === 'image'),
                'a vision model still gets the image'
            );
            expect(
                !seeingParts.some((part) => (part.text ?? '').includes('OCR-TEST-XYZ789')),
                'and is not sent the OCR text on top of it'
            );
        },
    },
    {
        name: 'the reply-tree root identifies one context',
        body: async () => {
            const { clearContextRootCache, resolveContextRoot } = await import(
                '../../src/reply/context-root.js'
            );
            clearContextRootCache();

            // One thread (root ← middle ← tip) plus a separate root
            const root = await seedMessage({ text: 'thread root' });
            const middle = await seedMessage({ replyToId: root, text: 'middle' });
            const tip = await seedMessage({ replyToId: middle, text: 'tip' });
            const alone = await seedMessage({ text: 'unrelated' });

            expect(
                (await resolveContextRoot(OFFLINE_CHAT_ID, tip)) === root,
                'a deep message resolves to the root of its thread'
            );
            expect(
                (await resolveContextRoot(OFFLINE_CHAT_ID, middle)) === root,
                'a middle message resolves to the same root'
            );
            expect(
                (await resolveContextRoot(OFFLINE_CHAT_ID, alone)) === alone,
                'a message nobody replies to is its own context'
            );
            const unknown = takeMessageId();
            expect(
                (await resolveContextRoot(OFFLINE_CHAT_ID, unknown)) === unknown,
                'a message that is not stored yet falls back to itself'
            );
        },
    },
    {
        name: 'a message already being answered says so in the next context',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');
            const { registerReplyInFlight, unregisterReplyInFlight } = await import(
                '../../src/state.js'
            );

            // A asks, B asks in the same thread; A's reply is still streaming
            const asked = await seedMessage({ text: 'A asks', userName: 'Kuro' });
            const answer = await seedMessage({
                replyToId: asked,
                text: 'answer in progress',
                fromBotSelf: true,
                userName: 'AfterSchoolTeatimeBot',
            });
            const second = await seedMessage({
                replyToId: answer,
                text: 'B asks too',
                userName: 'Enren',
            });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId: second },
            });
            if (!row) throw new Error('seeded second message not found');

            const contextOf = async (): Promise<{ all: string; turns: string[] }> => {
                const { messages: turns } = await buildContext(row);
                const texts = turns.map((turn) =>
                    turn.content.map((part) => part.text ?? '').join('\n')
                );
                return { all: texts.join('\n'), turns: texts };
            };

            registerReplyInFlight(OFFLINE_CHAT_ID, asked);
            try {
                const during = await contextOf();
                expect(
                    /\[system\] another session is already replying to #1/
                        .test(during.all),
                    `the in-flight answer is announced on the message being answered (got ${JSON.stringify(during.all)})`
                );
                expect(
                    during.turns[0]?.includes('[system] another session is already replying to #1') === true &&
                        during.turns.at(-1)?.includes('[system] another session is already replying to #1') === false,
                    'the note sits in that message\'s turn, not in the trigger\'s own turn'
                );
            } finally {
                unregisterReplyInFlight(OFFLINE_CHAT_ID, asked);
            }

            // Nothing in flight → nothing to announce
            const after = await contextOf();
            expect(!after.all.includes('another session is already replying'), 'no note once the reply is done');

            // In flight, but not part of this context → still nothing to announce
            const elsewhere = await seedMessage({ text: 'other thread' });
            registerReplyInFlight(OFFLINE_CHAT_ID, elsewhere);
            try {
                const unrelated = await contextOf();
                expect(
                    !unrelated.all.includes('another session is already replying'),
                    'a reply in another context is none of this reply\'s business'
                );
            } finally {
                unregisterReplyInFlight(OFFLINE_CHAT_ID, elsewhere);
            }
        },
    },
    {
        name: 'a reply that is still being written is not reported as lost',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');
            const { createBotResponse } = await import('../../src/db/index.js');
            const { registerBotReplyInFlight, unregisterBotReplyInFlight } = await import(
                '../../src/state.js'
            );

            // Someone replies to the bot's answer while it still streams: the
            // BotResponse row exists from session start but has no version yet,
            // so the context sees a bot turn without text
            const picture = await seedMessage({ text: '', userName: 'Enren' });
            const ask = await seedMessage({ replyToId: picture, text: '@bot', userName: 'Enren' });
            const replyId = takeMessageId();
            await createBotResponse(OFFLINE_CHAT_ID, replyId, ask, {
                model: 'offline-model',
                hasImage: false,
            });
            const sticker = await seedMessage({ replyToId: replyId, text: '', userName: 'Kuro' });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId: sticker },
            });
            if (!row) throw new Error('seeded sticker not found');

            const textOf = async (): Promise<string> => {
                const { messages } = await buildContext(row);
                return messages
                    .map((turn) => turn.content.map((part) => part.text ?? '').join('\n'))
                    .join('\n');
            };

            registerBotReplyInFlight(OFFLINE_CHAT_ID, replyId);
            try {
                const during = await textOf();
                expect(
                    /\[system\] your reply #3 is still being generated in another session/.test(during),
                    `the streaming reply is announced as in progress (got ${JSON.stringify(during)})`
                );
                expect(
                    !during.includes('message lost'),
                    'a reply that is still being written is not called lost'
                );
            } finally {
                unregisterBotReplyInFlight(OFFLINE_CHAT_ID, replyId);
            }

            const after = await textOf();
            expect(
                !after.includes('still being generated in another session'),
                'no in-progress note once the reply is finalized'
            );
            expect(
                /\[system\] your reply #3 ended without producing any text/.test(after),
                `a reply that ended with no text says so instead of reading as lost (got ${JSON.stringify(after)})`
            );
        },
    },
    {
        // The chat name is part of the runtime block: the model should know
        // which group it is answering in.
        name: 'the runtime block names the current chat',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');
            const { buildRuntimeContext } = await import('../../src/ai/system-prompt/index.js');

            expect(
                buildRuntimeContext('m', [], '浪新').includes('当前群聊：浪新'),
                'a titled chat is named'
            );
            expect(
                buildRuntimeContext('m', [], null).includes('当前对话：私聊'),
                'a private chat is called a private chat'
            );

            const messageId = await seedMessage({ text: '你好' });
            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId },
            });
            if (!row) throw new Error('seeded message not found');

            const { messages } = await buildContext(row, {
                supportsImageInput: true,
                supportsImageOutput: false,
                supportsSystemPrompt: true,
                requiresMessageMerge: false,
                chatTitle: '浪新',
            });
            const texts = messages.flatMap((message) =>
                message.content.filter((part) => part.type === 'text').map((part) => part.text ?? '')
            );
            expect(
                texts.some((text) => text.includes('[system] 运行时信息') && text.includes('当前群聊：浪新')),
                `the built context carries the chat name (got ${JSON.stringify(texts)})`
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
