import type { ReactNode } from 'react';
import { shellBody, shellFrame, shellHeader, shellMeta, shellTitle } from './shell-frame.module.css';

export interface ShellFrameProps {
    title: string;
    subtitle?: string;
    children: ReactNode;
}

/** Minimal v2 shell frame using Typed CSS Modules (full Design System arrives in Batch 0C). */
export const ShellFrame = ({ title, subtitle, children }: ShellFrameProps) => (
    <div className={shellFrame}>
        <header className={shellHeader}>
            <h1 className={shellTitle}>{title}</h1>
            {subtitle !== undefined ? <span className={shellMeta}>{subtitle}</span> : null}
        </header>
        <main className={shellBody}>{children}</main>
    </div>
);
