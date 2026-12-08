import {
  AlertTriangle,
  Check,
  ChevronDown,
  ExternalLink,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import {
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ApiClientError } from '../../lib/api-client.js';
import {
  type ExternalEditorId,
  isTauriDesktop,
  openExternalEditor,
} from '../../lib/desktop-bridge.js';
import { getVocab } from '../../lib/vocab.js';
import { makeScopedDiffKey, useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { Button } from '../ui/index.js';
import { DiffFileBlock } from './DiffFileBlock.js';

export interface DiffReviewPaneProps {
  readonly className?: string;
}

function normalizeDiffPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function DiffReviewPane({ className }: DiffReviewPaneProps): ReactElement {
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const diffPaneWidth = useAppStore((s) => s.diffPaneWidth);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const diffViewMode = useAppStore((s) => s.diffViewMode);

  const setDiffPaneWidth = useAppStore((s) => s.setDiffPaneWidth);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setDiffViewMode = useAppStore((s) => s.setDiffViewMode);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);
  const revertDiff = useAppStore((s) => s.revertDiff);
  const undoDiff = useAppStore((s) => s.undoDiff);
  const applyWorkspace = useAppStore((s) => s.applyWorkspace);
  const discardChannelWorktree = useAppStore((s) => s.discardChannelWorktree);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);

  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [pendingMarkKey, setPendingMarkKey] = useState<string | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);

  const [dragging, setDragging] = useState(false);
  const [hasCustomWidth, setHasCustomWidth] = useState(false);
  const diffFileRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );
  const vocab = useMemo(() => getVocab(selectedWorkspace), [selectedWorkspace]);

  const activeChannel = useMemo(() => {
    if (selectedWorkspaceId === null || selectedChannelId === null) {
      return null;
    }
    return (channelsByWorkspace[selectedWorkspaceId] ?? []).find((c) => c.id === selectedChannelId) ?? null;
  }, [channelsByWorkspace, selectedWorkspaceId, selectedChannelId]);

  const workspacePlans =
    selectedWorkspaceId !== null ? (plansByWorkspace[selectedWorkspaceId] ?? []) : [];
  const channelOwnedPlan =
    activeChannel !== null && activeChannel.type === 'planner'
      ? (workspacePlans.find((p) => p.plannerChannelId === activeChannel.id) ?? null)
      : null;
  const effectivePlanId =
    activeChannel !== null && activeChannel.type === 'planner'
      ? (activeChannel.activePlanId ?? channelOwnedPlan?.id ?? null)
      : null;
  const activeDetail = effectivePlanId !== null ? planDetailsById[effectivePlanId] : undefined;
  const activePlan =
    effectivePlanId !== null
      ? (activeDetail?.plan ??
        workspacePlans.find((p) => p.id === effectivePlanId) ??
        channelOwnedPlan)
      : null;

  const scopedDiff =
    selectedWorkspaceId !== null
      ? scopedDiffsByKey[makeScopedDiffKey(selectedWorkspaceId, 'working_tree', selectedChannelId ?? '')]
      : undefined;

  useEffect(() => {
    if (
      diffPaneCollapsed ||
      selectedWorkspaceId === null ||
      selectedWorkspace?.kind === 'virtual'
    ) {
      return;
    }
    let cancelled = false;
    setDiffError(null);
    setLoadingDiff(true);
    void loadWorkspaceDiff(selectedWorkspaceId, {
      scope: 'working_tree',
      ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
    })
      .catch((err) => {
        if (!cancelled) {
          setDiffError(err instanceof Error ? err.message : '无法加载实时代码变更。');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingDiff(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    diffPaneCollapsed,
    selectedWorkspaceId,
    selectedWorkspace?.kind,
    selectedChannelId,
    loadWorkspaceDiff,
  ]);

  const normalizedFocusedPath =
    focusedDiffFilePath !== null ? normalizeDiffPath(focusedDiffFilePath) : null;

  useEffect(() => {
    if (diffPaneCollapsed || normalizedFocusedPath === null) {
      return;
    }
    const targetEl = diffFileRefs.current.get(normalizedFocusedPath);
    if (targetEl !== undefined && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ block: 'nearest' });
    }
  }, [diffPaneCollapsed, normalizedFocusedPath, scopedDiff?.files]);

  const totalAdd = scopedDiff?.totalAdditions ?? 0;
  const totalDel = scopedDiff?.totalDeletions ?? 0;
  const effectiveTargetPath = scopedDiff?.targetPath ?? selectedWorkspace?.repoPath ?? null;
  const isTauriEnv = isTauriDesktop();

  const isWorktreeChannel = useMemo(() => {
    if (selectedWorkspace?.kind !== 'git') {
      return false;
    }
    if (activeChannel?.isolationMode === 'worktree') {
      return true;
    }
    if (
      activePlan !== null &&
      activePlan.integrationWorktreePath !== null &&
      activePlan.status !== 'merged' &&
      activePlan.status !== 'cancelled'
    ) {
      return true;
    }
    return false;
  }, [selectedWorkspace?.kind, activeChannel?.isolationMode, activePlan]);

  const files = scopedDiff?.files ?? [];

  const canMergeWorktree =
    isWorktreeChannel &&
    !applying &&
    !discarding &&
    !mutatingPlan &&
    files.length > 0;

  const canDiscardWorktree =
    isWorktreeChannel &&
    activeChannel !== null &&
    !applying &&
    !discarding &&
    !mutatingPlan &&
    files.length > 0;

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    setDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!dragging || typeof globalThis.window === 'undefined') {
      return;
    }
    const nextWidth = globalThis.window.innerWidth - event.clientX;
    setHasCustomWidth(true);
    setDiffPaneWidth(nextWidth);
  }

  function handlePointerUp(): void {
    setDragging(false);
  }

  async function handleOpenEditor(editor: ExternalEditorId): Promise<void> {
    if (!isTauriEnv) {
      const msg = '浏览器模式不支持直接唤起本地编辑器，请在桌面客户端中使用。';
      setEditorNotice(msg);
      pushNotification('warning', '无法唤起编辑器', msg);
      return;
    }
    if (!effectiveTargetPath) {
      const msg = '当前目录暂无可打开的本地路径。';
      setEditorNotice(msg);
      pushNotification('warning', '无法唤起编辑器', msg);
      return;
    }
    setEditorMenuOpen(false);
    setEditorNotice(null);
    try {
      await openExternalEditor(editor, effectiveTargetPath);
      pushNotification('info', '已唤起外部编辑器', `正在用 ${editor} 打开 ${effectiveTargetPath}`);
    } catch (err) {
      pushNotification(
        'warning',
        '唤起编辑器失败',
        err instanceof Error ? err.message : '请确认对应编辑器已安装并在 PATH 中。',
      );
    }
  }

  async function handleMergeWorktree(): Promise<void> {
    if (selectedWorkspaceId === null || applying || discarding) {
      return;
    }
    setApplying(true);
    setDiffError(null);
    try {
      const res = await applyWorkspace(selectedWorkspaceId, {
        mode: 'merge_commit',
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        cleanupWorktrees: true,
      });
      pushNotification(
        'success',
        vocab.applyDone,
        res.mergedCommit
          ? `提交 ${res.mergedCommit.slice(0, 7)} 已合入 ${res.targetBranch ?? 'main'}`
          : '已合入主分支。',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '合入主分支失败。';
      setDiffError(msg);
      pushNotification('error', '合入主分支失败', msg);
    } finally {
      setApplying(false);
    }
  }

  async function handleDiscardWorktree(): Promise<void> {
    if (activeChannel === null || discarding || applying) {
      return;
    }
    setDiscarding(true);
    setDiffError(null);
    try {
      await discardChannelWorktree(activeChannel.id);
      pushNotification('info', '已丢弃变更', '工作树修改已重置为初始基线。');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '丢弃工作树变更失败。';
      setDiffError(msg);
      pushNotification('error', '丢弃变更失败', msg);
    } finally {
      setDiscarding(false);
    }
  }

  function handleRetryLoadDiff(): void {
    if (selectedWorkspaceId === null || selectedWorkspace?.kind === 'virtual' || loadingDiff) {
      return;
    }
    setDiffError(null);
    setLoadingDiff(true);
    void loadWorkspaceDiff(selectedWorkspaceId, {
      scope: 'working_tree',
      ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
    })
      .catch((err) => {
        setDiffError(err instanceof Error ? err.message : '无法加载实时代码变更。');
      })
      .finally(() => {
        setLoadingDiff(false);
      });
  }

  async function handleRevert(filePath: string): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    const key = `${filePath}:__file__`;
    const targetEntry = files.find((f) => f.filePath === filePath);
    const rawExpectedSha = (targetEntry as { readonly diskSha256?: string | null } | undefined)
      ?.diskSha256;
    const expectedSha =
      typeof rawExpectedSha === 'string' && rawExpectedSha.length > 0
        ? rawExpectedSha
        : undefined;

    setPendingMarkKey(key);
    setDiffError(null);
    try {
      const revertReq: Parameters<typeof revertDiff>[1] & { readonly expectedSha?: string } = {
        diffScope: 'working_tree',
        filePath,
        hunkKey: '__file__',
        ...(expectedSha !== undefined ? { expectedSha } : {}),
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
      };
      await revertDiff(selectedWorkspaceId, revertReq);
      pushNotification('info', `已${vocab.revertLabel}`, filePath);
    } catch (err) {
      const isRevertConflict =
        err instanceof ApiClientError && (err.code === 'REVERT_CONFLICT' || err.status === 409);
      if (isRevertConflict) {
        const conflictMsg =
          err.message && err.message.trim().length > 0
            ? `文件已在外部修改，${vocab.revertLabel}冲突（已刷新最新差异）：${err.message}`
            : `文件已在外部修改，${vocab.revertLabel}冲突（已刷新最新差异）。`;
        setDiffError(conflictMsg);
        pushNotification('error', `${vocab.revertLabel}冲突`, conflictMsg);
        void loadWorkspaceDiff(selectedWorkspaceId, {
          scope: 'working_tree',
          ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        }).catch(() => {});
      } else {
        const msg = err instanceof Error ? err.message : `${vocab.revertLabel}失败。`;
        setDiffError(msg);
        pushNotification('error', `${vocab.revertLabel}失败`, msg);
      }
    } finally {
      setPendingMarkKey(null);
    }
  }

  async function handleUndo(filePath: string): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    const key = `${filePath}:__file__`;
    setPendingMarkKey(key);
    setDiffError(null);
    try {
      await undoDiff(selectedWorkspaceId, {
        diffScope: 'working_tree',
        filePath,
        hunkKey: '__file__',
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
      });
      pushNotification('info', '已撤销还原', filePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '撤销还原失败。';
      setDiffError(msg);
      pushNotification('error', '撤销失败', msg);
    } finally {
      setPendingMarkKey(null);
    }
  }

  return (
    <>
      <div
        id="pane-resizer"
        className={`pane-resizer${diffPaneCollapsed ? ' is-hidden' : ''}${dragging ? ' is-dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整代码变更面板宽度"
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      />

      <aside
        id="diff-pane"
        className={`diff-pane right-workbench${diffPaneCollapsed ? ' is-collapsed' : ''}${className ? ` ${className}` : ''}`}
        style={
          hasCustomWidth
            ? ({
                width: `${diffPaneWidth}px`,
                '--diff-pane-w': `${diffPaneWidth}px`,
              } as Record<string, string>)
            : undefined
        }
        aria-label="右侧代码变更面板"
      >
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
            {selectedWorkspace !== null && selectedWorkspace.kind !== 'virtual' && isTauriEnv ? (
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={editorMenuOpen}
                onClick={() => {
                  setEditorMenuOpen((v) => !v);
                  setEditorNotice(null);
                }}
              >
                <ExternalLink size={14} strokeWidth={1.5} />
                <span>打开</span>
                <ChevronDown size={14} strokeWidth={1.5} />
              </Button>
            ) : null}

            {editorMenuOpen ? (
              <div
                className="studio-popover"
                style={{ position: 'absolute', top: '36px', right: '72px', zIndex: 45 }}
                role="menu"
                aria-label="选择本地编辑器"
              >
                <div className="pop-section-title">在本地编辑器中打开</div>
                {editorNotice !== null ? (
                  <div className="text-xs text-danger" style={{ padding: '2px 8px 6px' }}>
                    {editorNotice}
                  </div>
                ) : null}
                {(
                  [
                    { id: 'agy', label: 'Google Antigravity 2.0' },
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
                      void handleOpenEditor(ed.id);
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
                  loading={applying || mutatingPlan}
                  onClick={() => {
                    void handleMergeWorktree();
                  }}
                >
                  <Check size={14} strokeWidth={1.5} />
                  <span>合入主分支</span>
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={!canDiscardWorktree}
                  loading={discarding}
                  onClick={() => {
                    void handleDiscardWorktree();
                  }}
                >
                  <Trash2 size={14} strokeWidth={1.5} />
                  <span>丢弃变更</span>
                </Button>
              </>
            ) : null}

            <Button
              size="sm"
              variant="ghost"
              aria-label="收起代码变更面板"
              title="收起面板"
              onClick={() => setDiffPaneCollapsed(true)}
            >
              <X size={14} strokeWidth={1.5} />
            </Button>
          </div>
        </div>

        <div className="diff-toolbar">
          <span className="text-xs muted">
            {files.length > 0 ? `${files.length} 个改动文件` : '暂无改动文件'}
          </span>

          <div className="segmented" role="group" aria-label="对比视图模式">
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={diffViewMode === 'unified'}
              onClick={() => setDiffViewMode('unified')}
            >
              {vocab.viewUnified}
            </button>
            <button
              type="button"
              className="segmented-btn"
              aria-pressed={diffViewMode === 'split'}
              onClick={() => setDiffViewMode('split')}
            >
              {vocab.viewSplit}
            </button>
          </div>
        </div>

        <div className="diff-body scroller-xy">
          {activeDetail !== undefined && activeDetail.subtasks.length > 0 ? (
            <div className="flat-section">
              <div className="flat-section-head">
                <strong>任务进度</strong>
                <span className="muted mono text-xs">
                  {activeDetail.subtasks.filter((s) => s.status === 'merged').length} /{' '}
                  {activeDetail.subtasks.length}
                </span>
              </div>
              <div className="delegation-list">
                {activeDetail.subtasks.map((sub) => (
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
                      <span className="mono">{sub.status}</span>
                      {sub.status === 'running' ? (
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          title="暂停子任务"
                          onClick={() => {
                            void pauseSubtask(sub.id);
                          }}
                        >
                          <Pause size={14} strokeWidth={1.5} />
                        </button>
                      ) : sub.status === 'paused' ? (
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          title="继续子任务"
                          onClick={() => {
                            void continueSubtask(sub.id);
                          }}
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
              <Button
                size="sm"
                variant="ghost"
                loading={loadingDiff}
                onClick={handleRetryLoadDiff}
              >
                <RotateCcw size={14} strokeWidth={1.5} />
                <span>重试</span>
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

          {focusedDiffFilePath !== null &&
          normalizedFocusedPath !== null &&
          !files.some((entry) => normalizeDiffPath(entry.filePath) === normalizedFocusedPath) ? (
            <div className="status-banner" role="status">
              <span className="row-sm text-sm">
                <span>
                  当前预览只读参考文件：<code className="mono">{focusedDiffFilePath}</code>（当前无改动）
                </span>
              </span>
            </div>
          ) : null}

          {files.length === 0 ? (
            diffError !== null ? null : (
              <div className="diff-empty-state">当前工作区暂无文件变更。</div>
            )
          ) : (
            files.map((entry) => {
              const normPath = normalizeDiffPath(entry.filePath);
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
                  onRevertFile={(filePath) => {
                    void handleRevert(filePath);
                  }}
                  onUndoFile={(filePath) => {
                    void handleUndo(filePath);
                  }}
                />
              );
            })
          )}
        </div>
      </aside>
    </>
  );
}
