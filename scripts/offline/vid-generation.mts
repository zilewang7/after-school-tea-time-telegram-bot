/**
 * Offline cases for `/vid` command parsing, reference-image aspect ratio
 * inference, H3 workflow & mode planning, Grok storyboard enhancement, and
 * async video delivery.
 *
 * Run: pnpm test:offline vid-generation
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

/** The comfy-forward stub the /vid runner case runs against */
const comfyStub = await startStubServer();

/** The xAI-shaped stub the storyboard case runs against */
const grokStub = await startStubServer();

// The /vid parser decides whether `/cmd@Name` is addressed to us
process.env.BOT_USER_NAME = 'AfterSchoolTeatimeBot';
process.env.COMFY_FORWARD_URL = comfyStub.url;
// Read on each poll; the production 2 s interval would make the suite wait
process.env.COMFY_FAST_POLL_MS = '20';
process.env.GROK_API_URL = `${grokStub.url}/v1`;
process.env.GROK_API_KEY = 'offline-stub';

const db: OfflineDb = await setupOfflineDb();
const { Message } = db;
const seedMessage = (options?: SeedMessageOptions): Promise<number> => seedMessageWithDb(db, options);

const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: '/vid parameters are parsed by the documented syntax',
        body: async () => {
            const { parseVidCommand } = await import(
                '../../src/reply/commands/vid-command-parser.js'
            );
            const parse = parseVidCommand;
            const specOf = (text: string) => {
                const parsed = parse(text);
                return parsed.type === 'valid' ? parsed.spec : null;
            };

            expect(parse('随便一句话').type === 'none', 'ordinary text is not a vid command');
            expect(parse('/video of a cat').type === 'none', 'a longer word is not /vid');
            expect(
                parse('/vid@AfterSchoolTeatimeBot 猫').type === 'valid',
                'the @BotName form is ours'
            );
            expect(
                parse('/vid@SomeOtherBot 猫').type === 'none',
                'a command addressed to another bot is not ours to answer'
            );

            expect(specOf('/vid 一只猫')?.spoiler === true, '/vid masks the result');
            expect(specOf('/vidunsafe 一只猫')?.spoiler === false, '/vidunsafe does not');
            expect(specOf('/vid')?.brief === '', 'a bare /vid parses with an empty brief');

            const flagged = specOf('/vid -d=8 -ar=9:16 -seed=7 -ref=max 雨夜的电车');
            expect(
                flagged?.options.duration_seconds === 8 &&
                    flagged?.options.aspect_ratio === '9:16' &&
                    flagged?.options.seed === 7 &&
                    flagged?.options.ref_image_size === 'max',
                `the H3 flags land in options (got ${JSON.stringify(flagged?.options)})`
            );
            expect(flagged?.brief === '雨夜的电车', 'and everything after them is the brief');

            const steering = specOf('/vid -w=h3 -mode=i2va -shots=3 -raw=1 已经写好的分镜');
            expect(
                steering?.workflowQuery === 'h3' &&
                    steering?.mode === 'i2va' &&
                    steering?.shots === 3 &&
                    steering?.raw === true,
                `the steering flags stay out of options (got ${JSON.stringify(steering)})`
            );
            expect(
                Object.keys(steering?.options ?? {}).length === 0,
                'none of them are sent to the API'
            );

            expect(
                specOf('/vid -size=608x352 街景')?.options.width === 608,
                '-size= splits into width/height'
            );
            expect(
                specOf('/vid -lowvram=1 街景')?.options.low_vram === true,
                '-lowvram= is a boolean option'
            );

            // A flag written after the idea used to be swallowed into the brief:
            // the request went out with the default ratio and nothing said so
            const trailing = specOf('/vid 雨夜的电车 -ar=9:16 -d=8');
            expect(
                trailing?.options.aspect_ratio === '9:16' && trailing?.options.duration_seconds === 8,
                `flags after the idea count too (got ${JSON.stringify(trailing?.options)})`
            );
            expect(trailing?.brief === '雨夜的电车', 'and they are taken back out of the brief');

            const surrounded = specOf('/vid -d=8 街头 -ar=1:1 的电车');
            expect(
                surrounded?.options.aspect_ratio === '1:1' && surrounded?.brief === '街头 的电车',
                `a flag mid-sentence is lifted out (got ${JSON.stringify(surrounded)})`
            );

            const multiline = specOf('/vid -ar=1:1 第一行\n第二行');
            expect(multiline?.brief === '第一行\n第二行', 'a multi-line brief keeps its line breaks');

            expect(
                specOf('/vid 一只 close-up 的猫 -ar=1:1')?.brief === '一只 close-up 的猫',
                'a hyphen inside a word is not a flag'
            );
            expect(
                specOf('/vid 一只猫 -zzz=1')?.brief === '一只猫 -zzz=1',
                'an unknown flag after the idea is just text the user wrote'
            );

            const spaced = parse('/vid -ar 9:16 一只猫');
            expect(
                spaced.type === 'invalid' && spaced.reason.includes('-ar='),
                `a known flag without its = is named, not silently ignored (got ${JSON.stringify(spaced)})`
            );

            // H3 takes no negative prompt, but /pic habits die hard
            const negative = specOf('/vid 一只猫 -: 模糊');
            expect(
                negative?.negativeIgnored === true && negative?.brief === '一只猫',
                `-: is stripped off the brief and flagged (got ${JSON.stringify(negative)})`
            );

            // The API takes any 宽:高 in 1:4…4:1 now, so only the shape is ours to check
            expect(
                specOf('/vid -ar=2.39:1 猫')?.options.aspect_ratio === '2.39:1',
                'a decimal ratio is passed straight through'
            );
            expect(
                specOf('/vid -ar=16x9 猫')?.options.aspect_ratio === '16:9',
                'a ratio written with x is normalised to the API spelling'
            );

            for (const bad of [
                '/vid -d=99 猫',
                '/vid -ar=5:1 猫',
                '/vid -ar=1:5 猫',
                '/vid -ar=16:9:2 猫',
                '/vid -size=600x352 猫',
                '/vid -mode=nope 猫',
                '/vid -shots=9 猫',
                '/vid -ref=huge 猫',
                '/vid -zzz=1 猫',
            ]) {
                expect(parse(bad).type === 'invalid', `${bad} is rejected with an explanation`);
            }
        },
    },
    {
        name: 'a single reference picture decides the video shape',
        body: async () => {
            const { readImageSize } = await import('../../src/shared/image-size.js');
            const { formatAspectRatio } = await import(
                '../../src/reply/commands/aspect-ratio.js'
            );
            const { planVideoGeneration } = await import(
                '../../src/reply/commands/vid-request-builder.js'
            );
            const { parseVidCommand } = await import(
                '../../src/reply/commands/vid-command-parser.js'
            );

            /** A PNG is its signature, then IHDR carrying the two dimensions */
            const pngOf = (width: number, height: number): string => {
                const header = Buffer.alloc(24);
                Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
                header.writeUInt32BE(13, 8);
                header.write('IHDR', 12, 'ascii');
                header.writeUInt32BE(width, 16);
                header.writeUInt32BE(height, 20);
                return header.toString('base64');
            };
            /** SOI, a stray segment to walk past, then SOF0 with height before width */
            const jpegOf = (width: number, height: number): string => {
                const segment = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
                const sof = Buffer.alloc(11);
                sof.writeUInt16BE(0xffc0, 0);
                sof.writeUInt16BE(8, 2);
                sof.writeUInt8(8, 4);
                sof.writeUInt16BE(height, 5);
                sof.writeUInt16BE(width, 7);
                return Buffer.concat([Buffer.from([0xff, 0xd8]), segment, sof]).toString('base64');
            };

            expect(
                JSON.stringify(readImageSize(pngOf(1080, 2400))) === '{"width":1080,"height":2400}',
                `a PNG header is read (got ${JSON.stringify(readImageSize(pngOf(1080, 2400)))})`
            );
            expect(
                JSON.stringify(readImageSize(jpegOf(1600, 900))) === '{"width":1600,"height":900}',
                `a JPEG frame marker is found after other segments (got ${JSON.stringify(readImageSize(jpegOf(1600, 900)))})`
            );
            expect(readImageSize('QUJD') === null, 'and something that is not an image says so');

            expect(
                formatAspectRatio(1080, 2400) === '9:20',
                `a phone screenshot keeps its own shape (got ${formatAspectRatio(1080, 2400)})`
            );
            expect(
                formatAspectRatio(1920, 1080) === '16:9',
                `and a familiar shape is spelled the familiar way (got ${formatAspectRatio(1920, 1080)})`
            );
            expect(
                formatAspectRatio(1000, 1010) === '1:1',
                `a near-square picture snaps to 1:1 (got ${formatAspectRatio(1000, 1010)})`
            );
            expect(
                formatAspectRatio(3440, 1440) === '2.39:1',
                `an ultrawide monitor is cinema scope (got ${formatAspectRatio(3440, 1440)})`
            );
            expect(
                formatAspectRatio(1284, 2778) === '1:2.16',
                `a ratio that reduces to nothing readable becomes decimal (got ${formatAspectRatio(1284, 2778)})`
            );
            expect(
                formatAspectRatio(6000, 1000) === '4:1',
                `and a panorama is clamped to the widest the server takes (got ${formatAspectRatio(6000, 1000)})`
            );

            const workflows = [
                {
                    id: 'minimax-h3-turbo',
                    name: 'turbo',
                    kind: 'text-to-video',
                    input_image_required: false,
                    accepted_inputs: ['input_image'],
                    default_options: { steps: 6, lora_strength: 1 },
                },
                {
                    id: 'minimax-h3-i2v',
                    name: 'i2v',
                    kind: 'image-to-video',
                    input_image_required: true,
                    accepted_inputs: ['first_frame', 'last_frame', 'input_image'],
                    default_options: { steps: 6, lora_strength: 1 },
                },
                {
                    id: 'minimax-h3-ref2v',
                    name: 'ref2v',
                    kind: 'reference-to-video',
                    input_image_required: false,
                    accepted_inputs: ['input_image', 'reference_images'],
                    default_options: { steps: 6, lora_strength: 1 },
                },
            ];
            const planOf = (text: string, referenceImages: string[]) => {
                const parsed = parseVidCommand(text);
                if (parsed.type !== 'valid') throw new Error(`unparsable: ${text}`);
                const result = planVideoGeneration({ spec: parsed.spec, workflows, referenceImages });
                return result.ok ? result.plan : null;
            };

            const portrait = planOf('/vid 唯从图片里跳出来', [pngOf(1080, 2400)]);
            expect(
                portrait?.aspectRatio === '9:20' && portrait?.aspectRatioFromImage === true,
                `a portrait screenshot makes a portrait video (got ${portrait?.aspectRatio})`
            );
            expect(portrait?.sendAspectRatio === true, 'and the ratio is actually sent');

            expect(
                planOf('/vid -ar=16:9 唯', [pngOf(1080, 2400)])?.aspectRatio === '16:9',
                'an explicit -ar= still wins over the picture'
            );
            expect(
                planOf('/vid 唯', [pngOf(1080, 2400), pngOf(1080, 2400)])?.aspectRatio === '16:9',
                'with several pictures there is no single shape to follow'
            );
            expect(
                planOf('/vid 唯', [])?.aspectRatio === '16:9',
                'and text-only keeps the documented default'
            );

            const anchored = planOf('/vid -mode=i2va 唯', [pngOf(1080, 2400)]);
            expect(
                anchored?.sendAspectRatio === false,
                'frame anchoring sends no ratio at all — the backend follows the first frame exactly'
            );
        },
    },
    {
        name: 'the video plan picks the workflow and the H3 input mode',
        body: async () => {
            const { planVideoGeneration, buildVideoRequest, resolveVidMode } = await import(
                '../../src/reply/commands/vid-request-builder.js'
            );
            const { parseVidCommand } = await import(
                '../../src/reply/commands/vid-command-parser.js'
            );

            // The 2.3.0 workflow list, verbatim in the parts that matter
            const workflows = [
                {
                    id: 'z-image-turbo',
                    name: '文生图',
                    kind: 'text-to-image',
                    input_image_required: false,
                    accepted_inputs: [],
                    default_options: {},
                },
                // Its id says "base" too, which is what made `-w=base` ambiguous
                {
                    id: 'flux2-klein-9b-base-edit',
                    name: 'FLUX.2 图像编辑',
                    kind: 'image-edit',
                    input_image_required: true,
                    accepted_inputs: ['input_image'],
                    default_options: {},
                },
                {
                    id: 'minimax-h3-turbo',
                    name: 'MiniMax H3 Turbo 文生视频 / 单图参考',
                    kind: 'text-to-video',
                    input_image_required: false,
                    accepted_inputs: ['input_image'],
                    default_options: { steps: 6, lora_strength: 1 },
                },
                {
                    id: 'minimax-h3-i2v',
                    name: 'MiniMax H3 Turbo 首尾帧图生视频',
                    kind: 'image-to-video',
                    input_image_required: true,
                    accepted_inputs: ['first_frame', 'last_frame', 'input_image'],
                    default_options: { steps: 6, lora_strength: 1 },
                },
                {
                    id: 'minimax-h3-ref2v',
                    name: 'MiniMax H3 Turbo 多素材参考视频',
                    kind: 'reference-to-video',
                    input_image_required: false,
                    accepted_inputs: [
                        'input_image', 'reference_images', 'reference_videos', 'reference_audios',
                    ],
                    default_options: { steps: 6, lora_strength: 1 },
                },
                {
                    id: 'minimax-h3-base',
                    name: 'MiniMax H3 Base 24 步质量模式',
                    kind: 'text-to-video',
                    input_image_required: false,
                    accepted_inputs: [
                        'input_image', 'first_frame', 'last_frame',
                        'reference_images', 'reference_videos', 'reference_audios',
                    ],
                    default_options: { steps: 24, sampler_name: 'res_multistep' },
                },
            ];
            const workflowById = (id: string) =>
                workflows.find((workflow) => workflow.id === id)!;

            const plan = (text: string, referenceImages: string[] = []) => {
                const parsed = parseVidCommand(text);
                if (parsed.type !== 'valid') throw new Error(`unparsable: ${text}`);
                return {
                    spec: parsed.spec,
                    result: planVideoGeneration({ spec: parsed.spec, workflows, referenceImages }),
                };
            };

            const plain = plan('/vid 雨夜的电车');
            expect(
                plain.result.ok && plain.result.plan.workflow.id === 'minimax-h3-turbo',
                'without -w= the Turbo workflow wins over the 24-step quality one'
            );
            expect(
                plain.result.ok && plain.result.plan.mode === 't2va',
                'no reference image means text-to-video'
            );
            expect(
                plain.result.ok &&
                    plain.result.plan.durationSeconds === 5 &&
                    plain.result.plan.aspectRatio === '16:9',
                'and the documented defaults are made explicit'
            );

            const referenced = plan('/vid 让她转过身来', ['QUJD']);
            expect(
                referenced.result.ok && referenced.result.plan.mode === 'ref2va',
                'one image on the Turbo workflow is a reference, not a first frame'
            );
            expect(
                referenced.result.ok && referenced.result.plan.workflow.id === 'minimax-h3-turbo',
                'and one image does not need the multi-asset workflow'
            );

            expect(
                resolveVidMode('auto', workflowById('minimax-h3-i2v'), 1) === 'i2va' &&
                    resolveVidMode('auto', workflowById('minimax-h3-i2v'), 2) === 'fl2va' &&
                    resolveVidMode('t2va', workflowById('minimax-h3-i2v'), 1) === 't2va',
                'a frame-anchoring workflow means i2va/fl2va, and -mode= always wins'
            );
            expect(
                resolveVidMode('auto', workflowById('minimax-h3-base'), 2) === 'ref2va',
                'a workflow that does both defaults to referencing, never to locking frames'
            );

            // -mode= is the conditioning axis: asking for it picks the workflow
            // that can do it, without the user naming one
            const anchored = plan('/vid -mode=i2va 镜头缓缓推进', ['QUJD']);
            expect(
                anchored.result.ok && anchored.result.plan.workflow.id === 'minimax-h3-i2v',
                `-mode=i2va selects the frame-anchoring workflow (got ${anchored.result.ok ? anchored.result.plan.workflow.id : anchored.result.reason})`
            );

            const twoImages = plan('/vid 动起来', ['QUJD', 'RUZH']);
            expect(
                twoImages.result.ok && twoImages.result.plan.workflow.id === 'minimax-h3-ref2v',
                'more images than input_image can carry escalates to the multi-asset workflow'
            );
            expect(
                twoImages.result.ok && twoImages.result.plan.extraReferenceImages === 0,
                'and both of them are used'
            );

            // A picture workflow with "base" in its id is not a rival here: /vid
            // could never run it, so it was never a candidate to be ambiguous with
            const quality = plan('/vid -w=base -steps=24 慢工出细活');
            expect(
                quality.result.ok && quality.result.plan.workflow.id === 'minimax-h3-base',
                `-w= substring-matches the quality workflow among the video ones (got ${quality.result.ok ? quality.result.plan.workflow.id : quality.result.reason})`
            );

            const tooManySteps = plan('/vid -steps=24 猫');
            expect(
                !tooManySteps.result.ok && tooManySteps.result.reason.includes('4-8'),
                'the same 24 steps on Turbo is caught locally, before a round trip'
            );

            const wrongCommand = plan('/vid -w=z-image 猫');
            expect(
                !wrongCommand.result.ok && wrongCommand.result.reason.includes('/pic'),
                'pointing -w= at a picture workflow says which command to use'
            );
            expect(
                !plan('/vid -w=flux2 猫').result.ok,
                'and that stays true for a picture workflow that a video query nearly matches'
            );

            const noSuchWorkflow = plan('/vid -w=nope 猫');
            expect(
                !noSuchWorkflow.result.ok &&
                    !noSuchWorkflow.result.reason.includes('z-image') &&
                    noSuchWorkflow.result.reason.includes('minimax-h3-base'),
                `an unknown -w= lists the video workflows only (got ${noSuchWorkflow.result.ok ? 'ok' : noSuchWorkflow.result.reason})`
            );

            const oneImageAnchored = plan('/vid -mode=i2va 推进', ['QUJD', 'RUZH']);
            expect(
                oneImageAnchored.result.ok &&
                    oneImageAnchored.result.plan.referenceImages.length === 1,
                'i2va uses one image only — the second would become a frame lock nobody asked for'
            );

            const halfAnchored = plan('/vid -mode=fl2va 变天', ['QUJD']);
            expect(
                !halfAnchored.result.ok && halfAnchored.result.reason.includes('两张图'),
                'fl2va with one image is refused rather than promising a <Picture 2> that is not there'
            );

            const unanchorable = plan('/vid -w=minimax-h3-turbo -mode=i2va 猫', ['QUJD']);
            expect(
                !unanchorable.result.ok && unanchorable.result.reason.includes('首帧'),
                'asking a workflow for frames it cannot lock says so instead of silently referencing'
            );

            const oversized = plan('/vid 改成夜景', ['A'.repeat(28 * 1024 * 1024)]);
            expect(
                !oversized.result.ok && oversized.result.reason.includes('20 MiB'),
                'an oversized reference is rejected before it is uploaded'
            );

            const tenImages = plan('/vid 群像', Array.from({ length: 10 }, (_, i) => `IMG${i}`));
            expect(
                tenImages.result.ok && tenImages.result.plan.referenceImages.length === 9,
                'the 9-image cap is respected'
            );
            expect(
                tenImages.result.ok && tenImages.result.plan.extraReferenceImages === 1,
                'and the leftovers are counted so the user can be told'
            );

            // The request body: the storyboard is the prompt, never the brief
            const planOf = (result: ReturnType<typeof planVideoGeneration>) => {
                if (!result.ok) throw new Error(`unplanned: ${result.reason}`);
                return result.plan;
            };

            const built = buildVideoRequest(
                planOf(referenced.result),
                referenced.spec,
                'integrated_multimodal_description: [Shot 1] ...'
            );
            expect(
                built.prompt.startsWith('integrated_multimodal_description:'),
                'the storyboard is what gets submitted'
            );
            expect(
                typeof built.options?.seed === 'number' &&
                    built.options?.duration_seconds === 5 &&
                    built.options?.aspect_ratio === '16:9',
                `a seed is always sent, alongside the planned duration and ratio (got ${JSON.stringify(built.options)})`
            );
            expect(
                built.input_image?.data === 'QUJD' && built.reference_images === undefined,
                'a single Ref2VA image rides on input_image'
            );
            expect(built.negative_prompt === undefined, 'H3 never gets a negative prompt');

            const multiRequest = buildVideoRequest(
                planOf(twoImages.result),
                twoImages.spec,
                'prompt'
            );
            expect(
                multiRequest.reference_images?.length === 2 && multiRequest.input_image === undefined,
                `several images go to reference_images (got ${JSON.stringify(Object.keys(multiRequest))})`
            );

            const anchoredRequest = buildVideoRequest(
                planOf(anchored.result),
                anchored.spec,
                'prompt'
            );
            expect(
                anchoredRequest.first_frame?.data === 'QUJD' &&
                    anchoredRequest.input_image === undefined,
                'a frame anchor goes to first_frame, not input_image'
            );
            expect(
                anchoredRequest.options?.aspect_ratio === undefined,
                'and no ratio is sent, so the output follows that frame'
            );

            const anchoredWithRatio = plan('/vid -mode=i2va -ar=1:1 方的', ['QUJD']);
            expect(
                buildVideoRequest(planOf(anchoredWithRatio.result), anchoredWithRatio.spec, 'p')
                    .options?.aspect_ratio === '1:1',
                'unless the user asked for one explicitly'
            );

            const sized = plan('/vid -size=608x352 街景');
            const sizedRequest = buildVideoRequest(planOf(sized.result), sized.spec, 'prompt');
            expect(
                sizedRequest.options?.width === 608 && sizedRequest.options?.aspect_ratio === undefined,
                'an explicit -size= drops the ratio the server would have ignored anyway'
            );
        },
    },
    {
        name: 'the storyboard is written by grok, cleaned, and degrades on failure',
        body: async () => {
            const {
                buildSystemPrompt,
                buildUserMessage,
                cleanStoryboard,
                enhanceVideoPrompt,
                H3PromptError,
            } = await import('../../src/services/h3-prompt-service.js');

            // Only the format block the mode needs is sent: showing the model a
            // spec it must not follow is how a three-field answer becomes six
            const ref2va = buildSystemPrompt('ref2va');
            const base = buildSystemPrompt('t2va');
            expect(
                ref2va.includes('subject_definitions') && !ref2va.includes('integrated_multimodal_description'),
                'ref2va gets the six-section spec only'
            );
            expect(
                base.includes('integrated_multimodal_description') && !base.includes('subject_definitions'),
                't2va gets the multi-shot spec only'
            );
            expect(
                base.includes('One dominant action') || base.includes('ONE dominant action'),
                'both carry the shared rules'
            );
            expect(!base.includes('<!--'), 'and the marker comments are stripped');

            const withImage = buildUserMessage({
                brief: '雨夜的电车',
                mode: 'ref2va',
                durationSeconds: 8,
                aspectRatio: '9:16',
                shots: 2,
                referenceImages: ['QUJD'],
            });
            expect(
                withImage.includes('MODE: ref2va') &&
                    withImage.includes('duration_s: 8') &&
                    withImage.includes('ratio: 9:16') &&
                    withImage.includes('shots: 2'),
                `the brief template carries the target (got ${JSON.stringify(withImage)})`
            );
            expect(
                withImage.includes('<Picture 1>') && withImage.includes('NOT a frame anchor'),
                'and tells the model what the image is for'
            );

            expect(
                cleanStoryboard('```\nintegrated_multimodal_description: [Shot 1] x\n```') ===
                    'integrated_multimodal_description: [Shot 1] x',
                'markdown fences are stripped'
            );
            expect(
                cleanStoryboard('Here is your prompt:\n\nsubject_definitions:\n<Subject 1> is a cat.') ===
                    'subject_definitions:\n<Subject 1> is a cat.',
                'and so is the preamble it was told not to write'
            );

            let lastBody: Record<string, unknown> = {};
            let replyWith: { status: number; body: unknown } = {
                status: 200,
                body: {
                    choices: [
                        {
                            message: {
                                content: '```\nintegrated_multimodal_description: [Shot 1] A tram.\n```',
                            },
                        },
                    ],
                },
            };

            grokStub.handle((request, response) => {
                const chunks: Buffer[] = [];
                request.on('data', (chunk: Buffer) => chunks.push(chunk));
                request.on('end', () => {
                    lastBody = asRecord(JSON.parse(Buffer.concat(chunks).toString() || '{}'));
                    response.writeHead(replyWith.status, { 'Content-Type': 'application/json' });
                    response.end(JSON.stringify(replyWith.body));
                });
            });

            try {
                const storyboard = await enhanceVideoPrompt({
                    brief: '雨夜的电车',
                    mode: 'ref2va',
                    durationSeconds: 5,
                    aspectRatio: '16:9',
                    shots: null,
                    referenceImages: ['QUJD'],
                });
                expect(
                    storyboard === 'integrated_multimodal_description: [Shot 1] A tram.',
                    `the answer comes back cleaned (got ${JSON.stringify(storyboard)})`
                );

                const messages = Array.isArray(lastBody.messages) ? lastBody.messages.map(asRecord) : [];
                const parts = Array.isArray(messages[1]?.content) ? messages[1].content.map(asRecord) : [];
                expect(
                    messages[0]?.role === 'system' &&
                        String(messages[0]?.content).includes('subject_definitions'),
                    'the mode picked the system prompt'
                );
                expect(
                    parts.some(
                        (part) =>
                            part.type === 'image_url' &&
                            String(asRecord(part.image_url).url).includes('QUJD')
                    ),
                    'and the reference image is actually shown to the model'
                );

                replyWith = { status: 500, body: { error: 'boom' } };
                const [error] = await import('../../src/shared/result.js').then(({ to }) =>
                    to(
                        enhanceVideoPrompt({
                            brief: '雨夜的电车',
                            mode: 't2va',
                            durationSeconds: 5,
                            aspectRatio: '16:9',
                            shots: null,
                            referenceImages: [],
                        })
                    )
                );
                expect(
                    error instanceof H3PromptError && Boolean(error.userReason),
                    `a failure is reportable rather than fatal (got ${String(error)})`
                );
            } finally {
                grokStub.reset();
            }
        },
    },
    {
        // The picture path proves submit/poll; this one proves the fork at the
        // end — a video is downloaded from videos/N and goes out as a video.
        name: 'a video job is delivered as a video and stored as one',
        body: async () => {
            const { forgetWorkflows } = await import('../../src/services/comfy-forward-service.js');
            const { runGeneration } = await import(
                '../../src/reply/commands/generation-runner.js'
            );
            const { forgetAllJobs } = await import(
                '../../src/reply/commands/generation-job-store.js'
            );

            const MP4_BYTES = Buffer.from('00000018667479706d703432', 'hex');
            let downloadedPath = '';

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
                if (path === '/v1/generations' && request.method === 'POST') {
                    request.on('data', () => undefined);
                    request.on('end', () => json({ success: true, id: 'job-2', status: 'queued' }, 202));
                    return;
                }
                if (path === '/v1/generations/job-2/videos/0') {
                    downloadedPath = path;
                    response.writeHead(200, { 'Content-Type': 'video/mp4' });
                    response.end(MP4_BYTES);
                    return;
                }
                if (path === '/v1/generations/job-2') {
                    json({
                        success: true,
                        id: 'job-2',
                        status: 'succeeded',
                        // No `images` at all: a video job carries only `videos`
                        videos: [
                            { index: 0, filename: 'h3.mp4', url: '/v1/generations/job-2/videos/0' },
                        ],
                    });
                    return;
                }
                json({ error: 'not found' }, 404);
            });

            const telegram = createFakeTelegram();
            let videoMessageId = 0;
            const captureSentVideoId: Transformer = async (previous, method, payload, signal) => {
                const response = await previous(method, payload, signal);
                if (
                    method === 'sendVideo' &&
                    response.ok &&
                    typeof response.result === 'object' &&
                    response.result !== null &&
                    'message_id' in response.result &&
                    typeof response.result.message_id === 'number'
                ) {
                    videoMessageId = response.result.message_id;
                }
                return response;
            };
            telegram.api.config.use(captureSentVideoId);

            try {
                forgetWorkflows();
                forgetAllJobs();
                const userMessageId = await seedMessage({ text: '/vid 雨夜的电车' });

                await runGeneration({
                    api: telegram.api,
                    chatId: OFFLINE_CHAT_ID,
                    userMessageId,
                    kind: 'video',
                    request: {
                        workflow: 'minimax-h3-turbo',
                        prompt: 'integrated_multimodal_description: [Shot 1] A tram.',
                        options: { seed: 4242, duration_seconds: 5, aspect_ratio: '16:9' },
                    },
                    spoiler: true,
                    workflowName: 'MiniMax H3 Turbo 文生视频',
                });

                const sentPhotos = telegram.callsOf('sendPhoto');
                const sentVideos = telegram.callsOf('sendVideo');
                const firstVideo = sentVideos[0]?.payload;

                expect(
                    downloadedPath === '/v1/generations/job-2/videos/0',
                    `the video is fetched from the videos path (got ${JSON.stringify(downloadedPath)})`
                );
                const vidActions = telegram.callsOf('sendChatAction').map((call) => call.payload.action);
                expect(
                    vidActions[0] === 'record_video' && vidActions.includes('upload_video'),
                    `/vid sends record_video then upload_video chat actions (got ${JSON.stringify(vidActions)})`
                );
                expect(sentPhotos.length === 0, 'and it does not go out as a photo');
                expect(sentVideos.length === 1, 'one video is sent');
                expect(firstVideo?.has_spoiler === true, 'and /vid masked it');
                expect(firstVideo?.supports_streaming === true, 'with streaming enabled, so it plays inline');
                expect(
                    typeof firstVideo?.caption === 'string' &&
                        firstVideo.caption.includes('seed 4242') &&
                        firstVideo.caption.includes('5s') &&
                        firstVideo.caption.includes('16:9'),
                    `the caption says how to reproduce it (got ${JSON.stringify(firstVideo?.caption)})`
                );

                const stored = await Message.findOne({
                    where: { chatId: OFFLINE_CHAT_ID, messageId: videoMessageId },
                });
                const { getCachedMedia } = await import('../../src/services/media-cache-service.js');
                const cachedClip = stored?.fileUniqueId ? await getCachedMedia(stored.fileUniqueId) : null;
                expect(
                    stored?.file === null &&
                        cachedClip?.data?.equals(MP4_BYTES) === true &&
                        stored?.fileMime === 'video/mp4',
                    `the clip is stored as a video (got mime ${JSON.stringify(stored?.fileMime)})`
                );
                expect(
                    stored?.text?.startsWith('[生成的视频]') === true,
                    `and labelled as one for the model (got ${JSON.stringify(stored?.text)})`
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
await Promise.all([comfyStub.close(), grokStub.close()]);
reportResults(results);
