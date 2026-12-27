import { randomUUID } from 'node:crypto';
import {
  type AdapterId,
  type Channel,
  type ChannelMember,
  type GroupRoom,
  type GroupRoomDetailResponse,
  IMAGE_ONLY_FALLBACK_CONTENT,
  type Message,
  type MessageAttachment,
  type MessageMetadata,
  parseAgentMentions,
  parseEveryoneMention,
  type PlannerChannel,
  PostChannelMessageRequestSchema,
  type PostChannelMessageResponse,
  type ReasoningEffort,
  type RemoveChannelMemberResponse,
  type RosterAgent,
  supportsPlannerMcp,
} from '@agent-delegate/contracts';
import { type DriverRunService, DriverRunServiceError } from '../runs/index.js';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type { ChannelMembersRepositoryPort as ChannelMembersRepository, ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type { MessagesRepositoryPort as MessagesRepository, RoomAgentSessionsRepositoryPort as RoomAgentSessionsRepository } from '../../ports/repositories.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import { buildAllGroupSessionIds, parseSkillMentions } from '../../domain/room/room-turn-prompt.js';
import type { WorktreeManager } from '../plans/worktree-manager.js';
import type { WorktreeSnapshotService } from '../plans/worktree-snapshot-service.js';
import type { ChannelAttachmentService } from '../workspaces/channel-attachment-service.js';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import type { DeltaEnvelopeRunner } from './delta-envelope.js';
import {
  createGroupOrPlannerChannel,
  deleteGroupOrPlannerChannel,
  ensureDirectWorktreeForChannel,
  getGroupChannelDetail,
  listGroupChannelMessages,
  listGroupChannels,
  updateGroupRoomRecord,
  updatePlannerOrGroupChannel,
} from './group-channel-crud.js';
import {
  addGroupMember,
  listGroupMembers,
  removeGroupMember,
  updateGroupMember,
} from './group-member-crud.js';
import { executeGroupOpenMausCycle } from './group-openmaus-cycle.js';
import type { GroupRouter } from './group-router.js';
import {
  availabilityReasonText,
  type ChannelLoopState,
  type GroupServiceContext,
  loadEnabledGroupParticipants,
  loadGroupChannelMemberEntries,
  maybeAutoTitleGroupOrChannel,
  publishGroupSystemNotice,
  requireEnabledGroupRosterAgent,
  requireGroupChannel,
  requireGroupRoomRecord,
  resolveGroupMemberAvailability,
  type TurnLoopTriggerContext,
} from './group-service-helpers.js';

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
    readonly adapterOverride?: AdapterId | null;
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
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly immediate?: boolean;
  readonly metadata?: Partial<MessageMetadata>;
}

export interface AbortChannelTurnResult {
  readonly channel: GroupRoom;
  readonly abortedRunIds: string[];
}

export class GroupService {
  readonly resolveAgentAvailability: GroupServiceOptions['resolveAgentAvailability'];
  private readonly ctx: GroupServiceContext;
  private readonly eventBus: EventBus;
  private readonly onPlannerMessage: GroupServiceOptions['onPlannerMessage'];
  private readonly hasActiveRoutingGroup: GroupServiceOptions['hasActiveRoutingGroup'];
  private readonly onChannelTurnIdle: GroupServiceOptions['onChannelTurnIdle'];

  private readonly channelLoops = new Map<string, ChannelLoopState>();
  private disposed = false;

  constructor(options: GroupServiceOptions) {
    this.resolveAgentAvailability = options.resolveAgentAvailability;
    this.eventBus = options.eventBus;
    void (options.isPlannerCompatibleAdapter ?? supportsPlannerMcp);
    this.onPlannerMessage = options.onPlannerMessage;
    this.hasActiveRoutingGroup = options.hasActiveRoutingGroup;
    this.onChannelTurnIdle = options.onChannelTurnIdle;

    const isStoreOpen = options.isStoreOpen ?? (() => true);
    this.ctx = {
      withTransaction: options.withTransaction ?? ((fn) => fn()),
      workspacesRepo: options.workspacesRepo,
      channelsRepo: options.channelsRepo,
      channelMembersRepo: options.channelMembersRepo,
      messagesRepo: options.messagesRepo,
      roomAgentSessionsRepo: options.roomAgentSessionsRepo,
      rosterAgentsRepo: options.rosterAgentsRepo,
      skillsIndexRepo: options.skillsIndexRepo,
      driverRunService: options.driverRunService,
      envelopeRunner: options.envelopeRunner,
      router: options.router,
      worktreeManager: options.worktreeManager,
      worktreeSnapshotService: options.worktreeSnapshotService,
      channelAttachments: options.channelAttachments,
      onEnsureDirectChannelWorktree: options.onEnsureDirectChannelWorktree,
      isStoreOpen,
      idGenerator: options.idGenerator ?? (() => `ch_${randomUUID()}`),
      now: options.now ?? (() => new Date().toISOString()),
      onBeforeDeletePlannerChannel: options.onBeforeDeletePlannerChannel,
      onBeforeDeleteChannel: options.onBeforeDeleteChannel,
      resolveAgentAvailability: this.resolveAgentAvailability,
      channelLoops: this.channelLoops,
      isDisposed: () => this.disposed,
      safePublish: (input) => this.safePublish(input),
    };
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
    if (this.disposed || !this.ctx.isStoreOpen()) {
      return;
    }
    try {
      this.eventBus.publish(input);
    } catch {
      // EventBus/SQLite store may close concurrently during shutdown.
    }
  }

  listChannels(workspaceId: string, rawQuery?: unknown): Channel[] {
    return listGroupChannels(this.ctx, workspaceId, rawQuery);
  }

  getChannelDetail(channelId: string): GroupRoomDetailResponse {
    return getGroupChannelDetail(this.ctx, channelId);
  }

  createChannel(workspaceId: string, rawInput: unknown): Channel {
    return createGroupOrPlannerChannel(this.ctx, workspaceId, rawInput);
  }

  async ensureDirectChannelWorktreeForChannel(channel: Channel): Promise<void> {
    return ensureDirectWorktreeForChannel(this.ctx, channel);
  }

  updateGroupRoom(channelId: string, rawPatch: unknown): GroupRoom {
    return updateGroupRoomRecord(this.ctx, channelId, rawPatch);
  }

  updateChannel(channelId: string, rawPatch: unknown): Channel {
    return updatePlannerOrGroupChannel(this.ctx, channelId, rawPatch);
  }

  async abortAndDisposeChannel(channelId: string): Promise<void> {
    const loopState = this.channelLoops.get(channelId);
    if (loopState !== undefined) {
      loopState.generation += 1;
      const activeAbort = loopState.abortController;
      const activeRunId = loopState.activeRunId;
      const runningPromise = loopState.runningPromise;
      const abortPromise =
        activeRunId !== null ? this.ctx.driverRunService.abort(activeRunId).catch(() => {}) : null;
      activeAbort?.abort();
      if (abortPromise !== null) {
        await abortPromise;
      }
      if (runningPromise !== null) {
        await runningPromise.catch(() => {});
      }
    }

    const agentIdsToDispose = new Set<string>();
    for (const session of this.ctx.roomAgentSessionsRepo.listByChannel(channelId)) {
      agentIdsToDispose.add(session.rosterAgentId);
    }
    for (const member of this.ctx.channelMembersRepo.listByChannel(channelId)) {
      agentIdsToDispose.add(member.rosterAgentId);
    }
    for (const agentId of agentIdsToDispose) {
      for (const grpSessId of buildAllGroupSessionIds(channelId, agentId)) {
        await this.ctx.driverRunService.disposeSession(grpSessId);
      }
    }
    await this.ctx.router.disposeRoom(channelId);
    this.channelLoops.delete(channelId);
  }

  async deleteChannel(channelId: string): Promise<{ id: string; deleted: true }> {
    return deleteGroupOrPlannerChannel(this.ctx, channelId);
  }

  listMembers(channelId: string): ChannelMember[] {
    return listGroupMembers(this.ctx, channelId);
  }

  addMember(channelId: string, rawInput: unknown): ChannelMember {
    return addGroupMember(this.ctx, channelId, rawInput);
  }

  updateMember(channelId: string, agentId: string, rawPatch: unknown): ChannelMember {
    return updateGroupMember(this.ctx, channelId, agentId, rawPatch);
  }

  async removeMember(channelId: string, agentId: string): Promise<RemoveChannelMemberResponse> {
    return removeGroupMember(this.ctx, channelId, agentId);
  }

  listMessages(channelId: string, rawQuery?: unknown): Message[] {
    return listGroupChannelMessages(this.ctx, channelId, rawQuery);
  }

  validateMessageAttachments(
    channelId: string,
    attachmentIds: readonly string[] | undefined,
  ): void {
    if (attachmentIds === undefined || attachmentIds.length === 0) {
      return;
    }
    if (this.ctx.channelAttachments === undefined) {
      throw new DaemonServiceError(
        503,
        'ATTACHMENTS_UNAVAILABLE',
        'Channel attachment service is not wired in this daemon build.',
      );
    }
    this.ctx.channelAttachments.resolveAttachments(channelId, attachmentIds);
  }

  async postMessage(
    channelId: string,
    rawInput: unknown,
    internalOpts?: PostChannelMessageInternalOptions,
  ): Promise<PostChannelMessageResponse> {
    const channel = requireGroupChannel(this.ctx, channelId);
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
      if (this.ctx.channelAttachments === undefined) {
        throw new DaemonServiceError(
          503,
          'ATTACHMENTS_UNAVAILABLE',
          'Channel attachment service is not wired in this daemon build.',
        );
      }
      resolvedAttachments = this.ctx.channelAttachments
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
      this.ctx.skillsIndexRepo !== undefined
        ? this.ctx.skillsIndexRepo.list().filter((s) => s.enabled !== false)
        : [];
    const mentionedSkillIds =
      !isDirector && enabledSkills.length > 0
        ? parseSkillMentions(messageContent, enabledSkills, input.mentionedSkillIds)
        : [];

    if (channel.type === 'planner') {
      const triggerTurnLoop = input.triggerTurnLoop !== false && !isDirector;
      const mentionedAgentIds = isDirector
        ? []
        : parseAgentMentions(
            messageContent,
            this.ctx.rosterAgentsRepo.list(),
            input.mentionedAgentIds,
          );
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
            this.ctx.rosterAgentsRepo.list({ enabledOnly: true }).length > 0;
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
          requireEnabledGroupRosterAgent(this.ctx, effectiveRoleId);
        }
      }
      const message = this.ctx.messagesRepo.create({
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
        createdAt: this.ctx.now(),
      });
      this.safePublish({
        event_type: 'message.created',
        workspace_id: channel.workspaceId,
        channel_id: channel.id,
        created_at: message.createdAt,
        payload: { message },
      });
      if (!isDirector && message.metadata.offstage !== true) {
        maybeAutoTitleGroupOrChannel(this.ctx, channel.id, { requireAgentReply: false });
      }
      const latestChannel =
        (this.ctx.channelsRepo.findById(channel.id) as PlannerChannel | null) ?? channel;
      const forwardedRoleId =
        mentionedTargetId ?? (internalOpts?.roleId !== undefined ? internalOpts.roleId : undefined);
      const forwardedAdapterOverride =
        internalOpts?.adapterOverride !== undefined
          ? internalOpts.adapterOverride
          : input.adapterOverride;
      const forwardedModelOverride =
        internalOpts?.modelOverride !== undefined
          ? internalOpts.modelOverride
          : input.modelOverride;
      const forwardedEffortOverride =
        internalOpts?.effortOverride !== undefined
          ? internalOpts.effortOverride
          : input.effortOverride;
      const triggeredTurnLoop =
        triggerTurnLoop && this.onPlannerMessage !== undefined
          ? Boolean(
              await this.onPlannerMessage({
                channel: latestChannel,
                message,
                triggerTurnLoop,
                ...(forwardedRoleId !== undefined ? { roleId: forwardedRoleId } : {}),
                ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
                ...(forwardedAdapterOverride !== undefined
                  ? { adapterOverride: forwardedAdapterOverride }
                  : {}),
                ...(forwardedModelOverride !== undefined
                  ? { modelOverride: forwardedModelOverride }
                  : {}),
                ...(forwardedEffortOverride !== undefined
                  ? { effortOverride: forwardedEffortOverride }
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

    const participants = loadEnabledGroupParticipants(this.ctx, channel.id);
    const availableParticipants = participants.filter(
      (participant) => resolveGroupMemberAvailability(this.ctx, participant.agent).available,
    );
    const mentionedEveryone = isDirector ? false : parseEveryoneMention(messageContent);
    const mentionedAgentIds = isDirector
      ? []
      : parseAgentMentions(messageContent, participants, input.mentionedAgentIds);
    const allMemberAgents = loadGroupChannelMemberEntries(this.ctx, channel.id)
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
    const now = this.ctx.now();

    const message = this.ctx.messagesRepo.create({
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
      maybeAutoTitleGroupOrChannel(this.ctx, channel.id, { requireAgentReply: false });
    }

    const shouldTrigger =
      !isDirector && input.triggerTurnLoop !== false && availableParticipants.length > 0;
    if (!isDirector && input.triggerTurnLoop !== false && disabledMentioned.length > 0) {
      publishGroupSystemNotice(
        this.ctx,
        channel,
        `已跳过当前暂不可发言的成员：${disabledMentioned
          .map((agent) => `${agent.displayName}（已停用）`)
          .join('、')}。`,
      );
    }
    if (!isDirector && input.triggerTurnLoop !== false && availableParticipants.length === 0) {
      const memberEntries = loadGroupChannelMemberEntries(this.ctx, channel.id);
      const details =
        memberEntries.length === 0
          ? '房间还没有成员'
          : memberEntries
              .map((entry) => {
                const availability =
                  entry.agent === null
                    ? { available: false, reason: 'missing' }
                    : resolveGroupMemberAvailability(this.ctx, entry.agent);
                return `${entry.agent?.displayName ?? '未知成员'}（${availabilityReasonText(availability.reason)}）`;
              })
              .join('、');
      publishGroupSystemNotice(
        this.ctx,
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
    if (this.disposed || !this.ctx.isStoreOpen() || this.onChannelTurnIdle === undefined) {
      return;
    }
    if (this.isChannelBusy(channelId)) {
      return;
    }
    void Promise.resolve(this.onChannelTurnIdle(channelId)).catch(() => {
      // Keep queue drain errors isolated from turn loop lifecycle.
    });
  }

  async abortChannelTurn(channelId: string): Promise<AbortChannelTurnResult> {
    const room = requireGroupRoomRecord(this.ctx, channelId);
    const abortedRunIds: string[] = [];
    const loopState = this.channelLoops.get(room.id);

    if (loopState !== undefined) {
      loopState.generation += 1;
      const capturedGeneration = loopState.generation;
      const capturedAbortController = loopState.abortController;
      const capturedRunningPromise = loopState.runningPromise;
      const activeRunId = loopState.activeRunId;
      if (activeRunId !== null) {
        const abortPromise = this.ctx.driverRunService.abort(activeRunId);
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
        !this.ctx.isStoreOpen() ||
        loopState.generation !== capturedGeneration ||
        this.channelLoops.get(room.id) !== loopState
      ) {
        const latest = this.ctx.isStoreOpen() ? this.ctx.channelsRepo.findById(room.id) : null;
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
      created_at: this.ctx.now(),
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

  resumeGroupFromSteer(
    channelId: string,
    prompt: string,
    opts?: {
      readonly modelOverride?: string | null;
      readonly effortOverride?: ReasoningEffort | null;
    },
  ): PostChannelMessageResponse {
    const room = requireGroupRoomRecord(this.ctx, channelId);
    const participants = loadEnabledGroupParticipants(this.ctx, room.id);
    const mentionedEveryone = parseEveryoneMention(prompt);
    const mentionedAgentIds = parseAgentMentions(prompt, participants);
    const mentionedSkillIds =
      this.ctx.skillsIndexRepo !== undefined
        ? parseSkillMentions(
            prompt,
            this.ctx.skillsIndexRepo.list().filter((s) => s.enabled !== false),
          )
        : [];
    const now = this.ctx.now();

    const message = this.ctx.messagesRepo.create({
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
    if (this.disposed || !this.ctx.isStoreOpen()) {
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
      void this.ctx.driverRunService.abort(prevRunId).catch(() => {});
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
        !this.ctx.isStoreOpen()
      ) {
        return;
      }
      await executeGroupOpenMausCycle({
        ctx: this.ctx,
        channelId,
        myGen,
        loopState,
        controller,
        triggerContext,
      });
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
        if (!this.disposed && this.ctx.isStoreOpen() && myGen === loopState.generation) {
          this.notifyChannelTurnIdle(channelId);
        }
      });

    loopState.runningPromise = runPromise;
  }

  abortAll(): void {
    this.disposed = true;
    for (const loopState of this.channelLoops.values()) {
      loopState.generation += 1;
      loopState.abortController?.abort();
      if (loopState.activeRunId !== null) {
        void this.ctx.driverRunService.abort(loopState.activeRunId).catch(() => {});
      }
    }
    this.ctx.router.abortAll();
  }

  async whenIdle(): Promise<void> {
    const loopPromises: Promise<void>[] = [];
    for (const loopState of this.channelLoops.values()) {
      if (loopState.runningPromise !== null) {
        loopPromises.push(loopState.runningPromise);
      }
    }
    await Promise.allSettled([...loopPromises, this.ctx.router.whenIdle()]);
  }
}
