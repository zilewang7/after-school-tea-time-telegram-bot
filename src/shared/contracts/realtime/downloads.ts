/**
 * Signed download ticket DTOs for `/api/downloads/ticket` and `/e/:token`.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export type DownloadTicketRequest =
    | {
          readonly kind: 'conv-export';
          readonly chatId: number;
          readonly rootId: number;
          readonly format: 'md' | 'json';
      }
    | {
          readonly kind: 'workspace-file';
          readonly chatId: number;
          readonly rootId: number;
          readonly path: string;
      }
    | {
          readonly kind: 'media';
          readonly chatId: number;
          readonly messageId: number;
          readonly versionId?: number;
          readonly mediaIndex?: number;
          readonly mediaKind: 'msg' | 'ver';
      };

export interface DownloadTicketResponse {
    readonly url: string;
    readonly path: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly expiresAt: string;
}
