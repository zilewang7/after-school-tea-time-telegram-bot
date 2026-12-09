import { errorText, successText } from '../tools.module.css';

export interface CopyStatus {
    readonly tone: 'success' | 'error';
    readonly message: string;
}

interface ChannelStatusProps {
    readonly status: CopyStatus | null;
}

/** Announces clipboard copy success or fallback errors politely. */
export const ChannelStatus = ({ status }: ChannelStatusProps) => {
    if (status === null) return null;
    return (
        <p role="status" aria-live="polite" className={status.tone === 'success' ? successText : errorText}>
            {status.message}
        </p>
    );
};
