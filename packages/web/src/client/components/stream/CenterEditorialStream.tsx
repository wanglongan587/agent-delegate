import {
  type Channel,
  type ChannelMember,
  type ExecutionPlan,
  type GroupRoutingTier,
  type Message,
  type PermissionDecision,
  type PermissionRequestRecord,
  type RequirementCard,
  type RfcRule,
  type RosterAgent,
  supportsPlannerMcp,
} from '@agent-delegate/shared';
import {
  ArrowDown,
  ArrowRight,
  CheckCircle2,
  Clapperboard,
  ExternalLink,
  GitBranch,
  Hash,
  ListOrdered,
  MessageSquare,
  PanelRightOpen,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import { getVocab } from '../../lib/vocab.js';
import { makeScopedDiffKey, useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { HandoffModal } from '../modals/HandoffModal.js';
import { RoomMembersModal } from '../modals/RoomMembersModal.js';
import { Badge, Button, MarkdownView } from '../ui/index.js';
import { type ChangedFileItem, ChangedFilesStrip } from './ChangedFilesStrip.js';
import { DelegationList } from './DelegationList.js';
import { EmptyThreadStarter } from './EmptyThreadStarter.js';
import { PlanApprovalCard } from './PlanApprovalCard.js';
import { RfcConsensusCard } from './RfcConsensusCard.js';
import { RfcFooterControls, RfcSeatStrip, rfcRuleLabel } from './RfcReviewControls.js';
import { SubtaskDetailDrawer } from './SubtaskDetailDrawer.js';
import { UnifiedComposer } from './UnifiedComposer.js';
import { WorkTrace, type WorkTraceStep } from './WorkTrace.js';

export interface CenterEditorialStreamProps {
  readonly className?: string;
}

function splitThinkingBlocks(content: string): {
  readonly thinking: string | null;
  readonly body: string;
} {
  const regex = /<thinking>([\s\S]*?)<\/thinking>/gi;
  const thoughts: string[] = [];
  const stripped = content.replace(regex, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed.length > 0) {
      thoughts.push(trimmed);
    }
    return '';
  });
  return {
    thinking: thoughts.length > 0 ? thoughts.join('\n\n') : null,
    body: stripped.trim(),
  };
}

function resolveSenderClass(senderType: Message['senderType']): string {
  switch (senderType) {
    case 'user':
      return 'turn-entry turn-entry--user';
    case 'director':
      return 'turn-entry turn-entry--director';
    case 'system':
      return 'turn-entry turn-entry--system';
    case 'agent':
      return 'turn-entry';
  }
}

function routingTierLabel(tier: GroupRoutingTier): string {
  switch (tier) {
    case 'L0':
      return 'L0 规则快筛';
    case 'L1':
      return 'L1 预热路由';
    case 'L2':
      return 'L2 轻量 API';
    case 'fallback':
      return '兜底路由';
  }
}

function permissionCategoryLabel(category: string): string {
  switch (category) {
    case 'bash':
    case 'shell':
      return '命令执行';
    case 'edit':
      return '文件编辑';
    case 'write':
      return '文件写入';
    case 'read':
      return '文件读取';
    case 'network':
      return '网络访问';
    case 'mcp':
      return 'MCP 工具';
    default:
      return category;
  }
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const AUTO_SCROLL_THRESHOLD_PX = 64;

export function CenterEditorialStream({ className }: CenterEditorialStreamProps): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const driversModels = useAppStore((s) => s.driversModels);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const scenarios = useAppStore((s) => s.scenarios);
  const selectedScenarioId = useAppStore((s) => s.selectedScenarioId);
  const composerDraft = useAppStore((s) => s.composerDraft);
  const composerAnchors = useAppStore((s) => s.composerAnchors);
  const composerAnchorsByChannelId = useAppStore((s) => s.composerAnchorsByChannelId);
  const directorMode = useAppStore((s) => s.directorMode);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);

  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const removeComposerAnchor = useAppStore((s) => s.removeComposerAnchor);
  const clearComposerAnchors = useAppStore((s) => s.clearComposerAnchors);
  const setDirectorMode = useAppStore((s) => s.setDirectorMode);
  const selectScenario = useAppStore((s) => s.selectScenario);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setFocusedDiffFilePath = useAppStore((s) => s.setFocusedDiffFilePath);
  const setActiveDiffScope = useAppStore((s) => s.setActiveDiffScope);
  const silentGitInit = useAppStore((s) => s.silentGitInit);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const setWorkspaceImportOpen = useAppStore((s) => s.setWorkspaceImportOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const resolvePermission = useAppStore((s) => s.resolvePermission);
  const pushNotification = useAppStore((s) => s.pushNotification);
  const findOrCreatePlannerAgent = useAppStore((s) => s.findOrCreatePlannerAgent);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const channelMembers = useChatStore((s) => s.channelMembers);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const draftByChannelId = useChatStore((s) => s.draftByChannelId);
  const setChannelDraft = useChatStore((s) => s.setChannelDraft);
  const clearChannelDraft = useChatStore((s) => s.clearChannelDraft);
  const requirementCardsByWorkspace = useChatStore((s) => s.requirementCardsByWorkspace);
  const routingStatusByChannel = useChatStore((s) => s.routingStatusByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);
  const activeRunIdsByChannel = useChatStore((s) => s.activeRunIdsByChannel);
  const queuedCountByChannel = useChatStore((s) => s.queuedCountByChannel);
  const queuedItemsByChannel = useChatStore((s) => s.queuedItemsByChannel);
  const consensusCardByChannel = useChatStore((s) => s.consensusCardByChannel);
  const subtaskDrawerId = useChatStore((s) => s.subtaskDrawerId);
  const extractingCard = useChatStore((s) => s.extractingCard);

  const createChannel = useChatStore((s) => s.createChannel);
  const updateChannel = useChatStore((s) => s.updateChannel);
  const updateGroupRoom = useChatStore((s) => s.updateGroupRoom);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const sendDirectorInstruction = useChatStore((s) => s.sendDirectorInstruction);
  const continueGroupRoom = useChatStore((s) => s.continueGroupRoom);
  const pauseGroupRoom = useChatStore((s) => s.pauseGroupRoom);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const steerChannel = useChatStore((s) => s.steerChannel);
  const queueChannelMessage = useChatStore((s) => s.queueChannelMessage);
  const abortChannel = useChatStore((s) => s.abortChannel);
  const synthesizeRfc = useChatStore((s) => s.synthesizeRfc);
  const createPlanFromRfc = useChatStore((s) => s.createPlanFromRfc);
  const openSubtaskDrawer = useChatStore((s) => s.openSubtaskDrawer);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const planDiffsByKey = usePlanStore((s) => s.planDiffsByKey);
  const dirtyTreeConflictPlanId = usePlanStore((s) => s.dirtyTreeConflictPlanId);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const approvePlan = usePlanStore((s) => s.approvePlan);
  const cancelPlan = usePlanStore((s) => s.cancelPlan);
  const clearDirtyTreeConflict = usePlanStore((s) => s.clearDirtyTreeConflict);
  const selectPlan = usePlanStore((s) => s.selectPlan);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);

  const [continueTurnsInput, setContinueTurnsInput] = useState(5);
  const [handoffModalOpen, setHandoffModalOpen] = useState(false);
  const [membersModalOpen, setMembersModalOpen] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [composerSubmitting, setComposerSubmitting] = useState(false);
  const [handingOffRfc, setHandingOffRfc] = useState(false);
  const [resolvingPermIds, setResolvingPermIds] = useState<ReadonlySet<string>>(new Set());
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [creatingStarterChannel, setCreatingStarterChannel] = useState(false);

  const messageListRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const composerSubmissionRef = useRef(false);
  const prevChannelIdRef = useRef<string | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const permissionCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const seenPermissionKeysRef = useRef<Set<string>>(new Set());

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );

  const activeChannel: Channel | null = useMemo(() => {
    if (selectedChannelId === null) {
      return null;
    }
    for (const channels of Object.values(channelsByWorkspace)) {
      const found = channels.find((c) => c.id === selectedChannelId);
      if (found !== undefined) {
        return found;
      }
    }
    return null;
  }, [channelsByWorkspace, selectedChannelId]);

  const channelWorkspace = useMemo(() => {
    if (activeChannel !== null) {
      return workspaces.find((w) => w.id === activeChannel.workspaceId) ?? selectedWorkspace;
    }
    return selectedWorkspace;
  }, [activeChannel, workspaces, selectedWorkspace]);

  const vocab = useMemo(() => getVocab(channelWorkspace), [channelWorkspace]);

  useEffect(() => {
    if (activeChannel?.type !== 'group' && directorMode) {
      setDirectorMode(false);
    }
    setComposerError(null);
    composerSubmissionRef.current = false;
    setComposerSubmitting(false);
    isNearBottomRef.current = true;
    setShowScrollBottom(false);

    const nextId = activeChannel?.id ?? null;
    if (nextId !== null) {
      const storedByChannel = useChatStore.getState().draftByChannelId;
      if (prevChannelIdRef.current === null && !(nextId in storedByChannel)) {
        const initialDraft = useAppStore.getState().composerDraft;
        if (initialDraft.length > 0) {
          setChannelDraft(nextId, initialDraft);
        }
      } else {
        setComposerDraft(storedByChannel[nextId] ?? '');
      }
    }
    prevChannelIdRef.current = nextId;
  }, [activeChannel?.id, activeChannel?.type, directorMode, setChannelDraft, setComposerDraft, setDirectorMode]);

  const activeChannelDraft =
    activeChannel !== null ? (draftByChannelId[activeChannel.id] ?? '') : composerDraft;

  function handleChangeChannelDraft(nextDraft: string): void {
    if (activeChannel !== null) {
      setChannelDraft(activeChannel.id, nextDraft);
    }
    setComposerDraft(nextDraft);
  }

  const rosterMap = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

  const plannerAgent =
    activeChannel?.type === 'planner' && activeChannel.plannerAgentId !== null
      ? rosterMap.get(activeChannel.plannerAgentId)
      : undefined;

  const activeRole =
    activeChannel !== null
      ? (activeChannel.defaultRoleId !== null
          ? rosterMap.get(activeChannel.defaultRoleId)
          : plannerAgent) ?? rosterAgents.find((a) => a.enabled)
      : rosterAgents.find((a) => a.enabled);

  // Only enforce Planner MCP setup when channel is using an orchestrator or unassigned planner slot.
  // Explicit specialist direct chat (defaultRoleId pointing to canDelegate === false) never needs planner setup!
  const isSpecialistDirectMode =
    activeChannel?.type === 'planner' &&
    activeChannel.defaultRoleId !== null &&
    activeRole?.canDelegate === false;

  const plannerNeedsSetup =
    activeChannel?.type === 'planner' &&
    !isSpecialistDirectMode &&
    (plannerAgent === undefined ||
      !plannerAgent.enabled ||
      !supportsPlannerMcp(plannerAgent.adapterId, doctorReport));

  const workspaceId = activeChannel?.workspaceId ?? selectedWorkspaceId;
  const channelMap = useMemo(() => {
    const map = new Map<string, Channel>();
    const wsChannels = workspaceId !== null ? (channelsByWorkspace[workspaceId] ?? []) : [];
    for (const ch of wsChannels) {
      map.set(ch.id, ch);
    }
    return map;
  }, [channelsByWorkspace, workspaceId]);

  const messages = activeChannel !== null ? (messagesByChannel[activeChannel.id] ?? []) : [];
  const members: readonly ChannelMember[] =
    activeChannel !== null ? (channelMembers[activeChannel.id] ?? []) : [];
  const routingStatus =
    activeChannel !== null ? routingStatusByChannel[activeChannel.id] : undefined;
  const activeRunIds =
    activeChannel !== null ? (activeRunIdsByChannel[activeChannel.id] ?? []) : [];
  const queuedCount =
    activeChannel !== null ? (queuedCountByChannel[activeChannel.id] ?? 0) : 0;
  const queuedItems =
    activeChannel !== null ? (queuedItemsByChannel[activeChannel.id] ?? []) : [];
  const workspaceCards =
    workspaceId !== null ? (requirementCardsByWorkspace[workspaceId] ?? []) : [];

  const activeConsensusCard: RequirementCard | null = useMemo(() => {
    if (activeChannel === null || activeChannel.type !== 'group') {
      return null;
    }
    const mapped = consensusCardByChannel[activeChannel.id];
    if (mapped !== undefined) {
      return mapped;
    }
    const confirmedCards = workspaceCards.filter(
      (c) =>
        c.sourceGroupRoomId === activeChannel.id &&
        (c.status === 'confirmed' || c.status === 'handed_off'),
    );
    return confirmedCards[confirmedCards.length - 1] ?? null;
  }, [activeChannel, consensusCardByChannel, workspaceCards]);

  const activeScenario = useMemo(() => {
    const effectiveScenarioId =
      activeChannel !== null ? activeChannel.activeScenarioId : selectedScenarioId;
    if (!effectiveScenarioId) {
      return null;
    }
    return scenarios.find((s) => s.id === effectiveScenarioId) ?? null;
  }, [activeChannel, selectedScenarioId, scenarios]);

  const { channelLiveStreams, runningChannelStreamCount, activeSubtaskStreamCount } = useMemo(() => {
    if (activeChannel === null) {
      return {
        channelLiveStreams: [],
        runningChannelStreamCount: 0,
        activeSubtaskStreamCount: 0,
      };
    }
    const channelStreams = [];
    let runningCount = 0;
    let subtaskStreamCount = 0;
    for (const stream of Object.values(liveStreamsByRunId)) {
      if (stream.channelId !== activeChannel.id) {
        continue;
      }
      const isSubtaskStream =
        stream.subtaskId !== undefined || stream.sessionId.startsWith('sub_');
      if (stream.status === 'running') {
        if (isSubtaskStream) {
          subtaskStreamCount += 1;
        } else {
          runningCount += 1;
          channelStreams.push(stream);
        }
        continue;
      }
      if (stream.status === 'failed' && !isSubtaskStream) {
        const superseded = messages.some(
          (m) =>
            (m.senderType === 'user' && m.createdAt > stream.startedAt) ||
            (m.senderType === 'system' &&
              m.createdAt >= stream.startedAt &&
              /失败|中断|错误|异常|超时|不可用|failed|aborted|error/i.test(m.content)),
        );
        if (!superseded) {
          channelStreams.push(stream);
        }
      }
    }
    return {
      channelLiveStreams: channelStreams,
      runningChannelStreamCount: runningCount,
      activeSubtaskStreamCount: subtaskStreamCount,
    };
  }, [liveStreamsByRunId, activeChannel, messages]);

  const hasActiveChannelRun = activeRunIds.length > 0 || runningChannelStreamCount > 0;

  const activePlannerPlan: ExecutionPlan | null = useMemo(() => {
    if (activeChannel === null || activeChannel.type !== 'planner') {
      return null;
    }
    const plans = plansByWorkspace[activeChannel.workspaceId] ?? [];
    if (activeChannel.activePlanId !== null) {
      const found = plans.find((p) => p.id === activeChannel.activePlanId);
      if (found !== undefined) {
        return found;
      }
    }
    const channelPlans = plans.filter((p) => p.plannerChannelId === activeChannel.id);
    return channelPlans[channelPlans.length - 1] ?? null;
  }, [activeChannel, plansByWorkspace]);

  const activePlannerPlanDetail =
    activePlannerPlan !== null ? planDetailsById[activePlannerPlan.id] : undefined;

  const activePlanDiff =
    activePlannerPlan !== null ? planDiffsByKey[activePlannerPlan.id] : undefined;

  const lastTurnScopedDiff =
    workspaceId !== null
      ? scopedDiffsByKey[makeScopedDiffKey(workspaceId, 'last_turn')]
      : undefined;
  const activeScopedDiff =
    workspaceId !== null
      ? scopedDiffsByKey[makeScopedDiffKey(workspaceId, activeDiffScope)]
      : undefined;

  const liveScopedFiles: readonly ChangedFileItem[] = useMemo(() => {
    const sourceDiff = activeScopedDiff ?? lastTurnScopedDiff;
    const raw = Array.isArray(sourceDiff?.files) ? sourceDiff.files : [];
    return raw.map((f) => ({
      path: f.filePath,
      status: f.status,
      added: f.additions,
      removed: f.deletions,
      fileDecision: f.fileDecision ?? null,
      isBinary: f.isBinary,
      tooLarge: f.tooLarge,
    }));
  }, [activeScopedDiff, lastTurnScopedDiff]);

  const runningSubtasksFromPlan = useMemo(() => {
    if (activePlannerPlanDetail === undefined) {
      return 0;
    }
    return activePlannerPlanDetail.subtasks.filter((st) => st.status === 'running').length;
  }, [activePlannerPlanDetail]);

  const runningSubtasksCount =
    activeChannel?.type === 'planner'
      ? Math.max(runningSubtasksFromPlan, activeSubtaskStreamCount)
      : 0;

  const awaitingPlan: ExecutionPlan | null = useMemo(() => {
    if (activeChannel === null || activeChannel.type !== 'planner') {
      return null;
    }
    const plans = plansByWorkspace[activeChannel.workspaceId] ?? [];
    if (activeChannel.activePlanId !== null) {
      const active = plans.find((p) => p.id === activeChannel.activePlanId);
      if (active?.status === 'awaiting_approval') {
        return active;
      }
    }
    return (
      plans.find(
        (p) => p.plannerChannelId === activeChannel.id && p.status === 'awaiting_approval',
      ) ?? null
    );
  }, [activeChannel, plansByWorkspace]);

  const awaitingPlanDetail =
    awaitingPlan !== null ? planDetailsById[awaitingPlan.id] : undefined;

  useEffect(() => {
    if (awaitingPlan !== null && awaitingPlanDetail === undefined) {
      void selectPlan(awaitingPlan.id).catch(() => {});
    }
  }, [awaitingPlan?.id, awaitingPlanDetail, selectPlan]);

  useEffect(() => {
    if (
      activePlannerPlan !== null &&
      activePlannerPlan.status !== 'awaiting_approval' &&
      activePlannerPlanDetail === undefined
    ) {
      void selectPlan(activePlannerPlan.id).catch(() => {});
    }
  }, [activePlannerPlan?.id, activePlannerPlan?.status, activePlannerPlanDetail, selectPlan]);

  const channelPendingPermissions: readonly PermissionRequestRecord[] = useMemo(() => {
    if (activeChannel === null) {
      return [];
    }
    const activeSubtaskIds = new Set(
      awaitingPlanDetail?.subtasks.map((s) => s.id) ??
        (activeChannel.type === 'planner' && activeChannel.activePlanId !== null
          ? (planDetailsById[activeChannel.activePlanId]?.subtasks.map((s) => s.id) ?? [])
          : []),
    );
    return pendingPermissions.filter((perm) => {
      if (perm.channelId === activeChannel.id) {
        return true;
      }
      if (
        perm.subtaskId !== null &&
        perm.subtaskId !== undefined &&
        activeSubtaskIds.has(perm.subtaskId)
      ) {
        return true;
      }
      return perm.channelId == null && perm.workspaceId === activeChannel.workspaceId;
    });
  }, [activeChannel, pendingPermissions, awaitingPlanDetail, planDetailsById]);

  useEffect(() => {
    if (activeChannel === null) {
      return;
    }
    let newestUnseenEl: HTMLElement | null = null;
    for (const req of channelPendingPermissions) {
      const key = `${activeChannel.id}:${req.requestId}`;
      if (!seenPermissionKeysRef.current.has(key)) {
        seenPermissionKeysRef.current.add(key);
        const el = permissionCardRefs.current.get(req.requestId) ?? null;
        if (el !== null) {
          newestUnseenEl = el;
        }
      }
    }
    if (newestUnseenEl !== null && typeof newestUnseenEl.scrollIntoView === 'function') {
      newestUnseenEl.scrollIntoView({ block: 'nearest' });
    }
  }, [activeChannel?.id, channelPendingPermissions]);

  const liveStreamSignature = channelLiveStreams
    .map((s) => `${s.runId}:${s.text.length}:${s.thinking.length}:${s.toolCalls.length}`)
    .join('|');

  useEffect(() => {
    const el = messageListRef.current;
    if (el === null) {
      return;
    }
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeChannel?.id, messages.length, liveStreamSignature, awaitingPlan?.id]);

  function handleMessageListScroll(): void {
    const el = messageListRef.current;
    if (el === null) {
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX;
    isNearBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom);
  }

  function scrollToBottom(): void {
    const el = messageListRef.current;
    if (el !== null) {
      el.scrollTop = el.scrollHeight;
    }
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
  }

  function focusComposerWithPrefix(prefix?: string): void {
    if (directorMode) {
      setDirectorMode(false);
    }
    if (prefix !== undefined) {
      if (activeChannel !== null) {
        setChannelDraft(activeChannel.id, prefix);
      }
      setComposerDraft(prefix);
    }
    composerRef.current?.focus();
  }

  function handleFocusDiffFile(filePath: string): void {
    setFocusedDiffFilePath(filePath);
    const activeFiles = Array.isArray(activeScopedDiff?.files) ? activeScopedDiff.files : [];
    const inActiveScope = activeFiles.some((f) => f.filePath === filePath);
    const inLastTurn = liveScopedFiles.some((f) => f.path === filePath);
    if (!inActiveScope && inLastTurn && activeDiffScope !== 'last_turn') {
      setActiveDiffScope('last_turn');
    }
    setDiffPaneCollapsed(false);
    setRightTab('diff');
    setSplitActivePane('diff');
  }

  async function handleSendRegular(
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
  ): Promise<void> {
    if (activeChannel === null || composerSubmissionRef.current) {
      return;
    }
    composerSubmissionRef.current = true;
    setComposerSubmitting(true);
    setComposerError(null);
    isNearBottomRef.current = true;
    try {
      if (plannerNeedsSetup) {
        const planner = await findOrCreatePlannerAgent();
        await updateChannel(activeChannel.id, { plannerAgentId: planner.id });
      }
      await sendMessage(activeChannel.id, {
        content,
        senderType: 'user',
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds: [...mentionedAgentIds] } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds: [...mentionedSkillIds] } : {}),
      });
      clearChannelDraft(activeChannel.id);
      setComposerDraft('');
      clearComposerAnchors(activeChannel.id);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '发送消息失败。');
    } finally {
      composerSubmissionRef.current = false;
      setComposerSubmitting(false);
    }
  }

  async function handleSendDirector(content: string, triggerTurnLoop: boolean): Promise<void> {
    if (activeChannel === null || activeChannel.type !== 'group' || composerSubmissionRef.current) {
      return;
    }
    composerSubmissionRef.current = true;
    setComposerSubmitting(true);
    setComposerError(null);
    isNearBottomRef.current = true;
    try {
      await sendDirectorInstruction(activeChannel.id, {
        content,
        triggerTurnLoop,
      });
      clearChannelDraft(activeChannel.id);
      setComposerDraft('');
      clearComposerAnchors(activeChannel.id);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '注入导演指令失败。');
    } finally {
      composerSubmissionRef.current = false;
      setComposerSubmitting(false);
    }
  }

  async function handleSteerRun(prompt: string): Promise<void> {
    if (activeChannel === null || composerSubmissionRef.current) {
      return;
    }
    composerSubmissionRef.current = true;
    setComposerSubmitting(true);
    setComposerError(null);
    try {
      await steerChannel(activeChannel.id, {
        prompt,
        ...(activeChannel.sessionModelOverride !== null
          ? { modelOverride: activeChannel.sessionModelOverride }
          : {}),
        ...(activeChannel.sessionEffortOverride !== null
          ? { effortOverride: activeChannel.sessionEffortOverride }
          : {}),
      });
      clearChannelDraft(activeChannel.id);
      setComposerDraft('');
      clearComposerAnchors(activeChannel.id);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '发送盘中纠偏失败。');
    } finally {
      composerSubmissionRef.current = false;
      setComposerSubmitting(false);
    }
  }

  async function handleQueueMessage(
    content: string,
    mentionedAgentIds: readonly string[],
    mentionedSkillIds: readonly string[],
  ): Promise<void> {
    if (activeChannel === null || composerSubmissionRef.current) {
      return;
    }
    composerSubmissionRef.current = true;
    setComposerSubmitting(true);
    setComposerError(null);
    try {
      await queueChannelMessage(activeChannel.id, {
        content,
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds: [...mentionedAgentIds] } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds: [...mentionedSkillIds] } : {}),
        ...(activeRole ? { roleId: activeRole.id } : {}),
        ...(activeChannel.sessionModelOverride !== null
          ? { modelOverride: activeChannel.sessionModelOverride }
          : {}),
        ...(activeChannel.sessionEffortOverride !== null
          ? { effortOverride: activeChannel.sessionEffortOverride }
          : {}),
      });
      clearChannelDraft(activeChannel.id);
      setComposerDraft('');
      clearComposerAnchors(activeChannel.id);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '排队消息失败。');
    } finally {
      composerSubmissionRef.current = false;
      setComposerSubmitting(false);
    }
  }

  async function handleAbortRun(): Promise<void> {
    if (activeChannel === null || composerSubmissionRef.current) {
      return;
    }
    composerSubmissionRef.current = true;
    setComposerSubmitting(true);
    setComposerError(null);
    try {
      await abortChannel(activeChannel.id);
      pushNotification('info', '已中止当前运行', '活动进程已中止并清空待发队列。');
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '中止运行失败。');
    } finally {
      composerSubmissionRef.current = false;
      setComposerSubmitting(false);
    }
  }

  async function handleQuickCreateChannel(type: 'planner' | 'group'): Promise<void> {
    if (channelWorkspace === null || creatingStarterChannel) {
      return;
    }
    setCreatingStarterChannel(true);
    try {
      const existing = channelsByWorkspace[channelWorkspace.id] ?? [];
      const count = existing.filter((c) => c.type === type).length + 1;
      const title =
        type === 'group'
          ? `${vocab.isOffice ? '文档评审室' : '方案评审室'} ${count}`
          : `新对话 · ${channelWorkspace.name}`;
      const ch = await createChannel(channelWorkspace.id, {
        type,
        title,
        isolationMode: vocab.isOffice || channelWorkspace.repoPath === null ? 'local' : 'worktree',
      });
      await selectChannel(ch.id);
    } catch (err) {
      pushNotification(
        'error',
        '创建对话失败',
        err instanceof Error ? err.message : '无法创建对话。',
      );
    } finally {
      setCreatingStarterChannel(false);
    }
  }

  async function handleSwitchEmptyMode(mode: 'thread' | 'rfc'): Promise<void> {
    if (activeChannel === null || channelWorkspace === null || creatingStarterChannel) {
      return;
    }
    const targetType = mode === 'rfc' ? 'group' : 'planner';
    if (activeChannel.type === targetType) {
      return;
    }
    const existing = channelsByWorkspace[channelWorkspace.id] ?? [];
    const matching = existing.find(
      (c) => c.type === targetType && (messagesByChannel[c.id]?.length ?? 0) === 0,
    );
    if (matching !== undefined) {
      await selectChannel(matching.id);
      return;
    }
    await handleQuickCreateChannel(targetType);
  }

  async function handleRfcRuleChange(rule: RfcRule): Promise<void> {
    if (activeChannel === null || activeChannel.type !== 'group') {
      return;
    }
    const roomMode = rule === 'roundtable' ? 'roleplay' : 'debate';
    try {
      await updateGroupRoom(activeChannel.id, { rfcRule: rule, roomMode });
    } catch (err) {
      pushNotification(
        'error',
        '切换评审规则失败',
        err instanceof Error ? err.message : '无法切换评审议事规则。',
      );
    }
  }

  async function handleSynthesizeRfc(): Promise<void> {
    if (activeChannel === null || activeChannel.type !== 'group') {
      return;
    }
    try {
      const res = await synthesizeRfc(activeChannel.id, { lock: true });
      pushNotification(
        'success',
        '架构决议已锁定',
        `已收敛「${res.card.title}」，可直接转交主控启动执行。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '收敛决议失败',
        err instanceof Error ? err.message : '无法从当前评审记录收敛决议。',
      );
    }
  }

  async function handleHandoffFromRfc(): Promise<void> {
    if (activeConsensusCard === null || handingOffRfc) {
      return;
    }
    setHandingOffRfc(true);
    try {
      const res = await createPlanFromRfc({
        requirementCardId: activeConsensusCard.id,
        startPlannerTurn: true,
      });
      await selectChannel(res.plannerChannel.id);
      pushNotification(
        'success',
        '已转交主控启动执行',
        `已创建执行线程「${res.plannerChannel.title}」并继承业务场景上下文。`,
      );
    } catch (err) {
      pushNotification(
        'error',
        '转交主控失败',
        err instanceof Error ? err.message : '无法转交至主控线程。',
      );
    } finally {
      setHandingOffRfc(false);
    }
  }

  async function handleApprovePlan(
    planId: string,
    baselineMode?: 'clean_head' | 'dirty_snapshot',
  ): Promise<void> {
    try {
      const outcome = await approvePlan(
        planId,
        baselineMode !== undefined ? { baselineMode } : undefined,
      );
      if (outcome.ok) {
        pushNotification('success', '执行计划已批准', '正在派发执行子任务。');
      }
    } catch (err) {
      pushNotification(
        'error',
        '批准执行计划失败',
        err instanceof Error ? err.message : '无法批准当前执行计划。',
      );
    }
  }

  async function handleCancelAwaitingPlan(plan: ExecutionPlan): Promise<void> {
    try {
      await cancelPlan(plan.id, { cleanupWorktrees: true });
      pushNotification('warning', '执行计划已取消', `已取消计划「${plan.title}」。`);
    } catch (err) {
      pushNotification(
        'error',
        '取消执行计划失败',
        err instanceof Error ? err.message : '无法取消该执行计划。',
      );
    }
  }

  async function handleResolvePermission(
    requestId: string,
    decision: PermissionDecision,
  ): Promise<void> {
    setResolvingPermIds((prev) => new Set([...prev, requestId]));
    try {
      await resolvePermission(requestId, decision);
    } catch (err) {
      pushNotification(
        'error',
        '权限审批失败',
        err instanceof Error ? err.message : '无法处理该权限请求。',
      );
    } finally {
      setResolvingPermIds((prev) => {
        const next = new Set(prev);
        next.delete(requestId);
        return next;
      });
    }
  }

  if (workspaces.length === 0 || activeChannel === null) {
    return (
      <main
        id="center-pane"
        className={className ? `center-pane center-stream ${className}` : 'center-pane center-stream'}
      >
        <div id="center-header" className="center-header">
          <div className="center-header-title">
            <Hash size={14} strokeWidth={1.5} />
            <h1>{workspaces.length === 0 ? (initialDataLoaded ? '工作台准备就绪' : '正在加载工作空间…') : (channelWorkspace?.name ?? '选择或新建对话')}</h1>
          </div>
          {workspaces.length > 0 && diffPaneCollapsed ? (
            <div className="center-header-actions">
              <Button
                size="sm"
                className="hide-split"
                onClick={() => setDiffPaneCollapsed(false)}
              >
                <PanelRightOpen size={14} strokeWidth={1.5} />
                <span>展开{vocab.splitTabLabel}</span>
              </Button>
            </div>
          ) : null}
        </div>
        <div id="center-stream" className="stream-scroll scroller">
          <div className="stream-inner">
            {workspaces.length === 0 && !initialDataLoaded ? (
              <div className="muted text-sm" style={{ padding: '32px 8px', textAlign: 'center' }}>
                正在加载工作空间，请稍候…
              </div>
            ) : (
              <EmptyThreadStarter
                workspace={channelWorkspace}
                channel={null}
                activeScenario={activeScenario}
                doctorReport={doctorReport}
                creatingChannel={creatingStarterChannel}
                onOpenWorkspaceImport={() => setWorkspaceImportOpen(true)}
                onOpenEnginesSettings={() => openSettings('engines')}
                onQuickCreateChannel={(type) => {
                  void handleQuickCreateChannel(type);
                }}
                onSwitchEmptyMode={(mode) => {
                  void handleSwitchEmptyMode(mode);
                }}
                onSelectStarterPrompt={(prompt) => focusComposerWithPrefix(prompt)}
              />
            )}
          </div>
        </div>
      </main>
    );
  }

  const showSafetyValveBar =
    activeChannel.type === 'group' &&
    (activeChannel.isPausedForUser ||
      activeChannel.autoTurnsRemaining <= 0 ||
      activeRunIds.length > 0 ||
      routingStatus?.pausedForUser !== undefined);

  const showReadyToMergeBanner =
    activeChannel.type === 'planner' &&
    activePlannerPlan !== null &&
    (activePlannerPlan.status === 'ready_to_merge' ||
      (typeof activePlannerPlan.prUrl === 'string' && activePlannerPlan.prUrl.length > 0));

  const planDiffFiles: ChangedFileItem[] = (activePlanDiff?.files ?? []).map((f) => ({
    path: f.path,
    status: f.status,
    added: f.additions,
    removed: f.deletions,
  }));

  const anyMessageHasChangedFiles = messages.some(
    (m) => (m.metadata.changedFiles?.length ?? 0) > 0,
  );
  const latestMsgWithFiles = [...messages]
    .reverse()
    .find((m) => (m.metadata.changedFiles?.length ?? 0) > 0);
  const latestMsgMatchesLive =
    !hasActiveChannelRun &&
    latestMsgWithFiles !== undefined &&
    (latestMsgWithFiles.metadata.changedFiles?.length ?? 0) === liveScopedFiles.length &&
    liveScopedFiles.every((lf) =>
      latestMsgWithFiles.metadata.changedFiles?.some(
        (mf) =>
          mf.path === lf.path &&
          mf.added === lf.added &&
          mf.removed === lf.removed &&
          lf.fileDecision == null,
      ),
    );
  const showLiveScopedStrip = liveScopedFiles.length > 0 && !latestMsgMatchesLive;

  return (
    <main
      id="center-pane"
      className={className ? `center-pane center-stream ${className}` : 'center-pane center-stream'}
    >
      <div id="center-header" className="center-header">
        <div className="center-header-title">
          {activeChannel.type === 'group' ? (
            <MessageSquare size={14} strokeWidth={1.5} />
          ) : (
            <Hash size={14} strokeWidth={1.5} />
          )}
          <h1>{activeChannel.title}</h1>
        </div>

        <div className="center-header-actions">
          {activeChannel.type === 'group' ? (
            <>
              <div className="segmented" role="group" aria-label="评审室模式">
                {(['debate', 'audit', 'roundtable'] as const).map((rule) => (
                  <button
                    key={rule}
                    type="button"
                    className="segmented-btn"
                    aria-pressed={activeChannel.rfcRule === rule}
                    onClick={() => {
                      void handleRfcRuleChange(rule);
                    }}
                  >
                    {rfcRuleLabel(rule)}
                  </button>
                ))}
              </div>
              <Button size="sm" onClick={() => setMembersModalOpen(true)}>
                <Users size={14} strokeWidth={1.5} />
                <span>{members.length} 位成员</span>
              </Button>
              <Button size="sm" variant="primary" onClick={() => setHandoffModalOpen(true)}>
                <GitBranch size={14} strokeWidth={1.5} />
                <span>提炼需求卡</span>
              </Button>
            </>
          ) : (
            <span className="meta-line mono text-xs">
              {vocab.isOffice
                ? '原地安全修订'
                : activeChannel.isolationMode === 'worktree'
                  ? 'Worktree 隔离'
                  : 'Local 直改'}
              {activeRole !== undefined ? (
                <span className="meta-dot">
                  {activeRole.canDelegate ? '主控委派' : '直连专项'}
                </span>
              ) : null}
            </span>
          )}

          {diffPaneCollapsed ? (
            <Button
              size="sm"
              className="hide-split"
              onClick={() => {
                setDiffPaneCollapsed(false);
                setSplitActivePane('diff');
              }}
            >
              <PanelRightOpen size={14} strokeWidth={1.5} />
              <span>展开{vocab.splitTabLabel}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {activeChannel.type === 'planner' && runningSubtasksCount > 0 ? (
        <div className="stream-subbar" role="status" aria-label="子任务执行状态">
          <div className="row-sm">
            <Badge variant="info">执行中</Badge>
            <span>
              <strong>{runningSubtasksCount} 个子任务执行中</strong>，详细状态已同步至右侧审阅面板。
            </span>
          </div>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              if (activePlannerPlan !== null) {
                void selectPlan(activePlannerPlan.id);
              }
              setDiffPaneCollapsed(false);
              setSplitActivePane('diff');
            }}
          >
            <span>查看右侧审阅</span>
            <ArrowRight size={14} strokeWidth={1.5} />
          </Button>
        </div>
      ) : null}

      {showReadyToMergeBanner && activePlannerPlan !== null ? (
        <div className="stream-subbar" role="status" aria-label="执行计划验收提示">
          <div className="row-wrap">
            <CheckCircle2 size={14} strokeWidth={1.5} className="text-success shrink-0" />
            <span>
              {activePlannerPlan.status === 'ready_to_merge'
                ? `计划「${activePlannerPlan.title}」全部子任务已就绪，可审阅总览并合入。`
                : `计划「${activePlannerPlan.title}」已关联 Pull Request`}
            </span>
            {activePlannerPlan.prUrl && isSafeHttpUrl(activePlannerPlan.prUrl) ? (
              <a
                href={activePlannerPlan.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="badge badge-success badge-interactive"
              >
                <ExternalLink size={14} strokeWidth={1.5} />
                <span>
                  查看 PR{activePlannerPlan.prNumber ? ` #${activePlannerPlan.prNumber}` : ''}
                </span>
              </a>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              void selectPlan(activePlannerPlan.id);
              setRightTab('diff');
              setSplitActivePane('diff');
            }}
          >
            <span>前往{vocab.paneTitle}</span>
            <ArrowRight size={14} strokeWidth={1.5} />
          </Button>
        </div>
      ) : null}

      {activeChannel.type === 'group' && routingStatus?.lastDecision !== undefined ? (
        <div className="stream-subbar" role="status" aria-label="群聊主持路由状态">
          <div className="row-wrap">
            <Badge variant="info">{routingTierLabel(routingStatus.lastDecision.tier)}</Badge>
            {routingStatus.lastDecision.adapterId ? (
              <Badge adapterId={routingStatus.lastDecision.adapterId}>
                {routingStatus.lastDecision.adapterId}
              </Badge>
            ) : null}
            {routingStatus.lastDecision.latencyMs !== undefined ? (
              <Badge className="mono">{routingStatus.lastDecision.latencyMs}ms</Badge>
            ) : null}
            {routingStatus.lastDecision.decision.reason ? (
              <span className="text-muted truncate">
                {routingStatus.lastDecision.decision.reason}
              </span>
            ) : null}
          </div>
          <span className="text-muted nowrap text-xs">
            剩余自动轮数：{routingStatus.lastDecision.autoTurnsRemaining}
          </span>
        </div>
      ) : null}

      <div className="stream-scroll-wrap">
        <div
          id="center-stream"
          ref={messageListRef}
          className="stream-scroll scroller"
          aria-label="频道消息列表"
          onScroll={handleMessageListScroll}
        >
          <div className="stream-inner">
            {activeChannel.type === 'group' ? (
              <RfcSeatStrip
                members={members}
                rosterMap={rosterMap}
                onOpenMembers={() => setMembersModalOpen(true)}
              />
            ) : null}

            {messages.length === 0 && channelLiveStreams.length === 0 ? (
              <EmptyThreadStarter
                workspace={channelWorkspace}
                channel={activeChannel}
                activeScenario={activeScenario}
                doctorReport={doctorReport}
                creatingChannel={creatingStarterChannel}
                onOpenWorkspaceImport={() => setWorkspaceImportOpen(true)}
                onOpenEnginesSettings={() => openSettings('engines')}
                onQuickCreateChannel={(type) => {
                  void handleQuickCreateChannel(type);
                }}
                onSwitchEmptyMode={(mode) => {
                  void handleSwitchEmptyMode(mode);
                }}
                onSelectStarterPrompt={(prompt) => focusComposerWithPrefix(prompt)}
              />
            ) : null}

            {messages.map((msg, msgIndex) => {
              const agent =
                msg.senderType === 'agent' && msg.senderAgentId !== null
                  ? rosterMap.get(msg.senderAgentId)
                  : undefined;
              const parsed = splitThinkingBlocks(msg.content);
              const persistedThinking =
                typeof msg.metadata.thinking === 'string' && msg.metadata.thinking.trim().length > 0
                  ? msg.metadata.thinking.trim()
                  : null;
              const thinkingText =
                persistedThinking !== null &&
                parsed.thinking !== null &&
                persistedThinking !== parsed.thinking
                  ? `${persistedThinking}\n\n${parsed.thinking}`
                  : (persistedThinking ?? parsed.thinking);
              const inspectedFiles = msg.metadata.inspectedFiles ?? [];
              const traceSteps: readonly WorkTraceStep[] = (msg.metadata.workTraceSteps ?? []).map(
                (s) => ({ kind: s.kind, text: s.text, status: 'finished' }),
              );
              const changedFiles: readonly ChangedFileItem[] = (msg.metadata.changedFiles ?? []).map(
                (f) => ({
                  path: f.path,
                  status: f.status,
                  added: f.added,
                  removed: f.removed,
                  roleCode: f.roleCode,
                }),
              );
              const linkedCard =
                msg.metadata.requirementCardId !== undefined
                  ? workspaceCards.find((c) => c.id === msg.metadata.requirementCardId)
                  : undefined;
              const mono =
                agent?.monogram ??
                (agent?.displayName ?? msg.senderAgentId ?? 'AG').slice(0, 2).toUpperCase();
              const isFailureCard =
                (msg.senderType === 'system' &&
                  /失败|中断|错误|异常|超时|不可用|failed|aborted|error/i.test(msg.content)) ||
                (msg.metadata as Readonly<Record<string, unknown>>)['isError'] === true ||
                (msg.metadata as Readonly<Record<string, unknown>>)['failed'] === true;
              let prevUserMessage: Message | null = null;
              if (isFailureCard) {
                for (let idx = msgIndex - 1; idx >= 0; idx -= 1) {
                  const candidate = messages[idx];
                  if (candidate?.senderType === 'user') {
                    prevUserMessage = candidate;
                    break;
                  }
                }
              }

              return (
                <article key={msg.id} className={resolveSenderClass(msg.senderType)}>
                  {msg.senderType !== 'user' ? (
                    <div className="turn-header">
                      <span className="turn-author">
                        {msg.senderType === 'director' ? (
                          <>
                            <Clapperboard size={14} strokeWidth={1.5} />
                            <span>场外导演指令</span>
                            <span className="turn-meta">仅注入上下文，不直接作为台词回复</span>
                          </>
                        ) : msg.senderType === 'system' ? (
                          <>
                            <ShieldAlert size={14} strokeWidth={1.5} />
                            <span>系统通知</span>
                          </>
                        ) : (
                          <>
                            <span
                              className={`monogram ${agent?.canDelegate ? 'monogram--orchestrator' : 'monogram--specialist'}`}
                            >
                              {mono}
                            </span>
                            <span>{agent?.displayName ?? msg.senderAgentId ?? '智能体'}</span>
                            {msg.metadata.stanceRole ? (
                              <span className="accent-text" style={{ fontWeight: 500 }}>
                                · {msg.metadata.stanceRole}
                              </span>
                            ) : null}
                            <span className="turn-meta mono">
                              {[msg.metadata.adapterId, msg.metadata.model, msg.metadata.effort]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                          </>
                        )}
                      </span>
                      <time
                        className="muted mono text-xs"
                        dateTime={msg.createdAt}
                        title={formatFullTimestamp(msg.createdAt)}
                      >
                        {formatRelativeTime(msg.createdAt)}
                      </time>
                    </div>
                  ) : null}

                  {msg.metadata.rebuttalTarget !== undefined ? (
                    <div className="rebuttal-quote">
                      <span className="muted mono text-xs" style={{ marginRight: '6px' }}>
                        质询 {msg.metadata.rebuttalTarget.author}
                      </span>
                      <span>“{msg.metadata.rebuttalTarget.quote}”</span>
                    </div>
                  ) : null}

                  {linkedCard !== undefined ? (
                    <div className="row-wrap">
                      {activeChannel.id === linkedCard.sourceGroupRoomId ? (
                        linkedCard.targetPlannerChannelId !== null ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              if (linkedCard.targetPlannerChannelId !== null) {
                                void selectChannel(linkedCard.targetPlannerChannelId);
                              }
                            }}
                          >
                            目标规划频道：
                            {channelMap.get(linkedCard.targetPlannerChannelId)?.title ??
                              linkedCard.targetPlannerChannelId}
                          </Button>
                        ) : (
                          <Badge>目标规划频道：未指定</Badge>
                        )
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            void selectChannel(linkedCard.sourceGroupRoomId);
                          }}
                        >
                          来源评审室：
                          {channelMap.get(linkedCard.sourceGroupRoomId)?.title ?? linkedCard.title}
                        </Button>
                      )}
                    </div>
                  ) : null}

                  <WorkTrace
                    turnKey={`msg-${msg.id}`}
                    hasError={isFailureCard}
                    steps={traceSteps}
                    thinkingText={thinkingText}
                    inspectedFiles={inspectedFiles}
                    onSelectInspectedFile={handleFocusDiffFile}
                  />

                  <div className="turn-body">
                    <MarkdownView content={parsed.body || msg.content} />
                  </div>

                  {isFailureCard && prevUserMessage !== null ? (
                    <div className="row-end">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={composerSubmitting || hasActiveChannelRun}
                        onClick={() => {
                          if (prevUserMessage !== null) {
                            void handleSendRegular(
                              prevUserMessage.content,
                              prevUserMessage.metadata.mentionedAgentIds ?? [],
                              prevUserMessage.metadata.mentionedSkillIds ?? [],
                            );
                          }
                        }}
                      >
                        <RotateCcw size={14} strokeWidth={1.5} />
                        <span>重试</span>
                      </Button>
                    </div>
                  ) : null}

                  {changedFiles.length > 0 ? (
                    <ChangedFilesStrip
                      files={changedFiles}
                      isOffice={vocab.isOffice}
                      focusedPath={focusedDiffFilePath}
                      onSelectFile={handleFocusDiffFile}
                    />
                  ) : inspectedFiles.length > 0 ? (
                    <div className="changed-files-strip inspected-files-bar">
                      <div className="changed-files-head">
                        <span>只读查看 {inspectedFiles.length} 个文件</span>
                      </div>
                      <div className="changed-files-list">
                        {inspectedFiles.map((filePath) => (
                          <button
                            key={filePath}
                            type="button"
                            className={`changed-file-row inspected-file-row${focusedDiffFilePath === filePath ? ' is-focused' : ''}`}
                            onClick={() => handleFocusDiffFile(filePath)}
                          >
                            <span className="changed-file-path">
                              <span className="file-basename mono">{filePath}</span>
                            </span>
                            <span className="changed-file-badge">只读</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {msg.senderType === 'user' ? (
                    <div className="row-end">
                      {msg.metadata.steered ? (
                        <span className="alert-pill alert-pill--accent mono">盘中纠偏</span>
                      ) : null}
                      <time
                        className="muted mono text-xs"
                        style={{ opacity: 0.78 }}
                        dateTime={msg.createdAt}
                        title={formatFullTimestamp(msg.createdAt)}
                      >
                        {formatRelativeTime(msg.createdAt)}
                      </time>
                    </div>
                  ) : null}
                </article>
              );
            })}

            {channelLiveStreams.map((stream) => {
              const liveSteps: WorkTraceStep[] = stream.toolCalls.map((tc) => ({
                kind: tc.category,
                text: `${tc.toolName}${tc.status === 'running' ? ' …' : ''}`,
                status: tc.status,
                isError: tc.isError,
              }));
              const latestStep = liveSteps[liveSteps.length - 1];
              const liveLine =
                latestStep !== undefined
                  ? `${latestStep.kind}: ${latestStep.text}`
                  : stream.thinking.length > 0
                    ? stream.thinking.split('\n').pop() ?? '思考中…'
                    : undefined;

              return (
                <article
                  key={stream.runId}
                  className="turn-entry"
                  aria-label={`实时输出流 ${stream.runId}`}
                >
                  <div className="turn-header">
                    <span className="turn-author">
                      <span
                        className={`status-dot ${stream.status === 'failed' ? 'status-dot--err' : 'status-dot--run status-dot--pulse'}`}
                      />
                      <span>{stream.status === 'failed' ? '执行失败' : '生成中'}</span>
                      {stream.adapterId ? (
                        <span className="turn-meta mono">{stream.adapterId}</span>
                      ) : null}
                    </span>
                    <time
                      className="muted mono text-xs"
                      dateTime={stream.startedAt}
                      title={formatFullTimestamp(stream.startedAt)}
                    >
                      {formatRelativeTime(stream.startedAt)}
                    </time>
                  </div>

                  <WorkTrace
                    turnKey={`run-${stream.runId}`}
                    isRunning={stream.status === 'running'}
                    hasError={stream.status === 'failed'}
                    hasPendingPermission={channelPendingPermissions.length > 0}
                    liveLine={liveLine}
                    steps={liveSteps}
                    thinkingText={stream.thinking.length > 0 ? stream.thinking : null}
                    inspectedFiles={stream.inspectedFiles}
                    onSelectInspectedFile={handleFocusDiffFile}
                  />

                  {stream.text.length > 0 ? (
                    <div className="turn-body">
                      <MarkdownView content={stream.text} />
                    </div>
                  ) : stream.status === 'failed' ? (
                    <div className="turn-body">
                      <p className="text-danger">
                        {stream.errorMessage ?? '本轮执行失败，请重试。'}
                      </p>
                    </div>
                  ) : (
                    <div className="skeleton-block" aria-label="智能体正在生成响应">
                      <div className="skeleton-line" style={{ width: '92%' }} />
                      <div className="skeleton-line" style={{ width: '76%' }} />
                      <div className="skeleton-line" style={{ width: '54%' }} />
                    </div>
                  )}

                  {stream.status === 'failed' ? (() => {
                    let latestUserMsg: Message | null = null;
                    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
                      const candidate = messages[idx];
                      if (candidate?.senderType === 'user') {
                        latestUserMsg = candidate;
                        break;
                      }
                    }
                    if (latestUserMsg === null) {
                      return null;
                    }
                    return (
                      <div className="row-end">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={composerSubmitting || hasActiveChannelRun}
                          onClick={() => {
                            if (latestUserMsg !== null) {
                              void handleSendRegular(
                                latestUserMsg.content,
                                latestUserMsg.metadata.mentionedAgentIds ?? [],
                                latestUserMsg.metadata.mentionedSkillIds ?? [],
                              );
                            }
                          }}
                        >
                          <RotateCcw size={14} strokeWidth={1.5} />
                          <span>重试</span>
                        </Button>
                      </div>
                    );
                  })() : null}
                </article>
              );
            })}

            {activePlannerPlan !== null &&
            activePlannerPlan.status !== 'awaiting_approval' &&
            activePlannerPlan.status !== 'cancelled' &&
            activePlannerPlanDetail !== undefined &&
            activePlannerPlanDetail.subtasks.length > 0 ? (
              <DelegationList
                plan={activePlannerPlan}
                subtasks={activePlannerPlanDetail.subtasks}
                runs={activePlannerPlanDetail.runs}
                rosterMap={rosterMap}
                isOffice={vocab.isOffice}
                selectedSubtaskId={selectedSubtaskId}
                onPauseSubtask={(subId) => {
                  void pauseSubtask(subId);
                }}
                onContinueSubtask={(subId) => {
                  void continueSubtask(subId);
                }}
                onFocusSubtaskDiff={(subId) => {
                  selectSubtask(subId);
                  const sub = activePlannerPlanDetail.subtasks.find((s) => s.id === subId);
                  const assignee = sub?.assigneeRosterId
                    ? rosterMap.get(sub.assigneeRosterId)
                    : undefined;
                  if (assignee?.monogram) {
                    setActiveDiffScope(`role:${assignee.monogram}`);
                  }
                  setDiffPaneCollapsed(false);
                  setRightTab('diff');
                  setSplitActivePane('diff');
                }}
                onOpenSubtaskDrawer={(subId) => openSubtaskDrawer(subId)}
              />
            ) : null}

            {showLiveScopedStrip ? (
              <ChangedFilesStrip
                files={liveScopedFiles}
                isOffice={vocab.isOffice}
                focusedPath={focusedDiffFilePath}
                onSelectFile={handleFocusDiffFile}
              />
            ) : !anyMessageHasChangedFiles && planDiffFiles.length > 0 ? (
              <ChangedFilesStrip
                files={planDiffFiles}
                isOffice={vocab.isOffice}
                focusedPath={focusedDiffFilePath}
                onSelectFile={handleFocusDiffFile}
              />
            ) : null}

            {awaitingPlan !== null ? (
              <PlanApprovalCard
                plan={awaitingPlan}
                subtasks={awaitingPlanDetail?.subtasks ?? []}
                rosterMap={rosterMap}
                autoApprovePlans={activeChannel.autoApprovePlans}
                isDirtyTreeConflict={dirtyTreeConflictPlanId === awaitingPlan.id}
                mutating={mutatingPlan}
                onToggleAutoApprove={(enabled) => {
                  void updateChannel(activeChannel.id, { autoApprovePlans: enabled });
                }}
                onApprove={(planId, baselineMode) => {
                  void handleApprovePlan(planId, baselineMode);
                }}
                onRequestAdjust={(plan) =>
                  focusComposerWithPrefix(`请调整执行计划「${plan.title}」：\n`)
                }
                onCancel={(plan) => {
                  void handleCancelAwaitingPlan(plan);
                }}
                onClearDirtyConflict={clearDirtyTreeConflict}
                onInspectRight={(planId) => {
                  void selectPlan(planId);
                  setDiffPaneCollapsed(false);
                  setSplitActivePane('diff');
                }}
              />
            ) : null}

            {channelPendingPermissions.map((req) => {
              const isResolving = resolvingPermIds.has(req.requestId);
              const agentLabel =
                req.agentId !== null && req.agentId !== undefined
                  ? (rosterMap.get(req.agentId)?.displayName ?? req.agentId)
                  : null;
              return (
                <section
                  key={req.requestId}
                  ref={(el) => {
                    if (el !== null) {
                      permissionCardRefs.current.set(req.requestId, el);
                    } else {
                      permissionCardRefs.current.delete(req.requestId);
                    }
                  }}
                  className="perm-surface"
                  aria-label={`权限请求：${req.toolName}`}
                >
                  <div className="row-between-wrap">
                    <div className="row-wrap">
                      <ShieldAlert size={14} strokeWidth={1.5} className="text-warning" />
                      <strong>需要权限审批：{req.toolName}</strong>
                      <Badge variant="warning">{permissionCategoryLabel(req.category)}</Badge>
                      {agentLabel ? <Badge>{agentLabel}</Badge> : null}
                    </div>
                  </div>
                  <div className="secondary text-base">{req.description}</div>
                  {req.command ? <div className="perm-cmd">{req.command}</div> : null}
                  <div className="row-end">
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={isResolving}
                      onClick={() => {
                        void handleResolvePermission(req.requestId, 'deny');
                      }}
                    >
                      拒绝
                    </Button>
                    <Button
                      size="sm"
                      disabled={isResolving}
                      onClick={() => {
                        void handleResolvePermission(req.requestId, 'allow_once');
                      }}
                    >
                      仅允许本次
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={isResolving}
                      onClick={() => {
                        void handleResolvePermission(req.requestId, 'allow_session');
                      }}
                    >
                      本会话允许
                    </Button>
                  </div>
                </section>
              );
            })}

            {activeChannel.type === 'group' ? (
              <>
                <RfcFooterControls
                  rfcRule={activeChannel.rfcRule}
                  hasMessages={messages.length > 0}
                  consensusLocked={activeConsensusCard !== null}
                  synthesizing={extractingCard}
                  onChangeRule={(rule) => {
                    void handleRfcRuleChange(rule);
                  }}
                  onNextRound={() => {
                    void continueGroupRoom(activeChannel.id, { turns: 1 });
                  }}
                  onSynthesize={() => {
                    void handleSynthesizeRfc();
                  }}
                />
                {activeConsensusCard !== null ? (
                  <RfcConsensusCard
                    card={activeConsensusCard}
                    scenarioName={activeScenario?.name ?? null}
                    targetPlannerTitle={
                      activeConsensusCard.targetPlannerChannelId !== null
                        ? (channelMap.get(activeConsensusCard.targetPlannerChannelId)?.title ?? null)
                        : null
                    }
                    handingOff={handingOffRfc}
                    onHandoff={() => {
                      void handleHandoffFromRfc();
                    }}
                    onNavigateToPlanner={(plannerChannelId) => {
                      void selectChannel(plannerChannelId);
                    }}
                  />
                ) : null}
              </>
            ) : null}

            {queuedCount > 0 ? (
              <div className="rfc-strip" role="status" aria-label="排队消息状态">
                <span className="flex-row text-xs">
                  <ListOrdered size={14} strokeWidth={1.5} />
                  <span>
                    已排队指令 ({queuedCount})
                    {queuedItems[queuedItems.length - 1]?.preview
                      ? `：${queuedItems[queuedItems.length - 1]?.preview}`
                      : ''}
                  </span>
                </span>
              </div>
            ) : null}
          </div>
        </div>

        {showScrollBottom ? (
          <Button
            size="sm"
            variant="primary"
            className="scroll-to-bottom-btn"
            aria-label="回到底部查看最新消息"
            onClick={scrollToBottom}
          >
            <ArrowDown size={14} strokeWidth={1.5} />
            <span>回到底部</span>
          </Button>
        ) : null}
      </div>

      {showSafetyValveBar && activeChannel.type === 'group' ? (
        <div className="stream-subbar" role="region" aria-label="自动轮数安全阀">
          <div className="row-wrap">
            <Badge variant={activeChannel.isPausedForUser ? 'warning' : 'info'}>
              {activeChannel.isPausedForUser
                ? activeChannel.autoTurnsRemaining <= 0
                  ? '已达自动轮数上限'
                  : '运行已暂停'
                : '自动轮数安全阀'}
            </Badge>
            <span className="text-xs">
              剩余自动轮数：{activeChannel.autoTurnsRemaining} / {activeChannel.maxAutoTurns}
            </span>
          </div>
          <div className="row-wrap shrink-0">
            <input
              aria-label="继续运行的轮数"
              type="number"
              min={1}
              max={50}
              className="input input-turns"
              value={continueTurnsInput}
              onChange={(e) =>
                setContinueTurnsInput(Math.min(50, Math.max(1, Number(e.target.value) || 5)))
              }
            />
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                void continueGroupRoom(activeChannel.id, { turns: continueTurnsInput });
              }}
            >
              <Play size={14} strokeWidth={1.5} />
              <span>继续 {continueTurnsInput} 轮</span>
            </Button>
            {!activeChannel.isPausedForUser ? (
              <Button
                size="sm"
                onClick={() => {
                  void pauseGroupRoom(activeChannel.id);
                }}
              >
                <Pause size={14} strokeWidth={1.5} />
                <span>暂停</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <UnifiedComposer
        channel={activeChannel}
        workspace={channelWorkspace}
        activeRole={activeRole}
        activeScenario={activeScenario}
        rosterAgents={rosterAgents}
        members={members}
        skills={skills}
        scenarios={scenarios}
        driversModels={driversModels}
        draft={activeChannelDraft}
        anchors={
          activeChannel !== null
            ? (composerAnchorsByChannelId[activeChannel.id] ?? [])
            : composerAnchors
        }
        hasActiveRun={hasActiveChannelRun}
        submitting={composerSubmitting}
        composerError={composerError}
        directorMode={directorMode}
        composerRef={composerRef}
        onChangeDraft={handleChangeChannelDraft}
        onRemoveAnchor={(id) => removeComposerAnchor(id, activeChannel.id)}
        onSetDirectorMode={setDirectorMode}
        onSelectScenario={selectScenario}
        onUpdateChannel={(patch) => updateChannel(activeChannel.id, patch).then(() => undefined)}
        onSilentGitInit={(wsId, req) => silentGitInit(wsId, req).then(() => undefined)}
        onOpenSettings={openSettings}
        onSendMessage={handleSendRegular}
        onSendDirector={handleSendDirector}
        onSteer={handleSteerRun}
        onQueue={handleQueueMessage}
        onAbort={handleAbortRun}
      />

      <SubtaskDetailDrawer
        open={subtaskDrawerId !== null}
        subtaskId={subtaskDrawerId}
        planId={activePlannerPlan?.id ?? null}
        onClose={() => openSubtaskDrawer(null)}
      />

      {activeChannel.type === 'group' ? (
        <>
          <RoomMembersModal
            open={membersModalOpen}
            onClose={() => setMembersModalOpen(false)}
            channelId={activeChannel.id}
            channelTitle={activeChannel.title}
          />
          <HandoffModal
            open={handoffModalOpen}
            onClose={() => setHandoffModalOpen(false)}
            workspaceId={activeChannel.workspaceId}
            sourceRoomId={activeChannel.id}
          />
        </>
      ) : null}
    </main>
  );
}
