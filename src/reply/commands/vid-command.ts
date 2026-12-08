/**
 * `/vid` and `/vidunsafe` — video generation through comfy-forward's MiniMax H3
 * workflows, with Grok writing the storyboard. See docs/2026-0810-0120.
 *
 * The user gives a rough idea; the H3 prompt format (timed shots, camera
 * motion, soundscape, speaker IDs) is nothing anyone should have to type by
 * hand, so the expansion happens here and is then shown to the user in a
 * collapsed quote — visible enough to learn from and tweak, quiet enough not to
 * flood the chat.
 *
 * Routed from chat-handler for the same reason `/pic` is: a reference image
 * arriving in the same update is still downloading when the update lands.
 */
import type { Api, Context } from 'grammy';
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import { formatErrorForUser } from '../../shared/errors.js';
import { to } from '../../shared/result.js';
import {
    isComfyConfigured,
    checkHealth,
    listWorkflows,
    mediaKindOfWorkflow,
} from '../../services/comfy-forward-service.js';
import {
    enhanceVideoPrompt,
    isH3EnhancerConfigured,
    H3PromptError,
} from '../../services/h3-prompt-service.js';
import {
    sendBotNoticeVia,
    sendMarkdownNoticeVia,
    updateBotNoticeVia,
} from '../../services/bot-notice-service.js';
import { boldText, codeText, plainText } from '../../telegram/formatters/entity-text.js';
import {
    editMarkdownVia,
    renderExpandableBlock,
    renderTelegramMarkdown,
    sendMarkdownVia,
    type MarkdownContent,
} from '../../telegram/markdown-message.js';
import { collectReferenceImages } from './reference-images.js';
import { parseVidCommand, type VidCommandSpec } from './vid-command-parser.js';
import { buildVideoRequest, planVideoGeneration, type VideoPlan } from './vid-request-builder.js';
import { runGeneration } from './generation-runner.js';
import { rememberAction } from './generation-actions.js';
import { buildRetryButton, buildRewriteButton } from './generation-buttons.js';

/** Telegram caps a message at 4096; leave room for the header and entities */
const MAX_STORYBOARD_DISPLAY = 3500;

const HELP_SUMMARY_MARKDOWN = [
    '🎬 **生成视频用法**',
    '- `/vid <想法>` — Grok 扩写分镜后交由 H3 出片；`/vidunsafe` 出片不打遮罩',
    '- 回复图片或写在图片说明里即可附带参考图（`ref2va` 最多 9 张，`fl2va` 两张锁首尾帧）',
    '- 例：`/vid -d=8 -ar=9:16 雨夜的香港街头，红色电车驶过`',
    '- 例：回复一张图 `/vid -mode=i2va 镜头缓缓推进，她转头看向窗外`',
].join('\n');

const HELP_FLAGS_MARKDOWN = [
    '可选参数写在想法前、中、后都行（`-名=值`，等号两边不能有空格）：',
    '- `-d=` / `-dur=` 秒数（1-15，默认 5）　`-ar=16:9`（1:4 到 4:1，支持小数如 `5:4`、`2.39:1`）',
    '- `-size=608x352`（64-4096 且为 32 的倍数）　`-mp=` 像素量（0.1-4）',
    '- `-steps=` 步数（Turbo 4-8，Base 1-100）　`-seed=` 种子　`-lora=` 强度（0-2）',
    '- `-ref=match|max`（参考图处理，max 更慢但更像）　`-sampler=`（仅 Base）　`-lowvram=1`',
    '- `-shots=` 分镜数（1-5）　`-raw=1` 我自己写好了 H3 提示词，跳过 Grok 扩写',
    '',
    '**两个正交开关**',
    '- `-w=` 采样方案：默认 Turbo（6 步，快），`-w=base` 用 24 步质量模式',
    '- `-mode=` 参考方式：`ref2va` 人物/画风参考（默认，最多 9 张）、`i2va` 锁第一帧、`fl2va` 两张图锁首尾帧、`t2va` 纯文本',
    '- `-ar` 写的是 宽:高（竖屏 `9:16`，超宽横屏 `21:9`）；仅 1 张参考图且未写 `-ar` / `-size` 时，画幅直接跟那张图走',
].join('\n');

/** The help ends with what the server currently offers, not a hardcoded list */
const buildHelpMessage = async (): Promise<RenderedMessage> => {
    const workflows = await listWorkflows();
    const videoWorkflows = workflows.filter(
        (workflow) => mediaKindOfWorkflow(workflow.kind) === 'video'
    );
    const workflowSection: RenderedMessage =
        videoWorkflows.length === 0
            ? plainText('（服务端当前没有出视频的工作流）')
            : concatMessages(
                  boldText('当前可用工作流'),
                  '\n',
                  ...videoWorkflows.flatMap((workflow, index) => [
                      ...(index > 0 ? ['\n'] : []),
                      plainText('• '),
                      codeText(workflow.id),
                      plainText(` — ${workflow.name}`),
                  ])
              );

    const detailsBody = concatMessages(
        renderTelegramMarkdown(HELP_FLAGS_MARKDOWN),
        '\n\n',
        workflowSection
    );

    return concatMessages(
        renderTelegramMarkdown(HELP_SUMMARY_MARKDOWN),
        '\n\n',
        renderExpandableBlock(detailsBody, '可选参数、模式与工作流')
    );
};

interface RunTarget {
    api: Api;
    chatId: number;
    /** The message everything replies to */
    userMessageId: number;
    /** Where reference images may be attached: the reply target and the command */
    sourceMessageIds: Array<number | undefined>;
    /** Telegram user who triggered `/vid` (for 30-day feature usage metrics) */
    triggerUserId?: number | null;
}

/**
 * Send a recorded plain-text outcome: an error or failure the user will read as
 * this command's answer. It stays in the chat, so a later context must be able
 * to quote it and a reaction on it must resolve.
 */
const replyWithOutcome = async (target: RunTarget, text: string): Promise<void> => {
    await sendBotNoticeVia(target.api, target.chatId, target.userMessageId, text, {
        reply_parameters: { message_id: target.userMessageId },
    });
};

/** Recorded entity-rendered outcome (e.g. bad flag + `/vid` inline-code hint) */
const replyWithMarkdownOutcome = async (
    target: RunTarget,
    content: MarkdownContent
): Promise<void> => {
    await sendMarkdownNoticeVia(target.api, target.chatId, target.userMessageId, content, {
        reply_parameters: { message_id: target.userMessageId },
    });
};

/**
 * Usage help and ignored-flag hints: visible, but normal-operation guidance,
 * not an outcome — deliberately not recorded (design §6.3/§6.4 spirit: only
 * text a user could take as the command's answer becomes context).
 */
const replyWithHint = async (target: RunTarget, content: MarkdownContent): Promise<void> => {
    await to(
        sendMarkdownVia(target.api, target.chatId, content, {
            reply_parameters: { message_id: target.userMessageId },
        })
    );
};

/** Whether this message is a vid command at all (chat-handler's routing gate) */
export const checkVidCommand = (ctx: Context): boolean =>
    parseVidCommand(ctx.message?.text ?? ctx.message?.caption).type !== 'none';

/**
 * The storyboard, folded away via Telegram `expandable_blockquote` entities.
 * It is 400 words of English prose that most of the group does not want to
 * scroll past, but the person who asked for the video does want to be able to
 * read, correct and re-use with `-raw=1`.
 */
const storyboardMessage = (storyboard: string): RenderedMessage => {
    const shown =
        storyboard.length > MAX_STORYBOARD_DISPLAY
            ? `${storyboard.slice(0, MAX_STORYBOARD_DISPLAY)}…`
            : storyboard;
    return concatMessages(boldText('🎬 分镜'), '\n', renderExpandableBlock(plainText(shown)));
};

interface Storyboard {
    prompt: string;
    /** Set when Grok failed and the user's own words are being sent instead */
    degradedReason?: string;
}

/**
 * Ask Grok for a storyboard, and post it. A failure here is not fatal: a minute
 * of the user's waiting has already been spent, and H3 does accept plain
 * English, so their own words go through with an explanation attached.
 */
const writeStoryboard = async (
    target: RunTarget,
    spec: VidCommandSpec,
    plan: VideoPlan,
    replan: () => Promise<void>
): Promise<Storyboard> => {
    // Progress only: the storyboard edit replaces it, so it is never recorded
    const noticeResult = await to(
        target.api.sendMessage(target.chatId, '🎬 正在写分镜…', {
            reply_parameters: { message_id: target.userMessageId },
        })
    );
    const noticeId = noticeResult[1]?.message_id;

    const [error, storyboard] = await to(
        enhanceVideoPrompt({
            brief: spec.brief,
            mode: plan.mode,
            durationSeconds: plan.durationSeconds,
            aspectRatio: plan.sendAspectRatio ? plan.aspectRatio : null,
            shots: plan.shots,
            referenceImages: plan.referenceImages,
        })
    );

    const rewriteMarkup = buildRewriteButton(rememberAction(replan));

    if (error) {
        const reason = error instanceof H3PromptError ? error.userReason : formatErrorForUser(error);
        console.warn('[vid] storyboard failed, falling back to the raw brief:', error.message);
        // A plain-text failure notice: it stays in the chat, so record it
        const text = `⚠️ ${reason}，直接用你的原话生成`;
        if (noticeId === undefined) {
            await sendBotNoticeVia(target.api, target.chatId, target.userMessageId, text, {
                reply_parameters: { message_id: target.userMessageId },
                reply_markup: rewriteMarkup,
            });
        } else {
            const [editError] = await to(
                target.api.editMessageText(target.chatId, noticeId, text, {
                    reply_markup: rewriteMarkup,
                })
            );
            if (editError === null) {
                await updateBotNoticeVia(
                    target.api,
                    target.chatId,
                    noticeId,
                    text,
                    target.userMessageId
                );
            }
        }
        return { prompt: spec.brief, degradedReason: reason };
    }

    // The storyboard is deliberately NOT recorded: it is mid-flow content, not
    // an outcome the user replies to as the command's answer
    const message = storyboardMessage(storyboard);
    if (noticeId === undefined) {
        await to(
            sendMarkdownVia(target.api, target.chatId, message, {
                reply_parameters: { message_id: target.userMessageId },
                reply_markup: rewriteMarkup,
            })
        );
    } else {
        await to(
            editMarkdownVia(target.api, target.chatId, noticeId, message, {
                reply_markup: rewriteMarkup,
            })
        );
    }

    return { prompt: storyboard };
};

const startRun = async (target: RunTarget, spec: VidCommandSpec): Promise<void> => {
    const referenceImages = await collectReferenceImages(target.chatId, target.sourceMessageIds);

    const planned = planVideoGeneration({
        spec,
        workflows: await listWorkflows(),
        referenceImages,
    });
    if (!planned.ok) {
        await replyWithOutcome(target, planned.reason);
        return;
    }
    const { plan } = planned;

    if (spec.negativeIgnored) {
        await replyWithHint(
            target,
            concatMessages(plainText('H3 不吃负面提示词，'), codeText('-:'), plainText(' 后面的内容已经忽略'))
        );
    }
    if (plan.extraReferenceImages > 0) {
        const total = plan.extraReferenceImages + plan.referenceImages.length;
        await replyWithHint(
            target,
            concatMessages(
                plainText(`这条消息里有 ${total} 张图，`),
                codeText(plan.workflow.id),
                plainText(` 只吃前 ${plan.referenceImages.length} 张`)
            )
        );
    }

    // Pressing ✍️ redoes everything from the idea — including re-reading the
    // reference images, which is why they were never kept in memory
    const replan = (): Promise<void> => startRun(target, spec);

    let storyboard: Storyboard = { prompt: spec.brief };
    if (!spec.raw) {
        if (!isH3EnhancerConfigured()) {
            await replyWithHint(
                target,
                concatMessages(
                    plainText('没有配置 Grok，直接用你的原话生成（想自己写分镜可以加 '),
                    codeText('-raw=1'),
                    plainText('）')
                )
            );
        } else {
            // Check the box is up BEFORE spending a minute on a storyboard for
            // a video that cannot be made
            const health = await checkHealth();
            if (!health.ok) {
                await sendBotNoticeVia(
                    target.api,
                    target.chatId,
                    target.userMessageId,
                    health.reason ?? '生成服务未启动',
                    {
                        reply_parameters: { message_id: target.userMessageId },
                        reply_markup: buildRetryButton(rememberAction(replan)),
                    }
                );
                return;
            }
            storyboard = await writeStoryboard(target, spec, plan, replan);
        }
    }

    const request = buildVideoRequest(plan, spec, storyboard.prompt);

    console.log('[vid] submitting', {
        workflow: request.workflow,
        mode: plan.mode,
        promptLength: request.prompt.length,
        images: plan.referenceImages.length,
        imageFields: ['input_image', 'first_frame', 'last_frame', 'reference_images'].filter(
            (field) => Reflect.get(request, field) !== undefined
        ),
        degraded: storyboard.degradedReason,
        options: request.options,
        spoiler: spec.spoiler,
    });

    await runGeneration({
        api: target.api,
        chatId: target.chatId,
        userMessageId: target.userMessageId,
        kind: 'video',
        request,
        spoiler: spec.spoiler,
        workflowName: plan.workflow.name,
        triggerUserId: target.triggerUserId ?? null,
    });
};

/**
 * Handle a vid command. Assumes `checkVidCommand` already said yes; never
 * throws (chat-handler runs it detached from grammy's error handling).
 */
export const handleVidCommand = async (ctx: Context): Promise<void> => {
    if (!ctx.message || !ctx.chat) return;

    const target: RunTarget = {
        api: ctx.api,
        chatId: ctx.chat.id,
        userMessageId: ctx.message.message_id,
        sourceMessageIds: [ctx.message.reply_to_message?.message_id, ctx.message.message_id],
        triggerUserId: ctx.from?.id ?? null,
    };

    if (!isComfyConfigured()) {
        await replyWithOutcome(target, '生成服务未配置');
        return;
    }

    const parsed = parseVidCommand(ctx.message.text ?? ctx.message.caption);
    if (parsed.type === 'none') return;

    // One wrong parameter used to bury the answer under the whole help text
    if (parsed.type === 'invalid') {
        await replyWithMarkdownOutcome(
            target,
            concatMessages(plainText(parsed.reason), '\n\n完整用法：单独发一条 ', codeText('/vid'))
        );
        return;
    }

    if (!parsed.spec.brief) {
        // The usage help answers "how do I use this", not what became of a run
        await replyWithHint(target, await buildHelpMessage());
        return;
    }

    const [error] = await to(startRun(target, parsed.spec));
    if (error) {
        console.error('[vid] unhandled failure:', error);
        await replyWithOutcome(target, `生成视频失败：${formatErrorForUser(error)}`);
    }
};
