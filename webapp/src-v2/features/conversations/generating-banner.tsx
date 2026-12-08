import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { ChatActiveReply } from '../../contracts';
import { Badge } from '../../ui';
import { formatElapsed, replyPhaseLabel } from './conversation-format';
import {
    detailInlineLink,
    generatingBanner,
    generatingList,
    generatingMain,
    generatingRow,
    generatingTitle,
    hintText,
} from './conversations.module.css';

export interface GeneratingBannerProps {
    readonly replies: readonly ChatActiveReply[];
}

/** Live banner displayed above the conversation list when replies are currently generating. */
export const GeneratingBanner = ({ replies }: GeneratingBannerProps) => {
    const [nowMs, setNowMs] = useState<number>(() => Date.now());

    useEffect(() => {
        if (replies.length === 0) return undefined;
        const timer = setInterval(() => setNowMs(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [replies.length]);

    if (replies.length === 0) return null;

    return (
        <section className={generatingBanner} aria-live="polite">
            <ul className={generatingList}>
                {replies.map((reply) => {
                    const startedAtMs = Date.parse(reply.startedAt);
                    const elapsed = Number.isFinite(startedAtMs) ? formatElapsed(nowMs - startedAtMs) : '—';
                    const detail = reply.statusLine ?? replyPhaseLabel(reply.phase);
                    return (
                        <li
                            key={`${reply.chatId}:${reply.firstMessageId}`}
                            className={generatingRow}
                        >
                            <div className={generatingMain}>
                                <p className={generatingTitle}>
                                    <Badge tone="accent" pulse>
                                        正在生成
                                    </Badge>
                                    <span>
                                        {reply.model} · {elapsed}
                                    </span>
                                </p>
                                <p className={hintText}>{detail}</p>
                            </div>
                            <Link
                                className={detailInlineLink}
                                to={`/c/${reply.chatId}/replies/${reply.firstMessageId}`}
                            >
                                查看 ›
                            </Link>
                        </li>
                    );
                })}
            </ul>
        </section>
    );
};
