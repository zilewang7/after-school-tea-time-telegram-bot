import { useMemo } from 'react';
import { match } from 'ts-pattern';
import { joinClassNames } from '../shared';
import {
    detail as detailClass,
    scopeBadge,
    scopeChat,
    scopeOwner,
    scopePersonal,
    scopeReply,
    scopeTree,
} from './scope-badge.module.css';

export type ScopeLevel = 'reply' | 'tree' | 'chat' | 'personal' | 'owner';

export interface ScopeBadgeProps {
    readonly scope: ScopeLevel;
    /** Optional custom label overriding the canonical Chinese scope label. */
    readonly label?: string;
    /** Optional monospace identifier suffix (e.g. `firstMessageId`, `rootId`, `chatId`). */
    readonly detail?: string;
    readonly className?: string;
}

const DEFAULT_SCOPE_LABELS: Readonly<Record<ScopeLevel, string>> = {
    reply: '回复级',
    tree: '树级',
    chat: '群级',
    personal: '个人',
    owner: '仅机主',
};

/** 5-level scope badge (`reply` / `tree` / `chat` / `personal` / `owner`) from Direction-A DS. */
export const ScopeBadge = ({ scope, label, detail, className }: ScopeBadgeProps) => {
    const classes = useMemo(() => {
        const levelClass = match(scope)
            .with('reply', () => scopeReply)
            .with('tree', () => scopeTree)
            .with('chat', () => scopeChat)
            .with('personal', () => scopePersonal)
            .with('owner', () => scopeOwner)
            .exhaustive();
        return joinClassNames(scopeBadge, levelClass, className);
    }, [scope, className]);

    const resolvedLabel = label ?? DEFAULT_SCOPE_LABELS[scope];

    return (
        <span className={classes} data-scope={scope}>
            <span>{resolvedLabel}</span>
            {detail !== undefined && detail.length > 0 ? (
                <span className={detailClass}>{detail}</span>
            ) : null}
        </span>
    );
};
