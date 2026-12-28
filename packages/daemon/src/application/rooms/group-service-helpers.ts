import {
  type Channel,
  EntityIdSchema,
  type GroupRoom,
  type Message,
  type PlannerChannel,
  type ReasoningEffort,
  type RosterAgent,
  type Workspace,
} from '@agent-delegate/contracts';
import type { DriverRunService } from '../runs/index.js';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type {
  ChannelMembersRepositoryPort as ChannelMembersRepository,
  ChannelsRepositoryPort as ChannelsRepository,
} from '../../ports/repositories.js';
import type {
  MessagesRepositoryPort as MessagesRepository,
  RoomAgentSessionsRepositoryPort as RoomAgentSessionsRepository,
} from '../../ports/repositories.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { GroupParticipant } from '../../domain/room/room-turn-prompt.js';
import { processLiveSecrets } from '../../ports/live-secret-registry.js';
import { truncateToolOutputForPreview } from '../plans/tool-output-normalizer.js';
import type { WorktreeManagerPort as WorktreeManager } from '../../ports/worktree.js';
import type { WorktreeSnapshotServicePort as WorktreeSnapshotService } from '../../ports/worktree.js';
import { maybeAutoGenerateChannelTitle } from '../workspaces/auto-title.js';
import type { ChannelAttachmentService } from '../workspaces/channel-attachment-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { DeltaEnvelopeRunner } from './delta-envelope.js';
import type { GroupRouter } from './group-router.js';

export const RECENT_ROUTING_MESSAGES_LIMIT = 30;
const LIST_TIMELINE_OUTPUT_PREVIEW_MAX_BYTES = 1_024;

export interface ChannelLoopState {
  generation: number;
  runningPromise: Promise<void> | null;
  abortController: AbortController | null;
  activeRunId: string | null;
}

export interface TurnLoopTriggerContext {
  readonly mentionedEveryone: boolean;
  readonly mentionedAgentIds: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
}

export interface GroupServiceContext {
  readonly withTransaction: <T>(fn: () => T) => T;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly channelMembersRepo: ChannelMembersRepository;
  readonly messagesRepo: MessagesRepository;
  readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository | undefined;
  readonly driverRunService: DriverRunService;
  readonly envelopeRunner: DeltaEnvelopeRunner;
  readonly router: GroupRouter;
  readonly worktreeManager: WorktreeManager | undefined;
  readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  readonly channelAttachments:
    Pick<ChannelAttachmentService, 'resolveAttachments' | 'deleteChannelAttachments'> | undefined;
  readonly onEnsureDirectChannelWorktree: ((channel: PlannerChannel) => Promise<void>) | undefined;
  readonly isStoreOpen: () => boolean;
  readonly idGenerator: () => string;
  readonly now: () => string;
  readonly onBeforeDeletePlannerChannel: ((channel: PlannerChannel) => Promise<void>) | undefined;
  readonly onBeforeDeleteChannel: ((channel: Channel) => Promise<void> | void) | undefined;
  readonly resolveAgentAvailability:
    ((agent: RosterAgent) => { readonly available: boolean; readonly reason?: string }) | undefined;
  readonly channelLoops: Map<string, ChannelLoopState>;
  readonly isDisposed: () => boolean;
  readonly safePublish: (input: Parameters<EventBus['publish']>[0]) => void;
}

export function trimMessageTimelineOutputForList(msg: Message): Message {
  const timeline = msg.metadata.timeline;
  if (timeline === undefined || timeline.length === 0) {
    return msg;
  }
  let changed = false;
  const secrets = processLiveSecrets.list();
  const trimmedTimeline = timeline.map((item) => {
    if (item.kind !== 'tool_call' || item.outputPreview === undefined) {
      return item;
    }
    if (Buffer.byteLength(item.outputPreview, 'utf8') <= LIST_TIMELINE_OUTPUT_PREVIEW_MAX_BYTES) {
      return item;
    }
    changed = true;
    const res = truncateToolOutputForPreview(item.outputPreview, {
      secrets,
      maxBytes: LIST_TIMELINE_OUTPUT_PREVIEW_MAX_BYTES,
    });
    return {
      ...item,
      outputPreview: res.text,
      outputTruncated: true,
    };
  });
  if (!changed) {
    return msg;
  }
  return {
    ...msg,
    metadata: {
      ...msg.metadata,
      timeline: trimmedTimeline,
    },
  };
}

export function parseGroupEntityId(rawId: string, label: string): string {
  const parsed = EntityIdSchema.safeParse(rawId);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_ID', `Invalid ${label} id "${String(rawId)}".`, {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

export function requireGroupWorkspace(ctx: GroupServiceContext, workspaceId: string): Workspace {
  const validId = parseGroupEntityId(workspaceId, 'workspace');
  const ws = ctx.workspacesRepo.findById(validId);
  if (ws === null) {
    throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${validId}" not found.`);
  }
  return ws;
}

export function requireGroupChannel(ctx: GroupServiceContext, channelId: string): Channel {
  const validId = parseGroupEntityId(channelId, 'channel');
  const channel = ctx.channelsRepo.findById(validId);
  if (channel === null) {
    throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${validId}" not found.`);
  }
  return channel;
}

export function requireGroupRoomRecord(ctx: GroupServiceContext, channelId: string): GroupRoom {
  const channel = requireGroupChannel(ctx, channelId);
  if (channel.type !== 'group') {
    throw new DaemonServiceError(
      400,
      'INVALID_CHANNEL_TYPE',
      `Channel "${channel.id}" is type "${channel.type}"; expected "group".`,
    );
  }
  return channel;
}

export function requireEnabledGroupRosterAgent(
  ctx: GroupServiceContext,
  rosterAgentId: string,
): RosterAgent {
  const validId = parseGroupEntityId(rosterAgentId, 'roster agent');
  const agent = ctx.rosterAgentsRepo.findById(validId);
  if (agent === null) {
    throw new DaemonServiceError(
      404,
      'ROSTER_AGENT_NOT_FOUND',
      `RosterAgent "${validId}" not found.`,
    );
  }
  if (!agent.enabled) {
    throw new DaemonServiceError(
      400,
      'ROSTER_AGENT_DISABLED',
      `RosterAgent "${agent.id}" is disabled.`,
    );
  }
  return agent;
}

export function loadEnabledGroupParticipants(
  ctx: GroupServiceContext,
  channelId: string,
): GroupParticipant[] {
  const rows = ctx.channelMembersRepo.listByChannel(channelId);
  const participants: GroupParticipant[] = [];
  for (const row of rows) {
    const agent = ctx.rosterAgentsRepo.findById(row.rosterAgentId);
    if (agent !== null && agent.enabled) {
      participants.push({
        agent,
        roleInRoom: row.roleInRoom,
      });
    }
  }
  return participants;
}

export function resolveGroupMemberAvailability(
  ctx: GroupServiceContext,
  agent: RosterAgent,
): { readonly available: boolean; readonly reason: string | null } {
  if (!agent.enabled) {
    return { available: false, reason: 'disabled' };
  }
  let resolved: { readonly available: boolean; readonly reason?: string } | undefined;
  try {
    resolved = ctx.resolveAgentAvailability?.(agent);
  } catch {
    return { available: true, reason: null };
  }
  if (resolved !== undefined && !resolved.available) {
    return { available: false, reason: resolved.reason ?? 'unavailable' };
  }
  return { available: true, reason: null };
}

export function availabilityReasonText(reason: string | null): string {
  switch (reason) {
    case 'disabled':
      return '已停用';
    case 'not_installed':
      return '未安装';
    case 'unauthenticated':
      return '未登录';
    case 'auth_unknown':
      return '登录状态待验证';
    case 'quota_blocked':
      return '额度耗尽';
    case 'probe_error':
      return '引擎探测失败';
    case 'missing':
      return '角色不存在';
    default:
      return '当前不可用';
  }
}

export function loadGroupChannelMemberEntries(
  ctx: GroupServiceContext,
  channelId: string,
): Array<{ readonly agent: RosterAgent | null; readonly roleInRoom: string | null }> {
  return ctx.channelMembersRepo.listByChannel(channelId).map((row) => ({
    agent: ctx.rosterAgentsRepo.findById(row.rosterAgentId),
    roleInRoom: row.roleInRoom,
  }));
}

export function publishGroupSystemNotice(
  ctx: GroupServiceContext,
  room: GroupRoom,
  content: string,
): void {
  try {
    const notice = ctx.messagesRepo.create({
      channelId: room.id,
      senderType: 'system',
      senderAgentId: null,
      content,
      metadata: {},
      createdAt: ctx.now(),
    });
    ctx.safePublish({
      event_type: 'message.created',
      workspace_id: room.workspaceId,
      channel_id: room.id,
      created_at: notice.createdAt,
      payload: { message: notice },
    });
  } catch {
    // Best-effort governance notice persistence.
  }
}

export function maybeAutoTitleGroupOrChannel(
  ctx: GroupServiceContext,
  channelId: string,
  options?: { readonly requireAgentReply?: boolean },
): void {
  try {
    const current = ctx.channelsRepo.findById(channelId);
    const workspaceName =
      current !== null ? (ctx.workspacesRepo.findById(current.workspaceId)?.name ?? null) : null;
    maybeAutoGenerateChannelTitle({
      channelsRepo: ctx.channelsRepo,
      messagesRepo: ctx.messagesRepo,
      channelId,
      now: ctx.now,
      ...(options?.requireAgentReply !== undefined
        ? { requireAgentReply: options.requireAgentReply }
        : {}),
      workspaceName,
      publish: (channel) => {
        ctx.safePublish({
          event_type: 'channel.updated',
          workspace_id: channel.workspaceId,
          channel_id: channel.id,
          created_at: channel.updatedAt,
          payload: { channel },
        });
      },
    });
  } catch {
    // Auto-title is best-effort and must never fail a completed turn.
  }
}

export function buildGroupAgentNamesMap(
  ctx: GroupServiceContext,
  participants: readonly GroupParticipant[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const agent of ctx.rosterAgentsRepo.list()) {
    map.set(agent.id, agent.displayName);
  }
  for (const p of participants) {
    map.set(p.agent.id, p.agent.displayName);
  }
  return map;
}
