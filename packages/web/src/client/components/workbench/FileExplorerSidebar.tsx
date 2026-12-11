import type {
  DiffFileEntry,
  FileGitStatus,
  FileSearchEntry,
  FileTreeEntry,
} from '@agent-delegate/shared';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Crosshair,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { isImageFilePath, isMarkdownFilePath } from '../../lib/path-linkifier.js';
import { fileChangeStatusLabel } from '../../lib/status-dict.js';
import { getSharedApiClient } from '../../stores/app-store.js';
import { useWorkbenchStore } from '../../stores/workbench-store.js';
import { Button } from '../ui/index.js';

export interface FileExplorerSidebarProps {
  readonly workspaceId: string | null;
  readonly workspaceKind: 'git' | 'folder' | 'virtual' | null;
  readonly channelId: string | null;
  readonly changedFiles: readonly DiffFileEntry[];
  readonly activeTabId: string | null;
  readonly activeFilePath: string | null;
  readonly externalSessionFiles: readonly string[];
  readonly isWorktreeChannel: boolean;
  readonly hasActivePlan?: boolean;
  readonly canMergeWorktree: boolean;
  readonly canDiscardWorktree: boolean;
  readonly applyingWorktree: boolean;
  readonly discardingWorktree: boolean;
  readonly onOpenAllChanges: () => void;
  readonly onSelectChangedFile: (filePath: string, isDoubleClick: boolean, isDeleted: boolean) => void;
  readonly onSelectWorkspaceFile: (filePath: string, isDoubleClick: boolean) => void;
  readonly onMergeWorktree: () => void;
  readonly onDiscardWorktree: () => void;
  readonly width?: number;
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

type ChangedTreeNode = ChangedTreeDirNode | ChangedTreeFileNode;

function buildChangedFilesTree(files: readonly DiffFileEntry[]): ChangedTreeNode[] {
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

function renderFileTypeIcon(filePath: string): ReactElement {
  if (isMarkdownFilePath(filePath)) {
    return (
      <span className="fe-md-icon mono" aria-hidden="true">
        M↓
      </span>
    );
  }
  if (isImageFilePath(filePath)) {
    return <ImageIcon size={13} strokeWidth={1.6} className="fe-file-icon shrink-0" aria-hidden="true" />;
  }
  if (/\.(txt|log|csv|env|lock)$/i.test(filePath)) {
    return <FileText size={13} strokeWidth={1.6} className="fe-file-icon shrink-0" aria-hidden="true" />;
  }
  return <FileCode size={13} strokeWidth={1.6} className="fe-file-icon shrink-0" aria-hidden="true" />;
}

function renderStatusBox(status: FileGitStatus): ReactElement {
  const glyph =
    status === 'added' || status === 'untracked'
      ? '+'
      : status === 'deleted'
        ? '-'
        : '•';
  const cls =
    status === 'added' || status === 'untracked'
      ? 'fe-status--added'
      : status === 'deleted'
        ? 'fe-status--deleted'
        : 'fe-status--modified';
  return (
    <span className={`fe-status-box ${cls}`} aria-label={fileChangeStatusLabel(status)}>
      {glyph}
    </span>
  );
}

function statusTextClass(status: FileGitStatus | null): string {
  if (status === 'added' || status === 'untracked') {
    return 'fe-text--added';
  }
  if (status === 'deleted') {
    return 'fe-text--deleted';
  }
  if (status === 'modified' || status === 'renamed') {
    return 'fe-text--modified';
  }
  return '';
}

export function FileExplorerSidebar({
  workspaceId,
  workspaceKind,
  channelId,
  changedFiles,
  activeTabId,
  activeFilePath,
  externalSessionFiles,
  isWorktreeChannel,
  hasActivePlan = false,
  canMergeWorktree,
  canDiscardWorktree,
  applyingWorktree,
  discardingWorktree,
  onOpenAllChanges,
  onSelectChangedFile,
  onSelectWorkspaceFile,
  onMergeWorktree,
  onDiscardWorktree,
  width,
}: FileExplorerSidebarProps): ReactElement {
  const revealTargetPath = useWorkbenchStore((s) => s.revealTargetPath);
  const revealTargetIsDir = useWorkbenchStore((s) => s.revealTargetIsDir);
  const revealNonce = useWorkbenchStore((s) => s.revealNonce);
  const refreshNonce = useWorkbenchStore((s) => s.refreshNonce);
  const setRootEntries = useWorkbenchStore((s) => s.setRootEntries);

  const [filterText, setFilterText] = useState('');
  const [debouncedFilter, setDebouncedFilter] = useState('');
  const [changedSectionOpen, setChangedSectionOpen] = useState(true);
  const [allFilesSectionOpen, setAllFilesSectionOpen] = useState(true);
  const [collapsedChangedDirs, setCollapsedChangedDirs] = useState<ReadonlySet<string>>(new Set());
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(new Set());
  const [entriesByDir, setEntriesByDir] = useState<Readonly<Record<string, readonly FileTreeEntry[]>>>({});
  const [loadingDirs, setLoadingDirs] = useState<ReadonlySet<string>>(new Set());
  const [treeError, setTreeError] = useState<string | null>(null);
  const [searchEntries, setSearchEntries] = useState<readonly FileSearchEntry[]>([]);
  const [searching, setSearching] = useState(false);
  const [highlightedDirPath, setHighlightedDirPath] = useState<string | null>(null);

  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const lastRefreshNonceRef = useRef(refreshNonce);
  const lastRevealNonceRef = useRef(revealNonce);

  // 150ms debounce for filter input
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedFilter(filterText.trim());
    }, 150);
    return () => clearTimeout(timer);
  }, [filterText]);

  const loadDirectory = useCallback(
    async (dirPath: string): Promise<void> => {
      if (workspaceId === null || workspaceKind === 'virtual') {
        return;
      }
      setLoadingDirs((prev) => {
        const next = new Set(prev);
        next.add(dirPath);
        return next;
      });
      try {
        const res = await getSharedApiClient().getWorkspaceFileTree(workspaceId, {
          ...(channelId !== null ? { channelId } : {}),
          dirPath,
        });
        const safeEntries = Array.isArray(res?.entries) ? res.entries : [];
        setEntriesByDir((prev) => ({ ...prev, [dirPath]: safeEntries }));
        if (dirPath === '') {
          setTreeError(null);
          const scopeKey = `${workspaceId}:${channelId ?? ''}`;
          setRootEntries(scopeKey, {
            files: safeEntries.filter((e) => e.kind === 'file').map((e) => e.name),
            dirs: safeEntries.filter((e) => e.kind === 'directory').map((e) => e.name),
          });
        }
      } catch (err) {
        if (dirPath === '') {
          setTreeError(err instanceof Error ? err.message : '无法加载项目文件树');
        }
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      }
    },
    [workspaceId, workspaceKind, channelId, setRootEntries],
  );

  // Reset & load root when workspace or channel changes
  useEffect(() => {
    expandedDirsRef.current = new Set();
    setEntriesByDir({});
    setExpandedDirs(new Set());
    setCollapsedChangedDirs(new Set());
    setHighlightedDirPath(null);
    setTreeError(null);
    if (workspaceId !== null && workspaceKind !== 'virtual') {
      void loadDirectory('');
    }
  }, [workspaceId, workspaceKind, channelId, loadDirectory]);

  // Silent refresh on real WS bus events (refreshes root + currently expanded dirs)
  useEffect(() => {
    if (refreshNonce === lastRefreshNonceRef.current) {
      return;
    }
    lastRefreshNonceRef.current = refreshNonce;
    if (refreshNonce === 0 || workspaceId === null || workspaceKind === 'virtual') {
      return;
    }
    const dirsToRefresh = ['', ...expandedDirsRef.current];
    for (const dir of dirsToRefresh) {
      void loadDirectory(dir);
    }
  }, [refreshNonce, workspaceId, workspaceKind, loadDirectory]);

  // Filter search API when debouncedFilter is non-empty
  useEffect(() => {
    if (debouncedFilter.length === 0 || workspaceId === null || workspaceKind === 'virtual') {
      setSearchEntries([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    void getSharedApiClient()
      .searchWorkspaceFiles(workspaceId, {
        ...(channelId !== null ? { channelId } : {}),
        q: debouncedFilter,
        limit: 100,
      })
      .then((res) => {
        if (!cancelled) {
          setSearchEntries(res.entries);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSearchEntries([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setSearching(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedFilter, workspaceId, workspaceKind, channelId]);

  const revealAncestors = useCallback(
    async (targetPath: string, isDir: boolean): Promise<void> => {
      if (workspaceId === null || workspaceKind === 'virtual') {
        return;
      }
      const clean = targetPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      if (clean.length === 0) {
        return;
      }
      const parts = clean.split('/').filter((s) => s.length > 0);
      const ancestorDirs: string[] = [];
      const limit = isDir ? parts.length : parts.length - 1;
      for (let i = 1; i <= limit; i += 1) {
        ancestorDirs.push(parts.slice(0, i).join('/'));
      }
      setAllFilesSectionOpen(true);
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        for (const d of ancestorDirs) {
          next.add(d);
        }
        return next;
      });
      if (isDir) {
        setHighlightedDirPath(clean);
      } else {
        setHighlightedDirPath(null);
      }
      await Promise.all(['', ...ancestorDirs].map((d) => loadDirectory(d)));
      setTimeout(() => {
        const el = nodeRefs.current.get(clean);
        if (el !== undefined && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
      }, 40);
    },
    [workspaceId, workspaceKind, loadDirectory],
  );

  // Auto-reveal ONLY when revealNonce actually increments (never on workspace/channel switch)
  useEffect(() => {
    if (revealNonce === lastRevealNonceRef.current) {
      return;
    }
    lastRevealNonceRef.current = revealNonce;
    if (revealNonce === 0 || revealTargetPath === null) {
      return;
    }
    void revealAncestors(revealTargetPath, revealTargetIsDir);
  }, [revealNonce, revealTargetPath, revealTargetIsDir, revealAncestors]);

  const filteredChangedFiles = useMemo(() => {
    if (debouncedFilter.length === 0) {
      return changedFiles;
    }
    const q = debouncedFilter.toLowerCase();
    return changedFiles.filter((f) => f.filePath.toLowerCase().includes(q));
  }, [changedFiles, debouncedFilter]);

  const changedTree = useMemo(
    () => buildChangedFilesTree(filteredChangedFiles),
    [filteredChangedFiles],
  );

  function toggleDir(dirPath: string): void {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        if (entriesByDir[dirPath] === undefined) {
          void loadDirectory(dirPath);
        }
      }
      return next;
    });
  }

  function toggleChangedDir(dirPath: string): void {
    setCollapsedChangedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
  }

  function handleLocateActiveOrCollapse(): void {
    if (activeFilePath !== null && !activeFilePath.startsWith('/') && !/^[A-Za-z]:/.test(activeFilePath)) {
      setFilterText('');
      void revealAncestors(activeFilePath, false);
    } else {
      setExpandedDirs(new Set());
      setHighlightedDirPath(null);
    }
  }

  function renderChangedNodes(nodes: readonly ChangedTreeNode[], depth: number): ReactElement[] {
    const out: ReactElement[] = [];
    for (const node of nodes) {
      if (node.kind === 'directory') {
        const isCollapsed = collapsedChangedDirs.has(node.path);
        out.push(
          <button
            key={`chg-dir:${node.path}`}
            type="button"
            className="fe-row fe-row--dir"
            style={{ paddingLeft: `${10 + depth * 14}px` }}
            onClick={() => toggleChangedDir(node.path)}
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
          out.push(...renderChangedNodes(node.children, depth + 1));
        }
      } else {
        const isActive = activeFilePath === node.path;
        out.push(
          <button
            key={`chg-file:${node.path}`}
            type="button"
            className={`fe-row fe-row--file${isActive ? ' is-selected' : ''}`}
            style={{ paddingLeft: `${24 + depth * 14}px` }}
            title={node.path}
            onClick={() => onSelectChangedFile(node.path, false, node.status === 'deleted')}
            onDoubleClick={() => onSelectChangedFile(node.path, true, node.status === 'deleted')}
          >
            <span className={`fe-row-left ${statusTextClass(node.status)}`}>
              {renderFileTypeIcon(node.path)}
              <span className="truncate">{node.name}</span>
            </span>
            {renderStatusBox(node.status)}
          </button>,
        );
      }
    }
    return out;
  }

  function renderWorkspaceDir(dirPath: string, depth: number): ReactElement[] {
    const entries = entriesByDir[dirPath];
    if (entries === undefined) {
      return loadingDirs.has(dirPath)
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
        const isExpanded = expandedDirs.has(entry.relativePath);
        const isHighlighted = highlightedDirPath === entry.relativePath;
        out.push(
          <button
            key={`dir:${entry.relativePath}`}
            ref={(el) => {
              if (el !== null) {
                nodeRefs.current.set(entry.relativePath, el);
              } else {
                nodeRefs.current.delete(entry.relativePath);
              }
            }}
            type="button"
            data-tree-dir={entry.relativePath}
            className={`fe-row fe-row--dir${entry.isIgnored ? ' is-ignored' : ''}${isHighlighted ? ' is-highlighted-dir' : ''}`}
            style={{ paddingLeft: `${10 + depth * 14}px` }}
            aria-expanded={isExpanded}
            onClick={() => toggleDir(entry.relativePath)}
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
          out.push(...renderWorkspaceDir(entry.relativePath, depth + 1));
        }
      } else {
        const isActive = activeFilePath === entry.relativePath;
        out.push(
          <button
            key={`file:${entry.relativePath}`}
            ref={(el) => {
              if (el !== null) {
                nodeRefs.current.set(entry.relativePath, el);
              } else {
                nodeRefs.current.delete(entry.relativePath);
              }
            }}
            type="button"
            data-tree-file={entry.relativePath}
            className={`fe-row fe-row--file${entry.isIgnored ? ' is-ignored' : ''}${isActive ? ' is-selected' : ''}`}
            style={{ paddingLeft: `${24 + depth * 14}px` }}
            title={entry.relativePath}
            onClick={() => onSelectWorkspaceFile(entry.relativePath, false)}
            onDoubleClick={() => onSelectWorkspaceFile(entry.relativePath, true)}
          >
            <span className={`fe-row-left ${statusTextClass(entry.gitStatus)}`}>
              {renderFileTypeIcon(entry.relativePath)}
              <span className="truncate">{entry.name}</span>
            </span>
            {entry.gitStatus !== null ? renderStatusBox(entry.gitStatus) : null}
          </button>,
        );
      }
    }
    return out;
  }

  return (
    <aside
      id="file-explorer-sidebar"
      className="file-explorer-sidebar"
      style={width !== undefined ? { width: `${width}px` } : undefined}
      aria-label="文件管理器"
    >
      {/* 1. Top filter & locate bar */}
      <div className="fe-filter-bar">
        <div className="fe-filter-box">
          <Search size={13} strokeWidth={1.6} className="muted shrink-0" aria-hidden="true" />
          <input
            type="text"
            className="fe-filter-input"
            placeholder="筛选文件…"
            aria-label="筛选文件"
            value={filterText}
            onChange={(ev) => setFilterText(ev.target.value)}
          />
          {filterText.length > 0 ? (
            <button
              type="button"
              className="wb-icon-btn"
              aria-label="清空筛选"
              onClick={() => setFilterText('')}
            >
              <X size={12} strokeWidth={1.6} />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          className="wb-icon-btn shrink-0"
          title={activeFilePath !== null ? '在文件树中定位当前文件' : '折叠全部目录'}
          aria-label={activeFilePath !== null ? '定位当前文件' : '折叠全部目录'}
          onClick={handleLocateActiveOrCollapse}
        >
          <Crosshair size={14} strokeWidth={1.6} />
        </button>
      </div>

      <div className="fe-scroll scroller">
        {/* 2. Overview clickable row: ≡ 所有更改 */}
        {workspaceKind !== 'virtual' ? (
          <div className="fe-section">
            <button
              type="button"
              className={`fe-overview-row${activeTabId === 'all_changes' ? ' is-selected' : ''}`}
              onClick={onOpenAllChanges}
            >
              <span className="fe-row-left">
                <Layers size={14} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                <span>所有更改</span>
              </span>
              <span className="fe-count-badge mono">{changedFiles.length}</span>
            </button>

            {isWorktreeChannel && !hasActivePlan && changedFiles.length > 0 && activeTabId !== 'all_changes' ? (
              <div className="fe-wt-actions">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!canMergeWorktree}
                  loading={applyingWorktree}
                  onClick={onMergeWorktree}
                >
                  <Check size={13} strokeWidth={1.6} />
                  <span>合入主分支</span>
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={!canDiscardWorktree}
                  loading={discardingWorktree}
                  onClick={onDiscardWorktree}
                >
                  <Trash2 size={13} strokeWidth={1.6} />
                  <span>丢弃</span>
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* 3. Upper collapsible tree: ⌄ 已更改的文件 */}
        {workspaceKind !== 'virtual' ? (
          <div className="fe-section">
            <button
              type="button"
              className="fe-section-head"
              aria-expanded={changedSectionOpen}
              onClick={() => setChangedSectionOpen((v) => !v)}
            >
              {changedSectionOpen ? (
                <ChevronDown size={13} strokeWidth={1.6} />
              ) : (
                <ChevronRight size={13} strokeWidth={1.6} />
              )}
              <span>已更改的文件</span>
              <span className="muted mono text-xs ml-auto">{filteredChangedFiles.length}</span>
            </button>

            {changedSectionOpen ? (
              filteredChangedFiles.length === 0 ? (
                <div className="fe-empty-row">这里会列出本轮改动过的文件；现在没有改动。</div>
              ) : (
                <div className="fe-tree-group" data-fe-section="changed">
                  {renderChangedNodes(changedTree, 0)}
                </div>
              )
            ) : null}
          </div>
        ) : null}

        {/* 4. Lower collapsible tree: ⌄ 所有文件 (or External Session Files for virtual workspace) */}
        <div className="fe-section">
          <button
            type="button"
            className="fe-section-head"
            aria-expanded={allFilesSectionOpen}
            onClick={() => setAllFilesSectionOpen((v) => !v)}
          >
            {allFilesSectionOpen ? (
              <ChevronDown size={13} strokeWidth={1.6} />
            ) : (
              <ChevronRight size={13} strokeWidth={1.6} />
            )}
            <span>{workspaceKind === 'virtual' ? '本会话涉及的外部文件' : '所有文件'}</span>
          </button>

          {allFilesSectionOpen ? (
            workspaceKind === 'virtual' ? (
              externalSessionFiles.length === 0 ? (
                <div className="fe-empty-row">
                  这里会出现这个会话引用过的外部文件；现在还没有。
                </div>
              ) : (
                <div className="fe-tree-group">
                  {externalSessionFiles
                    .filter(
                      (p) =>
                        debouncedFilter.length === 0 ||
                        p.toLowerCase().includes(debouncedFilter.toLowerCase()),
                    )
                    .map((extPath) => {
                      const clean = extPath.replace(/\\/g, '/');
                      const name = clean.slice(clean.lastIndexOf('/') + 1) || clean;
                      const isActive = activeFilePath === clean;
                      return (
                        <button
                          key={extPath}
                          type="button"
                          className={`fe-row fe-row--file${isActive ? ' is-selected' : ''}`}
                          style={{ paddingLeft: '14px' }}
                          title={extPath}
                          onClick={() => onSelectWorkspaceFile(extPath, false)}
                          onDoubleClick={() => onSelectWorkspaceFile(extPath, true)}
                        >
                          <span className="fe-row-left">
                            {renderFileTypeIcon(extPath)}
                            <span className="truncate">{name}</span>
                          </span>
                        </button>
                      );
                    })}
                </div>
              )
            ) : debouncedFilter.length > 0 ? (
              searching ? (
                <div className="fe-empty-row">搜索中…</div>
              ) : searchEntries.length === 0 ? (
                <div className="fe-empty-row">没有匹配的文件：换个关键词，或清空搜索框看全部。</div>
              ) : (
                <div className="fe-tree-group">
                  {searchEntries.map((entry) => {
                    const isActive = activeFilePath === entry.relativePath;
                    return (
                      <button
                        key={`srch:${entry.relativePath}`}
                        type="button"
                        data-tree-file={entry.relativePath}
                        className={`fe-row fe-row--file${isActive ? ' is-selected' : ''}`}
                        style={{ paddingLeft: '14px' }}
                        title={entry.relativePath}
                        onClick={() => onSelectWorkspaceFile(entry.relativePath, false)}
                        onDoubleClick={() => onSelectWorkspaceFile(entry.relativePath, true)}
                      >
                        <span className={`fe-row-left ${statusTextClass(entry.gitStatus)}`}>
                          {renderFileTypeIcon(entry.relativePath)}
                          <span className="truncate">{entry.relativePath}</span>
                        </span>
                        {entry.gitStatus !== null ? renderStatusBox(entry.gitStatus) : null}
                      </button>
                    );
                  })}
                </div>
              )
            ) : treeError !== null ? (
              <div className="fe-empty-row text-danger">{treeError}</div>
            ) : (
              <div className="fe-tree-group" data-fe-section="all">
                {renderWorkspaceDir('', 0)}
              </div>
            )
          ) : null}
        </div>
      </div>
    </aside>
  );
}
