import { Link } from 'react-router';
import { joinClassNames } from '../../shared';
import { Card, EmptyState, ScopeBadge } from '../../ui';
import { centeredPage, inlineActions, linkButton, linkButtonPrimary } from './home.module.css';

/** `/no-access`: landing screen when a deep link targets a chat or resource the user cannot open. */
export const NoAccessPage = () => (
    <div className={centeredPage} data-testid="no-access-page">
        <Card>
            <EmptyState
                title="这条内容对你不可见"
                description="它所在的聊天可能已对你关闭访问权限，或者链接指向的内容已被清理。"
                action={
                    <div className={inlineActions}>
                        <ScopeBadge scope="personal" label="访问受限" />
                        <Link to="/" className={joinClassNames(linkButton, linkButtonPrimary)}>
                            返回聊天列表
                        </Link>
                        <Link to="/tools" className={linkButton}>
                            前往剪贴板工具
                        </Link>
                    </div>
                }
            />
        </Card>
    </div>
);
