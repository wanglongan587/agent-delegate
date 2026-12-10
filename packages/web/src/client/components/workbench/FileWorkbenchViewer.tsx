import type {
  DiffFileEntry,
  DiffScope,
  FileContentFileResponse,
  PlanDetailResponse,
  RosterAgent,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/shared';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Eye,
  ExternalLink,
  FileCode,
  FileDiff,
  FolderOpen,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Trash2,
} from 'lucide-react';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type ExternalEditorId,
  isTauriDesktop,
  openExternalEditor,
  revealInFileExplorer,
} from '../../lib/desktop-bridge.js';
import {
  isImageFilePath,
  isMarkdownFilePath,
  toPosixSlashes,
} from '../../lib/path-linkifier.js';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  renderHighlightedLine,
} from '../../lib/syntax-highlight.js';
import type { WorkspaceVocab } from '../../lib/vocab.js';
import { subtaskStatusWord } from '../../lib/status-dict.js';
import { getSharedApiClient, useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useReviewStore } from '../../stores/review-store.js';
import type { DiffViewMode } from '../../stores/types.js';
import {
  type FileTabMode,
  type FileWorkbenchTab,
  type WorkbenchTab,
  useWorkbenchStore,
} from '../../stores/workbench-store.js';
import { DiffFileBlock } from '../diff/DiffFileBlock.js';
import { PlanChangesSummary } from './PlanChangesSummary.js';
import { Button } from '../ui/index.js';
import { AuthenticatedWorkspaceImage, MarkdownView } from '../ui/MarkdownView.js';
import { QuickFilePickerPopover } from './QuickFilePickerPopover.js';

export interface FileWorkbenchViewerProps {
  readonly workspace: Workspace | null;
  readonly channelId: string | null;
  readonly vocab: WorkspaceVocab;
  readonly activeTab: WorkbenchTab | null;
  readonly forceEmptyQuickOpen: boolean;
  readonly recentFiles: readonly string[];
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly scopedDiff: ScopedDiffResponse | undefined;
  readonly activeDiffScope: DiffScope;
  readonly diffViewMode: DiffViewMode;
  readonly focusedDiffFilePath: string | null;
  readonly loadingDiff: boolean;
  readonly diffError: string | null;
  readonly hasActivePlan: boolean;
  readonly planDiffNotice: string | null;
  readonly mergeGateReason: string | null;
  readonly onOpenSystemLog: () => void;
  readonly pendingMarkKey: string | null;
  readonly activePlanDetail: PlanDetailResponse | undefined;
  readonly activePlanId?: string | null;
  readonly isWorktreeChannel: boolean;
  readonly canMergeWorktree: boolean;
  readonly canDiscardWorktree: boolean;
  readonly applyingWorktree: boolean;
  readonly discardingWorktree: boolean;
  readonly mutatingPlan: boolean;
  readonly onChangeDiffScope: (scope: DiffScope) => void;
  readonly onChangeDiffViewMode: (mode: DiffViewMode) => void;
  readonly onRetryLoadDiff: () => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
  readonly onMergeWorktree: () => void;
  readonly onDiscardWorktree: () => void;
  readonly onPauseSubtask: (subtaskId: string) => void;
  readonly onContinueSubtask: (subtaskId: string) => void;
  readonly onOpenFilePath: (rawPath: string, source: 'quick_open' | 'markdown_link') => void;
  readonly onNotify: (
    level: 'info' | 'warning' | 'error' | 'success',
    title: string,
    message: string,
  ) => void;
}

function normalizePath(p: string): string {
  return toPosixSlashes(p).replace(/^\.\//, '');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof globalThis.navigator !== 'undefined' &&
    globalThis.navigator.clipboard !== undefined &&
    typeof globalThis.navigator.clipboard.writeText === 'function'
  ) {
    return globalThis.navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  return Promise.resolve(false);
}

interface SingleFilePaneProps {
  readonly tab: FileWorkbenchTab;
  readonly workspace: Workspace;
  readonly channelId: string | null;
  readonly vocab: WorkspaceVocab;
  readonly diffEntry: DiffFileEntry | undefined;
  readonly diffViewMode: DiffViewMode;
  readonly pendingMarkKey: string | null;
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly onChangeDiffViewMode: (mode: DiffViewMode) => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
  readonly onOpenFilePath: (rawPath: string, source: 'markdown_link') => void;
  readonly onNotify: FileWorkbenchViewerProps['onNotify'];
}

function SingleFileViewerPane({
  tab,
  workspace,
  channelId,
  vocab,
  diffEntry,
  diffViewMode,
  pendingMarkKey,
  knownFiles,
  knownTopLevelDirs,
  onChangeDiffViewMode,
  onRevertFile,
  onUndoFile,
  onOpenFilePath,
  onNotify,
}: SingleFilePaneProps): ReactElement {
  const refreshNonce = useWorkbenchStore((s) => s.refreshNonce);
  const setTabMode = useWorkbenchStore((s) => s.setTabMode);
  const handleDirectoryTarget = useWorkbenchStore((s) => s.handleDirectoryTarget);

  const [fileData, setFileData] = useState<FileContentFileResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [openMenuOpen, setOpenMenuOpen] = useState(false);
  const [copiedFull, setCopiedFull] = useState(false);

  const shaRef = useRef<string | null>(null);
  const lineRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const diffBlockRef = useRef<HTMLDivElement | null>(null);
  const lastRefreshNonceRef = useRef(refreshNonce);
  const isTauriEnv = isTauriDesktop();
  const isMd = isMarkdownFilePath(tab.path);
  const isImg = isImageFilePath(tab.path) || (fileData?.mimeType?.startsWith('image/') ?? false);

  const fetchFileContent = useCallback(
    async (silent: boolean): Promise<void> => {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await getSharedApiClient().getWorkspaceFileContent(workspace.id, {
          ...(channelId !== null ? { channelId } : {}),
          ...(tab.subtaskId !== undefined ? { subtaskId: tab.subtaskId } : {}),
          ...(tab.runId !== undefined ? { runId: tab.runId } : {}),
          path: tab.path,
        });
        if (res.kind === 'directory') {
          if (channelId !== null) {
            handleDirectoryTarget(channelId, res.relativePath ?? tab.path, tab.id);
          }
          return;
        }
        // Skip re-render if diskSha256 matches during silent refresh (preserves scroll position!)
        if (silent && res.diskSha256 !== null && res.diskSha256 === shaRef.current) {
          return;
        }
        shaRef.current = res.diskSha256;
        setFileData(res);
        setError(null);
        // If deleted file was opened in content mode, auto-switch to diff view
        if (res.isDeleted && tab.mode !== 'diff' && channelId !== null) {
          setTabMode(channelId, tab.id, 'diff');
        }
      } catch (err) {
        if (!silent) {
          setError(err instanceof Error ? err.message : '无法读取文件内容。');
        }
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [
      workspace.id,
      channelId,
      tab.path,
      tab.id,
      tab.mode,
      tab.subtaskId,
      tab.runId,
      handleDirectoryTarget,
      setTabMode,
    ],
  );

  useEffect(() => {
    shaRef.current = null;
    setFileData(null);
    setViewMenuOpen(false);
    setOpenMenuOpen(false);
    void fetchFileContent(false);
  }, [workspace.id, channelId, tab.path, tab.subtaskId, tab.runId]);

  useEffect(() => {
    if (refreshNonce === lastRefreshNonceRef.current) {
      return;
    }
    lastRefreshNonceRef.current = refreshNonce;
    if (refreshNonce === 0) {
      return;
    }
    void fetchFileContent(true);
  }, [refreshNonce, fetchFileContent]);

  // Smooth scroll to highlighted line anchor in source mode
  useEffect(() => {
    if (tab.mode !== 'source' || tab.lineStart === undefined || fileData === null) {
      return;
    }
    const rowEl = lineRefs.current.get(tab.lineStart);
    if (rowEl !== undefined && typeof rowEl.scrollIntoView === 'function') {
      rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [tab.mode, tab.lineStart, tab.lineEnd, fileData]);

  // Ensure focused DiffFileBlock scrolls into view when viewing single-file diff
  useEffect(() => {
    if (tab.mode !== 'diff' || diffEntry === undefined) {
      return;
    }
    const el = diffBlockRef.current;
    if (el !== null && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [tab.mode, tab.path, diffEntry]);

  const breadcrumbSegments = useMemo(() => {
    const clean = toPosixSlashes(fileData?.displayPath ?? tab.displayPath);
    const parts = clean.split('/').filter((s) => s.length > 0);
    if (tab.isExternal || fileData?.isExternal) {
      return parts;
    }
    return [workspace.name, ...parts];
  }, [fileData?.displayPath, fileData?.isExternal, tab.displayPath, tab.isExternal, workspace.name]);

  const resolvedDiskPath = useMemo(() => {
    if (fileData?.resolvedPath) {
      return fileData.resolvedPath;
    }
    if (tab.isExternal) {
      return tab.path;
    }
    if (workspace.repoPath) {
      return `${toPosixSlashes(workspace.repoPath).replace(/\/+$/, '')}/${tab.path}`;
    }
    return tab.path;
  }, [fileData?.resolvedPath, tab.isExternal, tab.path, workspace.repoPath]);

  const hasDiff = diffEntry !== undefined;
  const isDeleted = fileData?.isDeleted === true || diffEntry?.status === 'deleted';
  const defaultContentMode: FileTabMode = isMd ? 'rendered' : isImg ? 'image' : 'source';

  async function handleCopyFullContent(): Promise<void> {
    if (!fileData?.content) {
      return;
    }
    const ok = await copyTextToClipboard(fileData.content);
    if (ok) {
      setCopiedFull(true);
      setTimeout(() => setCopiedFull(false), 1800);
    } else {
      onNotify('warning', '复制失败', '当前环境不支持剪贴板写入。');
    }
  }

  async function handleOpenInEditor(editor: ExternalEditorId): Promise<void> {
    setOpenMenuOpen(false);
    if (!isTauriEnv) {
      onNotify('warning', '仅桌面客户端可用', '浏览器模式不支持直接唤起本地编辑器。');
      return;
    }
    try {
      await openExternalEditor(editor, resolvedDiskPath, {
        ...(tab.lineStart !== undefined ? { line: tab.lineStart } : {}),
        ...(tab.column !== undefined ? { column: tab.column } : {}),
      });
      onNotify('info', '已唤起外部编辑器', `正在用 ${editor} 打开 ${tab.displayPath}`);
    } catch (err) {
      const msg =
        typeof err === 'string'
          ? err
          : err instanceof Error
            ? err.message
            : String(err);
      if (msg.startsWith('TARGET_NOT_FOUND:')) {
        onNotify('warning', '目标文件不存在', '目标文件不存在或已被移动，请刷新工作台后重试。');
      } else {
        onNotify(
          'warning',
          '唤起编辑器失败',
          msg.length > 0 ? msg : '请确认对应编辑器已安装并在 PATH 中。',
        );
      }
    }
  }

  async function handleRevealInOsExplorer(): Promise<void> {
    setOpenMenuOpen(false);
    if (!isTauriEnv) {
      onNotify('warning', '仅桌面客户端可用', '浏览器模式不支持打开系统文件资源管理器。');
      return;
    }
    try {
      await revealInFileExplorer(resolvedDiskPath);
    } catch (err) {
      const msg =
        typeof err === 'string'
          ? err
          : err instanceof Error
            ? err.message
            : String(err);
      onNotify(
        'warning',
        '定位文件失败',
        msg.length > 0 ? msg : '无法在系统文件资源管理器中定位该文件。',
      );
    }
  }

  async function handleCopyPath(absolute: boolean): Promise<void> {
    setOpenMenuOpen(false);
    const val = absolute ? resolvedDiskPath : (fileData?.relativePath ?? tab.path);
    const ok = await copyTextToClipboard(val);
    onNotify(
      ok ? 'success' : 'warning',
      ok ? '已复制路径' : '复制失败',
      ok ? val : '当前环境不支持剪贴板写入。',
    );
  }

  const sourceLines = useMemo(() => {
    if (fileData?.content === null || fileData?.content === undefined) {
      return [];
    }
    return fileData.content.replace(/\r\n/g, '\n').split('\n');
  }, [fileData?.content]);

  const highlightEnabled = sourceLines.length <= MAX_HIGHLIGHT_TOTAL_LINES;

  return (
    <div className="wb-file-pane">
      {/* Compact File Toolbar (Section 3.4: left breadcrumb, right max 3 compact controls) */}
      <div className="wb-file-toolbar">
        <div className="wb-breadcrumb" title={fileData?.displayPath ?? tab.displayPath}>
          {tab.isExternal || fileData?.isExternal ? (
            <span className="badge badge-warning wb-ext-badge">外部只读</span>
          ) : null}
          {breadcrumbSegments.map((seg, idx) => {
            const isLast = idx === breadcrumbSegments.length - 1;
            return (
              <span key={`${seg}-${idx}`} className="wb-crumb-item">
                {idx > 0 ? <span className="wb-crumb-sep">/</span> : null}
                <span className={isLast ? 'wb-crumb-leaf' : 'wb-crumb-dir'}>{seg}</span>
              </span>
            );
          })}
        </div>

        <div className="wb-file-controls">
          {/* Control 1: Primary mode switch (显示更改 <-> 预览渲染 / 查看文件) */}
          {tab.mode === 'diff' ? (
            <>
              <span className="badge badge-info wb-diff-mode-badge">{vocab.paneTitle}</span>
              {!isDeleted ? (
                <button
                  type="button"
                  className="wb-pill-btn"
                  onClick={() => {
                    if (channelId !== null) {
                      setTabMode(channelId, tab.id, defaultContentMode);
                    }
                  }}
                >
                  {isMd ? <Eye size={13} strokeWidth={1.6} /> : <FileCode size={13} strokeWidth={1.6} />}
                  <span>{isMd ? '预览渲染' : '查看文件'}</span>
                </button>
              ) : null}
              <div className="segmented" role="group" aria-label="对比视图模式">
                <button
                  type="button"
                  className="segmented-btn"
                  aria-pressed={diffViewMode === 'unified'}
                  onClick={() => onChangeDiffViewMode('unified')}
                >
                  {vocab.viewUnified}
                </button>
                <button
                  type="button"
                  className="segmented-btn"
                  aria-pressed={diffViewMode === 'split'}
                  onClick={() => onChangeDiffViewMode('split')}
                >
                  {vocab.viewSplit}
                </button>
              </div>
            </>
          ) : hasDiff ? (
            <button
              type="button"
              className="wb-pill-btn wb-pill-btn--accent"
              onClick={() => {
                if (channelId !== null) {
                  setTabMode(channelId, tab.id, 'diff');
                }
              }}
            >
              <FileDiff size={13} strokeWidth={1.6} />
              <span>显示更改</span>
            </button>
          ) : null}

          {/* Control 2: View mode dropdown (查看源代码 ▾ / 渲染视图 ▾) */}
          {isMd && !isDeleted ? (
            <div className="wb-menu-anchor">
              <button
                type="button"
                className="wb-pill-btn"
                aria-haspopup="menu"
                aria-expanded={viewMenuOpen}
                onClick={() => {
                  setViewMenuOpen((v) => !v);
                  setOpenMenuOpen(false);
                }}
              >
                <span>{tab.mode === 'source' ? '查看渲染' : '查看源代码'}</span>
                <ChevronDown size={13} strokeWidth={1.6} />
              </button>
              {viewMenuOpen ? (
                <div className="studio-popover wb-dropdown-menu" role="menu" aria-label="视图模式">
                  <button
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => {
                      setViewMenuOpen(false);
                      if (channelId !== null) setTabMode(channelId, tab.id, 'rendered');
                    }}
                  >
                    <span>渲染视图</span>
                    {tab.mode === 'rendered' ? <Check size={13} /> : null}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => {
                      setViewMenuOpen(false);
                      if (channelId !== null) setTabMode(channelId, tab.id, 'source');
                    }}
                  >
                    <span>源代码视图</span>
                    {tab.mode === 'source' ? <Check size={13} /> : null}
                  </button>
                  {hasDiff ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="pop-item"
                      onClick={() => {
                        setViewMenuOpen(false);
                        if (channelId !== null) setTabMode(channelId, tab.id, 'diff');
                      }}
                    >
                      <span>更改对比</span>
                      {tab.mode === 'diff' ? <Check size={13} /> : null}
                    </button>
                  ) : null}
                  <hr className="wb-menu-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="pop-item"
                    onClick={() => {
                      setViewMenuOpen(false);
                      void fetchFileContent(false);
                    }}
                  >
                    <span>重新加载文件</span>
                    <RefreshCw size={12} />
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Control 3: External open dropdown */}
          <div className="wb-menu-anchor">
            <button
              type="button"
              className="wb-pill-btn"
              aria-haspopup="menu"
              aria-expanded={openMenuOpen}
              onClick={() => {
                setOpenMenuOpen((v) => !v);
                setViewMenuOpen(false);
              }}
            >
              <ExternalLink size={13} strokeWidth={1.6} />
              <span>打开</span>
              <ChevronDown size={13} strokeWidth={1.6} />
            </button>
            {openMenuOpen ? (
              <div className="studio-popover wb-dropdown-menu" role="menu" aria-label="外部打开菜单">
                {isTauriEnv ? (
                  <>
                    <div className="pop-section-title">在本地编辑器中打开</div>
                    {(
                      [
                        { id: 'agy', label: '在 Antigravity 中打开文件', supportsLineJump: false },
                        { id: 'cursor', label: 'Cursor IDE', supportsLineJump: true },
                        { id: 'code', label: 'Visual Studio Code', supportsLineJump: true },
                      ] as const
                    ).map((ed) => (
                      <button
                        key={ed.id}
                        type="button"
                        role="menuitem"
                        className="pop-item"
                        onClick={() => {
                          void handleOpenInEditor(ed.id);
                        }}
                      >
                        <span>{ed.label}</span>
                        {ed.supportsLineJump ? (
                          <span className="muted mono text-xs">
                            {tab.lineStart !== undefined ? `跳转 L${tab.lineStart}` : ed.id}
                          </span>
                        ) : (
                          <span className="muted mono text-xs">{ed.id}</span>
                        )}
                      </button>
                    ))}
                    <button
                      type="button"
                      role="menuitem"
                      className="pop-item"
                      onClick={() => {
                        void handleRevealInOsExplorer();
                      }}
                    >
                      <span>在文件资源管理器中定位</span>
                      <FolderOpen size={13} />
                    </button>
                    <hr className="wb-menu-sep" />
                  </>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={() => {
                    void handleCopyPath(false);
                  }}
                >
                  <span>复制相对路径</span>
                  <Copy size={12} />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="pop-item"
                  onClick={() => {
                    void handleCopyPath(true);
                  }}
                >
                  <span>复制绝对路径</span>
                  <Copy size={12} />
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* Contextual Notice Banners */}
      {fileData?.degraded === true ? (
        <div className="wb-inline-banner wb-inline-banner--info" role="status">
          <span>原隔离工作树已清理，当前展示主工作区文件</span>
        </div>
      ) : null}

      {tab.notice ? (
        <div className="wb-inline-banner wb-inline-banner--info" role="status">
          <span>{tab.notice}</span>
        </div>
      ) : null}

      {isDeleted ? (
        <div className="wb-inline-banner wb-inline-banner--warn" role="status">
          <AlertTriangle size={14} strokeWidth={1.6} />
          <span>该文件已在当前工作区中被删除，以下显示删除差异。</span>
        </div>
      ) : null}

      {fileData?.truncated ? (
        <div className="wb-inline-banner wb-inline-banner--warn" role="status">
          <AlertTriangle size={14} strokeWidth={1.6} />
          <span>
            文件较大（{formatBytes(fileData.sizeBytes)}），已安全截断预览前 256 KiB 内容。
          </span>
        </div>
      ) : null}

      {/* Main Viewer Canvas */}
      <div className="wb-canvas-wrap">
        {(tab.mode === 'rendered' || tab.mode === 'source') &&
        fileData?.content !== null &&
        fileData?.content !== undefined ? (
          <button
            type="button"
            className="wb-floating-copy-btn"
            title={copiedFull ? '已复制全文' : '复制全文'}
            aria-label={copiedFull ? '已复制全文' : '复制全文'}
            onClick={() => {
              void handleCopyFullContent();
            }}
          >
            {copiedFull ? <Check size={14} strokeWidth={1.8} /> : <Copy size={14} strokeWidth={1.6} />}
            {copiedFull ? <span>已复制</span> : null}
          </button>
        ) : null}

        <div className="wb-canvas-scroll scroller-xy">
          {tab.mode === 'diff' ? (
            diffEntry !== undefined ? (
              <DiffFileBlock
                entry={diffEntry}
                vocab={vocab}
                viewMode={diffViewMode}
                isFocused={true}
                pendingKey={pendingMarkKey}
                blockRef={(el) => {
                  diffBlockRef.current = el;
                }}
                onRevertFile={onRevertFile}
                onUndoFile={onUndoFile}
              />
            ) : (
              <div className="wb-empty-canvas">
                <p className="muted">该文件当前无未提交的代码差异。</p>
                {!isDeleted ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      if (channelId !== null) {
                        setTabMode(channelId, tab.id, defaultContentMode);
                      }
                    }}
                  >
                    <span>切换至文件内容视图</span>
                  </Button>
                ) : null}
              </div>
            )
          ) : loading && fileData === null ? (
            <div className="wb-empty-canvas muted">正在加载文件…</div>
          ) : error !== null ? (
            <div className="wb-empty-canvas">
              <div className="form-error" role="alert">
                <AlertTriangle size={14} strokeWidth={1.6} />
                <span>{error}</span>
              </div>
              <Button size="sm" variant="ghost" onClick={() => void fetchFileContent(false)}>
                <RotateCcw size={13} />
                <span>重试</span>
              </Button>
            </div>
          ) : tab.mode === 'image' || (fileData?.isBinary && isImg) ? (
            <div className="wb-image-stage">
              <AuthenticatedWorkspaceImage
                workspaceId={workspace.id}
                channelId={channelId}
                subtaskId={tab.subtaskId}
                runId={tab.runId}
                filePath={tab.path}
                alt={tab.displayPath}
              />
              {fileData !== null ? (
                <div className="wb-image-meta mono muted text-xs">
                  {fileData.mimeType} · {formatBytes(fileData.sizeBytes)}
                </div>
              ) : null}
            </div>
          ) : fileData?.isBinary ? (
            <div className="wb-empty-canvas">
              <p className="font-semibold">二进制文件无法直接以文本预览</p>
              <p className="muted mono text-xs">
                {fileData.mimeType} · {formatBytes(fileData.sizeBytes)}
              </p>
            </div>
          ) : tab.mode === 'rendered' && isMd ? (
            <article className="wb-markdown-article">
              <MarkdownView
                content={fileData?.content ?? ''}
                baseFilePath={tab.path}
                workspaceId={workspace.id}
                channelId={channelId}
                subtaskId={tab.subtaskId}
                runId={tab.runId}
                knownFiles={knownFiles}
                knownTopLevelDirs={knownTopLevelDirs}
                onOpenFilePath={(raw) => onOpenFilePath(raw, 'markdown_link')}
              />
            </article>
          ) : (
            <div className="wb-source-view" role="region" aria-label={`源代码 ${tab.displayPath}`}>
              <table className="wb-source-table">
                <tbody>
                  {sourceLines.map((line, idx) => {
                    const lineNo = idx + 1;
                    const isHighlighted =
                      tab.lineStart !== undefined &&
                      lineNo >= tab.lineStart &&
                      lineNo <= (tab.lineEnd ?? tab.lineStart);
                    return (
                      <tr
                        key={lineNo}
                        ref={(el) => {
                          if (el !== null) {
                            lineRefs.current.set(lineNo, el);
                          } else {
                            lineRefs.current.delete(lineNo);
                          }
                        }}
                        data-line-number={lineNo}
                        className={`wb-source-line${isHighlighted ? ' is-highlighted' : ''}`}
                      >
                        <td className="wb-source-ln mono">{lineNo}</td>
                        <td className="wb-source-code mono">
                          {highlightEnabled
                            ? renderHighlightedLine(line, tab.path, `sl-${lineNo}`)
                            : line}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function FileWorkbenchViewer({
  workspace,
  channelId,
  vocab,
  activeTab,
  forceEmptyQuickOpen,
  recentFiles,
  knownFiles,
  knownTopLevelDirs,
  scopedDiff,
  activeDiffScope,
  diffViewMode,
  focusedDiffFilePath,
  loadingDiff,
  diffError,
  hasActivePlan,
  planDiffNotice,
  mergeGateReason,
  onOpenSystemLog,
  pendingMarkKey,
  activePlanDetail,
  activePlanId = null,
  isWorktreeChannel,
  canMergeWorktree,
  canDiscardWorktree,
  applyingWorktree,
  discardingWorktree,
  mutatingPlan,
  onChangeDiffScope,
  onChangeDiffViewMode,
  onRetryLoadDiff,
  onRevertFile,
  onUndoFile,
  onMergeWorktree,
  onDiscardWorktree,
  onPauseSubtask,
  onContinueSubtask,
  onOpenFilePath,
  onNotify,
}: FileWorkbenchViewerProps): ReactElement {
  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const diffFileRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const isTauriEnv = isTauriDesktop();
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const rosterMap = useMemo(() => {
    const m = new Map<string, RosterAgent>();
    for (const a of rosterAgents) m.set(a.id, a);
    return m;
  }, [rosterAgents]);
  // 复核 P2（二轮）：计划通道摘要加载态主动拉取 detail，失败可重试，不永久停在加载文案。
  const [planDetailError, setPlanDetailError] = useState<string | null>(null);
  const [planDetailLoading, setPlanDetailLoading] = useState(false);
  const loadPlanDetail = usePlanStore((s) => s.loadPlanDetail);
  const needsPlanDetail = hasActivePlan && activePlanDetail === undefined && activePlanId !== null;
  useEffect(() => {
    if (!needsPlanDetail || activePlanId === null) return;
    let cancelled = false;
    setPlanDetailLoading(true);
    setPlanDetailError(null);
    void loadPlanDetail(activePlanId)
      .catch((err) => {
        if (!cancelled) setPlanDetailError(err instanceof Error ? err.message : '无法加载计划详情。');
      })
      .finally(() => {
        if (!cancelled) setPlanDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [needsPlanDetail, activePlanId, loadPlanDetail]);

  const files = scopedDiff?.files ?? [];
  const totalAdd = scopedDiff?.totalAdditions ?? 0;
  const totalDel = scopedDiff?.totalDeletions ?? 0;
  const effectiveTargetPath = scopedDiff?.targetPath ?? workspace?.repoPath ?? null;
  const normalizedFocusedPath =
    focusedDiffFilePath !== null ? normalizePath(focusedDiffFilePath) : null;

  useEffect(() => {
    if (activeTab?.kind === 'file' || normalizedFocusedPath === null) {
      return;
    }
    const targetEl = diffFileRefs.current.get(normalizedFocusedPath);
    if (targetEl !== undefined && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeTab?.kind, normalizedFocusedPath, files]);

  // M1（07 §8.2 #7/#13）：计划通道的「全部更改」= 摘要 + 跳转 + DAG，不渲染 diff 行/hunk 按钮/合入按钮。
  // P3-1：detail 未到时也走摘要分支（加载态），避免短暂回落旧面板出现第二个弱 gate 审阅面。
  if (
    hasActivePlan &&
    workspace !== null &&
    (activeTab === null || activeTab.kind === 'all_changes')
  ) {
    if (activePlanDetail === undefined) {
      return (
        <div id="plan-changes-summary" className="plan-changes-summary">
          {planDetailError !== null ? (
            <div className="form-error" role="alert">
              <span>{planDetailError}</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  if (activePlanId !== null) {
                    setPlanDetailError(null);
                    void loadPlanDetail(activePlanId).catch((err) =>
                      setPlanDetailError(err instanceof Error ? err.message : '无法加载计划详情。'),
                    );
                  }
                }}
              >
                重试
              </button>
            </div>
          ) : (
            <div className="muted summary-empty">{planDetailLoading ? '正在加载计划变更…' : '正在准备计划摘要…'}</div>
          )}
        </div>
      );
    }
    return (
      <PlanChangesSummary
        plan={activePlanDetail.plan}
        detail={activePlanDetail}
        workspaceId={workspace.id}
        channelId={channelId ?? activePlanDetail.plan.plannerChannelId}
        rosterMap={rosterMap}
        onOpenReview={() => {
          void useReviewStore
            .getState()
            .openReview(activePlanDetail.plan.id, workspace.id, channelId);
        }}
        onOpenSubtaskDrawer={(subId) => useChatStore.getState().openSubtaskDrawer(subId)}
      />
    );
  }

  // Empty-tab Quick Open guidance page when user explicitly opens clean workbench
  if (activeTab === null && forceEmptyQuickOpen) {
    return (
      <div className="wb-empty-quick-open">
        <div className="wb-empty-quick-open-inner">
          <div className="wb-empty-quick-open-head">
            <strong>快速打开文件</strong>
            <span className="muted text-xs">输入文件名检索，或从右侧文件树点击任意文件预览</span>
          </div>
          <QuickFilePickerPopover
            workspaceId={workspace?.id ?? null}
            channelId={channelId}
            workspaceKind={workspace?.kind ?? null}
            recentFiles={recentFiles}
            inline={true}
            onSelectFile={(p) => onOpenFilePath(p, 'quick_open')}
          />
        </div>
      </div>
    );
  }

  // Single-file tab viewer (keyed per workspace+channel+tab so stale content from previous tab never bleeds 1 frame)
  if (activeTab !== null && activeTab.kind === 'file' && workspace !== null) {
    const normTabPath = normalizePath(activeTab.path);
    const matchedDiff = files.find((f) => normalizePath(f.filePath) === normTabPath);
    return (
      <SingleFileViewerPane
        key={`${workspace.id}:${channelId ?? ''}:${activeTab.id}`}
        tab={activeTab}
        workspace={workspace}
        channelId={channelId}
        vocab={vocab}
        diffEntry={matchedDiff}
        diffViewMode={diffViewMode}
        pendingMarkKey={pendingMarkKey}
        knownFiles={knownFiles}
        knownTopLevelDirs={knownTopLevelDirs}
        onChangeDiffViewMode={onChangeDiffViewMode}
        onRevertFile={onRevertFile}
        onUndoFile={onUndoFile}
        onOpenFilePath={onOpenFilePath}
        onNotify={onNotify}
      />
    );
  }

  // Default / 'all_changes' summary tab (preserves 100% of DiffReviewPane selectors & workflows!)
  async function handleOpenWorkspaceEditor(editor: ExternalEditorId): Promise<void> {
    setEditorMenuOpen(false);
    if (!isTauriEnv) {
      onNotify('warning', '无法唤起编辑器', '浏览器模式不支持直接唤起本地编辑器，请在桌面客户端中使用。');
      return;
    }
    if (!effectiveTargetPath) {
      onNotify('warning', '无法唤起编辑器', '当前目录暂无可打开的本地路径。');
      return;
    }
    try {
      await openExternalEditor(editor, effectiveTargetPath);
      onNotify('info', '已唤起外部编辑器', `正在用 ${editor} 打开 ${effectiveTargetPath}`);
    } catch (err) {
      const msg =
        typeof err === 'string'
          ? err
          : err instanceof Error
            ? err.message
            : String(err);
      if (msg.startsWith('TARGET_NOT_FOUND:')) {
        onNotify('warning', '目标文件不存在', '目标文件不存在或已被移动，请刷新工作台后重试。');
      } else {
        onNotify(
          'warning',
          '唤起编辑器失败',
          msg.length > 0 ? msg : '请确认对应编辑器已安装并在 PATH 中。',
        );
      }
    }
  }

  return (
    <div className="wb-all-changes-pane">
      <div className="diff-header">
        <div className="row-sm min-w-0">
          <strong style={{ fontSize: 'var(--fs-ui)' }}>{vocab.paneTitle}</strong>
          {diffError !== null && scopedDiff === undefined ? (
            <span className="text-danger mono text-sm">加载异常</span>
          ) : (
            <>
              <span className="diff-stat-add">+{totalAdd}</span>
              <span className="diff-stat-del">-{totalDel}</span>
            </>
          )}
        </div>

        <div className="row-xs shrink-0" style={{ position: 'relative' }}>
          {workspace !== null && workspace.kind !== 'virtual' && isTauriEnv ? (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={editorMenuOpen}
              onClick={() => setEditorMenuOpen((v) => !v)}
            >
              <ExternalLink size={14} strokeWidth={1.5} />
              <span>打开</span>
              <ChevronDown size={14} strokeWidth={1.5} />
            </Button>
          ) : null}

          {editorMenuOpen ? (
            <div
              className="studio-popover"
              style={{ position: 'absolute', top: '36px', right: 0, zIndex: 45 }}
              role="menu"
              aria-label="选择本地编辑器"
            >
              <div className="pop-section-title">在本地编辑器中打开</div>
              {(
                [
                  { id: 'agy', label: 'Google Antigravity' },
                  { id: 'cursor', label: 'Cursor IDE' },
                  { id: 'code', label: 'Visual Studio Code' },
                ] as const
              ).map((ed) => (
                <button
                  key={ed.id}
                  type="button"
                  className="pop-item"
                  role="menuitem"
                  onClick={() => {
                    void handleOpenWorkspaceEditor(ed.id);
                  }}
                >
                  <span>{ed.label}</span>
                  <span className="muted mono text-xs">{ed.id}</span>
                </button>
              ))}
            </div>
          ) : null}

          {isWorktreeChannel ? (
            <>
              <Button
                size="sm"
                variant="primary"
                disabled={!canMergeWorktree}
                loading={applyingWorktree || mutatingPlan}
                onClick={onMergeWorktree}
              >
                <Check size={14} strokeWidth={1.5} />
                <span>合入主分支</span>
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={!canDiscardWorktree}
                loading={discardingWorktree}
                onClick={onDiscardWorktree}
              >
                <Trash2 size={14} strokeWidth={1.5} />
                <span>丢弃变更</span>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      <div className="diff-toolbar">
        <div className="row-sm min-w-0">
          <select
            className="select select-compact wb-scope-select"
            aria-label="变更作用域"
            value={activeDiffScope}
            onChange={(ev) => onChangeDiffScope(ev.target.value as DiffScope)}
          >
            {hasActivePlan ? <option value="all_plan">计划总计</option> : null}
            <option value="working_tree">所有更改</option>
            <option value="last_turn">上一轮更改</option>
          </select>
          <span className="text-xs muted nowrap">
            {diffError !== null && scopedDiff === undefined
              ? '加载失败'
              : files.length > 0
                ? `${files.length} 个改动文件`
                : '暂无改动文件'}
          </span>
        </div>

        <div className="segmented" role="group" aria-label="对比视图模式">
          <button
            type="button"
            className="segmented-btn"
            aria-pressed={diffViewMode === 'unified'}
            onClick={() => onChangeDiffViewMode('unified')}
          >
            {vocab.viewUnified}
          </button>
          <button
            type="button"
            className="segmented-btn"
            aria-pressed={diffViewMode === 'split'}
            onClick={() => onChangeDiffViewMode('split')}
          >
            {vocab.viewSplit}
          </button>
        </div>
      </div>

      <div className="diff-body scroller-xy">
        {mergeGateReason !== null ? (
          <div className="merge-gate-reason" role="status">
            不能合入：{mergeGateReason}
          </div>
        ) : null}
        {planDiffNotice !== null ? (
          <div className="status-banner info" role="status">
            <span className="row-sm text-sm">{planDiffNotice}</span>
          </div>
        ) : null}
        {activePlanDetail !== undefined && activePlanDetail.subtasks.length > 0 ? (
          <div className="flat-section">
            <div className="flat-section-head">
              <strong>任务进度</strong>
              <span className="muted mono text-xs">
                {activePlanDetail.subtasks.filter((s) => s.status === 'merged').length} /{' '}
                {activePlanDetail.subtasks.length}
              </span>
            </div>
            <div className="delegation-list">
              {activePlanDetail.subtasks.map((sub) => (
                <div key={sub.id} className="delegation-row">
                  <div className="delegation-row-main">
                    <span
                      className={`status-dot ${
                        sub.status === 'merged'
                          ? 'status-dot--ok'
                          : sub.status === 'running'
                            ? 'status-dot--run status-dot--pulse'
                            : sub.status === 'failed'
                              ? 'status-dot--err'
                              : 'status-dot--muted'
                      }`}
                    />
                    <span className="delegation-row-title">{sub.title}</span>
                  </div>
                  <div className="delegation-row-meta">
                    <span className="mono">{subtaskStatusWord(sub.status)}</span>
                    {sub.status === 'running' ? (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        title="暂停子任务"
                        onClick={() => onPauseSubtask(sub.id)}
                      >
                        <Pause size={14} strokeWidth={1.5} />
                      </button>
                    ) : sub.status === 'paused' ? (
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        title="继续子任务"
                        onClick={() => onContinueSubtask(sub.id)}
                      >
                        <Play size={14} strokeWidth={1.5} />
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {diffError !== null ? (
          <div className="form-error row-between" role="alert">
            <span className="row-sm min-w-0">
              <AlertTriangle size={14} strokeWidth={1.5} />
              <span>{diffError}</span>
            </span>
            <Button size="sm" variant="ghost" loading={loadingDiff} onClick={onRetryLoadDiff}>
              <RotateCcw size={14} strokeWidth={1.5} />
              <span>重试</span>
            </Button>
            <Button size="sm" variant="ghost" onClick={onOpenSystemLog}>
              <ScrollText size={14} strokeWidth={1.5} />
              <span>查看日志</span>
            </Button>
          </div>
        ) : null}

        {scopedDiff?.truncated ? (
          <div className="status-banner warning" role="status">
            <span className="row-sm text-sm">
              <AlertTriangle size={14} strokeWidth={1.5} />
              <span>变更内容较多，已按总预算截断部分行，可按需展开或查看单个文件。</span>
            </span>
          </div>
        ) : null}

        {files.length === 0 ? (
          diffError !== null ? null : (
            <div className="diff-empty-state">
              {planDiffNotice ??
                (hasActivePlan
                  ? '计划还没有产生文件改动。'
                  : '这个线程还没有计划，也没有改动。')}
            </div>
          )
        ) : (
          files.map((entry) => {
            const normPath = normalizePath(entry.filePath);
            const isFocused = normalizedFocusedPath === normPath;
            return (
              <DiffFileBlock
                key={entry.filePath}
                entry={entry}
                vocab={vocab}
                viewMode={diffViewMode}
                isFocused={isFocused}
                pendingKey={pendingMarkKey}
                blockRef={(el) => {
                  if (el !== null) {
                    diffFileRefs.current.set(normPath, el);
                  } else {
                    diffFileRefs.current.delete(normPath);
                  }
                }}
                onRevertFile={onRevertFile}
                onUndoFile={onUndoFile}
              />
            );
          })
        )}
      </div>
    </div>
  );
}
