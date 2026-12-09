import { useCallback, type MouseEvent, type ReactNode } from 'react';
import { useHost, type OpenUrlOptions } from '../../host';
import { joinClassNames } from '../../shared';
import { externalLink } from './reply-detail.module.css';

export interface ExternalLinkProps {
    readonly href: string;
    readonly children: ReactNode;
    readonly options?: OpenUrlOptions;
    readonly className?: string;
    readonly onOpened?: () => void;
}

/**
 * Renders an external or `t.me/...` hyperlink that always delegates navigation
 * through `HostBridge.navigation.openUrl` instead of raw `target="_blank"`.
 */
export const ExternalLink = ({ href, children, options, className, onOpened }: ExternalLinkProps) => {
    const host = useHost();

    const handleClick = useCallback(
        (event: MouseEvent<HTMLAnchorElement>) => {
            event.preventDefault();
            host.navigation.openUrl(href, options);
            onOpened?.();
        },
        [host, href, options, onOpened]
    );

    return (
        <a
            href={href}
            rel="noopener noreferrer"
            className={joinClassNames(externalLink, className)}
            onClick={handleClick}
        >
            {children}
        </a>
    );
};
