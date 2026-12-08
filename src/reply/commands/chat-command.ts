/**
 * `/chat` and `/add` command handler.
 *
 * Records which bystander messages the user pulled into the context. The
 * selected ids go into `message_links` (one insert-only row each, owned by this
 * command message) — never onto the reply target, which is why a `/chat` or
 * `/add` aimed at a reply the bot is still streaming works.
 *
 * `/chat` follows count/all/recent with an AI reply (`ready`), whereas `/add`
 * attaches messages to the context tree without starting a new reply (`added` —
 * handled by chat-handler as an interjection if a reply is running in the same
 * context, or a lightweight 👌 reaction otherwise).
 */
import type { Context } from 'grammy';
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import { match, P } from 'ts-pattern';
import { getBotUserNameRaw } from '../../config/bot-identity.js';
import { listChatCommandSequentialCandidates } from '../../db/queries/chat-command-queries.js';
import { saveMessageLinks } from '../../db/queries/context-queries.js';
import { sendBotNotice, sendMarkdownNotice } from '../../services/bot-notice-service.js';
import { codeText, plainText } from '../../telegram/formatters/entity-text.js';
import { renderTelegramMarkdown } from '../../telegram/markdown-message.js';
import { attachLinkedConversations, describeLinkProblems } from './chat-command-link.js';
import {
    parseChatCommand,
    type ChatCommandName,
    type SequentialSelection,
    type UserScope,
} from './chat-command-parser.js';
import { attachRecentConversation } from './chat-command-recent.js';
import {
    selectAttachedMessageIds,
    type CandidateMessage,
} from './chat-command-selection.js';
import type { TelegramMessageLink } from './telegram-message-link.js';

/** Never attach more than this many messages to one reply */
const MAX_ATTACHED_MESSAGES = 100;

/**
 * Hard cap on the rows a single `/chat a` or `/chat r` scans, so an ancient
 * reply target cannot turn into a full-table read. Well above
 * MAX_ATTACHED_MESSAGES, since sub-images and the command's own row are
 * dropped after the query.
 */
const MAX_SCANNED_ROWS = 500;

/** What the caller (chat-handler) needs to know afterwards */
export type ChatCommandOutcome =
    /** Not a `/chat` or `/add` message — fall back to the normal mention check */
    | { type: 'not-a-command' }
    /** Help was sent (missing reply target or malformed parameters) */
    | { type: 'help-shown' }
    /** Too many messages matched; the user was told, no reply follows */
    | { type: 'too-many'; matched: number }
    /** Nothing could be attached; the user was told why, no reply follows */
    | { type: 'declined' }
    /** Links recorded (possibly none) for `/chat` — the bot should reply */
    | { type: 'ready'; attached: number }
    /** Other conversations were spliced in via `/chat <link>` — acknowledge, but do not reply */
    | { type: 'linked'; attached: number }
    /** Context updated via `/add` — interject if a reply is running, else acknowledge silently */
    | { type: 'added'; attached: number };

const botMentionText = (): string => {
    const username = getBotUserNameRaw()?.trim() ?? '';
    return username ? `@${username}` : '@bot';
};

const CHAT_HELP_BODY = [
    '- 回复消息发 `/chat <数字|a>` — 拉取该消息起共 N 条（或后面全部，最多 ' +
        `${MAX_ATTACHED_MESSAGES} 条）并提问`,
    '- 发 `/chat r` — 拉取最近一波聊天（间隔超过 20 分钟停止）；只加上下文不回复请用 /add',
    '',
    '<details>',
    '**完整参数与筛选**',
    `- \`/chat <数字|a|all>\` — 回复某条消息，将其及后续消息共 N 条加入上下文（\`a\` / \`all\` 加入后面全部，最多 ${MAX_ATTACHED_MESSAGES} 条；bot 自己的命令回复同样计入消息条数）`,
    `- \`/chat r\` / \`/chat recent\` — 从被回复消息（不回复则从最新消息）往前收集最近一波聊天，相邻超过 20 分钟停止，最多 ${MAX_ATTACHED_MESSAGES} 条（超限自动截取，不报错）。其中视频与圆形视频只留一行标注、不带画面（GIF 不受影响；要看某条视频请直接回复它）`,
    '- 可选筛选 `-<条件>`（紧跟在参数后，不影响目标条数）：`-s` 仅被回复人；`-<人数>` 从被回复人起最多人数；`-<名字>/<名字>` 除被回复人外再指定成员（按 Telegram `first_name` 精确匹配）',
    '- `/chat <消息链接> [<消息链接>…]` — 回复某条消息，把本群链接所指消息**所在的整串对话**拼入当前上下文（长按消息 → 复制链接；仅支持本群链接，不支持 `-` 筛选；只拼接不触发回复，bot 用 👌 确认）',
    '- 参数与提问可写在文本消息或图片/视频说明（caption）中',
    '',
    '**使用示例**',
    '- `/chat 5 他们在说什么` — 拉取被回复消息及后续 4 条（共 5 条）并提问',
    '- `/chat 3 -s 解答一下` — 仅拉取被回复人共 3 条消息',
    '- `/chat 8 -3 他们三个人是什么关系` — 拉取最多 3 人的共 8 条消息',
    '- `/chat 5 -李四/王五 张三是不是大哥` — 仅拉取被回复人、李四、王五共 5 条消息',
    '- `/chat a -s 总结一下他说的` — 拉取被回复人后面的全部消息',
    '- `/chat r 刚才在吵什么` — 拉取最近一波聊天并提问',
    '- `/chat https://t.me/c/1234567890/5678` — 把该消息所在的整串对话拼入当前上下文',
    '</details>',
].join('\n');

const buildChatHelpMessage = (): RenderedMessage =>
    concatMessages(
        codeText('/chat'),
        plainText(' 仅在需要添加上下文时使用，平常直接回复或 '),
        plainText(botMentionText()),
        plainText(' 即可。\n'),
        renderTelegramMarkdown(CHAT_HELP_BODY)
    );

const ADD_HELP_MARKDOWN = [
    '`/add` 语法与 /chat 相同，但**只把消息加入上下文、不会触发新回复**（空闲时以 👌 确认）。',
    '若当前上下文**已有正在运行的回复**，/add 会作为插话直接注入进行中的回复。',
    '常用：回复消息发 `/add 5`、`/add a`、`/add <本群链接>`，或直接发 `/add r`。',
    '',
    '<details>',
    '**完整参数与筛选**',
    `- 回复消息发 \`/add <数字|a|all>\` — 将被回复消息及后续消息共 N 条加入上下文（\`a\` / \`all\` 加入后面全部，最多 ${MAX_ATTACHED_MESSAGES} 条），后面可附说明或写在图片/视频说明（caption）中`,
    `- \`/add r\` / \`/add recent\` — 从被回复消息（不回复则从最新消息）往前收集最近一波聊天（间隔超过 20 分钟停止，最多 ${MAX_ATTACHED_MESSAGES} 条；视频与圆形视频只留标注、不带画面）`,
    '- 可选筛选 `-<条件>`（不影响条数）：`-s` 仅被回复人、`-<人数>` 最多人数、`-<名字>/<名字>` 按 `first_name` 精确指定成员',
    '- `/add <本群链接> [<链接>…]` — 回复某条消息，把链接所指消息**所在的整串对话**拼入当前上下文（不支持 `-` 筛选）',
    '',
    '**使用示例**',
    '- `/add 5` — 把被回复消息及后续 4 条（共 5 条）加入上下文，不触发回复',
    '- `/add 1 补充一下背景` — 回复正在生成的消息或上下文树，仅补充说明（回复中则直接插话）',
    '- `/add r -s` — 把被回复人最近一波发言加入上下文',
    '- `/add https://t.me/c/1234567890/5678` — 把另一段对话拼入当前上下文（回复中则直接插话注入）',
    '</details>',
].join('\n');

const buildAddHelpMessage = (): RenderedMessage => renderTelegramMarkdown(ADD_HELP_MARKDOWN);

/**
 * Rows that may be attached: what sits between the target and the command.
 * `Op.gt` because the target itself reaches the context through this command's
 * `replyToId`, so it must not spend a slot; `Op.lt` because anything past the
 * command is not what the user was pointing at — without it a message arriving
 * while this query runs could still be swept in.
 */
const findCandidates = async (
    chatId: number,
    targetMessageId: number,
    commandMessageId: number,
    userScope: UserScope
): Promise<CandidateMessage[]> => {
    const rows = await listChatCommandSequentialCandidates({
        chatId,
        targetMessageId,
        commandMessageId,
        // Named scopes filter in SQL; a people *count* has to be applied in
        // order, so that one is filtered below.
        ...(userScope.type === 'named' ? { userNames: userScope.names } : {}),
        limit: MAX_SCANNED_ROWS,
    });

    if (rows.length === MAX_SCANNED_ROWS) {
        console.log(
            `[chat-command] scan capped at ${MAX_SCANNED_ROWS} rows after message ${targetMessageId}; anything further is left out`
        );
    }

    return rows;
};

/** `/chat 5` / `/chat a` / `/add 5` / `/add a`: the messages after the target, in order */
const handleSequentialSelection = async (
    ctx: Context,
    chatId: number,
    commandMessageId: number,
    targetMessageId: number,
    selection: SequentialSelection,
    userScope: UserScope,
    command: ChatCommandName
): Promise<ChatCommandOutcome> => {
    const candidates = await findCandidates(chatId, targetMessageId, commandMessageId, userScope);
    const selected = selectAttachedMessageIds(candidates, selection, userScope, commandMessageId);

    if (selected.length > MAX_ATTACHED_MESSAGES) {
        await sendBotNotice(ctx, `共查询到 ${selected.length} 条消息，超出${MAX_ATTACHED_MESSAGES}条，太多了！`);
        return { type: 'too-many', matched: selected.length };
    }

    // No rows to write for a pure 1-message command (`/chat 1` / `/add 1`): the
    // message row's own chatCommand marker is what tells the context builder.
    await saveMessageLinks(chatId, commandMessageId, selected);
    return command === 'add'
        ? { type: 'added', attached: selected.length }
        : { type: 'ready', attached: selected.length };
};

/** `/chat <link>` / `/add <link>`: splice other conversations in, tell the user about any that failed */
const handleLinkSelection = async (
    ctx: Context,
    chat: { id: number; username?: string },
    commandMessageId: number,
    targetMessageId: number,
    links: TelegramMessageLink[],
    command: ChatCommandName
): Promise<ChatCommandOutcome> => {
    const result = await attachLinkedConversations(chat, commandMessageId, targetMessageId, links);
    const problems = describeLinkProblems(result);
    if (problems !== null) {
        await sendBotNotice(ctx, problems);
    }
    if (result.attachedRoots <= 0) {
        return { type: 'declined' };
    }
    return command === 'add'
        ? { type: 'added', attached: result.attachedRoots }
        : { type: 'linked', attached: result.attachedRoots };
};

/**
 * Handle `/chat` and `/add`. Returns what happened so the caller can decide
 * whether to reply, interject, or acknowledge silently.
 */
export const dealChatCommand = async (ctx: Context): Promise<ChatCommandOutcome> => {
    if (!ctx.message || !ctx.chat) return { type: 'not-a-command' };
    const chat = ctx.chat;

    // Commands ride on a photo's caption just as well as on plain text
    const rawText = ctx.message.text ?? ctx.message.caption;
    const targetMessageId = ctx.message.reply_to_message?.message_id;
    const targetAuthor = ctx.message.reply_to_message?.from?.first_name || '';

    const parsed = parseChatCommand(rawText, targetAuthor);
    if (parsed.type === 'none') return { type: 'not-a-command' };

    const showHelp = async (command: ChatCommandName): Promise<ChatCommandOutcome> => {
        const message = command === 'add' ? buildAddHelpMessage() : buildChatHelpMessage();
        await sendMarkdownNotice(ctx, message);
        return { type: 'help-shown' };
    };
    if (parsed.type === 'invalid') return showHelp(parsed.command);

    const command: ChatCommandName = parsed.spec.command ?? 'chat';
    const { selection, userScope } = parsed.spec;
    const commandMessageId = ctx.message.message_id;

    return match(selection)
        .with({ type: 'recent' }, async () => {
            // The only mode that works without a reply target
            const attached = await attachRecentConversation({
                chatId: chat.id,
                commandMessageId,
                targetMessageId,
                userScope,
                maxMessages: MAX_ATTACHED_MESSAGES,
                maxScannedRows: MAX_SCANNED_ROWS,
            });
            return command === 'add'
                ? { type: 'added' as const, attached }
                : { type: 'ready' as const, attached };
        })
        .with({ type: 'link' }, async (linkSelection) =>
            targetMessageId === undefined
                ? showHelp(command)
                : handleLinkSelection(ctx, chat, commandMessageId, targetMessageId, linkSelection.links, command)
        )
        .with({ type: P.union('count', 'all') }, async (sequential) =>
            targetMessageId === undefined
                ? showHelp(command)
                : handleSequentialSelection(
                      ctx,
                      chat.id,
                      commandMessageId,
                      targetMessageId,
                      sequential,
                      userScope,
                      command
                  )
        )
        .exhaustive();
};
