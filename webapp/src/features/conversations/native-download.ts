import { match } from 'ts-pattern';
import type { PanelApiClient } from '../../api';
import type { DownloadTicketRequest, DownloadTicketResponse } from '../../contracts';
import type { HostBridge } from '../../host';

/** Step 1 of the two-step signed download; requested at click time and never cached (120 s TTL). */
export const requestDownloadTicket = (
    api: PanelApiClient,
    request: DownloadTicketRequest,
    signal?: AbortSignal
): Promise<DownloadTicketResponse> =>
    api.requestJson<DownloadTicketResponse>({
        method: 'POST',
        path: '/api/downloads/ticket',
        body: request,
        signal,
    });

export type SignedDownloadResult =
    | { readonly kind: 'started'; readonly fileName: string; readonly native: boolean }
    | { readonly kind: 'cancelled' }
    /** Ticket request or host download failed: the caller runs its text fallback. */
    | { readonly kind: 'fallback' };

/**
 * Ticket -> `host.files.download({ kind: 'signed-url' })`: Telegram >= 8.0 opens the native
 * `downloadFile` popup with the absolute URL; other hosts click a same-origin `/e/:token` link.
 */
export const runSignedDownload = async (
    api: PanelApiClient,
    host: HostBridge,
    request: DownloadTicketRequest
): Promise<SignedDownloadResult> => {
    let ticket: DownloadTicketResponse;
    try {
        ticket = await requestDownloadTicket(api, request);
    } catch {
        return { kind: 'fallback' };
    }
    const outcome = await host.files.download({
        kind: 'signed-url',
        url: host.capabilities.nativeDownloadFile ? ticket.url : ticket.path,
        fileName: ticket.fileName,
    });
    return match(outcome)
        .returnType<SignedDownloadResult>()
        .with({ status: 'started' }, (started) => ({
            kind: 'started',
            fileName: ticket.fileName,
            native: started.method === 'telegram-native',
        }))
        .with({ status: 'cancelled' }, () => ({ kind: 'cancelled' }))
        .with({ status: 'failed' }, () => ({ kind: 'fallback' }))
        .exhaustive();
};
