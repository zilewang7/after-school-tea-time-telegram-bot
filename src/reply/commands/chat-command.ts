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
import { match, P } from 'ts-pattern';
import { getBotUserNameRaw } from '../../config/bot-identity.js';
import { listChatCommandSequentialCandidates } from '../../db/queries/chat-command-queries.js';
import { saveMessageLinks } from '../../db/queries/context-queries.js';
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
import { sendBotNotice } from '../../services/bot-notice-service.js';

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

const buildChatHelpText = (): string => `\`/chat\` 仅在需要添加上下文时使用，如无此需求请直接回复或者 @${getBotUserNameRaw()} 发送消息

用法:
在回复消息时添加参数, 最后可以加上你要告诉 ai 的内容
\`/chat [数字|a]\` 将被回复的消息及后面的\`[数字]\`条消息的上下文添加到会话中，如果是 a（或 all）则将后面的所有消息都添加到会话中（bot 自己的消息，包括 /model、/help、/chat 这类命令回复，同样算消息、会一起进入上下文）
\`/chat r\` 收集最近一波聊天：从被回复的消息往上（不回复任何消息时从最新一条往上），相邻两条消息间隔超过 20 分钟就停止，最多 ${MAX_ATTACHED_MESSAGES} 条（超出自动截取，不报错）。其中的视频与圆形视频消息只留一行标注、不带画面（GIF 动图不受影响；要看某条视频请直接回复它）
\`/chat [数字|a|r]\` -[可选参数] 第二个参数为可选参数，筛选后不会影响要添加的消息条数
    \`s\`(single) 仅被回复的人的消息
    \`[数字]\` 加到上下文的用户人数，从被回复的人往下查找递增
    \`[firstName]\` 除被回复人外还要加到上下文的用户的前半部分名字，如果有多个用 \`/\` 分隔
\`/chat <消息链接> [<消息链接>…]\` 回复某条消息，把链接所指消息**所在的整串对话**拼进被回复的对话（长按消息 → 复制链接；只接受本群链接）。只做拼接、不触发回复，bot 用 👌 确认；之后照常回复/@ 即可看到拼接后的上下文
如果只想把消息加入上下文、不触发新回复（或在当前回复进行中插话），请使用 \`/add\`

用例:
\`/chat 5 他们在说什么\` 将被回复的消息及后面的 4 条消息添加到上下文中
\`/chat 3 -s 解答一下\` 将被回复的人的消息及他后面的 2 条消息添加到上下文中
\`/chat 8 -3 他们三个人是什么关系\` 将被回复的消息以及后面出现的总共最多 3 人的共 8 条消息的添加到上下文中
\`/chat 5 -李四/王五 张三是不是大哥\` 将被回复人以及李四、王五的消息共计5条消息添加到上下文中
\`/chat a -s 总结一下他说的\` 将被回复消息的回复人的下面所有消息添加到上下文中
\`/chat r 刚才在吵什么\` 将最近一波聊天添加到上下文中
\`/chat https://t.me/c/1234567890/5678\` 将那条消息所在的对话拼到被回复的对话里`;

const buildAddHelpText = (): string => `\`/add\` 用法与 \`/chat\` 相同，用于把消息链接/挂载到当前上下文树中，但**不会开启新的 AI 回复**（正常情况下 bot 仅用 👌 确认）。
如果当前上下文中**已有正在运行的回复**，\`/add\` 会作为插话直接注入正在进行的回复中。

用法:
在回复消息时添加参数，最后可选附上说明或媒体（也可写在图片/视频说明中）
\`/add [数字|a]\` 将被回复的消息及后面的\`[数字]\`条消息加入上下文，\`a\`（或 \`all\`）加入后面的全部消息（最多 ${MAX_ATTACHED_MESSAGES} 条）
\`/add r\` 收集最近一波聊天：从被回复的消息往上（不回复任何消息时从最新一条往上），相邻两条消息间隔超过 20 分钟停止，最多 ${MAX_ATTACHED_MESSAGES} 条（其中视频与圆形视频只留标注、不带画面）
\`/add [数字|a|r]\` -[可选参数] 筛选用户，不影响最终条数：\`-s\`（仅被回复人）、\`-[数字]\`（最多人数）、\`-[名字/名字]\`（指定成员）
\`/add <消息链接> [<消息链接>…]\` 回复某条消息，把本群链接所指消息**所在的整串对话**拼入当前上下文

用例:
\`/add 5\` 将被回复的消息及后面的 4 条消息加入上下文，不触发回复
\`/add 1 补充一下背景\` 回复正在生成的消息或上下文树，仅补充说明（回复中则直接插话）
\`/add r -s\` 将被回复人最近一波发言加入上下文
\`/add https://t.me/c/1234567890/5678\` 将另一段对话拼入当前上下文（回复中则直接插话注入）`;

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
        const text = command === 'add' ? buildAddHelpText() : buildChatHelpText();
        await sendBotNotice(ctx, text, { parse_mode: 'Markdown' });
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
