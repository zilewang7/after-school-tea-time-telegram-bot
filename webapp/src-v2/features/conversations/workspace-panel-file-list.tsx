import type { WorkspaceFileSummaryView } from '../../contracts';
import { formatBytes, formatDateTime, joinClassNames } from '../../shared';
import { Badge } from '../../ui';
import {
    fileButton,
    fileButtonActive,
    fileHeader,
    fileIcon,
    fileList,
    fileMeta,
    filePath,
    fileRowInner,
    fileSummary,
    fileTextCol,
} from './workspace-panel.module.css';

export interface WorkspaceFileListProps {
    readonly files: readonly WorkspaceFileSummaryView[];
    readonly selectedPath: string | null;
    readonly onSelect: (file: WorkspaceFileSummaryView) => void;
}

const FileIcon = () => (
    <svg
        className={fileIcon}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <path d="M7 3h7l5 5v13H7z" />
        <path d="M14 3v5h5" />
    </svg>
);

/** Selectable workspace file list (path, handoff badge, size / mime / updated time, summary). */
export const WorkspaceFileList = ({ files, selectedPath, onSelect }: WorkspaceFileListProps) => (
    <ul className={fileList} aria-label="工作区文件列表">
        {files.map((file) => {
            const active = file.path === selectedPath;
            return (
                <li key={file.path}>
                    <button
                        type="button"
                        className={joinClassNames(fileButton, active && fileButtonActive)}
                        aria-current={active ? 'true' : undefined}
                        onClick={() => onSelect(file)}
                    >
                        <div className={fileRowInner}>
                            <FileIcon />
                            <div className={fileTextCol}>
                                <div className={fileHeader}>
                                    <span className={filePath}>{file.path}</span>
                                    {file.isHandoff ? <Badge tone="accent">交接</Badge> : null}
                                </div>
                                <div className={fileMeta}>
                                    <span>{formatBytes(file.sizeBytes)}</span>
                                    <span>·</span>
                                    <span>{file.mimeType}</span>
                                    <span>·</span>
                                    <span>{formatDateTime(file.updatedAt)}</span>
                                </div>
                                {file.summary !== '' ? <p className={fileSummary}>{file.summary}</p> : null}
                            </div>
                        </div>
                    </button>
                </li>
            );
        })}
    </ul>
);
