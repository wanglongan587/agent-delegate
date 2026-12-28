import type {
  Channel,
  DiffFileEntry,
  DiffScope,
  ExecutionPlan,
  PlanDetailResponse,
  ScopedDiffResponse,
  Workspace,
  WorktreeSnapshot,
} from '@agent-delegate/contracts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  adaptPlanDiffToScopedDiff,
  formatScopeTabTitle,
  isValidPlanDiffPayload,
  isValidScopedDiffPayload,
} from '../shared/lib/diff-adapter.js';
import { resolveDefaultDiffScope } from '../shared/lib/diff-scope.js';
import { computeReviewTotals } from '../shared/lib/merge-gate.js';
import { makeScopedDiffKey, useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useWorkbenchStore, type WorkbenchTab } from '../features/file-workbench/model.js';

function cleanedPlanNotice(status: string | undefined): string {
  if (status === 'merged') {
    return '计划已合入 main，工作树已回收。';
  }
  if (status === 'cancelled') {
    return '计划已取消，工作树已回收。';
  }
  return '计划工作树已回收，改动以 main 为准。';
}

interface UseRightWorkbenchDiffLoaderOptions {
  readonly isWorkbenchVisible: boolean;
  readonly selectedWorkspace: Workspace | null;
  readonly activeChannel: Channel | null;
  readonly activeTab: WorkbenchTab | null;
  readonly effectivePlanId: string | null;
  readonly activePlan: ExecutionPlan | null;
  readonly activeDetail: PlanDetailResponse | undefined;
  readonly hasChannelPlan: boolean;
}

export function useRightWorkbenchDiffLoader({
  isWorkbenchVisible,
  selectedWorkspace,
  activeChannel,
  activeTab,
  effectivePlanId,
  activePlan,
  activeDetail,
  hasChannelPlan,
}: UseRightWorkbenchDiffLoaderOptions) {
  const selectedWorkspaceId = selectedWorkspace?.id ?? null;
  const effectiveChannelId = activeChannel?.id ?? null;
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);

  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const activeDiffSnapshotId = useAppStore((s) => s.activeDiffSnapshotId);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const scopedDiffFullByKey = useAppStore((s) => s.scopedDiffFullByKey);
  const scopedDiffStatOnlyByKey = useAppStore((s) => s.scopedDiffStatOnlyByKey);
  const worktreesByWorkspace = useAppStore((s) => s.worktreesByWorkspace);
  const setActiveDiffScope = useAppStore((s) => s.setActiveDiffScope);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);

  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const loadPlanDiff = usePlanStore((s) => s.loadPlanDiff);
  const loadSubtaskDiff = usePlanStore((s) => s.loadSubtaskDiff);

  const reviewOpen = useReviewStore((s) => s.open);
  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewWorkspaceId = useReviewStore((s) => s.workspaceId);
  const reviewChannelId = useReviewStore((s) => s.channelId);
  const reviewDiff = useReviewStore((s) => s.diff);
  const reviewDecisions = useReviewStore((s) => s.decisions);

  const rootEntriesByScope = useWorkbenchStore((s) => s.rootEntriesByScope);

  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [planDiffNotice, setPlanDiffNotice] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [subtaskDiffState, setSubtaskDiffState] = useState<{
    readonly subtaskId: string | null;
    readonly diff: ScopedDiffResponse | null;
    readonly loading: boolean;
    readonly error: string | null;
  }>({ subtaskId: null, diff: null, loading: false, error: null });
  const userScopeChoiceRef = useRef<Record<string, DiffScope>>({});
  const diffReqTokenRef = useRef(0);

  useEffect(() => {
    if (selectedChannelId === null) {
      return;
    }
    if (usePlanStore.getState().selectedSubtaskId !== null) {
      return;
    }
    const choice = userScopeChoiceRef.current[selectedChannelId];
    const desired = choice ?? resolveDefaultDiffScope(hasChannelPlan);
    if (useAppStore.getState().activeDiffScope !== desired) {
      setActiveDiffScope(desired);
    }
  }, [selectedChannelId, hasChannelPlan, setActiveDiffScope]);

  const recordUserScopeChoice = useCallback((channelId: string | null, scope: DiffScope) => {
    if (channelId !== null) {
      userScopeChoiceRef.current[channelId] = scope;
    }
  }, []);

  const isRoleScope =
    typeof activeDiffScope === 'string' && /^role:[A-Za-z0-9_-]{1,16}$/.test(activeDiffScope);
  const effectiveScope: DiffScope =
    activeDiffScope === 'last_turn'
      ? 'last_turn'
      : isRoleScope
        ? activeDiffScope
        : activeDiffScope === 'all_plan' && hasChannelPlan
          ? 'all_plan'
          : 'working_tree';

  const workspaceSnapshots: readonly WorktreeSnapshot[] = useMemo(() => {
    if (selectedWorkspaceId === null || selectedWorkspace?.kind !== 'git') {
      return [];
    }
    return worktreesByWorkspace[selectedWorkspaceId]?.snapshots ?? [];
  }, [selectedWorkspaceId, selectedWorkspace?.kind, worktreesByWorkspace]);

  const effectiveSnapshotId =
    !hasChannelPlan &&
    activeDiffSnapshotId !== null &&
    workspaceSnapshots.some((s) => s.id === activeDiffSnapshotId)
      ? activeDiffSnapshotId
      : null;

  const scopedKeyExtra = useMemo(() => {
    if (effectiveScope === 'all_plan' && effectivePlanId !== null) {
      return { planId: effectivePlanId };
    }
    if (effectiveSnapshotId !== null) {
      return { snapshotId: effectiveSnapshotId };
    }
    return undefined;
  }, [effectiveScope, effectivePlanId, effectiveSnapshotId]);

  const scopedKey =
    selectedWorkspaceId !== null
      ? makeScopedDiffKey(
          selectedWorkspaceId,
          effectiveScope,
          selectedChannelId ?? '',
          scopedKeyExtra,
        )
      : null;
  const workingTreeKey =
    selectedWorkspaceId !== null
      ? makeScopedDiffKey(selectedWorkspaceId, 'working_tree', selectedChannelId ?? '')
      : null;

  const resolveFullScopedDiff = useCallback(
    (key: string | null): ScopedDiffResponse | undefined => {
      if (key === null) return undefined;
      const full = scopedDiffFullByKey[key];
      if (isValidScopedDiffPayload(full)) {
        return full;
      }
      const compat = scopedDiffsByKey[key];
      if (scopedDiffStatOnlyByKey[key] !== true && isValidScopedDiffPayload(compat)) {
        return compat;
      }
      return undefined;
    },
    [scopedDiffFullByKey, scopedDiffsByKey, scopedDiffStatOnlyByKey],
  );

  const currentScopedDiff = resolveFullScopedDiff(scopedKey);
  const workingTreeDiff =
    resolveFullScopedDiff(workingTreeKey) ??
    (workingTreeKey !== null && isValidScopedDiffPayload(scopedDiffsByKey[workingTreeKey])
      ? scopedDiffsByKey[workingTreeKey]
      : undefined);

  const focusedSubtask = useMemo(() => {
    if (selectedSubtaskId === null) {
      return null;
    }
    return activeDetail?.subtasks.find((s) => s.id === selectedSubtaskId) ?? null;
  }, [activeDetail?.subtasks, selectedSubtaskId]);

  const activeSubtaskDiffId =
    selectedSubtaskId !== null &&
    effectivePlanId !== null &&
    effectiveScope === 'all_plan' &&
    (activeDetail === undefined || focusedSubtask !== null)
      ? selectedSubtaskId
      : null;

  const focusedSubtaskTitleRef = useRef<string | null>(null);
  focusedSubtaskTitleRef.current = focusedSubtask?.title ?? null;

  useEffect(() => {
    if (
      !isWorkbenchVisible ||
      selectedWorkspaceId === null ||
      selectedWorkspace?.kind === 'virtual' ||
      activeSubtaskDiffId === null
    ) {
      return;
    }
    let cancelled = false;
    const targetSubtaskId = activeSubtaskDiffId;
    const targetWsId = selectedWorkspaceId;
    const targetWsKind = selectedWorkspace?.kind ?? 'git';
    setSubtaskDiffState({
      subtaskId: targetSubtaskId,
      diff: null,
      loading: true,
      error: null,
    });
    void loadSubtaskDiff(targetSubtaskId)
      .then((subtaskPlanDiff) => {
        if (cancelled) return;
        if (!isValidPlanDiffPayload(subtaskPlanDiff)) {
          setSubtaskDiffState({
            subtaskId: targetSubtaskId,
            diff: null,
            loading: false,
            error: '子任务变更返回了无效数据格式，请重试或返回计划总计。',
          });
          return;
        }
        const subtaskLabel = focusedSubtaskTitleRef.current ?? targetSubtaskId;
        const converted = adaptPlanDiffToScopedDiff(
          targetWsId,
          targetWsKind,
          'all_plan',
          subtaskPlanDiff,
          {
            scopeLabel: `子任务 · ${subtaskLabel}`,
            targetBranch: activePlan?.targetBranch ?? selectedWorkspace?.defaultBranch ?? 'main',
          },
        );
        setSubtaskDiffState({
          subtaskId: targetSubtaskId,
          diff: converted,
          loading: false,
          error: null,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : '无法加载该子任务的代码变更。';
        const subtaskLabel = focusedSubtaskTitleRef.current ?? targetSubtaskId;
        setSubtaskDiffState({
          subtaskId: targetSubtaskId,
          diff: null,
          loading: false,
          error: `无法加载子任务「${subtaskLabel}」的变更：${msg}`,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [
    isWorkbenchVisible,
    selectedWorkspaceId,
    selectedWorkspace?.kind,
    selectedWorkspace?.defaultBranch,
    activePlan?.targetBranch,
    activeSubtaskDiffId,
    loadSubtaskDiff,
    reloadNonce,
  ]);

  const reviewBindsCurrentPlan =
    reviewOpen &&
    effectivePlanId !== null &&
    reviewPlanId === effectivePlanId &&
    reviewWorkspaceId === selectedWorkspaceId &&
    reviewChannelId !== null &&
    reviewChannelId === effectiveChannelId;
  const effectiveScopedDiff =
    activeSubtaskDiffId !== null
      ? subtaskDiffState.subtaskId === activeSubtaskDiffId
        ? (subtaskDiffState.diff ?? undefined)
        : undefined
      : (currentScopedDiff ??
        (effectiveScope === 'all_plan' && reviewBindsCurrentPlan && reviewDiff !== null
          ? reviewDiff
          : undefined));
  const effectiveLoadingDiff =
    activeSubtaskDiffId !== null
      ? subtaskDiffState.subtaskId === activeSubtaskDiffId
        ? subtaskDiffState.loading
        : true
      : loadingDiff;
  const effectiveDiffError =
    activeSubtaskDiffId !== null
      ? subtaskDiffState.subtaskId === activeSubtaskDiffId
        ? subtaskDiffState.error
        : null
      : diffError;

  const needsFullDiffHunks =
    isWorkbenchVisible &&
    (activeTab === null ||
      activeTab.kind === 'all_changes' ||
      (activeTab.kind === 'file' && activeTab.mode === 'diff'));

  useEffect(() => {
    if (
      !isWorkbenchVisible ||
      selectedWorkspaceId === null ||
      selectedWorkspace?.kind === 'virtual' ||
      activeSubtaskDiffId !== null
    ) {
      return;
    }
    if (!needsFullDiffHunks && currentScopedDiff !== undefined) {
      return;
    }
    let cancelled = false;
    const reqToken = ++diffReqTokenRef.current;
    const targetWsId = selectedWorkspaceId;
    const targetWsKind = selectedWorkspace?.kind ?? 'git';
    const targetKey = scopedKey;
    const targetPlanId = effectivePlanId;
    const targetScope = effectiveScope;
    const targetChannelId = selectedChannelId;
    const targetSnapshotId = effectiveSnapshotId;

    setDiffError(null);
    setPlanDiffNotice(null);
    setLoadingDiff(true);

    if (targetScope === 'all_plan' && targetPlanId !== null && targetKey !== null) {
      void loadPlanDiff(targetPlanId)
        .then((planDiff) => {
          if (cancelled || diffReqTokenRef.current !== reqToken) return;
          if (planDiff === null) {
            setPlanDiffNotice(cleanedPlanNotice(activePlan?.status));
            return;
          }
          if (!isValidPlanDiffPayload(planDiff)) {
            setDiffError('计划对比返回了无效数据格式，请重试。');
            return;
          }
          const converted = adaptPlanDiffToScopedDiff(
            targetWsId,
            targetWsKind,
            'all_plan',
            planDiff,
            {
              scopeLabel: '计划总计',
              targetPath:
                activePlan?.integrationWorktreePath ?? selectedWorkspace?.repoPath ?? null,
              targetBranch: activePlan?.targetBranch ?? selectedWorkspace?.defaultBranch ?? 'main',
            },
          );
          const legacyPlanKey = makeScopedDiffKey(targetWsId, 'all_plan', targetChannelId ?? '');
          useAppStore.setState((state) => ({
            scopedDiffFullByKey: {
              ...state.scopedDiffFullByKey,
              [targetKey]: converted,
              [legacyPlanKey]: converted,
            },
            scopedDiffsByKey: {
              ...state.scopedDiffsByKey,
              [targetKey]: converted,
              [legacyPlanKey]: converted,
            },
            scopedDiffStatOnlyByKey: {
              ...state.scopedDiffStatOnlyByKey,
              [targetKey]: false,
              [legacyPlanKey]: false,
            },
          }));
          setPlanDiffNotice(null);
        })
        .catch((err) => {
          if (!cancelled && diffReqTokenRef.current === reqToken) {
            setDiffError(err instanceof Error ? err.message : '无法加载计划代码变更。');
          }
        })
        .finally(() => {
          if (!cancelled && diffReqTokenRef.current === reqToken) {
            setLoadingDiff(false);
          }
        });
    } else {
      void loadWorkspaceDiff(targetWsId, {
        scope: targetScope,
        ...(targetChannelId !== null ? { channelId: targetChannelId } : {}),
        ...(targetSnapshotId !== null ? { snapshotId: targetSnapshotId } : {}),
        statOnly: false,
      })
        .catch((err) => {
          if (!cancelled && diffReqTokenRef.current === reqToken) {
            setDiffError(err instanceof Error ? err.message : '无法加载实时代码变更。');
          }
        })
        .finally(() => {
          if (!cancelled && diffReqTokenRef.current === reqToken) {
            setLoadingDiff(false);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [
    isWorkbenchVisible,
    selectedWorkspaceId,
    selectedWorkspace?.kind,
    selectedWorkspace?.repoPath,
    selectedWorkspace?.defaultBranch,
    selectedChannelId,
    effectiveScope,
    effectivePlanId,
    effectiveSnapshotId,
    activeSubtaskDiffId,
    activePlan?.status,
    activePlan?.integrationWorktreePath,
    activePlan?.targetBranch,
    scopedKey,
    needsFullDiffHunks,
    loadPlanDiff,
    loadWorkspaceDiff,
    reloadNonce,
  ]);

  const files: readonly DiffFileEntry[] = effectiveScopedDiff?.files ?? [];
  const planDiffCacheKey =
    selectedWorkspaceId !== null && hasChannelPlan && effectivePlanId !== null
      ? makeScopedDiffKey(selectedWorkspaceId, 'all_plan', selectedChannelId ?? '', {
          planId: effectivePlanId,
        })
      : null;
  const planTouchedFiles = useMemo(() => {
    if (!hasChannelPlan) return [];
    const planFull = resolveFullScopedDiff(planDiffCacheKey);
    if (planFull !== undefined) return planFull.files;
    if (effectiveScope === 'all_plan' && activeSubtaskDiffId === null) return files;
    return reviewBindsCurrentPlan && reviewDiff !== null ? reviewDiff.files : [];
  }, [
    hasChannelPlan,
    planDiffCacheKey,
    resolveFullScopedDiff,
    effectiveScope,
    activeSubtaskDiffId,
    files,
    reviewBindsCurrentPlan,
    reviewDiff,
  ]);
  const workingTreeFiles =
    effectiveScope === 'all_plan' || effectiveSnapshotId !== null
      ? files
      : (workingTreeDiff?.files ?? files);

  const availableRoleCodes = useMemo(() => {
    const codes = new Set<string>();
    const collect = (diff: ScopedDiffResponse | undefined): void => {
      if (diff?.availableRoleCodes) {
        for (const c of diff.availableRoleCodes) {
          if (typeof c === 'string' && /^[A-Za-z0-9_-]{1,16}$/.test(c)) {
            codes.add(c);
          }
        }
      }
    };
    collect(effectiveScopedDiff);
    collect(workingTreeDiff);
    if (selectedWorkspaceId !== null) {
      const prefix = `${selectedWorkspaceId}:`;
      for (const [key, diff] of Object.entries(scopedDiffFullByKey)) {
        if (key.startsWith(prefix)) collect(diff);
      }
      for (const [key, diff] of Object.entries(scopedDiffsByKey)) {
        if (key.startsWith(prefix)) collect(diff);
      }
    }
    if (typeof effectiveScope === 'string' && effectiveScope.startsWith('role:')) {
      codes.add(effectiveScope.slice('role:'.length));
    }
    return [...codes];
  }, [
    effectiveScopedDiff,
    workingTreeDiff,
    selectedWorkspaceId,
    scopedDiffFullByKey,
    scopedDiffsByKey,
    effectiveScope,
  ]);

  const { recentFiles, externalSessionFiles, knownFiles, knownTopLevelDirs } = useMemo(() => {
    const recent: string[] = [];
    const extList: string[] = [];
    const known = new Set<string>();
    const topDirs = new Set<string>();
    const seenRecent = new Set<string>();
    const seenExt = new Set<string>();

    const scopeKey = `${selectedWorkspaceId ?? ''}:${selectedChannelId ?? ''}`;
    const rootEntries = rootEntriesByScope[scopeKey];
    if (rootEntries !== undefined) {
      for (const f of rootEntries.files) {
        known.add(f);
        known.add(f.toLowerCase());
      }
      for (const d of rootEntries.dirs) {
        topDirs.add(d);
      }
    }

    const pushRecent = (p: string): void => {
      const clean = p.replace(/\\/g, '/').replace(/^\.\//, '');
      if (clean.length === 0) return;
      known.add(clean);
      known.add(clean.toLowerCase());
      if (!seenRecent.has(clean)) {
        seenRecent.add(clean);
        recent.push(clean);
      }
      if ((clean.startsWith('/') || /^[A-Za-z]:\//.test(clean)) && !seenExt.has(clean)) {
        seenExt.add(clean);
        extList.push(clean);
      }
    };

    for (const f of workingTreeFiles) {
      pushRecent(f.filePath);
    }
    const msgs = selectedChannelId !== null ? (messagesByChannel[selectedChannelId] ?? []) : [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const msg = msgs[i]!;
      if (msg.senderType !== 'agent') continue;
      for (const cf of msg.metadata.changedFiles ?? []) {
        pushRecent(cf.path);
      }
      for (const inf of msg.metadata.inspectedFiles ?? []) {
        pushRecent(inf);
      }
      for (const item of msg.metadata.timeline ?? []) {
        if (item.kind === 'tool_call') {
          for (const tp of item.targetPaths ?? []) {
            pushRecent(tp);
          }
        }
      }
    }
    for (const stream of Object.values(liveStreamsByRunId)) {
      if (stream.channelId !== selectedChannelId) continue;
      for (const ef of stream.editedFiles ?? []) {
        pushRecent(ef);
      }
      for (const inf of stream.inspectedFiles) {
        pushRecent(inf);
      }
    }

    return {
      recentFiles: recent,
      externalSessionFiles: extList,
      knownFiles: known,
      knownTopLevelDirs: topDirs,
    };
  }, [
    selectedWorkspaceId,
    selectedChannelId,
    rootEntriesByScope,
    workingTreeFiles,
    messagesByChannel,
    liveStreamsByRunId,
  ]);

  const isPlanReviewMode =
    hasChannelPlan &&
    effectivePlanId !== null &&
    effectiveScope === 'all_plan' &&
    activeSubtaskDiffId === null;
  const activeReviewDecisions =
    isPlanReviewMode &&
    reviewPlanId === effectivePlanId &&
    reviewWorkspaceId === selectedWorkspaceId &&
    reviewChannelId === effectiveChannelId
      ? reviewDecisions
      : {};
  const planReviewTotals = useMemo(
    () => (isPlanReviewMode ? computeReviewTotals(files, activeReviewDecisions) : null),
    [isPlanReviewMode, files, activeReviewDecisions],
  );
  const rawTotalAdd = effectiveScopedDiff?.totalAdditions ?? 0;
  const rawTotalDel = effectiveScopedDiff?.totalDeletions ?? 0;
  const hasRejectedReviewHunks = planReviewTotals !== null && planReviewTotals.rejected > 0;
  const totalAdd = hasRejectedReviewHunks ? planReviewTotals.add : rawTotalAdd;
  const totalDel = hasRejectedReviewHunks ? planReviewTotals.del : rawTotalDel;

  const scopeTabStatus =
    effectiveScopedDiff !== undefined
      ? 'ready'
      : effectiveDiffError !== null
        ? 'error'
        : effectiveLoadingDiff
          ? 'loading'
          : 'ready';
  const scopeTabMeta = formatScopeTabTitle({
    scope: effectiveScope,
    totalAdditions: totalAdd,
    totalDeletions: totalDel,
    subtaskTitle:
      activeSubtaskDiffId !== null ? (focusedSubtask?.title ?? activeSubtaskDiffId) : null,
    snapshotId: effectiveSnapshotId,
    status: scopeTabStatus,
    rawAdditions: rawTotalAdd,
    rawDeletions: rawTotalDel,
    rejectedCount: planReviewTotals?.rejected ?? 0,
    planReviewBasis: isPlanReviewMode && planReviewTotals !== null,
  });

  const handleRetryLoadDiff = useCallback(() => {
    if (selectedWorkspaceId === null || selectedWorkspace?.kind === 'virtual') {
      return;
    }
    setReloadNonce((n) => n + 1);
  }, [selectedWorkspaceId, selectedWorkspace?.kind]);

  return {
    effectiveScope,
    workspaceSnapshots,
    effectiveSnapshotId,
    focusedSubtask,
    activeSubtaskDiffId,
    reviewBindsCurrentPlan,
    effectiveScopedDiff,
    effectiveLoadingDiff,
    effectiveDiffError,
    setDiffError,
    planDiffNotice,
    files,
    planTouchedFiles,
    workingTreeFiles,
    availableRoleCodes,
    recentFiles,
    externalSessionFiles,
    knownFiles,
    knownTopLevelDirs,
    isPlanReviewMode,
    planReviewTotals,
    scopeTabMeta,
    recordUserScopeChoice,
    handleRetryLoadDiff,
  };
}
