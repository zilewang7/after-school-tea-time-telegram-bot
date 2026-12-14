/**
 * Text of the /model menu, built as entities. A model id is free text and may
 * hold any character; a backtick in it broke the old legacy-Markdown message
 * with a 400, entities never need escaping.
 *
 * The same overview also states the chat's thinking level (thinking-effort
 * design 2026-1113-1742 §4.1): the stored value, its source and — for a value
 * the current model does not offer — the fact that the vendor default applies.
 * Model and thinking changes keep separate history lines (each with its own
 * timestamp) so both can coexist on the same /model menu message.
 */
import { match } from 'ts-pattern';
import { concatMessages, type RenderedMessage } from 'telegram-md-entities';
import type { ModelEffort } from '../config/model-capabilities.js';
import { getTimeZone } from '../config/runtime.js';
import {
    THINKING_EFFORT_DEFAULT_LABEL,
    THINKING_EFFORT_LABELS,
    THINKING_EFFORT_OFF,
    THINKING_EFFORT_OFF_LABEL,
    type ThinkingEffort,
} from '../shared/contracts/thinking-effort.js';
import { codeText, plainText } from '../telegram/formatters/entity-text.js';

/** Where a chat's model comes from */
export type ModelSource = 'global' | 'chat';

export interface ChatModelView {
    /** The model the chat replies with */
    model: string;
    source: ModelSource;
}

/**
 * What the thinking keyboard needs about the current model (design §4.3).
 * `value` is the stored setting; the offered efforts come from the catalog
 * data; the display default is what a null setting resolves to on this model
 * (thinking-effort.ts defaultEffortShownOf).
 */
export interface ChatThinkingView {
    /** Stored setting: null = model default, 'off', or a graded effort */
    readonly value: ThinkingEffort | null;
    /** The graded efforts the current model offers, in catalog order */
    readonly efforts: readonly ModelEffort[];
    /**
     * The level a null setting gets here: the operator's Gemini override, else
     * the vendor default, else the code policy of a model without data; null =
     * nothing explicit is known (the model decides) or a toggle-only model
     */
    readonly defaultEffort: ModelEffort | null;
    /** A toggle model's vendor default enabled state; null = not applicable/unknown */
    readonly defaultEnabled: boolean | null;
    /** Whether the model can switch thinking off/on */
    readonly toggle: boolean;
    /** Whether the model offers any graded effort */
    readonly supported: boolean;
}

/** The current model plus the thinking facts its menu renders */
export interface ChatMenuView {
    readonly model: ChatModelView;
    readonly thinking: ChatThinkingView;
}

/** A model switch recorded on a /model menu message */
export interface ModelChangeRecord {
    readonly previousModel: string;
    /** See formatActionTime */
    readonly actionTime: string;
}

/** A thinking-level switch recorded on a /model menu message */
export interface ThinkingChangeRecord {
    /** Display label of the thinking choice replaced at the time of change */
    readonly previousLabel: string;
    /** See formatActionTime */
    readonly actionTime: string;
}

/** Independent model and thinking change records that can coexist on one menu */
export interface MenuChangeHistory {
    readonly model?: ModelChangeRecord;
    readonly thinking?: ThinkingChangeRecord;
}

const FOOTER: RenderedMessage = concatMessages(
    plainText('\n\n只对本聊天生效。点击下方按钮选择模型或思考等级，也可用 '),
    codeText('/model <模型名>'),
    plainText(' 手动指定，或 '),
    codeText('/model default'),
    plainText(' 恢复全局默认')
);

const MODEL_HISTORY_LINE_RE = /^上一个模型：(.+)（(\d{2}:\d{2}:\d{2} \S+)）$/;
const THINKING_HISTORY_LINE_RE = /^上一个思考等级：(.+)（(\d{2}:\d{2}:\d{2} \S+)）$/;
const LEGACY_MODEL_HISTORY_RE = /^上一个模型：(.+)$/;
const LEGACY_THINKING_HISTORY_RE = /^上一个思考等级：(.+)$/;
const LEGACY_ACTION_TIME_RE = /^操作时间：(\d{2}:\d{2}:\d{2} \S+)$/;

const sourceNoteOf = (source: ModelSource): string =>
    match(source)
        .with('global', () => '（跟随全局默认）')
        .with('chat', () => '（本聊天单独设置）')
        .exhaustive();

/** Clock time of a change, always labeled with the zone it is shown in */
export const formatActionTime = (date: Date = new Date()): string => {
    const timeZone = getTimeZone();
    return `${date.toLocaleTimeString('zh-CN', { hour12: false, timeZone })} ${timeZone}`;
};

/** The enabled state a toggle model boots with, or its graded default */
const defaultThinkingTextOf = (thinking: ChatThinkingView): string => {
    if (thinking.toggle && thinking.defaultEnabled !== null) {
        return thinking.defaultEnabled ? '思考开' : '思考关';
    }
    if (thinking.defaultEffort !== null) return THINKING_EFFORT_LABELS[thinking.defaultEffort];
    return '由模型决定';
};

/** Applicability warning when the stored thinking value is not offered by the current model */
const thinkingIncompatibilityNoteOf = (thinking: ChatThinkingView): string => {
    if (thinking.value === null) return '';
    if (thinking.value === THINKING_EFFORT_OFF) {
        return thinking.toggle ? '' : '（当前模型不支持该档位，将按厂商默认生效）';
    }
    if (!thinking.supported) {
        return '（当前模型不支持该档位，将按厂商默认生效）';
    }
    if (!thinking.efforts.includes(thinking.value)) {
        return '（当前模型不支持该档位，将按最接近的受支持档生效）';
    }
    return '';
};

/**
 * The thinking line of the overview: the stored value with its source, or —
 * when the current model does not offer it — what actually happens next
 * (design §4.3: switching models never clears the stored value).
 */
export const thinkingSummaryOf = (thinking: ChatThinkingView): string => {
    if (thinking.value === null) return `${THINKING_EFFORT_DEFAULT_LABEL}（${defaultThinkingTextOf(thinking)}）`;
    if (thinking.value === THINKING_EFFORT_OFF) {
        if (!thinking.toggle) {
            return `${THINKING_EFFORT_OFF_LABEL}（本聊天设置；当前模型不支持该档位，将按厂商默认生效）`;
        }
        return `${THINKING_EFFORT_OFF_LABEL}（本聊天设置）`;
    }
    const label = THINKING_EFFORT_LABELS[thinking.value];
    // Toggle-only model: a graded value cannot apply, so the vendor default wins.
    if (!thinking.supported) {
        return `${label}（本聊天设置；当前模型不支持该档位，将按厂商默认生效）`;
    }
    // The model has graded levels but not this one: the resolver clamps down
    // and sends the nearest supported level, so the note must say that.
    if (!thinking.efforts.includes(thinking.value)) {
        return `${label}（本聊天设置；当前模型不支持该档位，将按最接近的受支持档生效）`;
    }
    return `${label}（本聊天设置）`;
};

/**
 * The value a change record names: the stored choice only, without the source
 * or the applicability notes — the record tells what changed, not how it applies.
 */
export const thinkingChoiceLabelOf = (thinking: ChatThinkingView): string => {
    if (thinking.value === null) return `${THINKING_EFFORT_DEFAULT_LABEL}（${defaultThinkingTextOf(thinking)}）`;
    if (thinking.value === THINKING_EFFORT_OFF) return THINKING_EFFORT_OFF_LABEL;
    return THINKING_EFFORT_LABELS[thinking.value];
};

/**
 * Recover existing model/thinking change history from a /model menu's text
 * (e.g. after a restart when the in-memory menu history cache is cold).
 */
export const parseMenuChangeHistory = (text: string | undefined): MenuChangeHistory => {
    if (!text) return {};
    const lines = text.split('\n');
    let model: ModelChangeRecord | undefined;
    let thinking: ThinkingChangeRecord | undefined;
    let legacyModel: string | undefined;
    let legacyThinking: string | undefined;
    let legacyTime: string | undefined;

    for (const line of lines) {
        const modelMatch = MODEL_HISTORY_LINE_RE.exec(line);
        if (modelMatch?.[1] && modelMatch[2]) {
            model = { previousModel: modelMatch[1], actionTime: modelMatch[2] };
            continue;
        }
        const thinkingMatch = THINKING_HISTORY_LINE_RE.exec(line);
        if (thinkingMatch?.[1] && thinkingMatch[2]) {
            thinking = { previousLabel: thinkingMatch[1], actionTime: thinkingMatch[2] };
            continue;
        }
        const legacyModelMatch = LEGACY_MODEL_HISTORY_RE.exec(line);
        if (legacyModelMatch?.[1]) {
            legacyModel = legacyModelMatch[1];
            continue;
        }
        const legacyThinkingMatch = LEGACY_THINKING_HISTORY_RE.exec(line);
        if (legacyThinkingMatch?.[1]) {
            legacyThinking = legacyThinkingMatch[1];
            continue;
        }
        const legacyTimeMatch = LEGACY_ACTION_TIME_RE.exec(line);
        if (legacyTimeMatch?.[1]) {
            legacyTime = legacyTimeMatch[1];
        }
    }

    if (model === undefined && legacyModel !== undefined && legacyTime !== undefined) {
        model = { previousModel: legacyModel, actionTime: legacyTime };
    }
    if (thinking === undefined && legacyThinking !== undefined && legacyTime !== undefined) {
        thinking = { previousLabel: legacyThinking, actionTime: legacyTime };
    }

    return {
        ...(model !== undefined ? { model } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
    };
};

/**
 * Unified renderer for the /model menu: shows current model and thinking level,
 * plus independent model and thinking change records (each with its own time)
 * whenever either or both have been modified on this menu.
 */
export const renderModelMenu = (
    view: ChatMenuView,
    history: MenuChangeHistory = {}
): RenderedMessage => {
    const parts: RenderedMessage[] = [];

    if (history.model !== undefined) {
        parts.push(
            plainText('切换为：'),
            codeText(view.model.model),
            plainText(view.model.source === 'global' ? sourceNoteOf('global') : '')
        );
    } else {
        parts.push(
            plainText('当前模型：'),
            codeText(view.model.model),
            plainText(sourceNoteOf(view.model.source))
        );
    }

    if (history.thinking !== undefined) {
        parts.push(
            plainText('\n思考等级切换为：'),
            plainText(thinkingChoiceLabelOf(view.thinking)),
            plainText(thinkingIncompatibilityNoteOf(view.thinking))
        );
    } else {
        parts.push(
            plainText('\n思考等级：'),
            plainText(thinkingSummaryOf(view.thinking))
        );
    }

    if (history.model !== undefined) {
        parts.push(
            plainText('\n上一个模型：'),
            codeText(history.model.previousModel),
            plainText('（'),
            codeText(history.model.actionTime),
            plainText('）')
        );
    }

    if (history.thinking !== undefined) {
        parts.push(
            plainText('\n上一个思考等级：'),
            plainText(history.thinking.previousLabel),
            plainText('（'),
            codeText(history.thinking.actionTime),
            plainText('）')
        );
    }

    parts.push(FOOTER);
    return concatMessages(...parts);
};

/** `/model` without an argument: the chat's model, thinking level and sources */
export const renderModelOverview = (view: ChatMenuView): RenderedMessage => renderModelMenu(view);
