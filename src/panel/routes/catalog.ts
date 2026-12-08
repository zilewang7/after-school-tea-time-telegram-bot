/**
 * Read-only reference catalog route (`GET /api/catalog/reference`) supporting
 * the `/catalog` page: aggregates repository `skills/` specs (via L3
 * `skill-registry`) and `STICKER_CATALOG` metadata (via L2 `sticker-catalog`).
 *
 * Strictly read-only, zero DB writes, and filters `ownerOnly` skills from
 * non-owner callers.
 */
import type { Hono } from 'hono';
import { getSkillRegistry, type SkillEntry } from '../../reply/skills/skill-registry.js';
import { STICKER_CATALOG } from '../../services/sticker-catalog.js';
import type {
    CatalogReferenceResponse,
    ReferenceSkillItem,
    ReferenceStickerItem,
} from '../../shared/contracts/core/reference-catalog.js';
import { requireAuth, type PanelEnv } from '../context.js';

const STICKER_PACK_NAME = 'ColorfulHachimi';
const SKILL_BODY_PREVIEW_MAX_CHARS = 1600;

const triggersOfSkill = (entry: SkillEntry): readonly string[] => {
    const triggers: string[] = [];
    for (const tool of entry.requiredTools) {
        triggers.push(`需工具: ${tool}`);
    }
    if (entry.anyTools.length > 0) {
        triggers.push(`任一工具: ${entry.anyTools.join(' / ')}`);
    }
    for (const flag of entry.requiredFlags) {
        triggers.push(`需特性: ${flag}`);
    }
    return triggers;
};

const truncateBodyPreview = (body: string): { readonly preview: string; readonly truncated: boolean } => {
    const trimmed = body.trim();
    const chars = Array.from(trimmed);
    if (chars.length <= SKILL_BODY_PREVIEW_MAX_CHARS) {
        return { preview: trimmed, truncated: false };
    }
    return {
        preview: `${chars.slice(0, SKILL_BODY_PREVIEW_MAX_CHARS).join('').trimEnd()}\n…`,
        truncated: true,
    };
};

const toReferenceSkillItem = (entry: SkillEntry): ReferenceSkillItem => {
    const { preview, truncated } = truncateBodyPreview(entry.body);
    return {
        name: entry.name,
        description: entry.description,
        version: entry.version,
        scope: entry.scope,
        ownerOnly: entry.ownerOnly,
        requiredTools: entry.requiredTools,
        anyTools: entry.anyTools,
        requiredFlags: entry.requiredFlags,
        triggers: triggersOfSkill(entry),
        bodyPreview: preview,
        bodyTruncated: truncated,
    };
};

const REFERENCE_STICKERS: readonly ReferenceStickerItem[] = STICKER_CATALOG.map((entry) => ({
    packIndex: entry.packIndex,
    label: entry.label,
    emoji: entry.emoji,
    ...(entry.duplicateOf === undefined ? {} : { duplicateOf: entry.duplicateOf }),
}));

export const registerCatalogRoute = (app: Hono<PanelEnv>): void => {
    app.get('/api/catalog/reference', (context) => {
        const auth = requireAuth(context);
        const skills = getSkillRegistry()
            .filter((entry) => !entry.ownerOnly || auth.user.isOwner)
            .map(toReferenceSkillItem);
        const payload: CatalogReferenceResponse = {
            skills,
            stickers: REFERENCE_STICKERS,
            stickerPackName: STICKER_PACK_NAME,
        };
        return context.json(payload);
    });
};
