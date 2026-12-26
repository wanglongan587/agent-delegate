import type {
  DiffFileEntry,
  DiffScope,
  ExecutionPlan,
  FileContentFileResponse,
  PlanDetailResponse,
  ScopedDiffResponse,
  Workspace,
  WorktreeSnapshot,
} from '@agent-delegate/contracts';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
  Expand,
  ExternalLink,
  FileCode,
  FileDiff,
  FileText,
  FolderOpen,
  History,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { getScrollBehavior } from '../../shared/lib/motion.js';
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
} from '../../shared/api/desktop-bridge.js';
import {
  adaptPlanDiffToScopedDiff,
  isValidPlanDiffPayload,
  isValidScopedDiffPayload,
} from '../../shared/lib/diff-adapter.js';
import {
  isImageFilePath,
  isMarkdownFilePath,
  toPosixSlashes,
} from '../../shared/lib/path-linkifier.js';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  renderTokensForLine,
  tokenizeCodeBlock,
} from '../../shared/lib/syntax-highlight.js';
import {
  computeReviewTotals,
  countVerifyFailures,
  fileDecisionState,
  isBulkAckSatisfied,
  resolveFullMergeGate,
} from '../../shared/lib/merge-gate.js';
import type { WorkspaceVocab } from '../../shared/lib/vocab.js';
import { getSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useReviewStore } from '../../stores/review-store.js';
import type { DiffViewMode } from '../../shared/state/types.js';
import {
  type FileTabMode,
  type FileWorkbenchTab,
  type WorkbenchTab,
  useWorkbenchStore,
} from '../../stores/workbench-store.js';
import { DiffFileBlock } from '../diff/DiffFileBlock.js';
import { WorkspaceMarkdownImage } from '../../shared/ui/WorkspaceMarkdownImage.js';
import { Button, Popover } from '../../shared/ui/index.js';
import { type MarkdownLocalImageRenderProps, MarkdownView } from '../../shared/ui/MarkdownView.js';
import { QuickFilePickerPopover } from './QuickFilePickerPopover.js';

function renderWorkspaceMarkdownImage(props: MarkdownLocalImageRenderProps): ReactElement | null {
  if (!props.workspaceId) {
    return null;
  }
  return (
    <WorkspaceMarkdownImage
      workspaceId={props.workspaceId}
      channelId={props.channelId}
      subtaskId={props.subtaskId}
      runId={props.runId}
      filePath={props.filePath}
      alt={props.alt}
    />
  );
}

export interface FileWorkbenchViewerProps {
  readonly workspace: Workspace | null;
  readonly channelId: string | null;
  readonly vocab: WorkspaceVocab;
  readonly activeTab: WorkbenchTab | null;
  readonly forceEmptyQuickOpen: boolean;
  readonly isCompactSidebar?: boolean;
  readonly onEnterFullReview?: (focusFilePath?: string) => void;
  readonly recentFiles: readonly string[];
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly scopedDiff: ScopedDiffResponse | undefined;
  readonly activeDiffScope: DiffScope;
  readonly activeSubtaskId?: string | null;
  readonly activeSubtaskTitle?: string | null;
  readonly activeSnapshotId?: string | null;
  readonly worktreeSnapshots?: readonly WorktreeSnapshot[];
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
  readonly activePlan?: ExecutionPlan | null;
  readonly activePlanId?: string | null;
  readonly availableRoleCodes?: readonly string[];
  readonly rosterRoleNamesByCode?: ReadonlyMap<string, string>;
  readonly revertUndoToast?: {
    readonly filePath: string;
    readonly hunkKey: string;
    readonly label: string;
  } | null;
  readonly isWorktreeChannel: boolean;
  readonly canMergeWorktree: boolean;
  readonly canDiscardWorktree: boolean;
  readonly applyingWorktree: boolean;
  readonly discardingWorktree: boolean;
  readonly mutatingPlan: boolean;
  readonly onChangeDiffScope: (scope: DiffScope) => void;
  readonly onSelectSubtaskFilter?: (subtaskId: string | null) => void;
  readonly onSelectSnapshot?: (snapshotId: string | null) => void;
  readonly onRequestRestoreSnapshot?: (snapshot: WorktreeSnapshot) => void;
  readonly onOpenDiffFile?: (filePath: string) => void;
  readonly onOpenAllChanges?: () => void;
  readonly onFocusOutlineFile?: (filePath: string) => void;
  readonly onReturnToPlanReview?: (focusFilePath?: string) => void;
  readonly onUndoRevertToast?: () => void;
  readonly onDismissRevertToast?: () => void;
  readonly onChangeDiffViewMode: (mode: DiffViewMode) => void;
  readonly onRetryLoadDiff: () => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
  readonly onRevertHunk?: (filePath: string, hunkKey: string) => void;
  readonly onUndoHunk?: (filePath: string, hunkKey: string) => void;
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
  readonly activeDiffScope: DiffScope;
  readonly loadingDiff: boolean;
  readonly diffViewMode: DiffViewMode;
  readonly pendingMarkKey: string | null;
  readonly readOnlyDiffActions?: boolean;
  readonly canWriteWorkspaceDiff?: boolean;
  readonly hasActivePlan?: boolean;
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly onChangeDiffViewMode: (mode: DiffViewMode) => void;
  readonly onOpenAllChanges?: () => void;
  readonly onReturnToPlanReview?: (focusFilePath?: string) => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
  readonly onRevertHunk?: (filePath: string, hunkKey: string) => void;
  readonly onUndoHunk?: (filePath: string, hunkKey: string) => void;
  readonly onOpenFilePath: (rawPath: string, source: 'markdown_link') => void;
  readonly onNotify: FileWorkbenchViewerProps['onNotify'];
}

function SingleFileViewerPane({
  tab,
  workspace,
  channelId,
  vocab,
  diffEntry,
  activeDiffScope,
  loadingDiff,
  diffViewMode,
  pendingMarkKey,
  readOnlyDiffActions = false,
  canWriteWorkspaceDiff = true,
  hasActivePlan = false,
  knownFiles,
  knownTopLevelDirs,
  onChangeDiffViewMode,
  onOpenAllChanges,
  onReturnToPlanReview,
  onRevertFile,
  onUndoFile,
  onRevertHunk,
  onUndoHunk,
  onOpenFilePath,
  onNotify,
}: SingleFilePaneProps): ReactElement {
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const refreshNonce = useWorkbenchStore((s) => s.refreshNonce);
  const setTabMode = useWorkbenchStore((s) => s.setTabMode);
  const handleDirectoryTarget = useWorkbenchStore((s) => s.handleDirectoryTarget);

  const [fileData, setFileData] = useState<FileContentFileResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fallbackDiff, setFallbackDiff] = useState<{
    readonly entry: DiffFileEntry;
    readonly source: 'turn_run' | 'last_turn' | 'subtask';
    readonly scopeLabel: string;
  } | null>(null);
  const [resolvedFallbackKey, setResolvedFallbackKey] = useState<string | null>(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [openMenuOpen, setOpenMenuOpen] = useState(false);
  const [copiedFull, setCopiedFull] = useState(false);

  useEffect(() => {
    if (diffPaneCollapsed) {
      setViewMenuOpen(false);
      setOpenMenuOpen(false);
    }
  }, [diffPaneCollapsed]);

  useEffect(() => {
    setViewMenuOpen(false);
    setOpenMenuOpen(false);
  }, [workspace.id, channelId, tab.id]);

  const shaRef = useRef<string | null>(null);
  const fetchSeqRef = useRef(0);
  const fallbackFetchSeqRef = useRef(0);
  const tabModeRef = useRef(tab.mode);
  tabModeRef.current = tab.mode;
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lineRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const diffBlockRef = useRef<HTMLDivElement | null>(null);
  const lastRefreshNonceRef = useRef(refreshNonce);
  const isTauriEnv = isTauriDesktop();
  const isMd = isMarkdownFilePath(tab.path);
  const isImg = isImageFilePath(tab.path) || (fileData?.mimeType?.startsWith('image/') ?? false);
  const normTabPath = useMemo(() => normalizePath(tab.path), [tab.path]);
  const canTryFallback =
    workspace.kind !== 'virtual' &&
    (tab.runId !== undefined || tab.subtaskId !== undefined || activeDiffScope !== 'last_turn');
  const fallbackLookupKey =
    tab.mode === 'diff' && diffEntry === undefined && !loadingDiff && canTryFallback
      ? `${workspace.id}:${channelId ?? ''}:${tab.id}:${tab.runId ?? ''}:${tab.subtaskId ?? ''}:${activeDiffScope}:${refreshNonce}`
      : null;
  const isFallbackPending =
    fallbackLookupKey !== null && resolvedFallbackKey !== fallbackLookupKey;

  useEffect(() => {
    if (diffEntry !== undefined) {
      setFallbackDiff(null);
      setResolvedFallbackKey(null);
      return;
    }
    if (fallbackLookupKey === null) {
      return;
    }
    let cancelled = false;
    const seq = ++fallbackFetchSeqRef.current;
    const api = getSharedApiClient();

    void (async () => {
      let found: {
        readonly entry: DiffFileEntry;
        readonly source: 'turn_run' | 'last_turn' | 'subtask';
        readonly scopeLabel: string;
      } | null = null;

      if (tab.runId !== undefined) {
        try {
          const turnDiff = await api.getWorkspaceDiff(workspace.id, {
            scope: 'last_turn',
            ...(channelId !== null ? { channelId } : {}),
            runId: tab.runId,
            statOnly: false,
          });
          if (isValidScopedDiffPayload(turnDiff)) {
            const matched = turnDiff.files.find((f) => normalizePath(f.filePath) === normTabPath);
            if (matched !== undefined) {
              found = {
                entry: matched,
                source: 'turn_run',
                scopeLabel: turnDiff.scopeLabel,
              };
            }
          }
        } catch {
          // Best-effort historical turn lookup
        }
      }

      if (found === null && tab.subtaskId !== undefined) {
        try {
          const subtaskPlanDiff = await api.getSubtaskDiff(tab.subtaskId, { statOnly: false });
          if (isValidPlanDiffPayload(subtaskPlanDiff)) {
            const adapted = adaptPlanDiffToScopedDiff(
              workspace.id,
              workspace.kind,
              'all_plan',
              subtaskPlanDiff,
              {
                scopeLabel: `子任务 · ${tab.subtaskId}`,
                targetBranch: workspace.defaultBranch ?? 'main',
              },
            );
            const matched = adapted.files.find((f) => normalizePath(f.filePath) === normTabPath);
            if (matched !== undefined) {
              found = {
                entry: matched,
                source: 'subtask',
                scopeLabel: adapted.scopeLabel,
              };
            }
          }
        } catch {
          // Best-effort subtask diff lookup
        }
      }

      if (found === null && activeDiffScope !== 'last_turn') {
        try {
          const lastTurnDiff = await api.getWorkspaceDiff(workspace.id, {
            scope: 'last_turn',
            ...(channelId !== null ? { channelId } : {}),
            statOnly: false,
          });
          if (isValidScopedDiffPayload(lastTurnDiff)) {
            const matched = lastTurnDiff.files.find((f) => normalizePath(f.filePath) === normTabPath);
            if (matched !== undefined) {
              found = {
                entry: matched,
                source: 'last_turn',
                scopeLabel: lastTurnDiff.scopeLabel,
              };
            }
          }
        } catch {
          // Best-effort last_turn lookup
        }
      }

      if (!cancelled && fallbackFetchSeqRef.current === seq) {
        setFallbackDiff(found);
        setResolvedFallbackKey(fallbackLookupKey);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    diffEntry,
    fallbackLookupKey,
    workspace.id,
    workspace.kind,
    workspace.defaultBranch,
    channelId,
    tab.runId,
    tab.subtaskId,
    activeDiffScope,
    normTabPath,
  ]);

  const effectiveDiffEntry = diffEntry ?? fallbackDiff?.entry;
  const isUsingFallbackDiff = diffEntry === undefined && fallbackDiff !== null;
  const effectiveReadOnlyDiffActions = readOnlyDiffActions || isUsingFallbackDiff;
  const effectiveCanWriteWorkspaceDiff = canWriteWorkspaceDiff && !isUsingFallbackDiff;

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const fetchFileContent = useCallback(
    async (silent: boolean): Promise<void> => {
      const seq = ++fetchSeqRef.current;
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
        if (fetchSeqRef.current !== seq) {
          return;
        }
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
        if (res.isDeleted && tabModeRef.current !== 'diff' && channelId !== null) {
          setTabMode(channelId, tab.id, 'diff');
        }
      } catch (err) {
        if (fetchSeqRef.current !== seq) {
          return;
        }
        if (!silent) {
          setError(err instanceof Error ? err.message : '无法读取文件内容。');
        }
      } finally {
        if (!silent && fetchSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [
      workspace.id,
      channelId,
      tab.path,
      tab.id,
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
  }, [fetchFileContent]);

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
      rowEl.scrollIntoView({ behavior: getScrollBehavior(), block: 'center' });
    }
  }, [tab.mode, tab.lineStart, tab.lineEnd, fileData]);

  // Ensure focused DiffFileBlock scrolls into view when viewing single-file diff
  useEffect(() => {
    if (tab.mode !== 'diff' || effectiveDiffEntry === undefined) {
      return;
    }
    const el = diffBlockRef.current;
    if (el !== null && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [tab.mode, tab.path, effectiveDiffEntry]);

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

  const hasDiff = effectiveDiffEntry !== undefined;
  const isDeleted = fileData?.isDeleted === true || effectiveDiffEntry?.status === 'deleted';
  const defaultContentMode: FileTabMode = isMd ? 'rendered' : isImg ? 'image' : 'source';

  async function handleCopyFullContent(): Promise<void> {
    if (!fileData?.content) {
      return;
    }
    const ok = await copyTextToClipboard(fileData.content);
    if (ok) {
      setCopiedFull(true);
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedFull(false);
      }, 1800);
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
  const sourceTokens = useMemo(
    () => (highlightEnabled ? tokenizeCodeBlock(sourceLines, tab.path) : []),
    [highlightEnabled, sourceLines, tab.path],
  );

  return (
    <div className="wb-file-pane">
      {/* Compact File Toolbar (Section 3.4: left breadcrumb, right max 3 compact controls) */}
      <div className="wb-file-toolbar">
        <div className="wb-breadcrumb" title={fileData?.displayPath ?? tab.displayPath}>
          {tab.isExternal || fileData?.isExternal ? (
            <span className="badge wb-ext-badge">外部只读</span>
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
          {/* Control 1: Segmented unified/split in diff mode, or 显示更改 in content mode */}
          {tab.mode === 'diff' ? (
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

          {/* Control 2: Content / View switch (single control: direct button for non-md diff, or dropdown for md) */}
          {isMd && !isDeleted ? (
            <Popover
              open={viewMenuOpen}
              align="end"
              side="bottom"
              width={200}
              onOpenChange={(next) => {
                setViewMenuOpen(next);
                if (next) setOpenMenuOpen(false);
              }}
              trigger={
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
                  <span>{tab.mode === 'diff' ? '预览渲染' : tab.mode === 'source' ? '查看渲染' : '查看源代码'}</span>
                  <ChevronDown size={13} strokeWidth={1.6} />
                </button>
              }
            >
              <div className="wb-dropdown-menu" role="menu" aria-label="视图模式">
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
            </Popover>
          ) : tab.mode === 'diff' && !isDeleted ? (
            <button
              type="button"
              className="wb-pill-btn"
              onClick={() => {
                if (channelId !== null) {
                  setTabMode(channelId, tab.id, defaultContentMode);
                }
              }}
            >
              <FileCode size={13} strokeWidth={1.6} />
              <span>查看文件</span>
            </button>
          ) : null}

          {/* Control 3: External open dropdown */}
          <Popover
            open={openMenuOpen}
            align="end"
            side="bottom"
            width={240}
            onOpenChange={(next) => {
              setOpenMenuOpen(next);
              if (next) setViewMenuOpen(false);
            }}
            trigger={
              <button
                type="button"
                className="wb-pill-btn"
                aria-haspopup="menu"
                aria-expanded={openMenuOpen}
                aria-label="在外部编辑器中打开"
                title="在外部编辑器中打开或复制路径"
                onClick={() => {
                  setOpenMenuOpen((v) => !v);
                  setViewMenuOpen(false);
                }}
              >
                <ExternalLink size={13} strokeWidth={1.6} />
                <span>打开</span>
                <ChevronDown size={13} strokeWidth={1.6} />
              </button>
            }
          >
            <div className="wb-dropdown-menu" role="menu" aria-label="外部打开菜单">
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
          </Popover>
        </div>
      </div>

      {/* Contextual Notice Banners */}
      {tab.mode === 'diff' && isUsingFallbackDiff && fallbackDiff !== null ? (
        <div className="wb-inline-banner wb-inline-banner--info wb-inline-banner--between" role="status">
          <span>
            {fallbackDiff.source === 'subtask'
              ? '当前展示子任务历史差异（只读）。'
              : '该文件改动已提交或不在当前未提交工作区中，当前展示本轮历史快照差异（只读）。'}
          </span>
          {onOpenAllChanges !== undefined ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={onOpenAllChanges}
            >
              查看全部变更
            </button>
          ) : null}
        </div>
      ) : null}

      {tab.mode === 'diff' && readOnlyDiffActions && hasActivePlan ? (
        <div className="wb-inline-banner wb-inline-banner--info wb-inline-banner--between" role="status">
          <span>当前为单文件只读对比视图；hunk 接受/拒绝与评论请在「计划总计」进行。</span>
          {onReturnToPlanReview !== undefined ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => onReturnToPlanReview(tab.path)}
            >
              返回计划总计
            </button>
          ) : null}
        </div>
      ) : null}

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
            effectiveDiffEntry !== undefined ? (
              <DiffFileBlock
                entry={effectiveDiffEntry}
                vocab={vocab}
                viewMode={diffViewMode}
                isFocused={true}
                pendingKey={pendingMarkKey}
                readOnlyActions={effectiveReadOnlyDiffActions}
                canWriteWorkspaceDiff={effectiveCanWriteWorkspaceDiff}
                blockRef={(el) => {
                  diffBlockRef.current = el;
                }}
                onRevertFile={onRevertFile}
                onUndoFile={onUndoFile}
                onRevertHunk={onRevertHunk}
                onUndoHunk={onUndoHunk}
              />
            ) : loadingDiff || isFallbackPending ? (
              <div className="wb-empty-canvas muted">正在加载代码差异…</div>
            ) : (
              <div className="wb-empty-canvas">
                <p className="muted">
                  {tab.runId !== undefined
                    ? '该文件当前无未提交的代码差异，且未找到对应回合的可对比快照。'
                    : '该文件当前无未提交的代码差异。'}
                </p>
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
              <WorkspaceMarkdownImage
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
                renderImage={renderWorkspaceMarkdownImage}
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
                            ? renderTokensForLine(sourceTokens[idx], line, `sl-${lineNo}`)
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
  isCompactSidebar = false,
  onEnterFullReview,
  recentFiles,
  knownFiles,
  knownTopLevelDirs,
  scopedDiff,
  activeDiffScope,
  activeSubtaskId = null,
  activeSubtaskTitle = null,
  activeSnapshotId = null,
  worktreeSnapshots = [],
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
  activePlan: activePlanProp = null,
  activePlanId = null,
  availableRoleCodes = [],
  rosterRoleNamesByCode,
  revertUndoToast = null,
  isWorktreeChannel,
  canMergeWorktree,
  canDiscardWorktree,
  applyingWorktree,
  discardingWorktree,
  mutatingPlan,
  onChangeDiffScope,
  onSelectSubtaskFilter,
  onSelectSnapshot,
  onRequestRestoreSnapshot,
  onOpenDiffFile,
  onOpenAllChanges,
  onFocusOutlineFile,
  onReturnToPlanReview,
  onUndoRevertToast,
  onDismissRevertToast,
  onChangeDiffViewMode,
  onRetryLoadDiff,
  onRevertFile,
  onUndoFile,
  onRevertHunk,
  onUndoHunk,
  onMergeWorktree,
  onDiscardWorktree,
  onOpenFilePath,
  onNotify,
}: FileWorkbenchViewerProps): ReactElement {
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const [diffFileFilter, setDiffFileFilter] = useState('');
  const diffFileRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const isTauriEnv = isTauriDesktop();

  useEffect(() => {
    if (diffPaneCollapsed) {
      setEditorMenuOpen(false);
    }
  }, [diffPaneCollapsed]);

  useEffect(() => {
    setEditorMenuOpen(false);
  }, [workspace?.id, channelId, activeDiffScope]);
  const loadPlanDetail = usePlanStore((s) => s.loadPlanDetail);
  const planReceipts = usePlanStore((s) => s.deliveryReceiptsByPlanId);
  const worktreeCleanedByPlanId = usePlanStore((s) => s.worktreeCleanedByPlanId);

  // Plan review store integration (2C-1b: unified in-workbench hunk decisions, comments, merge/drop gate)
  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewWorkspaceId = useReviewStore((s) => s.workspaceId);
  const reviewChannelId = useReviewStore((s) => s.channelId);
  const reviewDecisions = useReviewStore((s) => s.decisions);
  const reviewReadiness = useReviewStore((s) => s.readiness);
  const reviewReadinessKnown = useReviewStore((s) => s.readinessKnown);
  const reviewBulkAccepted = useReviewStore((s) => s.bulkAccepted);
  const reviewBulkAck = useReviewStore((s) => s.bulkAck);
  const reviewDecisionFingerprint = useReviewStore((s) => s.decisionFingerprint);
  const reviewBulkAckFingerprint = useReviewStore((s) => s.bulkAckFingerprint);
  const reviewForceMerge = useReviewStore((s) => s.forceMerge);
  const reviewCommentsByFile = useReviewStore((s) => s.commentsByFile);
  const reviewApplying = useReviewStore((s) => s.applying);
  const reviewBulkAccepting = useReviewStore((s) => s.bulkAccepting);
  const reviewPendingHunkKeys = useReviewStore((s) => s.pendingHunkKeys);
  const reviewDeliveryState = useReviewStore((s) => s.delivery);
  const reviewLoadStatus = useReviewStore((s) => s.loadStatus);
  const reviewLoading = useReviewStore((s) => s.loading);
  const reviewLastMergeResult = useReviewStore((s) => s.lastMergeResult);
  const reviewError = useReviewStore((s) => s.error);
  const reviewPrepare = useReviewStore((s) => s.prepare);
  const reviewLoad = useReviewStore((s) => s.loadReview);
  const reviewSetHunkDecision = useReviewStore((s) => s.setHunkDecision);
  const reviewAcceptAllPending = useReviewStore((s) => s.acceptAllPending);
  const reviewSetBulkAck = useReviewStore((s) => s.setBulkAck);
  const reviewSetForceMerge = useReviewStore((s) => s.setForceMerge);
  const reviewAddComment = useReviewStore((s) => s.addComment);
  const reviewOpenMergeDialog = useReviewStore((s) => s.openMergeDialog);
  const reviewOpenDropDialog = useReviewStore((s) => s.openDropDialog);

  const isPlanReviewMode =
    hasActivePlan &&
    activePlanId !== null &&
    activeDiffScope === 'all_plan' &&
    activeSubtaskId === null;
  const reviewBindsActivePlan =
    activePlanId !== null &&
    reviewPlanId === activePlanId &&
    reviewWorkspaceId === workspace?.id &&
    reviewChannelId !== null &&
    reviewChannelId === channelId;
  const reviewDataReady =
    reviewBindsActivePlan &&
    reviewLoadStatus === 'loaded' &&
    !reviewLoading &&
    activePlanDetail !== undefined;
  const reviewDataFailed =
    reviewBindsActivePlan && reviewLoadStatus === 'error' && !reviewLoading;
  const reviewDataLoading =
    isPlanReviewMode &&
    (!reviewBindsActivePlan || reviewLoading || reviewLoadStatus === 'loading' || reviewLoadStatus === 'idle') &&
    !reviewDataFailed;

  useEffect(() => {
    if (!isPlanReviewMode || activePlanId === null || workspace === null) {
      return;
    }
    if (
      reviewPlanId !== activePlanId ||
      reviewWorkspaceId !== workspace.id ||
      reviewChannelId !== channelId
    ) {
      void reviewPrepare(activePlanId, workspace.id, channelId);
    }
  }, [
    isPlanReviewMode,
    activePlanId,
    workspace,
    channelId,
    reviewPlanId,
    reviewWorkspaceId,
    reviewChannelId,
    reviewPrepare,
  ]);

  const needsPlanDetail = hasActivePlan && activePlanDetail === undefined && activePlanId !== null;
  useEffect(() => {
    if (!needsPlanDetail || activePlanId === null) return;
    void loadPlanDetail(activePlanId).catch(() => {});
  }, [needsPlanDetail, activePlanId, loadPlanDetail]);

  const files = scopedDiff?.files ?? [];
  const totalDiffLines = useMemo(
    () => files.reduce((sum, f) => sum + f.hunks.reduce((hs, h) => hs + h.lines.length, 0), 0),
    [files],
  );
  const activeReviewDecisions =
    isPlanReviewMode && reviewBindsActivePlan ? reviewDecisions : {};
  const planReviewTotals = useMemo(
    () => (isPlanReviewMode ? computeReviewTotals(files, activeReviewDecisions) : null),
    [isPlanReviewMode, files, activeReviewDecisions],
  );
  const rawTotalAdd = scopedDiff?.totalAdditions ?? 0;
  const rawTotalDel = scopedDiff?.totalDeletions ?? 0;
  const totalAdd = planReviewTotals !== null ? planReviewTotals.add : rawTotalAdd;
  const totalDel = planReviewTotals !== null ? planReviewTotals.del : rawTotalDel;
  const totalsBasis =
    isPlanReviewMode && planReviewTotals !== null
      ? planReviewTotals.rejected > 0
        ? 'review-excluding-rejected'
        : 'review'
      : 'raw';
  const effectiveTargetPath = scopedDiff?.targetPath ?? workspace?.repoPath ?? null;
  const normalizedFocusedPath =
    focusedDiffFilePath !== null ? normalizePath(focusedDiffFilePath) : null;

  const trimmedFileFilter = diffFileFilter.trim().toLowerCase();
  const visibleFiles = useMemo(() => {
    if (trimmedFileFilter.length === 0) {
      return files;
    }
    return files.filter((f) => f.filePath.toLowerCase().includes(trimmedFileFilter));
  }, [files, trimmedFileFilter]);

  useEffect(() => {
    if (activeTab?.kind === 'file' || normalizedFocusedPath === null) {
      return;
    }
    const targetEl = diffFileRefs.current.get(normalizedFocusedPath);
    if (targetEl !== undefined && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeTab?.kind, normalizedFocusedPath, visibleFiles]);

  const isReadOnlyDiffScope =
    activeSubtaskId !== null ||
    activeSnapshotId !== null ||
    (hasActivePlan && activeDiffScope === 'all_plan');
  const canWriteWorkspaceDiff =
    workspace !== null &&
    workspace.kind !== 'virtual' &&
    activeSnapshotId === null &&
    activeSubtaskId === null &&
    !hasActivePlan;

  const activePlan = activePlanDetail?.plan ?? activePlanProp ?? null;
  const planReviewReadOnly =
    activePlan?.status !== 'ready_to_merge' ||
    !isValidScopedDiffPayload(scopedDiff) ||
    files.length === 0;
  const planDelivery =
    activePlan?.status === 'merged'
      ? 'merged'
      : activePlan?.status === 'cancelled'
        ? 'dropped'
        : reviewBindsActivePlan
          ? reviewDeliveryState
          : 'pending';
  const isCompactPlanSidebar = isCompactSidebar && isPlanReviewMode;
  const verifyFailedCount = useMemo(
    () =>
      activePlanDetail !== undefined
        ? countVerifyFailures(activePlanDetail.subtasks, activePlanDetail.runs)
        : 0,
    [activePlanDetail],
  );
  const reviewPendingWriteCount = reviewBindsActivePlan
    ? Object.keys(reviewPendingHunkKeys).length + (reviewBulkAccepting ? 1 : 0)
    : 0;
  const planMergeGate = useMemo(() => {
    if (!isPlanReviewMode || planReviewTotals === null) {
      return null;
    }
    const samePlan = reviewBindsActivePlan;
    return resolveFullMergeGate({
      delivery: planDelivery,
      planStatus: activePlan?.status ?? null,
      readinessKnown: samePlan ? reviewReadinessKnown : false,
      conflictCheckSupported: samePlan ? (reviewReadiness?.conflictCheckSupported ?? false) : false,
      conflictFiles: samePlan ? (reviewReadiness?.conflictFiles ?? []) : [],
      ...(samePlan && reviewReadiness?.mainAhead !== undefined
        ? { mainAhead: reviewReadiness.mainAhead }
        : {}),
      totals: planReviewTotals,
      verifyFailedCount,
      forceMerge: samePlan ? reviewForceMerge : false,
      bulkAccepted: samePlan ? reviewBulkAccepted : false,
      bulkAck: samePlan ? reviewBulkAck : false,
      decisionFingerprint: samePlan ? reviewDecisionFingerprint : null,
      bulkAckFingerprint: samePlan ? reviewBulkAckFingerprint : null,
      truncated: scopedDiff?.truncated === true,
      pendingWriteCount: reviewPendingWriteCount,
      baselineMode: activePlan?.baselineMode ?? null,
      dirtySnapshotCommit: activePlan?.dirtySnapshotCommit ?? null,
      targetBranch: activePlan?.targetBranch ?? null,
    });
  }, [
    isPlanReviewMode,
    planReviewTotals,
    reviewBindsActivePlan,
    planDelivery,
    activePlan?.status,
    activePlan?.baselineMode,
    activePlan?.dirtySnapshotCommit,
    activePlan?.targetBranch,
    reviewReadinessKnown,
    reviewReadiness,
    verifyFailedCount,
    reviewForceMerge,
    reviewBulkAccepted,
    reviewBulkAck,
    reviewDecisionFingerprint,
    reviewBulkAckFingerprint,
    scopedDiff?.truncated,
    reviewPendingWriteCount,
  ]);

  // Empty-tab Quick Open guidance page when user explicitly opens clean workbench
  if (activeTab === null && forceEmptyQuickOpen) {
    return (
      <div className="wb-empty-quick-open">
        <div className="wb-empty-quick-open-inner">
          <div className="wb-empty-quick-open-head">
            <strong>快速打开文件</strong>
            <span className="muted text-xs">输入文件名检索，或展开文件树点击任意文件预览</span>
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
        activeDiffScope={activeDiffScope}
        loadingDiff={loadingDiff}
        diffViewMode={diffViewMode}
        pendingMarkKey={pendingMarkKey}
        readOnlyDiffActions={isReadOnlyDiffScope}
        canWriteWorkspaceDiff={canWriteWorkspaceDiff}
        hasActivePlan={hasActivePlan}
        knownFiles={knownFiles}
        knownTopLevelDirs={knownTopLevelDirs}
        onChangeDiffViewMode={onChangeDiffViewMode}
        onOpenAllChanges={onOpenAllChanges}
        onReturnToPlanReview={onReturnToPlanReview}
        onRevertFile={onRevertFile}
        onUndoFile={onUndoFile}
        onRevertHunk={onRevertHunk}
        onUndoHunk={onUndoHunk}
        onOpenFilePath={onOpenFilePath}
        onNotify={onNotify}
      />
    );
  }

  // Default / 'all_changes' summary tab (compact unified toolbar + real diff blocks for all scopes)
  async function handleOpenWorkspaceEditor(editor: ExternalEditorId): Promise<void> {
    setEditorMenuOpen(false);
    if (!isTauriEnv) {
      onNotify('warning', '无法唤起编辑器', '浏览器模式不支持直接唤起本地编辑器，请在桌面客户端中使用。');
      return;
    }
    if (!effectiveTargetPath) {
      onNotify('warning', '无法唤起编辑器', '当前目录没有可打开的本地路径。');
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

  const subtasks = activePlanDetail?.subtasks ?? [];
  const activeSnapshot =
    activeSnapshotId !== null
      ? (worktreeSnapshots.find((s) => s.id === activeSnapshotId) ?? null)
      : null;

  const scopeRouteText = (() => {
    const targetBranch =
      scopedDiff?.targetBranch ?? activePlan?.targetBranch ?? workspace?.defaultBranch ?? 'main';
    if (activeSubtaskId !== null) {
      return `子任务 · ${activeSubtaskTitle ?? activeSubtaskId} → ${targetBranch}`;
    }
    if (activeSnapshot !== null) {
      const snapName = activeSnapshot.branchName ?? activeSnapshot.id.slice(0, 8);
      return `快照 ${snapName} → ${targetBranch}`;
    }
    if (hasActivePlan && activeDiffScope === 'all_plan') {
      const srcBranch = activePlan?.integrationBranch ?? 'integration';
      return `${srcBranch} → ${targetBranch}`;
    }
    if (typeof activeDiffScope === 'string' && activeDiffScope.startsWith('role:')) {
      const code = activeDiffScope.slice('role:'.length);
      return `${vocab.scopeRolePrefix}${code} → ${targetBranch}`;
    }
    if (isWorktreeChannel) {
      return `worktree → ${targetBranch}`;
    }
    return workspace?.name ?? vocab.paneTitle;
  })();

  const scopeReadOnlyLabel =
    activeDiffScope === 'working_tree'
      ? '所有更改'
      : activeDiffScope === 'last_turn'
        ? '上一轮更改'
        : typeof activeDiffScope === 'string' && activeDiffScope.startsWith('role:')
          ? `${vocab.scopeRolePrefix}${activeDiffScope.slice('role:'.length)}`
          : activeDiffScope;

  const showPlanLoadingPlaceholder =
    hasActivePlan &&
    activeDiffScope === 'all_plan' &&
    activeSubtaskId === null &&
    scopedDiff === undefined &&
    diffError === null &&
    planDiffNotice === null;

  return (
    <div
      className={`wb-all-changes-pane${isCompactPlanSidebar ? ' v6-ev-compact' : ' v6-ev-full'}`}
      data-diff-scope={activeSubtaskId !== null ? 'subtask' : activeSnapshotId !== null ? 'snapshot' : activeDiffScope}
      data-subtask-id={activeSubtaskId ?? undefined}
      data-snapshot-id={activeSnapshotId ?? undefined}
    >
      <div className="wb-review-bar">
        <div className="wb-review-bar__left">
          <span className="wb-review-bar__title" title={`${vocab.paneTitle} · ${scopeRouteText}`}>
            {vocab.paneTitle}
          </span>
          <label className="wb-scope-label muted text-xs" htmlFor="wb-scope-select">
            作用域
          </label>
          <select
            id="wb-scope-select"
            className="select select-compact wb-scope-select"
            aria-label="变更作用域"
            value={activeDiffScope}
            onChange={(ev) => onChangeDiffScope(ev.target.value as DiffScope)}
          >
            {hasActivePlan ? <option value="all_plan">计划总计</option> : null}
            <option value="working_tree">所有更改</option>
            <option value="last_turn">上一轮更改</option>
            {availableRoleCodes.map((code) => {
              const roleName = rosterRoleNamesByCode?.get(code);
              return (
                <option key={code} value={`role:${code}`}>
                  {vocab.scopeRolePrefix}
                  {code}
                  {roleName ? `（${roleName}）` : ''}
                </option>
              );
            })}
          </select>

          {hasActivePlan && subtasks.length > 0 && onSelectSubtaskFilter !== undefined ? (
            <select
              className="select select-compact wb-subtask-select"
              aria-label="按子任务筛选"
              value={activeSubtaskId ?? ''}
              onChange={(ev) => {
                const val = ev.target.value;
                onSelectSubtaskFilter(val.length > 0 ? val : null);
              }}
            >
              <option value="">全部子任务</option>
              {subtasks.map((st) => (
                <option key={st.id} value={st.id}>
                  子任务：{st.title}
                </option>
              ))}
            </select>
          ) : null}

          {!hasActivePlan && worktreeSnapshots.length > 0 && onSelectSnapshot !== undefined ? (
            <select
              className="select select-compact wb-snapshot-select"
              aria-label="查看工作树快照"
              value={activeSnapshotId ?? ''}
              onChange={(ev) => {
                const val = ev.target.value;
                onSelectSnapshot(val.length > 0 ? val : null);
              }}
            >
              <option value="">当前工作区</option>
              {worktreeSnapshots.map((snap) => (
                <option key={snap.id} value={snap.id}>
                  快照：{snap.branchName ?? snap.id.slice(0, 8)}
                </option>
              ))}
            </select>
          ) : null}

          <span className="wb-review-bar__route mono" title={scopeRouteText}>
            {scopeRouteText}
          </span>

          {diffError !== null && scopedDiff === undefined ? (
            <span className="text-danger mono text-xs">加载异常</span>
          ) : loadingDiff && scopedDiff === undefined ? (
            <span className="muted mono text-xs">加载中…</span>
          ) : (
            <span
              id="review-totals"
              className="wb-review-bar__stat mono"
              data-totals-basis={totalsBasis}
              title={
                isPlanReviewMode && planReviewTotals !== null
                  ? planReviewTotals.rejected > 0
                    ? `当前审阅口径（已排除 ${planReviewTotals.rejected} 处拒绝）；原始总量 +${rawTotalAdd} -${rawTotalDel}`
                    : `当前审阅口径（${planReviewTotals.accepted} 接受 · ${planReviewTotals.pending} 未看）`
                  : `${scopeRouteText}（+${totalAdd} -${totalDel}）`
              }
              aria-label={`共 ${files.length} 个改动文件`}
            >
              <span>{files.length} 个改动文件</span>
              <span className="diff-stat-add">+{totalAdd}</span>
              <span className="diff-stat-del">-{totalDel}</span>
            </span>
          )}
          {isPlanReviewMode && planReviewTotals !== null ? (
            <span id="review-decision-counts" className="muted mono text-xs nowrap">
              {planReviewTotals.accepted} 接受 · {planReviewTotals.rejected} 拒绝 · {planReviewTotals.pending} 未看
            </span>
          ) : null}
        </div>

        <div className="wb-review-bar__right" style={{ position: 'relative' }}>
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

          {workspace !== null && workspace.kind !== 'virtual' && isTauriEnv ? (
            <Popover
              open={editorMenuOpen}
              align="end"
              side="bottom"
              width={230}
              onOpenChange={setEditorMenuOpen}
              trigger={
                <Button
                  size="sm"
                  variant="ghost"
                  aria-haspopup="menu"
                  aria-expanded={editorMenuOpen}
                  aria-label="在外部编辑器中打开"
                  title="在外部编辑器中打开（非全宽审阅）"
                  onClick={() => setEditorMenuOpen((v) => !v)}
                >
                  <ExternalLink size={14} strokeWidth={1.5} />
                  <span>打开</span>
                  <ChevronDown size={14} strokeWidth={1.5} />
                </Button>
              }
            >
              <div className="wb-dropdown-menu" role="menu" aria-label="选择本地编辑器">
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
            </Popover>
          ) : null}

          {!isPlanReviewMode && !hasActivePlan && isWorktreeChannel && activeSnapshotId === null ? (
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

      <div className="v6-ev-filter-bar">
        <div className="wb-diff-filter-box v6-ev-filter-box">
          <Search size={14} strokeWidth={1.6} className="muted shrink-0" aria-hidden="true" />
          <input
            type="text"
            className="wb-diff-filter-input"
            aria-label="筛选变更文件"
            placeholder="筛选文件…"
            value={diffFileFilter}
            onChange={(ev) => setDiffFileFilter(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.nativeEvent.isComposing || ev.keyCode === 229) {
                return;
              }
              if (ev.key === 'Escape' && diffFileFilter.length > 0) {
                ev.preventDefault();
                ev.stopPropagation();
                setDiffFileFilter('');
              }
            }}
          />
          {diffFileFilter.length > 0 ? (
            <button
              type="button"
              className="wb-icon-btn"
              aria-label="清空文件筛选"
              onClick={() => setDiffFileFilter('')}
            >
              <X size={12} strokeWidth={1.6} />
            </button>
          ) : null}
        </div>
        <span className="v6-ev-head-spacer" />
        {isPlanReviewMode &&
        !isCompactSidebar &&
        !planReviewReadOnly &&
        reviewBindsActivePlan &&
        planReviewTotals !== null ? (
          <button
            type="button"
            id="btn-review-accept-all"
            className="btn btn--ghost btn--sm"
            disabled={
              !reviewDataReady ||
              planReviewTotals.pending === 0 ||
              reviewBulkAccepting ||
              reviewApplying ||
              activeSubtaskId !== null ||
              diffFileFilter.trim().length > 0
            }
            title={
              reviewDataFailed
                ? '审阅数据加载失败，请先重试加载'
                : !reviewDataReady
                  ? '审阅数据加载中，请稍候'
                  : activeSubtaskId !== null || diffFileFilter.trim().length > 0
                    ? '请先返回「计划总计」并清空文件筛选后再批量接受'
                    : planReviewTotals.pending === 0
                      ? '当前没有未审改动'
                      : '批量接受当前计划全部未审改动'
            }
            onClick={() => {
              void reviewAcceptAllPending().catch(() => {});
            }}
          >
            {reviewBulkAccepting ? '批量接受中…' : '接受全部未审改动'}
          </button>
        ) : null}
      </div>

      {activeSubtaskId !== null ? (
        <div
          className="wb-subtask-scope-bar"
          role="region"
          aria-label="当前子任务变更范围"
          data-subtask-diff-id={activeSubtaskId}
        >
          <span className="wb-subtask-scope-bar__label">
            当前范围：子任务「{activeSubtaskTitle ?? activeSubtaskId}」变更
          </span>
          <div className="wb-subtask-scope-bar__actions">
            {diffError !== null ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={onRetryLoadDiff}
              >
                重试加载
              </button>
            ) : null}
            {onSelectSubtaskFilter !== undefined ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => onSelectSubtaskFilter(null)}
              >
                返回计划总计
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {activeSnapshotId !== null ? (
        <div
          className="wb-subtask-scope-bar"
          role="region"
          aria-label="当前快照变更范围"
          data-snapshot-diff-id={activeSnapshotId}
        >
          <span className="wb-subtask-scope-bar__label">
            当前范围：工作树快照「{activeSnapshot?.branchName ?? activeSnapshotId}」（只读差异预览）
          </span>
          <div className="wb-subtask-scope-bar__actions">
            {activeSnapshot !== null && onRequestRestoreSnapshot !== undefined ? (
              <button
                type="button"
                id="btn-open-snapshot-restore"
                className="btn btn--sm btn-danger"
                onClick={() => onRequestRestoreSnapshot(activeSnapshot)}
              >
                <History size={13} strokeWidth={1.6} />
                <span>恢复此快照…</span>
              </button>
            ) : null}
            {onSelectSnapshot !== undefined ? (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => onSelectSnapshot(null)}
              >
                返回当前工作区
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {!isPlanReviewMode &&
      activeSnapshotId === null &&
      activeSubtaskId === null &&
      files.length > 0 ? (
        <div
          className="wb-subtask-scope-bar wb-workspace-scope-notice"
          role="status"
          data-testid="wb-workspace-scope-notice"
        >
          <span className="wb-subtask-scope-bar__label">
            当前显示工作区
            {activeDiffScope === 'working_tree'
              ? '全部未提交更改（不一定由本对话产生）'
              : `「${scopeReadOnlyLabel}」`}
            ；「还原」会直接修改本地磁盘文件，与计划审阅「拒绝」不同。
          </span>
          {onEnterFullReview !== undefined && isCompactSidebar ? (
            <div className="wb-subtask-scope-bar__actions">
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                data-act="workspace-full-review"
                onClick={() => onEnterFullReview()}
              >
                <Expand size={13} strokeWidth={1.6} aria-hidden="true" />
                <span>全宽查看</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {hasActivePlan && !isCompactSidebar && activeDiffScope !== 'all_plan' && activeSubtaskId === null ? (
        <div
          className="wb-subtask-scope-bar wb-scope-readonly-bar"
          role="status"
          aria-label="只读筛选作用域提示"
        >
          <span className="wb-subtask-scope-bar__label">
            当前范围「{scopeReadOnlyLabel}」仅用于只读筛选查看，已退出计划 hunk 审阅写态。
          </span>
          <div className="wb-subtask-scope-bar__actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => onChangeDiffScope('all_plan')}
            >
              返回计划总计
            </button>
          </div>
        </div>
      ) : null}

      {revertUndoToast !== null && revertUndoToast !== undefined ? (
        <div className="wb-revert-toast" role="status">
          <span className="wb-revert-toast__text truncate">
            {revertUndoToast.label}：{revertUndoToast.filePath}
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            data-act="toast-undo-revert"
            disabled={pendingMarkKey !== null}
            onClick={onUndoRevertToast}
          >
            撤销还原
          </button>
          {onDismissRevertToast !== undefined ? (
            <button
              type="button"
              className="wb-icon-btn"
              aria-label="关闭还原提示"
              onClick={onDismissRevertToast}
            >
              <X size={12} strokeWidth={1.6} />
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={`diff-body scroller-xy${activeSubtaskId !== null ? ' wb-subtask-diff-panel' : ''}`}>
        {mergeGateReason !== null && !hasActivePlan ? (
          <div className="merge-gate-reason" role="status">
            不能合入：{mergeGateReason}
          </div>
        ) : null}
        {planDiffNotice !== null ? (
          <div className="status-banner info" role="status">
            <span className="row-sm text-sm">{planDiffNotice}</span>
          </div>
        ) : null}

        {isPlanReviewMode &&
        reviewBindsActivePlan &&
        reviewReadiness !== null &&
        reviewReadiness.conflictCheckSupported &&
        reviewReadiness.conflictFiles.length > 0 ? (
          <div className="form-error" role="alert" id="summary-conflict">
            <AlertTriangle size={14} strokeWidth={1.6} />
            <span>
              与 main 有冲突（{reviewReadiness.conflictFiles.join('、')}）
              {reviewReadiness.mainAhead > 0 ? `，main 已前进 ${reviewReadiness.mainAhead} 个提交` : ''}
            </span>
          </div>
        ) : null}

        {isPlanReviewMode && reviewDataLoading ? (
          <div className="status-banner info" role="status" data-testid="review-loading-banner">
            <span className="row-sm text-sm">正在加载审阅数据…</span>
          </div>
        ) : null}

        {isPlanReviewMode && reviewBindsActivePlan && reviewError !== null ? (
          <div className="form-error row-between" role="alert" data-testid="review-error-banner">
            <span className="row-sm min-w-0">
              <AlertTriangle size={14} strokeWidth={1.5} />
              <span>审阅数据加载失败：{reviewError}</span>
            </span>
            <Button size="sm" variant="ghost" data-act="review-retry-load" onClick={() => void reviewLoad()}>
              <RotateCcw size={14} strokeWidth={1.5} />
              <span>重试加载审阅数据</span>
            </Button>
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

        {showPlanLoadingPlaceholder ? (
          <div className="diff-empty-state" role="status">
            {loadingDiff ? '正在加载计划变更…' : '正在准备计划摘要…'}
          </div>
        ) : loadingDiff && scopedDiff === undefined && diffError === null ? (
          <div className="diff-empty-state" role="status">
            {activeSubtaskId !== null
              ? `正在加载子任务「${activeSubtaskTitle ?? activeSubtaskId}」的变更…`
              : '正在加载代码变更…'}
          </div>
        ) : files.length === 0 ? (
          diffError !== null ? null : (
            <div className="diff-empty-state">
              {planDiffNotice ??
                (activeSubtaskId !== null
                  ? `这里会显示子任务「${activeSubtaskTitle ?? activeSubtaskId}」产生的文件改动；当前还没有检测到差异，可返回计划总计或查看任务详情。`
                  : hasActivePlan
                    ? '这里会列出这个计划触碰的每个文件；计划还没有产生文件改动。'
                    : '这个线程还没有计划，也没有改动。')}
            </div>
          )
        ) : visibleFiles.length === 0 ? (
          <div className="diff-empty-state">
            <span>没有匹配「{diffFileFilter.trim()}」的改动文件；换个路径关键词，或清空筛选查看全部。</span>
            <Button size="sm" variant="ghost" onClick={() => setDiffFileFilter('')}>
              清空筛选
            </Button>
          </div>
        ) : (
          <div className={isCompactSidebar ? 'v6-ev-compact-list' : 'v6-ev-full-grid'}>
            {!isCompactSidebar && visibleFiles.length > 0 ? (
              <nav className="v6-ev-outline" aria-label="变更文件目录">
                {visibleFiles.map((entry) => {
                  const normPath = normalizePath(entry.filePath);
                  const basename = entry.filePath.split('/').pop() ?? entry.filePath;
                  let fileStatusLabel = '未看';
                  let chipMod = '';
                  if (isPlanReviewMode && entry.hunks.length > 0) {
                    const states: Array<'accepted' | 'rejected' | 'pending'> = entry.hunks.map(
                      (h) =>
                        (activeReviewDecisions[h.hunkKey] as 'accepted' | 'rejected' | undefined) ??
                        'pending',
                    );
                    if (states.every((s) => s === 'accepted')) {
                      fileStatusLabel = '接受';
                      chipMod = ' chip--add';
                    } else if (states.every((s) => s === 'rejected')) {
                      fileStatusLabel = '拒绝';
                      chipMod = ' chip--del';
                    } else if (states.some((s) => s !== 'pending')) {
                      fileStatusLabel = '部分';
                    }
                  }
                  return (
                    <button
                      key={entry.filePath}
                      type="button"
                      data-act="jump-file"
                      data-outline-path={entry.filePath}
                      className={`v6-outline-item${normalizedFocusedPath === normPath ? ' is-focused' : ''}`}
                      title={entry.filePath}
                      onClick={() => {
                        onFocusOutlineFile?.(entry.filePath);
                        const target = diffFileRefs.current.get(normPath);
                        target?.scrollIntoView?.({ block: 'start', behavior: getScrollBehavior() });
                      }}
                    >
                      <FileText size={13} strokeWidth={1.6} className="shrink-0 muted" aria-hidden="true" />
                      <span className="truncate">{basename}</span>
                      {isPlanReviewMode ? (
                        <span className={`chip${chipMod}`}>{fileStatusLabel}</span>
                      ) : null}
                    </button>
                  );
                })}
              </nav>
            ) : null}

            <div className="v6-ev-files-col">
              {visibleFiles.map((entry) => {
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
                    totalDiffLines={totalDiffLines}
                    readOnlyActions={isReadOnlyDiffScope}
                    canWriteWorkspaceDiff={canWriteWorkspaceDiff}
                    compactSummaryOnly={isCompactSidebar && isPlanReviewMode}
                    compactPlanFileState={
                      isCompactSidebar && isPlanReviewMode
                        ? fileDecisionState(entry, activeReviewDecisions)
                        : undefined
                    }
                    planReview={
                      isPlanReviewMode && !isCompactSidebar
                        ? {
                            decisions: activeReviewDecisions,
                            readOnly: planReviewReadOnly,
                            canComment: channelId !== null,
                            pendingHunkKeys: reviewBindsActivePlan ? reviewPendingHunkKeys : {},
                            comments: reviewBindsActivePlan
                              ? (reviewCommentsByFile[entry.filePath] ?? [])
                              : [],
                            onHunkDecision: (hunkKey, decision) => {
                              void reviewSetHunkDecision(hunkKey, decision).catch(() => {});
                            },
                            onAddComment: (text) => reviewAddComment(entry.filePath, text),
                          }
                        : undefined
                    }
                    onOpenFile={
                      isCompactPlanSidebar && onEnterFullReview !== undefined
                        ? (fp) => onEnterFullReview(fp)
                        : onOpenDiffFile
                    }
                    blockRef={(el) => {
                      if (el !== null) {
                        diffFileRefs.current.set(normPath, el);
                      } else {
                        diffFileRefs.current.delete(normPath);
                      }
                    }}
                    onRevertFile={onRevertFile}
                    onUndoFile={onUndoFile}
                    onRevertHunk={onRevertHunk}
                    onUndoHunk={onUndoHunk}
                  />
                );
              })}

              {isCompactPlanSidebar && onEnterFullReview !== undefined && visibleFiles.length > 0 ? (
                <div className="v6-compact-review-cta">
                  {planDelivery === 'merged' ? (
                    <>
                      <p className="v6-compact-review-note">
                        这次交付已合入 {activePlan?.targetBranch ?? 'main'}，不再需要审阅。
                      </p>
                      <button
                        type="button"
                        className="btn v6-ev-full-review-btn"
                        onClick={() => onEnterFullReview()}
                      >
                        <Expand size={14} strokeWidth={1.7} aria-hidden="true" />
                        <span>查看审阅快照</span>
                      </button>
                    </>
                  ) : planDelivery === 'dropped' ? (
                    <>
                      <p className="v6-compact-review-note">
                        这次交付已放弃，不再需要审阅。
                      </p>
                      <button
                        type="button"
                        className="btn v6-ev-full-review-btn"
                        onClick={() => onEnterFullReview()}
                      >
                        <Expand size={14} strokeWidth={1.7} aria-hidden="true" />
                        <span>查看审阅快照</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <p className="v6-compact-review-note">
                        侧栏只做摘要与跳转。逐 hunk 决定必须在「全宽审阅」里做（代码行不折行）。
                      </p>
                      <button
                        type="button"
                        className="btn btn--verify v6-ev-full-review-btn"
                        onClick={() => onEnterFullReview()}
                      >
                        <Expand size={14} strokeWidth={1.7} aria-hidden="true" />
                        <span>全宽审阅</span>
                      </button>
                    </>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </div>

      {isPlanReviewMode && !isCompactSidebar && planMergeGate !== null ? (
        <div className="wb-plan-review-foot" role="region" aria-label="计划审阅与交付动作">
          {planDelivery === 'merged' ? (() => {
            const receipt = activePlanId !== null ? planReceipts[activePlanId] : undefined;
            const mergeInfo =
              receipt !== undefined && receipt.kind === 'merged'
                ? receipt
                : reviewBindsActivePlan && reviewLastMergeResult !== null
                  ? reviewLastMergeResult
                  : null;
            const targetLabel = receipt?.targetBranch ?? activePlan?.targetBranch ?? 'main';
            const isFolder = targetLabel === 'local';
            return (
              <div className="review-foot-note muted">
                {isFolder
                  ? '已完成本地目录交付。'
                  : <>已合入 {targetLabel}（1 个 merge commit{mergeInfo && mergeInfo.skippedHunkCount > 0 ? ` · 跳过 ${mergeInfo.skippedHunkCount} 个被拒 hunk` : ''}）。要撤销只能整批 <span className="mono">git revert -m 1</span>，不能单独撤掉某个子任务。</>}
                {mergeInfo?.retainedIntegrationWorktreePath
                  ? '被拒 hunk 仍留在集成工作树。'
                  : ''}
              </div>
            );
          })() : planDelivery === 'dropped' ? (() => {
            const receipt = activePlanId !== null ? planReceipts[activePlanId] : undefined;
            const targetLabel = receipt?.targetBranch ?? activePlan?.targetBranch ?? 'main';
            const isPreApproval =
              receipt?.kind === 'cancelled_pre_approval' ||
              (activePlan?.approvedAt === null &&
                activePlan?.integrationBranch === null &&
                activePlan?.integrationWorktreePath === null &&
                worktreeCleanedByPlanId[activePlan?.id ?? ''] === undefined);
            const cleanedConfirmed =
              (receipt?.cleanedWorktreePaths?.length ?? 0) > 0 ||
              receipt?.worktreeCleanedAt != null ||
              (activePlanId !== null && worktreeCleanedByPlanId[activePlanId] !== undefined) ||
              activePlanDetail?.integrationWorktree?.status === 'cleaned';
            return (
              <div className="review-foot-note muted">
                {isPreApproval
                  ? `该计划在批准前已取消，未创建工作树，${targetLabel === 'local' ? '本地目录' : targetLabel} 未被改动。`
                  : cleanedConfirmed
                    ? `这次交付已放弃，工作树已回收，${targetLabel === 'local' ? '本地目录' : targetLabel} 未被改动。`
                    : `这次交付已放弃，工作树清理状态未知或尚未清理，${targetLabel === 'local' ? '本地目录' : targetLabel} 未被改动。`}
              </div>
            );
          })() : (
            <>
              <div className="review-foot-row">
                <button
                  type="button"
                  id="btn-review-merge"
                  className={`btn btn-sm${planMergeGate.canMerge ? ' btn--verify' : ''}`}
                  disabled={!planMergeGate.canMerge || reviewApplying}
                  title={planMergeGate.canMerge ? undefined : (planMergeGate.reason ?? undefined)}
                  onClick={reviewOpenMergeDialog}
                >
                  合入 {activePlan?.targetBranch ?? 'main'}…
                </button>
                <span id="review-gate-why" className="gate-why">
                  {planMergeGate.canMerge ? '' : `不能合入：${planMergeGate.reason}`}
                </span>
                <span className="review-head-spacer" />
                {activePlan?.status === 'ready_to_merge' ? (
                  <button
                    type="button"
                    id="btn-review-drop"
                    className="btn btn-sm btn-danger"
                    disabled={reviewApplying || !reviewDataReady}
                    title={
                      reviewDataFailed
                        ? `审阅数据加载失败，请先重试加载后再操作（${reviewError ?? '未知错误'}）`
                        : !reviewDataReady
                          ? '审阅数据加载中，就绪后可操作'
                          : undefined
                    }
                    onClick={reviewOpenDropDialog}
                  >
                    放弃这次交付
                  </button>
                ) : null}
              </div>
              {verifyFailedCount > 0 ? (
                <label className="review-check muted">
                  <input
                    id="review-override-verify"
                    type="checkbox"
                    checked={reviewBindsActivePlan ? reviewForceMerge : false}
                    onChange={(ev) => reviewSetForceMerge(ev.target.checked)}
                  />
                  我知道有 {verifyFailedCount} 个子任务验证失败，仍要合入
                </label>
              ) : null}
              {reviewBindsActivePlan && reviewBulkAccepted ? (
                <label
                  className="review-check muted"
                  title={
                    reviewPendingWriteCount > 0
                      ? '审阅决定正在保存，请等待保存完成后再确认'
                      : undefined
                  }
                >
                  <input
                    id="review-bulk-ack"
                    type="checkbox"
                    disabled={reviewPendingWriteCount > 0 || reviewApplying}
                    checked={isBulkAckSatisfied({
                      bulkAccepted: reviewBulkAccepted,
                      bulkAck: reviewBulkAck,
                      decisionFingerprint: reviewDecisionFingerprint,
                      bulkAckFingerprint: reviewBulkAckFingerprint,
                    })}
                    onChange={(ev) => reviewSetBulkAck(ev.target.checked)}
                  />
                  有 hunk 是批量接受的，我没有逐个看过
                </label>
              ) : null}
              <div className="review-foot-note muted">
                合入 = 在 {activePlan?.targetBranch ?? 'main'} 上生成 1 个 merge commit（保留子任务 commit）。
                <b>合入前</b>：按 hunk 接受/拒绝，只合入接受的部分；被拒绝的 hunk 仍留在工作树（不丢弃），下一轮可再处理。
                <b>合入后</b>：只能整批 <span className="mono">git revert -m 1</span>，不能单独撤掉某个子任务。
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
