import type { ChannelPlan, ClientPlatform, RichChannel } from '../../../tools-core/types';
import { Badge, Card } from '../../ui';
import {
    checkList,
    detailsBlock,
    detailsSummary,
    hint,
    platformLabel,
    platformRow,
    platformValue,
} from './tools.module.css';
import type { PlatformInfo } from './use-platform-info';

const PLATFORM_LABELS: Readonly<Record<ClientPlatform, string>> = {
    tdesktop: 'Telegram Desktop',
    android: 'Android',
    ios: 'iOS',
    macos: 'macOS',
    web: 'Telegram Web / 浏览器',
    unknown: '未知客户端',
};

const CHANNEL_LABELS: Readonly<Record<RichChannel, string>> = {
    'rich-html': '富文本 HTML',
    markdown: 'Markdown 文本',
    plain: '纯文本',
};

const supportLabelOf = (supported: boolean): string => (supported ? '支持' : '不支持');

interface PlatformHintProps {
    readonly info: PlatformInfo;
    readonly plan: ChannelPlan;
}

/** Shows detected client platform, recommended copy channel, and collapsible self-check. */
export const PlatformHint = ({ info, plan }: PlatformHintProps) => (
    <Card padding="sm">
        <div className={platformRow}>
            <span className={platformLabel}>当前平台</span>
            <span className={platformValue}>{PLATFORM_LABELS[info.platform]}</span>
            <Badge tone="accent">
                推荐通道：{plan.recommended === null ? '无' : CHANNEL_LABELS[plan.recommended]}
            </Badge>
        </div>
        <details className={detailsBlock}>
            <summary className={detailsSummary}>能力自检</summary>
            <ul className={checkList}>
                <li>写富文本剪贴板：{supportLabelOf(info.htmlSupported)}</li>
                <li>粘贴事件：{supportLabelOf(info.pasteSupported)}</li>
                <li>直接读取剪贴板：{supportLabelOf(info.clipboardReadSupported)}</li>
            </ul>
            <p className={hint}>{plan.note}</p>
        </details>
    </Card>
);
