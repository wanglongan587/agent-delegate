import type { DiffScope, WorkspaceApplyMode } from '@agent-delegate/shared';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ExternalLink,
  GitPullRequest,
  Pause,
  Play,
  RotateCcw,
} from 'lucide-react';
import {
  type FormEvent,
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
import { Badge, Button, Modal } from '../ui/index.js';
import { type ActiveFileCommentTarget, DiffFileBlock } from './DiffFileBlock.js';

export interface DiffReviewPaneProps {
  readonly className?: string;
}

function normalizeDiffPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function DiffReviewPane({ className }: DiffReviewPaneProps): ReactElement {
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const diffPaneWidth = useAppStore((s) => s.diffPaneWidth);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const activeDiffSnapshotId = useAppStore((s) => s.activeDiffSnapshotId);
  const diffViewMode = useAppStore((s) => s.diffViewMode);

  const setDiffPaneWidth = useAppStore((s) => s.setDiffPaneWidth);
  const setActiveDiffScope = useAppStore((s) => s.setActiveDiffScope);
  const setDiffViewMode = useAppStore((s) => s.setDiffViewMode);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);
  const markDiffDecision = useAppStore((s) => s.markDiffDecision);
  const revertDiff = useAppStore((s) => s.revertDiff);
  const undoDiff = useAppStore((s) => s.undoDiff);
  const applyWorkspace = useAppStore((s) => s.applyWorkspace);
  const addComposerAnchor = useAppStore((s) => s.addComposerAnchor);
  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const setChannelDraft = useChatStore((s) => s.setChannelDraft);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);

  const [editorMenuOpen, setEditorMenuOpen] = useState(false);
  const [applyMenuOpen, setApplyMenuOpen] = useState(false);
  const [commitMessageOpen, setCommitMessageOpen] = useState(false);
  const [commitMessageDraft, setCommitMessageDraft] = useState('');
  const [applying, setApplying] = useState(false);
  const [pendingMarkKey, setPendingMarkKey] = useState<string | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [editorNotice, setEditorNotice] = useState<string | null>(null);
  const [activeComment, setActiveComment] = useState<ActiveFileCommentTarget | null>(null);

  // Create PR Modal state
  const [prModalOpen, setPrModalOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBaseBranch, setPrBaseBranch] = useState('main');
  const [prBody, setPrBody] = useState('');
  const [prRemote, setPrRemote] = useState('origin');
  const [prDraft, setPrDraft] = useState(false);
  const [prSubmitting, setPrSubmitting] = useState(false);
  const [prError, setPrError] = useState<string | null>(null);
  const [prResultUrl, setPrResultUrl] = useState<string | null>(null);
  const [prResultNumber, setPrResultNumber] = useState<number | null>(null);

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
  const effectivePlanId =
    (activeChannel?.type === 'planner' ? activeChannel.activePlanId : null) ??
    selectedPlanId ??
    workspacePlans[0]?.id ??
    null;
  const activeDetail = effectivePlanId !== null ? planDetailsById[effectivePlanId] : undefined;
  const activePlan =
    activeDetail?.plan ??
    (effectivePlanId !== null
      ? (workspacePlans.find((p) => p.id === effectivePlanId) ?? null)
      : null);

  const scopedDiff =
    selectedWorkspaceId !== null
      ? scopedDiffsByKey[makeScopedDiffKey(selectedWorkspaceId, activeDiffScope)]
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
      scope: activeDiffScope,
      ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
      ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
      ...(activeDiffSnapshotId !== null ? { snapshotId: activeDiffSnapshotId } : {}),
    })
      .catch((err) => {
        if (!cancelled) {
          setDiffError(err instanceof Error ? err.message : '无法加载实时增量对比。');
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
    activeDiffScope,
    activeDiffSnapshotId,
    selectedChannelId,
    effectivePlanId,
    loadWorkspaceDiff,
  ]);

  const availableRoleCodes = useMemo(() => {
    const codes = new Set<string>(scopedDiff?.availableRoleCodes ?? []);
    if (activeDetail !== undefined) {
      for (const sub of activeDetail.subtasks) {
        const agent = rosterAgents.find((a) => a.id === sub.assigneeRosterId);
        if (agent?.monogram) {
          codes.add(agent.monogram);
        }
      }
    }
    if (activeDiffScope.startsWith('role:')) {
      codes.add(activeDiffScope.slice(5));
    }
    return Array.from(codes);
  }, [scopedDiff?.availableRoleCodes, activeDetail, rosterAgents, activeDiffScope]);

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

  const isWorktreeApplyMode = useMemo(() => {
    if (vocab.isOffice || selectedWorkspace?.kind !== 'git') {
      return false;
    }
    if (
      activePlan !== null &&
      activePlan.integrationWorktreePath !== null &&
      activePlan.status !== 'merged' &&
      activePlan.status !== 'cancelled'
    ) {
      return true;
    }
    if (activeChannel?.isolationMode === 'worktree') {
      return true;
    }
    if (
      scopedDiff?.targetPath &&
      selectedWorkspace.repoPath &&
      scopedDiff.targetPath !== selectedWorkspace.repoPath
    ) {
      return true;
    }
    return false;
  }, [vocab.isOffice, selectedWorkspace, activePlan, activeChannel, scopedDiff?.targetPath]);

  const canApply = useMemo(() => {
    if (applying || mutatingPlan || selectedWorkspace === null || selectedWorkspace.kind === 'virtual') {
      return false;
    }
    if (scopedDiff?.canApply !== undefined) {
      return scopedDiff.canApply;
    }
    if (activePlan !== null) {
      return activePlan.status === 'ready_to_merge';
    }
    return (scopedDiff?.files.length ?? 0) > 0;
  }, [applying, mutatingPlan, selectedWorkspace, scopedDiff, activePlan]);

  const isMerged = activePlan?.status === 'merged';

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
      const msg = '当前作用域暂无可打开的本地目录。';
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

  async function handleApplyMode(
    mode: WorkspaceApplyMode,
    commitMessage?: string,
  ): Promise<void> {
    if (selectedWorkspaceId === null || applying) {
      return;
    }
    setApplyMenuOpen(false);
    setApplying(true);
    setDiffError(null);
    try {
      const res = await applyWorkspace(selectedWorkspaceId, {
        mode,
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(commitMessage && commitMessage.trim().length > 0
          ? { commitMessage: commitMessage.trim() }
          : {}),
      });
      setCommitMessageOpen(false);
      setCommitMessageDraft('');
      pushNotification(
        'success',
        mode === 'archive_folder'
          ? vocab.applyDone
          : mode === 'commit_local'
            ? '已更新基线快照'
            : vocab.applyDone,
        res.mergedCommit
          ? `提交 ${res.mergedCommit.slice(0, 7)} 已合入 ${res.targetBranch ?? 'main'}`
          : mode === 'archive_folder'
            ? '已确认当前全部文档修订并推进基线快照。'
            : '已完成应用。',
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '应用变更失败。';
      setDiffError(msg);
      pushNotification('error', '应用变更失败', msg);
    } finally {
      setApplying(false);
    }
  }

  function openCreatePrModal(): void {
    setApplyMenuOpen(false);
    setPrError(null);
    setPrResultUrl(null);
    setPrResultNumber(null);
    setPrTitle(activePlan?.title ?? activeChannel?.title ?? '');
    setPrBaseBranch(
      scopedDiff?.targetBranch ??
        activePlan?.targetBranch ??
        selectedWorkspace?.defaultBranch ??
        'main',
    );
    setPrBody(activePlan?.deliverySummary ?? activePlan?.summary ?? '');
    setPrRemote('origin');
    setPrDraft(false);
    setPrModalOpen(true);
  }

  async function handleSubmitCreatePr(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (selectedWorkspaceId === null || prSubmitting) {
      return;
    }
    const cleanTitle = prTitle.trim();
    const cleanBase = prBaseBranch.trim();
    if (cleanTitle.length === 0 || cleanBase.length === 0) {
      setPrError('PR 标题和目标基准分支不能为空。');
      return;
    }
    setPrSubmitting(true);
    setPrError(null);
    try {
      const res = await applyWorkspace(selectedWorkspaceId, {
        mode: 'create_pr',
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        prTitle: cleanTitle,
        prBody: prBody.trim(),
        baseBranch: cleanBase,
        remote: prRemote.trim() || 'origin',
        draft: prDraft,
      });
      setPrResultUrl(res.prUrl ?? null);
      setPrResultNumber(res.prNumber ?? null);
      pushNotification(
        'success',
        'Pull Request 已创建',
        res.prUrl ?? `已基于 ${cleanBase} 创建 PR`,
      );
    } catch (err) {
      setPrError(err instanceof Error ? err.message : '创建 Pull Request 失败。');
    } finally {
      setPrSubmitting(false);
    }
  }

  async function handleKeep(
    filePath: string,
    hunkKey: string,
    decision: 'kept' | null,
  ): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    const key = `${filePath}:${hunkKey}`;
    setPendingMarkKey(key);
    setDiffError(null);
    try {
      await markDiffDecision(selectedWorkspaceId, {
        diffScope: activeDiffScope,
        filePath,
        hunkKey,
        decision,
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
        ...(activeDiffSnapshotId !== null ? { snapshotId: activeDiffSnapshotId } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '更新审阅标记失败。';
      setDiffError(msg);
      pushNotification('error', '标记失败', msg);
    } finally {
      setPendingMarkKey(null);
    }
  }

  function handleRetryLoadDiff(): void {
    if (selectedWorkspaceId === null || selectedWorkspace?.kind === 'virtual' || loadingDiff) {
      return;
    }
    setDiffError(null);
    setLoadingDiff(true);
    void loadWorkspaceDiff(selectedWorkspaceId, {
      scope: activeDiffScope,
      ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
      ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
      ...(activeDiffSnapshotId !== null ? { snapshotId: activeDiffSnapshotId } : {}),
    })
      .catch((err) => {
        setDiffError(err instanceof Error ? err.message : '无法加载实时增量对比。');
      })
      .finally(() => {
        setLoadingDiff(false);
      });
  }

  async function handleRevert(filePath: string, hunkKey: string): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    const key = `${filePath}:${hunkKey}`;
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
        diffScope: activeDiffScope,
        filePath,
        hunkKey,
        ...(expectedSha !== undefined ? { expectedSha } : {}),
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
        ...(activeDiffSnapshotId !== null ? { snapshotId: activeDiffSnapshotId } : {}),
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
          scope: activeDiffScope,
          ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
          ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
          ...(activeDiffSnapshotId !== null ? { snapshotId: activeDiffSnapshotId } : {}),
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

  async function handleUndo(filePath: string, hunkKey: string): Promise<void> {
    if (selectedWorkspaceId === null) {
      return;
    }
    const key = `${filePath}:${hunkKey}`;
    setPendingMarkKey(key);
    setDiffError(null);
    try {
      await undoDiff(selectedWorkspaceId, {
        diffScope: activeDiffScope,
        filePath,
        hunkKey,
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
        ...(activeDiffSnapshotId !== null ? { snapshotId: activeDiffSnapshotId } : {}),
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

  function handleSubmitInlineComment(filePath: string, lineNo: number, comment: string): void {
    addComposerAnchor(
      {
        filePath,
        lineNo,
        comment,
      },
      selectedChannelId,
    );
    const inlineLine = `[批注 ${filePath}:L${lineNo}] ${comment}`;
    const existingDraft =
      selectedChannelId !== null
        ? (useChatStore.getState().draftByChannelId[selectedChannelId] ??
          useAppStore.getState().composerDraft)
        : useAppStore.getState().composerDraft;
    if (!existingDraft.includes(inlineLine)) {
      const nextDraft =
        existingDraft.trim().length > 0 ? `${existingDraft.trimEnd()}\n${inlineLine}` : inlineLine;
      if (selectedChannelId !== null) {
        setChannelDraft(selectedChannelId, nextDraft);
      }
      setComposerDraft(nextDraft);
    }
    setActiveComment(null);
    pushNotification('success', '已添加行级批注', `${filePath}:L${lineNo}`);
  }

  const files = scopedDiff?.files ?? [];

  return (
    <>
      <div
        id="pane-resizer"
        className={`pane-resizer${diffPaneCollapsed ? ' is-hidden' : ''}${dragging ? ' is-dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整右侧审阅面板宽度"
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
        aria-label="右侧多作用域实时审阅面板"
      >
        {/* Row 1 Header */}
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
            {activeDiffSnapshotId !== null ? (
              <Button
                size="sm"
                variant="ghost"
                title="退出快照预览，返回实时工作区对比"
                onClick={() => setActiveDiffScope('last_turn')}
              >
                <RotateCcw size={14} strokeWidth={1.5} />
                <span>快照预览</span>
              </Button>
            ) : null}
          </div>

          <div className="row-xs shrink-0" style={{ position: 'relative' }}>
            {selectedWorkspace !== null && selectedWorkspace.kind !== 'virtual' ? (
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={editorMenuOpen}
                onClick={() => {
                  setEditorMenuOpen((v) => !v);
                  setApplyMenuOpen(false);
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
                {!isTauriEnv ? (
                  <div
                    className="text-xs text-warning"
                    style={{ padding: '4px 8px 6px' }}
                    role="status"
                  >
                    当前为浏览器模式，仅桌面客户端支持唤起本地 IDE。
                  </div>
                ) : !effectiveTargetPath ? (
                  <div
                    className="text-xs text-warning"
                    style={{ padding: '4px 8px 6px' }}
                    role="status"
                  >
                    当前工作空间未绑定本地目录。
                  </div>
                ) : null}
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

            {vocab.isOffice ? (
              <Button
                size="sm"
                variant="primary"
                disabled={!canApply}
                loading={applying}
                onClick={() => {
                  void handleApplyMode('archive_folder');
                }}
              >
                <Check size={14} strokeWidth={1.5} />
                <span>{vocab.applyCta}</span>
              </Button>
            ) : isWorktreeApplyMode ? (
              <div className="diff-split-btn-group">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!canApply}
                  loading={applying || mutatingPlan}
                  onClick={() => {
                    void handleApplyMode('merge_commit');
                  }}
                >
                  <Check size={14} strokeWidth={1.5} />
                  <span>{isMerged ? vocab.applyDone : vocab.applyCta}</span>
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  aria-label="展开合入策略菜单"
                  aria-expanded={applyMenuOpen}
                  disabled={!canApply}
                  onClick={() => {
                    setApplyMenuOpen((v) => !v);
                    setEditorMenuOpen(false);
                  }}
                >
                  <ChevronDown size={14} strokeWidth={1.5} />
                </Button>
              </div>
            ) : (
              <div className="diff-split-btn-group">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!canApply}
                  loading={applying}
                  onClick={() => {
                    void handleApplyMode('commit_local');
                  }}
                >
                  <Check size={14} strokeWidth={1.5} />
                  <span>确认并推进基线</span>
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  aria-label="展开本地提交选项"
                  aria-expanded={applyMenuOpen}
                  disabled={!canApply}
                  onClick={() => {
                    setApplyMenuOpen((v) => !v);
                    setEditorMenuOpen(false);
                  }}
                >
                  <ChevronDown size={14} strokeWidth={1.5} />
                </Button>
              </div>
            )}

            {applyMenuOpen && isWorktreeApplyMode ? (
              <div
                className="studio-popover"
                style={{ position: 'absolute', top: '36px', right: 0, zIndex: 45 }}
                role="menu"
                aria-label="合入主分支选项"
              >
                <div className="pop-section-title">合入方式</div>
                <button
                  type="button"
                  className="pop-item"
                  role="menuitem"
                  onClick={() => {
                    void handleApplyMode('merge_commit');
                  }}
                >
                  <span>Merge Commit</span>
                  <span className="muted mono text-xs">--no-ff</span>
                </button>
                <button
                  type="button"
                  className="pop-item"
                  role="menuitem"
                  onClick={() => {
                    void handleApplyMode('squash');
                  }}
                >
                  <span>Squash Merge</span>
                  <span className="muted mono text-xs">单提交</span>
                </button>
                <button
                  type="button"
                  className="pop-item"
                  role="menuitem"
                  onClick={() => {
                    void handleApplyMode('ff_only');
                  }}
                >
                  <span>Fast-Forward</span>
                  <span className="muted mono text-xs">--ff-only</span>
                </button>
                <div className="pop-divider" />
                <button
                  type="button"
                  className="pop-item"
                  role="menuitem"
                  onClick={openCreatePrModal}
                >
                  <span className="row-sm">
                    <GitPullRequest size={14} strokeWidth={1.5} />
                    <span>Create PR</span>
                  </span>
                  <span className="muted mono text-xs">gh pr</span>
                </button>
              </div>
            ) : null}

            {applyMenuOpen && !isWorktreeApplyMode && !vocab.isOffice ? (
              <div
                className="studio-popover"
                style={{ position: 'absolute', top: '36px', right: 0, zIndex: 45 }}
                role="menu"
                aria-label="本地提交选项"
              >
                <button
                  type="button"
                  className="pop-item"
                  role="menuitem"
                  onClick={() => {
                    setApplyMenuOpen(false);
                    void handleApplyMode('commit_local');
                  }}
                >
                  <span>仅确认并推进基线</span>
                </button>
                <button
                  type="button"
                  className="pop-item"
                  role="menuitem"
                  onClick={() => {
                    setApplyMenuOpen(false);
                    setCommitMessageOpen((v) => !v);
                  }}
                >
                  <span>带 Commit Message 提交…</span>
                </button>
              </div>
            ) : null}
          </div>
        </div>

        {/* Inline commit message bar for Git Local mode */}
        {commitMessageOpen && !isWorktreeApplyMode && !vocab.isOffice ? (
          <form
            className="diff-inline-comment"
            onSubmit={(e) => {
              e.preventDefault();
              if (commitMessageDraft.trim().length > 0) {
                void handleApplyMode('commit_local', commitMessageDraft);
              }
            }}
          >
            <input
              type="text"
              value={commitMessageDraft}
              onChange={(e) => setCommitMessageDraft(e.target.value)}
              placeholder="输入 Git Commit Message…"
              aria-label="本地提交说明"
              autoFocus
            />
            <div className="row-end">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setCommitMessageOpen(false);
                  setCommitMessageDraft('');
                }}
              >
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                loading={applying}
                disabled={commitMessageDraft.trim().length === 0}
              >
                提交并推进基线
              </Button>
            </div>
          </form>
        ) : null}

        {/* Row 2 Toolbar */}
        <div className="diff-toolbar">
          <select
            className="select select-compact"
            style={{ minWidth: 0, flex: 1, maxWidth: '240px' }}
            aria-label="选择审阅作用域"
            value={activeDiffScope}
            onChange={(e) => setActiveDiffScope(e.target.value as DiffScope)}
          >
            <option value="last_turn">{vocab.scopeLastTurn}</option>
            {availableRoleCodes.map((code) => (
              <option key={`role:${code}`} value={`role:${code}`}>
                {vocab.scopeRolePrefix}
                {code}
              </option>
            ))}
            <option value="all_plan">{vocab.scopeAllPlan}</option>
            <option value="working_tree">{vocab.scopeWorkingTree}</option>
          </select>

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

        {/* Body */}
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
                  当前预览只读参考文件：<code className="mono">{focusedDiffFilePath}</code>（当前作用域无改动）
                </span>
              </span>
            </div>
          ) : null}

          {files.length === 0 ? (
            diffError !== null ? null : (
              <div className="diff-empty-state">
                当前作用域暂无变更，可切换上方作用域查看其他修订。
              </div>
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
                  activeComment={activeComment}
                  blockRef={(el) => {
                    if (el !== null) {
                      diffFileRefs.current.set(normPath, el);
                    } else {
                      diffFileRefs.current.delete(normPath);
                    }
                  }}
                  onKeepFile={(filePath, decision) => {
                    void handleKeep(filePath, '__file__', decision);
                  }}
                  onRevertFile={(filePath) => {
                    void handleRevert(filePath, '__file__');
                  }}
                  onUndoFile={(filePath) => {
                    void handleUndo(filePath, '__file__');
                  }}
                  onKeepHunk={(filePath, hunkKey, decision) => {
                    void handleKeep(filePath, hunkKey, decision);
                  }}
                  onRevertHunk={(filePath, hunkKey) => {
                    void handleRevert(filePath, hunkKey);
                  }}
                  onUndoHunk={(filePath, hunkKey) => {
                    void handleUndo(filePath, hunkKey);
                  }}
                  onOpenComment={(filePath, hunkKey, lineNo, lineIndex) => {
                    setActiveComment({ filePath, hunkKey, lineNo, lineIndex });
                  }}
                  onCancelComment={() => setActiveComment(null)}
                  onSubmitComment={handleSubmitInlineComment}
                />
              );
            })
          )}
        </div>
      </aside>

      {/* Co-located Create PR Modal */}
      <Modal
        open={prModalOpen}
        onClose={() => {
          if (!prSubmitting) {
            setPrModalOpen(false);
          }
        }}
        title="创建 Pull Request"
        subtitle={selectedWorkspace ? selectedWorkspace.name : undefined}
        maxWidth={560}
      >
        <form className="stack-md" onSubmit={(e) => void handleSubmitCreatePr(e)}>
          {prResultUrl !== null ? (
            <div className="status-banner success" role="status">
              <div className="stack-xs min-w-0">
                <strong className="text-base">
                  Pull Request 已创建{prResultNumber !== null ? ` (#${prResultNumber})` : ''}
                </strong>
                {isSafeHttpUrl(prResultUrl) ? (
                  <a
                    href={prResultUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mono text-sm truncate"
                  >
                    {prResultUrl}
                  </a>
                ) : (
                  <span className="mono text-sm truncate">{prResultUrl}</span>
                )}
              </div>
              <Button variant="primary" size="sm" onClick={() => setPrModalOpen(false)}>
                完成
              </Button>
            </div>
          ) : (
            <>
              <div className="field">
                <label htmlFor="pr-title-input">PR 标题</label>
                <input
                  id="pr-title-input"
                  type="text"
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                  placeholder="输入 Pull Request 标题"
                  disabled={prSubmitting}
                />
              </div>

              <div className="grid-2">
                <div className="field">
                  <label htmlFor="pr-base-input">目标基准分支 (Base Branch)</label>
                  <input
                    id="pr-base-input"
                    type="text"
                    value={prBaseBranch}
                    onChange={(e) => setPrBaseBranch(e.target.value)}
                    placeholder="main"
                    disabled={prSubmitting}
                  />
                </div>
                <div className="field">
                  <label htmlFor="pr-remote-input">远端名称 (Remote)</label>
                  <input
                    id="pr-remote-input"
                    type="text"
                    value={prRemote}
                    onChange={(e) => setPrRemote(e.target.value)}
                    placeholder="origin"
                    disabled={prSubmitting}
                  />
                </div>
              </div>

              <div className="field">
                <label htmlFor="pr-body-input">PR 描述</label>
                <textarea
                  id="pr-body-input"
                  value={prBody}
                  onChange={(e) => setPrBody(e.target.value)}
                  placeholder="概述本次改动内容与验证结果…"
                  disabled={prSubmitting}
                />
              </div>

              <label className="checkbox-label">
                <input
                  type="checkbox"
                  className="matrix-check"
                  checked={prDraft}
                  onChange={(e) => setPrDraft(e.target.checked)}
                  disabled={prSubmitting}
                />
                <span>以草稿 (Draft PR) 提交</span>
              </label>

              {prError !== null ? (
                <div className="form-error" role="alert">
                  {prError}
                </div>
              ) : null}

              <div className="row-end">
                <Button
                  variant="ghost"
                  disabled={prSubmitting}
                  onClick={() => setPrModalOpen(false)}
                >
                  取消
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  loading={prSubmitting}
                  disabled={
                    prSubmitting ||
                    prTitle.trim().length === 0 ||
                    prBaseBranch.trim().length === 0
                  }
                >
                  <GitPullRequest size={14} strokeWidth={1.5} />
                  <span>{prSubmitting ? '正在推送并创建…' : '创建 Pull Request'}</span>
                </Button>
              </div>
            </>
          )}
        </form>
      </Modal>
    </>
  );
}
