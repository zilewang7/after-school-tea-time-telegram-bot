/**
 * Offline cases for `/pic` command parsing, workflow selection, and async
 * ComfyUI job submission, polling, delivery, and failure reporting.
 *
 * Run: pnpm test:offline pic-generation
 */
import type { Transformer } from 'grammy';
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    type CaseResult,
    type OfflineDb,
} from './harness.mts';
import { createFakeTelegram } from './fake-telegram.mts';
import { seedMessage as seedMessageWithDb, type SeedMessageOptions } from './support/seed-message.mts';
import { startStubServer } from './support/stub-server.mts';

/** The comfy-forward stub the /pic runner case runs against */
const comfyStub = await startStubServer();

// The /pic parser decides whether `/cmd@Name` is addressed to us
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.COMFY_FORWARD_URL = comfyStub.url;
// Read on each poll; the production 2 s interval would make the suite wait
process.env.COMFY_FAST_POLL_MS = '20';

const db: OfflineDb = await setupOfflineDb();
const { Message } = db;
const seedMessage = (options?: SeedMessageOptions): Promise<number> => seedMessageWithDb(db, options);

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: '/pic parameters are parsed by the documented syntax',
        body: async () => {
            const { parsePicCommand } = await import(
                '../../src/reply/commands/pic-command-parser.js'
            );
            const parse = parsePicCommand;
            /** The spec, or a marker so a failed parse reads clearly in the message */
            const specOf = (text: string) => {
                const result = parse(text);
                return result.type === 'valid' ? result.spec : null;
            };

            expect(parse('随便一句话').type === 'none', 'ordinary text is not a pic command');
            expect(parse('/picture of a cat').type === 'none', 'a longer word is not /pic');
            expect(
                parse('/picbanana 一只猫').type === 'none' && parse('/picgpt 一只猫').type === 'none',
                'the LLM image commands are not swallowed by /pic'
            );
            expect(
                parse('/pic@AfterSchoolTeatimeBot 猫').type === 'valid',
                'the @form addressed to us is ours'
            );
            expect(
                parse('/pic@SomeOtherBot 猫').type === 'none',
                'a command addressed to another bot is left alone'
            );

            expect(specOf('/pic 一只猫')?.spoiler === true, '/pic masks the result');
            expect(specOf('/picunsafe 一只猫')?.spoiler === false, '/picunsafe does not');
            expect(
                specOf('/picunsafe 一只猫')?.prompt === '一只猫',
                'and both read the same prompt'
            );
            expect(specOf('/pic')?.prompt === '', 'a bare /pic parses with an empty prompt');

            const withFlags = specOf('/pic -steps=20 -seed=42 -size=1344x768 屋顶上的猫');
            expect(
                withFlags?.options.steps === 20 && withFlags.options.seed === 42,
                `leading flags become options (got ${JSON.stringify(withFlags?.options)})`
            );
            expect(
                withFlags?.options.width === 1344 && withFlags.options.height === 768,
                '-size= splits into width and height'
            );
            expect(withFlags?.prompt === '屋顶上的猫', 'and the rest is the prompt');

            expect(specOf('/pic -w=flux2 猫')?.workflowQuery === 'flux2', '-w= is kept aside');
            expect(
                specOf('/pic -w=flux2 猫')?.options.w === undefined,
                'and does not leak into the options'
            );

            // A prompt is free text: hyphens in it must not be read as flags
            expect(
                specOf('/pic 一只 anime-style 的猫')?.prompt === '一只 anime-style 的猫',
                'a hyphen inside the prompt is left alone'
            );
            expect(
                specOf('/pic -这不是参数 猫')?.prompt === '-这不是参数 猫',
                'parsing stops at the first token that is not -key=value'
            );

            const negative = specOf('/pic 一只猫 -: 模糊, 多手指');
            expect(
                negative?.prompt === '一只猫' && negative.negativePrompt === '模糊, 多手指',
                `-: splits off the negative prompt (got ${JSON.stringify(negative)})`
            );
            expect(negative?.negativePromptOverride === false, 'and -: does not override');
            expect(
                specOf('/pic 一只猫 -!: 模糊')?.negativePromptOverride === true,
                'while -!: does'
            );

            for (const bad of ['/pic -steps=abc 猫', '/pic -n=9 猫', '/pic -size=10x10 猫', '/pic -ar=tall 猫', '/pic -zzz=1 猫']) {
                const result = parse(bad);
                expect(result.type === 'invalid', `\`${bad}\` is rejected with a reason`);
            }
        },
    },
    {
        name: 'the pic workflow follows the reference image',
        body: async () => {
            const { buildGenerationRequest } = await import(
                '../../src/reply/commands/pic-request-builder.js'
            );
            const { parsePicCommand } = await import(
                '../../src/reply/commands/pic-command-parser.js'
            );

            const workflows = [
                {
                    id: 'z-image-turbo',
                    name: 'Z-Image Turbo 文生图',
                    kind: 'text-to-image',
                    input_image_required: false,
                    default_options: {},
                },
                {
                    id: 'flux2-klein-9b-base-edit',
                    name: 'FLUX.2 Klein 9B',
                    kind: 'image-edit',
                    input_image_required: true,
                    default_options: {},
                },
                // The same list carries video workflows since 2.3.0
                {
                    id: 'minimax-h3-turbo',
                    name: 'MiniMax H3 Turbo 文生视频',
                    kind: 'text-to-video',
                    input_image_required: false,
                    default_options: {},
                },
            ];

            const build = (text: string, referenceImages: string[] = []) => {
                const parsed = parsePicCommand(text);
                if (parsed.type !== 'valid') throw new Error(`\`${text}\` did not parse`);
                return buildGenerationRequest({ spec: parsed.spec, workflows, referenceImages });
            };

            const plain = build('/pic 一只猫');
            expect(
                plain.ok && plain.request.workflow === 'z-image-turbo',
                'no reference image → the text-to-image workflow'
            );
            expect(
                plain.ok && plain.request.input_image === undefined,
                'and nothing is sent as input_image'
            );
            expect(
                plain.ok && typeof plain.request.options?.seed === 'number',
                'a seed is always sent, so the caption is reproducible'
            );

            const edited = build('/pic 改成夜景', ['QUJD']);
            expect(
                edited.ok && edited.request.workflow === 'flux2-klein-9b-base-edit',
                'a reference image → the image-edit workflow, no command change needed'
            );
            expect(
                edited.ok && edited.request.input_image?.data === 'QUJD',
                'and it rides along as input_image'
            );

            const twoImages = build('/pic 改成夜景', ['QUJD', 'RUZH']);
            expect(
                twoImages.ok && twoImages.extraReferenceImages === 1,
                'the caller is told when extra images were ignored (the API takes one)'
            );

            const forced = build('/pic -w=z-image 一只猫', ['QUJD']);
            expect(
                forced.ok && forced.request.workflow === 'z-image-turbo',
                '-w= overrides the automatic choice, by unique id prefix'
            );

            const missingImage = build('/pic -w=flux2 一只猫');
            expect(
                !missingImage.ok && missingImage.reason.includes('参考图'),
                'an image-edit workflow without an image is refused before any request'
            );

            const videoWorkflow = build('/pic -w=minimax 一只猫');
            expect(
                !videoWorkflow.ok && videoWorkflow.reason.includes('/vid'),
                `pointing -w= at a video workflow says which command to use (got ${videoWorkflow.ok ? 'ok' : videoWorkflow.reason})`
            );

            const unknown = build('/pic -w=nope 一只猫');
            expect(
                !unknown.ok && unknown.reason.includes('nope'),
                'an unknown -w= names what is actually available'
            );

            const noPrompt = build('/pic -steps=20');
            expect(!noPrompt.ok, 'an empty prompt is refused (the API requires one)');

            // 20 MiB decoded is the documented cap; 4 base64 chars = 3 bytes
            const oversized = build('/pic 改成夜景', ['A'.repeat(28 * 1024 * 1024)]);
            expect(
                !oversized.ok && oversized.reason.includes('20 MiB'),
                'an oversized reference image is refused locally, not by a 413'
            );

            const negative = build('/pic 一只猫 -!: 模糊');
            expect(
                negative.ok && negative.request.negative_prompt_override === true,
                '-!: reaches the request as negative_prompt_override'
            );
        },
    },
    {
        // The whole async path the old synchronous /generate could not survive.
        name: 'a pic job is submitted, polled and delivered',
        body: async () => {
            const { forgetWorkflows } = await import('../../src/services/comfy-forward-service.js');
            const { runGeneration } = await import(
                '../../src/reply/commands/generation-runner.js'
            );
            const { forgetAllJobs } = await import('../../src/reply/commands/generation-job-store.js');

            const PNG_BYTES = Buffer.from('89504e470d0a1a0a', 'hex');
            const pollPaths: string[] = [];
            let submittedBody: Record<string, unknown> = {};
            /** Statuses handed out in order, so the poller sees a real transition */
            let statuses = ['running', 'succeeded'];

            comfyStub.handle((request, response) => {
                const path = request.url ?? '';
                const json = (body: unknown, status = 200): void => {
                    response.writeHead(status, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify(body));
                };

                if (path === '/health') {
                    json({ status: 'ok', comfyui: 'available', queue: { running: 0, pending: 0 } });
                    return;
                }
                if (path === '/v1/workflows') {
                    json({
                        success: true,
                        workflows: [{
                            id: 'z-image-turbo',
                            name: 'Z-Image Turbo 文生图',
                            kind: 'text-to-image',
                            input_image_required: false,
                            default_options: {},
                        }],
                    });
                    return;
                }
                if (path === '/v1/generations' && request.method === 'POST') {
                    const chunks: Buffer[] = [];
                    request.on('data', (chunk: Buffer) => chunks.push(chunk));
                    request.on('end', () => {
                        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString());
                        submittedBody =
                            typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
                                ? Object.fromEntries(Object.entries(parsed))
                                : {};
                        json({ success: true, id: 'job-1', status: 'queued' }, 202);
                    });
                    return;
                }
                if (path === '/v1/generations/job-1/images/0') {
                    response.writeHead(200, { 'Content-Type': 'image/png' });
                    response.end(PNG_BYTES);
                    return;
                }
                if (path === '/v1/generations/job-1') {
                    pollPaths.push(path);
                    const status = statuses.shift() ?? 'succeeded';
                    json({
                        success: true,
                        id: 'job-1',
                        status,
                        images: status === 'succeeded'
                            ? [{ index: 0, filename: 'out.png', url: '/v1/generations/job-1/images/0' }]
                            : [],
                        error: status === 'failed' ? 'CUDA out of memory' : undefined,
                    });
                    return;
                }
                json({ error: 'not found' }, 404);
            });

            const telegram = createFakeTelegram();
            let photoMessageId = 0;
            const captureSentPhotoId: Transformer = async (previous, method, payload, signal) => {
                const response = await previous(method, payload, signal);
                if (
                    method === 'sendPhoto' &&
                    response.ok &&
                    typeof response.result === 'object' &&
                    response.result !== null &&
                    'message_id' in response.result &&
                    typeof response.result.message_id === 'number'
                ) {
                    photoMessageId = response.result.message_id;
                }
                return response;
            };
            telegram.api.config.use(captureSentPhotoId);

            const editedTexts = (): string[] =>
                telegram
                    .callsOf('editMessageText')
                    .map((call) => (typeof call.payload.text === 'string' ? call.payload.text : ''));

            try {
                forgetWorkflows();
                forgetAllJobs();
                const userMessageId = await seedMessage({ text: '/pic 一只猫' });

                await runGeneration({
                    api: telegram.api,
                    chatId: OFFLINE_CHAT_ID,
                    userMessageId,
                    kind: 'image',
                    request: {
                        workflow: 'z-image-turbo',
                        prompt: '一只猫',
                        options: { seed: 4242 },
                    },
                    spoiler: true,
                    workflowName: 'Z-Image Turbo 文生图',
                });

                expect(
                    submittedBody.workflow === 'z-image-turbo' && submittedBody.prompt === '一只猫',
                    `the job is submitted with the request body (got ${JSON.stringify(submittedBody)})`
                );
                expect(pollPaths.length >= 2, `the job is polled until it settles (${pollPaths.length} polls)`);
                expect(
                    editedTexts().some((text) => text.includes('生成中')),
                    `the placeholder reports progress (got ${JSON.stringify(editedTexts())})`
                );
                const sentPhotos = telegram.callsOf('sendPhoto');
                const firstPhoto = sentPhotos[0]?.payload;
                expect(sentPhotos.length === 1, 'one picture is sent');
                expect(firstPhoto?.has_spoiler === true, 'and /pic masked it');
                expect(
                    typeof firstPhoto?.caption === 'string' && firstPhoto.caption.includes('seed 4242'),
                    `the caption carries the seed (got ${JSON.stringify(firstPhoto?.caption)})`
                );
                expect(Boolean(firstPhoto?.reply_markup), 'with a 🎲 reroll button on it');
                expect(telegram.callsOf('deleteMessage').length === 1, 'and the placeholder is cleaned up');
                const picActions = telegram.callsOf('sendChatAction').map((call) => call.payload.action);
                expect(
                    picActions.includes('upload_photo'),
                    `/pic sends upload_photo chat action (got ${JSON.stringify(picActions)})`
                );

                const stored = await Message.findOne({
                    where: { chatId: OFFLINE_CHAT_ID, messageId: photoMessageId },
                });
                const { getCachedMedia } = await import('../../src/services/media-cache-service.js');
                const cachedPic = stored?.fileUniqueId ? await getCachedMedia(stored.fileUniqueId) : null;
                expect(
                    stored?.file === null && cachedPic?.data?.equals(PNG_BYTES) === true,
                    'the picture is stored via media_cache, so the next /pic can use it as a reference'
                );

                // A backend failure has to reach the user, not just the log
                statuses = ['failed'];
                telegram.reset();
                await runGeneration({
                    api: telegram.api,
                    chatId: OFFLINE_CHAT_ID,
                    userMessageId,
                    kind: 'image',
                    request: { workflow: 'z-image-turbo', prompt: '一只猫', options: {} },
                    spoiler: true,
                    workflowName: 'Z-Image Turbo 文生图',
                });
                expect(
                    editedTexts().some((text) => text === '生成失败：生成服务返回异常，请稍后重试'),
                    `a failed job reports a sanitized Chinese failure (got ${JSON.stringify(editedTexts())})`
                );
            } finally {
                comfyStub.reset();
                forgetWorkflows();
                forgetAllJobs();
            }
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
await comfyStub.close();
reportResults(results);
