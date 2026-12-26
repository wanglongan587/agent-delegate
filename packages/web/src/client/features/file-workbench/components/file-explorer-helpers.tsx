import type { DiffFileEntry, FileGitStatus } from '@agent-delegate/contracts';
import { FileCode, FileText, Image as ImageIcon } from 'lucide-react';
import type { ReactElement } from 'react';
import { isImageFilePath, isMarkdownFilePath } from '../../../shared/lib/path-linkifier.js';
import { fileChangeStatusLabel } from '../../../shared/lib/status-dict.js';

export interface FileExplorerSidebarProps {
  readonly workspaceId: string | null;
  readonly workspaceKind: 'git' | 'folder' | 'virtual' | null;
  readonly channelId: string | null;
  readonly changedFiles: readonly DiffFileEntry[];
  readonly planTouchedFiles?: readonly DiffFileEntry[];
  readonly activeTabId: string | null;
  readonly activeFilePath: string | null;
  readonly externalSessionFiles: readonly string[];
  readonly isWorktreeChannel?: boolean;
  readonly hasActivePlan?: boolean;
  readonly canMergeWorktree?: boolean;
  readonly canDiscardWorktree?: boolean;
  readonly applyingWorktree?: boolean;
  readonly discardingWorktree?: boolean;
  readonly isOverlayMode?: boolean;
  readonly onCloseOverlay?: () => void;
  readonly onOpenAllChanges: () => void;
  readonly onSelectChangedFile: (
    filePath: string,
    isDoubleClick: boolean,
    isDeleted: boolean,
  ) => void;
  readonly onSelectPlanTouchedFile?: (
    filePath: string,
    isDoubleClick: boolean,
    isDeleted: boolean,
  ) => void;
  readonly onSelectWorkspaceFile: (filePath: string, isDoubleClick: boolean) => void;
  readonly onMergeWorktree?: () => void;
  readonly onDiscardWorktree?: () => void;
  readonly width?: number;
  readonly overviewLabel?: string;
  readonly overviewTitle?: string;
}

interface ChangedTreeDirNode {
  readonly kind: 'directory';
  readonly name: string;
  readonly path: string;
  readonly children: ChangedTreeNode[];
}

interface ChangedTreeFileNode {
  readonly kind: 'file';
  readonly name: string;
  readonly path: string;
  readonly status: FileGitStatus;
}

export type ChangedTreeNode = ChangedTreeDirNode | ChangedTreeFileNode;

export function buildChangedFilesTree(files: readonly DiffFileEntry[]): ChangedTreeNode[] {
  const root: ChangedTreeNode[] = [];
  const dirMap = new Map<string, ChangedTreeDirNode>();

  const ensureDir = (dirPath: string): ChangedTreeDirNode => {
    const existing = dirMap.get(dirPath);
    if (existing !== undefined) {
      return existing;
    }
    const parts = dirPath.split('/');
    const name = parts[parts.length - 1] ?? dirPath;
    const node: ChangedTreeDirNode = {
      kind: 'directory',
      name,
      path: dirPath,
      children: [],
    };
    dirMap.set(dirPath, node);
    if (parts.length === 1) {
      root.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
    return node;
  };

  for (const file of files) {
    const clean = file.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    const parts = clean.split('/').filter((s) => s.length > 0);
    if (parts.length === 0) {
      continue;
    }
    const name = parts[parts.length - 1]!;
    const leaf: ChangedTreeFileNode = {
      kind: 'file',
      name,
      path: clean,
      status: file.status,
    };
    if (parts.length === 1) {
      root.push(leaf);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join('/'));
      parent.children.push(leaf);
    }
  }

  const sortNodes = (nodes: ChangedTreeNode[]): void => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    for (const n of nodes) {
      if (n.kind === 'directory') {
        sortNodes(n.children);
      }
    }
  };
  sortNodes(root);
  return root;
}

export function renderFileTypeIcon(filePath: string): ReactElement {
  if (isMarkdownFilePath(filePath)) {
    return (
      <span className="fe-md-icon mono" aria-hidden="true">
        M↓
      </span>
    );
  }
  if (isImageFilePath(filePath)) {
    return (
      <ImageIcon
        size={13}
        strokeWidth={1.6}
        className="fe-file-icon shrink-0"
        aria-hidden="true"
      />
    );
  }
  if (/\.(txt|log|csv|env|lock)$/i.test(filePath)) {
    return (
      <FileText
        size={13}
        strokeWidth={1.6}
        className="fe-file-icon shrink-0"
        aria-hidden="true"
      />
    );
  }
  return (
    <FileCode size={13} strokeWidth={1.6} className="fe-file-icon shrink-0" aria-hidden="true" />
  );
}

export function renderStatusLetter(status: FileGitStatus): ReactElement {
  const glyph =
    status === 'added' || status === 'untracked'
      ? 'A'
      : status === 'deleted'
        ? 'D'
        : status === 'renamed'
          ? 'R'
          : 'M';
  const cls =
    status === 'added' || status === 'untracked'
      ? 'fe-status--added'
      : status === 'deleted'
        ? 'fe-status--deleted'
        : 'fe-status--modified';
  return (
    <span className={`fe-status-letter mono ${cls}`} aria-label={fileChangeStatusLabel(status)}>
      {glyph}
    </span>
  );
}

export function statusTextClass(status: FileGitStatus | null): string {
  if (status === 'deleted') {
    return 'fe-text--deleted';
  }
  return '';
}
