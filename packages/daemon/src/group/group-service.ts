import { randomUUID } from 'node:crypto';
import {
  AddChannelMemberRequestSchema,
  type Channel,
  type ChannelMember,
  ContinueGroupRoomRequestSchema,
  type ContinueGroupRoomResponse,
  CreateChannelRequestSchema,
  DEFAULT_GROUP_MAX_AUTO_TURNS,
  DEFAULT_ROOM_MODE,
  DirectorInstructionSchema,
  EntityIdSchema,
  type GroupRoom,
  type GroupRoomDetailResponse,
  ListChannelMessagesQuerySchema,
  ListChannelsQuerySchema,
  MAX_CHANNEL_MESSAGES_LIMIT,
  type Message,
  type PauseGroupRoomResponse,
  type PlannerChannel,
  PostChannelMessageRequestSchema,
  type PostChannelMessageResponse,
  PostDirectorInstructionRequestSchema,
  type PostDirectorInstructionResponse,
  type RemoveChannelMemberResponse,
  type RosterAgent,
  UpdateChannelMemberRequestSchema,
  UpdateGroupRoomRequestSchema,
  UpdatePlannerChannelRequestSchema,
  type Workspace,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import type {
  ChannelMembersRepository,
  ChannelsRepository,
  MessagesRepository,
  RoomAgentSessionsRepository,
  UpdateChannelInput,
} from '../db/repositories/channels.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import { type DriverRunService, DriverRunServiceError } from '../server/driver-run-service.js';
import { BUILTIN_ROOM_TEMPLATES } from '../services/builtin-presets.js';
import {
  DaemonServiceError,
  isSqliteForeignKeyError,
  isSqliteUniqueError,
} from '../services/service-errors.js';
import {
  buildGroupSessionId,
  type DeltaEnvelopeRunner,
  type GroupParticipant,
  parseAgentMentions,
  parseSkillMentions,
} from './delta-envelope.js';
import type { GroupRouter } from './group-router.js';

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
  readonly isStoreOpen?: () => boolean;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
  readonly onPlannerMessage?: (input: {
    readonly channel: PlannerChannel;
    readonly message: Message;
    readonly triggerTurnLoop: boolean;
  }) => Promise<boolean> | boolean;
  readonly onBeforeDeletePlannerChannel?: (channel: PlannerChannel) => Promise<void>;
}

interface ChannelLoopState {
  generation: number;
  runningPromise: Promise<void> | null;
  abortController: AbortController | null;
  activeRunId: string | null;
}

interface TurnLoopTriggerContext {
  readonly mentionedAgentIds: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly isFirstTurnAfterTrigger: boolean;
}

const RECENT_ROUTING_MESSAGES_LIMIT = 30;

/**
 * Coordinates Channel & Member CRUD, GroupRoom messaging (`@mention` parsing & `🎬` Director cues),
 * sequential per-channel turn loops via `GroupRouter` + `DeltaEnvelopeRunner`, `continue`/`pause`,
 * and clean shutdown draining.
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
  private readonly isStoreOpen: () => boolean;
  private readonly idGenerator: () => string;
  private readonly now: () => string;
  private readonly onPlannerMessage: GroupServiceOptions['onPlannerMessage'];
  private readonly onBeforeDeletePlannerChannel: GroupServiceOptions['onBeforeDeletePlannerChannel'];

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
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.idGenerator = options.idGenerator ?? (() => `ch_${randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
    this.onPlannerMessage = options.onPlannerMessage;
    this.onBeforeDeletePlannerChannel = options.onBeforeDeletePlannerChannel;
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
        participants.push({ agent, roleInRoom: row.roleInRoom });
      }
    }
    return participants;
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

  private safeUpdateGroupRoomInDb(channelId: string, patch: UpdateChannelInput): GroupRoom | null {
    if (this.disposed || !this.isStoreOpen()) {
      return null;
    }
    try {
      const updated = this.channelsRepo.update(channelId, {
        ...patch,
        updatedAt: patch.updatedAt ?? this.now(),
      });
      return updated !== null && updated.type === 'group' ? updated : null;
    } catch {
      return null;
    }
  }

  listChannels(workspaceId: string, rawQuery?: unknown): Channel[] {
    const ws = this.requireWorkspace(workspaceId);
    if (rawQuery === undefined) {
      return this.channelsRepo.listByWorkspace(ws.id);
    }
    const parsed = ListChannelsQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list channels query.', {
        details: parsed.error.issues,
      });
    }
    return this.channelsRepo.listByWorkspace(ws.id, parsed.data.type);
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

    if (input.type === 'planner') {
      if (input.plannerAgentId !== undefined && input.plannerAgentId !== null) {
        this.requireEnabledRosterAgent(input.plannerAgentId);
      }
      const channel = this.channelsRepo.create({
        id,
        workspaceId: ws.id,
        type: 'planner',
        title: input.title,
        plannerAgentId: input.plannerAgentId ?? null,
        activePlanId: null,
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

    let template = undefined;
    if (input.templateId !== undefined && input.templateId !== null) {
      template = BUILTIN_ROOM_TEMPLATES.find((tpl) => tpl.id === input.templateId);
      if (template === undefined) {
        throw new DaemonServiceError(
          400,
          'UNKNOWN_TEMPLATE',
          `Unknown room template "${input.templateId}".`,
        );
      }
    }

    const roomMode = input.roomMode ?? template?.roomMode ?? DEFAULT_ROOM_MODE;
    const scenarioPrompt =
      input.scenarioPrompt !== undefined
        ? input.scenarioPrompt
        : (template?.scenarioPrompt ?? null);
    const maxAutoTurns =
      input.maxAutoTurns ?? template?.maxAutoTurns ?? DEFAULT_GROUP_MAX_AUTO_TURNS;

    const initialMembers = input.members ?? [];
    const seenAgentIds = new Set<string>();
    const validatedMembers: Array<{ readonly rosterAgentId: string; readonly roleInRoom: string | null }> = [];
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

    const { channel, createdMembers } = this.withTransaction(() => {
      const createdChannel = this.channelsRepo.create({
        id,
        workspaceId: ws.id,
        type: 'group',
        title: input.title,
        roomMode,
        scenarioPrompt,
        maxAutoTurns,
        autoTurnsRemaining: maxAutoTurns,
        isPausedForUser: false,
        templateId: template?.id ?? null,
        createdAt: now,
        updatedAt: now,
      }) as GroupRoom;

      const addedMembers: ChannelMember[] = [];
      for (const m of validatedMembers) {
        addedMembers.push(
          this.channelMembersRepo.add({
            channelId: createdChannel.id,
            rosterAgentId: m.rosterAgentId,
            roleInRoom: m.roleInRoom,
            addedAt: now,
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

  updateGroupRoom(channelId: string, rawPatch: unknown): GroupRoom {
    const existing = this.requireGroupRoom(channelId);
    const parsed = UpdateGroupRoomRequestSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update group room request.', {
        details: parsed.error.issues,
      });
    }

    const patch = parsed.data;
    const nextMaxAutoTurns = patch.maxAutoTurns ?? existing.maxAutoTurns;
    const clampedRemaining = Math.min(existing.autoTurnsRemaining, nextMaxAutoTurns);
    const updatedAt = this.now();

    if (patch.isPausedForUser === true) {
      const loopState = this.channelLoops.get(existing.id);
      if (loopState !== undefined) {
        loopState.generation += 1;
        const activeRunId = loopState.activeRunId;
        const abortController = loopState.abortController;
        if (activeRunId !== null) {
          const abortPromise = this.driverRunService.abort(activeRunId).catch(() => {});
          abortController?.abort();
          void abortPromise;
        } else {
          abortController?.abort();
        }
      }
    }

    const updated = this.channelsRepo.update(existing.id, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.roomMode !== undefined ? { roomMode: patch.roomMode } : {}),
      ...(patch.scenarioPrompt !== undefined ? { scenarioPrompt: patch.scenarioPrompt } : {}),
      ...(patch.maxAutoTurns !== undefined
        ? { maxAutoTurns: nextMaxAutoTurns, autoTurnsRemaining: clampedRemaining }
        : {}),
      ...(patch.isPausedForUser !== undefined ? { isPausedForUser: patch.isPausedForUser } : {}),
      updatedAt,
    }) as GroupRoom | null;

    if (updated === null) {
      throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${existing.id}" not found.`);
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
      for (const groupOnlyKey of ['roomMode', 'scenarioPrompt', 'maxAutoTurns', 'isPausedForUser']) {
        if (record[groupOnlyKey] !== undefined) {
          throw new DaemonServiceError(
            400,
            'INVALID_CHANNEL_TYPE',
            `Channel "${existing.id}" is a planner channel; field "${groupOnlyKey}" is only valid for group rooms.`,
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
      const agent = this.requireEnabledRosterAgent(patch.plannerAgentId);
      if (agent.adapterId === 'pi') {
        throw new DaemonServiceError(
          400,
          'INVALID_PLANNER_AGENT',
          `RosterAgent "${agent.id}" uses adapter "pi" which cannot serve as a Planner.`,
        );
      }
    }

    const updatedAt = this.now();
    const updated = this.channelsRepo.update(existing.id, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.plannerAgentId !== undefined ? { plannerAgentId: patch.plannerAgentId } : {}),
      updatedAt,
    }) as PlannerChannel | null;

    if (updated === null) {
      throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${existing.id}" not found.`);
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
      await this.driverRunService.disposeSession(buildGroupSessionId(channelId, agentId));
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

    if (channel.type === 'planner' && this.onBeforeDeletePlannerChannel !== undefined) {
      await this.onBeforeDeletePlannerChannel(channel);
    }

    let deleted: boolean;
    try {
      deleted = this.channelsRepo.delete(channel.id);
    } catch (err) {
      if (isSqliteForeignKeyError(err)) {
        throw new DaemonServiceError(
          409,
          'CHANNEL_IN_USE',
          `Channel "${channel.id}" is still referenced by requirement cards or execution plans.`,
          { cause: err },
        );
      }
      throw err;
    }

    if (!deleted) {
      throw new DaemonServiceError(404, 'CHANNEL_NOT_FOUND', `Channel "${channel.id}" not found.`);
    }

    for (const agentId of agentIdsToDispose) {
      await this.driverRunService.disposeSession(buildGroupSessionId(channel.id, agentId));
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

    let member: ChannelMember;
    try {
      member = this.channelMembersRepo.add({
        channelId: room.id,
        rosterAgentId: agent.id,
        roleInRoom: parsed.data.roleInRoom ?? null,
        addedAt: this.now(),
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
    await this.driverRunService.disposeSession(buildGroupSessionId(room.id, validAgentId));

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
    if (rawQuery === undefined) {
      return this.messagesRepo.listByChannel(channel.id);
    }
    const parsed = ListChannelMessagesQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list channel messages query.', {
        details: parsed.error.issues,
      });
    }

    if (parsed.data.afterId !== undefined) {
      return this.messagesRepo.listAfterId(
        channel.id,
        parsed.data.afterId,
        parsed.data.limit ?? MAX_CHANNEL_MESSAGES_LIMIT,
      );
    }
    if (parsed.data.limit !== undefined) {
      return this.messagesRepo.listRecent(channel.id, parsed.data.limit);
    }
    return this.messagesRepo.listByChannel(channel.id);
  }

  async postMessage(channelId: string, rawInput: unknown): Promise<PostChannelMessageResponse> {
    const channel = this.requireChannel(channelId);
    const parsed = PostChannelMessageRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid post message request.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    if (input.senderType === 'director') {
      if (channel.type !== 'group') {
        throw new DaemonServiceError(
          400,
          'INVALID_CHANNEL_TYPE',
          `Director cues are only allowed on "group" channels; "${channel.id}" is "${channel.type}".`,
        );
      }
      const message = this.messagesRepo.create({
        channelId: channel.id,
        senderType: 'director',
        senderAgentId: null,
        content: input.content,
        metadata: {},
        createdAt: this.now(),
      });
      this.safePublish({
        event_type: 'message.created',
        workspace_id: channel.workspaceId,
        channel_id: channel.id,
        created_at: message.createdAt,
        payload: { message },
      });

      const participants = this.loadEnabledParticipants(channel.id);
      let activeRoom: GroupRoom = channel;
      const shouldTrigger = input.triggerTurnLoop === true && participants.length > 0;
      if (shouldTrigger) {
        if (channel.isPausedForUser || channel.autoTurnsRemaining <= 0) {
          const nextRemaining =
            channel.autoTurnsRemaining > 0 ? channel.autoTurnsRemaining : channel.maxAutoTurns;
          const resumedAt = this.now();
          activeRoom = (this.channelsRepo.update(channel.id, {
            autoTurnsRemaining: nextRemaining,
            isPausedForUser: false,
            updatedAt: resumedAt,
          }) ?? channel) as GroupRoom;
          this.safePublish({
            event_type: 'group.resumed',
            workspace_id: activeRoom.workspaceId,
            channel_id: activeRoom.id,
            created_at: resumedAt,
            payload: {
              channelId: activeRoom.id,
              autoTurnsRemaining: activeRoom.autoTurnsRemaining,
            },
          });
        }
        this.scheduleTurnLoop(activeRoom.id, {
          mentionedAgentIds: [],
          isFirstTurnAfterTrigger: true,
        });
      }

      return {
        message,
        triggeredTurnLoop: shouldTrigger,
        mentionedAgentIds: [],
        autoTurnsRemaining: activeRoom.autoTurnsRemaining,
      };
    }

    // senderType === 'user'
    const mentionedSkillIds =
      this.skillsIndexRepo !== undefined
        ? parseSkillMentions(input.content, this.skillsIndexRepo.list(), input.mentionedSkillIds)
        : [];

    if (channel.type === 'planner') {
      const message = this.messagesRepo.create({
        channelId: channel.id,
        senderType: 'user',
        senderAgentId: null,
        content: input.content,
        metadata: mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {},
        createdAt: this.now(),
      });
      this.safePublish({
        event_type: 'message.created',
        workspace_id: channel.workspaceId,
        channel_id: channel.id,
        created_at: message.createdAt,
        payload: { message },
      });
      const triggerTurnLoop = input.triggerTurnLoop !== false;
      const triggeredTurnLoop =
        this.onPlannerMessage !== undefined
          ? Boolean(
              await this.onPlannerMessage({
                channel,
                message,
                triggerTurnLoop,
              }),
            )
          : false;
      return {
        message,
        triggeredTurnLoop,
        mentionedAgentIds: [],
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
        autoTurnsRemaining: null,
      };
    }

    // GroupRoom user message
    const participants = this.loadEnabledParticipants(channel.id);
    const mentionedAgentIds = parseAgentMentions(input.content, participants, input.mentionedAgentIds);
    const now = this.now();

    const message = this.messagesRepo.create({
      channelId: channel.id,
      senderType: 'user',
      senderAgentId: null,
      content: input.content,
      metadata: {
        ...(mentionedAgentIds.length > 0 ? { mentionedAgentIds } : {}),
        ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
      },
      createdAt: now,
    });

    const updatedRoom = (this.channelsRepo.update(channel.id, {
      autoTurnsRemaining: channel.maxAutoTurns,
      isPausedForUser: false,
      updatedAt: now,
    }) ?? channel) as GroupRoom;

    this.safePublish({
      event_type: 'message.created',
      workspace_id: updatedRoom.workspaceId,
      channel_id: updatedRoom.id,
      created_at: message.createdAt,
      payload: { message },
    });

    const shouldTrigger = input.triggerTurnLoop !== false && participants.length > 0;
    if (shouldTrigger) {
      // Pre-warm L1 router asynchronously while Turn 1 (@mention L0) executes so Turn 2 hits warm pool.
      if (participants.length >= 2 && mentionedAgentIds.length > 0) {
        void this.router.warmupRoom(updatedRoom.id).catch(() => {});
      }
      this.scheduleTurnLoop(updatedRoom.id, {
        mentionedAgentIds,
        mentionedSkillIds,
        isFirstTurnAfterTrigger: true,
      });
    }

    return {
      message,
      triggeredTurnLoop: shouldTrigger,
      mentionedAgentIds,
      ...(mentionedSkillIds.length > 0 ? { mentionedSkillIds } : {}),
      autoTurnsRemaining: updatedRoom.autoTurnsRemaining,
    };
  }

  async postDirectorInstruction(
    channelId: string,
    rawInput: unknown,
  ): Promise<PostDirectorInstructionResponse> {
    const room = this.requireGroupRoom(channelId);
    const parsed = PostDirectorInstructionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(
        400,
        'INVALID_BODY',
        'Invalid director instruction request.',
        { details: parsed.error.issues },
      );
    }

    const message = this.messagesRepo.create({
      channelId: room.id,
      senderType: 'director',
      senderAgentId: null,
      content: parsed.data.content,
      metadata: {},
      createdAt: this.now(),
    });

    this.safePublish({
      event_type: 'message.created',
      workspace_id: room.workspaceId,
      channel_id: room.id,
      created_at: message.createdAt,
      payload: { message },
    });

    const participants = this.loadEnabledParticipants(room.id);
    const shouldTrigger = parsed.data.triggerTurnLoop === true && participants.length > 0;

    if (shouldTrigger) {
      let activeRoom: GroupRoom = room;
      if (room.isPausedForUser || room.autoTurnsRemaining <= 0) {
        const nextRemaining =
          room.autoTurnsRemaining > 0 ? room.autoTurnsRemaining : room.maxAutoTurns;
        const resumedAt = this.now();
        activeRoom = (this.channelsRepo.update(room.id, {
          autoTurnsRemaining: nextRemaining,
          isPausedForUser: false,
          updatedAt: resumedAt,
        }) ?? room) as GroupRoom;
        this.safePublish({
          event_type: 'group.resumed',
          workspace_id: activeRoom.workspaceId,
          channel_id: activeRoom.id,
          created_at: resumedAt,
          payload: {
            channelId: activeRoom.id,
            autoTurnsRemaining: activeRoom.autoTurnsRemaining,
          },
        });
      }
      this.scheduleTurnLoop(activeRoom.id, {
        mentionedAgentIds: [],
        isFirstTurnAfterTrigger: true,
      });
    }

    return {
      message: DirectorInstructionSchema.parse(message),
      triggeredTurnLoop: shouldTrigger,
    };
  }

  async continueGroupRoom(
    channelId: string,
    rawInput?: unknown,
  ): Promise<ContinueGroupRoomResponse> {
    const room = this.requireGroupRoom(channelId);
    const parsed = ContinueGroupRoomRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid continue group room request.', {
        details: parsed.error.issues,
      });
    }

    const participants = this.loadEnabledParticipants(room.id);
    if (participants.length === 0) {
      throw new DaemonServiceError(
        409,
        'NO_ENABLED_MEMBERS',
        `GroupRoom "${room.id}" has no enabled members.`,
      );
    }

    const nextTurns = parsed.data?.turns ?? room.maxAutoTurns;
    const nextMax = Math.max(room.maxAutoTurns, nextTurns);
    const updated = this.channelsRepo.update(room.id, {
      maxAutoTurns: nextMax,
      autoTurnsRemaining: nextTurns,
      isPausedForUser: false,
      updatedAt: this.now(),
    }) as GroupRoom;

    this.safePublish({
      event_type: 'group.resumed',
      workspace_id: updated.workspaceId,
      channel_id: updated.id,
      created_at: updated.updatedAt,
      payload: {
        channelId: updated.id,
        autoTurnsRemaining: updated.autoTurnsRemaining,
      },
    });

    this.scheduleTurnLoop(updated.id, {
      mentionedAgentIds: [],
      isFirstTurnAfterTrigger: true,
    });

    return {
      channel: updated,
      triggeredTurnLoop: true,
    };
  }

  async pauseGroupRoom(channelId: string): Promise<PauseGroupRoomResponse> {
    const room = this.requireGroupRoom(channelId);
    const updated = this.channelsRepo.update(room.id, {
      isPausedForUser: true,
      updatedAt: this.now(),
    }) as GroupRoom;

    const abortedRunIds: string[] = [];
    const loopState = this.channelLoops.get(room.id);
    if (loopState !== undefined) {
      loopState.generation += 1;
      const capturedGeneration = loopState.generation;
      const capturedAbortController = loopState.abortController;
      const activeRunId = loopState.activeRunId;
      if (activeRunId !== null) {
        const abortPromise = this.driverRunService.abort(activeRunId);
        // Initiate driver abort FIRST so DriverRunService.abort claims record.abortPromise
        // (preserving abortedRunIds), then abort the captured controller immediately.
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
        this.disposed ||
        !this.isStoreOpen() ||
        loopState.generation !== capturedGeneration ||
        this.channelLoops.get(room.id) !== loopState
      ) {
        const latest = this.isStoreOpen() ? this.channelsRepo.findById(room.id) : null;
        return {
          channel: latest !== null && latest.type === 'group' ? latest : updated,
          abortedRunIds,
        };
      }
    }

    this.safePublish({
      event_type: 'group.paused_for_user',
      workspace_id: updated.workspaceId,
      channel_id: updated.id,
      created_at: updated.updatedAt,
      payload: {
        channelId: updated.id,
        reason: 'Paused by user.',
        autoTurnsRemaining: updated.autoTurnsRemaining,
      },
    });

    this.safePublish({
      event_type: 'group.turn_state',
      workspace_id: updated.workspaceId,
      channel_id: updated.id,
      created_at: updated.updatedAt,
      payload: {
        channelId: updated.id,
        state: 'idle',
        autoTurnsRemaining: updated.autoTurnsRemaining,
      },
    });

    return {
      channel: updated,
      abortedRunIds,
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
      await this.runTurnLoop(channelId, myGen, loopState, controller, triggerContext);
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
      });

    loopState.runningPromise = runPromise;
  }

  private async runTurnLoop(
    channelId: string,
    myGen: number,
    loopState: ChannelLoopState,
    controller: AbortController,
    triggerContext: TurnLoopTriggerContext,
  ): Promise<void> {
    let isFirstTurnAfterTrigger = triggerContext.isFirstTurnAfterTrigger;
    let pendingMentions = triggerContext.mentionedAgentIds;
    let pendingSkillIds = triggerContext.mentionedSkillIds ?? [];

    const isCancelled = (): boolean =>
      this.disposed ||
      myGen !== loopState.generation ||
      controller.signal.aborted ||
      !this.isStoreOpen();

    while (!isCancelled()) {
      const roomChannel = this.channelsRepo.findById(channelId);
      if (roomChannel === null || roomChannel.type !== 'group') {
        break;
      }
      const workspace = this.workspacesRepo.findById(roomChannel.workspaceId);
      if (workspace === null) {
        break;
      }

      const participants = this.loadEnabledParticipants(roomChannel.id);
      const recentMessages = this.messagesRepo.listRecent(
        roomChannel.id,
        RECENT_ROUTING_MESSAGES_LIMIT,
      );

      const turnSkillIds = isFirstTurnAfterTrigger ? pendingSkillIds : [];
      const routeResult = await this.router.route({
        room: roomChannel,
        enabledMembers: participants,
        recentMessages,
        latestMessage: recentMessages[recentMessages.length - 1] ?? null,
        mentionedAgentIds: isFirstTurnAfterTrigger ? pendingMentions : [],
        isFirstTurnAfterTrigger,
      });
      isFirstTurnAfterTrigger = false;
      pendingMentions = [];
      pendingSkillIds = [];

      if (isCancelled()) {
        break;
      }

      this.safePublish({
        event_type: 'group.routing_decision',
        workspace_id: roomChannel.workspaceId,
        channel_id: roomChannel.id,
        payload: {
          channelId: roomChannel.id,
          tier: routeResult.tier,
          decision: routeResult.decision,
          autoTurnsRemaining: roomChannel.autoTurnsRemaining,
          ...(routeResult.adapterId !== undefined ? { adapterId: routeResult.adapterId } : {}),
          ...(routeResult.latencyMs !== undefined ? { latencyMs: routeResult.latencyMs } : {}),
        },
      });

      if (
        routeResult.decision.shouldPauseForUser ||
        routeResult.decision.nextSpeakerIds.length === 0
      ) {
        const paused =
          this.safeUpdateGroupRoomInDb(roomChannel.id, { isPausedForUser: true }) ?? roomChannel;
        this.safePublish({
          event_type: 'group.paused_for_user',
          workspace_id: roomChannel.workspaceId,
          channel_id: roomChannel.id,
          payload: {
            channelId: roomChannel.id,
            reason: routeResult.decision.reason,
            autoTurnsRemaining: paused.autoTurnsRemaining,
          },
        });
        this.safePublish({
          event_type: 'group.turn_state',
          workspace_id: roomChannel.workspaceId,
          channel_id: roomChannel.id,
          payload: {
            channelId: roomChannel.id,
            state: 'idle',
            autoTurnsRemaining: paused.autoTurnsRemaining,
          },
        });
        break;
      }

      let abortedOrPausedDuringBatch = false;
      for (const speakerId of routeResult.decision.nextSpeakerIds) {
        if (isCancelled()) {
          abortedOrPausedDuringBatch = true;
          break;
        }

        const freshRoom = this.channelsRepo.findById(roomChannel.id);
        if (freshRoom === null || freshRoom.type !== 'group' || freshRoom.isPausedForUser) {
          abortedOrPausedDuringBatch = true;
          break;
        }

        if (freshRoom.autoTurnsRemaining <= 0) {
          const paused =
            this.safeUpdateGroupRoomInDb(freshRoom.id, { isPausedForUser: true }) ?? freshRoom;
          this.safePublish({
            event_type: 'group.paused_for_user',
            workspace_id: freshRoom.workspaceId,
            channel_id: freshRoom.id,
            payload: {
              channelId: freshRoom.id,
              reason: 'Auto-turn limit reached.',
              autoTurnsRemaining: paused.autoTurnsRemaining,
            },
          });
          this.safePublish({
            event_type: 'group.turn_state',
            workspace_id: freshRoom.workspaceId,
            channel_id: freshRoom.id,
            payload: {
              channelId: freshRoom.id,
              state: 'idle',
              autoTurnsRemaining: paused.autoTurnsRemaining,
            },
          });
          abortedOrPausedDuringBatch = true;
          break;
        }

        const latestParticipants = this.loadEnabledParticipants(freshRoom.id);
        const participant = latestParticipants.find((p) => p.agent.id === speakerId);
        if (participant === undefined) {
          continue;
        }

        const nextRemaining = Math.max(0, freshRoom.autoTurnsRemaining - 1);
        const decrementedRoom = this.safeUpdateGroupRoomInDb(freshRoom.id, {
          autoTurnsRemaining: nextRemaining,
        });
        if (decrementedRoom === null) {
          abortedOrPausedDuringBatch = true;
          break;
        }

        const sessionId = buildGroupSessionId(decrementedRoom.id, participant.agent.id);
        const agentNamesById = this.buildAgentNamesMap(latestParticipants);

        let turnResult;
        try {
          turnResult = await this.envelopeRunner.runTurn({
            room: decrementedRoom,
            workspace,
            agent: participant.agent,
            roleInRoom: participant.roleInRoom,
            participants: latestParticipants,
            agentNamesById,
            ...(turnSkillIds.length > 0 ? { transientSkillIds: turnSkillIds } : {}),
            abortSignal: controller.signal,
            onRunStarted: (runId) => {
              if (isCancelled()) {
                return;
              }
              loopState.activeRunId = runId;
              this.safePublish({
                event_type: 'group.turn_state',
                workspace_id: decrementedRoom.workspaceId,
                channel_id: decrementedRoom.id,
                run_id: runId,
                payload: {
                  channelId: decrementedRoom.id,
                  state: 'started',
                  rosterAgentId: participant.agent.id,
                  runId,
                  sessionId,
                  adapterId: participant.agent.adapterId,
                  autoTurnsRemaining: decrementedRoom.autoTurnsRemaining,
                },
              });
            },
          });
        } finally {
          loopState.activeRunId = null;
        }

        if (isCancelled()) {
          abortedOrPausedDuringBatch = true;
          break;
        }

        if (turnResult.status === 'completed' && turnResult.message !== null) {
          this.safePublish({
            event_type: 'message.created',
            workspace_id: decrementedRoom.workspaceId,
            channel_id: decrementedRoom.id,
            run_id: turnResult.runId ?? undefined,
            created_at: turnResult.message.createdAt,
            payload: { message: turnResult.message },
          });

          this.safePublish({
            event_type: 'group.turn_state',
            workspace_id: decrementedRoom.workspaceId,
            channel_id: decrementedRoom.id,
            run_id: turnResult.runId ?? undefined,
            payload: {
              channelId: decrementedRoom.id,
              state: 'completed',
              rosterAgentId: participant.agent.id,
              runId: turnResult.runId,
              sessionId: turnResult.sessionId,
              adapterId: turnResult.adapterId,
              messageId: turnResult.message.id,
              autoTurnsRemaining: decrementedRoom.autoTurnsRemaining,
            },
          });
        } else if (turnResult.status === 'aborted') {
          abortedOrPausedDuringBatch = true;
          break;
        } else {
          const errorMessage = turnResult.error ?? 'Agent turn failed.';
          try {
            const errorMsg = this.messagesRepo.create({
              channelId: decrementedRoom.id,
              senderType: 'system',
              senderAgentId: null,
              content: `⚠️ ${participant.agent.displayName}（${turnResult.adapterId}）回复失败：${errorMessage}`,
              metadata: {
                adapterId: turnResult.adapterId,
                ...(turnResult.runId !== null ? { runId: turnResult.runId } : {}),
              },
              createdAt: this.now(),
            });
            this.safePublish({
              event_type: 'message.created',
              workspace_id: decrementedRoom.workspaceId,
              channel_id: decrementedRoom.id,
              run_id: turnResult.runId ?? undefined,
              created_at: errorMsg.createdAt,
              payload: { message: errorMsg },
            });
          } catch {
            // Best-effort system error message persistence; never mask pause/idle state broadcast.
          }

          this.safePublish({
            event_type: 'group.turn_state',
            workspace_id: decrementedRoom.workspaceId,
            channel_id: decrementedRoom.id,
            run_id: turnResult.runId ?? undefined,
            payload: {
              channelId: decrementedRoom.id,
              state: 'failed',
              rosterAgentId: participant.agent.id,
              runId: turnResult.runId,
              sessionId: turnResult.sessionId,
              adapterId: turnResult.adapterId,
              error: errorMessage,
              failureReason: turnResult.completion?.failureReason ?? 'error',
              autoTurnsRemaining: decrementedRoom.autoTurnsRemaining,
            },
          });

          const paused =
            this.safeUpdateGroupRoomInDb(decrementedRoom.id, { isPausedForUser: true }) ??
            decrementedRoom;
          this.safePublish({
            event_type: 'group.paused_for_user',
            workspace_id: decrementedRoom.workspaceId,
            channel_id: decrementedRoom.id,
            payload: {
              channelId: decrementedRoom.id,
              reason: errorMessage,
              autoTurnsRemaining: paused.autoTurnsRemaining,
            },
          });
          this.safePublish({
            event_type: 'group.turn_state',
            workspace_id: decrementedRoom.workspaceId,
            channel_id: decrementedRoom.id,
            payload: {
              channelId: decrementedRoom.id,
              state: 'idle',
              autoTurnsRemaining: paused.autoTurnsRemaining,
            },
          });
          abortedOrPausedDuringBatch = true;
          break;
        }
      }

      if (abortedOrPausedDuringBatch) {
        break;
      }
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
