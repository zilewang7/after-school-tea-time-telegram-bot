/**
 * Offline cases for native OpenAI Responses `input_audio` support (e.g. gpt-6.3-astra):
 * - traits/capabilities split (`supportsAudioInput` vs `supportsMediaInput`)
 * - context-builder loads inline audio bytes while keeping video on preview/described path
 * - message-transformer retains audio/* and drops video/pdf when only supportsAudioInput=true
 * - media-dedupe deduplicates repeated audio parts
 * - ai-sdk-stream + relay-fetch serialize inline audio to `{ type: 'input_audio', audio_url }`
 *   with MIME normalization and 50 MiB / 20 min guardrails
 *
 * Run: npx tsx scripts/offline/openai-audio-input.mts
 */
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
} from './harness.mts';
import type { ModelCapabilities, UnifiedMessage } from '../../src/ai/types.js';

delete process.env.LUOXU_PREVIEW_URL;

const db = await setupOfflineDb();
const { Message, putCachedMedia } = db;
const { capabilitiesOf, resolveRuntimeTraits } = await import('../../src/ai/model-traits.js');
const { applyModelCapabilities } = await import('../../src/ai/message-transformer.js');
const { toOpenAIAudioMimeType } = await import('../../src/ai/supported-mime.js');
const { buildContext } = await import('../../src/reply/context-builder.js');
const { dedupeContextMedia } = await import('../../src/reply/media-dedupe.js');
const {
    OPENAI_AUDIO_MAX_BYTES,
    OPENAI_AUDIO_MAX_DURATION_SECONDS,
    OPENAI_INPUT_AUDIO_PREFIX,
    rewriteOpenAIRequestBody,
    toAiSdkMessages,
} = await import('../../src/ai/platforms/ai-sdk/index.js');

const AUDIO_ONLY_CAP: ModelCapabilities = {
    supportsImageInput: true,
    supportsImageOutput: false,
    supportsSystemPrompt: true,
    requiresMessageMerge: false,
    supportsThinking: true,
    supportsMediaInput: false,
    supportsAudioInput: true,
};

const VISION_ONLY_CAP: ModelCapabilities = {
    ...AUDIO_ONLY_CAP,
    supportsAudioInput: false,
};

const OGG_BYTES = Buffer.from('OggS-fake-opus-voice-bytes');
const MP4_BYTES = Buffer.from('ftyp-fake-mp4-video-bytes');

const results: CaseResult[] = [];

results.push(
    await runCase('traits split: gpt-6.3-astra gets supportsAudioInput without supportsMediaInput', async () => {
        const astra63 = resolveRuntimeTraits('gpt-6.3-astra');
        const astra63Caps = capabilitiesOf(astra63);
        expect(astra63.audioInput.value === true, `gpt-6.3-astra audioInput should be true`);
        expect(astra63.mediaInput.value === false, `gpt-6.3-astra mediaInput should remain false`);
        expect(astra63Caps.supportsAudioInput === true, `gpt-6.3-astra supportsAudioInput should be true`);
        expect(astra63Caps.supportsMediaInput === false, `gpt-6.3-astra supportsMediaInput should be false`);

        const astra62 = resolveRuntimeTraits('gpt-6.2-astra');
        const astra62Caps = capabilitiesOf(astra62);
        expect(astra62.audioInput.value === false, `gpt-6.2-astra audioInput should be false`);
        expect(astra62Caps.supportsAudioInput !== true, `gpt-6.2-astra supportsAudioInput should be falsy`);

        const gemini = resolveRuntimeTraits('gemini-4-hydrogen');
        const geminiCaps = capabilitiesOf(gemini);
        expect(gemini.mediaInput.value === true && gemini.audioInput.value === true, 'gemini supports both');
        expect(geminiCaps.supportsMediaInput === true && geminiCaps.supportsAudioInput === true, 'gemini caps');

        expect(toOpenAIAudioMimeType('audio/ogg; codecs=opus') === 'audio/ogg', 'strips codecs param');
        expect(toOpenAIAudioMimeType('audio/x-wav') === 'audio/wav', 'normalizes alias');
        expect(toOpenAIAudioMimeType('audio/midi') === null, 'rejects unsupported audio mime');
        expect(toOpenAIAudioMimeType('video/mp4') === null, 'rejects non-audio mime');
    })
);

results.push(
    await runCase('context-builder + message-transformer: loads audio inline while keeping video described/filtered', async () => {
        const audioKey = `offline-audio-${takeMessageId()}`;
        const videoKey = `offline-video-${takeMessageId()}`;
        await putCachedMedia({
            fileUniqueId: audioKey,
            data: OGG_BYTES,
            sizeBytes: OGG_BYTES.length,
            mime: 'audio/ogg',
            kind: 'voice',
            durationSeconds: 4,
        });
        await putCachedMedia({
            fileUniqueId: videoKey,
            data: MP4_BYTES,
            sizeBytes: MP4_BYTES.length,
            mime: 'video/mp4',
            kind: 'video',
            durationSeconds: 6,
        });

        const audioMsgId = takeMessageId();
        const videoMsgId = takeMessageId();
        await Message.create({
            chatId: OFFLINE_CHAT_ID,
            messageId: audioMsgId,
            fromBotSelf: false,
            userId: 1001,
            userName: 'Alice',
            text: '',
            quoteText: null,
            file: null,
            fileUniqueId: audioKey,
            fileMime: 'audio/ogg',
            replyToId: null,
            chatCommand: null,
            modelParts: null,
            mediaHint: null,
            forwardOrigin: null,
            forwardFromId: null,
            viaBot: null,
            ocrText: null,
            date: new Date(audioMsgId * 1000),
        });
        const videoMsg = await Message.create({
            chatId: OFFLINE_CHAT_ID,
            messageId: videoMsgId,
            fromBotSelf: false,
            userId: 1002,
            userName: 'Bob',
            text: 'listen and watch',
            quoteText: null,
            file: null,
            fileUniqueId: videoKey,
            fileMime: 'video/mp4',
            replyToId: audioMsgId,
            chatCommand: null,
            modelParts: null,
            mediaHint: null,
            forwardOrigin: null,
            forwardFromId: null,
            viaBot: null,
            ocrText: null,
            date: new Date(videoMsgId * 1000),
        });

        const built = await buildContext(videoMsg, {
            capabilities: AUDIO_ONLY_CAP,
        });
        const filtered = applyModelCapabilities(built.messages, AUDIO_ONLY_CAP);
        const allParts = filtered.flatMap((m) => m.content);
        const audioParts = allParts.filter((p) => p.type === 'media' && p.mimeType === 'audio/ogg');
        const videoParts = allParts.filter((p) => p.type === 'media' && p.mimeType === 'video/mp4');
        const textBlob = allParts
            .filter((p) => p.type === 'text')
            .map((p) => p.text ?? '')
            .join('\n');

        expect(audioParts.length === 1, `expected 1 inline audio part, got ${audioParts.length}`);
        expect(audioParts[0]?.mediaData === OGG_BYTES.toString('base64'), 'audio base64 bytes match');
        expect(videoParts.length === 0, `expected 0 video media parts after capability filter, got ${videoParts.length}`);
        expect(
            textBlob.includes('A audio file is attached to this message and visible to you.'),
            'audio visibility nudge should be present'
        );

        const visionFiltered = applyModelCapabilities(built.messages, VISION_ONLY_CAP);
        const visionMedia = visionFiltered.flatMap((m) => m.content).filter((p) => p.type === 'media');
        expect(visionMedia.length === 0, 'vision-only model strips audio parts too');
    })
);

results.push(
    await runCase('media-dedupe: deduplicates repeated audio when supportsAudioInput=true', async () => {
        const b64 = OGG_BYTES.toString('base64');
        const m1: UnifiedMessage = {
            role: 'user',
            content: [{ type: 'media', mimeType: 'audio/ogg', mediaData: b64 }],
        };
        const m2: UnifiedMessage = {
            role: 'user',
            content: [{ type: 'media', mimeType: 'audio/ogg', mediaData: b64 }],
        };
        const deduped = dedupeContextMedia(
            [
                { messageId: 10, message: m1, images: [] },
                { messageId: 11, message: m2, images: [] },
            ],
            {
                supportsImageInput: true,
                supportsMediaInput: false,
                supportsAudioInput: true,
                contextNumbers: new Map([
                    [10, 1],
                    [11, 2],
                ]),
            }
        );
        expect(deduped.removed === 1, `expected 1 duplicate audio removed, got ${deduped.removed}`);
        expect(deduped.turns[0]?.message.content[0]?.type === 'media', 'first copy kept');
        expect(deduped.turns[1]?.message.content[0]?.type === 'text', 'second copy replaced by note');
    })
);

results.push(
    await runCase('ai-sdk-stream + relay-fetch: encodes input_audio and enforces limits', async () => {
        const b64 = OGG_BYTES.toString('base64');
        const messages: UnifiedMessage[] = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'What is in this voice note?' },
                    { type: 'media', mimeType: 'audio/ogg; codecs=opus', mediaData: b64, durationSeconds: 3 },
                    { type: 'media', mimeType: 'audio/x-wav', mediaData: b64, durationSeconds: 2 },
                    {
                        type: 'media',
                        mimeType: 'audio/ogg',
                        mediaData: b64,
                        sizeBytes: OPENAI_AUDIO_MAX_BYTES + 1,
                    },
                    {
                        type: 'media',
                        mimeType: 'audio/ogg',
                        mediaData: b64,
                        durationSeconds: OPENAI_AUDIO_MAX_DURATION_SECONDS + 1,
                    },
                    { type: 'media', mimeType: 'audio/midi', mediaData: b64 },
                    { type: 'media', mimeType: 'audio/ogg' },
                ],
            },
        ];

        const readText = (part: unknown): string =>
            typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string'
                ? part.text
                : '';

        const disabled = toAiSdkMessages(messages);
        const disabledContent = disabled[0]?.content;
        expect(Array.isArray(disabledContent), 'disabled content is array');
        const disabledTexts = Array.isArray(disabledContent) ? disabledContent.map(readText) : [];
        expect(
            !disabledTexts.some((t) => t.startsWith(OPENAI_INPUT_AUDIO_PREFIX)),
            'disabled mode never emits input_audio sentinel'
        );

        const enabled = toAiSdkMessages(messages, { enableOpenAIAudio: true });
        const enabledRaw = enabled[0]?.content;
        expect(Array.isArray(enabledRaw), 'enabled content is array');
        const enabledTexts = Array.isArray(enabledRaw) ? enabledRaw.map(readText) : [];
        expect(enabledTexts.length === 7, `expected 7 parts, got ${enabledTexts.length}`);
        expect(
            enabledTexts[1] === `${OPENAI_INPUT_AUDIO_PREFIX}data:audio/ogg;base64,${b64}`,
            'ogg sentinel formatted'
        );
        expect(
            enabledTexts[2] === `${OPENAI_INPUT_AUDIO_PREFIX}data:audio/wav;base64,${b64}`,
            'x-wav alias normalized to audio/wav'
        );
        expect(enabledTexts[3]?.includes('exceeds 50 MiB') === true, 'size limit guard');
        expect(enabledTexts[4]?.includes('exceeds 20 min') === true, 'duration limit guard');
        expect(enabledTexts[5]?.includes('unsupported type') === true, 'mime whitelist guard');
        expect(enabledTexts[6]?.includes('unavailable') === true, 'missing bytes guard');

        // Simulate Responses API request body produced by @ai-sdk/openai
        const wireBody: Record<string, unknown> = {
            model: 'gpt-6.3-astra',
            input: [
                {
                    role: 'user',
                    content: enabledTexts.map((text) => ({ type: 'input_text', text })),
                },
            ],
        };
        rewriteOpenAIRequestBody(wireBody);
        const wireInput = Array.isArray(wireBody.input) ? wireBody.input : [];
        const firstInput = wireInput[0];
        const rawWireParts =
            typeof firstInput === 'object' &&
            firstInput !== null &&
            'content' in firstInput &&
            Array.isArray(firstInput.content)
                ? firstInput.content
                : [];
        const wireParts = rawWireParts.filter(
            (part: unknown): part is Record<string, unknown> => typeof part === 'object' && part !== null
        );
        expect(wireParts[0]?.type === 'input_text' && wireParts[0]?.text === 'What is in this voice note?', 'plain text preserved');
        expect(
            wireParts[1]?.type === 'input_audio' && wireParts[1]?.audio_url === `data:audio/ogg;base64,${b64}`,
            'first audio rewritten to input_audio'
        );
        expect(
            wireParts[2]?.type === 'input_audio' && wireParts[2]?.audio_url === `data:audio/wav;base64,${b64}`,
            'second audio rewritten to input_audio'
        );
        expect(wireParts[3]?.type === 'input_text', 'oversized audio stays input_text omission');
        expect(wireParts[4]?.type === 'input_text', 'overlong audio stays input_text omission');
        expect(wireParts[5]?.type === 'input_text', 'unsupported audio stays input_text omission');
        expect(wireParts[6]?.type === 'input_text', 'unavailable audio stays input_text omission');
    })
);

reportResults(results);
