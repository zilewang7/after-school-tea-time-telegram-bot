import type {
    IssueKind,
    IssueSeverity,
    IssueSource,
    IssueStatus,
    ScheduleMode,
    ScheduleStatusFilter,
    ShareKind,
    ShareListScope,
    ShareStatusFilter,
    StatsRangeKey,
} from '../contracts';

export interface IssueQueryKeyFilter {
    readonly status?: IssueStatus | null;
    readonly kind?: IssueKind | null;
    readonly severity?: IssueSeverity | null;
    readonly source?: IssueSource | null;
    readonly chatId?: number | null;
    readonly q?: string | null;
    readonly offset?: number;
    readonly limit?: number;
}

export interface NotepadQueryKeyFilter {
    readonly query?: string;
    readonly tag?: string;
}

export interface OpsTasksQueryKeyFilter {
    readonly status?: ScheduleStatusFilter;
    readonly chatId?: number | null;
    readonly mode?: ScheduleMode | null;
    readonly beforeId?: number | null;
}

export interface ShareListQueryKeyFilter {
    readonly scope: ShareListScope;
    readonly chatId?: number | null;
    readonly status?: ShareStatusFilter;
    readonly kind?: ShareKind | null;
}

/** Deterministic mutation scope ID guaranteeing FIFO serial PATCHes per chatId. */
export const chatSettingsScopeId = (chatId: number): string => `chat-settings:${chatId}`;

/** TanStack Query v5 `scope` object for serialized per-chat settings writes. */
export const chatSettingsScope = (chatId: number): { readonly id: string } => ({
    id: chatSettingsScopeId(chatId),
});

/** Centralized, hierarchical TanStack Query key factory for the v2 Mini App. */
export const panelQueryKeys = {
    all: ['panel'] as const,
    health: () => ['panel', 'health'] as const,
    webConfig: () => ['panel', 'web-config'] as const,
    me: () => ['panel', 'me'] as const,
    status: () => ['panel', 'status'] as const,
    opsDependencies: () => ['panel', 'ops', 'dependencies'] as const,
    opsConfigSummary: () => ['panel', 'ops', 'config-summary'] as const,
    globalSettings: () => ['panel', 'global-settings'] as const,
    modelCatalog: (includeDisabled: boolean) => ['panel', 'model-catalog', { includeDisabled }] as const,
    promptTemplates: () => ['panel', 'prompt-templates'] as const,
    promptTemplateDetail: (templateId: number) => ['panel', 'prompt-templates', templateId] as const,
    chats: () => ['panel', 'chats'] as const,
    chat: (chatId: number) => ['panel', 'chats', chatId] as const,
    chatDetail: (chatId: number) => ['panel', 'chats', chatId, 'detail'] as const,
    chatActiveReplies: (chatId: number) => ['panel', 'chats', chatId, 'active-replies'] as const,
    chatPromptTemplates: (chatId: number) => ['panel', 'chats', chatId, 'prompt-templates'] as const,
    chatNotepad: (chatId: number, filters: NotepadQueryKeyFilter = {}) =>
        ['panel', 'chats', chatId, 'notepad', filters] as const,
    chatNotepadAudit: (chatId: number) => ['panel', 'chats', chatId, 'notepad', 'audit'] as const,
    chatScheduledTasks: (chatId: number, status: ScheduleStatusFilter = 'active') =>
        ['panel', 'chats', chatId, 'scheduled-tasks', status] as const,
    chatMembers: (chatId: number, q = '') =>
        ['panel', 'chats', chatId, 'members', q] as const,
    opsTasks: (filters: OpsTasksQueryKeyFilter = {}) =>
        ['panel', 'ops', 'tasks', filters] as const,
    chatConversations: (chatId: number) => ['panel', 'chats', chatId, 'conversations'] as const,
    conversationTree: (chatId: number, rootId: number) =>
        ['panel', 'chats', chatId, 'conversations', rootId] as const,
    replyDetail: (chatId: number, firstMessageId: number) =>
        ['panel', 'chats', chatId, 'replies', firstMessageId] as const,
    audit: (chatId: number | null) => ['panel', 'audit', chatId ?? 'global'] as const,
    stats: (chatId: number | null, range: StatsRangeKey) => ['panel', 'stats', chatId ?? 'global', range] as const,
    issues: (filters: IssueQueryKeyFilter = {}) => ['panel', 'issues', filters] as const,
    issueDetail: (issueId: number) => ['panel', 'issues', issueId] as const,
    sharesList: (filters: ShareListQueryKeyFilter) => ['panel', 'shares', filters] as const,
    webSessions: () => ['panel', 'auth', 'sessions'] as const,
    catalogReference: () => ['panel', 'catalog', 'reference'] as const,
} as const;
