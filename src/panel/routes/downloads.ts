/**
 * Two-step signed download endpoints (Phase 3 Slice 3C):
 * - `POST /api/downloads/ticket` (authenticated, enforces per-resource access)
 * - `GET /e/:token` (unauthenticated headless download for TG Bot API 8.0 `downloadFile`)
 */
import type { Readable } from 'node:stream';
import type { Hono } from 'hono';
import { match } from 'ts-pattern';
import { findChat } from '../../db/queries/panel-registry.js';
import { openGcsReadStream } from '../../services/gcs-service.js';
import { openCachedMediaStream } from '../../services/media-cache-service.js';
import { normalizeWorkspacePath, readWorkspaceFile } from '../../services/workspace-service.js';
import type { DownloadTicketResponse } from '../../shared/contracts/realtime/downloads.js';
import { requireChatAccess } from '../access/require-access.js';
import { requireAuth, type PanelEnv } from '../context.js';
import { PANEL_MESSAGES, PanelError } from '../errors.js';
import { resolveMessageMedia, resolveVersionMedia, type ResolvedMedia } from '../media/media-content.js';
import { checkBodyKeys, invalid, readJsonObject } from '../request.js';
import { clientIpOf, createPublicRateLimiter, PUBLIC_RATE_LIMIT } from '../share/public-routes.js';
import {
    attachmentContentDisposition,
    sanitizeDownloadFileName,
    type SignedExportSigner,
} from '../share/signed-export.js';
import { baseUrlOfRequest } from '../share/share-urls.js';
import { buildConversationExport, renderConversationExport } from '../views/conversation-export.js';
import type { ConversationRouteDeps } from './conversation-deps.js';
import { requireConversationRoot, requireMember } from './conversation-params.js';

const EXPORT_MAX_BYTES = 5 * 1024 * 1024;
const NO_STORE = 'no-store';
const NOINDEX = 'noindex, nofollow';

const CONV_EXPORT_KEYS: ReadonlySet<string> = new Set(['kind', 'chatId', 'rootId', 'format']);
const WORKSPACE_FILE_KEYS: ReadonlySet<string> = new Set(['kind', 'chatId', 'rootId', 'path']);
const MEDIA_KEYS: ReadonlySet<string> = new Set([
    'kind',
    'chatId',
    'messageId',
    'versionId',
    'mediaIndex',
    'mediaKind',
]);

const parseBodyChatId = (raw: unknown): number => {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw === 0) {
        throw invalid(PANEL_MESSAGES.invalidChatId);
    }
    return raw;
};

const parseBodyPositiveInt = (raw: unknown, name: string): number => {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
        throw invalid(`${name} 必须是正整数`);
    }
    return raw;
};

const parseOptionalNonNegativeInt = (raw: unknown, name: string): number | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
        throw invalid(`${name} 必须是非负整数`);
    }
    return raw;
};

const extensionOfMime = (mimeType: string): string => {
    const clean = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
    return match(clean)
        .with('image/png', () => 'png')
        .with('image/jpeg', () => 'jpg')
        .with('image/webp', () => 'webp')
        .with('image/gif', () => 'gif')
        .with('video/mp4', () => 'mp4')
        .with('video/webm', () => 'webm')
        .with('audio/ogg', () => 'ogg')
        .with('audio/mpeg', () => 'mp3')
        .with('audio/wav', () => 'wav')
        .with('application/pdf', () => 'pdf')
        .with('application/json', () => 'json')
        .with('text/markdown', () => 'md')
        .with('text/plain', () => 'txt')
        .otherwise(() => 'bin');
};

const mediaDownloadFileName = (media: ResolvedMedia, messageId: number, mediaIndex: number): string => {
    if (media.fileName !== null && media.fileName !== '') {
        return sanitizeDownloadFileName(media.fileName, `media-${messageId}.bin`);
    }
    const ext = extensionOfMime(media.mimeType);
    const suffix = mediaIndex > 0 ? `-${mediaIndex}` : '';
    return sanitizeDownloadFileName(`media-${messageId}${suffix}.${ext}`);
};

const downloadHeadersOf = (mimeType: string, fileName: string, contentLength?: number | null): Record<string, string> => ({
    'Content-Type': mimeType,
    'Content-Disposition': attachmentContentDisposition(fileName),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': NO_STORE,
    'X-Robots-Tag': NOINDEX,
    ...(contentLength !== undefined && contentLength !== null ? { 'Content-Length': String(contentLength) } : {}),
});

const notFoundDownload = (): Response =>
    new Response('Not Found', {
        status: 404,
        headers: { 'Cache-Control': NO_STORE, 'X-Robots-Tag': NOINDEX },
    });

export interface DownloadRouteDeps {
    readonly exportSigner: SignedExportSigner;
    readonly conversationDeps: ConversationRouteDeps;
    readonly now?: () => number;
    readonly rateLimit?: { readonly limit: number; readonly windowMs: number };
}

/** Authenticated ticket issuance (`POST /api/downloads/ticket`). */
export const registerDownloadTicketRoute = (app: Hono<PanelEnv>, deps: DownloadRouteDeps): void => {
    app.post('/api/downloads/ticket', async (context) => {
        const auth = requireAuth(context);
        const body = await readJsonObject(context);
        const kind = body.kind;
        if (kind !== 'conv-export' && kind !== 'workspace-file' && kind !== 'media') {
            throw invalid('kind 必须是 conv-export、workspace-file 或 media');
        }

        const origin = baseUrlOfRequest(context.req.url);

        if (kind === 'conv-export') {
            checkBodyKeys(body, CONV_EXPORT_KEYS, ['kind', 'chatId', 'rootId', 'format']);
            const chatId = parseBodyChatId(body.chatId);
            const granted = await requireChatAccess(auth, chatId);
            requireMember(granted);
            const rootId = parseBodyPositiveInt(body.rootId, 'rootId');
            const format = body.format;
            if (format !== 'md' && format !== 'json') {
                throw invalid('format 只能是 md 或 json');
            }
            await requireConversationRoot(chatId, rootId);

            const signed = deps.exportSigner.sign({
                kind: 'conv-export',
                chatId,
                rootId,
                format,
                userId: auth.user.id,
            });
            const fileName = sanitizeDownloadFileName(`conversation-${chatId}-${rootId}.${format}`);
            const mimeType = format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8';
            const response: DownloadTicketResponse = {
                url: `${origin}${signed.path}`,
                path: signed.path,
                fileName,
                mimeType,
                expiresAt: signed.expiresAt,
            };
            return context.json(response);
        }

        if (kind === 'workspace-file') {
            checkBodyKeys(body, WORKSPACE_FILE_KEYS, ['kind', 'chatId', 'rootId', 'path']);
            const chatId = parseBodyChatId(body.chatId);
            const granted = await requireChatAccess(auth, chatId);
            requireMember(granted);
            const rootId = parseBodyPositiveInt(body.rootId, 'rootId');
            await requireConversationRoot(chatId, rootId);
            if (typeof body.path !== 'string') throw invalid('path 必须是字符串');
            const normalized = normalizeWorkspacePath(body.path);
            if (!normalized.ok) throw invalid(normalized.error);

            const file = await readWorkspaceFile(chatId, rootId, normalized.path);
            if (file === null) {
                throw new PanelError('not_found', '工作区里找不到该文件');
            }

            const signed = deps.exportSigner.sign({
                kind: 'workspace-file',
                chatId,
                rootId,
                path: file.path,
                userId: auth.user.id,
            });
            const fileName = sanitizeDownloadFileName(file.path, 'workspace.txt');
            const response: DownloadTicketResponse = {
                url: `${origin}${signed.path}`,
                path: signed.path,
                fileName,
                mimeType: file.mimeType,
                expiresAt: signed.expiresAt,
            };
            return context.json(response);
        }

        checkBodyKeys(body, MEDIA_KEYS, ['kind', 'chatId', 'messageId', 'mediaKind']);
        const chatId = parseBodyChatId(body.chatId);
        const granted = await requireChatAccess(auth, chatId);
        const messageId = parseBodyPositiveInt(body.messageId, 'messageId');
        const mediaKind = body.mediaKind;
        if (mediaKind !== 'msg' && mediaKind !== 'ver') {
            throw invalid('mediaKind 必须是 msg 或 ver');
        }
        if (mediaKind === 'msg') {
            requireMember(granted);
        }
        const versionId =
            body.versionId === undefined ? undefined : parseBodyPositiveInt(body.versionId, 'versionId');
        const mediaIndex = parseOptionalNonNegativeInt(body.mediaIndex, 'mediaIndex') ?? 0;

        const resolved =
            mediaKind === 'msg'
                ? await resolveMessageMedia(chatId, messageId, mediaIndex)
                : await resolveVersionMedia(chatId, messageId, versionId ?? null, mediaIndex);
        if (resolved === null) {
            throw new PanelError('not_found', '找不到可下载的媒体文件');
        }

        const signed =
            mediaKind === 'msg'
                ? deps.exportSigner.sign({
                      kind: 'media-msg',
                      chatId,
                      messageId,
                      mediaIndex,
                      userId: auth.user.id,
                  })
                : deps.exportSigner.sign({
                      kind: 'media-ver',
                      chatId,
                      messageId,
                      ...(versionId === undefined ? {} : { versionId }),
                      mediaIndex,
                      userId: auth.user.id,
                  });

        const fileName = mediaDownloadFileName(resolved, messageId, mediaIndex);
        const response: DownloadTicketResponse = {
            url: `${origin}${signed.path}`,
            path: signed.path,
            fileName,
            mimeType: resolved.mimeType,
            expiresAt: signed.expiresAt,
        };
        return context.json(response);
    });
};

const nodeReadableToWebStream = (source: Readable): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
        start(controller) {
            source.on('data', (chunk: unknown) => {
                if (chunk instanceof Uint8Array) {
                    controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                } else if (typeof chunk === 'string') {
                    controller.enqueue(Buffer.from(chunk, 'utf8'));
                }
            });
            source.on('end', () => controller.close());
            source.on('error', (error: Error) => controller.error(error));
        },
        cancel() {
            source.destroy();
        },
    });

const respondMediaAttachment = async (media: ResolvedMedia, fileName: string): Promise<Response> => {
    if (media.inlineData !== null) {
        return new Response(new Uint8Array(media.inlineData), {
            status: 200,
            headers: downloadHeadersOf(media.mimeType, fileName, media.inlineData.length),
        });
    }
    if (media.cacheKey !== undefined && media.cacheKey !== null) {
        const opened = await openCachedMediaStream(media.cacheKey);
        if (opened === null) return notFoundDownload();
        return new Response(nodeReadableToWebStream(opened.stream), {
            status: 200,
            headers: downloadHeadersOf(media.mimeType, fileName, opened.sizeBytes ?? media.sizeBytes),
        });
    }
    if (media.gsUri !== null) {
        const stream = await openGcsReadStream(media.gsUri);
        if (stream === null) return notFoundDownload();
        return new Response(nodeReadableToWebStream(stream), {
            status: 200,
            headers: downloadHeadersOf(media.mimeType, fileName, media.sizeBytes),
        });
    }
    return notFoundDownload();
};

/** Headless signed download endpoint (`GET /e/:token`), mounted outside `/api/*` auth. */
export const registerSignedExportRoute = (app: Hono<PanelEnv>, deps: DownloadRouteDeps): void => {
    const now = deps.now ?? Date.now;
    const allow = createPublicRateLimiter({ ...(deps.rateLimit ?? PUBLIC_RATE_LIMIT), now });

    app.get('/e/:token', async (context) => {
        if (!allow(clientIpOf(context))) {
            return context.text('Too Many Requests', 429, {
                'Retry-After': '60',
                'Cache-Control': NO_STORE,
                'X-Robots-Tag': NOINDEX,
            });
        }
        const payload = deps.exportSigner.verify(context.req.param('token'));
        if (payload === null) return notFoundDownload();

        if (payload.k === 'conv-export') {
            if (payload.r === undefined || payload.f === undefined) return notFoundDownload();
            const chat = await findChat(payload.c);
            if (chat === null) return notFoundDownload();
            try {
                await requireConversationRoot(payload.c, payload.r);
            } catch {
                return notFoundDownload();
            }
            const exported = await buildConversationExport({
                chat,
                rootId: payload.r,
                toolApi: deps.conversationDeps.toolApi,
                now: new Date(now()),
            });
            const rendered = renderConversationExport(exported, payload.f);
            const bodyBytes = Buffer.byteLength(rendered.body, 'utf8');
            if (bodyBytes > EXPORT_MAX_BYTES) return notFoundDownload();
            return new Response(rendered.body, {
                status: 200,
                headers: downloadHeadersOf(rendered.contentType, rendered.fileName, bodyBytes),
            });
        }

        if (payload.k === 'workspace-file') {
            if (payload.r === undefined || payload.p === undefined) return notFoundDownload();
            // Always re-run path normalization before reading from SQLite
            const normalized = normalizeWorkspacePath(payload.p);
            if (!normalized.ok) return notFoundDownload();
            const file = await readWorkspaceFile(payload.c, payload.r, normalized.path);
            if (file === null) return notFoundDownload();
            const fileName = sanitizeDownloadFileName(file.path, 'workspace.txt');
            const bytes = Buffer.from(file.content, 'utf8');
            return new Response(new Uint8Array(bytes), {
                status: 200,
                headers: downloadHeadersOf(file.mimeType, fileName, bytes.length),
            });
        }

        if (payload.m === undefined) return notFoundDownload();
        const mediaIndex = payload.i ?? 0;
        const resolved =
            payload.k === 'media-msg'
                ? await resolveMessageMedia(payload.c, payload.m, mediaIndex)
                : await resolveVersionMedia(payload.c, payload.m, payload.v ?? null, mediaIndex);
        if (resolved === null) return notFoundDownload();
        const fileName = mediaDownloadFileName(resolved, payload.m, mediaIndex);
        return respondMediaAttachment(resolved, fileName);
    });
};
