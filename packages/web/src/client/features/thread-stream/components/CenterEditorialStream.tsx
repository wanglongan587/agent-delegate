import type { Channel, ExecutionPlan } from '@agent-delegate/contracts';
import { ArrowDown } from 'lucide-react';
import { type ReactElement, useMemo, useRef, useState } from 'react';
import {
  derivePickedAgentFromDraft,
  formatRoomMentionToken,
  isSpeakableMember,
  replaceOrRemoveAutoMentionToken,
} from '../../../shared/lib/room-model.js';
import { getVocab } from '../../../shared/lib/vocab.js';
import { useIsNarrowViewport } from '../../../shared/lib/viewport-focus.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import {
  focusInboxStreamCard,
  openInboxTodoDrawer,
  useInboxBridgeStore,
} from '../../../shared/state/inbox-bridge.js';
import { rememberNavigationOrigin } from '../../../shared/state/navigation-origin.js';
import { UnifiedComposer } from '../../composer/index.js';
import { useReviewStore } from '../../diff-review/model.js';
import { useWorkbenchStore } from '../../file-workbench/model.js';
import { PlanDock, SubtaskDetailDrawer } from '../../plan-dag/index.js';
import { usePlanStore } from '../../plan-dag/model.js';
import {
  RoomHandoffCardStatus,
  RoomMembersModal,
  RoomRequirementCard,
  useRoomCardsStore,
} from '../../rfc-room/index.js';
import { resolveChannelQueueKnowledge } from '../model/chat-store-types.js';
import { useChatStore } from '../model/chat-store.js';
import { useSystemLogStore } from '../model/system-log-store.js';
import { EmptyThreadStarter } from './EmptyThreadStarter.js';
import { AUTO_SCROLL_THRESHOLD_PX } from './stream-helpers.js';
import { StreamEmptyWorkspace } from './StreamEmptyWorkspace.js';
import { useStreamMenuPopover } from './stream-popover-hooks.js';
import { StreamPlanSection } from './StreamPlanSection.js';
import { StreamRoomCards } from './StreamRoomCards.js';
import { useCenterStreamEffects } from './useCenterStreamEffects.js';
import { StreamHeaderBar } from './StreamHeaderBar.js';
import { StreamLiveStreams } from './StreamLiveStreams.js';
import { StreamPermissionCards } from './StreamPermissionCards.js';
import { StreamPersistedMessages } from './StreamPersistedMessages.js';
import { SystemLogDock } from './SystemLogDock.js';
import { useCenterStreamActions } from './useCenterStreamActions.js';
import { useCenterStreamDerived } from './useCenterStreamDerived.js';

interface CenterEditorialStreamProps {
  readonly className?: string;
}

export function CenterEditorialStream({ className }: CenterEditorialStreamProps): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const driversModels = useAppStore((s) => s.driversModels);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const latestRoutingReceiptByChannelId = useAppStore((s) => s.latestRoutingReceiptByChannelId);
  const skills = useAppStore((s) => s.skills);
  const composerDraft = useAppStore((s) => s.composerDraft);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const activeView = useAppStore((s) => s.activeView);
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const isNarrowViewport = useIsNarrowViewport();
  const stageHeaderActive =
    activeView !== 'workspaces' || (isNarrowViewport && splitActivePane === 'diff');
  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const setWorkspaceImportOpen = useAppStore((s) => s.setWorkspaceImportOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const membersModalOpen = useAppStore((s) => s.roomMembersModalOpen);
  const setMembersModalOpen = useAppStore((s) => s.setRoomMembersModalOpen);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const navigationOrigin = useAppStore((s) => s.navigationOrigin);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);

  const targetStreamCard = useInboxBridgeStore((s) => s.targetStreamCard);
  const inboxModel = useInboxBridgeStore((s) => s.model);
  const inboxBrief = useInboxBridgeStore((s) => s.brief);
  const permissionLifecycleById = useInboxBridgeStore((s) => s.permissionLifecycleById);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const loadingMessages = useChatStore((s) => s.loadingMessages);
  const hasChannelMessages = useChatStore(
    (s) =>
      s.selectedChannelId !== null &&
      Object.prototype.hasOwnProperty.call(s.messagesByChannel, s.selectedChannelId),
  );
  const channelMembers = useChatStore((s) => s.channelMembers);
  const draftByChannelId = useChatStore((s) => s.draftByChannelId);
  const pendingSubmissionByChannelId = useChatStore((s) => s.pendingSubmissionByChannelId);
  const pendingQueueRequestsByChannelId = useChatStore((s) => s.pendingQueueRequestsByChannelId);
  const queueUnknownAfterReconnectByChannelId = useChatStore(
    (s) => s.queueUnknownAfterReconnectByChannelId,
  );
  const abortingByChannelId = useChatStore((s) => s.abortingByChannelId);
  const composerErrorByChannelId = useChatStore((s) => s.composerErrorByChannelId);
  const composerNoticeByChannelId = useChatStore((s) => s.composerNoticeByChannelId);
  const setChannelDraft = useChatStore((s) => s.setChannelDraft);
  const setChannelComposerNotice = useChatStore((s) => s.setChannelComposerNotice);
  const routingStatusByChannel = useChatStore((s) => s.routingStatusByChannel);
  const queuedCountByChannel = useChatStore((s) => s.queuedCountByChannel);
  const queuedItemsByChannel = useChatStore((s) => s.queuedItemsByChannel);
  const subtaskDrawerId = useChatStore((s) => s.subtaskDrawerId);
  const subtaskDrawerFocusIntent = useChatStore((s) => s.subtaskDrawerFocusIntent);
  const subtaskDrawerFocusNonce = useChatStore((s) => s.subtaskDrawerFocusNonce);
  const updateChannel = useChatStore((s) => s.updateChannel);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const openSubtaskDrawer = useChatStore((s) => s.openSubtaskDrawer);

  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const dirtyTreeConflictPlanId = usePlanStore((s) => s.dirtyTreeConflictPlanId);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const pendingSubtaskActionById = usePlanStore((s) => s.pendingSubtaskActionById);
  const subtaskActionErrorById = usePlanStore((s) => s.subtaskActionErrorById);
  const clearDirtyTreeConflict = usePlanStore((s) => s.clearDirtyTreeConflict);
  const selectPlan = usePlanStore((s) => s.selectPlan);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);

  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);
  const toggleWorkbenchForChannel = useWorkbenchStore((s) => s.toggleWorkbenchForChannel);
  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);

  const dockOpen = useSystemLogStore((s) => s.dockOpen);
  const openSystemLogDockFromStream = useSystemLogStore((s) => s.openDock);
  const toggleSystemLogDock = useSystemLogStore((s) => s.toggleDock);
  const syncSystemLogEntries = useSystemLogStore((s) => s.syncEntries);

  const handingOffCardId = useRoomCardsStore((s) => s.handingOffCardId);
  const loadRoomCards = useRoomCardsStore((s) => s.loadCards);
  const createRoomCard = useRoomCardsStore((s) => s.createCard);
  const handoffRoomCard = useRoomCardsStore((s) => s.handoffCard);
  const clearRoomCardError = useRoomCardsStore((s) => s.clearError);

  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const groupMenuAnchorRef = useRef<HTMLDivElement | null>(null);
  const groupMenuRef = useRef<HTMLDivElement | null>(null);
  const [mobileHeaderMenuOpen, setMobileHeaderMenuOpen] = useState(false);
  const mobileHeaderMenuAnchorRef = useRef<HTMLDivElement | null>(null);
  const mobileHeaderMenuRef = useRef<HTMLDivElement | null>(null);
  const [pickOpen, setPickOpen] = useState(false);
  const autoPickedTokenRef = useRef<string | null>(null);
  const [resolvingPermIds, setResolvingPermIds] = useState<ReadonlySet<string>>(new Set());
  const [permStateById, setPermStateById] = useState<
    Readonly<Record<string, { readonly message: string; readonly expired: boolean }>>
  >({});
  const [highlightedPermissionId, setHighlightedPermissionId] = useState<string | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [creatingStarterChannel, setCreatingStarterChannel] = useState(false);
  const [autoApproveSaving, setAutoApproveSaving] = useState(false);
  const [autoApproveErrorByChannel, setAutoApproveErrorByChannel] = useState<
    Readonly<Record<string, string | null>>
  >({});

  const messageListRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const inFlightPermIdsRef = useRef<Set<string>>(new Set());
  const inFlightPlanActionRef = useRef<Set<string>>(new Set());
  const prevChannelIdRef = useRef<string | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const permissionCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const seenPermissionKeysRef = useRef<Set<string>>(new Set());
  const suppressAutoScrollRef = useRef(false);
  const pendingAsyncScrollRef = useRef<{
    readonly channelId: string;
    readonly scrollTop: number;
  } | null>(null);
  const hasSelectedAnyChannelRef = useRef(false);

  useStreamMenuPopover({
    open: mobileHeaderMenuOpen,
    menuRef: mobileHeaderMenuRef,
    anchorRef: mobileHeaderMenuAnchorRef,
    triggerId: 'btn-header-mobile-more',
    onClose: () => setMobileHeaderMenuOpen(false),
  });
  useStreamMenuPopover({
    open: groupMenuOpen,
    menuRef: groupMenuRef,
    anchorRef: groupMenuAnchorRef,
    triggerId: 'btn-group-menu',
    onClose: () => setGroupMenuOpen(false),
  });

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );
  const activeChannel: Channel | null = useMemo(() => {
    if (selectedChannelId === null) return null;
    for (const channels of Object.values(channelsByWorkspace)) {
      const found = channels.find((c) => c.id === selectedChannelId);
      if (found !== undefined) return found;
    }
    return null;
  }, [channelsByWorkspace, selectedChannelId]);
  const channelWorkspace = useMemo(
    () =>
      activeChannel !== null
        ? (workspaces.find((w) => w.id === activeChannel.workspaceId) ?? selectedWorkspace)
        : selectedWorkspace,
    [activeChannel, workspaces, selectedWorkspace],
  );
  const vocab = useMemo(() => getVocab(channelWorkspace), [channelWorkspace]);
  const workspaceId = activeChannel?.workspaceId ?? selectedWorkspaceId;

  const activeChannelDraft =
    activeChannel !== null ? (draftByChannelId[activeChannel.id] ?? '') : composerDraft;
  const activeComposerError =
    activeChannel !== null ? (composerErrorByChannelId[activeChannel.id] ?? null) : null;
  const activeComposerNotice =
    activeChannel !== null ? (composerNoticeByChannelId[activeChannel.id] ?? null) : null;
  const activeComposerSubmitting =
    activeChannel !== null ? pendingSubmissionByChannelId[activeChannel.id] !== undefined : false;
  const activeComposerAborting =
    activeChannel !== null ? abortingByChannelId[activeChannel.id] === true : false;

  const derived = useCenterStreamDerived({
    activeChannel,
    channelWorkspace,
    workspaceId,
    activeChannelDraft,
  });

  const actions = useCenterStreamActions({
    activeChannel,
    channelWorkspace,
    workspaceId,
    activeRole: derived.activeRole,
    channelEffectiveRoot: derived.channelEffectiveRoot,
    creatingStarterChannel,
    setCreatingStarterChannel,
    isNearBottomRef,
    inFlightPermIdsRef,
    inFlightPlanActionRef,
    permStateById,
    setPermStateById,
    setResolvingPermIds,
  });

  const liveStreamSignature = derived.channelLiveStreams
    .map(
      (s) =>
        `${s.runId}:${s.text.length}:${s.thinking.length}:${s.toolCalls.length}:${s.markers?.length ?? 0}`,
    )
    .join('|');

  useCenterStreamEffects({
    activeChannel,
    pickedAgentId: derived.pickedAgentId,
    combinedInternalEntries: derived.combinedInternalEntries,
    channelPendingPermissions: derived.channelPendingPermissions,
    channelLiveStreamsSignature: liveStreamSignature,
    messagesLength: derived.messages.length,
    awaitingPlanId: derived.awaitingPlan?.id,
    latestRoomCardId: derived.latestRoomCard?.id ?? null,
    targetStreamCard,
    messageListRef,
    permissionCardRefs,
    seenPermissionKeysRef,
    suppressAutoScrollRef,
    pendingAsyncScrollRef,
    isNearBottomRef,
    prevChannelIdRef,
    hasSelectedAnyChannelRef,
    autoPickedTokenRef,
    setShowScrollBottom,
    setPickOpen,
    setMobileHeaderMenuOpen,
    setHighlightedPermissionId,
    setChannelDraft,
    setComposerDraft,
    syncSystemLogEntries,
    focusInboxStreamCard,
  });

  function handleChangeChannelDraft(nextDraft: string): void {
    if (activeChannel !== null) {
      setChannelDraft(activeChannel.id, nextDraft);
      if (composerNoticeByChannelId[activeChannel.id] !== null) {
        setChannelComposerNotice(activeChannel.id, null);
      }
    }
    setComposerDraft(nextDraft);
  }

  function focusComposerWithPrefix(prefix?: string): void {
    if (prefix !== undefined) {
      if (activeChannel !== null) setChannelDraft(activeChannel.id, prefix);
      setComposerDraft(prefix);
    }
    composerRef.current?.focus();
  }

  function handleSelectStarterPrompt(prompt: string): void {
    const currentDraft =
      activeChannel !== null
        ? (useChatStore.getState().draftByChannelId[activeChannel.id] ?? '')
        : useAppStore.getState().composerDraft;
    if (currentDraft.trim().length > 0) {
      if (activeChannel !== null) {
        setChannelComposerNotice(
          activeChannel.id,
          '草稿已有内容，未覆盖示例；如需使用示例请先清空草稿。',
        );
      }
      composerRef.current?.focus();
      return;
    }
    focusComposerWithPrefix(prompt);
  }

  function handleRequestPlanAdjust(plan: ExecutionPlan): void {
    const prefix = `请调整执行计划「${plan.title}」：\n`;
    const currentDraft =
      activeChannel !== null
        ? (useChatStore.getState().draftByChannelId[activeChannel.id] ?? '')
        : useAppStore.getState().composerDraft;
    if (currentDraft.trim().length > 0) {
      if (activeChannel !== null) {
        setChannelComposerNotice(
          activeChannel.id,
          `草稿已有内容，未覆盖；请直接补充对计划「${plan.title}」的调整要求。`,
        );
      }
      composerRef.current?.focus();
      return;
    }
    focusComposerWithPrefix(prefix);
  }

  function navigateToChannelSafely(targetChannelId: string, failureTitle: string): void {
    requestGuardedAction(() => {
      void selectChannel(targetChannelId).catch((err) => {
        pushNotification(
          'warning',
          failureTitle,
          err instanceof Error ? err.message : '目标频道可能已被删除或暂不可用。',
        );
      });
    });
  }

  async function handleHandoffRoomCard(cardId: string): Promise<void> {
    const result = await handoffRoomCard(cardId);
    if (result === null) return;
    pushNotification('success', '已转交规划', '新建了一条干净的规划频道，只带这张需求卡。');
    navigateToChannelSafely(result.channel.id, '无法自动打开转交后的频道');
  }

  function handlePickAgent(agentId: string): void {
    const member = derived.roomMembers.find((m) => m.id === agentId);
    if (member === undefined || !isSpeakableMember(member) || activeChannel === null) return;
    setPickOpen(false);
    const nextToken = formatRoomMentionToken(member.displayName);
    let nextDraft = activeChannelDraft;
    if (autoPickedTokenRef.current !== null) {
      const { nextDraft: replacedDraft, replaced } = replaceOrRemoveAutoMentionToken(
        activeChannelDraft,
        autoPickedTokenRef.current,
        nextToken,
      );
      if (replaced) nextDraft = replacedDraft;
      else if (derivePickedAgentFromDraft(activeChannelDraft, derived.roomMembers) !== agentId) {
        nextDraft =
          activeChannelDraft.length > 0 ? `${nextToken} ${activeChannelDraft}` : `${nextToken} `;
      }
    } else if (derivePickedAgentFromDraft(activeChannelDraft, derived.roomMembers) !== agentId) {
      nextDraft =
        activeChannelDraft.length > 0 ? `${nextToken} ${activeChannelDraft}` : `${nextToken} `;
    }
    autoPickedTokenRef.current = nextToken;
    if (nextDraft !== activeChannelDraft) handleChangeChannelDraft(nextDraft);
    composerRef.current?.focus();
  }

  const centerPaneInert = workbenchMaximized && !diffPaneCollapsed;

  if (workspaces.length === 0 || activeChannel === null) {
    return (
      <StreamEmptyWorkspace
        className={className}
        centerPaneInert={centerPaneInert}
        stageHeaderActive={stageHeaderActive}
        workspacesCount={workspaces.length}
        initialDataLoaded={initialDataLoaded}
        channelWorkspace={channelWorkspace}
        vocab={vocab}
        creatingStarterChannel={creatingStarterChannel}
        onOpenWorkspaceImport={() => setWorkspaceImportOpen(true)}
        onOpenEnginesSettings={() => openSettings('engines')}
        onQuickCreateChannel={(type, iso) => void actions.handleQuickCreateChannel(type, iso)}
        onSelectStarterPrompt={(prompt) => focusComposerWithPrefix(prompt)}
      />
    );
  }

  const isGroupChannel = activeChannel.type === 'group';
  const derivedChannelPresence = inboxModel.presenceByChannelId[activeChannel.id];
  const channelPresence: 'attend' | 'run' | 'done' =
    derivedChannelPresence === 'attend' ||
    derived.channelPendingPermissions.length > 0 ||
    derived.awaitingPlan !== null ||
    derived.activePlannerPlan?.status === 'ready_to_merge'
      ? 'attend'
      : derived.hasActiveChannelRun ||
          derived.activeSubtaskStreamCount > 0 ||
          derived.activePlannerPlan?.status === 'running' ||
          derivedChannelPresence === 'run'
        ? 'run'
        : 'done';
  const channelStatusWord =
    channelPresence === 'attend' ? '需要你' : channelPresence === 'run' ? '进行中' : '已完成';
  const queuedCount = queuedCountByChannel[activeChannel.id] ?? 0;

  return (
    <main
      id="center-pane"
      className={className ? `center-pane center-stream ${className}` : 'center-pane center-stream'}
      data-channel-type={activeChannel.type}
      aria-hidden={centerPaneInert ? 'true' : undefined}
      inert={centerPaneInert ? true : undefined}
    >
      <StreamHeaderBar
        activeChannel={activeChannel}
        channelWorkspace={channelWorkspace}
        vocab={vocab}
        stageHeaderActive={stageHeaderActive}
        channelPresence={channelPresence}
        channelStatusWord={channelStatusWord}
        activePlannerPlan={derived.activePlannerPlan}
        changedFileCount={derived.changedFileCount}
        totalAdditions={derived.totalAdditions}
        totalDeletions={derived.totalDeletions}
        channelEffectiveRoot={derived.channelEffectiveRoot}
        headerDiffScope={derived.headerDiffScope}
        diffPaneCollapsed={diffPaneCollapsed}
        setDiffPaneCollapsed={setDiffPaneCollapsed}
        dockOpen={dockOpen}
        toggleSystemLogDock={toggleSystemLogDock}
        creatingCard={derived.creatingCard}
        hasUserRoomMessage={derived.hasUserRoomMessage}
        membersCount={derived.members.length}
        membersLoading={
          channelMembers[activeChannel.id] === undefined ||
          (!initialDataLoaded && rosterAgents.length === 0)
        }
        groupMenuOpen={groupMenuOpen}
        setGroupMenuOpen={setGroupMenuOpen}
        groupMenuAnchorRef={groupMenuAnchorRef}
        groupMenuRef={groupMenuRef}
        mobileHeaderMenuOpen={mobileHeaderMenuOpen}
        setMobileHeaderMenuOpen={setMobileHeaderMenuOpen}
        mobileHeaderMenuAnchorRef={mobileHeaderMenuAnchorRef}
        mobileHeaderMenuRef={mobileHeaderMenuRef}
        setMembersModalOpen={setMembersModalOpen}
        inboxAttentionCount={inboxModel.attentionCount}
        inboxRunningCount={inboxModel.running.length}
        inboxLaterCount={inboxModel.later.length}
        hasInboxBrief={inboxBrief !== null}
        openTodoDrawer={openInboxTodoDrawer}
        navigationOrigin={navigationOrigin}
        activeView={activeView}
        selectedChannelId={selectedChannelId}
        isGroupChannel={isGroupChannel}
        lastRealRouting={derived.lastRealRouting}
        nextSpeaker={derived.nextSpeaker}
        roomMembers={derived.roomMembers}
        pickedAgentId={derived.pickedAgentId}
        pickOpen={pickOpen}
        setPickOpen={setPickOpen}
        onPickAgent={handlePickAgent}
        onCancelPick={() => {
          setPickOpen(false);
          if (autoPickedTokenRef.current !== null) {
            const { nextDraft, replaced } = replaceOrRemoveAutoMentionToken(
              activeChannelDraft,
              autoPickedTokenRef.current,
              null,
            );
            if (replaced && nextDraft !== activeChannelDraft) handleChangeChannelDraft(nextDraft);
            autoPickedTokenRef.current = null;
          }
        }}
        onCreateRoomCard={() => {
          isNearBottomRef.current = true;
          void createRoomCard(activeChannel.id);
        }}
        onOpenAllChanges={actions.handleOpenAllChanges}
        onSelectPlan={(planId) => void selectPlan(planId)}
        onOpenAllChangesTab={openAllChangesTab}
        onToggleWorkbench={toggleWorkbenchForChannel}
        pushNotification={pushNotification}
      />

      <div className="stream-scroll-wrap">
        <div
          id="center-stream"
          ref={messageListRef}
          className="stream-scroll scroller"
          data-channel-id={activeChannel.id}
          data-messages-ready={hasChannelMessages && !loadingMessages ? 'true' : 'false'}
          aria-label="频道消息列表"
          onScroll={() => {
            const el = messageListRef.current;
            if (el === null) return;
            pendingAsyncScrollRef.current = null;
            const nearBottom =
              el.scrollHeight - el.scrollTop - el.clientHeight <= AUTO_SCROLL_THRESHOLD_PX;
            isNearBottomRef.current = nearBottom;
            setShowScrollBottom(!nearBottom);
          }}
        >
          <div
            className={`stream-inner${derived.messages.length === 0 && derived.channelLiveStreams.length === 0 ? ' stream-inner--empty' : ''}`}
          >
            {derived.messages.length === 0 &&
            derived.channelLiveStreams.length === 0 &&
            derived.latestHandoffCard === null &&
            !(activeChannel.type === 'planner' && derived.hasHandoffCardMessage) ? (
              <EmptyThreadStarter
                workspace={channelWorkspace}
                channel={activeChannel}
                creatingChannel={creatingStarterChannel}
                hasExistingDraft={activeChannelDraft.trim().length > 0}
                onOpenWorkspaceImport={() => setWorkspaceImportOpen(true)}
                onOpenEnginesSettings={() => openSettings('engines')}
                onQuickCreateChannel={(type, iso) =>
                  void actions.handleQuickCreateChannel(type, iso)
                }
                onSelectStarterPrompt={handleSelectStarterPrompt}
              />
            ) : null}

            {derived.latestHandoffCard !== null ? (
              <RoomRequirementCard
                card={derived.latestHandoffCard}
                variant="handoff"
                onContinueDiscussion={() => composerRef.current?.focus()}
                onBackToRoom={() =>
                  navigateToChannelSafely(
                    derived.latestHandoffCard!.sourceGroupRoomId,
                    '无法回到原圆桌频道',
                  )
                }
              />
            ) : activeChannel.type === 'planner' && derived.hasHandoffCardMessage ? (
              <RoomHandoffCardStatus
                loading={derived.cardsLoading}
                error={derived.cardError}
                fallbackContent={derived.handoffCardMessage?.content ?? null}
                onRetry={() => void loadRoomCards(activeChannel.id, 'target')}
              />
            ) : null}

            <StreamPersistedMessages
              messages={derived.messages}
              activeChannel={activeChannel}
              isGroupChannel={isGroupChannel}
              workspaceId={workspaceId}
              channelEffectiveRoot={derived.channelEffectiveRoot}
              rosterMap={derived.rosterMap}
              driversModels={driversModels}
              knownFiles={derived.knownFiles}
              knownTopLevelDirs={derived.knownTopLevelDirs}
              focusedDiffFilePath={focusedDiffFilePath}
              steeredInlineMessageIds={derived.steeredInlineMessageIds}
              supersededProposalCardIds={derived.supersededProposalCardIds}
              suppressedThinkingMsgIds={derived.suppressedThinkingMsgIds}
              unansweredByMessageId={derived.unansweredByMessageId}
              activeComposerSubmitting={activeComposerSubmitting}
              hasActiveChannelRun={derived.hasActiveChannelRun}
              sendMessage={sendMessage}
              handleOpenContentFile={actions.handleOpenContentFile}
              handleFocusDiffFile={actions.handleFocusDiffFile}
              handleRetryWithEngine={actions.handleRetryWithEngine}
              handleSendRegular={actions.handleSendRegular}
            />

            <StreamLiveStreams
              channelLiveStreams={derived.channelLiveStreams}
              activeChannel={activeChannel}
              isGroupChannel={isGroupChannel}
              workspaceId={workspaceId}
              channelEffectiveRoot={derived.channelEffectiveRoot}
              activeRole={derived.activeRole}
              rosterMap={derived.rosterMap}
              driversModels={driversModels}
              messages={derived.messages}
              messageById={derived.messageById}
              knownFiles={derived.knownFiles}
              knownTopLevelDirs={derived.knownTopLevelDirs}
              unansweredByMessageId={derived.unansweredByMessageId}
              routingStatusByChannel={routingStatusByChannel}
              latestRoutingReceiptByChannelId={latestRoutingReceiptByChannelId}
              channelPendingPermissions={derived.channelPendingPermissions}
              internalStreamRunIds={derived.internalStreamRunIds}
              internalStreamThinkingRunIds={derived.internalStreamThinkingRunIds}
              activeComposerSubmitting={activeComposerSubmitting}
              hasActiveChannelRun={derived.hasActiveChannelRun}
              openSystemLogDockFromStream={openSystemLogDockFromStream}
              handleOpenContentFile={actions.handleOpenContentFile}
              handleRetryWithEngine={actions.handleRetryWithEngine}
              handleSendRegular={actions.handleSendRegular}
            />

            <StreamPlanSection
              activeChannel={activeChannel}
              activePlannerPlan={derived.activePlannerPlan}
              activePlannerPlanDetail={derived.activePlannerPlanDetail}
              awaitingPlan={derived.awaitingPlan}
              awaitingPlanDetail={derived.awaitingPlanDetail}
              activeSubtaskStreamCount={derived.activeSubtaskStreamCount}
              rosterMap={derived.rosterMap}
              selectedSubtaskId={selectedSubtaskId}
              pendingSubtaskActionById={pendingSubtaskActionById}
              subtaskActionErrorById={subtaskActionErrorById}
              autoApproveSaving={autoApproveSaving}
              setAutoApproveSaving={setAutoApproveSaving}
              autoApproveErrorByChannel={autoApproveErrorByChannel}
              setAutoApproveErrorByChannel={setAutoApproveErrorByChannel}
              dirtyTreeConflictPlanId={dirtyTreeConflictPlanId}
              mutatingPlan={mutatingPlan}
              updateChannel={updateChannel}
              pushNotification={pushNotification}
              handleApprovePlan={actions.handleApprovePlan}
              handleRequestPlanAdjust={handleRequestPlanAdjust}
              handleCancelAwaitingPlan={actions.handleCancelAwaitingPlan}
              clearDirtyTreeConflict={clearDirtyTreeConflict}
              pauseSubtask={pauseSubtask}
              continueSubtask={continueSubtask}
              selectSubtask={selectSubtask}
              selectPlan={selectPlan}
              handleOpenAllChanges={actions.handleOpenAllChanges}
              openSubtaskDrawer={openSubtaskDrawer}
            />

            <StreamPermissionCards
              channelPendingPermissions={derived.channelPendingPermissions}
              channelNeedsActionItems={derived.channelNeedsActionItems}
              permissionLifecycleById={permissionLifecycleById}
              resolvingPermIds={resolvingPermIds}
              permStateById={permStateById}
              highlightedPermissionId={highlightedPermissionId}
              rosterMap={derived.rosterMap}
              channelWorkspace={channelWorkspace}
              activePlannerPlan={derived.activePlannerPlan}
              activePlannerPlanDetail={derived.activePlannerPlanDetail}
              planDetailsById={planDetailsById}
              permissionCardRefs={permissionCardRefs}
              handleResolvePermission={actions.handleResolvePermission}
              openTodoDrawer={openInboxTodoDrawer}
            />

            {isGroupChannel ? (
              <StreamRoomCards
                activeChannelId={activeChannel.id}
                unresolvedLines={derived.unresolvedLines}
                cardError={derived.cardError}
                cardsLoading={derived.cardsLoading}
                latestRoomCard={derived.latestRoomCard}
                channelCardsCount={derived.channelCards.length}
                handingOffCardId={handingOffCardId}
                creatingCard={derived.creatingCard}
                onRetryLoadCards={() => void loadRoomCards(activeChannel.id, 'source')}
                onDismissError={() => clearRoomCardError(activeChannel.id)}
                onReextract={() => {
                  isNearBottomRef.current = true;
                  void createRoomCard(activeChannel.id);
                }}
                onContinueDiscussion={() => composerRef.current?.focus()}
                onHandoff={(cardId) => void handleHandoffRoomCard(cardId)}
                onOpenTargetChannel={(channelId) =>
                  navigateToChannelSafely(channelId, '无法打开转交后的频道')
                }
              />
            ) : null}
          </div>
        </div>
      </div>

      {showScrollBottom ? (
        <div id="composer-new-messages" className="composer-hint-bar" role="status">
          <button
            type="button"
            className="composer-hint-btn"
            onClick={() => {
              const el = messageListRef.current;
              if (el !== null) el.scrollTop = el.scrollHeight;
              isNearBottomRef.current = true;
              setShowScrollBottom(false);
            }}
          >
            <ArrowDown size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>下方有新内容 · 回到最新</span>
          </button>
        </div>
      ) : null}

      {dockOpen ? <SystemLogDock channelId={activeChannel.id} /> : null}

      {activeChannel.type === 'planner' && derived.activePlannerPlan !== null ? (
        <PlanDock
          plan={derived.activePlannerPlan}
          detail={derived.activePlannerPlanDetail}
          rosterMap={derived.rosterMap}
          streamContainerRef={messageListRef}
          onOpenReview={() => {
            void useReviewStore
              .getState()
              .openReview(
                derived.activePlannerPlan!.id,
                derived.activePlannerPlan!.workspaceId,
                derived.activePlannerPlan!.plannerChannelId,
                { maximize: true },
              );
          }}
          onOpenSubtask={(subId) => openSubtaskDrawer(subId)}
          onJumpToDelivery={() => {
            const cardEl = messageListRef.current?.querySelector<HTMLElement>(
              '.delivery-card, .delivery-receipt',
            );
            cardEl?.scrollIntoView({ block: 'start' });
          }}
          onJumpToTop={() => {
            const el = messageListRef.current;
            if (el !== null) {
              el.scrollTop = 0;
              const hasMoreBelow = el.scrollHeight - el.clientHeight > AUTO_SCROLL_THRESHOLD_PX;
              isNearBottomRef.current = !hasMoreBelow;
              setShowScrollBottom(hasMoreBelow);
            }
          }}
        />
      ) : null}

      <UnifiedComposer
        channel={activeChannel}
        branchLabel={vocab.branchBadgeLabel}
        activeRole={derived.activeRole}
        rosterAgents={rosterAgents}
        members={derived.members}
        skills={skills}
        driversModels={driversModels}
        draft={activeChannelDraft}
        hasActiveRun={derived.hasActiveChannelRun}
        queueKnowledge={resolveChannelQueueKnowledge(
          {
            queuedCountByChannel,
            queuedItemsByChannel,
            pendingSubmissionByChannelId,
            pendingQueueRequestsByChannelId,
            queueUnknownAfterReconnectByChannelId,
          },
          activeChannel.id,
        )}
        queuedCount={queuedCount}
        submitting={activeComposerSubmitting}
        aborting={activeComposerAborting}
        composerError={activeComposerError}
        composerNotice={activeComposerNotice}
        composerRef={composerRef}
        onChangeDraft={handleChangeChannelDraft}
        onUpdateChannel={(patch) => updateChannel(activeChannel.id, patch).then(() => undefined)}
        onOpenSettings={(section, opts) => {
          rememberNavigationOrigin();
          openSettings(section, opts);
        }}
        onSendMessage={actions.handleSendRegular}
        onQueue={actions.handleQueueMessage}
        onSteer={actions.handleSteerMessage}
        onAbort={actions.handleAbortRun}
      />

      <SubtaskDetailDrawer
        open={subtaskDrawerId !== null}
        subtaskId={subtaskDrawerId}
        planId={derived.activePlannerPlan?.id ?? null}
        focusIntent={subtaskDrawerFocusIntent}
        focusNonce={subtaskDrawerFocusNonce}
        onClose={() => openSubtaskDrawer(null)}
      />

      {activeChannel.type === 'group' ? (
        <RoomMembersModal
          open={membersModalOpen}
          onClose={() => setMembersModalOpen(false)}
          channelId={activeChannel.id}
          channelTitle={activeChannel.title}
        />
      ) : null}
    </main>
  );
}
