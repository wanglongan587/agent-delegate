import type { FileSearchEntry, FileTreeEntry } from '@agent-delegate/contracts';
import { ChevronDown, ChevronRight, Folder, FolderOpen } from 'lucide-react';
import type { MutableRefObject, ReactElement } from 'react';
import {
  type ChangedTreeNode,
  renderFileTypeIcon,
  renderStatusLetter,
  statusTextClass,
} from './file-explorer-helpers.js';

export function renderChangedTreeNodes(
  nodes: readonly ChangedTreeNode[],
  depth: number,
  opts: {
    readonly collapsedChangedDirs: ReadonlySet<string>;
    readonly activeFilePath: string | null;
    readonly toggleChangedDir: (dirPath: string) => void;
    readonly onSelectChangedFile: (
      filePath: string,
      isDoubleClick: boolean,
      isDeleted: boolean,
    ) => void;
  },
): ReactElement[] {
  const out: ReactElement[] = [];
  for (const node of nodes) {
    if (node.kind === 'directory') {
      const isCollapsed = opts.collapsedChangedDirs.has(node.path);
      out.push(
        <button
          key={`chg-dir:${node.path}`}
          type="button"
          className="fe-row fe-row--dir"
          style={{ paddingLeft: `${10 + depth * 14}px` }}
          onClick={() => opts.toggleChangedDir(node.path)}
        >
          <span className="fe-row-left">
            {isCollapsed ? (
              <ChevronRight size={13} strokeWidth={1.6} className="muted shrink-0" />
            ) : (
              <ChevronDown size={13} strokeWidth={1.6} className="muted shrink-0" />
            )}
            {isCollapsed ? (
              <Folder size={13} strokeWidth={1.6} className="muted shrink-0" />
            ) : (
              <FolderOpen size={13} strokeWidth={1.6} className="muted shrink-0" />
            )}
            <span className="truncate">{node.name}</span>
          </span>
          <span className="fe-mod-dot" title="包含已更改文件" aria-hidden="true" />
        </button>,
      );
      if (!isCollapsed) {
        out.push(...renderChangedTreeNodes(node.children, depth + 1, opts));
      }
    } else {
      const isActive = opts.activeFilePath === node.path;
      out.push(
        <button
          key={`chg-file:${node.path}`}
          type="button"
          className={`fe-row fe-row--file${isActive ? ' is-selected' : ''}`}
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          title={node.path}
          onClick={() => opts.onSelectChangedFile(node.path, false, node.status === 'deleted')}
          onDoubleClick={() => opts.onSelectChangedFile(node.path, true, node.status === 'deleted')}
        >
          <span className={`fe-row-left ${statusTextClass(node.status)}`}>
            {renderFileTypeIcon(node.path)}
            <span className="truncate">{node.name}</span>
          </span>
          {renderStatusLetter(node.status)}
        </button>,
      );
    }
  }
  return out;
}

export function renderWorkspaceTreeDir(
  dirPath: string,
  depth: number,
  opts: {
    readonly entriesByDir: Readonly<Record<string, readonly FileTreeEntry[]>>;
    readonly loadingDirs: ReadonlySet<string>;
    readonly expandedDirs: ReadonlySet<string>;
    readonly highlightedDirPath: string | null;
    readonly activeFilePath: string | null;
    readonly nodeRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
    readonly toggleDir: (dirPath: string) => void;
    readonly onSelectWorkspaceFile: (filePath: string, isDoubleClick: boolean) => void;
  },
): ReactElement[] {
  const entries = opts.entriesByDir[dirPath];
  if (entries === undefined) {
    return opts.loadingDirs.has(dirPath)
      ? [
          <div
            key={`loading:${dirPath}`}
            className="fe-empty-row"
            style={{ paddingLeft: `${24 + depth * 14}px` }}
          >
            加载中…
          </div>,
        ]
      : [];
  }
  const out: ReactElement[] = [];
  for (const entry of entries) {
    if (entry.kind === 'directory') {
      const isExpanded = opts.expandedDirs.has(entry.relativePath);
      const isHighlighted = opts.highlightedDirPath === entry.relativePath;
      out.push(
        <button
          key={`dir:${entry.relativePath}`}
          ref={(el) => {
            if (el !== null) {
              opts.nodeRefs.current.set(entry.relativePath, el);
            } else {
              opts.nodeRefs.current.delete(entry.relativePath);
            }
          }}
          type="button"
          data-tree-dir={entry.relativePath}
          className={`fe-row fe-row--dir${entry.isIgnored ? ' is-ignored' : ''}${isHighlighted ? ' is-highlighted-dir' : ''}`}
          style={{ paddingLeft: `${10 + depth * 14}px` }}
          aria-expanded={isExpanded}
          onClick={() => opts.toggleDir(entry.relativePath)}
        >
          <span className="fe-row-left">
            {isExpanded ? (
              <ChevronDown size={13} strokeWidth={1.6} className="muted shrink-0" />
            ) : (
              <ChevronRight size={13} strokeWidth={1.6} className="muted shrink-0" />
            )}
            {isExpanded ? (
              <FolderOpen size={13} strokeWidth={1.6} className="muted shrink-0" />
            ) : (
              <Folder size={13} strokeWidth={1.6} className="muted shrink-0" />
            )}
            <span className="truncate">{entry.name}</span>
          </span>
          {entry.hasModifiedDescendant ? (
            <span className="fe-mod-dot" title="包含未提交更改" aria-hidden="true" />
          ) : null}
        </button>,
      );
      if (isExpanded) {
        out.push(...renderWorkspaceTreeDir(entry.relativePath, depth + 1, opts));
      }
    } else {
      const isActive = opts.activeFilePath === entry.relativePath;
      out.push(
        <button
          key={`file:${entry.relativePath}`}
          ref={(el) => {
            if (el !== null) {
              opts.nodeRefs.current.set(entry.relativePath, el);
            } else {
              opts.nodeRefs.current.delete(entry.relativePath);
            }
          }}
          type="button"
          data-tree-file={entry.relativePath}
          className={`fe-row fe-row--file${entry.isIgnored ? ' is-ignored' : ''}${isActive ? ' is-selected' : ''}`}
          style={{ paddingLeft: `${24 + depth * 14}px` }}
          title={entry.relativePath}
          onClick={() => opts.onSelectWorkspaceFile(entry.relativePath, false)}
          onDoubleClick={() => opts.onSelectWorkspaceFile(entry.relativePath, true)}
        >
          <span className={`fe-row-left ${statusTextClass(entry.gitStatus)}`}>
            {renderFileTypeIcon(entry.relativePath)}
            <span className="truncate">{entry.name}</span>
          </span>
          {entry.gitStatus !== null ? renderStatusLetter(entry.gitStatus) : null}
        </button>,
      );
    }
  }
  return out;
}

export function SearchResultsList(props: {
  readonly entries: readonly FileSearchEntry[];
  readonly activeFilePath: string | null;
  readonly onSelectWorkspaceFile: (filePath: string, isDoubleClick: boolean) => void;
}): ReactElement {
  return (
    <div className="fe-tree-group">
      {props.entries.map((entry) => {
        const isActive = props.activeFilePath === entry.relativePath;
        return (
          <button
            key={`srch:${entry.relativePath}`}
            type="button"
            data-tree-file={entry.relativePath}
            className={`fe-row fe-row--file${isActive ? ' is-selected' : ''}`}
            style={{ paddingLeft: '14px' }}
            title={entry.relativePath}
            onClick={() => props.onSelectWorkspaceFile(entry.relativePath, false)}
            onDoubleClick={() => props.onSelectWorkspaceFile(entry.relativePath, true)}
          >
            <span className={`fe-row-left ${statusTextClass(entry.gitStatus)}`}>
              {renderFileTypeIcon(entry.relativePath)}
              <span className="truncate">{entry.relativePath}</span>
            </span>
            {entry.gitStatus !== null ? renderStatusLetter(entry.gitStatus) : null}
          </button>
        );
      })}
    </div>
  );
}
