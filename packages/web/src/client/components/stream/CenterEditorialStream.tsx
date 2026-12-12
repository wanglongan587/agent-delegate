import {
  type Channel,
  type ChannelMember,
  type ExecutionPlan,
  type Message,
  type PermissionDecision,
  type PermissionRequestRecord,
  type RosterAgent,
  type TurnTimelineItem,
} from '@agent-delegate/shared';
import {
  FileText,
  ArrowDown,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  FolderTree,
  GitBranch,
  Hash,
  ListOrdered,
  RotateCcw,
  ScrollText,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { Fragment, type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { formatFullTimestamp, formatRelativeTime } from '../../lib/format-time.js';
import {
  adapterDisplayName,
  defaultModelForEngine,
  presentExecutionFailure,
  selectAlternativeEngine,
  selectAvailableEngine,
} from '../../lib/engine-availability.js';
import { getVocab } from '../../lib/vocab.js';
import { classifyInternalText } from '../../lib/internal-text.js';
import { makeScopedDiffKey, useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useReviewStore } from '../../stores/review-store.js';
import { useSystemLogStore, type SystemLogEntry } from '../../stores/system-log-store.js';
import type { RunStreamBuffer } from '../../stores/types.js';
import { useWorkbenchStore } from '../../stores/workbench-store.js';
import { RoomMembersModal } from '../modals/RoomMembersModal.js';
import { RoomQueueBar } from '../room/RoomQueueBar.js';
import { RoomRequirementCard, RoomUnresolvedBlock } from '../room/RoomRequirementCard.js';
import {
  deriveNextSpeaker,
  deriveUnansweredMentions,
  deriveUnresolvedLines,
  memberDisplayName,
  routingReasonWord,
  type RoomMemberLike,
} from '../../lib/room-model.js';
import { useRoomCardsStore } from '../../stores/room-store.js';
import { Badge, Button, MarkdownView } from '../ui/index.js';
import { type ChangedFileItem, ChangedFilesStrip } from './ChangedFilesStrip.js';
import { DelegationList } from './DelegationList.js';
import { EmptyThreadStarter } from './EmptyThreadStarter.js';
import { PlanApprovalCard } from './PlanApprovalCard.js';
import { PlanDeliveryCard } from './PlanDeliveryCard.js';
import { PlanProposalRejectedCard } from './PlanProposalRejectedCard.js';
import { SubtaskDetailDrawer } from './SubtaskDetailDrawer.js';
import { SystemLogDock } from './SystemLogDock.js';
import { TurnThinkingHeader } from './TurnThinkingHeader.js';
import {
  type LegacyWorkTraceStep,
  timelineItemToTurnToolItem,
  toolCallEntryToTurnToolItem,
  type TurnToolItem,
  TurnToolGroup,
} from './TurnToolGroup.js';
import { UnifiedComposer } from './UnifiedComposer.js';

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

function messageThinkingText(msg: Message): string | null {
  const parsed = splitThinkingBlocks(msg.content);
  const persistedThinking =
    typeof msg.metadata.thinking === 'string' && msg.metadata.thinking.trim().length > 0
      ? msg.metadata.thinking.trim()
      : null;
  return persistedThinking !== null &&
    parsed.thinking !== null &&
    persistedThinking !== parsed.thinking
    ? `${persistedThinking}\n\n${parsed.thinking}`
    : (persistedThinking ?? parsed.thinking);
}

function resolveSenderClass(senderType: Message['senderType']): string {
  switch (senderType) {
    case 'user':
      return 'turn-entry turn-entry--user';
    case 'system':
      return 'turn-entry turn-entry--system';
    default:
      return 'turn-entry';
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

type TimelineRenderChunk =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'tools'; readonly items: readonly TurnToolItem[] };

function groupPersistedTimeline(
  timeline: readonly TurnTimelineItem[],
  runId?: string,
  messageId?: number,
): TimelineRenderChunk[] {
  const chunks: TimelineRenderChunk[] = [];
  let pendingTools: TurnToolItem[] = [];

  const flushTools = (): void => {
    if (pendingTools.length > 0) {
      chunks.push({ kind: 'tools', items: pendingTools });
      pendingTools = [];
    }
  };

  for (const item of timeline) {
    if (item.kind === 'text') {
      flushTools();
      if (item.text.trim().length > 0) {
        chunks.push({ kind: 'text', text: item.text });
      }
    } else {
      pendingTools.push(timelineItemToTurnToolItem(item, runId, messageId));
    }
  }
  flushTools();
  return chunks;
}

interface LiveStreamSegment {
  readonly steeredMessage?: Message;
  readonly chunks: readonly TimelineRenderChunk[];
}

function buildLiveStreamSegments(
  stream: RunStreamBuffer,
  messageById: ReadonlyMap<number, Message>,
): LiveStreamSegment[] {
  const toolMap = new Map<string, TurnToolItem>();
  for (const tc of stream.toolCalls) {
    toolMap.set(tc.toolCallId, toolCallEntryToTurnToolItem(tc, stream.runId));
  }

  const markers = stream.markers ?? [];
  if (markers.length === 0) {
    const chunks: TimelineRenderChunk[] = [];
    if (stream.toolCalls.length > 0) {
      chunks.push({
        kind: 'tools',
        items: stream.toolCalls.map((tc) => toolCallEntryToTurnToolItem(tc, stream.runId)),
      });
    }
    if (stream.text.trim().length > 0) {
      chunks.push({ kind: 'text', text: stream.text });
    }
    return [{ chunks }];
  }

  const segments: LiveStreamSegment[] = [];
  let currentChunks: TimelineRenderChunk[] = [];
  let pendingTools: TurnToolItem[] = [];
  let pendingSteerMsg: Message | undefined;
  let textCursor = 0;

  const flushTools = (): void => {
    if (pendingTools.length > 0) {
      currentChunks.push({ kind: 'tools', items: pendingTools });
      pendingTools = [];
    }
  };

  const pushTextSlice = (upTo: number): void => {
    const clamped = Math.max(textCursor, Math.min(stream.text.length, upTo));
    if (clamped > textCursor) {
      const slice = stream.text.slice(textCursor, clamped);
      if (slice.trim().length > 0) {
        flushTools();
        currentChunks.push({ kind: 'text', text: slice });
      }
      textCursor = clamped;
    }
  };

  const renderedToolIds = new Set<string>();
  for (const marker of markers) {
    pushTextSlice(marker.atTextOffset);
    if (marker.kind === 'tool') {
      const item = toolMap.get(marker.toolCallId);
      if (item !== undefined) {
        pendingTools.push(item);
        renderedToolIds.add(marker.toolCallId);
      }
    } else if (marker.kind === 'steer') {
      flushTools();
      const steeredMsg = messageById.get(marker.messageId);
      if (steeredMsg !== undefined) {
        segments.push({
          ...(pendingSteerMsg !== undefined ? { steeredMessage: pendingSteerMsg } : {}),
          chunks: currentChunks,
        });
        currentChunks = [];
        pendingSteerMsg = steeredMsg;
      }
    }
  }

  // Append any tool calls that were not referenced in markers
  for (const tc of stream.toolCalls) {
    if (!renderedToolIds.has(tc.toolCallId)) {
      pendingTools.push(toolCallEntryToTurnToolItem(tc, stream.runId));
    }
  }
  pushTextSlice(stream.text.length);
  flushTools();

  segments.push({
    ...(pendingSteerMsg !== undefined ? { steeredMessage: pendingSteerMsg } : {}),
    chunks: currentChunks,
  });

  return segments;
}

function TurnCopyButton({ text }: { readonly text: string }): ReactElement {
  const [copied, setCopied] = useState(false);

  function handleCopy(): void {
    if (
      typeof globalThis.navigator !== 'undefined' &&
      globalThis.navigator.clipboard !== undefined &&
      typeof globalThis.navigator.clipboard.writeText === 'function'
    ) {
      void globalThis.navigator.clipboard.writeText(text).then(
        () => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1800);
        },
        () => {},
      );
    }
  }

  return (
    <button
      type="button"
      className="turn-hover-action"
      aria-label={copied ? '已复制 Markdown' : '复制 Markdown'}
      onClick={handleCopy}
    >
      {copied ? <Check size={14} strokeWidth={1.5} /> : <Copy size={14} strokeWidth={1.5} />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  );
}

const AUTO_SCROLL_THRESHOLD_PX = 64;

export function CenterEditorialStream({ className }: CenterEditorialStreamProps): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const workspaces = useAppStore((s) => s.workspaces);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const driversModels = useAppStore((s) => s.driversModels);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const composerDraft = useAppStore((s) => s.composerDraft);
  const focusedDiffFilePath = useAppStore((s) => s.focusedDiffFilePath);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);

  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const setFocusedDiffFilePath = useAppStore((s) => s.setFocusedDiffFilePath);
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
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);
  const subtaskDriverRunMetaByRunId = useChatStore((s) => s.subtaskDriverRunMetaByRunId);
  const activeRunIdsByChannel = useChatStore((s) => s.activeRunIdsByChannel);
  const routingStatusByChannel = useChatStore((s) => s.routingStatusByChannel);
  const queuedCountByChannel = useChatStore((s) => s.queuedCountByChannel);
  const queuedItemsByChannel = useChatStore((s) => s.queuedItemsByChannel);
  const subtaskDrawerId = useChatStore((s) => s.subtaskDrawerId);

  const createChannel = useChatStore((s) => s.createChannel);
  const updateChannel = useChatStore((s) => s.updateChannel);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const queueChannelMessage = useChatStore((s) => s.queueChannelMessage);
  const steerChannel = useChatStore((s) => s.steerChannel);
  const abortChannel = useChatStore((s) => s.abortChannel);
  const openSubtaskDrawer = useChatStore((s) => s.openSubtaskDrawer);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const dirtyTreeConflictPlanId = usePlanStore((s) => s.dirtyTreeConflictPlanId);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const approvePlan = usePlanStore((s) => s.approvePlan);
  const cancelPlan = usePlanStore((s) => s.cancelPlan);
  const clearDirtyTreeConflict = usePlanStore((s) => s.clearDirtyTreeConflict);
  const selectPlan = usePlanStore((s) => s.selectPlan);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);
  const pauseSubtask = usePlanStore((s) => s.pauseSubtask);
  const continueSubtask = usePlanStore((s) => s.continueSubtask);

  const [membersModalOpen, setMembersModalOpen] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [composerSubmitting, setComposerSubmitting] = useState(false);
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
  }, [activeChannel?.id, setChannelDraft, setComposerDraft]);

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

  const workspaceId = activeChannel?.workspaceId ?? selectedWorkspaceId;

  const allMessages = activeChannel !== null ? (messagesByChannel[activeChannel.id] ?? []) : [];
  // M0 内部文本收口（07 P5 / §8.2 #14）：agent/system 消息里的内部视角文本
  // 整条移入系统日志停靠面板；用户消息永远不过分类器。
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
      // 思考流同样收口（复核 F6）：命中分类器的 thinking 不上屏，进系统日志。
      const thinking = messageThinkingText(m);
      const thinkingKind = thinking !== null ? classifyInternalText(thinking) : null;
      if (thinking !== null && thinkingKind !== null) {
        suppressedThinking.add(m.id);
        // 内容与 thinking 同文时不重复入 dock（复核 N3/N5：trim 对称比较）
        if (thinking !== m.content.trim()) {
          internal.push({
            id: `thinking:msg:${m.id}`,
            channelId: m.channelId,
            kind: thinkingKind,
            text: thinking,
            createdAt: m.createdAt,
          });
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
    activeChannel !== null ? (channelMembers[activeChannel.id] ?? []) : [];
  const activeRunIds =
    activeChannel !== null ? (activeRunIdsByChannel[activeChannel.id] ?? []) : [];
  const queuedCount =
    activeChannel !== null ? (queuedCountByChannel[activeChannel.id] ?? 0) : 0;
  const queuedItems =
    activeChannel !== null ? (queuedItemsByChannel[activeChannel.id] ?? []) : [];

  // ── M3 圆桌（07 §4 S5）：下一位 + 理由 / 未回应 / 未决 / 需求卡 ──────────────
  const isGroupRoom = activeChannel?.type === 'group';
  const roomMembers: readonly RoomMemberLike[] = useMemo(() => {
    if (!isGroupRoom) {
      return [];
    }
    return members.map((member) => {
      const agent = rosterMap.get(member.rosterAgentId);
      return {
        id: member.rosterAgentId,
        displayName: agent?.displayName ?? member.rosterAgentId,
        enabled: agent?.enabled ?? false,
      };
    });
  }, [isGroupRoom, members, rosterMap]);

  const [pickedAgentId, setPickedAgentId] = useState<string | null>(null);
  const [pickOpen, setPickOpen] = useState(false);
  const prevMessageCountRef = useRef<number>(messages.length);
  useEffect(() => {
    setPickedAgentId(null);
    setPickOpen(false);
  }, [activeChannel?.id]);
  // 点名在消息发出后即失效（真实路由已生效），避免留下假的「已点名」状态。
  useEffect(() => {
    if (messages.length !== prevMessageCountRef.current) {
      prevMessageCountRef.current = messages.length;
      setPickedAgentId(null);
    }
  }, [messages.length]);
  // 复核 P3-2：草稿里已经没有那个 @成员 时，点名状态必须失效（否则队列条会继续说「你点名了 X」）。
  useEffect(() => {
    if (pickedAgentId === null) {
      return;
    }
    const member = roomMembers.find((m) => m.id === pickedAgentId);
    if (member === undefined) {
      setPickedAgentId(null);
      return;
    }
    const token = member.displayName.includes(' ')
      ? `@"${member.displayName}"`
      : `@${member.displayName}`;
    if (!activeChannelDraft.includes(token)) {
      setPickedAgentId(null);
    }
  }, [pickedAgentId, roomMembers, activeChannelDraft]);

  const roomUnanswered = useMemo(
    () => (isGroupRoom ? deriveUnansweredMentions(roomMembers, messages) : []),
    [isGroupRoom, roomMembers, messages],
  );
  const unansweredByMessageId = useMemo(() => {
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
      isGroupRoom
        ? deriveNextSpeaker({ members: roomMembers, messages, pickedAgentId })
        : null,
    [isGroupRoom, roomMembers, messages, pickedAgentId],
  );

  const cardsByChannelId = useRoomCardsStore((s) => s.cardsByChannelId);
  const cardsErrorByChannelId = useRoomCardsStore((s) => s.errorByChannelId);
  const creatingCardByChannelId = useRoomCardsStore((s) => s.creatingByChannelId);
  const handingOffCardId = useRoomCardsStore((s) => s.handingOffCardId);
  const loadRoomCards = useRoomCardsStore((s) => s.loadCards);
  const createRoomCard = useRoomCardsStore((s) => s.createCard);
  const handoffRoomCard = useRoomCardsStore((s) => s.handoffCard);

  const activeChannelId = activeChannel?.id ?? null;
  // M3 C2-A：真实路由理由上屏（复核 P2-1）。数据来自 daemon 的 group.turn_state /
  // group.routing_decision；刷新后内存态丢失 → 不显示（不编造）。
  const lastRealRouting = useMemo(() => {
    if (!isGroupRoom || activeChannelId === null) {
      return null;
    }
    const status = routingStatusByChannel[activeChannelId];
    if (status === undefined) {
      return null;
    }
    const turnState = status.turnState;
    if (turnState !== undefined && turnState.reasonCode !== undefined && turnState.reasonCode !== null) {
      return {
        speakerId: turnState.speakerId ?? turnState.rosterAgentId ?? null,
        reasonCode: turnState.reasonCode,
        reason: turnState.reason ?? null,
      };
    }
    const decision = status.lastDecision?.decision;
    if (decision !== undefined && decision.reasonCode !== undefined) {
      return {
        speakerId: decision.nextSpeakerIds[0] ?? null,
        reasonCode: decision.reasonCode,
        reason: decision.reason,
      };
    }
    return null;
  }, [isGroupRoom, activeChannelId, routingStatusByChannel]);

  const activeChannelType = activeChannel?.type ?? null;
  // 规划频道只有在真的收到过「转交卡」载体消息时才去查卡；否则不发多余请求。
  const hasHandoffCardMessage = useMemo(
    () => allMessages.some((m) => m.metadata.requirementCardId !== undefined),
    [allMessages],
  );
  useEffect(() => {
    if (activeChannelId === null || activeChannelType === null) {
      return;
    }
    if (activeChannelType === 'planner' && !hasHandoffCardMessage) {
      return;
    }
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
  const cardError = activeChannelId !== null ? (cardsErrorByChannelId[activeChannelId] ?? null) : null;
  const creatingCard = activeChannelId !== null ? (creatingCardByChannelId[activeChannelId] ?? false) : false;

  function handlePickAgent(agentId: string): void {
    const member = roomMembers.find((m) => m.id === agentId);
    if (member === undefined || activeChannel === null) {
      return;
    }
    setPickedAgentId(agentId);
    setPickOpen(false);
    const token = member.displayName.includes(' ')
      ? `@"${member.displayName}" `
      : `@${member.displayName} `;
    handleChangeChannelDraft(`${token}${activeChannelDraft}`);
    composerRef.current?.focus();
  }

    activeChannel !== null ? (queuedItemsByChannel[activeChannel.id] ?? []) : [];

  const { channelLiveStreams, runningChannelStreamCount, activeSubtaskStreamCount } = useMemo(() => {
    if (activeChannel === null) {
      return {
        channelLiveStreams: [] as RunStreamBuffer[],
        runningChannelStreamCount: 0,
        activeSubtaskStreamCount: 0,
      };
    }
    const channelStreams: RunStreamBuffer[] = [];
    let runningCount = 0;
    let subtaskStreamCount = 0;
    for (const stream of Object.values(liveStreamsByRunId)) {
      if (stream.channelId !== activeChannel.id) {
        continue;
      }
      const isSubtaskStream =
        stream.subtaskId !== undefined ||
        stream.sessionId.startsWith('sub_') ||
        subtaskDriverRunMetaByRunId[stream.runId] !== undefined;
      if (stream.status === 'running' || stream.status === 'completed_pending_persist') {
        if (isSubtaskStream) {
          if (stream.status === 'running') {
            subtaskStreamCount += 1;
          }
        } else {
          if (stream.status === 'running') {
            runningCount += 1;
          }
          channelStreams.push(stream);
        }
        continue;
      }
      if (stream.status === 'failed' && !isSubtaskStream) {
        const superseded = messages.some(
          (m) =>
            (m.senderType === 'user' &&
              m.metadata.steered !== true &&
              m.createdAt > stream.startedAt) ||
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
  }, [liveStreamsByRunId, subtaskDriverRunMetaByRunId, activeChannel, messages]);

  const hasActiveChannelRun = activeRunIds.length > 0 || runningChannelStreamCount > 0;

  // M5 ①：历史提案被拦卡降级（07 §4 S2「历史计划卡不得永远写待你批准」同理）。
  // 一张卡之后只要出现过新的计划提案或新的被拦卡，它就不再声称「需要你」。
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

  // 实时流里的内部文本同样收口：整段文本命中分类器时，流正文换成一行提示，
  // 原文进系统日志（不遮挡、不丢失）。
  const internalStreamRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const stream of channelLiveStreams) {
      if (classifyInternalText(stream.text) !== null) {
        ids.add(stream.runId);
      }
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

  const dockOpen = useSystemLogStore((s) => s.dockOpen);
  const toggleSystemLogDock = useSystemLogStore((s) => s.toggleDock);
  const syncSystemLogEntries = useSystemLogStore((s) => s.syncEntries);
  const combinedInternalEntries = useMemo(() => {
    const persistedTexts = new Set(internalMessageEntries.map((e) => e.text));
    const streamEntries: SystemLogEntry[] = [];
    for (const stream of channelLiveStreams) {
      const kind = classifyInternalText(stream.text);
      if (kind === null || persistedTexts.has(stream.text)) {
        continue;
      }
      streamEntries.push({
        id: `stream:${stream.runId}`,
        channelId: stream.channelId ?? '',
        kind,
        text: stream.text,
        createdAt: stream.startedAt,
      });
    }
    for (const stream of channelLiveStreams) {
      const thinkingKind =
        stream.thinking.length > 0 ? classifyInternalText(stream.thinking) : null;
      if (thinkingKind === null || persistedTexts.has(stream.thinking)) {
        continue;
      }
      streamEntries.push({
        id: `thinking:stream:${stream.runId}`,
        channelId: stream.channelId ?? '',
        kind: thinkingKind,
        text: stream.thinking,
        createdAt: stream.startedAt,
      });
    }
    return [...internalMessageEntries, ...streamEntries].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
    );
  }, [internalMessageEntries, channelLiveStreams]);
  useEffect(() => {
    if (activeChannel !== null) {
      syncSystemLogEntries(activeChannel.id, combinedInternalEntries);
    }
  }, [activeChannel?.id, combinedInternalEntries, syncSystemLogEntries]);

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
    .map((s) => `${s.runId}:${s.text.length}:${s.thinking.length}:${s.toolCalls.length}:${s.markers?.length ?? 0}`)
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
    if (prefix !== undefined) {
      if (activeChannel !== null) {
        setChannelDraft(activeChannel.id, prefix);
      }
      setComposerDraft(prefix);
    }
    composerRef.current?.focus();
  }

  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const openAllChangesTab = useWorkbenchStore((s) => s.openAllChangesTab);
  const toggleWorkbenchForChannel = useWorkbenchStore((s) => s.toggleWorkbenchForChannel);
  const rootEntriesByScope = useWorkbenchStore((s) => s.rootEntriesByScope);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);

  const channelEffectiveRoot = useMemo(() => {
    const chScoped =
      workspaceId !== null && activeChannel !== null
        ? scopedDiffsByKey[makeScopedDiffKey(workspaceId, 'working_tree', activeChannel.id)]
        : undefined;
    return chScoped?.targetPath ?? channelWorkspace?.repoPath ?? null;
  }, [workspaceId, activeChannel, scopedDiffsByKey, channelWorkspace?.repoPath]);

  const { knownFiles, knownTopLevelDirs } = useMemo(() => {
    const known = new Set<string>();
    const topDirs = new Set<string>();
    const scopeKey = `${workspaceId ?? ''}:${activeChannel?.id ?? ''}`;
    const root = rootEntriesByScope[scopeKey];
    if (root !== undefined) {
      for (const f of root.files) {
        known.add(f);
        known.add(f.toLowerCase());
      }
      for (const d of root.dirs) {
        topDirs.add(d);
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
    for (const stream of channelLiveStreams) {
      for (const inf of stream.inspectedFiles) {
        known.add(inf);
        known.add(inf.toLowerCase());
      }
      for (const ef of stream.editedFiles ?? []) {
        known.add(ef);
        known.add(ef.toLowerCase());
      }
      for (const tc of stream.toolCalls) {
        const item = toolCallEntryToTurnToolItem(tc, stream.runId);
        for (const tp of item.targetPaths ?? []) {
          known.add(tp);
          known.add(tp.toLowerCase());
        }
      }
    }
    return { knownFiles: known, knownTopLevelDirs: topDirs };
  }, [workspaceId, activeChannel?.id, rootEntriesByScope, scopedDiffsByKey, messages, channelLiveStreams]);

  const messageById = useMemo(() => {
    const map = new Map<number, Message>();
    for (const msg of messages) {
      map.set(msg.id, msg);
    }
    return map;
  }, [messages]);

  const steeredInlineMessageIds = useMemo(() => {
    const ids = new Set<number>();
    for (const stream of channelLiveStreams) {
      for (const marker of stream.markers ?? []) {
        if (marker.kind === 'steer' && messageById.has(marker.messageId)) {
          ids.add(marker.messageId);
        }
      }
    }
    return ids;
  }, [channelLiveStreams, messageById]);

  function handleOpenContentFile(rawPath: string): void {
    const chKey = activeChannel?.id ?? '__default__';
    setFocusedDiffFilePath(rawPath);
    openFileTab({
      channelId: chKey,
      workspaceId: workspaceId ?? undefined,
      path: rawPath,
      intent: 'content',
      source: 'chat',
      pin: true,
      effectiveRoot: channelEffectiveRoot,
    });
  }

  function handleFocusDiffFile(filePath: string): void {
    const chKey = activeChannel?.id ?? '__default__';
    setFocusedDiffFilePath(filePath);
    openFileTab({
      channelId: chKey,
      workspaceId: workspaceId ?? undefined,
      path: filePath,
      intent: 'diff',
      source: 'chat',
      pin: true,
      effectiveRoot: channelEffectiveRoot,
    });
  }

  function handleOpenAllChanges(): void {
    const chKey = activeChannel?.id ?? '__default__';
    openAllChangesTab(chKey);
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
      await ensureExecutionDefaults();
      if (activeChannel.type === 'planner' && activeRole === undefined) {
        const agent = await findOrCreatePlannerAgent();
        await updateChannel(activeChannel.id, {
          defaultRoleId: agent.id,
          plannerAgentId: agent.id,
        });
      }
      await sendMessage(activeChannel.id, {
        content,
        senderType: 'user',
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds: [...mentionedAgentIds] } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds: [...mentionedSkillIds] } : {}),
      });
      clearChannelDraft(activeChannel.id);
      setComposerDraft('');
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '发送消息失败。');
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
      await ensureExecutionDefaults();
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
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '排队消息失败。');
    } finally {
      composerSubmissionRef.current = false;
      setComposerSubmitting(false);
    }
  }

  /** 07 §5.1：运行中 ⌘Enter 插话（steer）；失败如实提示，不假装已插话。 */
  async function handleSteerMessage(prompt: string): Promise<void> {
    if (activeChannel === null || composerSubmissionRef.current) {
      return;
    }
    const trimmed = prompt.trim();
    if (trimmed.length === 0) {
      return;
    }
    composerSubmissionRef.current = true;
    setComposerSubmitting(true);
    setComposerError(null);
    try {
      const res = await steerChannel(activeChannel.id, { prompt: trimmed });
      clearChannelDraft(activeChannel.id);
      setComposerDraft('');
      // 07 §5.8 诚实数据：引擎不支持原生插话时，daemon 会中止当前回合并续跑——如实告知
      if (res.mode === 'abort_resume') {
        pushNotification(
          'info',
          '已插话（中止并续跑）',
          '当前引擎不支持回合内插话：已中止当前回合并用新指令续跑。',
        );
      }
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '插话失败。');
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
      pushNotification('info', '已停止当前运行', '活动进程已停止并清空待发队列。');
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '停止运行失败。');
    } finally {
      composerSubmissionRef.current = false;
      setComposerSubmitting(false);
    }
  }

  async function ensureExecutionDefaults(): Promise<void> {
    if (
      activeChannel === null ||
      activeChannel.type !== 'planner' ||
      activeChannel.sessionAdapterOverride === null ||
      activeChannel.sessionModelOverride !== null ||
      driversModels === null
    ) {
      return;
    }
    const engine = driversModels.engines.find(
      (entry) => entry.adapterId === activeChannel.sessionAdapterOverride,
    );
    const model = defaultModelForEngine(engine);
    if (engine !== undefined && model !== null) {
      await updateChannel(activeChannel.id, {
        sessionModelOverride: model,
        sessionEffortOverride: engine.defaultEffort,
      });
    }
  }

  async function handleRetryWithEngine(message: Message, adapterId: import('@agent-delegate/shared').AdapterId): Promise<void> {
    if (activeChannel === null || composerSubmissionRef.current) {
      return;
    }
    composerSubmissionRef.current = true;
    setComposerSubmitting(true);
    setComposerError(null);
    try {
      const engine = driversModels?.engines.find((entry) => entry.adapterId === adapterId);
      await updateChannel(activeChannel.id, {
        sessionAdapterOverride: adapterId,
        sessionModelOverride: defaultModelForEngine(engine),
        sessionEffortOverride: engine?.defaultEffort ?? null,
      });
      composerSubmissionRef.current = false;
      await handleSendRegular(
        message.content,
        message.metadata.mentionedAgentIds ?? [],
        message.metadata.mentionedSkillIds ?? [],
      );
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '切换引擎并重试失败。');
    } finally {
      composerSubmissionRef.current = false;
      setComposerSubmitting(false);
    }
  }

  async function handleQuickCreateChannel(
    type: 'planner' | 'group',
    isolationMode: 'local' | 'worktree' = 'local',
  ): Promise<void> {
    if (channelWorkspace === null || creatingStarterChannel) {
      return;
    }
    setCreatingStarterChannel(true);
    try {
      const enabled = rosterAgents.filter((a) => a.enabled);
      const defaultAgent = enabled.find((a) => a.canDelegate) ?? enabled[0];
      const defaultAgentId = defaultAgent?.id ?? null;
      const recoveryEngine =
        driversModels !== null && defaultAgent !== undefined
          ? selectAvailableEngine(driversModels.engines, defaultAgent.adapterId)
          : null;
      const defaultAdapterOverride =
        recoveryEngine !== null && defaultAgent !== undefined && recoveryEngine.adapterId !== defaultAgent.adapterId
          ? recoveryEngine.adapterId
          : null;
      const title =
        type === 'group'
          ? '群聊'
          : isolationMode === 'worktree'
            ? '工作树对话'
            : '新对话';
      const ch = await createChannel(
        channelWorkspace.id,
        type === 'group'
          ? {
              type: 'group',
              title,
              isolationMode: 'local',
              defaultResponderMode: 'auto',
              members: enabled.slice(0, 2).map((a) => ({ rosterAgentId: a.id })),
            }
          : {
              type: 'planner',
              title,
              isolationMode: channelWorkspace.kind === 'git' ? isolationMode : 'local',
              ...(defaultAgentId !== null ? { plannerAgentId: defaultAgentId } : {}),
              ...(defaultAdapterOverride !== null
                ? { sessionAdapterOverride: defaultAdapterOverride }
                : {}),
              ...(recoveryEngine !== null && defaultAdapterOverride !== null
                ? {
                    sessionModelOverride: defaultModelForEngine(recoveryEngine),
                    sessionEffortOverride: recoveryEngine.defaultEffort,
                  }
                : {}),
            },
      );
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
            <h1>
              {workspaces.length === 0
                ? initialDataLoaded
                  ? '工作台准备就绪'
                  : '正在加载工作空间…'
                : (channelWorkspace?.name ?? '选择或新建对话')}
            </h1>
          </div>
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
                creatingChannel={creatingStarterChannel}
                onOpenWorkspaceImport={() => setWorkspaceImportOpen(true)}
                onOpenEnginesSettings={() => openSettings('engines')}
                onQuickCreateChannel={(type, iso) => {
                  void handleQuickCreateChannel(type, iso);
                }}
                onSelectStarterPrompt={(prompt) => focusComposerWithPrefix(prompt)}
              />
            )}
          </div>
        </div>
      </main>
    );
  }

  const isGroupChannel = activeChannel.type === 'group';

  function renderUserBubble(msg: Message): ReactElement {
    const unansweredNotes = unansweredByMessageId.get(msg.id);
    return (
      <article key={msg.id} className={resolveSenderClass('user')}>
        {unansweredNotes !== undefined ? (
          <div className="room-unanswered">
            <span className="chip">未回应</span>
            <span className="room-unanswered__note">{unansweredNotes.join('；')}</span>
          </div>
        ) : null}
        <div className="turn-body">
          <MarkdownView
            content={msg.content}
            workspaceId={workspaceId}
            channelId={activeChannel!.id}
            knownFiles={knownFiles}
            knownTopLevelDirs={knownTopLevelDirs}
            onOpenFilePath={handleOpenContentFile}
          />
        </div>
        <div className="turn-hover-toolbar">
          <TurnCopyButton text={msg.content} />
          <time
            className="muted mono"
            dateTime={msg.createdAt}
            title={formatFullTimestamp(msg.createdAt)}
          >
            {formatRelativeTime(msg.createdAt)}
          </time>
        </div>
      </article>
    );
  }

  const showReadyToMergeBanner =
    activeChannel.type === 'planner' &&
    activePlannerPlan !== null &&
    (activePlannerPlan.status === 'ready_to_merge' ||
      (typeof activePlannerPlan.prUrl === 'string' && activePlannerPlan.prUrl.length > 0));

  return (
    <main
      id="center-pane"
      className={className ? `center-pane center-stream ${className}` : 'center-pane center-stream'}
    >
      <div id="center-header" className="center-header">
        <div className="center-header-title">
          {activeChannel.type === 'group' ? (
            <Users size={14} strokeWidth={1.5} />
          ) : activeChannel.isolationMode === 'worktree' ? (
            <GitBranch size={14} strokeWidth={1.5} />
          ) : (
            <Hash size={14} strokeWidth={1.5} />
          )}
          <h1>{activeChannel.title}</h1>
          {activeChannel.type === 'planner' && activeChannel.isolationMode === 'worktree' ? (
            <Badge variant="info">工作树</Badge>
          ) : null}
        </div>

        <div className="center-header-actions">
          {activeChannel.type === 'group' ? (
            <>
              <Button
                size="sm"
                id="room-req-create"
                loading={creatingCard}
                onClick={() => {
                  void createRoomCard(activeChannel.id);
                }}
              >
                <FileText size={14} strokeWidth={1.5} />
                <span>收敛提炼</span>
              </Button>
              {/* A2（07 §8.4）：Auto 胶囊移除；默认回复策略收进成员管理弹窗。 */}
              <Button size="sm" onClick={() => setMembersModalOpen(true)}>
                <Users size={14} strokeWidth={1.5} />
                <span>成员 ({members.length})</span>
              </Button>
            </>
          ) : null}
          <Button
            id="btn-toggle-system-log"
            size="sm"
            variant={dockOpen ? 'default' : 'ghost'}
            aria-pressed={dockOpen}
            title="系统日志：内部事件只在这里出现"
            onClick={toggleSystemLogDock}
          >
            <ScrollText size={14} strokeWidth={1.5} />
            <span>系统日志</span>
          </Button>
          <Button
            id="btn-toggle-workbench"
            size="sm"
            variant={!diffPaneCollapsed ? 'default' : 'ghost'}
            aria-pressed={!diffPaneCollapsed}
            title={diffPaneCollapsed ? '展开右侧文件与代码工作台' : '收起右侧文件与代码工作台'}
            onClick={() => toggleWorkbenchForChannel(activeChannel.id)}
          >
            <FolderTree size={14} strokeWidth={1.5} />
            <span>文件</span>
          </Button>
        </div>
      </div>

      {isGroupChannel && lastRealRouting !== null ? (
        <div className="room-routing" id="room-routing">
          <span className="room-routing__label">最近一次真实路由：</span>
          <span className="room-routing__who">{memberDisplayName(roomMembers, lastRealRouting.speakerId)}</span>
          <span className="room-routing__why" id="room-routing-why">
            {routingReasonWord(lastRealRouting.reasonCode)}
          </span>
          {lastRealRouting.reason !== null && lastRealRouting.reason.length > 0 ? (
            <span className="room-routing__raw mono" title="路由器原话（英文原文）">
              {lastRealRouting.reason}
            </span>
          ) : null}
        </div>
      ) : null}

      {isGroupChannel ? (
        <RoomQueueBar
          next={nextSpeaker}
          membersLoading={channelMembers[activeChannel.id] === undefined || rosterAgents.length === 0}
          members={roomMembers}
          pickedAgentId={pickedAgentId}
          pickOpen={pickOpen}
          onTogglePick={() => setPickOpen((open) => !open)}
          onPick={handlePickAgent}
          onCancelPick={() => {
            setPickOpen(false);
            setPickedAgentId(null);
          }}
        />
      ) : null}

      {activeChannel.type === 'planner' && runningSubtasksCount > 0 ? (
        <div className="stream-subbar" role="status" aria-label="子任务执行状态">
          <div className="row-sm">
            <Badge variant="info">执行中</Badge>
            <span>
              <strong>{runningSubtasksCount} 个子任务执行中</strong>，详细状态已同步至右侧变更面板。
            </span>
          </div>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              if (activePlannerPlan !== null) {
                void selectPlan(activePlannerPlan.id);
              }
              handleOpenAllChanges();
            }}
          >
            <span>查看变更</span>
            <ArrowRight size={14} strokeWidth={1.5} />
          </Button>
        </div>
      ) : null}

      {activePlannerPlan !== null &&
      (activePlannerPlan.status === 'ready_to_merge' ||
        activePlannerPlan.status === 'merged' ||
        (activePlannerPlan.status === 'cancelled' && activePlannerPlan.approvedAt !== null)) ? (
        <PlanDeliveryCard
          plan={activePlannerPlan}
          detail={activePlannerPlanDetail}
          workspaceId={activePlannerPlan.workspaceId}
          channelId={activePlannerPlan.plannerChannelId}
          onOpenReview={() => {
            void useReviewStore
              .getState()
              .openReview(activePlannerPlan.id, activePlannerPlan.workspaceId, activePlannerPlan.plannerChannelId);
          }}
          onOpenSubtaskDrawer={(subId) => openSubtaskDrawer(subId)}
        />
      ) : showReadyToMergeBanner && activePlannerPlan !== null ? (
        <div className="stream-subbar" role="status" aria-label="执行计划验收提示">
          <div className="row-wrap">
            <CheckCircle2 size={14} strokeWidth={1.5} className="text-success shrink-0" />
            <span>
              {`计划「${activePlannerPlan.title}」已关联 Pull Request`}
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
              handleOpenAllChanges();
            }}
          >
            <span>前往{vocab.paneTitle}</span>
            <ArrowRight size={14} strokeWidth={1.5} />
          </Button>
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
            {messages.length === 0 && channelLiveStreams.length === 0 ? (
              <EmptyThreadStarter
                workspace={channelWorkspace}
                channel={activeChannel}
                creatingChannel={creatingStarterChannel}
                onOpenWorkspaceImport={() => setWorkspaceImportOpen(true)}
                onOpenEnginesSettings={() => openSettings('engines')}
                onQuickCreateChannel={(type, iso) => {
                  void handleQuickCreateChannel(type, iso);
                }}
                onSelectStarterPrompt={(prompt) => focusComposerWithPrefix(prompt)}
              />
            ) : null}

            {latestHandoffCard !== null ? (
              <RoomRequirementCard
                card={latestHandoffCard}
                variant="handoff"
                onBackToRoom={() => {
                  void selectChannel(latestHandoffCard.sourceGroupRoomId);
                }}
              />
            ) : null}

            {messages.map((msg, msgIndex) => {
              if (steeredInlineMessageIds.has(msg.id)) {
                return null;
              }
              // 转交卡由上面的交接单渲染；这条消息是它的载体，不再重复渲染正文。
              if (msg.metadata.requirementCardId !== undefined) {
                return null;
              }
              if (msg.senderType === 'user') {
                return renderUserBubble(msg);
              }
              // M5 ①（07 §6）：提案被拦卡。数据来自持久化的 system 消息（重载不丢），
              // 正文不渲染（07 P5：内部文本不上屏）。
              if (msg.metadata.planProposalRejected !== undefined) {
                return (
                  <article
                    key={msg.id}
                    className={resolveSenderClass(msg.senderType)}
                    data-proposal-superseded={supersededProposalCardIds.has(msg.id) ? 'true' : undefined}
                  >
                    <div className="turn-header">
                      <span className="turn-author">
                        <ShieldAlert size={14} strokeWidth={1.5} />
                        <span>系统通知</span>
                      </span>
                      <time
                        className="muted mono text-xs"
                        dateTime={msg.createdAt}
                        title={formatFullTimestamp(msg.createdAt)}
                      >
                        {formatRelativeTime(msg.createdAt)}
                      </time>
                    </div>
                    <PlanProposalRejectedCard
                      rejected={msg.metadata.planProposalRejected}
                      superseded={supersededProposalCardIds.has(msg.id)}
                      onSendInstruction={async (instruction) => {
                        await sendMessage(activeChannel.id, {
                          content: instruction,
                          senderType: 'user',
                        });
                      }}
                    />
                  </article>
                );
              }

              const agent =
                msg.senderType === 'agent' && msg.senderAgentId !== null
                  ? rosterMap.get(msg.senderAgentId)
                  : undefined;
              const parsed = splitThinkingBlocks(msg.content);
              const thinkingText = suppressedThinkingMsgIds.has(msg.id)
                ? null
                : messageThinkingText(msg);
              const inspectedFiles = msg.metadata.inspectedFiles ?? [];
              const traceSteps: readonly LegacyWorkTraceStep[] = (
                msg.metadata.workTraceSteps ?? []
              ).map((s) => ({ kind: s.kind, text: s.text, status: 'finished' }));
              const changedFiles: readonly ChangedFileItem[] = (msg.metadata.changedFiles ?? []).map(
                (f) => ({
                  path: f.path,
                  status: f.status,
                  added: f.added,
                  removed: f.removed,
                  roleCode: f.roleCode,
                }),
              );
              const isFailureCard =
                (msg.senderType === 'system' &&
                  /失败|中断|错误|异常|超时|不可用|failed|aborted|error/i.test(msg.content)) ||
                (msg.metadata as Readonly<Record<string, unknown>>)['isError'] === true ||
                (msg.metadata as Readonly<Record<string, unknown>>)['failed'] === true;

              let prevUserMessage: Message | null = null;
              const failurePresentation = isFailureCard
                ? presentExecutionFailure(msg.content, msg.metadata.adapterId)
                : null;
              const recoveryEngine = isFailureCard && driversModels !== null
                ? selectAlternativeEngine(driversModels.engines, msg.metadata.adapterId ?? null)
                : null;
              if (isFailureCard) {
                for (let idx = msgIndex - 1; idx >= 0; idx -= 1) {
                  const candidate = messages[idx];
                  if (candidate?.senderType === 'user') {
                    prevUserMessage = candidate;
                    break;
                  }
                }
              }

              const timeline = msg.metadata.timeline;
              const hasTimeline = timeline !== undefined && timeline.length > 0;
              const timelineChunks = hasTimeline
                ? groupPersistedTimeline(timeline, msg.metadata.runId, msg.id)
                : [];
              const hasToolCalls = hasTimeline
                ? timeline.some((t) => t.kind === 'tool_call')
                : traceSteps.length > 0 || inspectedFiles.length > 0;
              const bodyMarkdown = parsed.body || msg.content;
              const modelLabel = [msg.metadata.adapterId, msg.metadata.model, msg.metadata.effort]
                .filter(Boolean)
                .join(' · ');

              return (
                <article key={msg.id} className={resolveSenderClass(msg.senderType)}>
                  {msg.senderType === 'system' ? (
                    <div className="turn-header">
                      <span className="turn-author">
                        <ShieldAlert size={14} strokeWidth={1.5} />
                        <span>系统通知</span>
                      </span>
                      <time
                        className="muted mono text-xs"
                        dateTime={msg.createdAt}
                        title={formatFullTimestamp(msg.createdAt)}
                      >
                        {formatRelativeTime(msg.createdAt)}
                      </time>
                    </div>
                  ) : isGroupChannel ? (
                    <div className="turn-header turn-header--group">
                      <span className="turn-author">
                        {agent?.displayName ?? msg.senderAgentId ?? '智能体'}
                      </span>
                    </div>
                  ) : null}

                  {unansweredByMessageId.has(msg.id) ? (
                    <div className="room-unanswered">
                      <span className="chip">未回应</span>
                      <span className="room-unanswered__note">
                        {unansweredByMessageId.get(msg.id)!.join('；')}
                      </span>
                    </div>
                  ) : null}

                  {msg.senderType !== 'system' ? (
                    <TurnThinkingHeader
                      turnKey={`msg-${msg.id}`}
                      isRunning={false}
                      hasToolCalls={hasToolCalls}
                      thinkingText={thinkingText}
                      durationMs={msg.metadata.durationMs}
                    />
                  ) : null}

                  {hasTimeline ? (
                    timelineChunks.map((chunk, chunkIdx) =>
                      chunk.kind === 'text' ? (
                        <div key={`tl-txt-${chunkIdx}`} className="turn-body">
                          <MarkdownView
                            content={chunk.text}
                            workspaceId={workspaceId}
                            channelId={activeChannel.id}
                            subtaskId={msg.metadata.subtaskId}
                            runId={msg.metadata.runId}
                            knownFiles={knownFiles}
                            knownTopLevelDirs={knownTopLevelDirs}
                            onOpenFilePath={handleOpenContentFile}
                          />
                        </div>
                      ) : (
                        <TurnToolGroup
                          key={`tl-tools-${chunkIdx}`}
                          turnKey={`msg-${msg.id}-tg-${chunkIdx}`}
                          items={chunk.items}
                          isRunning={false}
                          hasError={isFailureCard}
                          channelId={activeChannel.id}
                          workspaceId={workspaceId}
                          effectiveRoot={channelEffectiveRoot}
                          subtaskId={msg.metadata.subtaskId}
                          runId={msg.metadata.runId}
                          messageId={msg.id}
                          onOpenFilePath={handleOpenContentFile}
                        />
                      ),
                    )
                  ) : (
                    <>
                      {traceSteps.length > 0 || inspectedFiles.length > 0 ? (
                        <TurnToolGroup
                          turnKey={`msg-${msg.id}`}
                          legacySteps={traceSteps}
                          inspectedFiles={inspectedFiles}
                          isRunning={false}
                          hasError={isFailureCard}
                          channelId={activeChannel.id}
                          workspaceId={workspaceId}
                          effectiveRoot={channelEffectiveRoot}
                          subtaskId={msg.metadata.subtaskId}
                          runId={msg.metadata.runId}
                          messageId={msg.id}
                          onOpenFilePath={handleOpenContentFile}
                        />
                      ) : null}
                      {msg.metadata.toolOnlyTurn !== true ? (
                        <div className="turn-body">
                          {isFailureCard && failurePresentation !== null ? (
                            <div className="execution-failure-card" role="alert">
                              <strong>{failurePresentation.title}</strong>
                              <p>{failurePresentation.guidance}</p>
                              <details className="execution-failure-details">
                                <summary>查看原始错误</summary>
                                <div className="execution-failure-raw mono text-xs">{msg.content}</div>
                              </details>
                            </div>
                          ) : (
                            <MarkdownView
                              content={bodyMarkdown}
                              workspaceId={workspaceId}
                              channelId={activeChannel.id}
                              subtaskId={msg.metadata.subtaskId}
                              runId={msg.metadata.runId}
                              knownFiles={knownFiles}
                              knownTopLevelDirs={knownTopLevelDirs}
                              onOpenFilePath={handleOpenContentFile}
                            />
                          )}
                        </div>
                      ) : null}
                    </>
                  )}

                  {isFailureCard && prevUserMessage !== null ? (
                    <div className="row-end">
                      {recoveryEngine !== null ? (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={composerSubmitting || hasActiveChannelRun}
                          onClick={() => {
                            if (prevUserMessage !== null) {
                              void handleRetryWithEngine(prevUserMessage, recoveryEngine.adapterId);
                            }
                          }}
                        >
                          <RotateCcw size={14} strokeWidth={1.5} />
                          <span>使用 {adapterDisplayName(recoveryEngine.adapterId)} 重试</span>
                        </Button>
                      ) : null}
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
                      focusedPath={focusedDiffFilePath}
                      onSelectFile={handleFocusDiffFile}
                    />
                  ) : null}

                  <div className="turn-hover-toolbar">
                    <TurnCopyButton text={bodyMarkdown} />
                    <time
                      className="muted mono"
                      dateTime={msg.createdAt}
                      title={formatFullTimestamp(msg.createdAt)}
                    >
                      {formatRelativeTime(msg.createdAt)}
                    </time>
                    {modelLabel ? <span className="turn-meta mono">{modelLabel}</span> : null}
                  </div>
                </article>
              );
            })}

            {channelLiveStreams.map((stream) => {
              const streamPhase =
                stream.status === 'failed'
                  ? 'failed'
                  : stream.status === 'completed_pending_persist'
                    ? 'settling'
                    : 'running';
              const phaseLabel =
                streamPhase === 'failed'
                  ? '执行失败'
                  : streamPhase === 'settling'
                    ? '正在保存'
                    : '生成中';
              const dotClass =
                streamPhase === 'failed'
                  ? 'status-dot--err'
                  : streamPhase === 'settling'
                    ? 'status-dot--idle'
                    : 'status-dot--run status-dot--pulse';

              const segments = buildLiveStreamSegments(stream, messageById);
              const showSettleWarning =
                stream.status === 'failed' &&
                (stream.failureReason === 'not_persisted' || stream.text.length > 0) &&
                Boolean(stream.errorMessage);
              const finishedMs =
                stream.finishedAt !== null
                  ? Math.max(0, Date.parse(stream.finishedAt) - Date.parse(stream.startedAt))
                  : undefined;

              let latestUserMsg: Message | null = null;
              if (stream.status === 'failed') {
                for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
                  const candidate = messages[idx];
                  if (candidate?.senderType === 'user') {
                    latestUserMsg = candidate;
                    break;
                  }
                }
              }

              return (
                <Fragment key={stream.runId}>
                  {segments.map((seg, segIdx) => {
                    const isFirst = segIdx === 0;
                    const isLast = segIdx === segments.length - 1;
                    return (
                      <Fragment key={`${stream.runId}-seg-${segIdx}`}>
                        {seg.steeredMessage !== undefined
                          ? renderUserBubble(seg.steeredMessage)
                          : null}

                        <article
                          className="turn-entry"
                          data-stream-phase={streamPhase}
                          aria-label={
                            isFirst
                              ? `实时输出流 ${stream.runId}`
                              : `实时输出流 ${stream.runId} 续段 ${segIdx}`
                          }
                        >
                          {isFirst ? (
                            <>
                              {isGroupChannel ? (
                                <div className="turn-header turn-header--group">
                                  <span className="turn-author">
                                    <span className={`status-dot ${dotClass}`} />
                                    <span>{phaseLabel}</span>
                                    {stream.adapterId ? (
                                      <span className="turn-meta mono">{stream.adapterId}</span>
                                    ) : null}
                                  </span>
                                </div>
                              ) : (
                                <div className="row-sm text-xs muted">
                                  <span className={`status-dot ${dotClass}`} />
                                  <span>{phaseLabel}</span>
                                  {stream.adapterId ? (
                                    <span className="turn-meta mono">{stream.adapterId}</span>
                                  ) : null}
                                </div>
                              )}

                              <TurnThinkingHeader
                                turnKey={`run-${stream.runId}`}
                                isRunning={stream.status === 'running'}
                                hasToolCalls={stream.toolCalls.length > 0}
                                thinkingText={
                                  internalStreamThinkingRunIds.has(stream.runId)
                                    ? null
                                    : stream.thinking.length > 0
                                      ? stream.thinking
                                      : null
                                }
                                startedAt={stream.startedAt}
                                durationMs={finishedMs}
                              />

                              {showSettleWarning ? (
                                <div className="stream-settle-warning" role="alert">
                                  {stream.errorMessage}
                                </div>
                              ) : null}
                            </>
                          ) : null}

                          {seg.chunks.map((chunk, chunkIdx) =>
                            chunk.kind === 'text' ? (
                              internalStreamRunIds.has(stream.runId) ? (
                                <div key={`live-txt-${segIdx}-${chunkIdx}`} className="turn-body">
                                  <p className="muted internal-stream-note">内部过程输出已记录到系统日志。</p>
                                </div>
                              ) : (
                              <div key={`live-txt-${segIdx}-${chunkIdx}`} className="turn-body">
                                <MarkdownView
                                  content={chunk.text}
                                  workspaceId={workspaceId}
                                  channelId={activeChannel.id}
                                  subtaskId={stream.subtaskId}
                                  runId={stream.runId}
                                  isStreaming={stream.status === 'running'}
                                  knownFiles={knownFiles}
                                  knownTopLevelDirs={knownTopLevelDirs}
                                  onOpenFilePath={handleOpenContentFile}
                                />
                              </div>
                              )
                            ) : (
                              <TurnToolGroup
                                key={`live-tools-${segIdx}-${chunkIdx}`}
                                turnKey={`run-${stream.runId}-s${segIdx}-tg${chunkIdx}`}
                                items={chunk.items}
                                isRunning={stream.status === 'running'}
                                hasError={stream.status === 'failed'}
                                hasPendingPermission={channelPendingPermissions.length > 0}
                                channelId={activeChannel.id}
                                workspaceId={workspaceId}
                                effectiveRoot={channelEffectiveRoot}
                                subtaskId={stream.subtaskId}
                                runId={stream.runId}
                                onOpenFilePath={handleOpenContentFile}
                              />
                            ),
                          )}

                          {isLast && seg.chunks.length === 0 ? (
                            stream.status === 'failed' ? (
                              <div className="turn-body">
                                <p className="text-danger">
                                  {stream.errorMessage ?? '本轮执行失败，请重试。'}
                                </p>
                              </div>
                            ) : stream.status === 'running' ? (
                              <div className="skeleton-block" aria-label="智能体正在生成响应">
                                <div className="skeleton-line" style={{ width: '92%' }} />
                                <div className="skeleton-line" style={{ width: '76%' }} />
                                <div className="skeleton-line" style={{ width: '54%' }} />
                              </div>
                            ) : null
                          ) : null}

                          {isLast && stream.status === 'failed' ? (
                            <div className="row-end">
                              {stream.text.length > 0 ? (
                                <TurnCopyButton text={stream.text} />
                              ) : null}
                              {latestUserMsg !== null ? (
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
                              ) : null}
                            </div>
                          ) : null}
                        </article>
                      </Fragment>
                    );
                  })}
                </Fragment>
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
                selectedSubtaskId={selectedSubtaskId}
                onPauseSubtask={(subId) => {
                  void pauseSubtask(subId);
                }}
                onContinueSubtask={(subId) => {
                  void continueSubtask(subId);
                }}
                onFocusSubtaskDiff={(subId) => {
                  selectSubtask(subId);
                  handleOpenAllChanges();
                }}
                onOpenSubtaskDrawer={(subId) => openSubtaskDrawer(subId)}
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
                  void useReviewStore
                    .getState()
                    .openReview(planId, activeChannel.workspaceId, activeChannel.id);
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
                    {/* M2 D6（07 §4 S1 / §11.2 #18）：默认选择是「仅允许本次」；三选一保留（K6）。 */}
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={isResolving}
                      onClick={() => {
                        void handleResolvePermission(req.requestId, 'allow_once');
                      }}
                    >
                      仅允许本次
                    </Button>
                    <Button
                      size="sm"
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

            {isGroupChannel ? (
              <>
                <RoomUnresolvedBlock lines={unresolvedLines} />
                {cardError !== null ? (
                  <div className="room-card__note" role="alert" id="room-card-error">
                    {cardError}
                  </div>
                ) : null}
                {latestRoomCard !== null ? (
                  <>
                    <RoomRequirementCard
                      card={latestRoomCard}
                      variant="room"
                      busy={handingOffCardId === latestRoomCard.id}
                      onHandoff={() => {
                        void handoffRoomCard(latestRoomCard.id);
                      }}
                      onOpenTargetChannel={(channelId) => {
                        void selectChannel(channelId);
                      }}
                    />
                    {channelCards.length > 1 ? (
                      <div className="room-card__note" id="room-card-older">
                        另有 {channelCards.length - 1} 张更早的需求卡未显示（只显示最新一张）。
                      </div>
                    ) : null}
                  </>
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

      </div>

      {/* 07 §8.2 #18：输入框上沿的细条提示（放在 center-pane 的布局流里，紧贴输入框上沿） */}
      {showScrollBottom ? (
        <div id="composer-new-messages" className="composer-hint-bar" role="status">
          <span>上面还有内容</span>
          <button type="button" className="composer-hint-btn" onClick={scrollToBottom}>
            <ArrowDown size={13} strokeWidth={1.5} aria-hidden="true" />
            <span>回到底部</span>
          </button>
        </div>
      ) : null}

      {dockOpen ? <SystemLogDock channelId={activeChannel.id} /> : null}

      <UnifiedComposer
        channel={activeChannel}
        activeRole={activeRole}
        rosterAgents={rosterAgents}
        members={members}
        skills={skills}
        driversModels={driversModels}
        draft={activeChannelDraft}
        hasActiveRun={hasActiveChannelRun}
        submitting={composerSubmitting}
        composerError={composerError}
        composerRef={composerRef}
        onChangeDraft={handleChangeChannelDraft}
        onUpdateChannel={(patch) => updateChannel(activeChannel.id, patch).then(() => undefined)}
        onOpenSettings={openSettings}
        onSendMessage={handleSendRegular}
        onQueue={handleQueueMessage}
        onSteer={handleSteerMessage}
        onAbort={handleAbortRun}
      />

      <SubtaskDetailDrawer
        open={subtaskDrawerId !== null}
        subtaskId={subtaskDrawerId}
        planId={activePlannerPlan?.id ?? null}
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
