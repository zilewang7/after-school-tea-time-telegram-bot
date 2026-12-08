import { useMemo } from 'react';
import { markdownToRendered } from '../../../tools-core/entity-convert';
import { ShellFrame } from '../../ui';

/** Placeholder tools page proving lazy single-source reuse of webapp/tools-core. */
export const ToolsPage = () => {
    const sample = useMemo(() => markdownToRendered('**k-on-bot** tools-core ready'), []);

    return (
        <ShellFrame title="实用工具" subtitle="tools">
            <p>
                {sample.text}（实体数：{sample.entities.length}）
            </p>
        </ShellFrame>
    );
};
