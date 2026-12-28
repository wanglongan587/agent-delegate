import type {
  Channel,
  ExecutionPlan,
  PlanDetailResponse,
  RosterAgent,
  Workspace,
} from '@agent-delegate/contracts';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import {
  EvidenceArtifactsTab,
  EvidencePlanTab,
  EvidenceTerminalTab,
  type EvidenceTabId,
} from '../features/file-workbench/index.js';
import { FileExplorerSidebar } from '../features/file-workbench/index.js';
import { useRoomCardsStore } from '../features/rfc-room/model.js';
import { useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useWorkbenchStore, type WorkbenchTab } from '../features/file-workbench/model.js';
import type { useRightWorkbenchDiffLoader } from './useRightWorkbenchDiffLoader.js';

export function RightWorkbenchNonViewerTab({
  activeEvidenceTab,
  activeChannel,
  selectedWorkspaceId,
  effectiveChannelId,
  effectivePlanId,
  hasChannelPlan,
  activePlan,
  activeDetail,
  rosterMap,
  diffLoader,
  onSetEvidenceTab,
}: {
  readonly activeEvidenceTab: Exclude<EvidenceTabId, 'changes' | 'files'>;
  readonly activeChannel: Channel | null;
  readonly selectedWorkspaceId: string | null;
  readonly effectiveChannelId: string | null;
  readonly effectivePlanId: string | null;
  readonly hasChannelPlan: boolean;
  readonly activePlan: ExecutionPlan | null;
  readonly activeDetail: PlanDetailResponse | undefined;
  readonly rosterMap: ReadonlyMap<string, RosterAgent>;
  readonly diffLoader: ReturnType<typeof useRightWorkbenchDiffLoader>;
  readonly onSetEvidenceTab: (tab: EvidenceTabId) => void;
}): ReactElement {
  const setActiveDiffScope = useAppStore((s) => s.setActiveDiffScope);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);
  const openSubtaskDrawer = useChatStore((s) => s.openSubtaskDrawer);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewReadiness = useReviewStore((s) => s.readiness);
  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);

  const roomCardsByChannelId = useRoomCardsStore((s) => s.cardsByChannelId);
  const roomCardsLoadingByChannelId = useRoomCardsStore((s) => s.loadingByChannelId);
  const roomCardsErrorByChannelId = useRoomCardsStore((s) => s.errorByChannelId);
  const roomCardsCreatingByChannelId = useRoomCardsStore((s) => s.creatingByChannelId);
  const loadRoomCards = useRoomCardsStore((s) => s.loadCards);
  const createRoomCard = useRoomCardsStore((s) => s.createCard);

  if (activeEvidenceTab === 'plan') {
    return (
      <EvidencePlanTab
        plan={activePlan}
        detail={activeDetail}
        rosterMap={rosterMap}
        scopedDiff={diffLoader.effectiveScopedDiff}
        readiness={reviewPlanId === effectivePlanId ? reviewReadiness : null}
        onOpenSubtask={(subId) => openSubtaskDrawer(subId)}
        onViewSubtaskDiff={(subId) => {
          setActiveDiffScope('all_plan');
          selectSubtask(subId);
          onSetEvidenceTab('changes');
          if (effectiveChannelId !== null) openAllChangesTab(effectiveChannelId);
        }}
        onJumpToChanges={() => {
          onSetEvidenceTab('changes');
          if (effectiveChannelId !== null) openAllChangesTab(effectiveChannelId);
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
    );
  }

  if (activeEvidenceTab === 'terminal') {
    return (
      <EvidenceTerminalTab
        detail={activeDetail}
        messages={selectedChannelId !== null ? (messagesByChannel[selectedChannelId] ?? []) : []}
        liveStreams={Object.values(liveStreamsByRunId).filter(
          (s) => s.channelId === selectedChannelId,
        )}
      />
    );
  }

  return (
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
        effectiveChannelId !== null ? (roomCardsErrorByChannelId[effectiveChannelId] ?? null) : null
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
        if (activeChannel !== null) void createRoomCard(activeChannel.id);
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
  );
}

export function RightWorkbenchExplorerColumn({
  viewportWidth,
  draggingInner,
  setDraggingInner,
  selectedWorkspace,
  effectiveChannelId,
  channelKey,
  hasChannelPlan,
  activeTab,
  activeFilePath,
  explorerOverviewLabel,
  effectiveRoot,
  workbenchMaximized,
  diffLoader,
}: {
  readonly viewportWidth: number;
  readonly draggingInner: boolean;
  readonly setDraggingInner: (dragging: boolean) => void;
  readonly selectedWorkspace: Workspace | null;
  readonly effectiveChannelId: string | null;
  readonly channelKey: string;
  readonly hasChannelPlan: boolean;
  readonly activeTab: WorkbenchTab | null;
  readonly activeFilePath: string | null;
  readonly explorerOverviewLabel: string;
  readonly effectiveRoot: string | null;
  readonly workbenchMaximized: boolean;
  readonly diffLoader: ReturnType<typeof useRightWorkbenchDiffLoader>;
}): ReactElement {
  const explorerWidth = useWorkbenchStore((s) => s.explorerWidth);
  const setExplorerOpen = useWorkbenchStore((s) => s.setExplorerOpen);
  const setExplorerWidth = useWorkbenchStore((s) => s.setExplorerWidth);
  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);
  const openFileTab = useWorkbenchStore((s) => s.openFileTab);

  const selectedWorkspaceId = selectedWorkspace?.id ?? null;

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

  return (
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
        onPointerDown={(ev) => {
          setDraggingInner(true);
          ev.currentTarget.setPointerCapture?.(ev.pointerId);
        }}
        onPointerMove={(ev) => {
          if (!draggingInner || typeof globalThis.window === 'undefined') return;
          setExplorerWidth(globalThis.window.innerWidth - ev.clientX);
        }}
        onPointerUp={() => setDraggingInner(false)}
        onDoubleClick={() => setExplorerWidth(244)}
        onKeyDown={handleInnerKeyDown}
      />
      <FileExplorerSidebar
        workspaceId={selectedWorkspaceId}
        workspaceKind={selectedWorkspace?.kind ?? null}
        channelId={effectiveChannelId}
        hasActivePlan={hasChannelPlan}
        changedFiles={diffLoader.workingTreeFiles}
        planTouchedFiles={diffLoader.planTouchedFiles}
        activeTabId={activeTab?.id ?? null}
        activeFilePath={activeFilePath}
        externalSessionFiles={diffLoader.externalSessionFiles}
        width={explorerWidth}
        overviewLabel={explorerOverviewLabel}
        overviewTitle={diffLoader.scopeTabMeta.title}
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
            ...(diffLoader.activeSubtaskDiffId !== null
              ? { subtaskId: diffLoader.activeSubtaskDiffId }
              : {}),
            path: fp,
            intent: 'diff',
            source: 'tree',
            pin: isDoubleClick,
            effectiveRoot,
            isDeleted,
          });
        }}
        onSelectPlanTouchedFile={(fp, isDoubleClick, isDeleted) => {
          if (workbenchMaximized && diffLoader.isPlanReviewMode) {
            useAppStore.getState().setFocusedDiffFilePath(fp);
            if (diffLoader.reviewBindsCurrentPlan) {
              useReviewStore.getState().setFocusedFilePath(fp);
            }
            return;
          }
          openFileTab({
            channelId: channelKey,
            workspaceId: selectedWorkspaceId ?? undefined,
            ...(diffLoader.activeSubtaskDiffId !== null
              ? { subtaskId: diffLoader.activeSubtaskDiffId }
              : {}),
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
  );
}
