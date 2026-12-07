import { FileDiff } from 'lucide-react';
import type { ReactElement } from 'react';

export interface ChangedFileItem {
  readonly path: string;
  readonly status:
    | 'added'
    | 'modified'
    | 'deleted'
    | 'renamed'
    | 'copied'
    | 'untracked'
    | 'unknown';
  readonly added: number;
  readonly removed: number;
  readonly roleCode?: string;
  readonly fileDecision?: 'kept' | 'reverted' | null;
  readonly isBinary?: boolean;
  readonly tooLarge?: boolean;
}

export interface ChangedFilesStripProps {
  readonly files: readonly ChangedFileItem[];
  readonly isOffice?: boolean;
  readonly focusedPath?: string | null;
  readonly onSelectFile: (filePath: string) => void;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function splitPath(fullPath: string): { readonly base: string; readonly dir: string } {
  const clean = fullPath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  if (idx === -1) {
    return { base: clean, dir: '' };
  }
  return { base: clean.slice(idx + 1), dir: clean.slice(0, idx) };
}

function fileStatusLabel(status: ChangedFileItem['status']): string {
  switch (status) {
    case 'added':
    case 'untracked':
      return '新增';
    case 'deleted':
      return '删除';
    case 'renamed':
      return '重命名';
    case 'copied':
      return '复制';
    case 'modified':
    case 'unknown':
      return '修改';
  }
}

export function ChangedFilesStrip({
  files,
  isOffice = false,
  focusedPath = null,
  onSelectFile,
}: ChangedFilesStripProps): ReactElement | null {
  if (files.length === 0) {
    return null;
  }

  const totalAdd = files.reduce((sum, f) => sum + f.added, 0);
  const totalDel = files.reduce((sum, f) => sum + f.removed, 0);
  const normalizedFocused = focusedPath !== null ? normalizePath(focusedPath) : null;

  return (
    <section
      className="flat-section"
      aria-label={isOffice ? '已修订文档列表' : '已变更文件列表'}
    >
      <div className="flat-section-head">
        <span className="flex-row">
          <FileDiff size={14} strokeWidth={1.5} />
          <strong>
            {isOffice ? '已修订文档' : '已变更文件'} ({files.length})
          </strong>
          <span className="muted">点击定位右侧</span>
        </span>
        <span className="row-xs">
          <span className="diff-stat-add">+{totalAdd}</span>
          <span className="diff-stat-del">-{totalDel}</span>
        </span>
      </div>

      <div>
        {files.map((file) => {
          const isFocused =
            normalizedFocused !== null && normalizedFocused === normalizePath(file.path);
          const isReverted = file.fileDecision === 'reverted';
          const isKept = file.fileDecision === 'kept';
          const { base, dir } = splitPath(file.path);
          return (
            <button
              key={file.path}
              type="button"
              className={`changed-file-row${isFocused ? ' is-focused' : ''}`}
              style={isReverted ? { opacity: 0.55 } : undefined}
              onClick={() => onSelectFile(file.path)}
            >
              <span className="changed-file-path">
                {file.roleCode ? (
                  <span className="monogram monogram--specialist monogram--sm">
                    {file.roleCode.slice(0, 2).toUpperCase()}
                  </span>
                ) : null}
                <span className="file-basename">{base}</span>
                {dir ? <span className="file-dirname">{dir}</span> : null}
                {isReverted ? (
                  <span className="muted mono text-xs">
                    已{isOffice ? '还原' : 'Revert'}
                  </span>
                ) : isKept ? (
                  <span className="text-accent mono text-xs">
                    {isOffice ? '已保留' : 'Keep'}
                  </span>
                ) : null}
              </span>
              <span className="row-sm shrink-0">
                <span className="muted mono text-xs">{fileStatusLabel(file.status)}</span>
                <span className="diff-stat-add">+{file.added}</span>
                <span className="diff-stat-del">-{file.removed}</span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
