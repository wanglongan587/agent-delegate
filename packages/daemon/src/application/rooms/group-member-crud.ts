import {
  AddChannelMemberRequestSchema,
  type ChannelMember,
  type RemoveChannelMemberResponse,
  UpdateChannelMemberRequestSchema,
} from '@agent-delegate/contracts';
import { buildAllGroupSessionIds } from '../../domain/room/room-turn-prompt.js';
import { DaemonServiceError, isSqliteUniqueError } from '../workspaces/service-errors.js';
import {
  type GroupServiceContext,
  parseGroupEntityId,
  requireEnabledGroupRosterAgent,
  requireGroupChannel,
  requireGroupRoomRecord,
} from './group-service-helpers.js';

export function listGroupMembers(ctx: GroupServiceContext, channelId: string): ChannelMember[] {
  const channel = requireGroupChannel(ctx, channelId);
  return ctx.channelMembersRepo.listByChannel(channel.id);
}

export function addGroupMember(
  ctx: GroupServiceContext,
  channelId: string,
  rawInput: unknown,
): ChannelMember {
  const room = requireGroupRoomRecord(ctx, channelId);
  const parsed = AddChannelMemberRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid add channel member request.', {
      details: parsed.error.issues,
    });
  }

  const agent = requireEnabledGroupRosterAgent(ctx, parsed.data.rosterAgentId);
  if (ctx.channelMembersRepo.find(room.id, agent.id) !== null) {
    throw new DaemonServiceError(
      409,
      'MEMBER_ALREADY_EXISTS',
      `RosterAgent "${agent.id}" is already a member of channel "${room.id}".`,
    );
  }

  const existingMembers = ctx.channelMembersRepo.listByChannel(room.id);
  const nowIso = ctx.now();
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
    member = ctx.channelMembersRepo.add({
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

  ctx.safePublish({
    event_type: 'channel.member_added',
    workspace_id: room.workspaceId,
    channel_id: room.id,
    created_at: member.addedAt,
    payload: { member },
  });

  return member;
}

export function updateGroupMember(
  ctx: GroupServiceContext,
  channelId: string,
  agentId: string,
  rawPatch: unknown,
): ChannelMember {
  const room = requireGroupRoomRecord(ctx, channelId);
  const validAgentId = parseGroupEntityId(agentId, 'roster agent');
  const parsed = UpdateChannelMemberRequestSchema.safeParse(rawPatch);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update channel member request.', {
      details: parsed.error.issues,
    });
  }

  const updated = ctx.channelMembersRepo.updateRole(room.id, validAgentId, parsed.data.roleInRoom);
  if (updated === null) {
    throw new DaemonServiceError(
      404,
      'MEMBER_NOT_FOUND',
      `Member "${validAgentId}" not found in channel "${room.id}".`,
    );
  }

  ctx.safePublish({
    event_type: 'channel.member_updated',
    workspace_id: room.workspaceId,
    channel_id: room.id,
    created_at: ctx.now(),
    payload: { member: updated },
  });

  return updated;
}

export async function removeGroupMember(
  ctx: GroupServiceContext,
  channelId: string,
  agentId: string,
): Promise<RemoveChannelMemberResponse> {
  const room = requireGroupRoomRecord(ctx, channelId);
  const validAgentId = parseGroupEntityId(agentId, 'roster agent');

  const removed = ctx.channelMembersRepo.remove(room.id, validAgentId);
  if (!removed) {
    throw new DaemonServiceError(
      404,
      'MEMBER_NOT_FOUND',
      `Member "${validAgentId}" not found in channel "${room.id}".`,
    );
  }

  ctx.roomAgentSessionsRepo.delete(room.id, validAgentId);
  for (const grpSessId of buildAllGroupSessionIds(room.id, validAgentId)) {
    await ctx.driverRunService.disposeSession(grpSessId);
  }

  if (room.defaultResponderMemberId === validAgentId) {
    const resetRoom = ctx.channelsRepo.update(room.id, {
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      updatedAt: ctx.now(),
    });
    if (resetRoom !== null) {
      ctx.safePublish({
        event_type: 'channel.updated',
        workspace_id: resetRoom.workspaceId,
        channel_id: resetRoom.id,
        created_at: resetRoom.updatedAt,
        payload: { channel: resetRoom },
      });
    }
  }

  ctx.safePublish({
    event_type: 'channel.member_removed',
    workspace_id: room.workspaceId,
    channel_id: room.id,
    created_at: ctx.now(),
    payload: { channelId: room.id, rosterAgentId: validAgentId },
  });

  return { channelId: room.id, rosterAgentId: validAgentId, removed: true };
}
