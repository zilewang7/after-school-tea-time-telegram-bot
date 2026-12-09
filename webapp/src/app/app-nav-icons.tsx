import { match } from 'ts-pattern';

export interface NavTabIconProps {
    readonly itemId: string;
    readonly className?: string;
}

/** Lightweight inline SVG icons for Direction-A floating thumb-bar tabs. */
export const NavTabIcon = ({ itemId, className }: NavTabIconProps) => {
    const content = match(itemId)
        .with('global-chats', 'chat-session', () => (
            <path d="M4 5h16v11H9l-5 4z" />
        ))
        .with('global-templates', () => (
            <path d="M6 3h12v18H6zM9 8h6M9 12h6M9 16h3" />
        ))
        .with('global-issues', 'chat-issues', () => (
            <path d="M5 21V4h11l-2 4 2 4H5" />
        ))
        .with('global-account', () => (
            <>
                <circle cx="12" cy="8" r="4" />
                <path d="M4 21c1-4 4-6 8-6s7 2 8 6" />
            </>
        ))
        .with('global-tools', () => (
            <path d="M14 4l6 6-10 10H4v-6z" />
        ))
        .with('chat-hub', () => (
            <>
                <rect x="4" y="4" width="7" height="7" rx="2" />
                <rect x="13" y="4" width="7" height="7" rx="2" />
                <rect x="4" y="13" width="7" height="7" rx="2" />
                <rect x="13" y="13" width="7" height="7" rx="2" />
            </>
        ))
        .with('chat-stats', 'ops-stats', () => (
            <path d="M5 20V10M12 20V4M19 20v-7" />
        ))
        .with('chat-settings', () => (
            <>
                <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
                <circle cx="16" cy="7" r="2" />
                <circle cx="10" cy="17" r="2" />
            </>
        ))
        .with('ops-status', () => (
            <path d="M3 12h4l3-7 4 14 3-7h4" />
        ))
        .with('ops-catalog', () => (
            <>
                <rect x="4" y="4" width="16" height="6" rx="2" />
                <rect x="4" y="14" width="16" height="6" rx="2" />
            </>
        ))
        .with('ops-audit', () => (
            <>
                <circle cx="12" cy="12" r="8" />
                <path d="M12 8v4l3 2" />
            </>
        ))
        .otherwise(() => <circle cx="12" cy="12" r="5" />);

    return (
        <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={className}
        >
            {content}
        </svg>
    );
};
