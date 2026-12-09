import { useCallback, useMemo } from 'react';
import { renderedToBotApiJson } from '../../../../tools-core/entity-convert';
import type { RenderedMarkdown } from '../../../../tools-core/types';
import { Button } from '../../../ui';
import { codeBlock, detailsBlock, detailsSummary, hint, jsonActions } from '../tools.module.css';

interface EntityJsonProps {
    readonly rendered: RenderedMarkdown;
    readonly onCopyJson?: (json: string) => void;
    readonly onExportJson?: (json: string) => void;
}

/** Collapsible Bot API JSON view displaying single-message or smart-split `messages[]` payload. */
export const EntityJson = ({ rendered, onCopyJson, onExportJson }: EntityJsonProps) => {
    const json = useMemo(() => renderedToBotApiJson(rendered), [rendered]);

    const handleCopy = useCallback(() => {
        onCopyJson?.(json);
    }, [json, onCopyJson]);

    const handleExport = useCallback(() => {
        onExportJson?.(json);
    }, [json, onExportJson]);

    return (
        <details className={detailsBlock}>
            <summary className={detailsSummary}>
                <span>Bot API JSON (text + entities)</span>
                <span className={hint}>
                    {rendered.entities.length} 个实体 · {rendered.text.length} 字符
                </span>
            </summary>
            {onCopyJson !== undefined || onExportJson !== undefined ? (
                <div className={jsonActions}>
                    {onCopyJson !== undefined ? (
                        <Button variant="secondary" size="sm" onClick={handleCopy}>
                            复制 JSON
                        </Button>
                    ) : null}
                    {onExportJson !== undefined ? (
                        <Button variant="secondary" size="sm" onClick={handleExport}>
                            下载 JSON
                        </Button>
                    ) : null}
                </div>
            ) : null}
            <pre className={codeBlock}>{json}</pre>
        </details>
    );
};
