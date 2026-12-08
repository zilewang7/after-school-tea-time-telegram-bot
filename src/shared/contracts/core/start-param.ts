/**
 * Pure Telegram Mini App `startapp` / `start_param` codec shared by all Direct
 * Link builders and the panel auth parser.
 *
 * Character set: `[A-Za-z0-9_-]` only (Telegram Direct Link constraint).
 *
 * Legacy formats (preserved unchanged):
 * - `c<chatId>`                   open a chat
 * - `c<chatId>_<rootId>`          open one conversation of a chat
 * - `i<issueId>`                  open an issue
 * - `r<chatId>_<firstMessageId>`  open one bot reply
 * - `s<token>`                    open a public share
 * - `t<token>`                    open a public long-CoT thinking view
 *
 * v2 additions (disjoint from all legacy formats):
 * - `g<token>`                    open a public search fast page (or live upgrade)
 * - `x<token>`                    open a public tool-log fast page (or live upgrade)
 * - `tools`                       open `/tools`
 * - `templates`                   open `/templates`
 * - `shares`                      open `/shares`
 * - `sessions`                    open `/account/sessions`
 * - `ops` / `ops_<subtab>`        open `/ops` or `/ops/<subtab>`
 * - `c<letter><chatId>`           open a chat subpage (`u|s|o|t|n|h|g|l|j`)
 * - `cw<chatId>_<rootId>`         open a conversation workspace
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */

export const OPS_START_SUBTABS = [
    'status',
    'stats',
    'issues',
    'settings',
    'tasks',
    'shares',
    'catalog',
] as const;

export type OpsStartSubtab = (typeof OPS_START_SUBTABS)[number];

export const CHAT_SUB_PAGES = [
    'hub',
    'settings',
    'tools',
    'tasks',
    'notepad',
    'history',
    'studio',
    'shares',
    'jailbreak',
] as const;

export type ChatSubPage = (typeof CHAT_SUB_PAGES)[number];

export type StartParamTarget =
    | { kind: 'chat'; chatId: number }
    | { kind: 'conversation'; chatId: number; rootId: number }
    | { kind: 'issue'; issueId: number }
    | { kind: 'reply'; chatId: number; firstMessageId: number }
    | { kind: 'share'; token: string }
    | { kind: 'thinking'; token: string }
    | { kind: 'search'; token: string }
    | { kind: 'toolLog'; token: string }
    | { kind: 'tools' }
    | { kind: 'templates' }
    | { kind: 'myShares' }
    | { kind: 'sessions' }
    | { kind: 'ops'; subtab?: OpsStartSubtab }
    | { kind: 'chatSub'; chatId: number; page: ChatSubPage }
    | { kind: 'workspace'; chatId: number; rootId: number };

/** Base64url token accepted in share (`s`), thinking (`t`), search (`g`), and toolLog (`x`) start params */
export const START_PARAM_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export const isStartParamToken = (token: string): boolean => START_PARAM_TOKEN_PATTERN.test(token);

const OPS_SUBTAB_PATTERN = /^ops_(status|stats|issues|settings|tasks|shares|catalog)$/;
/** Tried before single-segment chat forms: two-part ids are never a bare chat id */
const CONVERSATION_PATTERN = /^c(-?\d{1,20})_(\d{1,12})$/;
const WORKSPACE_PATTERN = /^cw(-?\d{1,20})_(\d{1,12})$/;
/** Group ids are negative and `-` is allowed in a start_param; reply ids are positive */
const REPLY_PATTERN = /^r(-?\d{1,20})_(\d{1,12})$/;
const CHAT_SUB_PATTERN = /^c([usotnhglj])(-?\d{1,20})$/;
const CHAT_PATTERN = /^c(-?\d{1,20})$/;
const ISSUE_PATTERN = /^i(\d{1,10})$/;
const TOKEN_PATTERN = /^([stgx])([A-Za-z0-9_-]{16,64})$/;

const OPS_SUBTAB_BY_NAME: ReadonlyMap<string, OpsStartSubtab> = new Map(
    OPS_START_SUBTABS.map((subtab) => [subtab, subtab])
);

const CHAT_SUB_PAGE_BY_CODE: ReadonlyMap<string, ChatSubPage> = new Map([
    ['u', 'hub'],
    ['s', 'settings'],
    ['o', 'tools'],
    ['t', 'tasks'],
    ['n', 'notepad'],
    ['h', 'history'],
    ['g', 'studio'],
    ['l', 'shares'],
    ['j', 'jailbreak'],
]);

const CHAT_SUB_CODE_BY_PAGE: Readonly<Record<ChatSubPage, string>> = {
    hub: 'u',
    settings: 's',
    tools: 'o',
    tasks: 't',
    notepad: 'n',
    history: 'h',
    studio: 'g',
    shares: 'l',
    jailbreak: 'j',
};

/** A safe integer from a digit string; null when it overflows */
const safeIntegerOf = (digits: string): number | null => {
    const value = Number(digits);
    return Number.isSafeInteger(value) ? value : null;
};

/** Encode a structured target into the `startapp` query value */
export const encodeStartParam = (target: StartParamTarget): string => {
    switch (target.kind) {
        case 'chat':
            return `c${target.chatId}`;
        case 'conversation':
            return `c${target.chatId}_${target.rootId}`;
        case 'issue':
            return `i${target.issueId}`;
        case 'reply':
            return `r${target.chatId}_${target.firstMessageId}`;
        case 'share':
            return `s${target.token}`;
        case 'thinking':
            return `t${target.token}`;
        case 'search':
            return `g${target.token}`;
        case 'toolLog':
            return `x${target.token}`;
        case 'tools':
            return 'tools';
        case 'templates':
            return 'templates';
        case 'myShares':
            return 'shares';
        case 'sessions':
            return 'sessions';
        case 'ops':
            return target.subtab === undefined ? 'ops' : `ops_${target.subtab}`;
        case 'chatSub':
            return `c${CHAT_SUB_CODE_BY_PAGE[target.page]}${target.chatId}`;
        case 'workspace':
            return `cw${target.chatId}_${target.rootId}`;
    }
};

/** Decode a raw `start_param` string; unknown or malformed values return null */
export const decodeStartParam = (raw: string | null | undefined): StartParamTarget | null => {
    if (raw === null || raw === undefined) return null;

    // 1. Exact literal shortcuts and `ops_<subtab>`
    if (raw === 'tools') return { kind: 'tools' };
    if (raw === 'templates') return { kind: 'templates' };
    if (raw === 'shares') return { kind: 'myShares' };
    if (raw === 'sessions') return { kind: 'sessions' };
    if (raw === 'ops') return { kind: 'ops' };
    const opsMatch = OPS_SUBTAB_PATTERN.exec(raw);
    if (opsMatch?.[1] !== undefined) {
        const subtab = OPS_SUBTAB_BY_NAME.get(opsMatch[1]);
        return subtab === undefined ? null : { kind: 'ops', subtab };
    }

    // 2. Two-segment chat targets: conversation, workspace, reply
    const conversationMatch = CONVERSATION_PATTERN.exec(raw);
    if (conversationMatch?.[1] !== undefined && conversationMatch[2] !== undefined) {
        const chatId = safeIntegerOf(conversationMatch[1]);
        const rootId = safeIntegerOf(conversationMatch[2]);
        if (chatId === null || chatId === 0) return null;
        if (rootId === null || rootId < 1) return null;
        return { kind: 'conversation', chatId, rootId };
    }
    const workspaceMatch = WORKSPACE_PATTERN.exec(raw);
    if (workspaceMatch?.[1] !== undefined && workspaceMatch[2] !== undefined) {
        const chatId = safeIntegerOf(workspaceMatch[1]);
        const rootId = safeIntegerOf(workspaceMatch[2]);
        if (chatId === null || chatId === 0) return null;
        if (rootId === null || rootId < 1) return null;
        return { kind: 'workspace', chatId, rootId };
    }
    const replyMatch = REPLY_PATTERN.exec(raw);
    if (replyMatch?.[1] !== undefined && replyMatch[2] !== undefined) {
        const chatId = safeIntegerOf(replyMatch[1]);
        const firstMessageId = safeIntegerOf(replyMatch[2]);
        if (chatId === null || chatId === 0) return null;
        if (firstMessageId === null || firstMessageId < 1) return null;
        return { kind: 'reply', chatId, firstMessageId };
    }

    // 3. Single-segment chat subpage, bare chat, issue, and 16-64 char token payloads
    const chatSubMatch = CHAT_SUB_PATTERN.exec(raw);
    if (chatSubMatch?.[1] !== undefined && chatSubMatch[2] !== undefined) {
        const page = CHAT_SUB_PAGE_BY_CODE.get(chatSubMatch[1]);
        const chatId = safeIntegerOf(chatSubMatch[2]);
        if (page === undefined || chatId === null || chatId === 0) return null;
        return { kind: 'chatSub', chatId, page };
    }
    const chatMatch = CHAT_PATTERN.exec(raw);
    if (chatMatch?.[1] !== undefined) {
        const chatId = safeIntegerOf(chatMatch[1]);
        return chatId === null || chatId === 0 ? null : { kind: 'chat', chatId };
    }
    const issueMatch = ISSUE_PATTERN.exec(raw);
    if (issueMatch?.[1] !== undefined) {
        const issueId = safeIntegerOf(issueMatch[1]);
        return issueId === null ? null : { kind: 'issue', issueId };
    }
    const tokenMatch = TOKEN_PATTERN.exec(raw);
    if (tokenMatch?.[1] !== undefined && tokenMatch[2] !== undefined) {
        const prefix = tokenMatch[1];
        const token = tokenMatch[2];
        if (prefix === 's') return { kind: 'share', token };
        if (prefix === 't') return { kind: 'thinking', token };
        if (prefix === 'g') return { kind: 'search', token };
        if (prefix === 'x') return { kind: 'toolLog', token };
    }
    return null;
};
