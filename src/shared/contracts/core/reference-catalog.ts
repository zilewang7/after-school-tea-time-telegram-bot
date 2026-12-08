/**
 * Read-only reference catalog DTOs (`GET /api/catalog/reference`) aggregating
 * repository skill specifications and the fixed sticker catalog.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export type ReferenceSkillScope = 'all' | 'group' | 'private';

export interface ReferenceSkillItem {
    readonly name: string;
    readonly description: string;
    readonly version: string;
    readonly scope: ReferenceSkillScope;
    readonly ownerOnly: boolean;
    readonly requiredTools: readonly string[];
    readonly anyTools: readonly string[];
    readonly requiredFlags: readonly string[];
    readonly triggers: readonly string[];
    readonly bodyPreview: string;
    readonly bodyTruncated: boolean;
}

export interface ReferenceStickerItem {
    readonly packIndex: number;
    readonly label: string;
    readonly emoji: string;
    readonly duplicateOf?: number;
}

export interface CatalogReferenceResponse {
    readonly skills: readonly ReferenceSkillItem[];
    readonly stickers: readonly ReferenceStickerItem[];
    readonly stickerPackName: string;
}
