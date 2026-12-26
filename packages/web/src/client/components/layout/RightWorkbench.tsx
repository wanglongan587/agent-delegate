import type { DiffScope, ScopedDiffResponse, WorktreeSnapshot } from '@agent-delegate/contracts';
import {
  ChevronLeft,
  FileCode,
  FileDiff,
  FileText,
  Layers,
  Maximize2,
  PanelRight,
  Plus,
  X,
} from 'lucide-react';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  isNarrowViewportNow,
  restoreFocusToVisibleTarget,
  useIsNarrowViewport,
} from '../../hooks/useStudioNavigation.js';
import { ApiClientError } from '../../shared/api/api-client.js';
import {
  adaptPlanDiffToScopedDiff,
  disambiguateFileTabLabels,
  formatScopeTabTitle,
  isValidPlanDiffPayload,
  isValidScopedDiffPayload,
} from '../../shared/lib/diff-adapter.js';
import { resolveDefaultDiffScope, resolvePlanMergeGate } from '../../shared/lib/diff-scope.js';
import { computeRawDiffTotals, computeReviewTotals } from '../../shared/lib/merge-gate.js';
import { isMarkdownFilePath } from '../../shared/lib/path-linkifier.js';
import { resolveChannelPlan } from '../../shared/lib/plan-selector.js';
import { getVocab } from '../../shared/lib/vocab.js';
import { makeScopedDiffKey, useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useReviewStore } from '../../stores/review-store.js';
import { useRoomCardsStore } from '../../features/rfc-room/model.js';
import { openSystemLogDock } from '../../stores/ui-actions.js';
import { planStatusWord } from '../../shared/lib/status-dict.js';
import {
  EMPTY_CHANNEL_WORKBENCH,
  useWorkbenchStore,
} from '../../stores/workbench-store.js';
import {
  EvidenceArtifactsTab,
  EvidencePlanTab,
  EvidenceTerminalTab,
  type EvidenceTabId,
} from '../workbench/EvidenceTabsBody.js';
import { FileExplorerSidebar } from '../workbench/FileExplorerSidebar.js';
import { FileWorkbenchViewer } from '../workbench/FileWorkbenchViewer.js';
import { Modal } from '../../shared/ui/Modal.js';
import { Popover } from '../../shared/ui/Popover.js';
import { QuickFilePickerPopover } from '../workbench/QuickFilePickerPopover.js';
import { SnapshotRestoreDialog } from '../workbench/SnapshotRestoreDialog.js';
import { WorktreeActionDialog } from '../workbench/WorktreeActionDialog.js';

export interface RightWorkbenchProps {
  readonly className?: string;
}

function cleanedPlanNotice(status: string | undefined): string {
  if (status === 'merged') {
    return '计划已合入 main，工作树已回收。';
  }
  if (status === 'cancelled') {
    return '计划已取消，工作树已回收。';
  }
  return '计划工作树已回收，改动以 main 为准。';
}

const MIN_DIFF_PANE_W = 340;
const MAX_DIFF_PANE_W = 680;
const OUTER_RESIZER_W = 5;

function defaultDiffPaneWidthForViewport(viewportWidth: number): number {
  return Number.isFinite(viewportWidth) && viewportWidth > 0 && viewportWidth <= 1319 ? 390 : 460;
}

export function computeMaxDiffPaneWidth(
  viewportWidth: number,
  sidebarCollapsed: boolean,
): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return MAX_DIFF_PANE_W;
  }
  const isCompact = viewportWidth <= 1319;
  const sidebarW = sidebarCollapsed ? 0 : isCompact ? 232 : 260;
  const centerMinW = isCompact ? 340 : 400;
  const available = Math.floor(viewportWidth - sidebarW - centerMinW - OUTER_RESIZER_W);
  return Math.max(MIN_DIFF_PANE_W, Math.min(MAX_DIFF_PANE_W, available));
}

export function RightWorkbench({ className }: RightWorkbenchProps): ReactElement {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const isNarrowViewport = useIsNarrowViewport();
  const isWorkbenchVisible = !diffPaneCollapsed || (isNarrowViewport && splitActivePane === 'diff');
  const diffPaneWidth = useAppStore((s) => s.diffPaneWidth);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const activeDiffSnapshotId = useAppStore((s) => s.activeDiffSnapshotId);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const scopedDiffFullByKey = useAppStore((s) => s.scopedDiffFullByKey);
  const scopedDiffStatOnlyByKey = useAppStore((s) => s.scopedDiffStatOnlyByKey);
  const worktreesByWorkspace = useAppStore((s) => s.worktreesByWorkspace);
  const diffViewMode = useAppStore((s) => s.diffViewMode);

  const setDiffPaneWidth = useAppStore((s) => s.setDiffPaneWidth);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setActiveDiffScope = useAppStore((s) => s.setActiveDiffScope);
  const setActiveDiffSnapshotId = useAppStore((s) => s.setActiveDiffSnapshotId);
  const setDiffViewMode = useAppStore((s) => s.setDiffViewMode);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);
  const loadWorkspaceWorktrees = useAppStore((s) => s.loadWorkspaceWorktrees);
  const restoreWorktreeSnapshot = useAppStore((s) => s.restoreWorktreeSnapshot);
  const revertDiff = useAppStore((s) => s.revertDiff);
  const undoDiff = useAppStore((s) => s.undoDiff);
  const applyWorkspace = useAppStore((s) => s.applyWorkspace);
  const discardChannelWorktree = useAppStore((s) => s.discardChannelWorktree);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);
  const loadPlanDiff = usePlanStore((s) => s.loadPlanDiff);
  const loadSubtaskDiff = usePlanStore((s) => s.loadSubtaskDiff);

  const reviewOpen = useReviewStore((s) => s.open);
  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewWorkspaceId = useReviewStore((s) => s.workspaceId);
  const reviewChannelId = useReviewStore((s) => s.channelId);
  const reviewDiff = useReviewStore((s) => s.diff);
  const reviewDecisions = useReviewStore((s) => s.decisions);
  const reviewReadiness = useReviewStore((s) => s.readiness);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const openSubtaskDrawer = useChatStore((s) => s.openSubtaskDrawer);
  const roomCardsByChannelId = useRoomCardsStore((s) => s.cardsByChannelId);
  const roomCardsLoadingByChannelId = useRoomCardsStore((s) => s.loadingByChannelId);
  const roomCardsErrorByChannelId = useRoomCardsStore((s) => s.errorByChannelId);
  const roomCardsCreatingByChannelId = useRoomCardsStore((s) => s.creatingByChannelId);
  const loadRoomCards = useRoomCardsStore((s) => s.loadCards);
  const createRoomCard = useRoomCardsStore((s) => s.createCard);

  const channelWbMap = useWorkbenchStore((s) => s.channels);
  const explorerOpen = useWorkbenchStore((s) => s.explorerOpen);
  const explorerWidth = useWorkbenchStore((s) => s.explorerWidth);
  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);
  const quickOpenPopoverOpen = useWorkbenchStore((s) => s.quickOpenPopoverOpen);
  const rootEntriesByScope = useWorkbenchStore((s) => s.rootEntriesByScope);
  const tabActivationNonce = useWorkbenchStore((s) => s.tabActivationNonce);
  const lastActivatedChannelId = useWorkbenchStore((s) => s.lastActivatedChannelId);

  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);
  const activateTab = useWorkbenchStore((s) => s.activateTab);
  const pinTab = useWorkbenchStore((s) => s.pinTab);
  const closeTab = useWorkbenchStore((s) => s.closeTab);
  const setChannelOpen = useWorkbenchStore((s) => s.setChannelOpen);
  const setExplorerOpen = useWorkbenchStore((s) => s.setExplorerOpen);
  const setExplorerWidth = useWorkbenchStore((s) => s.setExplorerWidth);
  const setWorkbenchMaximized = useWorkbenchStore((s) => s.setWorkbenchMaximized);
  const setQuickOpenPopoverOpen = useWorkbenchStore((s) => s.setQuickOpenPopoverOpen);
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

  const [draggingOuter, setDraggingOuter] = useState(false);
  const [draggingInner, setDraggingInner] = useState(false);
  const [hasCustomWidth, setHasCustomWidth] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof globalThis.window !== 'undefined' ? globalThis.window.innerWidth : 1440,
  );
  const activeTabBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevCompactExplorerRef = useRef<boolean | null>(null);

  useEffect(() => {
    if (typeof globalThis.window === 'undefined') {
      return;
    }
    const syncViewportWidth = (): void => {
      setViewportWidth(globalThis.window.innerWidth);
    };
    syncViewportWidth();
    globalThis.window.addEventListener('resize', syncViewportWidth);
    return () => {
      globalThis.window.removeEventListener('resize', syncViewportWidth);
    };
  }, []);

  const maxDiffPaneWidth = computeMaxDiffPaneWidth(viewportWidth, sidebarCollapsed);
  const effectiveDiffPaneWidth = Math.max(
    MIN_DIFF_PANE_W,
    Math.min(maxDiffPaneWidth, diffPaneWidth),
  );

  // On viewports <= 1279px, ensure explorer stays collapsed when crossing breakpoint
  useEffect(() => {
    if (
      typeof globalThis.window === 'undefined' ||
      typeof globalThis.window.matchMedia !== 'function'
    ) {
      return;
    }
    const mql = globalThis.window.matchMedia('(max-width: 1279px)');
    const syncCompact = (isCompact: boolean): void => {
      if (prevCompactExplorerRef.current === isCompact) {
        return;
      }
      prevCompactExplorerRef.current = isCompact;
      if (isCompact) {
        useWorkbenchStore.setState({ explorerOpen: false });
      }
    };
    syncCompact(mql.matches);
    const onChange = (ev: MediaQueryListEvent): void => syncCompact(ev.matches);
    const onResize = (): void => syncCompact(mql.matches);
    mql.addEventListener?.('change', onChange);
    globalThis.window.addEventListener('resize', onResize);
    return () => {
      mql.removeEventListener?.('change', onChange);
      globalThis.window.removeEventListener('resize', onResize);
    };
  }, []);

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );
  const vocab = useMemo(() => getVocab(selectedWorkspace), [selectedWorkspace]);

  const activeChannel = useMemo(() => {
    if (selectedWorkspaceId === null || selectedChannelId === null) {
      return null;
    }
    return (
      (channelsByWorkspace[selectedWorkspaceId] ?? []).find((c) => c.id === selectedChannelId) ??
      null
    );
  }, [channelsByWorkspace, selectedWorkspaceId, selectedChannelId]);

  const effectiveChannelId = activeChannel?.id ?? null;
  const channelKey = effectiveChannelId ?? '__default__';
  const channelWb = channelWbMap[channelKey] ?? EMPTY_CHANNEL_WORKBENCH;
  const activeTab = useMemo(
    () => channelWb.tabs.find((t) => t.id === channelWb.activeTabId) ?? channelWb.tabs[0] ?? null,
    [channelWb.tabs, channelWb.activeTabId],
  );
  const disambiguatedTabLabels = useMemo(
    () => disambiguateFileTabLabels(channelWb.tabs),
    [channelWb.tabs],
  );

  const [evidenceTab, setEvidenceTab] = useState<EvidenceTabId>(() => {
    if (activeTab?.kind === 'file') {
      return activeTab.mode === 'diff' ? 'changes' : 'files';
    }
    if (
      activeTab?.kind === 'all_changes' &&
      (activeChannel?.type !== 'group' ||
        (tabActivationNonce > 0 && lastActivatedChannelId === channelKey))
    ) {
      return 'changes';
    }
    return activeChannel?.type === 'group' ? 'artifacts' : 'changes';
  });
  const prevChannelIdRef = useRef<string | undefined>(activeChannel?.id);
  const lastSyncedActivationNonceRef = useRef<number>(tabActivationNonce);
  const pendingActivationTab: EvidenceTabId | null =
    tabActivationNonce !== lastSyncedActivationNonceRef.current &&
    lastActivatedChannelId === channelKey &&
    activeTab !== null
      ? activeTab.kind === 'file'
        ? activeTab.mode === 'diff'
          ? 'changes'
          : 'files'
        : activeTab.kind === 'all_changes'
          ? 'changes'
          : null
      : null;
  const activeEvidenceTab: EvidenceTabId = pendingActivationTab ?? evidenceTab;

  // Scroll newly selected tab into view & keep v6 Evidence Tab aligned with active tab intent and channel switches
  useEffect(() => {
    const el = activeTabBtnRef.current;
    if (el !== null && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    const channelChanged = prevChannelIdRef.current !== activeChannel?.id;
    const activationChanged = tabActivationNonce !== lastSyncedActivationNonceRef.current;
    prevChannelIdRef.current = activeChannel?.id;
    lastSyncedActivationNonceRef.current = tabActivationNonce;

    if (activationChanged && lastActivatedChannelId === channelKey && activeTab !== null) {
      if (activeTab.kind === 'file') {
        setEvidenceTab(activeTab.mode === 'diff' ? 'changes' : 'files');
      } else if (activeTab.kind === 'all_changes') {
        setEvidenceTab('changes');
      }
      return;
    }

    if (channelChanged) {
      if (activeChannel?.type === 'group') {
        setEvidenceTab('artifacts');
      } else if (activeTab?.kind === 'file') {
        setEvidenceTab(activeTab.mode === 'diff' ? 'changes' : 'files');
      } else {
        setEvidenceTab((prev) => (prev === 'artifacts' ? 'changes' : prev));
      }
    }
  }, [
    activeTab,
    activeChannel?.id,
    activeChannel?.type,
    channelKey,
    tabActivationNonce,
    lastActivatedChannelId,
  ]);

  function handleSelectEvidenceTab(nextTab: EvidenceTabId): void {
    setEvidenceTab(nextTab);
    if (nextTab === 'changes' && effectiveChannelId !== null) {
      openAllChangesTab(effectiveChannelId);
    } else if (nextTab === 'files') {
      const alreadyViewingContent = activeTab?.kind === 'file' && activeTab.mode !== 'diff';
      if (!alreadyViewingContent) {
        const contentTab = [...channelWb.tabs]
          .reverse()
          .find((t) => t.kind === 'file' && t.mode !== 'diff');
        if (contentTab !== undefined) {
          activateTab(channelKey, contentTab.id);
        }
      }
    }
  }

  useEffect(() => {
    setPendingWorktreeAction(null);
    setWorktreeActionError(null);
    setPendingRevertTarget(null);
    setLastRevertUndo(null);
    standaloneActionLockRef.current = false;
  }, [selectedWorkspaceId, selectedChannelId]);

  // Load requirement cards when viewing Artifacts tab (source for group rooms, target for planner threads)
  useEffect(() => {
    if (activeChannel === null || !isWorkbenchVisible || activeEvidenceTab !== 'artifacts') {
      return;
    }
    const chId = activeChannel.id;
    const role = activeChannel.type === 'group' ? 'source' : 'target';
    const cards = roomCardsByChannelId[chId];
    const loading = roomCardsLoadingByChannelId[chId] ?? false;
    const error = roomCardsErrorByChannelId[chId] ?? null;
    if (cards === undefined && !loading && error === null) {
      void loadRoomCards(chId, role);
    }
  }, [
    activeChannel,
    isWorkbenchVisible,
    activeEvidenceTab,
    roomCardsByChannelId,
    roomCardsLoadingByChannelId,
    roomCardsErrorByChannelId,
    loadRoomCards,
  ]);

  const rosterMap = useMemo(() => {
    const map = new Map<string, (typeof rosterAgents)[number]>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

  const resolvedPlan = useMemo(
    () =>
      resolveChannelPlan({
        workspaceId: selectedWorkspaceId,
        channelId: activeChannel?.id ?? null,
        channelsByWorkspace,
        plansByWorkspace,
        planDetailsById,
      }),
    [selectedWorkspaceId, activeChannel?.id, channelsByWorkspace, plansByWorkspace, planDetailsById],
  );
  const effectivePlanId = resolvedPlan.planId;
  const activeDetail = resolvedPlan.detail;
  const activePlan = resolvedPlan.plan;

  const hasChannelPlan =
    effectivePlanId !== null && activePlan !== null && activePlan.status !== 'cancelled';
  const channelHasAnyPlanRef =
    effectivePlanId !== null ||
    (activeChannel?.type === 'planner' && activeChannel.activePlanId !== null);

  // Restore per-channel default/explicit scope when switching channels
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

  const workspaceSnapshots = useMemo(() => {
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
      ? makeScopedDiffKey(selectedWorkspaceId, effectiveScope, selectedChannelId ?? '', scopedKeyExtra)
      : null;
  const workingTreeKey =
    selectedWorkspaceId !== null
      ? makeScopedDiffKey(selectedWorkspaceId, 'working_tree', selectedChannelId ?? '')
      : null;

  // Read ONLY full diff entries (never treat statOnly summary as full diff hunks)
  const resolveFullScopedDiff = (key: string | null): ScopedDiffResponse | undefined => {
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
  };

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

  // Load target subtask diff whenever a subtask filter is active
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
        if (cancelled) {
          return;
        }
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
        if (cancelled) {
          return;
        }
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
      : currentScopedDiff ??
        (effectiveScope === 'all_plan' && reviewBindsCurrentPlan && reviewDiff !== null
          ? reviewDiff
          : undefined);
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

  // Load full diff (statOnly: false) for workspace / last_turn / plan / snapshot scopes.
  // Concurrent identical reads deduplicate via diff-adapter; late responses from previous scopes are discarded.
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
          if (cancelled || diffReqTokenRef.current !== reqToken) {
            return;
          }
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
              targetPath: activePlan?.integrationWorktreePath ?? selectedWorkspace?.repoPath ?? null,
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

  const files = effectiveScopedDiff?.files ?? [];
  const planDiffCacheKey =
    selectedWorkspaceId !== null && hasChannelPlan && effectivePlanId !== null
      ? makeScopedDiffKey(selectedWorkspaceId, 'all_plan', selectedChannelId ?? '', {
          planId: effectivePlanId,
        })
      : null;
  const planTouchedFiles = useMemo(() => {
    if (!hasChannelPlan) {
      return [];
    }
    const planFull = resolveFullScopedDiff(planDiffCacheKey);
    if (planFull !== undefined) {
      return planFull.files;
    }
    if (effectiveScope === 'all_plan' && activeSubtaskDiffId === null) {
      return files;
    }
    return reviewBindsCurrentPlan && reviewDiff !== null ? reviewDiff.files : [];
  }, [
    hasChannelPlan,
    planDiffCacheKey,
    scopedDiffFullByKey,
    scopedDiffsByKey,
    scopedDiffStatOnlyByKey,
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

  const rosterRoleNamesByCode = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of rosterAgents) {
      if (agent.monogram) {
        map.set(agent.monogram, agent.displayName);
      }
    }
    return map;
  }, [rosterAgents]);
  const effectiveRoot = effectiveScopedDiff?.targetPath ?? selectedWorkspace?.repoPath ?? null;

  // Session files for Quick Open & virtual workspace external files list & backtick chip knownFiles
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

  const planMergeGate = hasChannelPlan
    ? resolvePlanMergeGate(activePlan?.status ?? null, files.length)
    : null;
  const planLifecycleNotice =
    activePlan?.status === 'merged'
      ? '计划已合入 main，工作树已回收。'
      : activePlan?.status === 'cancelled'
        ? '计划已取消，工作树已回收。'
        : null;
  const canMergeWorktree =
    isWorktreeChannel &&
    !hasChannelPlan &&
    !channelHasAnyPlanRef &&
    effectiveSnapshotId === null &&
    activeChannel !== null &&
    selectedWorkspace !== null &&
    !applying &&
    !discarding &&
    !mutatingPlan &&
    workingTreeFiles.length > 0;
  const canDiscardWorktree =
    isWorktreeChannel &&
    !hasChannelPlan &&
    !channelHasAnyPlanRef &&
    effectiveSnapshotId === null &&
    activeChannel !== null &&
    selectedWorkspace !== null &&
    !applying &&
    !discarding &&
    !mutatingPlan &&
    workingTreeFiles.length > 0;

  function handleOuterPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    setDraggingOuter(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleOuterPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!draggingOuter || typeof globalThis.window === 'undefined') {
      return;
    }
    const rawWidth = globalThis.window.innerWidth - event.clientX;
    const clampedWidth = Math.max(MIN_DIFF_PANE_W, Math.min(maxDiffPaneWidth, rawWidth));
    setHasCustomWidth(true);
    setDiffPaneWidth(clampedWidth);
  }

  function handleOuterPointerUp(): void {
    setDraggingOuter(false);
  }

  function handleOuterKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const step = event.shiftKey ? 48 : 16;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setHasCustomWidth(true);
      setDiffPaneWidth(Math.min(maxDiffPaneWidth, effectiveDiffPaneWidth + step));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setHasCustomWidth(true);
      setDiffPaneWidth(Math.max(MIN_DIFF_PANE_W, effectiveDiffPaneWidth - step));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHasCustomWidth(true);
      setDiffPaneWidth(MIN_DIFF_PANE_W);
    } else if (event.key === 'End') {
      event.preventDefault();
      setHasCustomWidth(true);
      setDiffPaneWidth(maxDiffPaneWidth);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      setHasCustomWidth(false);
      setDiffPaneWidth(defaultDiffPaneWidthForViewport(viewportWidth));
    }
  }

  function handleInnerPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    setDraggingInner(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleInnerPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!draggingInner || typeof globalThis.window === 'undefined') {
      return;
    }
    const nextWidth = globalThis.window.innerWidth - event.clientX;
    setExplorerWidth(nextWidth);
  }

  function handleInnerPointerUp(): void {
    setDraggingInner(false);
  }

  function handleInnerKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const step = event.shiftKey ? 40 : 16;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setExplorerWidth(explorerWidth + step);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setExplorerWidth(explorerWidth - step);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      setExplorerWidth(244);
    }
  }

  function handleCollapseWorkbench(): void {
    const app = useAppStore.getState();
    const closingNarrowDiff = isNarrowViewportNow() || app.splitActivePane === 'diff';
    if (useReviewStore.getState().open) {
      useReviewStore.getState().closeReview();
    }
    setWorkbenchMaximized(false);
    setQuickOpenPopoverOpen(false);
    if (selectedChannelId !== null) {
      setChannelOpen(selectedChannelId, false);
    }
    setDiffPaneCollapsed(true);
    if (closingNarrowDiff) {
      app.setSplitActivePane('stream');
      restoreFocusToVisibleTarget(
        null,
        '#center-header #split-pane-switch button:last-child, #center-header #split-pane-switch button, #center-header #btn-toggle-sidebar',
      );
    } else {
      restoreFocusToVisibleTarget(
        null,
        '#center-header #btn-toggle-diff, #center-header #btn-toggle-workbench, #center-header #btn-toggle-sidebar',
      );
    }
  }

  function handleMergeWorktree(): void {
    if (!canMergeWorktree || selectedWorkspaceId === null || activeChannel === null) {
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
    if (!canDiscardWorktree || selectedWorkspaceId === null || activeChannel === null) {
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

  function handleRetryLoadDiff(): void {
    if (selectedWorkspaceId === null || selectedWorkspace?.kind === 'virtual') {
      return;
    }
    setReloadNonce((n) => n + 1);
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
    if (trimmedKey.length === 0) {
      return;
    }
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
      const revertTitle = trimmedKey === '__file__' ? `已${vocab.revertLabel}` : `已${vocab.revertLabel}变更块`;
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
    if (trimmedKey.length === 0) {
      return;
    }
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
  const activeFilePath =
    activeTab !== null && activeTab.kind === 'file' ? activeTab.path : null;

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
    subtaskTitle: activeSubtaskDiffId !== null ? (focusedSubtask?.title ?? activeSubtaskDiffId) : null,
    snapshotId: effectiveSnapshotId,
    status: scopeTabStatus,
    rawAdditions: rawTotalAdd,
    rawDeletions: rawTotalDel,
    rejectedCount: planReviewTotals?.rejected ?? 0,
    planReviewBasis: isPlanReviewMode && planReviewTotals !== null,
  });
  const explorerOverviewLabel =
    scopeTabMeta.scopeName === '全部更改' ? '所有更改' : scopeTabMeta.scopeName;

  // Show empty Quick Open only when user explicitly opened workbench with 0 tabs on a clean channel
  const forceEmptyQuickOpen = channelWb.open && channelWb.tabs.length === 0;
  const visibleSubTabs =
    activeEvidenceTab === 'changes'
      ? channelWb.tabs.filter((t) => t.kind === 'all_changes' || t.mode === 'diff')
      : activeEvidenceTab === 'files'
        ? channelWb.tabs.filter((t) => t.kind === 'file' && t.mode !== 'diff')
        : channelWb.tabs;
  const hideChangesSingleTopbar =
    activeEvidenceTab === 'changes' &&
    (visibleSubTabs.length === 0 ||
      (visibleSubTabs.length === 1 && visibleSubTabs[0]!.kind === 'all_changes'));
  const showSingleFileDiffInChanges =
    !workbenchMaximized &&
    activeEvidenceTab === 'changes' &&
    activeTab?.kind === 'file' &&
    activeTab.mode === 'diff';
  const showSingleFileContentInFiles =
    !workbenchMaximized &&
    activeEvidenceTab === 'files' &&
    activeTab?.kind === 'file' &&
    activeTab.mode !== 'diff';
  const resolvedViewerTab = workbenchMaximized
    ? activeTab
    : activeEvidenceTab === 'changes'
      ? showSingleFileDiffInChanges
        ? activeTab
        : null
      : activeEvidenceTab === 'files'
        ? showSingleFileContentInFiles
          ? activeTab
          : null
        : activeTab;
  const resolvedForceEmptyQuickOpen =
    !workbenchMaximized && activeEvidenceTab === 'changes'
      ? false
      : !workbenchMaximized && activeEvidenceTab === 'files'
        ? resolvedViewerTab === null
        : forceEmptyQuickOpen;

  return (
    <>
      <div
        id="pane-resizer"
        className={`pane-resizer${diffPaneCollapsed || workbenchMaximized ? ' is-hidden' : ''}${draggingOuter ? ' is-dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽或方向键调整右侧文件工作台宽度"
        aria-valuemin={MIN_DIFF_PANE_W}
        aria-valuemax={maxDiffPaneWidth}
        aria-valuenow={effectiveDiffPaneWidth}
        tabIndex={diffPaneCollapsed || workbenchMaximized ? -1 : 0}
        onPointerDown={handleOuterPointerDown}
        onPointerMove={handleOuterPointerMove}
        onPointerUp={handleOuterPointerUp}
        onDoubleClick={() => {
          setHasCustomWidth(false);
          setDiffPaneWidth(defaultDiffPaneWidthForViewport(viewportWidth));
        }}
        onKeyDown={handleOuterKeyDown}
      />

      <aside
        id="diff-pane"
        className={`diff-pane right-workbench${diffPaneCollapsed ? ' is-collapsed' : ''}${workbenchMaximized ? ' is-maximized' : ''}${explorerOpen ? ' has-explorer' : ''}${className ? ` ${className}` : ''}`}
        style={
          hasCustomWidth && !workbenchMaximized && !explorerOpen && viewportWidth >= 1024
            ? ({
                width: `${effectiveDiffPaneWidth}px`,
                '--diffpane-w': `${effectiveDiffPaneWidth}px`,
              } as Record<string, string>)
            : undefined
        }
        aria-label="右侧文件与代码审阅工作台"
      >
        {/* Presence v6 Evidence Header (Full-Width Review Head OR 5-Tab Evidence Bench) */}
        <div className={workbenchMaximized ? 'v6-ev-full-head' : 'v6-ev-head'}>
          {workbenchMaximized ? (
            <>
              <strong className="truncate">
                {activePlan?.title ?? selectedWorkspace?.name ?? vocab.paneTitle}
              </strong>
              {activePlan !== null ? (
                <span
                  className={`chip${
                    activePlan.status === 'ready_to_merge'
                      ? ' chip--attend'
                      : activePlan.status === 'merged'
                        ? ' chip--add'
                        : ''
                  }`}
                >
                  {planStatusWord(activePlan.status)}
                </span>
              ) : null}
              <span className="v6-ev-head-spacer" />
              {isPlanReviewMode && planReviewTotals !== null ? (
                <span className="v6-ev-full-progress muted">
                  <span>
                    全计划已审 {planReviewTotals.all - planReviewTotals.pending} /{' '}
                    {planReviewTotals.all}
                  </span>
                  <progress
                    aria-label="审阅进度"
                    value={planReviewTotals.all - planReviewTotals.pending}
                    max={Math.max(1, planReviewTotals.all)}
                  />
                </span>
              ) : null}
            </>
          ) : (
            <>
              <div className="v6-ev-tabs" role="tablist" aria-label="证据台视图">
                {(
                  [
                    ['plan', '计划'],
                    ['changes', '变更'],
                    ['files', '文件'],
                    ['terminal', '终端'],
                    ['artifacts', '产物'],
                  ] as const
                ).map(([tabId, label], tabIndex, allTabs) => (
                  <button
                    key={tabId}
                    type="button"
                    role="tab"
                    className="v6-ev-tab"
                    aria-selected={activeEvidenceTab === tabId}
                    tabIndex={activeEvidenceTab === tabId ? 0 : -1}
                    data-ev-tab={tabId}
                    onClick={() => handleSelectEvidenceTab(tabId)}
                    onKeyDown={(ev: ReactKeyboardEvent<HTMLButtonElement>) => {
                      let nextIdx: number | null = null;
                      if (ev.key === 'ArrowRight') nextIdx = (tabIndex + 1) % allTabs.length;
                      else if (ev.key === 'ArrowLeft') nextIdx = (tabIndex - 1 + allTabs.length) % allTabs.length;
                      else if (ev.key === 'Home') nextIdx = 0;
                      else if (ev.key === 'End') nextIdx = allTabs.length - 1;
                      if (nextIdx === null) return;
                      ev.preventDefault();
                      const nextTab = allTabs[nextIdx]![0];
                      handleSelectEvidenceTab(nextTab);
                      const tablist = ev.currentTarget.closest('[role="tablist"]');
                      tablist?.querySelector<HTMLButtonElement>(`[data-ev-tab="${nextTab}"]`)?.focus();
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="v6-ev-head-spacer" />
            </>
          )}
          <button
            id="btn-wb-maximize"
            type="button"
            className={workbenchMaximized ? 'btn btn--sm v6-ev-back-btn' : 'wb-icon-btn v6-ev-max-quiet'}
            title={workbenchMaximized ? '返回对话 (Esc)' : '全宽审阅'}
            aria-label={workbenchMaximized ? '返回对话' : '最大化查看器'}
            aria-pressed={workbenchMaximized}
            onClick={() => {
              if (workbenchMaximized) {
                if (useReviewStore.getState().open) {
                  useReviewStore.getState().closeReview();
                } else {
                  setWorkbenchMaximized(false);
                }
                if (isNarrowViewportNow()) {
                  setDiffPaneCollapsed(true, { explicit: false });
                  useAppStore.getState().setSplitActivePane('stream');
                }
                restoreFocusToVisibleTarget(
                  null,
                  '#center-pane textarea, #center-header #btn-toggle-sidebar, #btn-sidebar-search',
                );
              } else if (
                hasChannelPlan &&
                effectivePlanId !== null &&
                selectedWorkspaceId !== null
              ) {
                void useReviewStore
                  .getState()
                  .openReview(effectivePlanId, selectedWorkspaceId, effectiveChannelId, {
                    maximize: true,
                  });
              } else {
                setDiffPaneCollapsed(false, { explicit: false });
                if (isNarrowViewportNow()) {
                  useAppStore.getState().setSplitActivePane('diff');
                }
                setWorkbenchMaximized(true);
              }
            }}
          >
            {workbenchMaximized ? (
              <>
                <ChevronLeft size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>返回对话</span>
              </>
            ) : (
              <Maximize2 size={14} strokeWidth={1.6} />
            )}
          </button>
          <button
            id="btn-wb-close"
            type="button"
            className={workbenchMaximized ? 'btn btn--sm btn--ghost v6-ev-esc-btn' : 'wb-icon-btn'}
            title={workbenchMaximized ? '退出全宽审阅 (Esc)' : '收起证据台'}
            aria-label={workbenchMaximized ? '退出全宽审阅' : '收起代码变更面板'}
            onClick={() => {
              if (workbenchMaximized) {
                if (useReviewStore.getState().open) {
                  useReviewStore.getState().closeReview();
                } else {
                  setWorkbenchMaximized(false);
                }
                if (isNarrowViewportNow()) {
                  setDiffPaneCollapsed(true, { explicit: false });
                  useAppStore.getState().setSplitActivePane('stream');
                }
                restoreFocusToVisibleTarget(
                  null,
                  '#center-pane textarea, #center-header #btn-toggle-sidebar, #btn-sidebar-search',
                );
              } else {
                handleCollapseWorkbench();
              }
            }}
          >
            {workbenchMaximized ? 'Esc' : <X size={14} strokeWidth={1.6} />}
          </button>
        </div>

        {/* Scope & file tabs sub-bar shown for Changes and Files views */}
        {!workbenchMaximized && (activeEvidenceTab === 'changes' || activeEvidenceTab === 'files') ? (
          <div
            className={`wb-topbar wb-topbar--files${
              activeEvidenceTab === 'changes'
                ? hideChangesSingleTopbar
                  ? ' wb-topbar--changes wb-topbar--changes-single'
                  : ' wb-topbar--changes'
                : ''
            }`}
          >
            <div className="wb-tabs-strip">
              <div className="wb-tablist" role="tablist" aria-label="已打开的工作台标签">
                {visibleSubTabs.map((tab, tabIdx) => {
                  const isSelected = activeTab?.id === tab.id;
                  const isPreview = tab.kind === 'file' && !tab.pinned;
                  const label =
                    tab.kind === 'all_changes'
                      ? scopeTabMeta.label
                      : (disambiguatedTabLabels.get(tab.id) ?? tab.displayPath);
                  const tooltip = tab.kind === 'all_changes' ? scopeTabMeta.title : tab.displayPath;
                  return (
                    <div
                      key={tab.id}
                      className={`wb-tab-shell${isSelected ? ' is-selected' : ''}${isPreview ? ' is-preview' : ''}`}
                    >
                      <button
                        ref={isSelected ? activeTabBtnRef : null}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        tabIndex={isSelected ? 0 : -1}
                        className="wb-tab-btn"
                        title={tooltip}
                        data-tab-id={tab.id}
                        data-tab-path={tab.kind === 'file' ? tab.path : undefined}
                        onClick={() => activateTab(channelKey, tab.id)}
                        onKeyDown={(ev: ReactKeyboardEvent<HTMLButtonElement>) => {
                          if (visibleSubTabs.length === 0) return;
                          let nextIdx: number | null = null;
                          if (ev.key === 'ArrowRight') nextIdx = (tabIdx + 1) % visibleSubTabs.length;
                          else if (ev.key === 'ArrowLeft') nextIdx = (tabIdx - 1 + visibleSubTabs.length) % visibleSubTabs.length;
                          else if (ev.key === 'Home') nextIdx = 0;
                          else if (ev.key === 'End') nextIdx = visibleSubTabs.length - 1;
                          if (nextIdx === null) return;
                          ev.preventDefault();
                          const nextTab = visibleSubTabs[nextIdx]!;
                          activateTab(channelKey, nextTab.id);
                          const tablist = ev.currentTarget.closest('[role="tablist"]');
                          const buttons = tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                          buttons?.[nextIdx]?.focus();
                        }}
                        onDoubleClick={() => {
                          if (tab.kind === 'file' && !tab.pinned) {
                            pinTab(channelKey, tab.id);
                          }
                        }}
                        onAuxClick={(ev: ReactMouseEvent<HTMLButtonElement>) => {
                          if (ev.button === 1) {
                            ev.preventDefault();
                            closeTab(channelKey, tab.id);
                          }
                        }}
                      >
                        {tab.kind === 'all_changes' ? (
                          <Layers size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                        ) : tab.mode === 'diff' ? (
                          <FileDiff size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                        ) : isMarkdownFilePath(tab.path) ? (
                          <FileText size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                        ) : (
                          <FileCode size={13} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
                        )}
                        <span className="wb-tab-label">{label}</span>
                      </button>
                      <button
                        type="button"
                        className="wb-tab-close"
                        aria-label={`关闭标签 ${label}`}
                        title="关闭标签"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          closeTab(channelKey, tab.id);
                        }}
                      >
                        <X size={12} strokeWidth={1.6} />
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="wb-quick-open-anchor">
                <Popover
                  open={quickOpenPopoverOpen}
                  align="end"
                  side="bottom"
                  width={380}
                  className="quick-open-popover-portal"
                  onOpenChange={(open) => setQuickOpenPopoverOpen(open)}
                  trigger={
                    <button
                      id="btn-wb-quick-open"
                      type="button"
                      className={`wb-icon-btn${quickOpenPopoverOpen ? ' is-active' : ''}`}
                      title="快速打开文件"
                      aria-label="快速打开文件"
                      aria-expanded={quickOpenPopoverOpen}
                      onClick={() => setQuickOpenPopoverOpen(!quickOpenPopoverOpen)}
                    >
                      <Plus size={14} strokeWidth={1.7} />
                    </button>
                  }
                >
                  <QuickFilePickerPopover
                    workspaceId={selectedWorkspaceId}
                    channelId={selectedChannelId}
                    workspaceKind={selectedWorkspace?.kind ?? null}
                    recentFiles={recentFiles}
                    onSelectFile={(filePath) => {
                      openFileTab({
                        channelId: channelKey,
                        workspaceId: selectedWorkspaceId ?? undefined,
                        path: filePath,
                        intent: 'content',
                        source: 'quick_open',
                        pin: true,
                        effectiveRoot,
                      });
                    }}
                    onClose={() => {
                      setQuickOpenPopoverOpen(false);
                      globalThis.document.getElementById('btn-wb-quick-open')?.focus();
                    }}
                  />
                </Popover>
              </div>
            </div>

            <div className="wb-window-controls">
              <button
                id="btn-wb-toggle-explorer"
                type="button"
                className={`wb-explorer-toggle-btn${explorerOpen ? ' is-active' : ''}`}
                title={explorerOpen ? '收起文件树侧栏' : '按需展开文件树侧栏'}
                aria-label={explorerOpen ? '收起文件树侧栏' : '展开文件树侧栏'}
                aria-pressed={explorerOpen}
                onClick={() => setExplorerOpen(!explorerOpen)}
              >
                <PanelRight size={14} strokeWidth={1.6} />
                {workingTreeFiles.length > 0 ? (
                  <span className="wb-explorer-count mono">{workingTreeFiles.length}</span>
                ) : null}
              </button>
            </div>
          </div>
        ) : null}

        {/* Dual-Column Body: Evidence Tab Content / Full-Width Review + File Explorer */}
        <div className="wb-body">
          <div className="wb-viewer-col">
            {!workbenchMaximized && activeEvidenceTab === 'plan' ? (
              <EvidencePlanTab
                plan={activePlan}
                detail={activeDetail}
                rosterMap={rosterMap}
                scopedDiff={effectiveScopedDiff}
                readiness={reviewPlanId === effectivePlanId ? reviewReadiness : null}
                onOpenSubtask={(subId) => openSubtaskDrawer(subId)}
                onViewSubtaskDiff={(subId) => {
                  setActiveDiffScope('all_plan');
                  selectSubtask(subId);
                  setEvidenceTab('changes');
                  if (effectiveChannelId !== null) {
                    openAllChangesTab(effectiveChannelId);
                  }
                }}
                onJumpToChanges={() => {
                  setEvidenceTab('changes');
                  if (effectiveChannelId !== null) {
                    openAllChangesTab(effectiveChannelId);
                  }
                }}
                onEnterFullReview={() => {
                  if (hasChannelPlan && effectivePlanId !== null && selectedWorkspaceId !== null) {
                    void useReviewStore
                      .getState()
                      .openReview(effectivePlanId, selectedWorkspaceId, effectiveChannelId, {
                        maximize: true,
                      });
                  }
                }}
              />
            ) : !workbenchMaximized && activeEvidenceTab === 'terminal' ? (
              <EvidenceTerminalTab
                detail={activeDetail}
                messages={selectedChannelId !== null ? (messagesByChannel[selectedChannelId] ?? []) : []}
                liveStreams={Object.values(liveStreamsByRunId).filter(
                  (s) => s.channelId === selectedChannelId,
                )}
              />
            ) : !workbenchMaximized && activeEvidenceTab === 'artifacts' ? (
              <EvidenceArtifactsTab
                isRoom={activeChannel?.type === 'group'}
                workspaceId={selectedWorkspaceId}
                channelId={effectiveChannelId}
                cards={effectiveChannelId !== null ? (roomCardsByChannelId[effectiveChannelId] ?? []) : []}
                cardsLoading={
                  effectiveChannelId !== null
                    ? (roomCardsLoadingByChannelId[effectiveChannelId] ?? false)
                    : false
                }
                cardsError={
                  effectiveChannelId !== null
                    ? (roomCardsErrorByChannelId[effectiveChannelId] ?? null)
                    : null
                }
                canCreateCard={
                  activeChannel !== null &&
                  (messagesByChannel[activeChannel.id] ?? []).some((m) => m.senderType === 'user')
                }
                creatingCard={
                  effectiveChannelId !== null
                    ? (roomCardsCreatingByChannelId[effectiveChannelId] ?? false)
                    : false
                }
                onRetryLoadCards={() => {
                  if (activeChannel !== null) {
                    void loadRoomCards(
                      activeChannel.id,
                      activeChannel.type === 'group' ? 'source' : 'target',
                    );
                  }
                }}
                onCreateCard={() => {
                  if (activeChannel !== null) {
                    void createRoomCard(activeChannel.id);
                  }
                }}
                onOpenTargetChannel={(targetChannelId) => {
                  useAppStore.getState().requestGuardedAction(() => {
                    void useChatStore
                      .getState()
                      .selectChannel(targetChannelId)
                      .catch((err) => {
                        pushNotification(
                          'warning',
                          '无法打开转交后的频道',
                          err instanceof Error ? err.message : '目标频道可能已被删除或暂不可用。',
                        );
                      });
                  });
                }}
                plan={activePlan}
                detail={activeDetail}
              />
            ) : (
            <FileWorkbenchViewer
              workspace={selectedWorkspace}
              channelId={effectiveChannelId}
              vocab={vocab}
              activeTab={resolvedViewerTab}
              forceEmptyQuickOpen={resolvedForceEmptyQuickOpen}
              isCompactSidebar={!workbenchMaximized && activeEvidenceTab === 'changes'}
              onOpenAllChanges={() => openAllChangesTab(channelKey)}
              onEnterFullReview={(focusFilePath) => {
                if (hasChannelPlan && effectivePlanId !== null && selectedWorkspaceId !== null) {
                  void useReviewStore
                    .getState()
                    .openReview(effectivePlanId, selectedWorkspaceId, effectiveChannelId, {
                      focusFilePath: focusFilePath ?? null,
                      maximize: true,
                    });
                } else {
                  if (focusFilePath) {
                    useAppStore.getState().setFocusedDiffFilePath(focusFilePath);
                  }
                  setDiffPaneCollapsed(false, { explicit: false });
                  if (isNarrowViewportNow()) {
                    useAppStore.getState().setSplitActivePane('diff');
                  }
                  setWorkbenchMaximized(true);
                }
              }}
              recentFiles={recentFiles}
              knownFiles={knownFiles}
              knownTopLevelDirs={knownTopLevelDirs}
              scopedDiff={effectiveScopedDiff}
              activeDiffScope={effectiveScope}
              activeSubtaskId={activeSubtaskDiffId}
              activeSubtaskTitle={focusedSubtask?.title ?? null}
              activeSnapshotId={effectiveSnapshotId}
              worktreeSnapshots={workspaceSnapshots}
              diffViewMode={diffViewMode}
              focusedDiffFilePath={focusedDiffFilePath}
              loadingDiff={effectiveLoadingDiff}
              diffError={effectiveDiffError}
              hasActivePlan={hasChannelPlan}
              planDiffNotice={
                activeSubtaskDiffId !== null ? null : (planDiffNotice ?? planLifecycleNotice)
              }
              mergeGateReason={planMergeGate?.reason ?? null}
              onOpenSystemLog={openSystemLogDock}
              pendingMarkKey={pendingMarkKey}
              activePlanDetail={activeDetail}
              activePlan={activePlan}
              activePlanId={effectivePlanId}
              availableRoleCodes={availableRoleCodes}
              rosterRoleNamesByCode={rosterRoleNamesByCode}
              revertUndoToast={
                lastRevertUndo !== null &&
                lastRevertUndo.workspaceId === selectedWorkspaceId &&
                lastRevertUndo.channelId === selectedChannelId
                  ? {
                      filePath: lastRevertUndo.filePath,
                      hunkKey: lastRevertUndo.hunkKey,
                      label: lastRevertUndo.label,
                    }
                  : null
              }
              isWorktreeChannel={isWorktreeChannel}
              canMergeWorktree={canMergeWorktree}
              canDiscardWorktree={canDiscardWorktree}
              applyingWorktree={applying}
              discardingWorktree={discarding}
              mutatingPlan={mutatingPlan}
              onChangeDiffScope={(nextScope) => {
                if (selectedSubtaskId !== null) {
                  selectSubtask(null);
                }
                if (selectedChannelId !== null) {
                  userScopeChoiceRef.current[selectedChannelId] = nextScope;
                }
                setActiveDiffScope(nextScope);
              }}
              onSelectSubtaskFilter={(subtaskId) => {
                if (subtaskId !== null && effectiveScope !== 'all_plan') {
                  setActiveDiffScope('all_plan');
                }
                selectSubtask(subtaskId);
              }}
              onSelectSnapshot={(snapId) => {
                setActiveDiffSnapshotId(snapId);
              }}
              onRequestRestoreSnapshot={(snap) => {
                setRestoreSnapshotError(null);
                setRestoreTargetSnapshot(snap);
              }}
              onOpenDiffFile={(fp) => {
                openFileTab({
                  channelId: channelKey,
                  workspaceId: selectedWorkspaceId ?? undefined,
                  ...(activeSubtaskDiffId !== null ? { subtaskId: activeSubtaskDiffId } : {}),
                  path: fp,
                  intent: 'diff',
                  source: 'quick_open',
                  pin: true,
                  effectiveRoot,
                });
              }}
              onFocusOutlineFile={(fp) => {
                useAppStore.getState().setFocusedDiffFilePath(fp);
                if (reviewBindsCurrentPlan) {
                  useReviewStore.getState().setFocusedFilePath(fp);
                }
              }}
              onReturnToPlanReview={(fp) => {
                selectSubtask(null);
                setActiveDiffScope('all_plan');
                if (fp) {
                  useAppStore.getState().setFocusedDiffFilePath(fp);
                }
                if (effectiveChannelId !== null) {
                  openAllChangesTab(effectiveChannelId);
                }
              }}
              onUndoRevertToast={() => {
                if (lastRevertUndo !== null) {
                  void handleUndo(
                    lastRevertUndo.filePath,
                    lastRevertUndo.hunkKey,
                    lastRevertUndo.diffScope,
                  );
                }
              }}
              onDismissRevertToast={() => setLastRevertUndo(null)}
              onChangeDiffViewMode={(nextMode) => setDiffViewMode(nextMode)}
              onRetryLoadDiff={handleRetryLoadDiff}
              onRevertFile={(fp) => {
                setPendingRevertTarget({
                  filePath: fp,
                  hunkKey: '__file__',
                  label: `整文件${vocab.revertLabel}`,
                });
              }}
              onUndoFile={(fp) => {
                void handleUndo(fp, '__file__');
              }}
              onRevertHunk={(fp, hunkKey) => {
                setPendingRevertTarget({
                  filePath: fp,
                  hunkKey,
                  label: `${vocab.revertLabel}单个变更块`,
                });
              }}
              onUndoHunk={(fp, hunkKey) => {
                void handleUndo(fp, hunkKey);
              }}
              onMergeWorktree={handleMergeWorktree}
              onDiscardWorktree={handleDiscardWorktree}
              onPauseSubtask={(subId) => {
                void pauseSubtask(subId).catch(() => {});
              }}
              onContinueSubtask={(subId) => {
                void continueSubtask(subId).catch(() => {});
              }}
              onOpenFilePath={(rawPath, source) => {
                openFileTab({
                  channelId: channelKey,
                  workspaceId: selectedWorkspaceId ?? undefined,
                  path: rawPath,
                  intent: 'content',
                  source,
                  pin: true,
                  effectiveRoot,
                  ...(source === 'markdown_link' && activeTab?.kind === 'file'
                    ? {
                        ...(activeTab.subtaskId ? { subtaskId: activeTab.subtaskId } : {}),
                        ...(activeTab.runId ? { runId: activeTab.runId } : {}),
                      }
                    : {}),
                });
              }}
              onNotify={pushNotification}
            />
            )}
          </div>

          {!workbenchMaximized &&
          (activeEvidenceTab === 'files' || activeEvidenceTab === 'changes') &&
          explorerOpen ? (
            <>
              {viewportWidth <= 1279 ? (
                <button
                  type="button"
                  className="fe-overlay-backdrop"
                  aria-label="关闭文件树覆层"
                  onClick={() => {
                    setExplorerOpen(false);
                    globalThis.document.getElementById('btn-wb-toggle-explorer')?.focus();
                  }}
                />
              ) : null}
              <div
                id="explorer-resizer"
                className={`wb-inner-resizer${draggingInner ? ' is-dragging' : ''}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="拖拽或方向键调整文件树侧栏宽度"
                aria-valuemin={190}
                aria-valuemax={400}
                aria-valuenow={explorerWidth}
                tabIndex={0}
                onPointerDown={handleInnerPointerDown}
                onPointerMove={handleInnerPointerMove}
                onPointerUp={handleInnerPointerUp}
                onDoubleClick={() => setExplorerWidth(244)}
                onKeyDown={handleInnerKeyDown}
              />
              <FileExplorerSidebar
                workspaceId={selectedWorkspaceId}
                workspaceKind={selectedWorkspace?.kind ?? null}
                channelId={effectiveChannelId}
                hasActivePlan={hasChannelPlan}
                changedFiles={workingTreeFiles}
                planTouchedFiles={planTouchedFiles}
                activeTabId={activeTab?.id ?? null}
                activeFilePath={activeFilePath}
                externalSessionFiles={externalSessionFiles}
                width={explorerWidth}
                overviewLabel={explorerOverviewLabel}
                overviewTitle={scopeTabMeta.title}
                isOverlayMode={viewportWidth <= 1279}
                onCloseOverlay={() => {
                  setExplorerOpen(false);
                  globalThis.document.getElementById('btn-wb-toggle-explorer')?.focus();
                }}
                onOpenAllChanges={() => openAllChangesTab(channelKey)}
                onSelectChangedFile={(fp, isDoubleClick, isDeleted) => {
                  openFileTab({
                    channelId: channelKey,
                    workspaceId: selectedWorkspaceId ?? undefined,
                    ...(activeSubtaskDiffId !== null ? { subtaskId: activeSubtaskDiffId } : {}),
                    path: fp,
                    intent: 'diff',
                    source: 'tree',
                    pin: isDoubleClick,
                    effectiveRoot,
                    isDeleted,
                  });
                }}
                onSelectPlanTouchedFile={(fp, isDoubleClick, isDeleted) => {
                  if (workbenchMaximized && isPlanReviewMode) {
                    useAppStore.getState().setFocusedDiffFilePath(fp);
                    if (reviewBindsCurrentPlan) {
                      useReviewStore.getState().setFocusedFilePath(fp);
                    }
                    return;
                  }
                  openFileTab({
                    channelId: channelKey,
                    workspaceId: selectedWorkspaceId ?? undefined,
                    ...(activeSubtaskDiffId !== null ? { subtaskId: activeSubtaskDiffId } : {}),
                    path: fp,
                    intent: 'diff',
                    source: 'tree',
                    pin: isDoubleClick,
                    effectiveRoot,
                    isDeleted,
                  });
                }}
                onSelectWorkspaceFile={(fp, isDoubleClick) => {
                  openFileTab({
                    channelId: channelKey,
                    workspaceId: selectedWorkspaceId ?? undefined,
                    path: fp,
                    intent: 'content',
                    source: 'tree',
                    pin: isDoubleClick,
                    effectiveRoot,
                  });
                }}
              />
            </>
          ) : null}
        </div>
      </aside>

      <Modal
        open={pendingRevertTarget !== null}
        onClose={() => {
          if (pendingMarkKey === null) {
            setPendingRevertTarget(null);
          }
        }}
        title="确认还原本地工作区更改"
        maxWidth={460}
        footer={
          <>
            <button
              type="button"
              className="btn btn--sm"
              disabled={pendingMarkKey !== null}
              onClick={() => setPendingRevertTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn--sm btn--danger"
              data-act="confirm-revert"
              disabled={pendingMarkKey !== null}
              onClick={() => {
                const target = pendingRevertTarget;
                setPendingRevertTarget(null);
                if (target !== null) {
                  void handleRevert(target.filePath, target.hunkKey);
                }
              }}
            >
              确认还原
            </button>
          </>
        }
      >
        <p className="composer-stop-confirm-copy">
          将对 <span className="mono">{pendingRevertTarget?.filePath ?? ''}</span> 执行
          <strong>{pendingRevertTarget?.label ?? vocab.revertLabel}</strong>。
        </p>
        <p className="composer-stop-progress">
          此操作会直接修改本地工作区磁盘内容，而非计划审阅中的「拒绝」。还原完成后可通过顶部提示条点击「撤销还原」恢复（若文件随后被外部修改，撤销可能失败）。
        </p>
      </Modal>

      <SnapshotRestoreDialog
        open={restoreTargetSnapshot !== null}
        restoring={restoringSnapshot}
        workspace={selectedWorkspace}
        snapshot={restoreTargetSnapshot}
        error={restoreSnapshotError}
        onClose={() => {
          if (!restoringSnapshot) {
            setRestoreTargetSnapshot(null);
            setRestoreSnapshotError(null);
          }
        }}
        onConfirm={() => {
          void handleConfirmRestoreSnapshot();
        }}
      />

      {(() => {
        const rawStats = computeRawDiffTotals(workingTreeFiles);
        return (
          <WorktreeActionDialog
            open={pendingWorktreeAction !== null}
            kind={pendingWorktreeAction?.kind ?? 'merge'}
            busy={applying || discarding}
            channelTitle={activeChannel?.title ?? '当前频道'}
            targetLabel={vocab.standaloneTargetLabel}
            isFolder={vocab.isFolder}
            fileCount={workingTreeFiles.length}
            additions={rawStats.add}
            deletions={rawStats.del}
            error={worktreeActionError}
            onClose={() => {
              if (!applying && !discarding) {
                setPendingWorktreeAction(null);
                setWorktreeActionError(null);
              }
            }}
            onConfirm={() => {
              void handleConfirmWorktreeAction();
            }}
          />
        );
      })()}
    </>
  );
}
