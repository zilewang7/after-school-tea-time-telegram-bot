import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { Badge, Button, Card, MonoText, Spinner } from '../../ui';
import { sanitizeNextPath } from './chat-helpers';
import {
    LOGIN_CODE_PARAM,
    describeLoginError,
    readLoginLinkCode,
    searchWithoutLoginCode,
    stripLoginCodeFromBrowserUrl,
} from './login-link-code';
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

interface LoginAttempt {
    readonly code: string;
    /** True for the automatic attempt with the `?code=` of the login link */
    readonly fromLink: boolean;
}

/**
 * `/login`: standalone browser login page using 8-char one-time code issued via `/start web`.
 * Supports sanitized `?next=` redirect back, routes Telegram links through `HostBridge.navigation.openUrl`,
 * and offers a direct escape link to public `/tools`.
 *
 * `/login?code=<CODE>` (the copyable link `/web` sends) strips the code from the
 * address bar at once, then signs in with it when nobody is logged in yet; a
 * failed code stays in the field for a manual retry.
 */
export const LoginPage = () => {
    const host = useHost();
    const api = usePanelApi();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    // Captured once: the code leaves the URL right after the first render
    const [linkCode] = useState(() => readLoginLinkCode(searchParams));
    const [code, setCode] = useState(() => linkCode ?? '');
    const autoSubmittedRef = useRef(false);
    const hasCodeParam = searchParams.has(LOGIN_CODE_PARAM);

    // Layout effect: runs before the page's first requests, so no Referer carries the code
    useLayoutEffect(() => {
        if (!hasCodeParam) return;
        stripLoginCodeFromBrowserUrl(window);
        setSearchParams((current) => searchWithoutLoginCode(current), { replace: true });
    }, [hasCodeParam, setSearchParams]);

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
        mutationFn: (attempt: LoginAttempt) => api.webLogin(attempt.code),
        onSuccess: async () => {
            host.ui.haptic.notify('success');
            await queryClient.invalidateQueries({ queryKey: panelQueryKeys.me() });
            void navigate(destination, { replace: true });
        },
        onError: () => {
            host.ui.haptic.notify('error');
        },
    });

    const { mutate: submitLogin, isPending: loginPending } = loginMutation;
    const submittedFromLink = loginMutation.variables?.fromLink === true;
    const botUsername = configQuery.data?.botUsername ?? null;
    const miniAppUrl = configQuery.data?.miniAppUrl ?? null;
    const webLoginEnabled = configQuery.data?.webLoginEnabled ?? false;
    const loggedIn = meQuery.data !== undefined;
    const waitingForSessionCheck = meQuery.isPending;

    // Auto sign-in with the link's code, once, and only when no session exists yet
    useEffect(() => {
        if (linkCode === null || autoSubmittedRef.current) return;
        if (waitingForSessionCheck || loggedIn || !webLoginEnabled) return;
        autoSubmittedRef.current = true;
        submitLogin({ code: linkCode, fromLink: true });
    }, [linkCode, loggedIn, submitLogin, waitingForSessionCheck, webLoginEnabled]);

    const handleCodeChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setCode(event.target.value.toUpperCase());
    }, []);

    const handleSubmit = useCallback(
        (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const trimmed = code.trim();
            if (trimmed === '' || loginPending) return;
            submitLogin({ code: trimmed, fromLink: false });
        },
        [code, loginPending, submitLogin]
    );

    const botStartWebUrl = botUsername === null ? null : `https://t.me/${botUsername}?start=web`;

    const handleOpenBotStartWeb = useCallback(() => {
        if (botStartWebUrl === null) return;
        host.navigation.openUrl(botStartWebUrl);
    }, [botStartWebUrl, host]);

    const handleOpenMiniApp = useCallback(() => {
        if (miniAppUrl === null) return;
        host.navigation.openUrl(miniAppUrl);
    }, [host, miniAppUrl]);

    const submitError = useMemo(
        () => (loginMutation.isError ? describeLoginError(loginMutation.error, submittedFromLink) : null),
        [loginMutation.error, loginMutation.isError, submittedFromLink]
    );

    if (loggedIn) {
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
                            <label htmlFor="kob-web-login-code" className={fieldLabel}>
                                身份码
                            </label>
                            <input
                                id="kob-web-login-code"
                                className={codeInput}
                                type="text"
                                value={code}
                                placeholder="XXXX-XXXX"
                                autoComplete="one-time-code"
                                autoCapitalize="characters"
                                spellCheck={false}
                                inputMode="text"
                                disabled={loginPending}
                                onChange={handleCodeChange}
                            />
                        </div>

                        {loginPending && submittedFromLink ? (
                            <div className={loadingBox} role="status">
                                <Spinner size="sm" label="正在用登录链接登录" />
                                <span>正在用登录链接中的身份码登录…</span>
                            </div>
                        ) : null}

                        <Button
                            type="submit"
                            variant="primary"
                            fullWidth
                            loading={loginPending}
                            disabled={code.trim() === ''}
                        >
                            {loginPending ? '登录中…' : submitError !== null ? '重新登录' : '登录'}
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
