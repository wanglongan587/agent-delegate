import {
  type Channel,
  type ChannelMember,
  type ExecutionPlan,
  type Message,
  type PermissionDecision,
  type PermissionRequestRecord,
  ROOM_MODES,
  type RoomMode,
  type RosterAgent,
  type Skill,
} from '@agent-delegate/shared';
import {
  AlertTriangle,
  Clapperboard,
  FileText,
  FolderSearch,
  GitBranch,
  MessageSquarePlus,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  Send,
  ShieldAlert,
} from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { HandoffModal } from '../modals/HandoffModal.js';
import { Badge, Button, EmptyState, MarkdownView } from '../ui/index.js';

export interface CenterStreamProps {
  readonly className?: string;
}

interface AutocompleteTrigger {
  readonly kind: 'mention' | 'skill';
  readonly query: string;
  readonly startIndex: number;
  readonly endIndex: number;
}

function detectAutocompleteTrigger(text: string, cursorPos: number): AutocompleteTrigger | null {
  const beforeCursor = text.slice(0, cursorPos);
  const match = /(?:^|\s)([@/])([^\s@/]*)$/.exec(beforeCursor);
  if (match === null) {
    return null;
  }
  const symbol = match[1];
  const query = match[2] ?? '';
  const tokenStart = beforeCursor.lastIndexOf(symbol);
  if (tokenStart < 0) {
    return null;
  }
  return {
    kind: symbol === '@' ? 'mention' : 'skill',
    query,
    startIndex: tokenStart,
    endIndex: cursorPos,
  };
}

function splitThinkingBlocks(content: string): { readonly thinking: string | null; readonly body: string } {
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
      return 'message-card sender-user';
    case 'director':
      return 'message-card sender-director';
    case 'system':
      return 'message-card sender-system';
    case 'agent':
      return 'message-card';
  }
}

function roomModeLabel(mode: RoomMode): string {
  switch (mode) {
    case 'consensus':
      return '共识模式';
    case 'debate':
      return '红蓝辩论';
    case 'roleplay':
      return '角色扮演';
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

export function CenterStream({ className }: CenterStreamProps): ReactElement {
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const skills = useAppStore((s) => s.skills);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const resolvePermission = useAppStore((s) => s.resolvePermission);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const channelMembers = useChatStore((s) => s.channelMembers);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const requirementCardsByWorkspace = useChatStore((s) => s.requirementCardsByWorkspace);
  const routingStatusByChannel = useChatStore((s) => s.routingStatusByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);
  const activeRunIdsByChannel = useChatStore((s) => s.activeRunIdsByChannel);
  const sendingMessage = useChatStore((s) => s.sendingMessage);

  const updateGroupRoom = useChatStore((s) => s.updateGroupRoom);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const sendDirectorInstruction = useChatStore((s) => s.sendDirectorInstruction);
  const continueGroupRoom = useChatStore((s) => s.continueGroupRoom);
  const pauseGroupRoom = useChatStore((s) => s.pauseGroupRoom);
  const selectChannel = useChatStore((s) => s.selectChannel);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const dirtyTreeConflictPlanId = usePlanStore((s) => s.dirtyTreeConflictPlanId);
  const mutatingPlan = usePlanStore((s) => s.mutatingPlan);
  const approvePlan = usePlanStore((s) => s.approvePlan);
  const clearDirtyTreeConflict = usePlanStore((s) => s.clearDirtyTreeConflict);
  const selectPlan = usePlanStore((s) => s.selectPlan);

  const [composerText, setComposerText] = useState('');
  const [cursorPosition, setCursorPosition] = useState(0);
  const [mentionedIds, setMentionedIds] = useState<readonly string[]>([]);
  const [directorMode, setDirectorMode] = useState(false);
  const [directorTriggerTurnLoop, setDirectorTriggerTurnLoop] = useState(true);
  const [continueTurnsInput, setContinueTurnsInput] = useState(5);
  const [handoffModalOpen, setHandoffModalOpen] = useState(false);
  const [activeAutocompleteIndex, setActiveAutocompleteIndex] = useState(0);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [resolvingPermIds, setResolvingPermIds] = useState<ReadonlySet<string>>(new Set());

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

  useEffect(() => {
    if (activeChannel?.type !== 'group' && directorMode) {
      setDirectorMode(false);
    }
    setComposerError(null);
  }, [activeChannel?.id, activeChannel?.type, directorMode]);

  const rosterMap = useMemo(() => {
    const map = new Map<string, RosterAgent>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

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
  const workspaceCards =
    workspaceId !== null ? (requirementCardsByWorkspace[workspaceId] ?? []) : [];

  const liveStreams = useMemo(() => {
    if (activeChannel === null) {
      return [];
    }
    return Object.values(liveStreamsByRunId).filter(
      (stream) => stream.channelId === activeChannel.id && stream.status === 'running',
    );
  }, [liveStreamsByRunId, activeChannel]);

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
      void selectPlan(awaitingPlan.id).catch((err) => {
        pushNotification(
          'warning',
          '计划详情加载警告',
          err instanceof Error ? err.message : '无法加载计划子任务。',
        );
      });
    }
  }, [awaitingPlan?.id, awaitingPlanDetail, selectPlan, pushNotification]);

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
      if (perm.subtaskId !== null && perm.subtaskId !== undefined && activeSubtaskIds.has(perm.subtaskId)) {
        return true;
      }
      return perm.channelId == null && perm.workspaceId === activeChannel.workspaceId;
    });
  }, [activeChannel, pendingPermissions, awaitingPlanDetail, planDetailsById]);

  const dirtyTreeAlertRef = useRef<HTMLDivElement | null>(null);
  const prevDirtyConflictRef = useRef<boolean>(false);
  const permissionCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const seenPermissionKeysRef = useRef<Set<string>>(new Set());

  const isDirtyTreeConflictActive =
    awaitingPlan !== null && dirtyTreeConflictPlanId === awaitingPlan.id;

  useEffect(() => {
    if (isDirtyTreeConflictActive && !prevDirtyConflictRef.current) {
      const el = dirtyTreeAlertRef.current;
      if (el !== null && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' });
      }
    }
    prevDirtyConflictRef.current = isDirtyTreeConflictActive;
  }, [isDirtyTreeConflictActive, awaitingPlan?.id]);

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

  const mentionCandidates: readonly RosterAgent[] = useMemo(() => {
    if (members.length > 0) {
      const resolved = members
        .map((m) => rosterMap.get(m.rosterAgentId))
        .filter((a): a is RosterAgent => a !== undefined && a.enabled);
      if (resolved.length > 0) {
        return resolved;
      }
    }
    return rosterAgents.filter((a) => a.enabled);
  }, [members, rosterMap, rosterAgents]);

  const trigger = detectAutocompleteTrigger(composerText, cursorPosition);

  const autocompleteItems: Array<
    | { readonly kind: 'mention'; readonly agent: RosterAgent }
    | { readonly kind: 'skill'; readonly skill: Skill }
  > = useMemo(() => {
    if (trigger === null) {
      return [];
    }
    const q = trigger.query.toLowerCase();
    if (trigger.kind === 'mention') {
      return mentionCandidates
        .filter(
          (a) =>
            a.displayName.toLowerCase().includes(q) || a.id.toLowerCase().includes(q),
        )
        .slice(0, 8)
        .map((agent) => ({ kind: 'mention' as const, agent }));
    }
    return skills
      .filter(
        (s) =>
          s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
      )
      .slice(0, 8)
      .map((skill) => ({ kind: 'skill' as const, skill }));
  }, [trigger, mentionCandidates, skills]);

  useEffect(() => {
    setActiveAutocompleteIndex(0);
  }, [trigger?.kind, trigger?.query]);

  function applyAutocomplete(
    item:
      | { readonly kind: 'mention'; readonly agent: RosterAgent }
      | { readonly kind: 'skill'; readonly skill: Skill },
  ): void {
    if (trigger === null) {
      return;
    }
    const replacement =
      item.kind === 'mention' ? `@${item.agent.displayName} ` : `/${item.skill.name} `;
    const nextText =
      composerText.slice(0, trigger.startIndex) +
      replacement +
      composerText.slice(trigger.endIndex);
    const nextCursor = trigger.startIndex + replacement.length;
    setComposerText(nextText);
    setCursorPosition(nextCursor);
    if (item.kind === 'mention' && !mentionedIds.includes(item.agent.id)) {
      setMentionedIds((prev) => [...prev, item.agent.id]);
    }
  }

  async function handleSend(): Promise<void> {
    if (activeChannel === null) {
      return;
    }
    const trimmed = composerText.trim();
    if (trimmed.length === 0) {
      return;
    }
    setComposerError(null);
    try {
      if (directorMode && activeChannel.type === 'group') {
        await sendDirectorInstruction(activeChannel.id, {
          content: trimmed,
          triggerTurnLoop: directorTriggerTurnLoop,
        });
      } else {
        const matchedMentionIds = new Set(mentionedIds);
        for (const agent of mentionCandidates) {
          if (trimmed.includes(`@${agent.displayName}`) || trimmed.includes(`@${agent.id}`)) {
            matchedMentionIds.add(agent.id);
          }
        }
        await sendMessage(activeChannel.id, {
          content: trimmed,
          senderType: 'user',
          ...(matchedMentionIds.size > 0
            ? { mentionedAgentIds: Array.from(matchedMentionIds) }
            : {}),
        });
      }
      setComposerText('');
      setCursorPosition(0);
      setMentionedIds([]);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '发送消息失败。');
    }
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (autocompleteItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveAutocompleteIndex((prev) => (prev + 1) % autocompleteItems.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveAutocompleteIndex(
          (prev) => (prev - 1 + autocompleteItems.length) % autocompleteItems.length,
        );
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const picked = autocompleteItems[activeAutocompleteIndex];
        if (picked !== undefined) {
          applyAutocomplete(picked);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setCursorPosition(0);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  }

  async function handleModeChange(nextMode: RoomMode): Promise<void> {
    if (activeChannel === null || activeChannel.type !== 'group') {
      return;
    }
    try {
      await updateGroupRoom(activeChannel.id, { roomMode: nextMode });
    } catch (err) {
      pushNotification(
        'error',
        '房间模式切换失败',
        err instanceof Error ? err.message : '无法切换房间模式。',
      );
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

  if (activeChannel === null) {
    return (
      <main className={className ? `center-stream ${className}` : 'center-stream'}>
        <header className="stream-header">
          <div className="stream-header-title">
            <strong>统一协作消息流</strong>
          </div>
          <div className="stream-header-actions">
            <Button
              size="sm"
              aria-label={rightPanelOpen ? 'Hide right workbench' : 'Show right workbench'}
              onClick={() => setRightPanelOpen(!rightPanelOpen)}
            >
              {rightPanelOpen ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
              <span>{rightPanelOpen ? '收起工作台' : '展开工作台'}</span>
            </Button>
          </div>
        </header>
        <div className="message-list">
          <EmptyState
            icon={<MessageSquarePlus size={28} />}
            title="选择或创建频道"
            description="从左侧栏选择一个规划频道或群聊房间，即可与本地 CLI 智能体协同工作。"
          />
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

  return (
    <main className={className ? `center-stream ${className}` : 'center-stream'}>
      {/* Channel Header */}
      <header className="stream-header">
        <div className="stream-header-title">
          <strong style={{ fontSize: 15, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            # {activeChannel.title}
          </strong>
          <Badge variant={activeChannel.type === 'planner' ? 'info' : 'purple'}>
            {activeChannel.type === 'planner' ? '规划频道' : `群聊 · ${roomModeLabel(activeChannel.roomMode)}`}
          </Badge>
          {activeChannel.type === 'planner' && activeChannel.plannerAgentId !== null ? (
            <Badge>
              主规划师：{rosterMap.get(activeChannel.plannerAgentId)?.displayName ?? activeChannel.plannerAgentId}
            </Badge>
          ) : null}
          {activeChannel.type === 'group' ? (
            <Badge>{members.length} 位成员</Badge>
          ) : null}
        </div>

        <div className="stream-header-actions">
          {activeChannel.type === 'group' ? (
            <>
              <select
                aria-label="房间模式"
                className="select"
                style={{ width: 'auto', padding: '4px 8px', fontSize: 12 }}
                value={activeChannel.roomMode}
                onChange={(e) => {
                  void handleModeChange(e.target.value as RoomMode);
                }}
              >
                {ROOM_MODES.map((mode) => (
                  <option key={mode} value={mode}>
                    模式：{roomModeLabel(mode)}
                  </option>
                ))}
              </select>
              <Button
                size="sm"
                variant="primary"
                onClick={() => setHandoffModalOpen(true)}
              >
                <GitBranch size={13} />
                <span>提炼需求卡并转交</span>
              </Button>
            </>
          ) : null}

          <Button
            size="sm"
            aria-label={rightPanelOpen ? 'Hide right workbench' : 'Show right workbench'}
            onClick={() => setRightPanelOpen(!rightPanelOpen)}
          >
            {rightPanelOpen ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
            <span>{rightPanelOpen ? '收起工作台' : '展开工作台'}</span>
          </Button>
        </div>
      </header>

      {/* Message Stream */}
      <div className="message-list" aria-label="频道消息列表">
        {messages.map((msg) => {
          const agent =
            msg.senderType === 'agent' && msg.senderAgentId !== null
              ? rosterMap.get(msg.senderAgentId)
              : undefined;
          const parsed = splitThinkingBlocks(msg.content);
          const inspectedFiles = msg.metadata.inspectedFiles ?? [];
          const linkedCard =
            msg.metadata.requirementCardId !== undefined
              ? workspaceCards.find((c) => c.id === msg.metadata.requirementCardId)
              : undefined;

          return (
            <article key={msg.id} className={resolveSenderClass(msg.senderType)}>
              <div className="message-meta">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  {msg.senderType === 'user' ? (
                    <Badge variant="info">[用户]</Badge>
                  ) : msg.senderType === 'director' ? (
                    <Badge variant="purple">[🎬 导演]</Badge>
                  ) : msg.senderType === 'system' ? (
                    <Badge variant="warning">[系统]</Badge>
                  ) : (
                    <>
                      <Badge variant="success">
                        [智能体] {agent ? `${agent.avatar ?? '🤖'} ${agent.displayName}` : msg.senderAgentId ?? '智能体'}
                      </Badge>
                      {msg.metadata.adapterId !== undefined ? (
                        <Badge adapterId={msg.metadata.adapterId}>{msg.metadata.adapterId}</Badge>
                      ) : null}
                      {msg.metadata.model !== undefined ? (
                        <Badge>{msg.metadata.model}</Badge>
                      ) : null}
                    </>
                  )}
                  {linkedCard !== undefined ? (
                    activeChannel.id === linkedCard.sourceGroupRoomId ? (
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
                        来源群聊房间：
                        {channelMap.get(linkedCard.sourceGroupRoomId)?.title ?? linkedCard.title}
                      </Button>
                    )
                  ) : null}
                </div>
                <span className="mono">{msg.createdAt}</span>
              </div>

              {parsed.thinking !== null ? (
                <details className="thinking-fold">
                  <summary style={{ cursor: 'pointer', fontWeight: 500 }}>
                    思考过程
                  </summary>
                  <div style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{parsed.thinking}</div>
                </details>
              ) : null}

              <div className="message-body">
                <MarkdownView content={parsed.body || msg.content} />
              </div>

              {inspectedFiles.length > 0 ? (
                <details className="files-capsule">
                  <summary
                    style={{
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    <FolderSearch size={13} />
                    <span>已查看 {inspectedFiles.length} 个文件</span>
                  </summary>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                    {inspectedFiles.map((filePath) => (
                      <Badge key={filePath} className="mono badge-wrap">
                        <FileText size={11} />
                        {filePath}
                      </Badge>
                    ))}
                  </div>
                </details>
              ) : null}
            </article>
          );
        })}

        {/* Live Streaming Delta Preview */}
        {liveStreams.map((stream) => (
          <article
            key={stream.runId}
            className="message-card"
            aria-label={`实时输出流 ${stream.runId}`}
          >
            <div className="message-meta">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Badge variant="info">生成中...</Badge>
                {stream.adapterId ? <Badge>{stream.adapterId}</Badge> : null}
              </div>
              <span className="mono">{stream.runId}</span>
            </div>

            {stream.thinking.length > 0 ? (
              <details className="thinking-fold">
                <summary style={{ cursor: 'pointer', fontWeight: 500 }}>
                  实时思考中
                </summary>
                <div style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{stream.thinking}</div>
              </details>
            ) : null}

            {stream.text.length > 0 ? (
              <div className="message-body">
                <MarkdownView content={stream.text} />
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                智能体正在生成回复...
              </div>
            )}

            {stream.inspectedFiles.length > 0 ? (
              <div className="files-capsule">
                <FolderSearch size={13} />
                <span>已查看 {stream.inspectedFiles.length} 个文件：</span>
                {stream.inspectedFiles.map((filePath) => (
                  <Badge key={filePath} className="mono badge-wrap">
                    {filePath}
                  </Badge>
                ))}
              </div>
            ) : null}
          </article>
        ))}

        {/* Inline ExecutionPlan Approval Card */}
        {awaitingPlan !== null ? (
          <section
            className="plan-approval-card"
            aria-label={`执行计划审批：${awaitingPlan.title}`}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <strong>执行计划：{awaitingPlan.title}</strong>
                <Badge variant="warning">待批准</Badge>
              </div>
              <Button
                size="sm"
                onClick={() => {
                  void selectPlan(awaitingPlan.id);
                  setRightTab('dag');
                }}
              >
                查看 DAG
              </Button>
            </div>

            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              {awaitingPlan.summary}
            </div>

            {awaitingPlanDetail !== undefined && awaitingPlanDetail.subtasks.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <strong style={{ fontSize: 12 }}>
                  子任务列表（{awaitingPlanDetail.subtasks.length}）
                </strong>
                {awaitingPlanDetail.subtasks.map((st) => (
                  <div
                    key={st.id}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 'var(--radius-md)',
                      border: '1px solid var(--border-subtle)',
                      background: 'var(--bg-surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span style={{ fontWeight: 600 }}>{st.title}</span>
                      <Badge>
                        {st.assigneeRosterId !== null
                          ? rosterMap.get(st.assigneeRosterId)?.displayName ?? st.assigneeRosterId
                          : st.ephemeralSpec?.displayName ?? '临时角色'}
                      </Badge>
                    </div>
                    {st.allowPaths.length > 0 ? (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>允许路径：</span>
                        {st.allowPaths.map((p) => (
                          <Badge key={p} className="mono badge-wrap">
                            {p}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                    {st.verifyCommand ? (
                      <div style={{ fontSize: 11, color: 'var(--text-muted)' }} className="mono">
                        验收命令：{st.verifyCommand}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}

            {dirtyTreeConflictPlanId === awaitingPlan.id ? (
              <div
                ref={dirtyTreeAlertRef}
                role="alert"
                style={{
                  padding: 10,
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid rgba(251, 191, 36, 0.5)',
                  background: 'var(--status-warning-bg)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                  <AlertTriangle size={15} />
                  <span>409 工作区存在未提交改动（DIRTY_WORKING_TREE）</span>
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  请选择从纯净 HEAD 基线（<code>clean_head</code>）创建集成工作树，或将当前未提交改动捕获为隔离的脏工作区快照基线（<code>dirty_snapshot</code>），不会修改你的主工作区。
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button
                    size="sm"
                    loading={mutatingPlan}
                    onClick={() => {
                      void handleApprovePlan(awaitingPlan.id, 'clean_head');
                    }}
                  >
                    使用纯净 HEAD 基线（clean_head）
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={mutatingPlan}
                    onClick={() => {
                      void handleApprovePlan(awaitingPlan.id, 'dirty_snapshot');
                    }}
                  >
                    使用脏工作区快照基线（dirty_snapshot）
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={mutatingPlan}
                    onClick={clearDirtyTreeConflict}
                  >
                    取消
                  </Button>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <Button
                  variant="primary"
                  loading={mutatingPlan}
                  onClick={() => {
                    void handleApprovePlan(awaitingPlan.id);
                  }}
                >
                  批准执行计划
                </Button>
              </div>
            )}
          </section>
        ) : null}

        {/* Inline PermissionRequest Approval Cards */}
        {channelPendingPermissions.map((req) => {
          const isResolving = resolvingPermIds.has(req.requestId);
          const agentLabel =
            req.agentId !== null && req.agentId !== undefined
              ? rosterMap.get(req.agentId)?.displayName ?? req.agentId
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
              className="permission-card"
              aria-label={`权限请求：${req.toolName}`}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <ShieldAlert size={16} style={{ color: 'var(--status-warning)' }} />
                  <strong>需要权限审批：{req.toolName}</strong>
                  <Badge variant="warning">{permissionCategoryLabel(req.category)}</Badge>
                  {req.adapterId ? <Badge adapterId={req.adapterId}>{req.adapterId}</Badge> : null}
                  {agentLabel ? <Badge>{agentLabel}</Badge> : null}
                  {req.subtaskId ? <Badge className="mono">子任务：{req.subtaskId}</Badge> : null}
                </div>
                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {req.requestId}
                </span>
              </div>

              <div style={{ fontSize: 13 }}>{req.description}</div>

              {req.targetPaths && req.targetPaths.length > 0 ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {req.targetPaths.map((p) => (
                    <Badge key={p} className="mono badge-wrap">
                      {p}
                    </Badge>
                  ))}
                </div>
              ) : null}

              {req.command ? (
                <pre
                  style={{
                    margin: 0,
                    padding: '6px 8px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'var(--bg-code)',
                    fontSize: 12,
                  }}
                >
                  <code>{req.command}</code>
                </pre>
              ) : null}

              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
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
      </div>

      {/* GroupRoom Safety Valve Bar */}
      {showSafetyValveBar && activeChannel.type === 'group' ? (
        <div className="safety-valve-bar" role="region" aria-label="自动轮数安全阀">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Badge variant={activeChannel.isPausedForUser ? 'warning' : 'info'}>
              {activeChannel.isPausedForUser
                ? activeChannel.autoTurnsRemaining <= 0
                  ? '已达自动轮数上限，等待你介入'
                  : '运行已暂停，等待你介入'
                : '自动轮数安全阀'}
            </Badge>
            <span>
              剩余自动轮数：{activeChannel.autoTurnsRemaining} / {activeChannel.maxAutoTurns}
            </span>
            {routingStatus?.pausedForUser?.reason ? (
              <span style={{ color: 'var(--text-secondary)' }}>
                — {routingStatus.pausedForUser.reason}
              </span>
            ) : null}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, whiteSpace: 'nowrap' }}>
            <input
              aria-label="继续运行的轮数"
              type="number"
              min={1}
              max={50}
              className="input"
              style={{ width: 64, padding: '3px 6px' }}
              value={continueTurnsInput}
              onChange={(e) => setContinueTurnsInput(Math.min(50, Math.max(1, Number(e.target.value) || 5)))}
            />
            <Button
              size="sm"
              variant="primary"
              style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
              onClick={() => {
                void continueGroupRoom(activeChannel.id, { turns: continueTurnsInput });
              }}
            >
              <Play size={12} />
              <span>继续运行 {continueTurnsInput} 轮</span>
            </Button>
            {!activeChannel.isPausedForUser ? (
              <Button
                size="sm"
                style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                onClick={() => {
                  void pauseGroupRoom(activeChannel.id);
                }}
              >
                <Pause size={12} />
                <span>暂停</span>
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Composer */}
      <div className="composer-box">
        {autocompleteItems.length > 0 && trigger !== null ? (
          <div
            className="mention-popover"
            role="listbox"
            aria-label={trigger.kind === 'mention' ? '提及智能体' : '插入技能'}
          >
            {autocompleteItems.map((item, index) => {
              const isActive = index === activeAutocompleteIndex;
              if (item.kind === 'mention') {
                return (
                  <button
                    key={item.agent.id}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={`mention-item${isActive ? ' active' : ''}`}
                    onClick={() => applyAutocomplete(item)}
                  >
                    <span>
                      {item.agent.avatar ?? '🤖'} @{item.agent.displayName}
                    </span>
                    <Badge adapterId={item.agent.adapterId}>{item.agent.adapterId}</Badge>
                  </button>
                );
              }
              return (
                <button
                  key={item.skill.id}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  className={`mention-item${isActive ? ' active' : ''}`}
                  onClick={() => applyAutocomplete(item)}
                >
                  <span className="mono">/{item.skill.name}</span>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {item.skill.description}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}

        {composerError !== null ? (
          <div role="alert" className="form-error">
            {composerError}
          </div>
        ) : null}

        {activeChannel.type === 'group' ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Button
                size="sm"
                variant={directorMode ? 'primary' : 'default'}
                aria-pressed={directorMode}
                onClick={() => setDirectorMode((prev) => !prev)}
              >
                <Clapperboard size={13} />
                <span>🎬 导演指令</span>
              </Button>
              {directorMode ? (
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={directorTriggerTurnLoop}
                    onChange={(e) => setDirectorTriggerTurnLoop(e.target.checked)}
                  />
                  <span>发送后立即触发多轮讨论</span>
                </label>
              ) : null}
            </div>
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              输入 <code>@</code> 提及角色，输入 <code>/</code> 调用技能
            </span>
          </div>
        ) : null}

        <div className="composer-row">
          <textarea
            aria-label="消息输入框"
            className="textarea"
            style={{
              minHeight: 54,
              borderColor: directorMode ? 'var(--status-purple)' : undefined,
            }}
            placeholder={
              directorMode
                ? '🎬 输入给房间的场外导演指令...'
                : activeChannel.type === 'group'
                  ? '向房间发送消息（@ 提及角色、/ 调用技能，或切换 🎬 导演指令）...'
                  : '向规划师发送需求说明或反馈...'
            }
            value={composerText}
            onChange={(e) => {
              setComposerText(e.target.value);
              setCursorPosition(e.target.selectionStart ?? e.target.value.length);
            }}
            onClick={(e) => {
              const target = e.currentTarget;
              setCursorPosition(target.selectionStart ?? target.value.length);
            }}
            onKeyDown={handleComposerKeyDown}
          />
          <Button
            variant="primary"
            loading={sendingMessage}
            disabled={composerText.trim().length === 0}
            onClick={() => {
              void handleSend();
            }}
          >
            <Send size={14} />
            <span>{directorMode ? '发送指令' : '发送'}</span>
          </Button>
        </div>
      </div>

      <HandoffModal
        open={handoffModalOpen}
        onClose={() => setHandoffModalOpen(false)}
        workspaceId={workspaceId}
        sourceRoomId={activeChannel.type === 'group' ? activeChannel.id : null}
      />
    </main>
  );
}
