import type {
  Channel,
  DiffFileEntry,
  DiffScope,
  Workspace,
  WorktreeSnapshot,
} from '@agent-delegate/contracts';
import { useEffect, useRef, useState } from 'react';
import { ApiClientError } from '../shared/api/api-client.js';
import type { getVocab } from '../shared/lib/vocab.js';
import { useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';

interface UseRightWorkbenchMutationsOptions {
  readonly selectedWorkspace: Workspace | null;
  readonly activeChannel: Channel | null;
  readonly vocab: ReturnType<typeof getVocab>;
  readonly isWorktreeChannel: boolean;
  readonly hasChannelPlan: boolean;
  readonly channelHasAnyPlanRef: boolean;
  readonly effectiveScope: DiffScope;
  readonly effectivePlanId: string | null;
  readonly effectiveSnapshotId: string | null;
  readonly files: readonly DiffFileEntry[];
  readonly workingTreeFilesCount: number;
  readonly setDiffError: (err: string | null) => void;
}

export function useRightWorkbenchMutations({
  selectedWorkspace,
  activeChannel,
  vocab,
  isWorktreeChannel,
  hasChannelPlan,
  channelHasAnyPlanRef,
  effectiveScope,
  effectivePlanId,
  effectiveSnapshotId,
  files,
  workingTreeFilesCount,
  setDiffError,
}: UseRightWorkbenchMutationsOptions) {
  const selectedWorkspaceId = selectedWorkspace?.id ?? null;
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);

  const setActiveDiffSnapshotId = useAppStore((s) => s.setActiveDiffSnapshotId);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);
  const loadWorkspaceWorktrees = useAppStore((s) => s.loadWorkspaceWorktrees);
  const restoreWorktreeSnapshot = useAppStore((s) => s.restoreWorktreeSnapshot);
  const revertDiff = useAppStore((s) => s.revertDiff);
  const undoDiff = useAppStore((s) => s.undoDiff);
  const applyWorkspace = useAppStore((s) => s.applyWorkspace);
  const discardChannelWorktree = useAppStore((s) => s.discardChannelWorktree);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const migrateTabsAfterWorktreeMerge = useWorkbenchStore((s) => s.migrateTabsAfterWorktreeMerge);
  const reconcileTabsAfterWorktreeDiscard = useWorkbenchStore(
    (s) => s.reconcileTabsAfterWorktreeDiscard,
  );

  const [applying, setApplying] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [pendingMarkKey, setPendingMarkKey] = useState<string | null>(null);
  const [restoreTargetSnapshot, setRestoreTargetSnapshot] = useState<WorktreeSnapshot | null>(null);
  const [restoringSnapshot, setRestoringSnapshot] = useState(false);
  const [restoreSnapshotError, setRestoreSnapshotError] = useState<string | null>(null);
  const [pendingWorktreeAction, setPendingWorktreeAction] = useState<{
    readonly kind: 'merge' | 'discard';
    readonly workspaceId: string;
    readonly channelId: string;
  } | null>(null);
  const [worktreeActionError, setWorktreeActionError] = useState<string | null>(null);
  const standaloneActionLockRef = useRef(false);
  const [pendingRevertTarget, setPendingRevertTarget] = useState<{
    readonly filePath: string;
    readonly hunkKey: string;
    readonly label: string;
  } | null>(null);
  const [lastRevertUndo, setLastRevertUndo] = useState<{
    readonly workspaceId: string;
    readonly channelId: string | null;
    readonly diffScope: DiffScope;
    readonly filePath: string;
    readonly hunkKey: string;
    readonly label: string;
  } | null>(null);

  useEffect(() => {
    setPendingWorktreeAction(null);
    setWorktreeActionError(null);
    setPendingRevertTarget(null);
    setLastRevertUndo(null);
    standaloneActionLockRef.current = false;
  }, [selectedWorkspaceId, selectedChannelId]);

  const canActOnStandaloneWorktree =
    isWorktreeChannel &&
    !hasChannelPlan &&
    !channelHasAnyPlanRef &&
    effectiveSnapshotId === null &&
    activeChannel !== null &&
    selectedWorkspace !== null &&
    !applying &&
    !discarding &&
    !mutatingPlan &&
    workingTreeFilesCount > 0;

  function handleMergeWorktree(): void {
    if (!canActOnStandaloneWorktree || selectedWorkspaceId === null || activeChannel === null) {
      return;
    }
    setWorktreeActionError(null);
    setPendingWorktreeAction({
      kind: 'merge',
      workspaceId: selectedWorkspaceId,
      channelId: activeChannel.id,
    });
  }

  function handleDiscardWorktree(): void {
    if (!canActOnStandaloneWorktree || selectedWorkspaceId === null || activeChannel === null) {
      return;
    }
    setWorktreeActionError(null);
    setPendingWorktreeAction({
      kind: 'discard',
      workspaceId: selectedWorkspaceId,
      channelId: activeChannel.id,
    });
  }

  async function handleConfirmWorktreeAction(): Promise<void> {
    const target = pendingWorktreeAction;
    if (
      target === null ||
      standaloneActionLockRef.current ||
      applying ||
      discarding ||
      mutatingPlan
    ) {
      return;
    }
    if (
      selectedWorkspaceId !== target.workspaceId ||
      activeChannel === null ||
      activeChannel.id !== target.channelId ||
      hasChannelPlan ||
      !isWorktreeChannel ||
      selectedWorkspace === null
    ) {
      setWorktreeActionError('当前频道或工作区已变更，已取消本次操作。');
      return;
    }
    if (target.kind === 'merge' && !vocab.isFolder && !selectedWorkspace.defaultBranch) {
      setWorktreeActionError('工作区目标分支未知，拒绝执行合入。');
      return;
    }

    standaloneActionLockRef.current = true;
    setWorktreeActionError(null);
    setDiffError(null);

    if (target.kind === 'merge') {
      setApplying(true);
      try {
        const res = await applyWorkspace(target.workspaceId, {
          mode: 'merge_commit',
          channelId: target.channelId,
          cleanupWorktrees: true,
        });
        if (!res.applied) {
          throw new Error('未能完成工作树合入，请检查冲突或运行状态后重试。');
        }
        const stillSameChannel =
          useAppStore.getState().selectedWorkspaceId === target.workspaceId &&
          useChatStore.getState().selectedChannelId === target.channelId;
        if (stillSameChannel) {
          migrateTabsAfterWorktreeMerge(target.channelId);
          setPendingWorktreeAction(null);
        }
        const targetBranchLabel = res.targetBranch ?? vocab.standaloneTargetLabel;
        pushNotification(
          'success',
          vocab.standaloneApplyDone,
          vocab.isFolder
            ? '已保存目录快照。'
            : res.mergedCommit
              ? `提交 ${res.mergedCommit.slice(0, 7)} 已合入 ${targetBranchLabel}`
              : `已合入 ${targetBranchLabel}。`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : `${vocab.standaloneApplyCta}失败。`;
        const stillSameChannel =
          useAppStore.getState().selectedWorkspaceId === target.workspaceId &&
          useChatStore.getState().selectedChannelId === target.channelId;
        if (stillSameChannel) {
          setWorktreeActionError(msg);
          setDiffError(msg);
        }
        pushNotification('error', `${vocab.standaloneApplyCta}失败`, msg);
      } finally {
        setApplying(false);
        standaloneActionLockRef.current = false;
      }
      return;
    }

    setDiscarding(true);
    try {
      await discardChannelWorktree(target.channelId);
      const stillSameChannel =
        useAppStore.getState().selectedWorkspaceId === target.workspaceId &&
        useChatStore.getState().selectedChannelId === target.channelId;
      if (stillSameChannel) {
        await reconcileTabsAfterWorktreeDiscard(target.channelId, target.workspaceId);
        setPendingWorktreeAction(null);
      }
      pushNotification('info', '已丢弃变更', '工作树修改已重置为初始基线。');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '丢弃工作树变更失败。';
      const stillSameChannel =
        useAppStore.getState().selectedWorkspaceId === target.workspaceId &&
        useChatStore.getState().selectedChannelId === target.channelId;
      if (stillSameChannel) {
        setWorktreeActionError(msg);
        setDiffError(msg);
      }
      pushNotification('error', '丢弃变更失败', msg);
    } finally {
      setDiscarding(false);
      standaloneActionLockRef.current = false;
    }
  }

  async function handleRevert(filePath: string, hunkKey: string = '__file__'): Promise<void> {
    if (
      selectedWorkspaceId === null ||
      selectedWorkspace?.kind === 'virtual' ||
      pendingMarkKey !== null ||
      effectiveSnapshotId !== null ||
      (hasChannelPlan && effectiveScope === 'all_plan')
    ) {
      return;
    }
    const trimmedKey = hunkKey.trim();
    if (trimmedKey.length === 0) return;
    const targetEntry = files.find((f) => f.filePath === filePath);
    if (
      trimmedKey !== '__file__' &&
      (targetEntry === undefined ||
        targetEntry.isBinary ||
        targetEntry.skippedReason !== null ||
        !targetEntry.hunks.some((h) => h.hunkKey === trimmedKey))
    ) {
      return;
    }
    const key = `${filePath}:${trimmedKey}`;
    const rawExpectedSha = (targetEntry as { readonly diskSha256?: string | null } | undefined)
      ?.diskSha256;
    const expectedSha =
      typeof rawExpectedSha === 'string' && rawExpectedSha.length > 0 ? rawExpectedSha : undefined;

    setPendingMarkKey(key);
    setDiffError(null);
    try {
      await revertDiff(selectedWorkspaceId, {
        diffScope: effectiveScope,
        filePath,
        hunkKey: trimmedKey,
        ...(expectedSha !== undefined ? { expectedSha } : {}),
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
      });
      if (trimmedKey === '__file__' && selectedChannelId !== null) {
        void reconcileTabsAfterWorktreeDiscard(selectedChannelId, selectedWorkspaceId);
      } else {
        useWorkbenchStore.getState().bumpRefreshNonce();
      }
      const revertTitle =
        trimmedKey === '__file__' ? `已${vocab.revertLabel}` : `已${vocab.revertLabel}变更块`;
      setLastRevertUndo({
        workspaceId: selectedWorkspaceId,
        channelId: selectedChannelId,
        diffScope: effectiveScope,
        filePath,
        hunkKey: trimmedKey,
        label: revertTitle,
      });
      pushNotification('info', revertTitle, filePath);
    } catch (err) {
      const isRevertConflict =
        err instanceof ApiClientError && (err.code === 'REVERT_CONFLICT' || err.status === 409);
      if (isRevertConflict) {
        setLastRevertUndo(null);
        const conflictMsg =
          err.message && err.message.trim().length > 0
            ? `文件已在外部修改，${vocab.revertLabel}冲突（已刷新最新差异）：${err.message}`
            : `文件已在外部修改，${vocab.revertLabel}冲突（已刷新最新差异）。`;
        setDiffError(conflictMsg);
        pushNotification('error', `${vocab.revertLabel}冲突`, conflictMsg);
        void loadWorkspaceDiff(selectedWorkspaceId, {
          scope: effectiveScope,
          ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
          statOnly: false,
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

  async function handleUndo(
    filePath: string,
    hunkKey: string = '__file__',
    explicitScope?: DiffScope,
  ): Promise<void> {
    if (
      selectedWorkspaceId === null ||
      selectedWorkspace?.kind === 'virtual' ||
      pendingMarkKey !== null ||
      effectiveSnapshotId !== null ||
      (hasChannelPlan && (explicitScope ?? effectiveScope) === 'all_plan')
    ) {
      return;
    }
    const targetScope = explicitScope ?? effectiveScope;
    const trimmedKey = hunkKey.trim();
    if (trimmedKey.length === 0) return;
    const key = `${filePath}:${trimmedKey}`;
    setPendingMarkKey(key);
    setDiffError(null);
    try {
      await undoDiff(selectedWorkspaceId, {
        diffScope: targetScope,
        filePath,
        hunkKey: trimmedKey,
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(effectivePlanId !== null ? { planId: effectivePlanId } : {}),
      });
      setLastRevertUndo((prev) =>
        prev !== null && prev.filePath === filePath && prev.hunkKey === trimmedKey ? null : prev,
      );
      useWorkbenchStore.getState().bumpRefreshNonce();
      pushNotification(
        'info',
        trimmedKey === '__file__' ? '已撤销还原' : '已撤销块级还原',
        filePath,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '撤销还原失败。';
      setDiffError(msg);
      pushNotification('error', '撤销失败', msg);
    } finally {
      setPendingMarkKey(null);
    }
  }

  async function handleConfirmRestoreSnapshot(): Promise<void> {
    if (selectedWorkspaceId === null || restoreTargetSnapshot === null || restoringSnapshot) {
      return;
    }
    const snap = restoreTargetSnapshot;
    setRestoringSnapshot(true);
    setRestoreSnapshotError(null);
    try {
      await restoreWorktreeSnapshot(selectedWorkspaceId, snap.id);
      setRestoreTargetSnapshot(null);
      setActiveDiffSnapshotId(null);
      await Promise.all([
        loadWorkspaceWorktrees(selectedWorkspaceId).catch(() => {}),
        loadWorkspaceDiff(selectedWorkspaceId, {
          scope: 'working_tree',
          ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
          statOnly: false,
        }).catch(() => {}),
      ]);
      useWorkbenchStore.getState().bumpRefreshNonce();
      pushNotification(
        'success',
        '已恢复工作树快照',
        `已将工作树恢复至快照 ${snap.branchName ?? snap.id}，差异与文件树已刷新。`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '恢复工作树快照失败，请重试。';
      setRestoreSnapshotError(msg);
      pushNotification('error', '恢复快照失败', msg);
    } finally {
      setRestoringSnapshot(false);
    }
  }

  return {
    applying,
    discarding,
    pendingMarkKey,
    restoreTargetSnapshot,
    setRestoreTargetSnapshot,
    restoringSnapshot,
    restoreSnapshotError,
    setRestoreSnapshotError,
    pendingWorktreeAction,
    setPendingWorktreeAction,
    worktreeActionError,
    setWorktreeActionError,
    pendingRevertTarget,
    setPendingRevertTarget,
    lastRevertUndo,
    setLastRevertUndo,
    canMergeWorktree: canActOnStandaloneWorktree,
    canDiscardWorktree: canActOnStandaloneWorktree,
    handleMergeWorktree,
    handleDiscardWorktree,
    handleConfirmWorktreeAction,
    handleRevert,
    handleUndo,
    handleConfirmRestoreSnapshot,
  };
}
