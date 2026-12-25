import { randomUUID } from 'node:crypto';
import {
  AddChannelMemberRequestSchema,
  type AdapterId,
  type Channel,
  type ChannelMember,
  CreateChannelRequestSchema,
  DEFAULT_CHANNEL_ISOLATION_MODE,
  EntityIdSchema,
  GROUP_ROUTE_EVERYONE,
  IMAGE_ONLY_FALLBACK_CONTENT,
  type GroupRoom,
  type GroupRoutingReasonCode,
  type GroupRoomDetailResponse,
  ListChannelMessagesQuerySchema,
  ListChannelsQuerySchema,
  MAX_CHANNEL_MESSAGES_LIMIT,
  type Message,
  type MessageAttachment,
  type MessageMetadata,
  type PlannerChannel,
  PostChannelMessageRequestSchema,
  type PostChannelMessageResponse,
  type ReasoningEffort,
  type RemoveChannelMemberResponse,
  type RosterAgent,
  supportsPlannerMcp,
  UpdateChannelMemberRequestSchema,
  UpdateGroupRoomRequestSchema,
  UpdatePlannerChannelRequestSchema,
  type Workspace,
} from '@agent-delegate/contracts';
import type { EventBus } from '../bus/event-bus.js';
import type {
  ChannelMembersRepository,
  ChannelsRepository,
  MessagesRepository,
  RoomAgentSessionsRepository,
} from '../db/repositories/channels.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import { processLiveSecrets } from '../drivers/_shared/live-secret-registry.js';
import { truncateToolOutputForPreview } from '../planner/tool-output-normalizer.js';
import type { WorktreeManager } from '../planner/worktree-manager.js';
import {
  DEFAULT_WORKTREE_MAX_SLOTS,
  type WorktreeSnapshotService,
} from '../planner/worktree-snapshot-service.js';
import { type DriverRunService, DriverRunServiceError } from '../application/runs/index.js';
import {
  DaemonServiceError,
  isSqliteForeignKeyError,
  isSqliteUniqueError,
} from '../services/service-errors.js';
import {
  maybeAutoGenerateChannelTitle,
  reconcileWorkspacePlaceholderTitles,
  resolveUniquePlaceholderTitle,
} from '../services/auto-title.js';
import type { ChannelAttachmentService } from '../services/channel-attachment-service.js';
import { parseAgentMentions, parseEveryoneMention } from '@agent-delegate/contracts';
import { buildAllGroupSessionIds, buildGroupSessionId, type GroupParticipant, parseSkillMentions } from '../domain/room/room-turn-prompt.js';
import type { DeltaEnvelopeRunner } from './delta-envelope.js';
import type { GroupRouter } from './group-router.js';

export const MAX_GROUP_RELAY_HOPS = 3;

export interface GroupServiceOptions {
  readonly withTransaction?: <T>(fn: () => T) => T;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly channelMembersRepo: ChannelMembersRepository;
  readonly messagesRepo: MessagesRepository;
  readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo?: SkillsIndexRepository;
  readonly eventBus: EventBus;
  readonly driverRunService: DriverRunService;
  readonly envelopeRunner: DeltaEnvelopeRunner;
  readonly router: GroupRouter;
  readonly worktreeManager?: WorktreeManager;
  readonly worktreeSnapshotService?: WorktreeSnapshotService;
  readonly channelAttachments?: Pick<
    ChannelAttachmentService,
    'resolveAttachments' | 'deleteChannelAttachments'
  >;
  readonly onEnsureDirectChannelWorktree?: (channel: PlannerChannel) => Promise<void>;
  readonly isStoreOpen?: () => boolean;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
  readonly isPlannerCompatibleAdapter?: (adapterId: AdapterId) => boolean;
  readonly onPlannerMessage?: (input: {
    readonly channel: PlannerChannel;
    readonly message: Message;
    readonly triggerTurnLoop: boolean;
    readonly roleId?: string | null;
    readonly mentionedAgentIds?: readonly string[];
    readonly modelOverride?: string | null;
    readonly effortOverride?: ReasoningEffort | null;
    readonly immediate?: boolean;
  }) => Promise<boolean> | boolean;
  readonly hasActiveRoutingGroup?: (workspaceId: string) => boolean;
  readonly onBeforeDeletePlannerChannel?: (channel: PlannerChannel) => Promise<void>;
  readonly onBeforeDeleteChannel?: (channel: Channel) => Promise<void> | void;
  readonly onChannelTurnIdle?: (channelId: string) => Promise<unknown> | void;
  readonly resolveAgentAvailability?: (agent: RosterAgent) => {
    readonly available: boolean;
    readonly reason?: string;
  };
}

export interface PostChannelMessageInternalOptions {
  readonly roleId?: string | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly immediate?: boolean;
  readonly metadata?: Partial<MessageMetadata>;
}

export interface AbortChannelTurnResult {
  readonly channel: GroupRoom;
  readonly abortedRunIds: string[];
}

interface ChannelLoopState {
  generation: number;
  runningPromise: Promise<void> | null;
  abortController: AbortController | null;
  activeRunId: string | null;
}

interface TurnLoopTriggerContext {
  readonly mentionedEveryone: boolean;
  readonly mentionedAgentIds: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
}

const RECENT_ROUTING_MESSAGES_LIMIT = 30;
const LIST_TIMELINE_OUTPUT_PREVIEW_MAX_BYTES = 1_024;

function trimMessageTimelineOutputForList(msg: Message): Message {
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

/**
 * Coordinates Channel & Member CRUD, OpenMaus Group Chat routing (`@` direct mentions,
 * `@所有人`/`@everyone` broadcast, `Auto` single-turn router with deterministic Lead fallback,
 * `defaultResponderMode: 'member'`, and finite 3-hop `@mention` teammate relay), and clean
 * shutdown draining.
 */
export class GroupService {
  private readonly withTransaction: <T>(fn: () => T) => T;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly channelsRepo: ChannelsRepository;
  private readonly channelMembersRepo: ChannelMembersRepository;
  private readonly messagesRepo: MessagesRepository;
  private readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  private readonly rosterAgentsRepo: RosterAgentsRepository;
  private readonly skillsIndexRepo: SkillsIndexRepository | undefined;
  private readonly eventBus: EventBus;
  private readonly driverRunService: DriverRunService;
  private readonly envelopeRunner: DeltaEnvelopeRunner;
  private readonly router: GroupRouter;
  private readonly worktreeManager: WorktreeManager | undefined;
  private readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  private readonly channelAttachments:
    | Pick<ChannelAttachmentService, 'resolveAttachments' | 'deleteChannelAttachments'>
    | undefined;
  private readonly onEnsureDirectChannelWorktree:
    | ((channel: PlannerChannel) => Promise<void>)
    | undefined;
  private readonly isStoreOpen: () => boolean;
  private readonly idGenerator: () => string;
  private readonly now: () => string;
  private readonly onPlannerMessage: GroupServiceOptions['onPlannerMessage'];
  private readonly hasActiveRoutingGroup: GroupServiceOptions['hasActiveRoutingGroup'];
  private readonly onBeforeDeletePlannerChannel: GroupServiceOptions['onBeforeDeletePlannerChannel'];
  private readonly onBeforeDeleteChannel: GroupServiceOptions['onBeforeDeleteChannel'];
  private readonly onChannelTurnIdle: GroupServiceOptions['onChannelTurnIdle'];
  private readonly resolveAgentAvailability: GroupServiceOptions['resolveAgentAvailability'];

  private readonly channelLoops = new Map<string, ChannelLoopState>();
  private disposed = false;

  constructor(options: GroupServiceOptions) {
    this.withTransaction = options.withTransaction ?? ((fn) => fn());
    this.workspacesRepo = options.workspacesRepo;
    this.channelsRepo = options.channelsRepo;
    this.channelMembersRepo = options.channelMembersRepo;
    this.messagesRepo = options.messagesRepo;
    this.roomAgentSessionsRepo = options.roomAgentSessionsRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.skillsIndexRepo = options.skillsIndexRepo;
    this.eventBus = options.eventBus;
    this.driverRunService = options.driverRunService;
    this.envelopeRunner = options.envelopeRunner;
    this.router = options.router;
    this.worktreeManager = options.worktreeManager;
    this.worktreeSnapshotService = options.worktreeSnapshotService;
    this.channelAttachments = options.channelAttachments;
    this.onEnsureDirectChannelWorktree = options.onEnsureDirectChannelWorktree;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.idGenerator = options.idGenerator ?? (() => `ch_${randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
    // Kept accepted on options for caller compatibility; unused since non-MCP direct execution.
    void (options.isPlannerCompatibleAdapter ?? supportsPlannerMcp);
    this.onPlannerMessage = options.onPlannerMessage;
    this.hasActiveRoutingGroup = options.hasActiveRoutingGroup;
    this.onBeforeDeletePlannerChannel = options.onBeforeDeletePlannerChannel;
    this.onBeforeDeleteChannel = options.onBeforeDeleteChannel;
    this.onChannelTurnIdle = options.onChannelTurnIdle;
    this.resolveAgentAvailability = options.resolveAgentAvailability;
  }

  private parseEntityId(rawId: string, label: string): string {
    const parsed = EntityIdSchema.safeParse(rawId);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid ${label} id "${String(rawId)}".`, {
        details: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  private requireWorkspace(workspaceId: string): Workspace {
    const validId = this.parseEntityId(workspaceId, 'workspace');
    const ws = this.workspacesRepo.findById(validId);
    if (ws === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${validId}" not found.`);
    }
    return ws;
  }

  private requireChannel(channelId: string): Channel {
    const validId = this.parseEntityId(channelId, 'channel');
    const channel = this.channelsRepo.findById(validId);
    if (channel === null) {
      throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${validId}" not found.`);
    }
    return channel;
  }

  private requireGroupRoom(channelId: string): GroupRoom {
    const channel = this.requireChannel(channelId);
    if (channel.type !== 'group') {
      throw new DaemonServiceError(
        400,
        'INVALID_CHANNEL_TYPE',
        `Channel "${channel.id}" is type "${channel.type}"; expected "group".`,
      );
    }
    return channel;
  }

  private requireEnabledRosterAgent(rosterAgentId: string): RosterAgent {
    const validId = this.parseEntityId(rosterAgentId, 'roster agent');
    const agent = this.rosterAgentsRepo.findById(validId);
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

  private loadEnabledParticipants(channelId: string): GroupParticipant[] {
    const rows = this.channelMembersRepo.listByChannel(channelId);
    const participants: GroupParticipant[] = [];
    for (const row of rows) {
      const agent = this.rosterAgentsRepo.findById(row.rosterAgentId);
      if (agent !== null && agent.enabled) {
        participants.push({
          agent,
          roleInRoom: row.roleInRoom,
        });
      }
    }
    return participants;
  }

  private resolveMemberAvailability(agent: RosterAgent): {
    readonly available: boolean;
    readonly reason: string | null;
  } {
    if (!agent.enabled) {
      return { available: false, reason: 'disabled' };
    }
    let resolved: { readonly available: boolean; readonly reason?: string } | undefined;
    try {
      resolved = this.resolveAgentAvailability?.(agent);
    } catch {
      // A misbehaving availability probe must never drop the user's message or silence members.
      return { available: true, reason: null };
    }
    if (resolved !== undefined && !resolved.available) {
      return { available: false, reason: resolved.reason ?? 'unavailable' };
    }
    return { available: true, reason: null };
  }

  private availabilityReasonText(reason: string | null): string {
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

  private loadChannelMemberEntries(channelId: string): Array<{
    readonly agent: RosterAgent | null;
    readonly roleInRoom: string | null;
  }> {
    return this.channelMembersRepo.listByChannel(channelId).map((row) => ({
      agent: this.rosterAgentsRepo.findById(row.rosterAgentId),
      roleInRoom: row.roleInRoom,
    }));
  }

  private publishSystemNotice(room: GroupRoom, content: string): void {
    try {
      const notice = this.messagesRepo.create({
        channelId: room.id,
        senderType: 'system',
        senderAgentId: null,
        content,
        metadata: {},
        createdAt: this.now(),
      });
      this.safePublish({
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

  private maybeAutoTitleChannel(
    channelId: string,
    options?: { readonly requireAgentReply?: boolean },
  ): void {
    try {
      const current = this.channelsRepo.findById(channelId);
      const workspaceName =
        current !== null ? (this.workspacesRepo.findById(current.workspaceId)?.name ?? null) : null;
      maybeAutoGenerateChannelTitle({
        channelsRepo: this.channelsRepo,
        messagesRepo: this.messagesRepo,
        channelId,
        now: this.now,
        ...(options?.requireAgentReply !== undefined
          ? { requireAgentReply: options.requireAgentReply }
          : {}),
        workspaceName,
        publish: (channel) => {
          this.safePublish({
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

  private maybeAutoTitleGroupChannel(channelId: string): void {
    this.maybeAutoTitleChannel(channelId, { requireAgentReply: true });
  }

  private buildAgentNamesMap(participants: readonly GroupParticipant[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const agent of this.rosterAgentsRepo.list()) {
      map.set(agent.id, agent.displayName);
    }
    for (const p of participants) {
      map.set(p.agent.id, p.agent.displayName);
    }
    return map;
  }

  private getOrCreateLoopState(channelId: string): ChannelLoopState {
    let state = this.channelLoops.get(channelId);
    if (state === undefined) {
      state = {
        generation: 0,
        runningPromise: null,
        abortController: null,
        activeRunId: null,
      };
      this.channelLoops.set(channelId, state);
    }
    return state;
  }

  private safePublish(input: Parameters<EventBus['publish']>[0]): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }
    try {
      this.eventBus.publish(input);
    } catch {
      // EventBus/SQLite store may close concurrently during shutdown.
    }
  }

  listChannels(workspaceId: string, rawQuery?: unknown): Channel[] {
    const ws = this.requireWorkspace(workspaceId);
    let typeFilter: Channel['type'] | undefined;
    if (rawQuery !== undefined) {
      const parsed = ListChannelsQuerySchema.safeParse(rawQuery);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list channels query.', {
          details: parsed.error.issues,
        });
      }
      typeFilter = parsed.data.type;
    }
    const allChannels = this.channelsRepo.listByWorkspace(ws.id);
    const reconciled = reconcileWorkspacePlaceholderTitles({
      channels: allChannels,
      workspaceName: ws.name,
      channelsRepo: this.channelsRepo,
      messagesRepo: this.messagesRepo,
      now: this.now,
      publish: (channel) => {
        this.safePublish({
          event_type: 'channel.updated',
          workspace_id: channel.workspaceId,
          channel_id: channel.id,
          created_at: channel.updatedAt,
          payload: { channel },
        });
      },
    });
    return typeFilter !== undefined
      ? reconciled.filter((ch) => ch.type === typeFilter)
      : reconciled;
  }

  getChannelDetail(channelId: string): GroupRoomDetailResponse {
    const channel = this.requireChannel(channelId);
    if (channel.type === 'planner') {
      return { channel, members: [], sessions: [] };
    }
    const members = this.channelMembersRepo.listByChannel(channel.id);
    const sessions = this.roomAgentSessionsRepo.listByChannel(channel.id);
    return { channel, members, sessions };
  }

  createChannel(workspaceId: string, rawInput: unknown): Channel {
    const ws = this.requireWorkspace(workspaceId);
    const parsed = CreateChannelRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create channel request.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const now = this.now();
    const id = EntityIdSchema.parse(this.idGenerator());
    const existingTitles = this.channelsRepo.listByWorkspace(ws.id).map((ch) => ch.title);
    const resolvedTitle = resolveUniquePlaceholderTitle(input.title, existingTitles, ws.name);

    if (input.type === 'planner') {
      if (input.plannerAgentId !== undefined && input.plannerAgentId !== null) {
        this.requireEnabledRosterAgent(input.plannerAgentId);
      }
      if (input.defaultRoleId !== undefined && input.defaultRoleId !== null) {
        this.requireEnabledRosterAgent(input.defaultRoleId);
      }
      const channel = this.channelsRepo.create({
        id,
        workspaceId: ws.id,
        type: 'planner',
        title: resolvedTitle,
        plannerAgentId: input.plannerAgentId ?? null,
        activePlanId: null,
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        isolationMode: input.isolationMode ?? DEFAULT_CHANNEL_ISOLATION_MODE,
        ...(input.defaultRoleId !== undefined ? { defaultRoleId: input.defaultRoleId } : {}),
        ...(input.sessionAdapterOverride !== undefined
          ? { sessionAdapterOverride: input.sessionAdapterOverride }
          : {}),
        ...(input.sessionModelOverride !== undefined
          ? { sessionModelOverride: input.sessionModelOverride }
          : {}),
        ...(input.sessionEffortOverride !== undefined
          ? { sessionEffortOverride: input.sessionEffortOverride }
          : {}),
        ...(input.autoApprovePlans !== undefined ? { autoApprovePlans: input.autoApprovePlans } : {}),
        createdAt: now,
        updatedAt: now,
      }) as PlannerChannel;

      this.safePublish({
        event_type: 'channel.created',
        workspace_id: channel.workspaceId,
        channel_id: channel.id,
        created_at: channel.createdAt,
        payload: { channel },
      });
      return channel;
    }

    if (input.defaultRoleId !== undefined && input.defaultRoleId !== null) {
      this.requireEnabledRosterAgent(input.defaultRoleId);
    }

    const initialMembers = input.members ?? [];
    const seenAgentIds = new Set<string>();
    const validatedMembers: Array<{
      readonly rosterAgentId: string;
      readonly roleInRoom: string | null;
    }> = [];
    for (const memberInput of initialMembers) {
      const agent = this.requireEnabledRosterAgent(memberInput.rosterAgentId);
      if (seenAgentIds.has(agent.id)) {
        throw new DaemonServiceError(
          409,
          'MEMBER_ALREADY_EXISTS',
          `RosterAgent "${agent.id}" is duplicated in initial members.`,
        );
      }
      seenAgentIds.add(agent.id);
      validatedMembers.push({
        rosterAgentId: agent.id,
        roleInRoom: memberInput.roleInRoom ?? null,
      });
    }

    const defaultResponderMode = input.defaultResponderMode ?? 'auto';
    const defaultResponderMemberId =
      defaultResponderMode === 'member' ? (input.defaultResponderMemberId ?? null) : null;

    if (defaultResponderMode === 'member') {
      if (defaultResponderMemberId === null) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          'defaultResponderMemberId is required when defaultResponderMode is "member".',
        );
      }
      if (!seenAgentIds.has(defaultResponderMemberId)) {
        throw new DaemonServiceError(
          400,
          'INVALID_DEFAULT_RESPONDER',
          `defaultResponderMemberId "${defaultResponderMemberId}" must be a member of the group.`,
        );
      }
    }

    const parsedBaseMs = Date.parse(now);
    const baseMs = Number.isFinite(parsedBaseMs) ? parsedBaseMs : Date.now();

    const { channel, createdMembers } = this.withTransaction(() => {
      const createdChannel = this.channelsRepo.create({
        id,
        workspaceId: ws.id,
        type: 'group',
        title: resolvedTitle,
        defaultResponderMode,
        defaultResponderMemberId,
        // M5 ④（07 §7）：可选；不传则沿用 DB 默认 consensus。
        ...(input.roomMode !== undefined ? { roomMode: input.roomMode } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        isolationMode: input.isolationMode ?? DEFAULT_CHANNEL_ISOLATION_MODE,
        ...(input.defaultRoleId !== undefined ? { defaultRoleId: input.defaultRoleId } : {}),
        ...(input.sessionAdapterOverride !== undefined
          ? { sessionAdapterOverride: input.sessionAdapterOverride }
          : {}),
        ...(input.sessionModelOverride !== undefined
          ? { sessionModelOverride: input.sessionModelOverride }
          : {}),
        ...(input.sessionEffortOverride !== undefined
          ? { sessionEffortOverride: input.sessionEffortOverride }
          : {}),
        ...(input.autoApprovePlans !== undefined ? { autoApprovePlans: input.autoApprovePlans } : {}),
        createdAt: now,
        updatedAt: now,
      }) as GroupRoom;

      const addedMembers: ChannelMember[] = [];
      for (let idx = 0; idx < validatedMembers.length; idx += 1) {
        const m = validatedMembers[idx]!;
        addedMembers.push(
          this.channelMembersRepo.add({
            channelId: createdChannel.id,
            rosterAgentId: m.rosterAgentId,
            roleInRoom: m.roleInRoom,
            // Strictly increasing addedAt preserves deterministic Lead order (`members[0]`).
            addedAt: new Date(baseMs + idx).toISOString(),
          }),
        );
      }
      return { channel: createdChannel, createdMembers: addedMembers };
    });

    this.safePublish({
      event_type: 'channel.created',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      created_at: channel.createdAt,
      payload: { channel },
    });

    for (const member of createdMembers) {
      this.safePublish({
        event_type: 'channel.member_added',
        workspace_id: channel.workspaceId,
        channel_id: channel.id,
        created_at: member.addedAt,
        payload: { member },
      });
    }

    return channel;
  }

  async ensureDirectChannelWorktreeForChannel(channel: Channel): Promise<void> {
    if (channel.type !== 'planner' || channel.isolationMode !== 'worktree') {
      return;
    }
    const ws = this.workspacesRepo.findById(channel.workspaceId);
    if (ws === null || ws.kind !== 'git' || ws.repoPath === null) {
      return;
    }
    if (this.onEnsureDirectChannelWorktree !== undefined) {
      await this.onEnsureDirectChannelWorktree(channel);
      return;
    }
    if (this.worktreeManager === undefined) {
      return;
    }
    const wt = await this.worktreeManager.ensureDirectChannelWorktree({
      workspaceId: ws.id,
      workspace: ws,
      channelId: channel.id,
      worktreeInclude: ws.worktreeInclude,
    });
    if (this.worktreeSnapshotService !== undefined) {
      const snap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: channel.id,
        worktreePath: wt.worktreePath,
        baseCommit: wt.baseCommit,
        headCommit: wt.baseCommit,
        branchName: `refs/delegate/channels/${channel.id}`,
        state: 'active',
      });
      if (wt.created) {
        await this.worktreeSnapshotService.enforceRollingRetentionLimit(
          ws.id,
          DEFAULT_WORKTREE_MAX_SLOTS,
          {
            repoPath: ws.repoPath,
            protectedSnapshotIds: new Set([snap.id]),
          },
        );
      }
    }
  }

  updateGroupRoom(channelId: string, rawPatch: unknown): GroupRoom {
    const existing = this.requireGroupRoom(channelId);
    const parsed = UpdateGroupRoomRequestSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update group room request.', {
        details: parsed.error.issues,
      });
    }

    const patch = parsed.data;
    if (patch.defaultRoleId !== undefined && patch.defaultRoleId !== null) {
      this.requireEnabledRosterAgent(patch.defaultRoleId);
    }

    const nextMode = patch.defaultResponderMode ?? existing.defaultResponderMode;
    let nextMemberId =
      patch.defaultResponderMemberId !== undefined
        ? patch.defaultResponderMemberId
        : existing.defaultResponderMemberId;

    if (nextMode === 'auto' && patch.defaultResponderMode === 'auto' && patch.defaultResponderMemberId === undefined) {
      nextMemberId = null;
    }
    if (nextMode === 'member') {
      if (nextMemberId === null) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          'defaultResponderMemberId is required when defaultResponderMode is "member".',
        );
      }
      const participants = this.loadEnabledParticipants(existing.id);
      if (!participants.some((p) => p.agent.id === nextMemberId)) {
        throw new DaemonServiceError(
          400,
          'INVALID_DEFAULT_RESPONDER',
          `defaultResponderMemberId "${nextMemberId}" is not an enabled member of group "${existing.id}".`,
        );
      }
    } else if (nextMode === 'auto') {
      nextMemberId = null;
    }

    const updatedAt = this.now();
    const updated = this.channelsRepo.update(existing.id, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.roomMode !== undefined ? { roomMode: patch.roomMode } : {}),
      defaultResponderMode: nextMode,
      defaultResponderMemberId: nextMemberId,
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.isolationMode !== undefined ? { isolationMode: patch.isolationMode } : {}),
      ...(patch.defaultRoleId !== undefined ? { defaultRoleId: patch.defaultRoleId } : {}),
      ...(patch.sessionAdapterOverride !== undefined
        ? { sessionAdapterOverride: patch.sessionAdapterOverride }
        : {}),
      ...(patch.sessionModelOverride !== undefined
        ? { sessionModelOverride: patch.sessionModelOverride }
        : {}),
      ...(patch.sessionEffortOverride !== undefined
        ? { sessionEffortOverride: patch.sessionEffortOverride }
        : {}),
      ...(patch.autoApprovePlans !== undefined ? { autoApprovePlans: patch.autoApprovePlans } : {}),
      updatedAt,
    }) as GroupRoom | null;

    if (updated === null) {
      throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${existing.id}" not found.`);
    }

    // Switching the room's adapter override changes which CLI executes affected members.
    // Clear their persisted native CLI session + last_seen_msg_id and dispose the previous pooled
    // session so the new adapter never receives a foreign cli_session_id and gets full room history.
    if (
      patch.sessionAdapterOverride !== undefined &&
      patch.sessionAdapterOverride !== existing.sessionAdapterOverride
    ) {
      const candidateAgentIds = new Set<string>();
      for (const session of this.roomAgentSessionsRepo.listByChannel(existing.id)) {
        candidateAgentIds.add(session.rosterAgentId);
      }
      for (const member of this.channelMembersRepo.listByChannel(existing.id)) {
        candidateAgentIds.add(member.rosterAgentId);
      }
      for (const agentId of candidateAgentIds) {
        const agent = this.rosterAgentsRepo.findById(agentId);
        const prevEffective = existing.sessionAdapterOverride ?? agent?.adapterId ?? null;
        const nextEffective = updated.sessionAdapterOverride ?? agent?.adapterId ?? null;
        if (prevEffective !== nextEffective || agent === null) {
          this.roomAgentSessionsRepo.clearCliSession(existing.id, agentId, {
            resetLastSeen: true,
            updatedAt,
          });
          const prevOverrideForSession =
            existing.sessionAdapterOverride !== null &&
            existing.sessionAdapterOverride !== agent?.adapterId
              ? existing.sessionAdapterOverride
              : null;
          const prevSessionId = buildGroupSessionId(existing.id, agentId, prevOverrideForSession);
          void this.driverRunService.disposeSession(prevSessionId).catch(() => {});
        }
      }
    }

    this.safePublish({
      event_type: 'channel.updated',
      workspace_id: updated.workspaceId,
      channel_id: updated.id,
      created_at: updated.updatedAt,
      payload: { channel: updated },
    });

    return updated;
  }

  updateChannel(channelId: string, rawPatch: unknown): Channel {
    const existing = this.requireChannel(channelId);
    if (existing.type === 'group') {
      return this.updateGroupRoom(channelId, rawPatch);
    }

    if (typeof rawPatch === 'object' && rawPatch !== null && !Array.isArray(rawPatch)) {
      const record = rawPatch as Record<string, unknown>;
      for (const groupOnlyKey of ['defaultResponderMode', 'defaultResponderMemberId']) {
        if (record[groupOnlyKey] !== undefined) {
          throw new DaemonServiceError(
            400,
            'INVALID_CHANNEL_TYPE',
            `Channel "${existing.id}" is a direct channel; field "${groupOnlyKey}" is only valid for group chats.`,
          );
        }
      }
    }

    const parsed = UpdatePlannerChannelRequestSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update planner channel request.', {
        details: parsed.error.issues,
      });
    }

    const patch = parsed.data;
    if (patch.plannerAgentId !== undefined && patch.plannerAgentId !== null) {
      this.requireEnabledRosterAgent(patch.plannerAgentId);
    }
    if (patch.defaultRoleId !== undefined && patch.defaultRoleId !== null) {
      this.requireEnabledRosterAgent(patch.defaultRoleId);
    }

    const updatedAt = this.now();
    const updated = this.channelsRepo.update(existing.id, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.plannerAgentId !== undefined ? { plannerAgentId: patch.plannerAgentId } : {}),
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
      ...(patch.isolationMode !== undefined ? { isolationMode: patch.isolationMode } : {}),
      ...(patch.defaultRoleId !== undefined ? { defaultRoleId: patch.defaultRoleId } : {}),
      ...(patch.sessionAdapterOverride !== undefined
        ? { sessionAdapterOverride: patch.sessionAdapterOverride }
        : {}),
      ...(patch.sessionModelOverride !== undefined
        ? { sessionModelOverride: patch.sessionModelOverride }
        : {}),
      ...(patch.sessionEffortOverride !== undefined
        ? { sessionEffortOverride: patch.sessionEffortOverride }
        : {}),
      ...(patch.autoApprovePlans !== undefined ? { autoApprovePlans: patch.autoApprovePlans } : {}),
      updatedAt,
    }) as PlannerChannel | null;

    if (updated === null) {
      throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${existing.id}" not found.`);
    }

    // Switching a direct channel's adapter override invalidates any persisted CLI session from the
    // previous engine (including switching back from an override to null/roster default).
    if (
      patch.sessionAdapterOverride !== undefined &&
      patch.sessionAdapterOverride !== existing.sessionAdapterOverride
    ) {
      for (const session of this.roomAgentSessionsRepo.listByChannel(existing.id)) {
        const agent = this.rosterAgentsRepo.findById(session.rosterAgentId);
        const prevEffective = existing.sessionAdapterOverride ?? agent?.adapterId ?? null;
        const nextEffective = updated.sessionAdapterOverride ?? agent?.adapterId ?? null;
        if (prevEffective !== nextEffective || agent === null) {
          this.roomAgentSessionsRepo.clearCliSession(existing.id, session.rosterAgentId, {
            resetLastSeen: true,
            updatedAt,
          });
        }
      }
    }

    this.safePublish({
      event_type: 'channel.updated',
      workspace_id: updated.workspaceId,
      channel_id: updated.id,
      created_at: updated.updatedAt,
      payload: { channel: updated },
    });

    return updated;
  }

  async abortAndDisposeChannel(channelId: string): Promise<void> {
    const loopState = this.channelLoops.get(channelId);
    if (loopState !== undefined) {
      loopState.generation += 1;
      const activeAbort = loopState.abortController;
      const activeRunId = loopState.activeRunId;
      const runningPromise = loopState.runningPromise;
      const abortPromise =
        activeRunId !== null ? this.driverRunService.abort(activeRunId).catch(() => {}) : null;
      activeAbort?.abort();
      if (abortPromise !== null) {
        await abortPromise;
      }
      if (runningPromise !== null) {
        await runningPromise.catch(() => {});
      }
    }

    const agentIdsToDispose = new Set<string>();
    for (const session of this.roomAgentSessionsRepo.listByChannel(channelId)) {
      agentIdsToDispose.add(session.rosterAgentId);
    }
    for (const member of this.channelMembersRepo.listByChannel(channelId)) {
      agentIdsToDispose.add(member.rosterAgentId);
    }
    for (const agentId of agentIdsToDispose) {
      for (const grpSessId of buildAllGroupSessionIds(channelId, agentId)) {
        await this.driverRunService.disposeSession(grpSessId);
      }
    }
    await this.router.disposeRoom(channelId);

    this.channelLoops.delete(channelId);
  }

  async deleteChannel(channelId: string): Promise<{ id: string; deleted: true }> {
    const channel = this.requireChannel(channelId);
    const loopState = this.channelLoops.get(channel.id);
    if (loopState !== undefined) {
      loopState.generation += 1;
      loopState.abortController?.abort();
      if (loopState.activeRunId !== null) {
        await this.driverRunService.abort(loopState.activeRunId).catch(() => {});
      }
      if (loopState.runningPromise !== null) {
        await loopState.runningPromise.catch(() => {});
      }
    }

    const agentIdsToDispose = new Set<string>();
    for (const session of this.roomAgentSessionsRepo.listByChannel(channel.id)) {
      agentIdsToDispose.add(session.rosterAgentId);
    }
    for (const member of this.channelMembersRepo.listByChannel(channel.id)) {
      agentIdsToDispose.add(member.rosterAgentId);
    }

    if (this.onBeforeDeleteChannel !== undefined) {
      await this.onBeforeDeleteChannel(channel);
    }
    this.channelAttachments?.deleteChannelAttachments(channel.id);
    if (channel.type === 'planner' && this.onBeforeDeletePlannerChannel !== undefined) {
      await this.onBeforeDeletePlannerChannel(channel);
    }
    if (this.worktreeManager !== undefined) {
      const ws = this.workspacesRepo.findById(channel.workspaceId);
      const directRes = await this.worktreeManager
        .removeDirectChannelWorktree({
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          workspace: ws,
        })
        .catch(() => ({ cleanedWorktreePaths: [] as string[] }));
      if (this.worktreeSnapshotService !== undefined) {
        for (const cleanedPath of directRes.cleanedWorktreePaths) {
          this.worktreeSnapshotService.markWorktreeStateByPath(
            channel.workspaceId,
            cleanedPath,
            'abandoned',
          );
        }
        try {
          const listed = await this.worktreeSnapshotService.listWorkspaceWorktrees(channel.workspaceId);
          for (const snap of listed.snapshots) {
            if (snap.channelId === channel.id && snap.state === 'active') {
              this.worktreeSnapshotService.markWorktreeStateByPath(
                channel.workspaceId,
                snap.worktreePath,
                'abandoned',
              );
            }
          }
        } catch {
          // Best-effort snapshot cleanup.
        }
      }
    }

    let deleted: boolean;
    try {
      deleted = this.channelsRepo.delete(channel.id);
    } catch (err) {
      if (isSqliteForeignKeyError(err)) {
        throw new DaemonServiceError(
          409,
          'CHANNEL_IN_USE',
          `Channel "${channel.id}" is still referenced by execution plans.`,
          { cause: err },
        );
      }
      throw err;
    }

    if (!deleted) {
      throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${channel.id}" not found.`);
    }

    for (const agentId of agentIdsToDispose) {
      for (const grpSessId of buildAllGroupSessionIds(channel.id, agentId)) {
        await this.driverRunService.disposeSession(grpSessId);
      }
    }
    await this.router.disposeRoom(channel.id);

    this.channelLoops.delete(channel.id);

    this.safePublish({
      event_type: 'channel.deleted',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      created_at: this.now(),
      payload: { channelId: channel.id, workspaceId: channel.workspaceId },
    });

    return { id: channel.id, deleted: true };
  }

  listMembers(channelId: string): ChannelMember[] {
    const channel = this.requireChannel(channelId);
    return this.channelMembersRepo.listByChannel(channel.id);
  }

  addMember(channelId: string, rawInput: unknown): ChannelMember {
    const room = this.requireGroupRoom(channelId);
    const parsed = AddChannelMemberRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid add channel member request.', {
        details: parsed.error.issues,
      });
    }

    const agent = this.requireEnabledRosterAgent(parsed.data.rosterAgentId);
    if (this.channelMembersRepo.find(room.id, agent.id) !== null) {
      throw new DaemonServiceError(
        409,
        'MEMBER_ALREADY_EXISTS',
        `RosterAgent "${agent.id}" is already a member of channel "${room.id}".`,
      );
    }

    const existingMembers = this.channelMembersRepo.listByChannel(room.id);
    const nowIso = this.now();
    const nowMs = Number.isFinite(Date.parse(nowIso)) ? Date.parse(nowIso) : Date.now();
    let maxExistingMs = 0;
    for (const existing of existingMembers) {
      const ms = Date.parse(existing.addedAt);
      if (Number.isFinite(ms) && ms > maxExistingMs) {
        maxExistingMs = ms;
      }
    }
    const addedAt = new Date(Math.max(nowMs, maxExistingMs + 1)).toISOString();

    let member: ChannelMember;
    try {
      member = this.channelMembersRepo.add({
        channelId: room.id,
        rosterAgentId: agent.id,
        roleInRoom: parsed.data.roleInRoom ?? null,
        addedAt,
      });
    } catch (err) {
      if (isSqliteUniqueError(err)) {
        throw new DaemonServiceError(
          409,
          'MEMBER_ALREADY_EXISTS',
          `RosterAgent "${agent.id}" is already a member of channel "${room.id}".`,
          { cause: err },
        );
      }
      throw err;
    }

    this.safePublish({
      event_type: 'channel.member_added',
      workspace_id: room.workspaceId,
      channel_id: room.id,
      created_at: member.addedAt,
      payload: { member },
    });

    return member;
  }

  updateMember(channelId: string, agentId: string, rawPatch: unknown): ChannelMember {
    const room = this.requireGroupRoom(channelId);
    const validAgentId = this.parseEntityId(agentId, 'roster agent');
    const parsed = UpdateChannelMemberRequestSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update channel member request.', {
        details: parsed.error.issues,
      });
    }

    const updated = this.channelMembersRepo.updateRole(
      room.id,
      validAgentId,
      parsed.data.roleInRoom,
    );
    if (updated === null) {
      throw new DaemonServiceError(
        404,
        'MEMBER_NOT_FOUND',
        `Member "${validAgentId}" not found in channel "${room.id}".`,
      );
    }

    this.safePublish({
      event_type: 'channel.member_updated',
      workspace_id: room.workspaceId,
      channel_id: room.id,
      created_at: this.now(),
      payload: { member: updated },
    });

    return updated;
  }

  async removeMember(channelId: string, agentId: string): Promise<RemoveChannelMemberResponse> {
    const room = this.requireGroupRoom(channelId);
    const validAgentId = this.parseEntityId(agentId, 'roster agent');

    const removed = this.channelMembersRepo.remove(room.id, validAgentId);
    if (!removed) {
      throw new DaemonServiceError(
        404,
        'MEMBER_NOT_FOUND',
        `Member "${validAgentId}" not found in channel "${room.id}".`,
      );
    }

    this.roomAgentSessionsRepo.delete(room.id, validAgentId);
    for (const grpSessId of buildAllGroupSessionIds(room.id, validAgentId)) {
      await this.driverRunService.disposeSession(grpSessId);
    }

    if (room.defaultResponderMemberId === validAgentId) {
      const resetRoom = this.channelsRepo.update(room.id, {
        defaultResponderMode: 'auto',
        defaultResponderMemberId: null,
        updatedAt: this.now(),
      });
      if (resetRoom !== null) {
        this.safePublish({
          event_type: 'channel.updated',
          workspace_id: resetRoom.workspaceId,
          channel_id: resetRoom.id,
          created_at: resetRoom.updatedAt,
          payload: { channel: resetRoom },
        });
      }
    }

    this.safePublish({
      event_type: 'channel.member_removed',
      workspace_id: room.workspaceId,
      channel_id: room.id,
      created_at: this.now(),
      payload: { channelId: room.id, rosterAgentId: validAgentId },
    });

    return { channelId: room.id, rosterAgentId: validAgentId, removed: true };
  }

  listMessages(channelId: string, rawQuery?: unknown): Message[] {
    const channel = this.requireChannel(channelId);
    let includeTimelineOutput = false;
    let messages: Message[];
    if (rawQuery === undefined) {
      messages = this.messagesRepo.listByChannel(channel.id);
    } else {
      const parsed = ListChannelMessagesQuerySchema.safeParse(rawQuery);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list channel messages query.', {
          details: parsed.error.issues,
        });
      }
      includeTimelineOutput = parsed.data.includeTimelineOutput === true;
      if (parsed.data.afterId !== undefined) {
        messages = this.messagesRepo.listAfterId(
          channel.id,
          parsed.data.afterId,
          parsed.data.limit ?? MAX_CHANNEL_MESSAGES_LIMIT,
        );
      } else if (parsed.data.limit !== undefined) {
        messages = this.messagesRepo.listRecent(channel.id, parsed.data.limit);
      } else {
        messages = this.messagesRepo.listByChannel(channel.id);
      }
    }
    if (includeTimelineOutput) {
      return messages;
    }
    return messages.map(trimMessageTimelineOutputForList);
  }

  /**
   * Validates attachment ids against the target channel before a queued turn is accepted, so
   * cross-channel or unknown attachments fail at enqueue time instead of during drain.
   */
  validateMessageAttachments(
    channelId: string,
    attachmentIds: readonly string[] | undefined,
  ): void {
    if (attachmentIds === undefined || attachmentIds.length === 0) {
      return;
    }
    if (this.channelAttachments === undefined) {
      throw new DaemonServiceError(
        503,
        'ATTACHMENTS_UNAVAILABLE',
        'Channel attachment service is not wired in this daemon build.',
      );
    }
    this.channelAttachments.resolveAttachments(channelId, attachmentIds);
  }

  async postMessage(
    channelId: string,
    rawInput: unknown,
    internalOpts?: PostChannelMessageInternalOptions,
  ): Promise<PostChannelMessageResponse> {
    const channel = this.requireChannel(channelId);
    const parsed = PostChannelMessageRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid post message request.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const isDirector = input.senderType === 'director';
    let resolvedAttachments: MessageAttachment[] = [];
    if (input.attachmentIds !== undefined && input.attachmentIds.length > 0) {
      if (this.channelAttachments === undefined) {
        throw new DaemonServiceError(
          503,
          'ATTACHMENTS_UNAVAILABLE',
          'Channel attachment service is not wired in this daemon build.',
        );
      }
      resolvedAttachments = this.channelAttachments
        .resolveAttachments(channel.id, input.attachmentIds)
        .map((att) => ({
          id: att.id,
          kind: att.kind,
          name: att.name,
          mimeType: att.mimeType,
          sizeBytes: att.sizeBytes,
          ...(att.width !== undefined ? { width: att.width } : {}),
          ...(att.height !== undefined ? { height: att.height } : {}),
        }));
    }
    const messageContent =
      input.content.trim().length > 0 ? input.content : IMAGE_ONLY_FALLBACK_CONTENT;
    const enabledSkills =
      this.skillsIndexRepo !== undefined
        ? this.skillsIndexRepo.list().filter((s) => s.enabled !== false)
        : [];
    // M5 ⑤（07 §7）：导演指令是场外消息——不解析 @ 提及（不进入「谁在说话」推导）。
    const mentionedSkillIds =
      !isDirector && enabledSkills.length > 0
        ? parseSkillMentions(messageContent, enabledSkills, input.mentionedSkillIds)
        : [];

    if (channel.type === 'planner') {
      const triggerTurnLoop = input.triggerTurnLoop !== false && !isDirector;
      const mentionedAgentIds = isDirector
        ? []
        : parseAgentMentions(messageContent, this.rosterAgentsRepo.list(), input.mentionedAgentIds);
      const mentionedTargetId = mentionedAgentIds[0] ?? null;
      const explicitRoleId =
        mentionedTargetId ??
        (internalOpts?.roleId !== undefined && internalOpts.roleId !== null
          ? internalOpts.roleId
          : null);
      const effectiveRoleId = explicitRoleId ?? channel.defaultRoleId ?? channel.plannerAgentId;
      const routingGroupActive = this.hasActiveRoutingGroup?.(channel.workspaceId) === true;
      const isAutoRoutedPlannerMessage =
        routingGroupActive && explicitRoleId === null && channel.defaultRoleId === null;
      if (triggerTurnLoop && this.onPlannerMessage !== undefined) {
        if (isAutoRoutedPlannerMessage) {
          const hasAnyEnabledAgent =
            this.rosterAgentsRepo.list({ enabledOnly: true }).length > 0;
          if (!hasAnyEnabledAgent) {
            throw new DaemonServiceError(
              409,
              'PLANNER_AGENT_REQUIRED',
              'Enable at least one agent role before sending messages.',
            );
          }
        } else if (effectiveRoleId === null) {
          throw new DaemonServiceError(
            409,
            'PLANNER_AGENT_REQUIRED',
            'Assign a Planner agent to this channel before sending messages.',
          );
        } else {
          this.requireEnabledRosterAgent(effectiveRoleId);
        }
      }
      const message = this.messagesRepo.create({
        channelId: channel.id,
        senderType: isDirector ? 'director' : 'user',
        senderAgentId: null,
        content: messageContent,
        metadata: {
          ...(internalOpts?.metadata ?? {}),
          ...(isDirector ? { offstage: true } : {}),
          ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
          ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
          ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        },
        createdAt: this.now(),
      });
      this.safePublish({
        event_type: 'message.created',
        workspace_id: channel.workspaceId,
        channel_id: channel.id,
        created_at: message.createdAt,
        payload: { message },
      });
      if (!isDirector && message.metadata.offstage !== true) {
        this.maybeAutoTitleChannel(channel.id, { requireAgentReply: false });
      }
      const latestChannel =
        (this.channelsRepo.findById(channel.id) as PlannerChannel | null) ?? channel;
      const forwardedRoleId =
        mentionedTargetId ??
        (internalOpts?.roleId !== undefined ? internalOpts.roleId : undefined);
      const triggeredTurnLoop =
        triggerTurnLoop && this.onPlannerMessage !== undefined
          ? Boolean(
              await this.onPlannerMessage({
                channel: latestChannel,
                message,
                triggerTurnLoop,
                ...(forwardedRoleId !== undefined ? { roleId: forwardedRoleId } : {}),
                ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
                ...(internalOpts?.modelOverride !== undefined
                  ? { modelOverride: internalOpts.modelOverride }
                  : {}),
                ...(internalOpts?.effortOverride !== undefined
                  ? { effortOverride: internalOpts.effortOverride }
                  : {}),
                ...(internalOpts?.immediate !== undefined
                  ? { immediate: internalOpts.immediate }
                  : {}),
              }),
            )
          : false;
      return {
        message,
        triggeredTurnLoop,
        mentionedAgentIds,
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
      };
    }

    // Group Chat user message (OpenMaus routing)
    const participants = this.loadEnabledParticipants(channel.id);
    const availableParticipants = participants.filter(
      (participant) => this.resolveMemberAvailability(participant.agent).available,
    );
    const mentionedEveryone = isDirector ? false : parseEveryoneMention(messageContent);
    const mentionedAgentIds = isDirector
      ? []
      : parseAgentMentions(messageContent, participants, input.mentionedAgentIds);
    const allMemberAgents = this.loadChannelMemberEntries(channel.id)
      .map((entry) => entry.agent)
      .filter((agent): agent is RosterAgent => agent !== null);
    const rawMentionedIds = isDirector
      ? []
      : parseAgentMentions(
          messageContent,
          allMemberAgents.map((agent) => ({
            rosterAgentId: agent.id,
            displayName: agent.displayName,
            enabled: true,
          })),
          input.mentionedAgentIds,
        );
    const disabledMentioned = rawMentionedIds
      .map((id) => allMemberAgents.find((agent) => agent.id === id))
      .filter((agent): agent is RosterAgent => agent !== undefined && !agent.enabled);
    const now = this.now();

    const message = this.messagesRepo.create({
      channelId: channel.id,
      senderType: isDirector ? 'director' : 'user',
      senderAgentId: null,
      content: messageContent,
      metadata: {
        ...(internalOpts?.metadata ?? {}),
        ...(isDirector ? { offstage: true } : {}),
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
        ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
      },
      createdAt: now,
    });

    this.safePublish({
      event_type: 'message.created',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      created_at: message.createdAt,
      payload: { message },
    });
    if (!isDirector && message.metadata.offstage !== true) {
      this.maybeAutoTitleChannel(channel.id, { requireAgentReply: false });
    }

    // M5 ⑤：导演指令不开启回合（场外）。
    const shouldTrigger =
      !isDirector && input.triggerTurnLoop !== false && availableParticipants.length > 0;
    if (!isDirector && input.triggerTurnLoop !== false && disabledMentioned.length > 0) {
      this.publishSystemNotice(
        channel,
        `已跳过当前暂不可发言的成员：${disabledMentioned
          .map((agent) => `${agent.displayName}（已停用）`)
          .join('、')}。`,
      );
    }
    if (
      !isDirector &&
      input.triggerTurnLoop !== false &&
      availableParticipants.length === 0
    ) {
      const memberEntries = this.loadChannelMemberEntries(channel.id);
      const details =
        memberEntries.length === 0
          ? '房间还没有成员'
          : memberEntries
              .map((entry) => {
                const availability =
                  entry.agent === null
                    ? { available: false, reason: 'missing' }
                    : this.resolveMemberAvailability(entry.agent);
                return `${entry.agent?.displayName ?? '未知成员'}（${this.availabilityReasonText(availability.reason)}）`;
              })
              .join('、');
      this.publishSystemNotice(
        channel,
        `⚠️ 群聊暂无成员可以发言：${details}。消息已保留，请启用成员或切换到可用引擎后再试。`,
      );
    }
    if (shouldTrigger) {
      this.scheduleTurnLoop(channel.id, {
        mentionedEveryone,
        mentionedAgentIds,
        mentionedSkillIds,
        ...(internalOpts?.modelOverride !== undefined
          ? { modelOverride: internalOpts.modelOverride }
          : {}),
        ...(internalOpts?.effortOverride !== undefined
          ? { effortOverride: internalOpts.effortOverride }
          : {}),
      });
    }

    return {
      message,
      triggeredTurnLoop: shouldTrigger,
      mentionedAgentIds,
      ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
    };
  }

  isChannelBusy(channelId: string): boolean {
    const loopState = this.channelLoops.get(channelId);
    return (
      loopState !== undefined &&
      (loopState.runningPromise !== null || loopState.activeRunId !== null)
    );
  }

  private notifyChannelTurnIdle(channelId: string): void {
    if (this.disposed || !this.isStoreOpen() || this.onChannelTurnIdle === undefined) {
      return;
    }
    if (this.isChannelBusy(channelId)) {
      return;
    }
    void Promise.resolve(this.onChannelTurnIdle(channelId)).catch(() => {
      // Keep queue drain errors isolated from turn loop lifecycle.
    });
  }

  /**
   * Aborts the active group turn and clears any pending relay queue without setting
   * `isPausedForUser`. Replaces legacy `pauseGroupRoom`.
   */
  async abortChannelTurn(channelId: string): Promise<AbortChannelTurnResult> {
    const room = this.requireGroupRoom(channelId);
    const abortedRunIds: string[] = [];
    const loopState = this.channelLoops.get(room.id);

    if (loopState !== undefined) {
      loopState.generation += 1;
      const capturedGeneration = loopState.generation;
      const capturedAbortController = loopState.abortController;
      const capturedRunningPromise = loopState.runningPromise;
      const activeRunId = loopState.activeRunId;
      if (activeRunId !== null) {
        const abortPromise = this.driverRunService.abort(activeRunId);
        capturedAbortController?.abort();
        try {
          const abortRes = await abortPromise;
          if (abortRes.aborted) {
            abortedRunIds.push(activeRunId);
          }
        } catch (err) {
          if (!(err instanceof DriverRunServiceError && err.code === 'RUN_NOT_FOUND')) {
            throw err;
          }
        }
      } else {
        capturedAbortController?.abort();
      }

      if (
        capturedRunningPromise !== null &&
        loopState.generation === capturedGeneration &&
        this.channelLoops.get(room.id) === loopState
      ) {
        await capturedRunningPromise.catch(() => {});
      }

      if (
        this.disposed ||
        !this.isStoreOpen() ||
        loopState.generation !== capturedGeneration ||
        this.channelLoops.get(room.id) !== loopState
      ) {
        const latest = this.isStoreOpen() ? this.channelsRepo.findById(room.id) : null;
        return {
          channel: latest !== null && latest.type === 'group' ? latest : room,
          abortedRunIds,
        };
      }
    }

    this.safePublish({
      event_type: 'group.turn_state',
      workspace_id: room.workspaceId,
      channel_id: room.id,
      created_at: this.now(),
      payload: {
        channelId: room.id,
        state: 'idle',
      },
    });

    return {
      channel: room,
      abortedRunIds,
    };
  }

  /**
   * Resumes a Group Chat after an `abort_resume` mid-flight steer: persists the steering user
   * message (`metadata.steered`) and immediately schedules a fresh OpenMaus response cycle.
   */
  resumeGroupFromSteer(
    channelId: string,
    prompt: string,
    opts?: {
      readonly modelOverride?: string | null;
      readonly effortOverride?: ReasoningEffort | null;
    },
  ): PostChannelMessageResponse {
    const room = this.requireGroupRoom(channelId);
    const participants = this.loadEnabledParticipants(room.id);
    const mentionedEveryone = parseEveryoneMention(prompt);
    const mentionedAgentIds = parseAgentMentions(prompt, participants);
    const mentionedSkillIds =
      this.skillsIndexRepo !== undefined
        ? parseSkillMentions(
            prompt,
            this.skillsIndexRepo.list().filter((s) => s.enabled !== false),
          )
        : [];
    const now = this.now();

    const message = this.messagesRepo.create({
      channelId: room.id,
      senderType: 'user',
      senderAgentId: null,
      content: prompt,
      metadata: {
        steered: true,
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
      },
      createdAt: now,
    });

    this.safePublish({
      event_type: 'message.created',
      workspace_id: room.workspaceId,
      channel_id: room.id,
      created_at: message.createdAt,
      payload: { message },
    });

    const shouldTrigger = participants.length > 0;
    if (shouldTrigger) {
      this.scheduleTurnLoop(room.id, {
        mentionedEveryone,
        mentionedAgentIds,
        mentionedSkillIds,
        ...(opts?.modelOverride !== undefined ? { modelOverride: opts.modelOverride } : {}),
        ...(opts?.effortOverride !== undefined ? { effortOverride: opts.effortOverride } : {}),
      });
    }

    return {
      message,
      triggeredTurnLoop: shouldTrigger,
      mentionedAgentIds,
      ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
    };
  }

  private scheduleTurnLoop(channelId: string, triggerContext: TurnLoopTriggerContext): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }

    const loopState = this.getOrCreateLoopState(channelId);
    loopState.generation += 1;
    const myGen = loopState.generation;

    const prevPromise = loopState.runningPromise;
    const prevAbort = loopState.abortController;
    const prevRunId = loopState.activeRunId;

    if (prevAbort !== null) {
      prevAbort.abort();
    }
    if (prevRunId !== null) {
      void this.driverRunService.abort(prevRunId).catch(() => {});
    }

    const controller = new AbortController();
    loopState.abortController = controller;

    const runPromise = (async () => {
      if (prevPromise !== null) {
        await prevPromise.catch(() => {});
      }
      if (
        this.disposed ||
        myGen !== loopState.generation ||
        controller.signal.aborted ||
        !this.isStoreOpen()
      ) {
        return;
      }
      await this.runOpenMausCycle(channelId, myGen, loopState, controller, triggerContext);
    })()
      .catch(() => {
        // Keep turn loops isolated from crashing the daemon process.
      })
      .finally(() => {
        if (loopState.runningPromise === runPromise) {
          loopState.runningPromise = null;
        }
        if (loopState.abortController === controller) {
          loopState.abortController = null;
        }
        if (!this.disposed && this.isStoreOpen() && myGen === loopState.generation) {
          this.notifyChannelTurnIdle(channelId);
        }
      });

    loopState.runningPromise = runPromise;
  }

  private async runOpenMausCycle(
    channelId: string,
    myGen: number,
    loopState: ChannelLoopState,
    controller: AbortController,
    triggerContext: TurnLoopTriggerContext,
  ): Promise<void> {
    const isCancelled = (): boolean =>
      this.disposed ||
      myGen !== loopState.generation ||
      controller.signal.aborted ||
      !this.isStoreOpen();

    if (isCancelled()) {
      return;
    }

    const roomChannel = this.channelsRepo.findById(channelId);
    if (roomChannel === null || roomChannel.type !== 'group') {
      return;
    }
    const workspace = this.workspacesRepo.findById(roomChannel.workspaceId);
    if (workspace === null) {
      return;
    }

    const enabledParticipants = this.loadEnabledParticipants(roomChannel.id);
    const participants = enabledParticipants.filter(
      (participant) => this.resolveMemberAvailability(participant.agent).available,
    );
    if (participants.length === 0) {
      const memberEntries = this.loadChannelMemberEntries(roomChannel.id);
      const details =
        memberEntries.length === 0
          ? '房间还没有成员'
          : memberEntries
              .map((entry) => {
                const availability =
                  entry.agent === null
                    ? { available: false, reason: 'missing' }
                    : this.resolveMemberAvailability(entry.agent);
                return `${entry.agent?.displayName ?? '未知成员'}（${this.availabilityReasonText(availability.reason)}）`;
              })
              .join('、');
      this.publishSystemNotice(roomChannel, `⚠️ 群聊暂无成员可以发言：${details}。`);
      return;
    }

    const memberEntries = this.loadChannelMemberEntries(roomChannel.id);
    const originalLeadEntry = memberEntries[0] ?? null;
    const originalLeadAgent = originalLeadEntry?.agent ?? null;
    const leadAvailability =
      originalLeadAgent === null
        ? { available: false, reason: 'missing' }
        : this.resolveMemberAvailability(originalLeadAgent);
    const leadUnavailable = originalLeadAgent !== null && !leadAvailability.available;
    const actingLead = participants[0]!;
    let leadDegradationPending = leadUnavailable && originalLeadAgent !== null;

    const enabledIdSet = new Set(enabledParticipants.map((p) => p.agent.id));
    const availableIdSet = new Set(participants.map((p) => p.agent.id));
    let selectedTargets: string[] = [];
    // M3 C2-A：记录本轮路由理由，随 group.turn_state 下发（speakerId + reasonCode + reason）。
    let cycleReason: string | null = null;
    let cycleReasonCode: GroupRoutingReasonCode | null = null;

    // Step A: `@` Direct Mention Detection (bypass router)
    if (triggerContext.mentionedEveryone) {
      selectedTargets = participants.map((p) => p.agent.id);
      const skippedEveryone = enabledParticipants
        .filter((participant) => !availableIdSet.has(participant.agent.id))
        .map((participant) => {
          const availability = this.resolveMemberAvailability(participant.agent);
          return `${participant.agent.displayName}（${this.availabilityReasonText(availability.reason)}）`;
        });
      if (skippedEveryone.length > 0) {
        this.publishSystemNotice(
          roomChannel,
          `已跳过当前暂不可发言的成员：${skippedEveryone.join('、')}。`,
        );
      }
      cycleReason = 'Explicit @everyone/@所有人 broadcast.';
      cycleReasonCode = 'everyone_mention';
      this.safePublish({
        event_type: 'group.routing_decision',
        workspace_id: roomChannel.workspaceId,
        channel_id: roomChannel.id,
        payload: {
          channelId: roomChannel.id,
          tier: 'L0',
          decision: {
            target: GROUP_ROUTE_EVERYONE,
            confidence: 'high',
            nextSpeakerIds: selectedTargets,
            reason: cycleReason,
            reasonCode: cycleReasonCode,
            isLeadFallback: false,
          },
          adapterId: null,
          latencyMs: 0,
        },
      });
    } else if (triggerContext.mentionedAgentIds.length > 0) {
      const seen = new Set<string>();
      const skippedUnavailable: string[] = [];
      for (const id of triggerContext.mentionedAgentIds) {
        if (!enabledIdSet.has(id) || seen.has(id)) {
          continue;
        }
        seen.add(id);
        if (availableIdSet.has(id)) {
          selectedTargets.push(id);
        } else {
          const skippedAgent = enabledParticipants.find((p) => p.agent.id === id)?.agent;
          if (skippedAgent !== undefined) {
            const availability = this.resolveMemberAvailability(skippedAgent);
            skippedUnavailable.push(
              `${skippedAgent.displayName}（${this.availabilityReasonText(availability.reason)}）`,
            );
          }
        }
      }
      if (skippedUnavailable.length > 0) {
        this.publishSystemNotice(
          roomChannel,
          `已跳过当前暂不可发言的成员：${skippedUnavailable.join('、')}。`,
        );
      }
      if (selectedTargets.length > 0) {
        cycleReason = 'Explicit @mention routing.';
        cycleReasonCode = 'agent_mention';
        this.safePublish({
          event_type: 'group.routing_decision',
          workspace_id: roomChannel.workspaceId,
          channel_id: roomChannel.id,
          payload: {
            channelId: roomChannel.id,
            tier: 'L0',
            decision: {
              ...(selectedTargets.length === 1 ? { target: selectedTargets[0] } : {}),
              confidence: 'high',
              nextSpeakerIds: selectedTargets,
              reason: cycleReason,
              reasonCode: cycleReasonCode,
              isLeadFallback: false,
            },
            adapterId: null,
            latencyMs: 0,
          },
        });
      }
    }

    // Step B: No `@` Mention — check `defaultResponderMode` or invoke OpenMaus router
    if (selectedTargets.length === 0) {
      if (
        roomChannel.defaultResponderMode === 'member' &&
        roomChannel.defaultResponderMemberId !== null
      ) {
        if (availableIdSet.has(roomChannel.defaultResponderMemberId)) {
          selectedTargets = [roomChannel.defaultResponderMemberId];
          cycleReason = 'Configured default responder member.';
          cycleReasonCode = 'default_responder';
          this.safePublish({
            event_type: 'group.routing_decision',
            workspace_id: roomChannel.workspaceId,
            channel_id: roomChannel.id,
            payload: {
              channelId: roomChannel.id,
              tier: 'L0',
              decision: {
                target: roomChannel.defaultResponderMemberId,
                confidence: 'high',
                nextSpeakerIds: selectedTargets,
                reason: cycleReason,
                reasonCode: cycleReasonCode,
                isLeadFallback: false,
              },
              adapterId: null,
              latencyMs: 0,
            },
          });
        } else {
          // Configured member unavailable -> fall back to the acting Lead (explicitly degraded when the original Lead is unavailable).
          const leadId = participants[0]!.agent.id;
          selectedTargets = [leadId];
          if (leadUnavailable && originalLeadAgent !== null) {
            cycleReason = `Lead "${originalLeadAgent.displayName}" is unavailable; "${actingLead.agent.displayName}" is acting Lead.`;
            cycleReasonCode = 'lead_unavailable';
          } else {
            cycleReason = 'Configured default responder unavailable; fell back to Lead.';
            cycleReasonCode = 'default_responder_unavailable';
          }
          this.safePublish({
            event_type: 'group.routing_decision',
            workspace_id: roomChannel.workspaceId,
            channel_id: roomChannel.id,
            payload: {
              channelId: roomChannel.id,
              tier: 'fallback',
              decision: {
                target: leadId,
                confidence: 'low',
                nextSpeakerIds: selectedTargets,
                reason: cycleReason,
                reasonCode: cycleReasonCode,
                isLeadFallback: true,
              },
              adapterId: null,
              latencyMs: 0,
            },
          });
        }
      } else {
        const recentMessages = this.messagesRepo.listRecent(
          roomChannel.id,
          RECENT_ROUTING_MESSAGES_LIMIT,
        );
        const routeResult = await this.router.routeOpenMaus({
          room: roomChannel,
          enabledMembers: participants,
          recentMessages,
          latestMessage: recentMessages[recentMessages.length - 1] ?? null,
        });
        if (isCancelled()) {
          return;
        }
        const originalDecision = routeResult.decision;
        const decision =
          leadUnavailable &&
          originalLeadAgent !== null &&
          originalDecision.nextSpeakerIds.length === 1 &&
          originalDecision.nextSpeakerIds[0] === actingLead.agent.id &&
          (originalDecision.reasonCode === 'lead_fallback' ||
            originalDecision.reasonCode === 'single_member')
            ? {
                ...originalDecision,
                reasonCode: 'lead_unavailable' as const,
                reason: `Lead "${originalLeadAgent.displayName}" is unavailable; "${actingLead.agent.displayName}" is acting Lead.`,
                isLeadFallback: true,
              }
            : originalDecision;
        cycleReason = decision.reason;
        cycleReasonCode = decision.reasonCode ?? null;
        this.safePublish({
          event_type: 'group.routing_decision',
          workspace_id: roomChannel.workspaceId,
          channel_id: roomChannel.id,
          payload: {
            channelId: roomChannel.id,
            tier: routeResult.tier,
            decision,
            ...(routeResult.adapterId !== undefined ? { adapterId: routeResult.adapterId } : {}),
            ...(routeResult.latencyMs !== undefined ? { latencyMs: routeResult.latencyMs } : {}),
          },
        });
        selectedTargets = [...decision.nextSpeakerIds];
      }
    }

    if (selectedTargets.length === 0 || isCancelled()) {
      return;
    }
    const speakerQueue: Array<{
      readonly agentId: string;
      readonly relayHop?: number;
      readonly reasonCode?: GroupRoutingReasonCode;
      readonly reason?: string;
    }> = selectedTargets.map((agentId) => ({ agentId }));
    const initialSkillIds = triggerContext.mentionedSkillIds ?? [];
    let isFirstSpeaker = true;
    let relayHopsUsed = 0;
    const attemptedSpeakerIds = new Set<string>();

    while (speakerQueue.length > 0 && !isCancelled()) {
      const nextSpeaker = speakerQueue.shift()!;
      const freshRoom = this.channelsRepo.findById(roomChannel.id);
      if (freshRoom === null || freshRoom.type !== 'group') {
        break;
      }

      const latestEnabled = this.loadEnabledParticipants(freshRoom.id);
      const latestParticipants = latestEnabled.filter(
        (participant) => this.resolveMemberAvailability(participant.agent).available,
      );
      const participant = latestParticipants.find((p) => p.agent.id === nextSpeaker.agentId);
      if (participant === undefined) {
        attemptedSpeakerIds.add(nextSpeaker.agentId);
        const memberEntry = this.loadChannelMemberEntries(freshRoom.id).find(
          (entry) => entry.agent?.id === nextSpeaker.agentId,
        );
        const unavailableAgent =
          memberEntry?.agent ?? this.rosterAgentsRepo.findById(nextSpeaker.agentId);
        const removedFromRoom = memberEntry === undefined || memberEntry.agent === null;
        const unavailableReason = removedFromRoom
          ? '已不在群聊中'
          : unavailableAgent === null
            ? '已不在群聊中'
            : this.availabilityReasonText(this.resolveMemberAvailability(unavailableAgent).reason);
        const queuedIds = new Set(speakerQueue.map((item) => item.agentId));
        const replacement = latestParticipants.find(
          (candidate) =>
            !attemptedSpeakerIds.has(candidate.agent.id) && !queuedIds.has(candidate.agent.id),
        );
        const unavailableName = unavailableAgent?.displayName ?? nextSpeaker.agentId;
        if (replacement === undefined) {
          if (speakerQueue.length > 0) {
            this.publishSystemNotice(
              freshRoom,
              `成员「${unavailableName}」当前暂不可发言（${unavailableReason}），已跳过。`,
            );
            continue;
          }
          this.publishSystemNotice(
            freshRoom,
            `成员「${unavailableName}」当前暂不可发言（${unavailableReason}），且没有其他可用成员可以接替。`,
          );
          break;
        }
        this.publishSystemNotice(
          freshRoom,
          `成员「${unavailableName}」当前暂不可发言（${unavailableReason}），已改由「${replacement.agent.displayName}」发言。`,
        );
        speakerQueue.unshift({
          agentId: replacement.agent.id,
          ...(nextSpeaker.relayHop !== undefined ? { relayHop: nextSpeaker.relayHop } : {}),
          reasonCode: 'member_unavailable_skipped',
          reason: `Member "${unavailableName}" is unavailable; replaced by acting speaker.`,
        });
        continue;
      }
      attemptedSpeakerIds.add(participant.agent.id);

      const adapterOverride = freshRoom.sessionAdapterOverride ?? null;
      const hasAdapterOverride =
        adapterOverride !== null && adapterOverride !== participant.agent.adapterId;
      const effectiveAdapterId: AdapterId = hasAdapterOverride
        ? adapterOverride
        : participant.agent.adapterId;
      const sessionId = buildGroupSessionId(
        freshRoom.id,
        participant.agent.id,
        hasAdapterOverride ? effectiveAdapterId : null,
      );
      const agentNamesById = this.buildAgentNamesMap(latestParticipants);
      const turnSkillIds = isFirstSpeaker ? initialSkillIds : [];
      isFirstSpeaker = false;
      // M3 C2-A：这一回合的真实路由理由（接力回合用 relay_mention）。
      const speakerReasonCode = nextSpeaker.reasonCode ?? cycleReasonCode;
      const speakerReason = nextSpeaker.reason ?? cycleReason;

      let turnResult;
      try {
        turnResult = await this.envelopeRunner.runTurn({
          room: freshRoom,
          workspace,
          agent: participant.agent,
          roleInRoom: participant.roleInRoom,
          participants: latestParticipants,
          agentNamesById,
          ...(turnSkillIds.length > 0 ? { transientSkillIds: turnSkillIds } : {}),
          ...(nextSpeaker.relayHop !== undefined ? { relayHop: nextSpeaker.relayHop } : {}),
          ...(triggerContext.modelOverride !== undefined
            ? { modelOverride: triggerContext.modelOverride }
            : {}),
          ...(triggerContext.effortOverride !== undefined
            ? { effortOverride: triggerContext.effortOverride }
            : {}),
          abortSignal: controller.signal,
          onRunStarted: (runId) => {
            if (isCancelled()) {
              return;
            }
            loopState.activeRunId = runId;
            if (leadDegradationPending && leadUnavailable && originalLeadAgent !== null) {
              leadDegradationPending = false;
              const action = speakerReasonCode === 'lead_unavailable' ? '接替主持' : '发言';
              this.publishSystemNotice(
                roomChannel,
                `群聊 Lead「${originalLeadAgent.displayName}」当前暂不可发言（${this.availabilityReasonText(leadAvailability.reason)}），本次由「${participant.agent.displayName}」${action}。`,
              );
            }
            this.safePublish({
              event_type: 'group.turn_state',
              workspace_id: freshRoom.workspaceId,
              channel_id: freshRoom.id,
              run_id: runId,
              payload: {
                channelId: freshRoom.id,
                state: 'started',
                rosterAgentId: participant.agent.id,
                runId,
                sessionId,
                adapterId: effectiveAdapterId,
                speakerId: participant.agent.id,
                reasonCode: speakerReasonCode,
                reason: speakerReason,
              },
            });
          },
        });
      } finally {
        loopState.activeRunId = null;
      }

      if (isCancelled() || turnResult.status === 'aborted') {
        break;
      }

      if (turnResult.status === 'completed' && turnResult.message !== null) {
        this.safePublish({
          event_type: 'message.created',
          workspace_id: freshRoom.workspaceId,
          channel_id: freshRoom.id,
          run_id: turnResult.runId ?? undefined,
          created_at: turnResult.message.createdAt,
          payload: { message: turnResult.message },
        });

        this.safePublish({
          event_type: 'group.turn_state',
          workspace_id: freshRoom.workspaceId,
          channel_id: freshRoom.id,
          run_id: turnResult.runId ?? undefined,
          payload: {
            channelId: freshRoom.id,
            state: 'completed',
            rosterAgentId: participant.agent.id,
            runId: turnResult.runId,
            sessionId: turnResult.sessionId,
            adapterId: turnResult.adapterId,
            messageId: turnResult.message.id,
            speakerId: participant.agent.id,
            reasonCode: speakerReasonCode,
            reason: speakerReason,
          },
        });

        this.maybeAutoTitleGroupChannel(freshRoom.id);

        // Finite Teammate @mention Relay (max 3 hops per user message; ignore @everyone/@所有人)
        if (relayHopsUsed < MAX_GROUP_RELAY_HOPS && !isCancelled()) {
          const relayCandidates = this.loadChannelMemberEntries(freshRoom.id)
            .map((entry) => entry.agent)
            .filter(
              (agent): agent is RosterAgent =>
                agent !== null && agent.id !== participant.agent.id,
            );
          const relayedIds = parseAgentMentions(
            turnResult.message.content,
            relayCandidates.map((agent) => ({
              rosterAgentId: agent.id,
              displayName: agent.displayName,
              enabled: true,
            })),
          );
          const skippedRelay: string[] = [];
          for (const relayedId of relayedIds) {
            const target = relayCandidates.find((agent) => agent.id === relayedId);
            if (target === undefined) {
              continue;
            }
            const availability = this.resolveMemberAvailability(target);
            if (!availability.available) {
              skippedRelay.push(
                `${target.displayName}（${this.availabilityReasonText(availability.reason)}）`,
              );
              continue;
            }
            if (relayHopsUsed >= MAX_GROUP_RELAY_HOPS) {
              break;
            }
            relayHopsUsed += 1;
            speakerQueue.push({
              agentId: relayedId,
              relayHop: relayHopsUsed,
              reasonCode: 'relay_mention',
              reason: `Relayed by @mention from ${participant.agent.displayName}.`,
            });
          }
          if (skippedRelay.length > 0) {
            this.publishSystemNotice(
              freshRoom,
              `已跳过当前暂不可发言的成员：${skippedRelay.join('、')}。`,
            );
          }
        }
      } else {
        const errorMessage = turnResult.error ?? 'Agent turn failed.';
        try {
          const errorMsg = this.messagesRepo.create({
            channelId: freshRoom.id,
            senderType: 'system',
            senderAgentId: null,
            content: `⚠️ ${participant.agent.displayName}（${turnResult.adapterId}）回复失败：${errorMessage}`,
            metadata: {
              adapterId: turnResult.adapterId,
              failureReason: turnResult.completion?.failureReason ?? 'error',
              ...(turnResult.runId !== null ? { runId: turnResult.runId } : {}),
            },
            createdAt: this.now(),
          });
          this.safePublish({
            event_type: 'message.created',
            workspace_id: freshRoom.workspaceId,
            channel_id: freshRoom.id,
            run_id: turnResult.runId ?? undefined,
            created_at: errorMsg.createdAt,
            payload: { message: errorMsg },
          });
        } catch {
          // Best-effort system error message persistence.
        }

        this.safePublish({
          event_type: 'group.turn_state',
          workspace_id: freshRoom.workspaceId,
          channel_id: freshRoom.id,
          run_id: turnResult.runId ?? undefined,
          payload: {
            channelId: freshRoom.id,
            state: 'failed',
            rosterAgentId: participant.agent.id,
            runId: turnResult.runId,
            sessionId: turnResult.sessionId,
            adapterId: turnResult.adapterId,
            error: errorMessage,
            failureReason: turnResult.completion?.failureReason ?? 'error',
            speakerId: participant.agent.id,
            reasonCode: speakerReasonCode,
            reason: speakerReason,
          },
        });
        break;
      }
    }

    if (!isCancelled()) {
      this.safePublish({
        event_type: 'group.turn_state',
        workspace_id: roomChannel.workspaceId,
        channel_id: roomChannel.id,
        created_at: this.now(),
        payload: {
          channelId: roomChannel.id,
          state: 'idle',
        },
      });
    }
  }

  abortAll(): void {
    this.disposed = true;
    for (const loopState of this.channelLoops.values()) {
      loopState.generation += 1;
      loopState.abortController?.abort();
      if (loopState.activeRunId !== null) {
        void this.driverRunService.abort(loopState.activeRunId).catch(() => {});
      }
    }
    this.router.abortAll();
  }

  async whenIdle(): Promise<void> {
    const loopPromises: Promise<void>[] = [];
    for (const loopState of this.channelLoops.values()) {
      if (loopState.runningPromise !== null) {
        loopPromises.push(loopState.runningPromise);
      }
    }
    await Promise.allSettled([...loopPromises, this.router.whenIdle()]);
  }
}
