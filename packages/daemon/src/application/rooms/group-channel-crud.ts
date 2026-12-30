import {
  type Channel,
  type ChannelMember,
  CreateChannelRequestSchema,
  DEFAULT_CHANNEL_ISOLATION_MODE,
  EntityIdSchema,
  type GroupRoom,
  type GroupRoomDetailResponse,
  ListChannelMessagesQuerySchema,
  ListChannelsQuerySchema,
  MAX_CHANNEL_MESSAGES_LIMIT,
  type Message,
  type PlannerChannel,
  UpdateGroupRoomRequestSchema,
  UpdatePlannerChannelRequestSchema,
} from '@agent-delegate/contracts';
import {
  buildAllGroupSessionIds,
  buildGroupSessionId,
} from '../../domain/room/room-turn-prompt.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';
import {
  reconcileWorkspacePlaceholderTitles,
  resolveUniquePlaceholderTitle,
} from '../workspaces/auto-title.js';
import { DaemonServiceError, isSqliteForeignKeyError } from '../../ports/service-errors.js';
import {
  type GroupServiceContext,
  loadEnabledGroupParticipants,
  requireEnabledGroupRosterAgent,
  requireGroupChannel,
  requireGroupRoomRecord,
  requireGroupWorkspace,
  trimMessageTimelineOutputForList,
} from './group-service-helpers.js';

export function listGroupChannels(
  ctx: GroupServiceContext,
  workspaceId: string,
  rawQuery?: unknown,
): Channel[] {
  const ws = requireGroupWorkspace(ctx, workspaceId);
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
  const allChannels = ctx.channelsRepo.listByWorkspace(ws.id);
  const reconciled = reconcileWorkspacePlaceholderTitles({
    channels: allChannels,
    workspaceName: ws.name,
    channelsRepo: ctx.channelsRepo,
    messagesRepo: ctx.messagesRepo,
    now: ctx.now,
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
  return typeFilter !== undefined ? reconciled.filter((ch) => ch.type === typeFilter) : reconciled;
}

export function getGroupChannelDetail(
  ctx: GroupServiceContext,
  channelId: string,
): GroupRoomDetailResponse {
  const channel = requireGroupChannel(ctx, channelId);
  if (channel.type === 'planner') {
    return { channel, members: [], sessions: [] };
  }
  const members = ctx.channelMembersRepo.listByChannel(channel.id);
  const sessions = ctx.roomAgentSessionsRepo.listByChannel(channel.id);
  return { channel, members, sessions };
}

export function createGroupOrPlannerChannel(
  ctx: GroupServiceContext,
  workspaceId: string,
  rawInput: unknown,
): Channel {
  const ws = requireGroupWorkspace(ctx, workspaceId);
  const parsed = CreateChannelRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create channel request.', {
      details: parsed.error.issues,
    });
  }

  const input = parsed.data;
  const now = ctx.now();
  const id = EntityIdSchema.parse(ctx.idGenerator());
  const existingTitles = ctx.channelsRepo.listByWorkspace(ws.id).map((ch) => ch.title);
  const resolvedTitle = resolveUniquePlaceholderTitle(input.title, existingTitles, ws.name);

  if (input.type === 'planner') {
    if (input.plannerAgentId !== undefined && input.plannerAgentId !== null) {
      requireEnabledGroupRosterAgent(ctx, input.plannerAgentId);
    }
    if (input.defaultRoleId !== undefined && input.defaultRoleId !== null) {
      requireEnabledGroupRosterAgent(ctx, input.defaultRoleId);
    }
    const channel = ctx.channelsRepo.create({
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

    ctx.safePublish({
      event_type: 'channel.created',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      created_at: channel.createdAt,
      payload: { channel },
    });
    return channel;
  }

  if (input.defaultRoleId !== undefined && input.defaultRoleId !== null) {
    requireEnabledGroupRosterAgent(ctx, input.defaultRoleId);
  }

  const initialMembers = input.members ?? [];
  const seenAgentIds = new Set<string>();
  const validatedMembers: Array<{
    readonly rosterAgentId: string;
    readonly roleInRoom: string | null;
  }> = [];
  for (const memberInput of initialMembers) {
    const agent = requireEnabledGroupRosterAgent(ctx, memberInput.rosterAgentId);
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

  const { channel, createdMembers } = ctx.withTransaction(() => {
    const createdChannel = ctx.channelsRepo.create({
      id,
      workspaceId: ws.id,
      type: 'group',
      title: resolvedTitle,
      defaultResponderMode,
      defaultResponderMemberId,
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
        ctx.channelMembersRepo.add({
          channelId: createdChannel.id,
          rosterAgentId: m.rosterAgentId,
          roleInRoom: m.roleInRoom,
          addedAt: new Date(baseMs + idx).toISOString(),
        }),
      );
    }
    return { channel: createdChannel, createdMembers: addedMembers };
  });

  ctx.safePublish({
    event_type: 'channel.created',
    workspace_id: channel.workspaceId,
    channel_id: channel.id,
    created_at: channel.createdAt,
    payload: { channel },
  });

  for (const member of createdMembers) {
    ctx.safePublish({
      event_type: 'channel.member_added',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      created_at: member.addedAt,
      payload: { member },
    });
  }

  return channel;
}

export async function ensureDirectWorktreeForChannel(
  ctx: GroupServiceContext,
  channel: Channel,
): Promise<void> {
  if (channel.type !== 'planner' || channel.isolationMode !== 'worktree') {
    return;
  }
  const ws = ctx.workspacesRepo.findById(channel.workspaceId);
  if (ws === null || ws.kind !== 'git' || ws.repoPath === null) {
    return;
  }
  if (ctx.onEnsureDirectChannelWorktree !== undefined) {
    await ctx.onEnsureDirectChannelWorktree(channel);
    return;
  }
  if (ctx.worktreeManager === undefined) {
    return;
  }
  const wt = await ctx.worktreeManager.ensureDirectChannelWorktree({
    workspaceId: ws.id,
    workspace: ws,
    channelId: channel.id,
    worktreeInclude: ws.worktreeInclude,
  });
  if (ctx.worktreeSnapshotService !== undefined) {
    const snap = ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
      workspaceId: ws.id,
      channelId: channel.id,
      worktreePath: wt.worktreePath,
      baseCommit: wt.baseCommit,
      headCommit: wt.baseCommit,
      branchName: `refs/delegate/channels/${channel.id}`,
      state: 'active',
    });
    if (wt.created) {
      await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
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

export function updateGroupRoomRecord(
  ctx: GroupServiceContext,
  channelId: string,
  rawPatch: unknown,
): GroupRoom {
  const existing = requireGroupRoomRecord(ctx, channelId);
  const parsed = UpdateGroupRoomRequestSchema.safeParse(rawPatch);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update group room request.', {
      details: parsed.error.issues,
    });
  }

  const patch = parsed.data;
  if (patch.defaultRoleId !== undefined && patch.defaultRoleId !== null) {
    requireEnabledGroupRosterAgent(ctx, patch.defaultRoleId);
  }

  const nextMode = patch.defaultResponderMode ?? existing.defaultResponderMode;
  let nextMemberId =
    patch.defaultResponderMemberId !== undefined
      ? patch.defaultResponderMemberId
      : existing.defaultResponderMemberId;

  if (
    nextMode === 'auto' &&
    patch.defaultResponderMode === 'auto' &&
    patch.defaultResponderMemberId === undefined
  ) {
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
    const participants = loadEnabledGroupParticipants(ctx, existing.id);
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

  const updatedAt = ctx.now();
  const updated = ctx.channelsRepo.update(existing.id, {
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

  if (
    patch.sessionAdapterOverride !== undefined &&
    patch.sessionAdapterOverride !== existing.sessionAdapterOverride
  ) {
    const candidateAgentIds = new Set<string>();
    for (const session of ctx.roomAgentSessionsRepo.listByChannel(existing.id)) {
      candidateAgentIds.add(session.rosterAgentId);
    }
    for (const member of ctx.channelMembersRepo.listByChannel(existing.id)) {
      candidateAgentIds.add(member.rosterAgentId);
    }
    for (const agentId of candidateAgentIds) {
      const agent = ctx.rosterAgentsRepo.findById(agentId);
      const prevEffective = existing.sessionAdapterOverride ?? agent?.adapterId ?? null;
      const nextEffective = updated.sessionAdapterOverride ?? agent?.adapterId ?? null;
      if (prevEffective !== nextEffective || agent === null) {
        ctx.roomAgentSessionsRepo.clearCliSession(existing.id, agentId, {
          resetLastSeen: true,
          updatedAt,
        });
        const prevOverrideForSession =
          existing.sessionAdapterOverride !== null &&
          existing.sessionAdapterOverride !== agent?.adapterId
            ? existing.sessionAdapterOverride
            : null;
        const prevSessionId = buildGroupSessionId(existing.id, agentId, prevOverrideForSession);
        void ctx.driverRunService.disposeSession(prevSessionId).catch(() => {});
      }
    }
  }

  ctx.safePublish({
    event_type: 'channel.updated',
    workspace_id: updated.workspaceId,
    channel_id: updated.id,
    created_at: updated.updatedAt,
    payload: { channel: updated },
  });

  return updated;
}

export function updatePlannerOrGroupChannel(
  ctx: GroupServiceContext,
  channelId: string,
  rawPatch: unknown,
  prepareLead?: import('./group-service-types.js').GroupServiceOptions['prepareLead'],
): Channel {
  const existing = requireGroupChannel(ctx, channelId);
  if (existing.type === 'group') {
    return updateGroupRoomRecord(ctx, channelId, rawPatch);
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

  const pendingLead = prepareLead?.(existing, parsed.data);
  const patch = pendingLead
    ? {
        ...parsed.data,
        defaultRoleId: undefined,
        plannerAgentId: undefined,
        sessionAdapterOverride: undefined,
        sessionModelOverride: undefined,
        sessionEffortOverride: undefined,
      }
    : parsed.data;
  if (patch.plannerAgentId !== undefined && patch.plannerAgentId !== null) {
    requireEnabledGroupRosterAgent(ctx, patch.plannerAgentId);
  }
  if (patch.defaultRoleId !== undefined && patch.defaultRoleId !== null) {
    requireEnabledGroupRosterAgent(ctx, patch.defaultRoleId);
  }

  const updatedAt = ctx.now();
  const updated = ctx.channelsRepo.update(existing.id, {
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(pendingLead !== undefined ? { pendingLead } : {}),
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

  if (
    patch.sessionAdapterOverride !== undefined &&
    patch.sessionAdapterOverride !== existing.sessionAdapterOverride
  ) {
    for (const session of ctx.roomAgentSessionsRepo.listByChannel(existing.id)) {
      const agent = ctx.rosterAgentsRepo.findById(session.rosterAgentId);
      const prevEffective = existing.sessionAdapterOverride ?? agent?.adapterId ?? null;
      const nextEffective = updated.sessionAdapterOverride ?? agent?.adapterId ?? null;
      if (prevEffective !== nextEffective || agent === null) {
        ctx.roomAgentSessionsRepo.clearCliSession(existing.id, session.rosterAgentId, {
          resetLastSeen: true,
          updatedAt,
        });
      }
    }
  }

  ctx.safePublish({
    event_type: 'channel.updated',
    workspace_id: updated.workspaceId,
    channel_id: updated.id,
    created_at: updated.updatedAt,
    payload: { channel: updated },
  });

  return updated;
}

export async function deleteGroupOrPlannerChannel(
  ctx: GroupServiceContext,
  channelId: string,
): Promise<{ id: string; deleted: true }> {
  const channel = requireGroupChannel(ctx, channelId);
  const loopState = ctx.channelLoops.get(channel.id);
  if (loopState !== undefined) {
    loopState.generation += 1;
    loopState.abortController?.abort();
    if (loopState.activeRunId !== null) {
      await ctx.driverRunService.abort(loopState.activeRunId).catch(() => {});
    }
    if (loopState.runningPromise !== null) {
      await loopState.runningPromise.catch(() => {});
    }
  }

  const agentIdsToDispose = new Set<string>();
  for (const session of ctx.roomAgentSessionsRepo.listByChannel(channel.id)) {
    agentIdsToDispose.add(session.rosterAgentId);
  }
  for (const member of ctx.channelMembersRepo.listByChannel(channel.id)) {
    agentIdsToDispose.add(member.rosterAgentId);
  }

  if (ctx.onBeforeDeleteChannel !== undefined) {
    await ctx.onBeforeDeleteChannel(channel);
  }
  ctx.channelAttachments?.deleteChannelAttachments(channel.id);
  if (channel.type === 'planner' && ctx.onBeforeDeletePlannerChannel !== undefined) {
    await ctx.onBeforeDeletePlannerChannel(channel);
  }
  if (ctx.worktreeManager !== undefined) {
    const ws = ctx.workspacesRepo.findById(channel.workspaceId);
    const directRes = await ctx.worktreeManager
      .removeDirectChannelWorktree({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        workspace: ws,
      })
      .catch(() => ({ cleanedWorktreePaths: [] as string[] }));
    if (ctx.worktreeSnapshotService !== undefined) {
      for (const cleanedPath of directRes.cleanedWorktreePaths) {
        ctx.worktreeSnapshotService.markWorktreeStateByPath(
          channel.workspaceId,
          cleanedPath,
          'abandoned',
        );
      }
      try {
        const listed = await ctx.worktreeSnapshotService.listWorkspaceWorktrees(
          channel.workspaceId,
        );
        for (const snap of listed.snapshots) {
          if (snap.channelId === channel.id && snap.state === 'active') {
            ctx.worktreeSnapshotService.markWorktreeStateByPath(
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
    deleted = ctx.channelsRepo.delete(channel.id);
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
      await ctx.driverRunService.disposeSession(grpSessId);
    }
  }
  await ctx.router.disposeRoom(channel.id);

  ctx.channelLoops.delete(channel.id);

  ctx.safePublish({
    event_type: 'channel.deleted',
    workspace_id: channel.workspaceId,
    channel_id: channel.id,
    created_at: ctx.now(),
    payload: { channelId: channel.id, workspaceId: channel.workspaceId },
  });

  return { id: channel.id, deleted: true };
}

export function listGroupChannelMessages(
  ctx: GroupServiceContext,
  channelId: string,
  rawQuery?: unknown,
): Message[] {
  const channel = requireGroupChannel(ctx, channelId);
  let includeTimelineOutput = false;
  let messages: Message[];
  if (rawQuery === undefined) {
    messages = ctx.messagesRepo.listByChannel(channel.id);
  } else {
    const parsed = ListChannelMessagesQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list channel messages query.', {
        details: parsed.error.issues,
      });
    }
    includeTimelineOutput = parsed.data.includeTimelineOutput === true;
    if (parsed.data.afterId !== undefined) {
      messages = ctx.messagesRepo.listAfterId(
        channel.id,
        parsed.data.afterId,
        parsed.data.limit ?? MAX_CHANNEL_MESSAGES_LIMIT,
      );
    } else if (parsed.data.limit !== undefined) {
      messages = ctx.messagesRepo.listRecent(channel.id, parsed.data.limit);
    } else {
      messages = ctx.messagesRepo.listByChannel(channel.id);
    }
  }
  if (includeTimelineOutput) {
    return messages;
  }
  return messages.map(trimMessageTimelineOutputForList);
}
