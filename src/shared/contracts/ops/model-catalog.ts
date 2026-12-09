/**
 * Owner-only model catalog & capability reconciliation DTOs (`/api/model-catalog`
 * and `/api/model-catalog/refresh`) shared between the backend and Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { PlatformType } from '../core/common.js';
import type { GradedThinkingEffort } from '../chat/thinking-effort.js';

export type ModelTraitsOrigin = 'catalog' | 'seed' | 'code';

export const CAPABILITY_SOURCES = ['code', 'models-dev', 'manual', 'official', 'probe', 'traffic'] as const;
export type ModelCapabilitySource = (typeof CAPABILITY_SOURCES)[number];

export type ModelCapabilityConfidence = 'high' | 'medium' | 'low';

export interface CapabilityFieldProvenance {
    readonly source: ModelCapabilitySource;
    readonly checkedOn?: string;
    readonly confidence?: ModelCapabilityConfidence;
    readonly lane?: string;
    readonly ref?: string;
}

export type CapabilityProvenanceMap = Partial<Record<string, CapabilityFieldProvenance>>;

export type PlatformLaneFingerprints = Partial<Record<PlatformType, string>>;

export type ModelCatalogKind = 'chat' | 'image';

export const MODEL_MODALITIES = ['text', 'image', 'audio', 'video', 'pdf'] as const;
export type ModelModalityName = (typeof MODEL_MODALITIES)[number];

export const MODEL_APIS = ['responses', 'chat-completions', 'messages', 'generate-content'] as const;
export type ModelApiName = (typeof MODEL_APIS)[number];

export type ModelToolsMixing = 'allowed' | 'denied' | 'unknown';

export interface ModelCapabilityModalities {
    readonly input?: readonly ModelModalityName[];
    readonly output?: readonly ModelModalityName[];
}

export interface ModelCapabilityReasoning {
    readonly supported: boolean;
    readonly toggle?: boolean;
    readonly efforts?: readonly GradedThinkingEffort[];
    readonly defaultEffort?: GradedThinkingEffort | null;
    readonly defaultEnabled?: boolean | null;
    readonly source?: ModelCapabilitySource;
    readonly checkedOn?: string;
    readonly confidence?: ModelCapabilityConfidence;
}

export interface ModelCapabilityApiFlags {
    readonly reasoning?: boolean;
    readonly tools?: boolean;
    readonly structuredOutput?: boolean;
}

export type ModelCatalogApis = Partial<Record<ModelApiName, ModelCapabilityApiFlags>>;

export interface ModelCapabilitiesView {
    readonly schema?: 1;
    readonly kind: ModelCatalogKind;
    readonly vision: boolean;
    readonly imageOutput: boolean;
    readonly tools: boolean;
    readonly reasoningEffort: readonly string[];
    readonly contextTokens: number | null;
    readonly outputTokens: number | null;
    readonly modalities?: ModelCapabilityModalities;
    readonly reasoning?: ModelCapabilityReasoning;
    readonly apis?: ModelCatalogApis;
    readonly toolsMixing?: ModelToolsMixing;
    readonly nativeTools?: { readonly imageSearchGrounding?: boolean };
    readonly source?: ModelCapabilitySource;
    readonly checkedOn?: string;
    readonly confidence?: ModelCapabilityConfidence;
    readonly provenance?: CapabilityProvenanceMap;
    readonly laneFingerprints?: PlatformLaneFingerprints;
}

export type ReconciledTraitField =
    | 'imageOutput'
    | 'imageInput'
    | 'mediaInput'
    | 'clientTools'
    | 'geminiToolsMixing'
    | 'imageSearchGrounding'
    | 'xhighThinking'
    | 'outputTokens';

export interface ReconciledTraitEntry {
    readonly field: ReconciledTraitField;
    readonly data: boolean | number | null;
    readonly code: boolean | number | null;
    readonly runtime: boolean | number | null;
    readonly origin: 'data' | 'code';
    readonly differs: boolean;
}

export interface ModelTraitReconciliationRow {
    readonly model: string;
    readonly platform: PlatformType;
    readonly origin: ModelTraitsOrigin;
    readonly inCatalog: boolean;
    readonly enabled: boolean;
    readonly entries: readonly ReconciledTraitEntry[];
    readonly diffCount: number;
}

export interface CatalogTraitsReconciliation {
    readonly catalogVersion: string;
    readonly rows: readonly ModelTraitReconciliationRow[];
    readonly totalDiffs: number;
}

export interface ModelCatalogTierPriceView {
    readonly inputPerM: number;
    readonly cachedInputPerM: number;
    readonly outputPerM: number;
    readonly cacheWritePerM?: number | null;
    readonly imageOutputPerM?: number | null;
    readonly perImageUsd?: number | null;
    readonly source: string;
    readonly checkedOn: string;
    /** True when created by an owner manual price override rather than built-in seed or upstream sync. */
    readonly isManualOverride: boolean;
    readonly note?: string | null;
}

export interface ModelCatalogPricingView {
    readonly standard: ModelCatalogTierPriceView | null;
    readonly priority: ModelCatalogTierPriceView | null;
}

export interface ModelCatalogEntryView {
    readonly id: string;
    readonly label: string;
    readonly platform: string | null;
    readonly enabled: boolean;
    readonly source: string;
    readonly checkedOn: string;
    readonly confidence: string;
    readonly traitsOrigin: ModelTraitsOrigin;
    readonly capabilities: ModelCapabilitiesView;
    readonly note?: string | null;
    /** Current effective pricing across standard/priority tiers; null when unpriced. */
    readonly pricing?: ModelCatalogPricingView | null;
}

export interface ModelCatalogResponse {
    readonly catalogVersion: string;
    readonly reconciliation: CatalogTraitsReconciliation;
    readonly models: readonly ModelCatalogEntryView[];
}

export interface ModelCatalogPriceChangeSummary {
    readonly model: string;
    readonly tier: 'standard' | 'priority';
    readonly summary: string;
}

export interface ModelCatalogCapabilityChangeSummary {
    readonly model: string;
    readonly summary: string;
    readonly fields: readonly string[];
}

export interface ModelCatalogRefreshResponse {
    readonly outcome: 'ok' | 'failed' | 'busy';
    readonly dryRun: boolean;
    readonly priceTableVersion: string;
    readonly catalogVersion: string;
    readonly pricesApplied: number;
    readonly pricesSkipped: number;
    readonly capabilitiesApplied: number;
    readonly capabilitiesSkipped: number;
    readonly priceChanges: readonly ModelCatalogPriceChangeSummary[];
    readonly capabilityChanges: readonly ModelCatalogCapabilityChangeSummary[];
    readonly warnings: readonly string[];
    readonly errors: readonly string[];
}

export interface ModelCatalogPriceOverrideInput {
    readonly tier?: 'standard' | 'priority';
    readonly inputPerM: number;
    readonly cachedInputPerM?: number;
    readonly cacheWritePerM?: number | null;
    readonly outputPerM: number;
    readonly imageOutputPerM?: number | null;
    readonly perImageUsd?: number | null;
    readonly note?: string | null;
}

export interface ModelCatalogPatchRequest {
    readonly enabled?: boolean;
    readonly note?: string | null;
    readonly priceOverride?: ModelCatalogPriceOverrideInput;
}

export interface ModelCatalogPatchResponse {
    readonly catalogVersion: string;
    readonly priceTableVersion: string;
    readonly model: ModelCatalogEntryView;
    readonly priceUpdated: boolean;
}
