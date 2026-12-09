import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ErrorState } from '../ui';
import { boundaryInner, boundaryWrapper } from './app-error-boundary.module.css';
import { isChunkLoadError, reloadPageForChunkRecovery } from './chunk-recovery';

export interface AppErrorBoundaryProps {
    readonly title?: string;
    readonly fallbackMessage?: string;
    readonly retryLabel?: string;
    readonly onError?: (error: Error, info: ErrorInfo) => void;
    readonly onReset?: () => void;
    readonly onReload?: () => void;
    readonly children: ReactNode;
}

interface AppErrorBoundaryState {
    readonly error: Error | null;
}

const normalizeThrownError = (thrown: unknown): Error => {
    if (thrown instanceof Error) return thrown;
    if (typeof thrown === 'string' && thrown.trim().length > 0) return new Error(thrown);
    return new Error('页面渲染发生异常');
};

/**
 * Top-level and route-level React error boundary rendering the F2 `<ErrorState>` primitive
 * with a deterministic retry action (or full-page reload for stale deployment chunks).
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
    constructor(props: AppErrorBoundaryProps) {
        super(props);
        this.state = { error: null };
    }

    static getDerivedStateFromError(thrown: unknown): AppErrorBoundaryState {
        return { error: normalizeThrownError(thrown) };
    }

    override componentDidCatch(error: Error, info: ErrorInfo): void {
        this.props.onError?.(error, info);
    }

    private readonly handleRetry = (): void => {
        if (this.state.error !== null && isChunkLoadError(this.state.error)) {
            reloadPageForChunkRecovery(this.props.onReload);
            return;
        }
        this.setState({ error: null });
        this.props.onReset?.();
    };

    override render(): ReactNode {
        const { error } = this.state;
        if (error !== null) {
            const chunkError = isChunkLoadError(error);
            const title = chunkError
                ? (this.props.title ?? '页面已更新')
                : (this.props.title ?? '页面遇到错误');
            const message = chunkError
                ? '页面脚本加载失败（可能是刚刚发布了新版本），请刷新页面后重试。'
                : error.message.trim().length > 0
                  ? error.message
                  : (this.props.fallbackMessage ?? '页面发生未知错误，请稍后重试。');
            const retryLabel = chunkError
                ? (this.props.retryLabel ?? '刷新页面')
                : (this.props.retryLabel ?? '重试');
            return (
                <div className={boundaryWrapper}>
                    <div className={boundaryInner}>
                        <ErrorState
                            title={title}
                            message={message}
                            retryLabel={retryLabel}
                            onRetry={this.handleRetry}
                        />
                    </div>
                </div>
            );
        }
        return this.props.children;
    }
}
