/**
 * Offline cases for `/chat` parsing, message-link resolution, reply-tree
 * assembly, `/chat r` video omission, and selection rules.
 *
 * Run: pnpm test:offline chat-command-context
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
    idsOf,
    seedChatCommand as seedChatCommandWithDb,
    seedMessage as seedMessageWithDb,
    type SeedChatCommandOptions,
    type SeedMessageOptions,
} from './support/seed-message.mts';

// The /chat parser decides whether `/cmd@Name` is addressed to us
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';

const db: OfflineDb = await setupOfflineDb();
const { Message, queries } = db;

const seedMessage = (options?: SeedMessageOptions): Promise<number> => seedMessageWithDb(db, options);
const seedChatCommand = (options: SeedChatCommandOptions): Promise<number> =>
    seedChatCommandWithDb(db, options);

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        // One parser for all three call sites (autoSave, the handler, the reply
        // gate). Every case below used to be mis-parsed by at least one of them.
        name: '/chat parameters are parsed by the documented syntax',
        body: async () => {
            const { parseChatCommand } = await import(
                '../../src/reply/commands/chat-command-parser.js'
            );
            const parse = (text: string) => parseChatCommand(text, '张三');

            expect(parse('随便一句话').type === 'none', 'ordinary text is not a command');
            expect(parse('/chatting about this').type === 'none', 'a longer word is not /chat');
            expect(parse('/chat').type === 'invalid', 'bare /chat asks for the help');
            expect(parse('/chat@AfterSchoolTeatimeBot').type === 'invalid', '…and so does the @form');
            expect(parse('/chat 5a 问题').type === 'invalid', 'a malformed count asks for the help');
            expect(parse('/chat 0 问题').type === 'invalid', 'zero messages asks for the help');

            const plain = parse('/chat 5 他们在说什么');
            expect(
                plain.type === 'valid' &&
                    plain.spec.selection.type === 'count' &&
                    plain.spec.selection.count === 5 &&
                    plain.spec.prompt === '他们在说什么' &&
                    plain.spec.userScope.type === 'anyone' &&
                    plain.spec.userScope.limit === Infinity,
                'count + prompt, everybody included'
            );

            expect(
                parse('/chat@SomeOtherBot 5 问题').type === 'none',
                'a command addressed to another bot is not ours to answer'
            );

            // Telegram inserts @BotName in groups; this form used to hit the help
            const mentioned = parse('/chat@AfterSchoolTeatimeBot a');
            expect(
                mentioned.type === 'valid' &&
                    mentioned.spec.selection.type === 'all' &&
                    mentioned.spec.prompt === null,
                'the @BotName form parses, with no prompt of its own'
            );

            const single = parse('/chat 3 -s 解答一下');
            expect(
                single.type === 'valid' &&
                    single.spec.userScope.type === 'named' &&
                    JSON.stringify(single.spec.userScope.names) === '["张三"]' &&
                    single.spec.prompt === '解答一下',
                '-s scopes to the replied-to person, not the sender'
            );

            const counted = parse('/chat 8 -3 他们三个人是什么关系');
            expect(
                counted.type === 'valid' &&
                    counted.spec.userScope.type === 'anyone' &&
                    counted.spec.userScope.limit === 3,
                '-3 is a people limit'
            );

            const named = parse('/chat 5 -李四/王五 张三是不是大哥');
            expect(
                named.type === 'valid' &&
                    named.spec.userScope.type === 'named' &&
                    JSON.stringify(named.spec.userScope.names) === '["李四","王五","张三"]',
                'a name list always includes the replied-to person'
            );

            const spelledOut = parse('/chat all 总结一下');
            expect(
                spelledOut.type === 'valid' &&
                    spelledOut.spec.selection.type === 'all' &&
                    spelledOut.spec.prompt === '总结一下',
                '`all` is spelled-out `a`'
            );
            expect(
                (() => {
                    const upper = parse('/chat ALL');
                    return upper.type === 'valid' && upper.spec.selection.type === 'all';
                })(),
                'and case does not matter for it'
            );

            const summon = parse('/chat 1');
            expect(
                summon.type === 'valid' &&
                    summon.spec.selection.type === 'count' &&
                    summon.spec.selection.count === 1 &&
                    summon.spec.prompt === null,
                '/chat 1 is a valid pure summon'
            );

            const recent = parse('/chat r -s 总结');
            expect(
                recent.type === 'valid' &&
                    recent.spec.selection.type === 'recent' &&
                    recent.spec.userScope.type === 'named' &&
                    recent.spec.prompt === '总结',
                '`r` selects the recent burst and still takes a user scope'
            );
            expect(
                (() => {
                    const spelled = parse('/chat RECENT');
                    return spelled.type === 'valid' && spelled.spec.selection.type === 'recent';
                })(),
                '`recent` is spelled-out `r`, case-insensitive'
            );

            const linked = parse(
                '/chat https://t.me/c/1234567890/5678 https://t.me/c/1234567890/91/23?single 顺便看看'
            );
            expect(
                linked.type === 'valid' &&
                    linked.spec.selection.type === 'link' &&
                    linked.spec.selection.links.length === 2 &&
                    linked.spec.selection.links[0]?.messageId === 5678 &&
                    linked.spec.selection.links[1]?.messageId === 23 &&
                    linked.spec.prompt === '顺便看看',
                `a leading message link enters link mode and absorbs further links (got ${JSON.stringify(linked)})`
            );
            expect(
                parse('/chat https://t.me/c/1234567890/5678 -s').type === 'invalid',
                'a user scope makes no sense on a link splice'
            );
            expect(
                parse('/chat https://example.com/whatever').type === 'invalid',
                'a non-Telegram URL is not a selection'
            );
        },
    },
    {
        name: 'Telegram message links resolve to a chat and a message id',
        body: async () => {
            const { parseTelegramMessageLink, linkPointsIntoChat } = await import(
                '../../src/reply/commands/telegram-message-link.js'
            );
            const internal = parseTelegramMessageLink('https://t.me/c/1234567890/5678');
            expect(
                internal?.chatRef.type === 'internal' &&
                    internal.chatRef.chatId === -1001234567890 &&
                    internal.messageId === 5678,
                't.me/c/<internal>/<msg> maps to the -100 supergroup id'
            );
            const topic = parseTelegramMessageLink('https://t.me/c/1234567890/42/5678?thread=42');
            expect(topic?.messageId === 5678, 'with a topic segment the last number is the message');
            const named = parseTelegramMessageLink('https://t.me/Some_Group/77?single');
            expect(
                named?.chatRef.type === 'username' &&
                    named.chatRef.username === 'some_group' &&
                    named.messageId === 77,
                'public links carry the username, lower-cased'
            );
            expect(parseTelegramMessageLink('https://t.me/joinchat/abc') === null, 'invite links are not message links');
            expect(parseTelegramMessageLink('https://t.me/c/123/0') === null, 'message id 0 is rejected');
            if (!internal || !named) throw new Error('parsed links missing');
            expect(
                linkPointsIntoChat(internal, { id: -1001234567890 }) &&
                    !linkPointsIntoChat(internal, { id: -1009999999999 }),
                'internal links are matched on chat id'
            );
            expect(
                linkPointsIntoChat(named, { id: -1, username: 'SOME_group' }) &&
                    !linkPointsIntoChat(named, { id: -1 }),
                'public links are matched on the chat username'
            );
        },
    },
    {
        // Regression: a `replies` column on the parent used to be appended to by
        // an unawaited read-modify-write, which dropped the child entirely when
        // the parent row did not exist yet (a reply arriving mid-stream).
        name: 'a reply is in the tree even when the parent records nothing',
        body: async () => {
            const parent = await seedMessage({ text: 'question' });
            const child = await seedMessage({ replyToId: parent, text: 'answer' });
            // nothing is recorded on the parent side, on purpose

            const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, child, {
                excludeSelf: false,
            });
            expect(
                JSON.stringify(idsOf(history)) === JSON.stringify([parent, child]),
                `tree is [parent, child] (got ${JSON.stringify(idsOf(history))})`
            );
        },
    },
    {
        // The bystanders /chat pulls in have no reply relation to derive from, so
        // they come from message_links — owned by the /chat message itself, which
        // is what makes the write independent of the target row existing.
        name: 'reply children and /chat links are merged chronologically',
        body: async () => {
            const target = await seedMessage({ text: 'target' });
            const bystanderA = await seedMessage({ text: 'bystander with a picture' });
            const bystanderB = await seedMessage({ text: 'another bystander' });
            const command = await seedChatCommand({
                target,
                links: [bystanderA, bystanderB],
            });

            expect(
                JSON.stringify(await queries.getChildMessageIds(OFFLINE_CHAT_ID, target)) ===
                    JSON.stringify([command]),
                'the target only owns the reply, not the bystanders'
            );
            expect(
                JSON.stringify(await queries.getChildMessageIds(OFFLINE_CHAT_ID, command)) ===
                    JSON.stringify([bystanderA, bystanderB]),
                'the /chat message owns the messages it pulled in'
            );

            const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, command, {
                excludeSelf: false,
            });
            expect(
                JSON.stringify(idsOf(history)) ===
                    JSON.stringify([target, bystanderA, bystanderB, command]),
                `full tree keeps everything (got ${JSON.stringify(idsOf(history))})`
            );
        },
    },
    {
        // Writing links is a plain insert, so it needs neither a lock nor the
        // target row — a /chat aimed at a reply the bot is still streaming used
        // to lose every message it pulled in.
        name: '/chat links survive a target row that does not exist yet',
        body: async () => {
            const missingTarget = takeMessageId();
            const bystander = await seedMessage({ text: 'bystander' });
            const command = await seedChatCommand({ target: missingTarget, links: [bystander] });

            // Written twice: a re-triggered command must not double the rows
            await queries.saveMessageLinks(OFFLINE_CHAT_ID, command, [bystander]);

            const linked = await queries.getLinkedMessageIds(OFFLINE_CHAT_ID, [command]);
            expect(
                JSON.stringify(linked.get(command)) === JSON.stringify([bystander]),
                `the link is recorded exactly once (got ${JSON.stringify(linked.get(command))})`
            );

            const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, command, {
                excludeSelf: false,
            });
            expect(
                JSON.stringify(idsOf(history)) === JSON.stringify([bystander, command]),
                `the bystander is in the tree anyway (got ${JSON.stringify(idsOf(history))})`
            );
        },
    },
    {
        // /chat can link an ancestor onto its own descendant; without a visited
        // set the walk would loop forever.
        name: 'a cycle introduced by /chat does not hang the tree walk',
        body: async () => {
            const root = await seedMessage({ text: 'root' });
            const child = await seedChatCommand({ target: root, links: [root] });

            const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, child, {
                excludeSelf: false,
            });
            expect(
                JSON.stringify(idsOf(history)) === JSON.stringify([root, child]),
                `walk terminates with each message once (got ${JSON.stringify(idsOf(history))})`
            );
        },
    },
    {
        // A hint may carry a failure or backfill suffix, and `a video note`
        // starts with the same words as `a video`: only a prefix test is safe.
        name: 'a video hint is told apart from a GIF and a video file',
        body: async () => {
            const { isVideoMediaHint } = await import('../../src/reply/media-hint.js');
            const videos = [
                'a video',
                'a video note',
                'a video — too large to process, you cannot see it',
                'a video note — recovered from history, the file itself is no longer available',
            ];
            for (const hint of videos) {
                expect(isVideoMediaHint(hint), `${hint} counts as a video`);
            }
            const others = [
                'an animation',
                'a picture',
                'a file: clip.mp4, video/mp4',
                'a voice message',
                'a sticker image',
                null,
                undefined,
                '',
            ];
            for (const hint of others) {
                expect(!isVideoMediaHint(hint), `${String(hint)} does not count as a video`);
            }
        },
    },
    {
        // `/chat r` asks for "what did we just talk about", not for the videos
        // posted in that stretch: a video keeps its words and loses its frames.
        name: '/chat r attaches videos for their words only',
        body: async () => {
            const target = await seedMessage({ text: 'where the burst ends' });
            const talk = await seedMessage({ text: 'just talk' });
            const video = await seedMessage({ text: '看这个', mediaHint: 'a video' });
            const note = await seedMessage({ text: 'round one', mediaHint: 'a video note' });
            const gif = await seedMessage({ text: 'a gif', mediaHint: 'an animation' });
            const picture = await seedMessage({ text: 'a photo', mediaHint: 'a picture' });
            const command = await seedChatCommand({
                target,
                links: [talk, video, note, gif, picture],
                messageCount: 'r',
            });

            const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, command, {
                excludeSelf: false,
            });
            const omitted = idsOf(history.filter((message) => message.mediaOmitted));
            expect(
                JSON.stringify(omitted) === JSON.stringify([video, note]),
                `only the videos lose their media (got ${JSON.stringify(omitted)})`
            );
            expect(
                history.find((message) => message.messageId === video)?.text === '看这个',
                'the caption still comes through'
            );

            // Control: the same hint attached by a plain `/chat a` keeps its media
            const otherTarget = await seedMessage({ text: 'another conversation' });
            const otherVideo = await seedMessage({ text: '另一个', mediaHint: 'a video' });
            const plain = await seedChatCommand({ target: otherTarget, links: [otherVideo] });
            const plainHistory = await queries.getRepliesHistory(OFFLINE_CHAT_ID, plain, {
                excludeSelf: false,
            });
            expect(
                !plainHistory.some((message) => message.mediaOmitted),
                'a count / all summon is untouched'
            );
        },
    },
    {
        // The message a `/chat r` replies to is the newest of that burst, so it
        // is left out too — but only for that reply: answering the same video
        // later is an ordinary question and must still see it.
        name: 'the video a /chat r replies to is left out of that reply only',
        body: async () => {
            const anchor = await seedMessage({ text: '刚刚那个视频', mediaHint: 'a video' });
            const command = await seedChatCommand({ target: anchor, messageCount: 'r' });

            const atCommand = await queries.getRepliesHistory(OFFLINE_CHAT_ID, command, {
                excludeSelf: false,
            });
            expect(
                atCommand.find((message) => message.messageId === anchor)?.mediaOmitted === true,
                'the anchor video stays out of the /chat r reply'
            );
            expect(
                atCommand.find((message) => message.messageId === command)?.mediaOmitted === false,
                'the command itself is not marked'
            );

            const later = await seedMessage({ replyToId: anchor, text: '这个视频里是什么' });
            const atLater = await queries.getRepliesHistory(OFFLINE_CHAT_ID, later, {
                excludeSelf: false,
            });
            expect(
                atLater.find((message) => message.messageId === anchor)?.mediaOmitted === false,
                'a later ordinary reply still sees the video'
            );
        },
    },
    {
        // The model must still know a video was posted — it just cannot see it.
        name: 'a /chat r video reaches the model as a line of text, not as a video',
        body: async () => {
            const { buildContext } = await import('../../src/reply/context-builder.js');
            const capabilities = {
                supportsImageInput: true,
                supportsImageOutput: false,
                supportsSystemPrompt: true,
                requiresMessageMerge: false,
                supportsThinking: false,
                supportsMediaInput: true,
            };

            const videoUniqueId = `offline-r-video-${takeMessageId()}`;
            const plainUniqueId = `offline-a-video-${takeMessageId()}`;
            await db.putCachedMedia({
                fileUniqueId: videoUniqueId,
                data: Buffer.from('video-bytes'),
                sizeBytes: 11,
                mime: 'video/mp4',
                kind: 'video',
                durationSeconds: 12,
            });
            await db.putCachedMedia({
                fileUniqueId: plainUniqueId,
                data: Buffer.from('other-video-bytes'),
                sizeBytes: 17,
                mime: 'video/mp4',
                kind: 'video',
                durationSeconds: 12,
            });

            const target = await seedMessage({ text: 'root of the burst' });
            const video = await seedMessage({
                text: '看这个',
                mediaHint: 'a video',
                fileUniqueId: videoUniqueId,
            });
            const command = await seedChatCommand({
                target,
                links: [video],
                messageCount: 'r',
            });

            const row = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId: command },
            });
            if (!row) throw new Error('seeded /chat r command not found');
            const { messages } = await buildContext(row, capabilities);
            const parts = messages.flatMap((message) => message.content);
            expect(
                !parts.some((part) => part.type === 'media'),
                'no video part is built for an omitted video'
            );
            const text = parts
                .filter((part) => part.type === 'text')
                .map((part) => part.text ?? '')
                .join('\n');
            expect(
                text.includes('a video — not included in this context, you cannot see it'),
                `the annotation says why it is missing (got ${JSON.stringify(text)})`
            );
            expect(text.includes('看这个'), 'the caption is still in the context');

            // Control: the same seeding through a plain `/chat a` still attaches it
            const otherTarget = await seedMessage({ text: 'another root' });
            const otherVideo = await seedMessage({
                text: '另一个',
                mediaHint: 'a video',
                fileUniqueId: plainUniqueId,
            });
            const plainCommand = await seedChatCommand({
                target: otherTarget,
                links: [otherVideo],
            });
            const plainRow = await Message.findOne({
                where: { chatId: OFFLINE_CHAT_ID, messageId: plainCommand },
            });
            if (!plainRow) throw new Error('seeded /chat a command not found');
            const { messages: plainMessages } = await buildContext(plainRow, capabilities);
            expect(
                plainMessages
                    .flatMap((message) => message.content)
                    .some((part) => part.type === 'media' && part.mimeType === 'video/mp4'),
                'a /chat a video is still attached as before'
            );
        },
    },
    {
        // Media-group sub-images are filtered out of the tree, but their media
        // must still be attached to the group's first message.
        name: 'media-group sub-images are found through the reverse reply lookup',
        body: async () => {
            const firstUniqueId = `offline-first-${takeMessageId()}`;
            const subUniqueId = `offline-sub-${takeMessageId()}`;
            await db.putCachedMedia({
                fileUniqueId: firstUniqueId,
                data: Buffer.from('first-image-bytes'),
                sizeBytes: 17,
                mime: 'image/jpeg',
                kind: 'photo',
            });
            await db.putCachedMedia({
                fileUniqueId: subUniqueId,
                data: Buffer.from('sub-image-bytes'),
                sizeBytes: 15,
                mime: 'image/jpeg',
                kind: 'photo',
            });

            const first = await seedMessage({ text: 'group caption', fileUniqueId: firstUniqueId });
            await seedMessage({
                replyToId: first,
                text: `sub image of [${first}]`,
                fileUniqueId: subUniqueId,
            });

            const parts = await queries.getFileContentsOfMessage(OFFLINE_CHAT_ID, first);
            expect(parts.length === 2, `both images are attached (got ${parts.length})`);
            expect(
                parts.every((part) => part.type === 'image'),
                'both parts are images'
            );

            const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, first, {
                excludeSelf: false,
            });
            expect(
                JSON.stringify(idsOf(history)) === JSON.stringify([first]),
                `the sub-image stays out of the tree (got ${JSON.stringify(idsOf(history))})`
            );
        },
    },
    {
        // Every rule the help text promises, on the pure selector. Each one used
        // to be broken by the inline version this replaced.
        name: '/chat attaches the messages the help text promises',
        body: async () => {
            const { selectAttachedMessageIds } = await import(
                '../../src/reply/commands/chat-command-selection.js'
            );
            const { parseChatCommand } = await import(
                '../../src/reply/commands/chat-command-parser.js'
            );
            const select = (rows: Parameters<typeof selectAttachedMessageIds>[0], text: string) => {
                const parsed = parseChatCommand(text, 'ZHANG');
                if (parsed.type !== 'valid') throw new Error(`not a valid command: ${text}`);
                const { selection, userScope } = parsed.spec;
                if (selection.type !== 'count' && selection.type !== 'all') {
                    throw new Error(`not a sequential selection: ${text}`);
                }
                return selectAttachedMessageIds(rows, selection, userScope, 99);
            };

            const rows = [
                { messageId: 11, userName: 'ZHANG', text: 'one' },
                { messageId: 12, userName: 'LI', text: 'two' },
                { messageId: 13, userName: 'ZHANG', text: 'sub image of [11]' },
                { messageId: 14, userName: 'WANG', text: 'three' },
                { messageId: 15, userName: 'ZHAO', text: 'four' },
                { messageId: 16, userName: 'LI', text: 'five' },
                { messageId: 99, userName: 'ZHANG', text: null }, // the /chat message itself
            ];

            expect(
                JSON.stringify(select(rows, '/chat 3 what')) ===
                    JSON.stringify([11, 12]),
                'the count includes the reply target, so 3 attaches 2 more'
            );
            expect(
                JSON.stringify(select(rows, '/chat 2 what')) ===
                    JSON.stringify([11]),
                'a count of 2 stops at the first message after the target'
            );
            expect(
                JSON.stringify(select(rows, '/chat 4 what')) ===
                    JSON.stringify([11, 12, 14]),
                'the sub-image and the command itself never spend a slot'
            );
            expect(
                JSON.stringify(select(rows, '/chat a')) ===
                    JSON.stringify([11, 12, 14, 15, 16]),
                'a takes everything that carries content'
            );
            expect(
                JSON.stringify(select(rows, '/chat 4 -2 who')) ===
                    JSON.stringify([11, 12, 16]),
                '-2 admits exactly two people, and the count applies after filtering'
            );
            expect(
                JSON.stringify(select(rows, '/chat 1 hi')) ===
                    JSON.stringify([]),
                'a count of 1 is a pure summon that attaches nothing'
            );
        },
    },
    {
        name: '/chat r takes the recent burst, gap-bounded and silently capped',
        body: async () => {
            const { selectRecentMessageIds, RECENT_GAP_MS } = await import(
                '../../src/reply/commands/chat-command-selection.js'
            );
            const minute = 60_000;
            const at = (messageId: number, minutesAgo: number, userName = 'ZHANG', text: string | null = `m${messageId}`) => ({
                messageId,
                userName,
                text,
                date: new Date(100 * minute - minutesAgo * minute),
            });
            const anyone = { type: 'anyone' as const, limit: Infinity };
            const base = { userScope: anyone, commandMessageId: 99, anchorDate: null, maxMessages: 100 };

            // newest first, as the query returns them
            const rows = [
                at(20, 1, 'LI'),
                at(19, 5),
                at(18, 6, 'LI', 'sub image of [17]'),
                at(17, 6, 'LI'),
                at(16, 24), // 18 minutes before #17: same burst
                at(15, 50), // 26 minutes before #16: previous burst
                at(14, 51),
            ];
            expect(
                JSON.stringify(selectRecentMessageIds(rows, base)) === JSON.stringify([16, 17, 19, 20]),
                'stops at the first gap over 20 minutes, drops sub-images, returns ascending'
            );
            // Replying to a target 22 minutes ago: the query only returns rows older than it
            expect(
                JSON.stringify(
                    selectRecentMessageIds(rows.slice(4), {
                        ...base,
                        anchorDate: new Date(100 * minute - 22 * minute),
                    })
                ) === JSON.stringify([16]),
                'with a reply target the first gap is measured from the target (22→24 ok, 24→50 breaks)'
            );
            expect(
                JSON.stringify(
                    selectRecentMessageIds(rows, { ...base, userScope: { type: 'named', names: ['LI'] } })
                ) === JSON.stringify([17, 20]),
                'the gap is measured before the user scope filters'
            );
            expect(
                JSON.stringify(
                    selectRecentMessageIds(rows, { ...base, userScope: { type: 'anyone', limit: 1 } })
                ) === JSON.stringify([17, 20]),
                '-1 admits the one person nearest the anchor'
            );
            const many = Array.from({ length: 150 }, (_, i) => at(1000 - i, i * 0.5));
            const capped = selectRecentMessageIds(many, { ...base, maxMessages: 100 });
            expect(
                capped.length === 100 && capped[0] === 901 && capped[99] === 1000,
                'over the cap only the 100 nearest the anchor stay, no refusal'
            );
            expect(RECENT_GAP_MS === 20 * 60 * 1000, 'the gap is 20 minutes');
        },
    },
    {
        // The tree is assembled root-down, so a link splice must attach the
        // linked conversation's root — otherwise only the linked message and
        // what hangs below it would come along.
        name: '/chat <link> splices in the whole conversation the linked message sits in',
        body: async () => {
            const { attachLinkedConversations, describeLinkProblems } = await import(
                '../../src/reply/commands/chat-command-link.js'
            );
            const { buildContext } = await import('../../src/reply/context-builder.js');

            // Conversation one: A ← B ← C
            const a = await seedMessage({ text: 'topic A', userName: 'Kuro' });
            const b = await seedMessage({ replyToId: a, text: 'follow-up B', userName: 'Enren' });
            const c = await seedMessage({ replyToId: b, text: 'closing C', userName: 'Kuro' });
            // Conversation two: X, which the splice command replies to
            const x = await seedMessage({ text: 'unrelated X', userName: 'Enren' });
            const command = await seedMessage({
                replyToId: x,
                text: null,
                userName: 'Kuro',
                chatCommand: JSON.stringify({ mode: 'link', linkedMessageIds: [c] }),
            });
            const chat = { id: OFFLINE_CHAT_ID };
            const link = (messageId: number, chatId = OFFLINE_CHAT_ID) => ({
                chatRef: { type: 'internal' as const, chatId },
                messageId,
            });

            const result = await attachLinkedConversations(chat, command, x, [
                link(c),
                link(c, OFFLINE_CHAT_ID - 1),
                link(x),
                link(987654321),
            ]);
            expect(
                result.attachedRoots === 1 &&
                    JSON.stringify(result.foreign) === JSON.stringify([c]) &&
                    JSON.stringify(result.alreadyInTree) === JSON.stringify([x]) &&
                    JSON.stringify(result.missing) === JSON.stringify([987654321]),
                `one root attached, the rest classified (got ${JSON.stringify(result)})`
            );
            expect(
                (describeLinkProblems(result) ?? '').includes('只能拼接本群'),
                'the notice mentions the foreign link'
            );

            const links = await queries.getLinkedMessageIds(OFFLINE_CHAT_ID, [command]);
            expect(
                JSON.stringify(links.get(command)) === JSON.stringify([a]),
                `the edge points at the root A, not at C (got ${JSON.stringify(links.get(command))})`
            );

            const asker = await seedMessage({ replyToId: command, text: 'so what about A?', userName: 'Enren' });
            const askerRow = await Message.findOne({ where: { chatId: OFFLINE_CHAT_ID, messageId: asker } });
            if (!askerRow) throw new Error('seeded asker not found');
            const { messages: turns } = await buildContext(askerRow);
            const whole = turns.map((turn) => turn.content.map((part) => part.text ?? '').join('\n')).join('\n');
            for (const text of ['topic A', 'follow-up B', 'closing C', 'unrelated X', 'so what about A?']) {
                expect(whole.includes(text), `both conversations are in the context (${text})`);
            }
            expect(
                /\[attached the conversation around #\d+ to the context\]/.test(whole),
                `the splice is annotated with the linked message's number (got ${JSON.stringify(whole)})`
            );
            expect(!whole.includes('summons you to reply'), 'a splice is not a summon');
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
