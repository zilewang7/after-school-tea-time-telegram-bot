/**
 * In-process luoxu preview endpoints for the link-preview tests: the message
 * path (`/preview`, `/preview-media`), the message-free URL path
 * (`/preview-url`, `/preview-url-media`) and the failures an acquisition has to
 * survive (a media item that answers 404, a card the endpoint refuses).
 *
 * A test starts the stub, writes its URL into `LUOXU_PREVIEW_URL` and imports
 * `src` afterwards. The URL path can be delayed on demand so concurrent
 * triggers actually overlap.
 */
import { startStubServer } from './stub-server.mts';

export interface StubMedia {
    readonly which: string;
    readonly mime: string;
    readonly bytes: Buffer;
}

export interface ReadyPreview {
    readonly title: string;
    readonly media: readonly StubMedia[];
    readonly siteName?: string;
    readonly fullText?: string | null;
}

export type MessagePreviewStep = ReadyPreview | 'pending' | null;

export interface AskedRequest {
    readonly path: string;
    readonly messageId: number | null;
    readonly url: string | null;
    readonly which: string | null;
}

export interface LuoxuPreviewStub {
    /** `http://127.0.0.1:<port>`, for `LUOXU_PREVIEW_URL` */
    readonly url: string;
    /** Every request the service made, in order */
    readonly asked: AskedRequest[];
    askedTo(path: string): AskedRequest[];
    /** The card the message path answers; null = that message answers 'none' */
    setMessagePreview(messageId: number, preview: ReadyPreview | null): void;
    /** Answer successive /preview polls for one message with a sequence (last item repeats) */
    setMessagePreviewSequence(messageId: number, steps: readonly MessagePreviewStep[]): void;
    /** The card the URL path answers; null = no preview for that URL */
    setUrlPreview(url: string, preview: ReadyPreview | null): void;
    /** Answer /preview-url with an HTTP failure instead of a card */
    setUrlFailure(url: string, failure: 'http404' | 'http500'): void;
    /** Make one media item of the message path answer 404 */
    failMessageMedia(messageId: number, which: string): void;
    /** Make one media item of the URL path answer 404 */
    failUrlMedia(url: string, which: string): void;
    /** Delay every /preview-url answer, so two triggers overlap */
    setUrlResponseDelay(ms: number): void;
    close(): Promise<void>;
}

const jsonAnswer = (response: import('node:http').ServerResponse, body: unknown): void => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
};

const readyPayload = (preview: ReadyPreview) => ({
    status: 'ready',
    site_name: preview.siteName ?? 'example.com',
    title: preview.title,
    description: '离线预览描述',
    full_text: preview.fullText ?? null,
    media: preview.media.map((item) => ({
        which: item.which,
        kind: 'image',
        mime: item.mime,
        size: item.bytes.length,
    })),
});

const mediaKey = (owner: string, which: string): string => `${owner}\u0000${which}`;

export const startLuoxuPreviewStub = async (): Promise<LuoxuPreviewStub> => {
    const messagePreviews = new Map<number, ReadyPreview>();
    const messageSequences = new Map<number, MessagePreviewStep[]>();
    const urlPreviews = new Map<string, ReadyPreview>();
    const urlFailures = new Map<string, 'http404' | 'http500'>();
    const failedMessageMedia = new Set<string>();
    const failedUrlMedia = new Set<string>();
    let urlResponseDelayMs = 0;
    const asked: AskedRequest[] = [];

    const serveMedia = (response: import('node:http').ServerResponse, media: StubMedia | undefined, failed: boolean): void => {
        if (media === undefined || failed) {
            response.writeHead(404, { 'Content-Type': 'text/plain' });
            response.end('no such media');
            return;
        }
        response.writeHead(200, { 'Content-Type': media.mime });
        response.end(media.bytes);
    };

    const server = await startStubServer();
    server.handle((request, response) => {
        const parsed = new URL(request.url ?? '/', 'http://stub');
        const rawMessageId = parsed.searchParams.get('id');
        const numericMessageId = rawMessageId === null ? null : Number(rawMessageId);
        const messageId = numericMessageId !== null && Number.isNaN(numericMessageId)
            ? null
            : numericMessageId;
        const url = parsed.searchParams.get('url');
        const which = parsed.searchParams.get('which');
        asked.push({ path: parsed.pathname, messageId, url, which });

        if (parsed.pathname === '/preview') {
            if (messageId !== null) {
                const sequence = messageSequences.get(messageId);
                if (sequence !== undefined && sequence.length > 0) {
                    const step = sequence.length > 1 ? sequence.shift()! : sequence[0]!;
                    if (step === 'pending') {
                        jsonAnswer(response, { status: 'pending' });
                        return;
                    }
                    if (step === null) {
                        jsonAnswer(response, { status: 'none' });
                        return;
                    }
                    messagePreviews.set(messageId, step);
                    jsonAnswer(response, readyPayload(step));
                    return;
                }
            }
            const preview = messageId === null ? undefined : messagePreviews.get(messageId);
            jsonAnswer(response, preview === undefined || preview === null
                ? { status: 'none' }
                : readyPayload(preview));
            return;
        }

        if (parsed.pathname === '/preview-url') {
            const failure = url === null ? undefined : urlFailures.get(url);
            const preview = url === null ? undefined : urlPreviews.get(url);
            setTimeout(() => {
                if (failure !== undefined) {
                    response.writeHead(failure === 'http404' ? 404 : 500, { 'Content-Type': 'text/plain' });
                    response.end('stub failure');
                    return;
                }
                jsonAnswer(response, preview === undefined || preview === null
                    ? { status: 'none' }
                    : readyPayload(preview));
            }, urlResponseDelayMs);
            return;
        }

        if (parsed.pathname === '/preview-media') {
            const preview = messageId === null ? undefined : messagePreviews.get(messageId);
            const media = which === null ? undefined : preview?.media.find((item) => item.which === which);
            serveMedia(
                response,
                media,
                messageId !== null && which !== null && failedMessageMedia.has(mediaKey(String(messageId), which))
            );
            return;
        }

        if (parsed.pathname === '/preview-url-media') {
            const preview = url === null ? undefined : urlPreviews.get(url);
            const media = which === null ? undefined : preview?.media.find((item) => item.which === which);
            serveMedia(
                response,
                media,
                url !== null && which !== null && failedUrlMedia.has(mediaKey(url, which))
            );
            return;
        }

        response.writeHead(404, { 'Content-Type': 'text/plain' });
        response.end('unknown endpoint');
    });

    return {
        url: server.url,
        asked,
        askedTo: (path) => asked.filter((entry) => entry.path === path),
        setMessagePreview: (messageId, preview) => {
            messageSequences.delete(messageId);
            if (preview === null) messagePreviews.delete(messageId);
            else messagePreviews.set(messageId, preview);
        },
        setMessagePreviewSequence: (messageId, steps) => {
            messageSequences.set(messageId, [...steps]);
        },
        setUrlPreview: (url, preview) => {
            if (preview === null) urlPreviews.delete(url);
            else urlPreviews.set(url, preview);
        },
        setUrlFailure: (url, failure) => {
            urlFailures.set(url, failure);
        },
        failMessageMedia: (messageId, which) => {
            failedMessageMedia.add(mediaKey(String(messageId), which));
        },
        failUrlMedia: (url, which) => {
            failedUrlMedia.add(mediaKey(url, which));
        },
        setUrlResponseDelay: (ms) => {
            urlResponseDelayMs = ms;
        },
        close: () => server.close(),
    };
};
