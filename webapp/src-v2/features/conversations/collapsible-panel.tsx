import { useCallback, useState, type ReactNode } from 'react';
import { Badge, type BadgeTone } from '../../ui';
import {
    collapsibleBox,
    collapsibleContent,
    collapsibleSummary,
    collapsibleTitleGroup,
    collapsibleTrigger,
} from './reply-detail.module.css';

export interface CollapsibleBadge {
    readonly tone: BadgeTone;
    readonly text: string;
}

export interface CollapsiblePanelProps {
    readonly title: string;
    readonly summary?: string | null;
    readonly badges?: readonly CollapsibleBadge[];
    readonly defaultOpen?: boolean;
    readonly children: ReactNode;
}

/** Accessible collapsible section supporting optional diagnostic alert badges on its header. */
export const CollapsiblePanel = ({
    title,
    summary = null,
    badges = [],
    defaultOpen = false,
    children,
}: CollapsiblePanelProps) => {
    const [open, setOpen] = useState(defaultOpen);
    const toggle = useCallback(() => setOpen((current) => !current), []);

    return (
        <div className={collapsibleBox}>
            <button
                type="button"
                className={collapsibleTrigger}
                aria-expanded={open}
                onClick={toggle}
            >
                <span className={collapsibleTitleGroup}>
                    <span>{open ? '▾' : '▸'} {title}</span>
                    {badges.map((item) => (
                        <Badge key={`${item.tone}-${item.text}`} tone={item.tone}>
                            {item.text}
                        </Badge>
                    ))}
                </span>
                {summary !== null && summary !== '' ? (
                    <span className={collapsibleSummary}>{summary}</span>
                ) : null}
            </button>
            {open ? <div className={collapsibleContent}>{children}</div> : null}
        </div>
    );
};
