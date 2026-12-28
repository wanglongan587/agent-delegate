import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { EvidenceTabId } from '../features/file-workbench/index.js';
import { FileWorkbenchViewer } from '../features/file-workbench/index.js';
import { useRoomCardsStore } from '../features/rfc-room/model.js';
import { disambiguateFileTabLabels } from '../shared/lib/diff-adapter.js';
import { resolvePlanMergeGate } from '../shared/lib/diff-scope.js';
import { computeRawDiffTotals } from '../shared/lib/merge-gate.js';
import { resolveChannelPlan } from '../shared/lib/plan-selector.js';
import {
  isNarrowViewportNow,
  restoreFocusToVisibleTarget,
  useIsNarrowViewport,
} from '../shared/lib/viewport-focus.js';
import { getVocab } from '../shared/lib/vocab.js';
import { useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { EMPTY_CHANNEL_WORKBENCH, useWorkbenchStore } from '../features/file-workbench/model.js';
import { RightWorkbenchDialogs } from './RightWorkbenchDialogs.js';
import {
  RightWorkbenchExplorerColumn,
  RightWorkbenchNonViewerTab,
} from './RightWorkbenchEvidenceColumns.js';
import { RightWorkbenchHeaderAndTopbar } from './RightWorkbenchHeaderAndTopbar.js';
import { openSystemLogDock } from './ui-actions.js';
import { useRightWorkbenchDiffLoader } from './useRightWorkbenchDiffLoader.js';
import { useRightWorkbenchMutations } from './useRightWorkbenchMutations.js';

const MIN_DIFF_PANE_W = 340;
const MAX_DIFF_PANE_W = 680;
const OUTER_RESIZER_W = 5;

function defaultDiffPaneWidthForViewport(viewportWidth: number): number {
  return Number.isFinite(viewportWidth) && viewportWidth > 0 && viewportWidth <= 1319 ? 390 : 460;
}

function computeMaxDiffPaneWidth(viewportWidth: number, sidebarCollapsed: boolean): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return MAX_DIFF_PANE_W;
  }
  const isCompact = viewportWidth <= 1319;
  const sidebarW = sidebarCollapsed ? 0 : isCompact ? 232 : 260;
  const centerMinW = isCompact ? 340 : 400;
  const available = Math.floor(viewportWidth - sidebarW - centerMinW - OUTER_RESIZER_W);
  return Math.max(MIN_DIFF_PANE_W, Math.min(MAX_DIFF_PANE_W, available));
}

export function RightWorkbench({ className }: { readonly className?: string }): ReactElement {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const isNarrowViewport = useIsNarrowViewport();
  const isWorkbenchVisible = !diffPaneCollapsed || (isNarrowViewport && splitActivePane === 'diff');
  const diffPaneWidth = useAppStore((s) => s.diffPaneWidth);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const diffViewMode = useAppStore((s) => s.diffViewMode);
  const rosterAgents = useAppStore((s) => s.rosterAgents);

  const setDiffPaneWidth = useAppStore((s) => s.setDiffPaneWidth);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setActiveDiffScope = useAppStore((s) => s.setActiveDiffScope);
  const setActiveDiffSnapshotId = useAppStore((s) => s.setActiveDiffSnapshotId);
  const setDiffViewMode = useAppStore((s) => s.setDiffViewMode);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);

  const roomCardsByChannelId = useRoomCardsStore((s) => s.cardsByChannelId);
  const roomCardsLoadingByChannelId = useRoomCardsStore((s) => s.loadingByChannelId);
  const roomCardsErrorByChannelId = useRoomCardsStore((s) => s.errorByChannelId);
  const loadRoomCards = useRoomCardsStore((s) => s.loadCards);

  const channelWbMap = useWorkbenchStore((s) => s.channels);
  const explorerOpen = useWorkbenchStore((s) => s.explorerOpen);
  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);
  const quickOpenPopoverOpen = useWorkbenchStore((s) => s.quickOpenPopoverOpen);
  const tabActivationNonce = useWorkbenchStore((s) => s.tabActivationNonce);
  const lastActivatedChannelId = useWorkbenchStore((s) => s.lastActivatedChannelId);

  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);
  const activateTab = useWorkbenchStore((s) => s.activateTab);
  const setChannelOpen = useWorkbenchStore((s) => s.setChannelOpen);
  const setWorkbenchMaximized = useWorkbenchStore((s) => s.setWorkbenchMaximized);
  const setQuickOpenPopoverOpen = useWorkbenchStore((s) => s.setQuickOpenPopoverOpen);

  const [draggingOuter, setDraggingOuter] = useState(false);
  const [draggingInner, setDraggingInner] = useState(false);
  const [hasCustomWidth, setHasCustomWidth] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof globalThis.window !== 'undefined' ? globalThis.window.innerWidth : 1440,
  );
  const activeTabBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevCompactExplorerRef = useRef<boolean | null>(null);

  useEffect(() => {
    if (typeof globalThis.window === 'undefined') return;
    const syncViewportWidth = (): void => setViewportWidth(globalThis.window.innerWidth);
    syncViewportWidth();
    globalThis.window.addEventListener('resize', syncViewportWidth);
    return () => globalThis.window.removeEventListener('resize', syncViewportWidth);
  }, []);

  const maxDiffPaneWidth = computeMaxDiffPaneWidth(viewportWidth, sidebarCollapsed);
  const effectiveDiffPaneWidth = Math.max(
    MIN_DIFF_PANE_W,
    Math.min(maxDiffPaneWidth, diffPaneWidth),
  );

  useEffect(() => {
    if (
      typeof globalThis.window === 'undefined' ||
      typeof globalThis.window.matchMedia !== 'function'
    ) {
      return;
    }
    const mql = globalThis.window.matchMedia('(max-width: 1279px)');
    const syncCompact = (isCompact: boolean): void => {
      if (prevCompactExplorerRef.current === isCompact) return;
      prevCompactExplorerRef.current = isCompact;
      if (isCompact) useWorkbenchStore.setState({ explorerOpen: false });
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
    if (selectedWorkspaceId === null || selectedChannelId === null) return null;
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
    for (const agent of rosterAgents) map.set(agent.id, agent);
    return map;
  }, [rosterAgents]);

  const rosterRoleNamesByCode = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of rosterAgents) {
      if (agent.monogram) map.set(agent.monogram, agent.displayName);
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
    [
      selectedWorkspaceId,
      activeChannel?.id,
      channelsByWorkspace,
      plansByWorkspace,
      planDetailsById,
    ],
  );
  const effectivePlanId = resolvedPlan.planId;
  const activeDetail = resolvedPlan.detail;
  const activePlan = resolvedPlan.plan;

  const hasChannelPlan =
    effectivePlanId !== null && activePlan !== null && activePlan.status !== 'cancelled';
  const channelHasAnyPlanRef =
    effectivePlanId !== null ||
    (activeChannel?.type === 'planner' && activeChannel.activePlanId !== null);

  const isWorktreeChannel = useMemo(() => {
    if (selectedWorkspace?.kind !== 'git') return false;
    if (activeChannel?.isolationMode === 'worktree') return true;
    return (
      activePlan !== null &&
      activePlan.integrationWorktreePath !== null &&
      activePlan.status !== 'merged' &&
      activePlan.status !== 'cancelled'
    );
  }, [selectedWorkspace?.kind, activeChannel?.isolationMode, activePlan]);

  const diffLoader = useRightWorkbenchDiffLoader({
    isWorkbenchVisible,
    selectedWorkspace,
    activeChannel,
    activeTab,
    effectivePlanId,
    activePlan,
    activeDetail,
    hasChannelPlan,
  });

  const mutations = useRightWorkbenchMutations({
    selectedWorkspace,
    activeChannel,
    vocab,
    isWorktreeChannel,
    hasChannelPlan,
    channelHasAnyPlanRef,
    effectiveScope: diffLoader.effectiveScope,
    effectivePlanId,
    effectiveSnapshotId: diffLoader.effectiveSnapshotId,
    files: diffLoader.files,
    workingTreeFilesCount: diffLoader.workingTreeFiles.length,
    setDiffError: diffLoader.setDiffError,
  });

  const effectiveRoot =
    diffLoader.effectiveScopedDiff?.targetPath ?? selectedWorkspace?.repoPath ?? null;
  const planMergeGate = hasChannelPlan
    ? resolvePlanMergeGate(activePlan?.status ?? null, diffLoader.files.length)
    : null;
  const planLifecycleNotice =
    activePlan?.status === 'merged'
      ? '计划已合入 main，工作树已回收。'
      : activePlan?.status === 'cancelled'
        ? '计划已取消，工作树已回收。'
        : null;

  function handleOuterPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    setDraggingOuter(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handleOuterPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!draggingOuter || typeof globalThis.window === 'undefined') return;
    const rawWidth = globalThis.window.innerWidth - event.clientX;
    const clampedWidth = Math.max(MIN_DIFF_PANE_W, Math.min(maxDiffPaneWidth, rawWidth));
    setHasCustomWidth(true);
    setDiffPaneWidth(clampedWidth);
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

  const activeFilePath = activeTab !== null && activeTab.kind === 'file' ? activeTab.path : null;
  const explorerOverviewLabel =
    diffLoader.scopeTabMeta.scopeName === '全部更改'
      ? '所有更改'
      : diffLoader.scopeTabMeta.scopeName;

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

  const rawStats = computeRawDiffTotals(diffLoader.workingTreeFiles);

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
        onPointerUp={() => setDraggingOuter(false)}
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
        <RightWorkbenchHeaderAndTopbar
          workbenchMaximized={workbenchMaximized}
          activePlan={activePlan}
          selectedWorkspace={selectedWorkspace}
          paneTitle={vocab.paneTitle}
          isPlanReviewMode={diffLoader.isPlanReviewMode}
          planReviewTotals={diffLoader.planReviewTotals}
          activeEvidenceTab={activeEvidenceTab}
          hasChannelPlan={hasChannelPlan}
          effectivePlanId={effectivePlanId}
          effectiveChannelId={effectiveChannelId}
          channelKey={channelKey}
          selectedChannelId={selectedChannelId}
          hideChangesSingleTopbar={hideChangesSingleTopbar}
          visibleSubTabs={visibleSubTabs}
          activeTab={activeTab}
          activeTabBtnRef={activeTabBtnRef}
          scopeTabLabel={diffLoader.scopeTabMeta.label}
          scopeTabTitle={diffLoader.scopeTabMeta.title}
          disambiguatedTabLabels={disambiguatedTabLabels}
          quickOpenPopoverOpen={quickOpenPopoverOpen}
          recentFiles={diffLoader.recentFiles}
          effectiveRoot={effectiveRoot}
          explorerOpen={explorerOpen}
          workingTreeFilesCount={diffLoader.workingTreeFiles.length}
          onSelectEvidenceTab={handleSelectEvidenceTab}
          onCollapseWorkbench={handleCollapseWorkbench}
        />

        <div className="wb-body">
          <div className="wb-viewer-col">
            {!workbenchMaximized &&
            (activeEvidenceTab === 'plan' ||
              activeEvidenceTab === 'terminal' ||
              activeEvidenceTab === 'artifacts') ? (
              <RightWorkbenchNonViewerTab
                activeEvidenceTab={activeEvidenceTab}
                activeChannel={activeChannel}
                selectedWorkspaceId={selectedWorkspaceId}
                effectiveChannelId={effectiveChannelId}
                effectivePlanId={effectivePlanId}
                hasChannelPlan={hasChannelPlan}
                activePlan={activePlan}
                activeDetail={activeDetail}
                rosterMap={rosterMap}
                diffLoader={diffLoader}
                onSetEvidenceTab={setEvidenceTab}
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
                recentFiles={diffLoader.recentFiles}
                knownFiles={diffLoader.knownFiles}
                knownTopLevelDirs={diffLoader.knownTopLevelDirs}
                scopedDiff={diffLoader.effectiveScopedDiff}
                activeDiffScope={diffLoader.effectiveScope}
                activeSubtaskId={diffLoader.activeSubtaskDiffId}
                activeSubtaskTitle={diffLoader.focusedSubtask?.title ?? null}
                activeSnapshotId={diffLoader.effectiveSnapshotId}
                worktreeSnapshots={diffLoader.workspaceSnapshots}
                diffViewMode={diffViewMode}
                focusedDiffFilePath={focusedDiffFilePath}
                loadingDiff={diffLoader.effectiveLoadingDiff}
                diffError={diffLoader.effectiveDiffError}
                hasActivePlan={hasChannelPlan}
                planDiffNotice={
                  diffLoader.activeSubtaskDiffId !== null
                    ? null
                    : (diffLoader.planDiffNotice ?? planLifecycleNotice)
                }
                mergeGateReason={planMergeGate?.reason ?? null}
                onOpenSystemLog={openSystemLogDock}
                pendingMarkKey={mutations.pendingMarkKey}
                activePlanDetail={activeDetail}
                activePlan={activePlan}
                activePlanId={effectivePlanId}
                availableRoleCodes={diffLoader.availableRoleCodes}
                rosterRoleNamesByCode={rosterRoleNamesByCode}
                revertUndoToast={
                  mutations.lastRevertUndo !== null &&
                  mutations.lastRevertUndo.workspaceId === selectedWorkspaceId &&
                  mutations.lastRevertUndo.channelId === selectedChannelId
                    ? {
                        filePath: mutations.lastRevertUndo.filePath,
                        hunkKey: mutations.lastRevertUndo.hunkKey,
                        label: mutations.lastRevertUndo.label,
                      }
                    : null
                }
                isWorktreeChannel={isWorktreeChannel}
                canMergeWorktree={mutations.canMergeWorktree}
                canDiscardWorktree={mutations.canDiscardWorktree}
                applyingWorktree={mutations.applying}
                discardingWorktree={mutations.discarding}
                mutatingPlan={mutatingPlan}
                onChangeDiffScope={(nextScope) => {
                  if (selectedSubtaskId !== null) selectSubtask(null);
                  diffLoader.recordUserScopeChoice(selectedChannelId, nextScope);
                  setActiveDiffScope(nextScope);
                }}
                onSelectSubtaskFilter={(subtaskId) => {
                  if (subtaskId !== null && diffLoader.effectiveScope !== 'all_plan') {
                    setActiveDiffScope('all_plan');
                  }
                  selectSubtask(subtaskId);
                }}
                onSelectSnapshot={(snapId) => setActiveDiffSnapshotId(snapId)}
                onRequestRestoreSnapshot={(snap) => {
                  mutations.setRestoreSnapshotError(null);
                  mutations.setRestoreTargetSnapshot(snap);
                }}
                onOpenDiffFile={(fp) => {
                  openFileTab({
                    channelId: channelKey,
                    workspaceId: selectedWorkspaceId ?? undefined,
                    ...(diffLoader.activeSubtaskDiffId !== null
                      ? { subtaskId: diffLoader.activeSubtaskDiffId }
                      : {}),
                    path: fp,
                    intent: 'diff',
                    source: 'quick_open',
                    pin: true,
                    effectiveRoot,
                  });
                }}
                onFocusOutlineFile={(fp) => {
                  useAppStore.getState().setFocusedDiffFilePath(fp);
                  if (diffLoader.reviewBindsCurrentPlan) {
                    useReviewStore.getState().setFocusedFilePath(fp);
                  }
                }}
                onReturnToPlanReview={(fp) => {
                  selectSubtask(null);
                  setActiveDiffScope('all_plan');
                  if (fp) useAppStore.getState().setFocusedDiffFilePath(fp);
                  if (effectiveChannelId !== null) openAllChangesTab(effectiveChannelId);
                }}
                onUndoRevertToast={() => {
                  if (mutations.lastRevertUndo !== null) {
                    void mutations.handleUndo(
                      mutations.lastRevertUndo.filePath,
                      mutations.lastRevertUndo.hunkKey,
                      mutations.lastRevertUndo.diffScope,
                    );
                  }
                }}
                onDismissRevertToast={() => mutations.setLastRevertUndo(null)}
                onChangeDiffViewMode={(nextMode) => setDiffViewMode(nextMode)}
                onRetryLoadDiff={diffLoader.handleRetryLoadDiff}
                onRevertFile={(fp) => {
                  mutations.setPendingRevertTarget({
                    filePath: fp,
                    hunkKey: '__file__',
                    label: `整文件${vocab.revertLabel}`,
                  });
                }}
                onUndoFile={(fp) => {
                  void mutations.handleUndo(fp, '__file__');
                }}
                onRevertHunk={(fp, hunkKey) => {
                  mutations.setPendingRevertTarget({
                    filePath: fp,
                    hunkKey,
                    label: `${vocab.revertLabel}单个变更块`,
                  });
                }}
                onUndoHunk={(fp, hunkKey) => {
                  void mutations.handleUndo(fp, hunkKey);
                }}
                onMergeWorktree={mutations.handleMergeWorktree}
                onDiscardWorktree={mutations.handleDiscardWorktree}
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
            <RightWorkbenchExplorerColumn
              viewportWidth={viewportWidth}
              draggingInner={draggingInner}
              setDraggingInner={setDraggingInner}
              selectedWorkspace={selectedWorkspace}
              effectiveChannelId={effectiveChannelId}
              channelKey={channelKey}
              hasChannelPlan={hasChannelPlan}
              activeTab={activeTab}
              activeFilePath={activeFilePath}
              explorerOverviewLabel={explorerOverviewLabel}
              effectiveRoot={effectiveRoot}
              workbenchMaximized={workbenchMaximized}
              diffLoader={diffLoader}
            />
          ) : null}
        </div>
      </aside>

      <RightWorkbenchDialogs
        mutations={mutations}
        selectedWorkspace={selectedWorkspace}
        activeChannelTitle={activeChannel?.title ?? '当前频道'}
        vocab={vocab}
        workingTreeFileCount={diffLoader.workingTreeFiles.length}
        rawAdditions={rawStats.add}
        rawDeletions={rawStats.del}
      />
    </>
  );
}
