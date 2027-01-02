import type {
  Channel,
  ChannelMember,
  ExecutionPlan,
  Message,
  PermissionRequestRecord,
  RosterAgent,
  Workspace,
} from '@agent-delegate/contracts';
import { useEffect, useMemo, useRef } from 'react';
import { isUserStoppedReason } from '../../../shared/lib/engine-availability.js';
import { classifyInternalText } from '../../../shared/lib/internal-text.js';
import { resolveChannelPlan } from '../../../shared/lib/plan-selector.js';
import {
  deriveNextSpeaker,
  derivePickedAgentFromDraft,
  deriveUnansweredMentions,
  deriveUnresolvedLines,
  toRoomMembers,
  type RoomMemberLike,
} from '../../../shared/lib/room-model.js';
import { messageThinkingText, selectChannelLiveStreams } from '../../../shared/lib/stream-model.js';
import { makeScopedDiffKey, useAppStore } from '../../../shared/state/app-store.js';
import { useInboxBridgeStore } from '../../../shared/state/inbox-bridge.js';
import type { RunStreamBuffer } from '../../../shared/state/types.js';
import { useWorkbenchStore } from '../../file-workbench/model.js';
import { usePlanStore } from '../../plan-dag/model.js';
import { useRoomCardsStore } from '../../rfc-room/index.js';
import { useChatStore } from '../model/chat-store.js';
import type { SystemLogEntry } from '../model/system-log-store.js';
import { isSystemFailureMessage } from './stream-helpers.js';
import { toolCallEntryToTurnToolItem } from './TurnToolGroup.js';

const EMPTY_MESSAGES: readonly Message[] = [];
const EMPTY_MEMBERS: readonly ChannelMember[] = [];
const EMPTY_STRING_ARRAY: readonly string[] = [];
const EMPTY_ROOM_MEMBERS: readonly RoomMemberLike[] = [];
const EMPTY_NUMBER_SET: ReadonlySet<number> = new Set();
const EMPTY_UNANSWERED_MAP: ReadonlyMap<number, readonly string[]> = new Map();

function areSetsEqual<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function useStableSet<T>(next: ReadonlySet<T>): ReadonlySet<T> {
  const ref = useRef<ReadonlySet<T>>(next);
  if (!areSetsEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

export function useCenterStreamDerived(params: {
  readonly activeChannel: Channel | null;
  readonly channelWorkspace: Workspace | null;
  readonly workspaceId: string | null;
  readonly activeChannelDraft: string;
}) {
  const { activeChannel, channelWorkspace, workspaceId, activeChannelDraft } = params;

  const driversModels = useAppStore((s) => s.driversModels);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const activeDiffSnapshotId = useAppStore((s) => s.activeDiffSnapshotId);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const scopedDiffStatsByKey = useAppStore((s) => s.scopedDiffStatsByKey);
  const scopedDiffFullByKey = useAppStore((s) => s.scopedDiffFullByKey);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const permissionLifecycleById = useInboxBridgeStore((s) => s.permissionLifecycleById);
  const inboxModel = useInboxBridgeStore((s) => s.model);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const channelMembers = useChatStore((s) => s.channelMembers);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);
  const subtaskDriverRunMetaByRunId = useChatStore((s) => s.subtaskDriverRunMetaByRunId);
  const activeRunIdsByChannel = useChatStore((s) => s.activeRunIdsByChannel);
  const routingStatusByChannel = useChatStore((s) => s.routingStatusByChannel);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const planDiffsByKey = usePlanStore((s) => s.planDiffsByKey);
  const planDiffStatsByKey = usePlanStore((s) => s.planDiffStatsByKey);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const loadPlanDiff = usePlanStore((s) => s.loadPlanDiff);
  const selectPlan = usePlanStore((s) => s.selectPlan);

  const rootEntriesByScope = useWorkbenchStore((s) => s.rootEntriesByScope);

  const cardsByChannelId = useRoomCardsStore((s) => s.cardsByChannelId);
  const cardsLoadingByChannelId = useRoomCardsStore((s) => s.loadingByChannelId);
  const cardsErrorByChannelId = useRoomCardsStore((s) => s.errorByChannelId);
  const creatingCardByChannelId = useRoomCardsStore((s) => s.creatingByChannelId);
  const loadRoomCards = useRoomCardsStore((s) => s.loadCards);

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
      ? ((activeChannel.defaultRoleId !== null
          ? rosterMap.get(activeChannel.defaultRoleId)
          : plannerAgent) ?? rosterAgents.find((a) => a.enabled))
      : rosterAgents.find((a) => a.enabled);

  const allMessages =
    activeChannel !== null
      ? (messagesByChannel[activeChannel.id] ?? EMPTY_MESSAGES)
      : EMPTY_MESSAGES;

  const { messages, internalMessageEntries, suppressedThinkingMsgIds } = useMemo(() => {
    const visible: Message[] = [];
    const internal: SystemLogEntry[] = [];
    const suppressedThinking = new Set<number>();
    for (const m of allMessages) {
      if (m.senderType === 'user') {
        visible.push(m);
        continue;
      }
      const kind = classifyInternalText(m.content);
      if (kind !== null) {
        internal.push({
          id: `msg:${m.id}`,
          channelId: m.channelId,
          kind,
          text: m.content,
          createdAt: m.createdAt,
        });
      } else {
        visible.push(m);
      }
      const thinking = messageThinkingText(m);
      const thinkingKind = thinking !== null ? classifyInternalText(thinking) : null;
      if (thinking !== null && thinkingKind !== null) {
        suppressedThinking.add(m.id);
        if (thinking.trim() !== m.content.trim()) {
          internal.push({
            id: `thinking:msg:${m.id}`,
            channelId: m.channelId,
            kind: thinkingKind,
            text: thinking,
            createdAt: m.createdAt,
          });
        }
      }
      if (kind === null && Array.isArray(m.metadata.timeline)) {
        for (let idx = 0; idx < m.metadata.timeline.length; idx += 1) {
          const item = m.metadata.timeline[idx];
          if (item?.kind === 'text') {
            const sliceKind = classifyInternalText(item.text);
            if (sliceKind !== null && item.text.trim() !== m.content.trim()) {
              internal.push({
                id: `timeline:msg:${m.id}:${idx}`,
                channelId: m.channelId,
                kind: sliceKind,
                text: item.text,
                createdAt: m.createdAt,
              });
            }
          }
        }
      }
    }
    return {
      messages: visible,
      internalMessageEntries: internal,
      suppressedThinkingMsgIds: suppressedThinking,
    };
  }, [allMessages]);

  const members: readonly ChannelMember[] =
    activeChannel !== null ? (channelMembers[activeChannel.id] ?? EMPTY_MEMBERS) : EMPTY_MEMBERS;
  const activeRunIds =
    activeChannel !== null
      ? (activeRunIdsByChannel[activeChannel.id] ?? EMPTY_STRING_ARRAY)
      : EMPTY_STRING_ARRAY;
  const isGroupRoom = activeChannel?.type === 'group';
  const roomMembers: readonly RoomMemberLike[] = useMemo(
    () => (isGroupRoom ? toRoomMembers(members, rosterAgents, driversModels) : EMPTY_ROOM_MEMBERS),
    [isGroupRoom, members, rosterAgents, driversModels],
  );
  const pickedAgentId = useMemo(
    () => (isGroupRoom ? derivePickedAgentFromDraft(activeChannelDraft, roomMembers) : null),
    [isGroupRoom, activeChannelDraft, roomMembers],
  );
  const roomUnanswered = useMemo(
    () => (isGroupRoom ? deriveUnansweredMentions(roomMembers, messages) : []),
    [isGroupRoom, roomMembers, messages],
  );
  const unansweredByMessageId = useMemo(() => {
    if (roomUnanswered.length === 0) return EMPTY_UNANSWERED_MAP;
    const map = new Map<number, string[]>();
    for (const item of roomUnanswered) {
      const list = map.get(item.messageId) ?? [];
      list.push(`点名了${item.targetName}，${item.targetName}此后还没有发言`);
      map.set(item.messageId, list);
    }
    return map;
  }, [roomUnanswered]);
  const unresolvedLines = useMemo(() => deriveUnresolvedLines(roomUnanswered), [roomUnanswered]);
  const nextSpeaker = useMemo(
    () =>
      isGroupRoom ? deriveNextSpeaker({ members: roomMembers, messages, pickedAgentId }) : null,
    [isGroupRoom, roomMembers, messages, pickedAgentId],
  );

  const activeChannelId = activeChannel?.id ?? null;
  const activeChannelType = activeChannel?.type ?? null;
  const lastRealRouting = useMemo(() => {
    if (!isGroupRoom || activeChannelId === null) return null;
    const status = routingStatusByChannel[activeChannelId];
    if (status === undefined) return null;
    const turnState = status.turnState;
    if (turnState?.reasonCode !== undefined && turnState.reasonCode !== null) {
      return {
        speakerId: turnState.speakerId ?? turnState.rosterAgentId ?? null,
        reasonCode: turnState.reasonCode,
        reason: turnState.reason ?? null,
      };
    }
    const decision = status.lastDecision?.decision;
    if (decision?.reasonCode !== undefined) {
      return {
        speakerId: decision.nextSpeakerIds[0] ?? null,
        reasonCode: decision.reasonCode,
        reason: decision.reason,
      };
    }
    return null;
  }, [isGroupRoom, activeChannelId, routingStatusByChannel]);

  const handoffCardMessage = useMemo(
    () => allMessages.find((m) => m.metadata.requirementCardId !== undefined) ?? null,
    [allMessages],
  );
  const hasHandoffCardMessage = handoffCardMessage !== null;

  useEffect(() => {
    if (activeChannelId === null || activeChannelType === null) return;
    if (activeChannelType === 'planner' && !hasHandoffCardMessage) return;
    void loadRoomCards(activeChannelId, activeChannelType === 'group' ? 'source' : 'target');
  }, [activeChannelId, activeChannelType, hasHandoffCardMessage, loadRoomCards]);

  const channelCards = activeChannelId !== null ? (cardsByChannelId[activeChannelId] ?? []) : [];
  const latestRoomCard =
    activeChannelType === 'group' && channelCards.length > 0
      ? channelCards[channelCards.length - 1]!
      : null;
  const latestHandoffCard =
    activeChannelType === 'planner' && channelCards.length > 0
      ? channelCards[channelCards.length - 1]!
      : null;
  const cardsLoading =
    activeChannelId !== null ? (cardsLoadingByChannelId[activeChannelId] ?? false) : false;
  const cardError =
    activeChannelId !== null ? (cardsErrorByChannelId[activeChannelId] ?? null) : null;
  const creatingCard =
    activeChannelId !== null ? (creatingCardByChannelId[activeChannelId] ?? false) : false;
  const hasUserRoomMessage = useMemo(
    () => messages.some((m) => m.senderType === 'user'),
    [messages],
  );

  const { channelLiveStreams, runningChannelStreamCount, activeSubtaskStreamCount } =
    useMemo(() => {
      if (activeChannel === null) {
        return {
          channelLiveStreams: [] as RunStreamBuffer[],
          runningChannelStreamCount: 0,
          activeSubtaskStreamCount: 0,
        };
      }
      const candidateStreams: RunStreamBuffer[] = [];
      let runningCount = 0;
      let subtaskStreamCount = 0;
      for (const stream of Object.values(liveStreamsByRunId)) {
        if (stream.channelId !== activeChannel.id) continue;
        const isSubtaskStream =
          stream.subtaskId !== undefined ||
          stream.sessionId.startsWith('sub_') ||
          subtaskDriverRunMetaByRunId[stream.runId] !== undefined;
        if (isSubtaskStream) {
          if (stream.status === 'running') subtaskStreamCount += 1;
          continue;
        }
        if (stream.status === 'running' || stream.status === 'completed_pending_persist') {
          if (stream.status === 'running') runningCount += 1;
          candidateStreams.push(stream);
          continue;
        }
        if (stream.status === 'failed') {
          const superseded = messages.some(
            (m) =>
              (m.senderType === 'user' &&
                m.metadata.steered !== true &&
                m.createdAt > stream.startedAt) ||
              (m.senderType === 'system' &&
                m.createdAt >= stream.startedAt &&
                (isSystemFailureMessage(m) ||
                  isUserStoppedReason(m.metadata.failureReason, m.content))),
          );
          if (!superseded) candidateStreams.push(stream);
        }
      }
      return {
        channelLiveStreams: selectChannelLiveStreams(candidateStreams, activeChannel.id, messages),
        runningChannelStreamCount: runningCount,
        activeSubtaskStreamCount: subtaskStreamCount,
      };
    }, [liveStreamsByRunId, subtaskDriverRunMetaByRunId, activeChannel, messages]);

  const hasActiveChannelRun = activeRunIds.length > 0 || runningChannelStreamCount > 0;

  const supersededProposalCardIds = useMemo(() => {
    const ids = new Set<number>();
    let seenNewer = false;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m === undefined) continue;
      if (m.metadata.planProposalRejected !== undefined) {
        if (seenNewer) ids.add(m.id);
        seenNewer = true;
        continue;
      }
      if (m.senderType === 'system' && m.metadata.planId !== undefined) {
        seenNewer = true;
      }
    }
    return ids;
  }, [messages]);

  const internalStreamRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const stream of channelLiveStreams) {
      if (classifyInternalText(stream.text) !== null) ids.add(stream.runId);
    }
    return ids;
  }, [channelLiveStreams]);

  const internalStreamThinkingRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const stream of channelLiveStreams) {
      if (stream.thinking.length > 0 && classifyInternalText(stream.thinking) !== null) {
        ids.add(stream.runId);
      }
    }
    return ids;
  }, [channelLiveStreams]);

  const resolvedPlannerPlan = useMemo(
    () =>
      resolveChannelPlan({
        workspaceId: activeChannel?.workspaceId ?? null,
        channelId: activeChannel?.id ?? null,
        channelsByWorkspace,
        plansByWorkspace,
        planDetailsById,
      }),
    [
      activeChannel?.workspaceId,
      activeChannel?.id,
      channelsByWorkspace,
      plansByWorkspace,
      planDetailsById,
    ],
  );
  const activePlannerPlan: ExecutionPlan | null = resolvedPlannerPlan.plan;
  const activePlannerPlanDetail = resolvedPlannerPlan.detail;

  const awaitingPlan: ExecutionPlan | null = useMemo(() => {
    if (activeChannel === null || activeChannel.type !== 'planner') return null;
    if (activePlannerPlan?.status === 'awaiting_approval') return activePlannerPlan;
    const plans = plansByWorkspace[activeChannel.workspaceId] ?? [];
    const ownedAwaiting = plans.filter(
      (p) =>
        p.workspaceId === activeChannel.workspaceId &&
        p.plannerChannelId === activeChannel.id &&
        p.status === 'awaiting_approval',
    );
    return ownedAwaiting[ownedAwaiting.length - 1] ?? null;
  }, [activeChannel, activePlannerPlan, plansByWorkspace]);
  const awaitingPlanDetail = awaitingPlan !== null ? planDetailsById[awaitingPlan.id] : undefined;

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

  const { channelPendingPermissions, awaitingPermissionAnomalies } = useMemo(() => {
    if (activeChannel === null) {
      return {
        channelPendingPermissions: [] as readonly PermissionRequestRecord[],
        awaitingPermissionAnomalies: [] as SystemLogEntry[],
      };
    }
    const awaitingSubtaskIds = new Set<string>(awaitingPlanDetail?.subtasks.map((s) => s.id) ?? []);
    const activeSubtaskIds = new Set<string>();
    if (
      activePlannerPlanDetail !== undefined &&
      activePlannerPlanDetail.plan.status !== 'awaiting_approval'
    ) {
      for (const st of activePlannerPlanDetail.subtasks) activeSubtaskIds.add(st.id);
    }
    for (const detail of Object.values(planDetailsById)) {
      if (
        detail.plan.workspaceId === activeChannel.workspaceId &&
        detail.plan.plannerChannelId === activeChannel.id
      ) {
        const targetSet =
          detail.plan.status === 'awaiting_approval' ? awaitingSubtaskIds : activeSubtaskIds;
        for (const st of detail.subtasks) targetSet.add(st.id);
      }
    }
    const visiblePerms: PermissionRequestRecord[] = [];
    const anomalies: SystemLogEntry[] = [];
    for (const perm of pendingPermissions ?? []) {
      if (permissionLifecycleById[perm.requestId]?.status === 'resolved') continue;
      const belongsByChannel = perm.channelId === activeChannel.id;
      const belongsBySubtask =
        perm.subtaskId !== null &&
        perm.subtaskId !== undefined &&
        activeSubtaskIds.has(perm.subtaskId);
      const belongsToAwaitingSubtask =
        perm.subtaskId !== null &&
        perm.subtaskId !== undefined &&
        awaitingSubtaskIds.has(perm.subtaskId);
      if (!belongsByChannel && !belongsBySubtask) {
        if (belongsToAwaitingSubtask) {
          anomalies.push({
            id: `perm-awaiting:${perm.requestId}`,
            channelId: activeChannel.id,
            kind: 'permission_receipt',
            text: `异常：未批准计划子任务 ${perm.subtaskId} 收到跨频道/无频道权限请求 (${perm.toolName})`,
            createdAt: perm.createdAt,
          });
        }
        continue;
      }
      visiblePerms.push(perm);
    }
    return { channelPendingPermissions: visiblePerms, awaitingPermissionAnomalies: anomalies };
  }, [
    activeChannel,
    pendingPermissions,
    permissionLifecycleById,
    awaitingPlanDetail,
    activePlannerPlanDetail,
    planDetailsById,
  ]);

  const combinedInternalEntries = useMemo(() => {
    const persistedTexts = new Set(internalMessageEntries.map((e) => e.text.trim()));
    const streamEntries: SystemLogEntry[] = [];
    for (const stream of channelLiveStreams) {
      const kind = classifyInternalText(stream.text);
      const trimmedText = stream.text.trim();
      if (kind !== null && !persistedTexts.has(trimmedText)) {
        streamEntries.push({
          id: `stream:${stream.runId}`,
          channelId: stream.channelId ?? '',
          kind,
          text: stream.text,
          createdAt: stream.startedAt,
        });
      }
      const thinkingKind =
        stream.thinking.length > 0 ? classifyInternalText(stream.thinking) : null;
      const trimmedThinking = stream.thinking.trim();
      if (thinkingKind !== null && !persistedTexts.has(trimmedThinking)) {
        streamEntries.push({
          id: `thinking:stream:${stream.runId}`,
          channelId: stream.channelId ?? '',
          kind: thinkingKind,
          text: stream.thinking,
          createdAt: stream.startedAt,
        });
      }
    }
    return [...internalMessageEntries, ...streamEntries, ...awaitingPermissionAnomalies].sort(
      (a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0),
    );
  }, [internalMessageEntries, channelLiveStreams, awaitingPermissionAnomalies]);

  const hasActiveChannelPlan =
    activeChannel !== null &&
    activeChannel.type === 'planner' &&
    activePlannerPlan !== null &&
    activePlannerPlan.status !== 'cancelled';

  const headerDiffScope: 'last_turn' | 'all_plan' | 'working_tree' =
    activeDiffScope === 'last_turn'
      ? 'last_turn'
      : activeDiffScope === 'all_plan' && hasActiveChannelPlan
        ? 'all_plan'
        : hasActiveChannelPlan && diffPaneCollapsed
          ? 'all_plan'
          : 'working_tree';

  useEffect(() => {
    if (
      !hasActiveChannelPlan ||
      activePlannerPlan === null ||
      channelWorkspace === null ||
      channelWorkspace.kind === 'virtual' ||
      !diffPaneCollapsed
    ) {
      return;
    }
    if (
      planDiffsByKey[activePlannerPlan.id] !== undefined ||
      planDiffStatsByKey[activePlannerPlan.id] !== undefined
    ) {
      return;
    }
    void loadPlanDiff(activePlannerPlan.id, { statOnly: true }).catch(() => {});
  }, [
    hasActiveChannelPlan,
    activePlannerPlan,
    channelWorkspace,
    diffPaneCollapsed,
    planDiffsByKey,
    planDiffStatsByKey,
    loadPlanDiff,
  ]);

  const activeHeaderDiffStat = useMemo(() => {
    if (
      channelWorkspace === null ||
      channelWorkspace.kind === 'virtual' ||
      activeChannel === null
    ) {
      return { fileCount: 0, additions: 0, deletions: 0, scopeLabel: '' };
    }
    if (hasActiveChannelPlan && activePlannerPlan !== null && headerDiffScope === 'all_plan') {
      if (selectedSubtaskId !== null) {
        const subKey = `${activePlannerPlan.id}:${selectedSubtaskId}`;
        const subDiff = planDiffsByKey[subKey] ?? planDiffStatsByKey[subKey];
        if (subDiff !== undefined) {
          return {
            fileCount: subDiff.files.length,
            additions: subDiff.files.reduce((s, f) => s + f.additions, 0),
            deletions: subDiff.files.reduce((s, f) => s + f.deletions, 0),
            scopeLabel: '子任务',
          };
        }
      }
      const planScopedKey = makeScopedDiffKey(channelWorkspace.id, 'all_plan', activeChannel.id, {
        planId: activePlannerPlan.id,
      });
      const fullPlan =
        scopedDiffFullByKey[planScopedKey] ??
        scopedDiffStatsByKey[planScopedKey] ??
        scopedDiffsByKey[planScopedKey];
      if (fullPlan !== undefined) {
        return {
          fileCount: Array.isArray(fullPlan.files) ? fullPlan.files.length : 0,
          additions: fullPlan.totalAdditions,
          deletions: fullPlan.totalDeletions,
          scopeLabel: '计划总计',
        };
      }
      const rawPlan =
        planDiffsByKey[activePlannerPlan.id] ?? planDiffStatsByKey[activePlannerPlan.id];
      if (rawPlan !== undefined) {
        return {
          fileCount: rawPlan.files.length,
          additions: rawPlan.files.reduce((s, f) => s + f.additions, 0),
          deletions: rawPlan.files.reduce((s, f) => s + f.deletions, 0),
          scopeLabel: '计划总计',
        };
      }
    }
    const extra =
      !hasActiveChannelPlan && activeDiffSnapshotId !== null
        ? { snapshotId: activeDiffSnapshotId }
        : undefined;
    const key = makeScopedDiffKey(channelWorkspace.id, headerDiffScope, activeChannel.id, extra);
    const scoped =
      scopedDiffFullByKey[key] ?? scopedDiffStatsByKey[key] ?? scopedDiffsByKey[key] ?? null;
    return {
      fileCount: Array.isArray(scoped?.files) ? scoped.files.length : 0,
      additions: scoped?.totalAdditions ?? 0,
      deletions: scoped?.totalDeletions ?? 0,
      scopeLabel:
        activeDiffSnapshotId !== null
          ? '快照'
          : headerDiffScope === 'last_turn'
            ? '本轮'
            : '工作区',
    };
  }, [
    channelWorkspace,
    activeChannel,
    hasActiveChannelPlan,
    activePlannerPlan,
    headerDiffScope,
    selectedSubtaskId,
    activeDiffSnapshotId,
    scopedDiffFullByKey,
    scopedDiffStatsByKey,
    scopedDiffsByKey,
    planDiffsByKey,
    planDiffStatsByKey,
  ]);

  const channelEffectiveRoot = useMemo(() => {
    const chScoped =
      workspaceId !== null && activeChannel !== null
        ? scopedDiffsByKey[makeScopedDiffKey(workspaceId, 'working_tree', activeChannel.id)]
        : undefined;
    return chScoped?.targetPath ?? channelWorkspace?.repoPath ?? null;
  }, [workspaceId, activeChannel, scopedDiffsByKey, channelWorkspace?.repoPath]);

  const baseKnownFiles = useMemo(() => {
    const known = new Set<string>();
    const root = rootEntriesByScope[`${workspaceId ?? ''}:${activeChannel?.id ?? ''}`];
    if (root !== undefined) {
      for (const f of root.files) {
        known.add(f);
        known.add(f.toLowerCase());
      }
    }
    const chScoped =
      workspaceId !== null && activeChannel !== null
        ? scopedDiffsByKey[makeScopedDiffKey(workspaceId, 'working_tree', activeChannel.id)]
        : undefined;
    for (const f of chScoped?.files ?? []) {
      known.add(f.filePath);
      known.add(f.filePath.toLowerCase());
    }
    for (const msg of messages) {
      for (const inf of msg.metadata.inspectedFiles ?? []) {
        known.add(inf);
        known.add(inf.toLowerCase());
      }
      for (const cf of msg.metadata.changedFiles ?? []) {
        known.add(cf.path);
        known.add(cf.path.toLowerCase());
      }
      for (const item of msg.metadata.timeline ?? []) {
        if (item.kind === 'tool_call') {
          for (const tp of item.targetPaths ?? []) {
            known.add(tp);
            known.add(tp.toLowerCase());
          }
        }
      }
    }
    return known;
  }, [workspaceId, activeChannel?.id, rootEntriesByScope, scopedDiffsByKey, messages]);

  const rawKnownTopLevelDirs = useMemo(() => {
    const topDirs = new Set<string>();
    const root = rootEntriesByScope[`${workspaceId ?? ''}:${activeChannel?.id ?? ''}`];
    if (root !== undefined) {
      for (const d of root.dirs) topDirs.add(d);
    }
    return topDirs;
  }, [workspaceId, activeChannel?.id, rootEntriesByScope]);

  const rawKnownFiles = useMemo(() => {
    const extra: string[] = [];
    const collect = (rawPath: string): void => {
      const lower = rawPath.toLowerCase();
      if (!baseKnownFiles.has(rawPath)) extra.push(rawPath);
      if (lower !== rawPath && !baseKnownFiles.has(lower)) extra.push(lower);
    };
    for (const stream of channelLiveStreams) {
      for (const inf of stream.inspectedFiles) collect(inf);
      for (const ef of stream.editedFiles ?? []) collect(ef);
      for (const tc of stream.toolCalls) {
        const item = toolCallEntryToTurnToolItem(tc, stream.runId);
        for (const tp of item.targetPaths ?? []) collect(tp);
      }
    }
    if (extra.length === 0) return baseKnownFiles;
    const merged = new Set(baseKnownFiles);
    for (const p of extra) merged.add(p);
    return merged;
  }, [baseKnownFiles, channelLiveStreams]);

  const knownFiles = useStableSet(rawKnownFiles);
  const knownTopLevelDirs = useStableSet(rawKnownTopLevelDirs);

  const messageById = useMemo(() => {
    const map = new Map<number, Message>();
    for (const msg of messages) map.set(msg.id, msg);
    return map;
  }, [messages]);

  const rawSteeredInlineMessageIds = useMemo(() => {
    let ids: Set<number> | null = null;
    for (const stream of channelLiveStreams) {
      for (const marker of stream.markers ?? []) {
        if (marker.kind === 'steer' && messageById.has(marker.messageId)) {
          ids ??= new Set<number>();
          ids.add(marker.messageId);
        }
      }
    }
    return ids ?? EMPTY_NUMBER_SET;
  }, [channelLiveStreams, messageById]);

  const steeredInlineMessageIds = useStableSet(rawSteeredInlineMessageIds);

  const channelNeedsActionItems = useMemo(() => {
    if (activeChannel === null) return [];
    return inboxModel.blocking.filter(
      (card) =>
        card.channelId === activeChannel.id &&
        card.kind !== 'permission' &&
        card.kind !== 'plan' &&
        card.kind !== 'delivery',
    );
  }, [inboxModel.blocking, activeChannel]);

  return {
    rosterMap,
    activeRole,
    messages,
    suppressedThinkingMsgIds,
    members,
    isGroupRoom,
    roomMembers,
    pickedAgentId,
    unansweredByMessageId,
    unresolvedLines,
    nextSpeaker,
    lastRealRouting,
    handoffCardMessage,
    hasHandoffCardMessage,
    channelCards,
    latestRoomCard,
    latestHandoffCard,
    cardsLoading,
    cardError,
    creatingCard,
    hasUserRoomMessage,
    channelLiveStreams,
    runningChannelStreamCount,
    activeSubtaskStreamCount,
    hasActiveChannelRun,
    supersededProposalCardIds,
    internalStreamRunIds,
    internalStreamThinkingRunIds,
    activePlannerPlan,
    activePlannerPlanDetail,
    awaitingPlan,
    awaitingPlanDetail,
    channelPendingPermissions,
    combinedInternalEntries,
    headerDiffScope,
    changedFileCount: activeHeaderDiffStat.fileCount,
    totalAdditions: activeHeaderDiffStat.additions,
    totalDeletions: activeHeaderDiffStat.deletions,
    channelEffectiveRoot,
    knownFiles,
    knownTopLevelDirs,
    messageById,
    steeredInlineMessageIds,
    channelNeedsActionItems,
  };
}
