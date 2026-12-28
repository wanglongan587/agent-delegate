import type { FileSearchEntry, FileTreeEntry } from '@agent-delegate/contracts';
import { ChevronDown, ChevronRight, Crosshair, Layers, Search, X } from 'lucide-react';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getSharedApiClient } from '../../../shared/state/app-store.js';
import { useWorkbenchStore } from '../model.js';
import {
  buildChangedFilesTree,
  type FileExplorerSidebarProps,
  renderFileTypeIcon,
  renderStatusLetter,
  statusTextClass,
} from './file-explorer-helpers.js';
import {
  renderChangedTreeNodes,
  renderWorkspaceTreeDir,
  SearchResultsList,
} from './FileExplorerTreeRenderers.js';

export function FileExplorerSidebar({
  workspaceId,
  workspaceKind,
  channelId,
  changedFiles,
  planTouchedFiles,
  activeTabId,
  activeFilePath,
  externalSessionFiles,
  hasActivePlan = false,
  isOverlayMode = false,
  onCloseOverlay,
  onOpenAllChanges,
  onSelectChangedFile,
  onSelectPlanTouchedFile,
  onSelectWorkspaceFile,
  width,
  overviewLabel,
  overviewTitle,
}: FileExplorerSidebarProps): ReactElement {
  const revealTargetPath = useWorkbenchStore((s) => s.revealTargetPath);
  const revealTargetIsDir = useWorkbenchStore((s) => s.revealTargetIsDir);
  const revealNonce = useWorkbenchStore((s) => s.revealNonce);
  const consumedRevealNonce = useWorkbenchStore((s) => s.consumedRevealNonce);
  const markRevealConsumed = useWorkbenchStore((s) => s.markRevealConsumed);
  const refreshNonce = useWorkbenchStore((s) => s.refreshNonce);
  const setRootEntries = useWorkbenchStore((s) => s.setRootEntries);

  const [filterText, setFilterText] = useState('');
  const [debouncedFilter, setDebouncedFilter] = useState('');
  const [planTouchedSectionOpen, setPlanTouchedSectionOpen] = useState(true);
  const [changedSectionOpen, setChangedSectionOpen] = useState(true);
  const [allFilesSectionOpen, setAllFilesSectionOpen] = useState(true);
  const [collapsedChangedDirs, setCollapsedChangedDirs] = useState<ReadonlySet<string>>(new Set());
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(new Set());
  const [entriesByDir, setEntriesByDir] = useState<
    Readonly<Record<string, readonly FileTreeEntry[]>>
  >({});
  const [loadingDirs, setLoadingDirs] = useState<ReadonlySet<string>>(new Set());
  const [treeError, setTreeError] = useState<string | null>(null);
  const [searchEntries, setSearchEntries] = useState<readonly FileSearchEntry[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetryNonce, setSearchRetryNonce] = useState(0);
  const [highlightedDirPath, setHighlightedDirPath] = useState<string | null>(null);

  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const revealScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const lastRefreshNonceRef = useRef(refreshNonce);

  useEffect(() => {
    return () => {
      if (revealScrollTimerRef.current !== null) {
        clearTimeout(revealScrollTimerRef.current);
        revealScrollTimerRef.current = null;
      }
    };
  }, []);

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

  useEffect(() => {
    if (debouncedFilter.length === 0 || workspaceId === null || workspaceKind === 'virtual') {
      setSearchEntries([]);
      setSearching(false);
      setSearchError(null);
      return;
    }
    const controller = new AbortController();
    const seq = ++searchSeqRef.current;
    setSearching(true);
    setSearchError(null);
    void getSharedApiClient()
      .searchWorkspaceFiles(
        workspaceId,
        {
          ...(channelId !== null ? { channelId } : {}),
          q: debouncedFilter,
          limit: 100,
        },
        { signal: controller.signal },
      )
      .then((res) => {
        if (!controller.signal.aborted && searchSeqRef.current === seq) {
          setSearchEntries(Array.isArray(res?.entries) ? res.entries : []);
          setSearchError(null);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && searchSeqRef.current === seq) {
          setSearchEntries([]);
          setSearchError(
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : '搜索文件失败，请重试。',
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && searchSeqRef.current === seq) {
          setSearching(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [debouncedFilter, workspaceId, workspaceKind, channelId, searchRetryNonce]);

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
      setHighlightedDirPath(isDir ? clean : null);
      await Promise.all(['', ...ancestorDirs].map((d) => loadDirectory(d)));
      if (revealScrollTimerRef.current !== null) {
        clearTimeout(revealScrollTimerRef.current);
      }
      revealScrollTimerRef.current = setTimeout(() => {
        revealScrollTimerRef.current = null;
        const el = nodeRefs.current.get(clean);
        if (el !== undefined && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
      }, 40);
    },
    [workspaceId, workspaceKind, loadDirectory],
  );

  useEffect(() => {
    if (revealNonce === 0 || revealTargetPath === null || revealNonce <= consumedRevealNonce) {
      return;
    }
    markRevealConsumed(revealNonce);
    void revealAncestors(revealTargetPath, revealTargetIsDir);
  }, [
    revealNonce,
    consumedRevealNonce,
    revealTargetPath,
    revealTargetIsDir,
    markRevealConsumed,
    revealAncestors,
  ]);

  const effectivePlanTouched = useMemo(
    () => (planTouchedFiles !== undefined ? planTouchedFiles : hasActivePlan ? changedFiles : []),
    [planTouchedFiles, hasActivePlan, changedFiles],
  );

  const filteredPlanTouched = useMemo(() => {
    if (debouncedFilter.length === 0) return effectivePlanTouched;
    const q = debouncedFilter.toLowerCase();
    return effectivePlanTouched.filter((f) => f.filePath.toLowerCase().includes(q));
  }, [effectivePlanTouched, debouncedFilter]);

  const filteredChangedFiles = useMemo(() => {
    if (debouncedFilter.length === 0) return changedFiles;
    const q = debouncedFilter.toLowerCase();
    return changedFiles.filter((f) => f.filePath.toLowerCase().includes(q));
  }, [changedFiles, debouncedFilter]);

  const changedTree = useMemo(
    () => buildChangedFilesTree(filteredChangedFiles),
    [filteredChangedFiles],
  );

  function handleClearFilter(): void {
    setFilterText('');
    setDebouncedFilter('');
    filterInputRef.current?.focus();
  }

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
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }

  function handleLocateActiveOrCollapse(): void {
    if (
      activeFilePath !== null &&
      !activeFilePath.startsWith('/') &&
      !/^[A-Za-z]:/.test(activeFilePath)
    ) {
      setFilterText('');
      void revealAncestors(activeFilePath, false);
    } else {
      setExpandedDirs(new Set());
      setHighlightedDirPath(null);
    }
  }

  return (
    <aside
      id="file-explorer-sidebar"
      className="file-explorer-sidebar"
      style={!isOverlayMode && width !== undefined ? { width: `${width}px` } : undefined}
      aria-label="文件管理器"
      onKeyDown={(ev) => {
        if (
          isOverlayMode &&
          ev.key === 'Escape' &&
          !ev.defaultPrevented &&
          !ev.nativeEvent.isComposing &&
          ev.keyCode !== 229
        ) {
          ev.preventDefault();
          ev.stopPropagation();
          onCloseOverlay?.();
        }
      }}
    >
      <div className="fe-filter-bar">
        <div className="fe-filter-box">
          <Search size={13} strokeWidth={1.6} className="muted shrink-0" aria-hidden="true" />
          <input
            ref={filterInputRef}
            type="text"
            className="fe-filter-input"
            placeholder="筛选文件…"
            aria-label="筛选文件"
            value={filterText}
            onChange={(ev) => setFilterText(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
              if (ev.key === 'Escape' && filterText.length > 0) {
                ev.preventDefault();
                ev.stopPropagation();
                handleClearFilter();
              }
            }}
          />
          {filterText.length > 0 ? (
            <button
              type="button"
              className="wb-icon-btn"
              aria-label="清空筛选"
              onClick={handleClearFilter}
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
        {workspaceKind !== 'virtual' ? (
          <div className="fe-section">
            <button
              type="button"
              className={`fe-overview-row${activeTabId === 'all_changes' ? ' is-selected' : ''}`}
              title={overviewTitle}
              onClick={onOpenAllChanges}
            >
              <span className="fe-row-left">
                <Layers size={14} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                <span>{overviewLabel ?? '所有更改'}</span>
              </span>
            </button>
          </div>
        ) : null}

        {workspaceKind !== 'virtual' && hasActivePlan ? (
          <div className="fe-section" data-fe-group="plan-touched">
            <button
              type="button"
              className="fe-section-head"
              aria-expanded={planTouchedSectionOpen}
              onClick={() => setPlanTouchedSectionOpen((v) => !v)}
            >
              {planTouchedSectionOpen ? (
                <ChevronDown size={13} strokeWidth={1.6} />
              ) : (
                <ChevronRight size={13} strokeWidth={1.6} />
              )}
              <span>本计划触碰的文件</span>
              {effectivePlanTouched.length > 0 ? (
                <span className="fe-count-badge mono ml-auto">
                  {debouncedFilter.length > 0 &&
                  filteredPlanTouched.length !== effectivePlanTouched.length
                    ? `${filteredPlanTouched.length}/${effectivePlanTouched.length}`
                    : effectivePlanTouched.length}
                </span>
              ) : null}
            </button>

            {planTouchedSectionOpen ? (
              effectivePlanTouched.length === 0 ? (
                <div className="fe-empty-row">
                  这里会列出本轮改动过的文件；本计划还没有触碰文件。
                </div>
              ) : filteredPlanTouched.length === 0 ? (
                <div className="fe-empty-row fe-empty-row--filter">
                  <span>没有匹配「{debouncedFilter}」的计划文件；清空筛选条件再看。</span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={handleClearFilter}
                  >
                    清空筛选
                  </button>
                </div>
              ) : (
                <div className="fe-tree-group" data-fe-section="plan-touched">
                  {filteredPlanTouched.map((entry) => {
                    const clean = entry.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
                    const name = clean.slice(clean.lastIndexOf('/') + 1) || clean;
                    const isActive = activeFilePath === clean;
                    const clickHandler = onSelectPlanTouchedFile ?? onSelectChangedFile;
                    return (
                      <button
                        key={`plan-touched:${clean}`}
                        type="button"
                        data-plan-touched-file={clean}
                        className={`fe-row fe-row--file${isActive ? ' is-selected' : ''}`}
                        style={{ paddingLeft: '14px' }}
                        title={clean}
                        onClick={() => clickHandler(clean, false, entry.status === 'deleted')}
                        onDoubleClick={() => clickHandler(clean, true, entry.status === 'deleted')}
                      >
                        <span className={`fe-row-left ${statusTextClass(entry.status)}`}>
                          {renderFileTypeIcon(clean)}
                          <span className="truncate">{name}</span>
                        </span>
                        {renderStatusLetter(entry.status)}
                      </button>
                    );
                  })}
                </div>
              )
            ) : null}
          </div>
        ) : null}

        {workspaceKind !== 'virtual' && !hasActivePlan ? (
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
              {changedFiles.length > 0 ? (
                <span className="fe-count-badge mono ml-auto">
                  {debouncedFilter.length > 0 && filteredChangedFiles.length !== changedFiles.length
                    ? `${filteredChangedFiles.length}/${changedFiles.length}`
                    : changedFiles.length}
                </span>
              ) : null}
            </button>

            {changedSectionOpen ? (
              changedFiles.length === 0 ? (
                <div className="fe-empty-row">这里会列出本轮改动过的文件；现在没有改动。</div>
              ) : filteredChangedFiles.length === 0 ? (
                <div className="fe-empty-row fe-empty-row--filter">
                  <span>没有匹配「{debouncedFilter}」的改动文件；清空筛选条件再看。</span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={handleClearFilter}
                  >
                    清空筛选
                  </button>
                </div>
              ) : (
                <div className="fe-tree-group" data-fe-section="changed">
                  {renderChangedTreeNodes(changedTree, 0, {
                    collapsedChangedDirs,
                    activeFilePath,
                    toggleChangedDir,
                    onSelectChangedFile,
                  })}
                </div>
              )
            ) : null}
          </div>
        ) : null}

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
                <div className="fe-empty-row">这里会出现这个会话引用过的外部文件；现在还没有。</div>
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
              ) : searchError !== null ? (
                <div className="fe-empty-row fe-empty-row--filter" role="alert">
                  <span className="text-danger">{searchError}</span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => setSearchRetryNonce((n) => n + 1)}
                  >
                    重试
                  </button>
                </div>
              ) : searchEntries.length === 0 ? (
                <div className="fe-empty-row fe-empty-row--filter">
                  <span>没有匹配的文件：换个关键词，或清空搜索框看全部。</span>
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={handleClearFilter}
                  >
                    清空筛选
                  </button>
                </div>
              ) : (
                <SearchResultsList
                  entries={searchEntries}
                  activeFilePath={activeFilePath}
                  onSelectWorkspaceFile={onSelectWorkspaceFile}
                />
              )
            ) : treeError !== null ? (
              <div className="fe-empty-row text-danger">{treeError}</div>
            ) : (
              <div className="fe-tree-group" data-fe-section="all">
                {renderWorkspaceTreeDir('', 0, {
                  entriesByDir,
                  loadingDirs,
                  expandedDirs,
                  highlightedDirPath,
                  activeFilePath,
                  nodeRefs,
                  toggleDir,
                  onSelectWorkspaceFile,
                })}
              </div>
            )
          ) : null}
        </div>
      </div>
    </aside>
  );
}
