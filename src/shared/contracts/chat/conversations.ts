/**
 * Conversation list, tree, model view, link splicing, and message exclusion
 * DTOs shared between the panel API and the Mini App.
 *
 * Pure TypeScript with zero Node/DOM/external dependencies.
 */
import type { MediaAttachment, VisibleChatAccess } from '../core/common.js';
import type { JailbreakSessionView } from './jailbreak.js';
import type { AppliedPromptTemplate } from './prompt-templates.js';
import type { ReplySummary } from './replies.js';
import type { WorkspaceSummaryHint } from './workspace.js';

export type TreeEdge = 'reply' | 'link' | 'reply-target';

export interface AuthorView {
    userId: number | null;
    name: string;
    username: string | null;
}

interface TreeNodePosition {
    messageId: number;
    number: number | null;
    date: string;
    parentId: number | null;
    edge: TreeEdge | null;
}

export interface ReplyTarget {
    messageId: number;
    number: number | null;
    kind: 'user' | 'bot';
    authorName: string | null;
    snippet: string | null;
    mediaHint: string | null;
}

export interface ObserverUserNode extends TreeNodePosition {
    kind: 'user';
    redacted: true;
    excluded: boolean;
}

export interface MemberUserNode extends TreeNodePosition {
    kind: 'user';
    redacted: false;
    author: AuthorView;
    text: string | null;
    quote: string | null;
    annotations: string[];
    mediaHint: string | null;
    linkPreview: string | null;
    ocrText: string | null;
    excluded: boolean;
    deleted: boolean;
    replyTo: ReplyTarget | null;
    media: MediaAttachment[];
    previewMedia: MediaAttachment[];
    telegramLink: string | null;
}

export interface BotNode extends TreeNodePosition {
    kind: 'bot';
    excluded: boolean;
    deleted: boolean;
    replyTo: ReplyTarget | null;
    reply: ReplySummary;
}

export type TreeNode = ObserverUserNode | MemberUserNode | BotNode;

export interface ConversationTreeResponse {
    access: VisibleChatAccess;
    rootId: number;
    triggerId: number;
    generating: boolean;
    nodes: TreeNode[];
    workspaceSummary?: WorkspaceSummaryHint | null;
    jailbreak?: JailbreakSessionView | null;
}

export interface ObserverUserRoot {
    messageId: number;
    date: string;
    kind: 'user';
    redacted: true;
    excluded: boolean;
}

export interface MemberUserRoot {
    messageId: number;
    date: string;
    kind: 'user';
    redacted: false;
    excluded: boolean;
    author: AuthorView;
    excerpt: string;
}

export interface BotRoot {
    messageId: number;
    date: string;
    kind: 'bot';
    excluded: boolean;
    excerpt: string;
}

export type ConversationRoot = ObserverUserRoot | MemberUserRoot | BotRoot;

export interface ConversationListItem {
    rootId: number;
    lastActivityAt: string;
    messageCount: number;
    replyCount: number;
    lastModel: string | null;
    generating: boolean;
    hasError: boolean;
    root: ConversationRoot;
}

export interface ConversationListResponse {
    conversations: ConversationListItem[];
    nextBefore: string | null;
}

export interface ModelViewPart {
    type: 'text' | 'image' | 'media';
    text: string;
}

export interface ModelViewTurn {
    role: 'user' | 'assistant' | 'system';
    parts: ModelViewPart[];
}

export interface ModelView {
    at: number;
    excludedReplyId: number | null;
    model: string;
    asModel: boolean;
    computedAt: string;
    systemPrompt: string;
    tools: string[];
    addendumTemplates: AppliedPromptTemplate[];
    addendumCustom: boolean;
    turns: ModelViewTurn[];
    numbers: Array<{ number: number; messageId: number }>;
}

export interface LinkSpliceResponse {
    attachedRoots: number;
    foreign: number[];
    missing: number[];
    alreadyInTree: number[];
    invalid: string[];
    notice: string | null;
}

export interface ExcludedMessageResponse {
    messageId: number;
    excluded: true;
    createdAt: string;
    createdBy: number;
}

export interface IncludedMessageResponse {
    messageId: number;
    excluded: false;
}

export type ExclusionBatchAction = 'exclude' | 'restore';

export interface ExclusionBatchResponse {
    action: ExclusionBatchAction;
    changed: number[];
    unchanged: number[];
    missing: number[];
    albumItems: number[];
}
