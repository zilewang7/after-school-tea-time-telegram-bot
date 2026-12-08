/**
 * `/pic` and `/picunsafe` — image generation through comfy-forward.
 *
 * One command instead of one-per-model: the workflow follows from whether the
 * message carries a reference image, which the message already tells us. See
 * docs/2026-0807-1701.
 *
 * Routed from chat-handler (not `bot.command()`) so it inherits the wait for
 * in-flight media: when the picture and the command arrive together, the file
 * is still downloading when the update lands, and collecting reference images
 * any earlier would find nothing.
 */
import type { Context } from 'grammy';
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import { formatErrorForUser } from '../../shared/errors.js';
import { to } from '../../shared/result.js';
import {
    isComfyConfigured,
    listWorkflows,
    mediaKindOfWorkflow,
} from '../../services/comfy-forward-service.js';
import { sendBotNotice, sendMarkdownNotice } from '../../services/bot-notice-service.js';
import { boldText, codeText, plainText } from '../../telegram/formatters/entity-text.js';
import {
    renderExpandableBlock,
    renderTelegramMarkdown,
    replyMarkdown,
    type MarkdownContent,
} from '../../telegram/markdown-message.js';
import { collectReferenceImages } from './reference-images.js';
import { parsePicCommand, type PicCommandSpec } from './pic-command-parser.js';
import { buildGenerationRequest } from './pic-request-builder.js';
import { runGeneration } from './generation-runner.js';

const HELP_SUMMARY_MARKDOWN = [
    '🎨 **生图用法**',
    '- `/pic <提示词>` — 文生图；回复图片或写在图片说明里为图生图',
    '- `/picunsafe` 与 /pic 相同，仅出图不打遮罩；出视频用 /vid',
    '- 例：`/pic -steps=20 -size=1344x768 屋顶上的三花猫 -: 模糊`',
].join('\n');

const HELP_FLAGS_MARKDOWN = [
    '可选参数写在提示词前、中、后都行（`-名=值`，等号两边不能有空格）：',
    '- `-w=` 工作流（支持前缀/子串）　`-seed=` 种子（≥0 整数）',
    '- `-steps=` 步数（1-100）　`-cfg=` 引导强度（0-100）　`-n=` 张数（1-8）',
    '- `-size=1024x1024`（长宽 64-4096）　`-ar=auto|input|landscape`',
    '- `-mp=` 参考图缩放（0.1-4）　`-sampler=` 采样器　`-scheduler=` 调度器',
    '- `-: 负面词`　`-!: 负面词`（不拼接内置负面词，仅 Z-Image）',
].join('\n');

/** The help ends with what the server currently offers, not a hardcoded list */
const buildHelpMessage = async (): Promise<RenderedMessage> => {
    const workflows = await listWorkflows();
    // The server also offers video workflows now; those belong to /vid
    const imageWorkflows = workflows.filter(
        (workflow) => mediaKindOfWorkflow(workflow.kind) === 'image'
    );
    const workflowSection: RenderedMessage =
        imageWorkflows.length === 0
            ? plainText('（服务端当前没有出图的工作流）')
            : concatMessages(
                  boldText('当前可用工作流'),
                  '\n',
                  ...imageWorkflows.flatMap((workflow, index) => [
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
        renderExpandableBlock(detailsBody, '可选参数与工作流')
    );
};

/** Recorded plain-text outcome (errors/failures) visible to later context */
const replyWithOutcome = async (ctx: Context, text: string): Promise<void> => {
    if (!ctx.message) return;
    await sendBotNotice(ctx, text, {
        reply_parameters: { message_id: ctx.message.message_id },
    });
};

/** Recorded entity-rendered outcome (e.g. bad flag + `/pic` inline-code hint) */
const replyWithMarkdownOutcome = async (ctx: Context, content: MarkdownContent): Promise<void> => {
    if (!ctx.message) return;
    await sendMarkdownNotice(ctx, content, {
        reply_parameters: { message_id: ctx.message.message_id },
    });
};

/** Usage help and extra-image guidance: visible, deliberately not recorded */
const replyWithHint = async (ctx: Context, content: MarkdownContent): Promise<void> => {
    if (!ctx.message) return;
    await to(
        replyMarkdown(ctx, content, {
            reply_parameters: { message_id: ctx.message.message_id },
        })
    );
};

/** Whether this message is a pic command at all (chat-handler's routing gate) */
export const checkPicCommand = (ctx: Context): boolean =>
    parsePicCommand(ctx.message?.text ?? ctx.message?.caption).type !== 'none';

const startRun = async (ctx: Context, spec: PicCommandSpec): Promise<void> => {
    if (!ctx.message || !ctx.chat) return;

    const chatId = ctx.chat.id;
    const userMessageId = ctx.message.message_id;

    const referenceImages = await collectReferenceImages(chatId, [
        ctx.message.reply_to_message?.message_id,
        userMessageId,
    ]);

    const built = buildGenerationRequest({
        spec,
        workflows: await listWorkflows(),
        referenceImages,
    });

    if (!built.ok) {
        await replyWithOutcome(ctx, built.reason);
        return;
    }

    console.log('[pic] submitting', {
        workflow: built.request.workflow,
        promptLength: built.request.prompt.length,
        hasReference: Boolean(built.request.input_image),
        options: built.request.options,
        spoiler: spec.spoiler,
    });

    if (built.extraReferenceImages > 0) {
        await replyWithHint(
            ctx,
            plainText(`这条消息里有 ${built.extraReferenceImages + 1} 张图，只有第 1 张会作为参考图`)
        );
    }

    await runGeneration({
        api: ctx.api,
        chatId,
        userMessageId,
        kind: 'image',
        request: built.request,
        spoiler: spec.spoiler,
        workflowName: built.workflow.name,
        triggerUserId: ctx.from?.id ?? null,
    });
};

/**
 * Handle a pic command. Assumes `checkPicCommand` already said yes; never
 * throws (chat-handler runs it detached from grammy's error handling).
 */
export const handlePicCommand = async (ctx: Context): Promise<void> => {
    if (!ctx.message || !ctx.chat) return;

    if (!isComfyConfigured()) {
        await replyWithOutcome(ctx, '生成服务未配置');
        return;
    }

    const parsed = parsePicCommand(ctx.message.text ?? ctx.message.caption);
    if (parsed.type === 'none') return;

    // One wrong parameter used to bury the answer under the whole help text
    if (parsed.type === 'invalid') {
        await replyWithMarkdownOutcome(
            ctx,
            concatMessages(plainText(parsed.reason), '\n\n完整用法：单独发一条 ', codeText('/pic'))
        );
        return;
    }

    if (!parsed.spec.prompt) {
        await replyWithHint(ctx, await buildHelpMessage());
        return;
    }

    const [error] = await to(startRun(ctx, parsed.spec));
    if (error) {
        console.error('[pic] unhandled failure:', error);
        await replyWithOutcome(ctx, `生图失败：${formatErrorForUser(error)}`);
    }
};
