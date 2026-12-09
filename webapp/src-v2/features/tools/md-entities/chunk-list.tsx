import { useCallback } from 'react';
import type { RenderedChunk } from '../../../../tools-core/types';
import { Badge, Button } from '../../../ui';
import {
    chunkHead,
    chunkList,
    chunkMeta,
    chunkRow,
    chunkSnippet,
    chunkTextGroup,
    hint,
    sectionTitle,
} from '../tools.module.css';

export interface ChunkListProps {
    readonly chunks: readonly RenderedChunk[];
    readonly totalLength: number;
    readonly copiedIndex: number | null;
    readonly onCopyChunk: (chunk: RenderedChunk) => void;
}

interface ChunkRowItemProps {
    readonly chunk: RenderedChunk;
    readonly copied: boolean;
    readonly onCopyChunk: (chunk: RenderedChunk) => void;
}

const ChunkRowItem = ({ chunk, copied, onCopyChunk }: ChunkRowItemProps) => {
    const handleClick = useCallback(() => onCopyChunk(chunk), [chunk, onCopyChunk]);
    return (
        <li className={chunkRow} data-testid={`tools-chunk-${chunk.index}`}>
            <div className={chunkTextGroup}>
                <span className={chunkMeta}>
                    第 {chunk.index} 段 · {chunk.text.length} 字符 · {chunk.entities.length} 实体
                </span>
                <span className={chunkSnippet}>{chunk.snippet}</span>
            </div>
            <Button
                variant={copied ? 'secondary' : 'primary'}
                size="sm"
                onClick={handleClick}
            >
                {copied ? '已复制' : `复制第 ${chunk.index} 段`}
            </Button>
        </li>
    );
};

/** Smart multi-part chunk list with per-chunk copy when content exceeds 4096 chars or entity budgets. */
export const ChunkList = ({ chunks, totalLength, copiedIndex, onCopyChunk }: ChunkListProps) => {
    if (chunks.length <= 1) return null;

    return (
        <section aria-label="分段复制" data-testid="tools-chunk-list">
            <div className={chunkHead}>
                <h3 className={sectionTitle}>智能分段复制</h3>
                <Badge tone="warning" mono>
                    {totalLength} 字符 · 已分 {chunks.length} 段
                </Badge>
            </div>
            <ul className={chunkList}>
                {chunks.map((chunk) => (
                    <ChunkRowItem
                        key={chunk.index}
                        chunk={chunk}
                        copied={copiedIndex === chunk.index}
                        onCopyChunk={onCopyChunk}
                    />
                ))}
            </ul>
            <p className={hint}>
                切分优先落在段落或代码块边界，各段内实体的偏移量已重新计算。
            </p>
        </section>
    );
};
