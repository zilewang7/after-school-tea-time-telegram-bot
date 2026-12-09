import { useCallback, useMemo, useState, type ChangeEvent, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { describeWriteError, isPanelApiError } from '../../api';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { Badge, Button, Card, MonoText, Spinner } from '../../ui';
import { sanitizeNextPath } from './chat-helpers';
import {
    centeredPage,
    codeInput,
    fieldGroup,
    fieldLabel,
    inlineActions,
    linkButton,
    loadingBox,
    noticeError,
    noticeWarning,
    sectionTitle,
    stack,
    subtitle,
    title,
} from './home.module.css';

/**
 * `/login`: standalone browser login page using 8-char one-time code issued via `/start web`.
 * Supports sanitized `?next=` redirect back, routes Telegram links through `HostBridge.navigation.openUrl`,
 * and offers a direct escape link to public `/tools`.
 */
export const LoginPage = () => {
    const host = useHost();
    const api = usePanelApi();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const [code, setCode] = useState('');

    const safeNext = useMemo(() => sanitizeNextPath(searchParams.get('next')), [searchParams]);
    const destination = safeNext ?? '/';

    const meQuery = useQuery({
        queryKey: panelQueryKeys.me(),
        queryFn: ({ signal }) => api.getMe(signal),
        retry: false,
    });

    const configQuery = useQuery({
        queryKey: panelQueryKeys.webConfig(),
        queryFn: ({ signal }) => api.getWebConfig(signal),
    });

    const loginMutation = useMutation({
        mutationFn: (rawCode: string) => api.webLogin(rawCode),
        onSuccess: async () => {
            host.ui.haptic.notify('success');
            await queryClient.invalidateQueries({ queryKey: panelQueryKeys.me() });
            void navigate(destination, { replace: true });
        },
        onError: () => {
            host.ui.haptic.notify('error');
        },
    });

    const handleCodeChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setCode(event.target.value.toUpperCase());
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const trimmed = code.trim();
            if (trimmed === '' || loginMutation.isPending) return;
            loginMutation.mutate(trimmed);
        },
        [code, loginMutation]
    );

    const botUsername = configQuery.data?.botUsername ?? null;
    const miniAppUrl = configQuery.data?.miniAppUrl ?? null;
    const webLoginEnabled = configQuery.data?.webLoginEnabled ?? false;
    const botStartWebUrl = botUsername === null ? null : `https://t.me/${botUsername}?start=web`;

    const handleOpenBotStartWeb = useCallback(() => {
        if (botStartWebUrl === null) return;
        host.navigation.openUrl(botStartWebUrl);
    }, [botStartWebUrl, host]);

    const handleOpenMiniApp = useCallback(() => {
        if (miniAppUrl === null) return;
        host.navigation.openUrl(miniAppUrl);
    }, [host, miniAppUrl]);

    const submitError = useMemo(() => {
        if (!loginMutation.isError) return null;
        return isPanelApiError(loginMutation.error)
            ? describeWriteError(loginMutation.error).message
            : '登录失败，请检查身份码后重试';
    }, [loginMutation.error, loginMutation.isError]);

    if (meQuery.data !== undefined) {
        return <Navigate to={destination} replace />;
    }

    return (
        <div className={centeredPage} data-testid="login-page">
            <header className={stack}>
                <h2 className={title}>k-on-bot 控制面板</h2>
                <p className={subtitle}>
                    在浏览器中使用一次性身份码登录，与 Telegram 客户端面板共享同一份数据。
                </p>
                {safeNext !== null ? (
                    <p className={subtitle}>
                        登录成功后将自动返回：<MonoText>{safeNext}</MonoText>
                    </p>
                ) : null}
            </header>

            {configQuery.isPending ? (
                <div className={loadingBox}>
                    <Spinner size="sm" label="正在读取登录配置" />
                    <span>正在读取登录配置…</span>
                </div>
            ) : configQuery.isError ? (
                <p className={noticeWarning}>读取登录配置失败，请刷新页面重试。</p>
            ) : webLoginEnabled ? (
                <Card>
                    <form className={stack} onSubmit={handleSubmit}>
                        <h3 className={sectionTitle}>用身份码登录</h3>
                        <p className={subtitle}>
                            前往 Bot 私聊一键获取 8 位一次性身份码（5 分钟内有效），或手动发送{' '}
                            <MonoText as="code">/web</MonoText>。
                        </p>

                        {botStartWebUrl !== null ? (
                            <div className={inlineActions}>
                                <Button variant="secondary" onClick={handleOpenBotStartWeb}>
                                    前往 Bot 私聊取码
                                </Button>
                            </div>
                        ) : null}

                        <div className={fieldGroup}>
                            <label htmlFor="v2-web-login-code" className={fieldLabel}>
                                身份码
                            </label>
                            <input
                                id="v2-web-login-code"
                                className={codeInput}
                                type="text"
                                value={code}
                                placeholder="XXXX-XXXX"
                                autoComplete="one-time-code"
                                autoCapitalize="characters"
                                spellCheck={false}
                                inputMode="text"
                                disabled={loginMutation.isPending}
                                onChange={handleCodeChange}
                            />
                        </div>

                        <Button
                            type="submit"
                            variant="primary"
                            fullWidth
                            loading={loginMutation.isPending}
                            disabled={code.trim() === ''}
                        >
                            {loginMutation.isPending ? '登录中…' : '登录'}
                        </Button>

                        {submitError !== null ? (
                            <p role="alert" className={noticeError}>
                                {submitError}
                            </p>
                        ) : null}
                    </form>
                </Card>
            ) : (
                <p className={noticeWarning}>网页登录未启用，请直接在 Telegram 客户端中打开面板。</p>
            )}

            {miniAppUrl !== null ? (
                <Card>
                    <div className={stack}>
                        <h3 className={sectionTitle}>或在 Telegram 里打开</h3>
                        <p className={subtitle}>在 Telegram 客户端内打开 Mini App 无需输入身份码。</p>
                        <Button variant="secondary" fullWidth onClick={handleOpenMiniApp}>
                            在 Telegram 中打开面板
                        </Button>
                    </div>
                </Card>
            ) : null}

            <Card variant="subtle" padding="sm">
                <div className={stack}>
                    <div className={inlineActions}>
                        <Badge tone="success">免登可用</Badge>
                        <span className={subtitle}>Markdown ⇄ Telegram 剪贴板工具无需登录即可使用</span>
                    </div>
                    <div className={inlineActions}>
                        <Link to="/tools" className={linkButton}>
                            免登使用剪贴板工具 →
                        </Link>
                    </div>
                </div>
            </Card>
        </div>
    );
};
