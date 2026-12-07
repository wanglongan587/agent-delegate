import {
  type Channel,
  type ChannelMember,
  ChannelMemberSchema,
  ChannelSchema,
  type ChannelType,
  ChannelTypeSchema,
  DEFAULT_GROUP_MAX_AUTO_TURNS,
  DEFAULT_ROOM_MODE,
  EntityIdSchema,
  type GroupRoom,
  type IsolationMode,
  IsoDateTimeSchema,
  type Message,
  type MessageMetadata,
  MessageSchema,
  type MessageSenderType,
  NonNegativeSafeIntSchema,
  type PlannerChannel,
  PositiveSafeIntSchema,
  type ReasoningEffort,
  type RequirementCard,
  RequirementCardSchema,
  type RequirementCardStatus,
  type RfcRule,
  type RoomAgentSession,
  RoomAgentSessionSchema,
  type RoomMode,
} from '@agent-delegate/shared';
import {
  expectInt,
  expectNullableString,
  expectString,
  fromSqliteBool,
  parseJsonColumn,
  type SqliteStoreLike,
  toSqliteBool,
} from '../row-normalizer.js';

export type CreatePlannerChannelInput = {
  id: string;
  workspaceId: string;
  type: 'planner';
  title: string;
  plannerAgentId?: string | null;
  activePlanId?: string | null;
  pinned?: boolean;
  activeScenarioId?: string | null;
  isolationMode?: IsolationMode;
  rfcRule?: RfcRule;
  defaultRoleId?: string | null;
  sessionModelOverride?: string | null;
  sessionEffortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

export type CreateGroupRoomInput = {
  id: string;
  workspaceId: string;
  type: 'group';
  title: string;
  roomMode?: RoomMode;
  scenarioPrompt?: string | null;
  maxAutoTurns?: number;
  autoTurnsRemaining?: number;
  isPausedForUser?: boolean;
  templateId?: string | null;
  pinned?: boolean;
  activeScenarioId?: string | null;
  isolationMode?: IsolationMode;
  rfcRule?: RfcRule;
  defaultRoleId?: string | null;
  sessionModelOverride?: string | null;
  sessionEffortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  createdAt?: string;
  updatedAt?: string;
};

export type CreateChannelInput = CreatePlannerChannelInput | CreateGroupRoomInput;

export interface UpdateChannelInput {
  title?: string;
  plannerAgentId?: string | null;
  activePlanId?: string | null;
  roomMode?: RoomMode;
  scenarioPrompt?: string | null;
  maxAutoTurns?: number;
  autoTurnsRemaining?: number;
  isPausedForUser?: boolean;
  templateId?: string | null;
  pinned?: boolean;
  activeScenarioId?: string | null;
  isolationMode?: IsolationMode;
  rfcRule?: RfcRule;
  defaultRoleId?: string | null;
  sessionModelOverride?: string | null;
  sessionEffortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  updatedAt?: string;
}

const SELECT_CHANNEL_COLUMNS = `
  id, workspace_id, type, title, planner_agent_id, active_plan_id,
  room_mode, scenario_prompt, max_auto_turns, auto_turns_remaining,
  is_paused_for_user, template_id,
  pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id,
  session_model_override, session_effort_override, auto_approve_plans,
  created_at, updated_at
`;

function mapChannelRow(row: Record<string, unknown>): Channel {
  const type = expectString(row['type'], 'type');
  const commonV4Fields = {
    pinned: fromSqliteBool(row['pinned'], 'pinned'),
    activeScenarioId: expectNullableString(row['active_scenario_id'], 'active_scenario_id'),
    isolationMode: expectString(row['isolation_mode'], 'isolation_mode'),
    rfcRule: expectString(row['rfc_rule'], 'rfc_rule'),
    defaultRoleId: expectNullableString(row['default_role_id'], 'default_role_id'),
    sessionModelOverride: expectNullableString(
      row['session_model_override'],
      'session_model_override',
    ),
    sessionEffortOverride: expectNullableString(
      row['session_effort_override'],
      'session_effort_override',
    ),
    autoApprovePlans: fromSqliteBool(row['auto_approve_plans'], 'auto_approve_plans'),
  };
  if (type === 'planner') {
    return ChannelSchema.parse({
      id: expectString(row['id'], 'id'),
      workspaceId: expectString(row['workspace_id'], 'workspace_id'),
      type: 'planner',
      title: expectString(row['title'], 'title'),
      plannerAgentId: expectNullableString(row['planner_agent_id'], 'planner_agent_id'),
      activePlanId: expectNullableString(row['active_plan_id'], 'active_plan_id'),
      ...commonV4Fields,
      createdAt: expectString(row['created_at'], 'created_at'),
      updatedAt: expectString(row['updated_at'], 'updated_at'),
    });
  }
  return ChannelSchema.parse({
    id: expectString(row['id'], 'id'),
    workspaceId: expectString(row['workspace_id'], 'workspace_id'),
    type: 'group',
    title: expectString(row['title'], 'title'),
    roomMode: expectString(row['room_mode'], 'room_mode'),
    scenarioPrompt: expectNullableString(row['scenario_prompt'], 'scenario_prompt'),
    maxAutoTurns: expectInt(row['max_auto_turns'], 'max_auto_turns'),
    autoTurnsRemaining: expectInt(row['auto_turns_remaining'], 'auto_turns_remaining'),
    isPausedForUser: fromSqliteBool(row['is_paused_for_user'], 'is_paused_for_user'),
    templateId: expectNullableString(row['template_id'], 'template_id'),
    ...commonV4Fields,
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class ChannelsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateChannelInput): Channel {
    const now = new Date().toISOString();
    const commonV4Input = {
      pinned: input.pinned ?? false,
      activeScenarioId: input.activeScenarioId ?? null,
      isolationMode: input.isolationMode ?? 'worktree',
      rfcRule: input.rfcRule ?? 'debate',
      defaultRoleId: input.defaultRoleId ?? null,
      sessionModelOverride: input.sessionModelOverride ?? null,
      sessionEffortOverride: input.sessionEffortOverride ?? null,
      autoApprovePlans: input.autoApprovePlans ?? false,
    };

    if (input.type === 'planner') {
      const parsed = ChannelSchema.parse({
        id: input.id,
        workspaceId: input.workspaceId,
        type: 'planner',
        title: input.title,
        plannerAgentId: input.plannerAgentId ?? null,
        activePlanId: input.activePlanId ?? null,
        ...commonV4Input,
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? input.createdAt ?? now,
      }) as PlannerChannel;

      this.store.run(
        `INSERT INTO channels (
          id, workspace_id, type, title, planner_agent_id, active_plan_id,
          room_mode, scenario_prompt, max_auto_turns, auto_turns_remaining,
          is_paused_for_user, template_id,
          pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id,
          session_model_override, session_effort_override, auto_approve_plans,
          created_at, updated_at
        ) VALUES (?, ?, 'planner', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        parsed.id,
        parsed.workspaceId,
        parsed.title,
        parsed.plannerAgentId,
        parsed.activePlanId,
        toSqliteBool(parsed.pinned),
        parsed.activeScenarioId,
        parsed.isolationMode,
        parsed.rfcRule,
        parsed.defaultRoleId,
        parsed.sessionModelOverride,
        parsed.sessionEffortOverride,
        toSqliteBool(parsed.autoApprovePlans),
        parsed.createdAt,
        parsed.updatedAt,
      );
      return parsed;
    }

    const maxAutoTurns = input.maxAutoTurns ?? DEFAULT_GROUP_MAX_AUTO_TURNS;
    const parsed = ChannelSchema.parse({
      id: input.id,
      workspaceId: input.workspaceId,
      type: 'group',
      title: input.title,
      roomMode: input.roomMode ?? DEFAULT_ROOM_MODE,
      scenarioPrompt: input.scenarioPrompt ?? null,
      maxAutoTurns,
      autoTurnsRemaining: input.autoTurnsRemaining ?? maxAutoTurns,
      isPausedForUser: input.isPausedForUser ?? false,
      templateId: input.templateId ?? null,
      ...commonV4Input,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    }) as GroupRoom;

    this.store.run(
      `INSERT INTO channels (
        id, workspace_id, type, title, planner_agent_id, active_plan_id,
        room_mode, scenario_prompt, max_auto_turns, auto_turns_remaining,
        is_paused_for_user, template_id,
        pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id,
        session_model_override, session_effort_override, auto_approve_plans,
        created_at, updated_at
      ) VALUES (?, ?, 'group', ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.workspaceId,
      parsed.title,
      parsed.roomMode,
      parsed.scenarioPrompt,
      parsed.maxAutoTurns,
      parsed.autoTurnsRemaining,
      toSqliteBool(parsed.isPausedForUser),
      parsed.templateId,
      toSqliteBool(parsed.pinned),
      parsed.activeScenarioId,
      parsed.isolationMode,
      parsed.rfcRule,
      parsed.defaultRoleId,
      parsed.sessionModelOverride,
      parsed.sessionEffortOverride,
      toSqliteBool(parsed.autoApprovePlans),
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): Channel | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_CHANNEL_COLUMNS} FROM channels WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapChannelRow(row);
  }

  listByWorkspace(workspaceId: string, type?: ChannelType): Channel[] {
    const validWsId = EntityIdSchema.parse(workspaceId);
    if (type !== undefined) {
      const validType = ChannelTypeSchema.parse(type);
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT ${SELECT_CHANNEL_COLUMNS}
         FROM channels
         WHERE workspace_id = ? AND type = ?
         ORDER BY created_at ASC, id ASC`,
        validWsId,
        validType,
      );
      return rows.map(mapChannelRow);
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_CHANNEL_COLUMNS}
       FROM channels
       WHERE workspace_id = ?
       ORDER BY created_at ASC, id ASC`,
      validWsId,
    );
    return rows.map(mapChannelRow);
  }

  update(id: string, patch: UpdateChannelInput): Channel | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const updatedAt = patch.updatedAt ?? new Date().toISOString();

      const commonPatch = {
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        ...(patch.activeScenarioId !== undefined
          ? { activeScenarioId: patch.activeScenarioId }
          : {}),
        ...(patch.isolationMode !== undefined ? { isolationMode: patch.isolationMode } : {}),
        ...(patch.rfcRule !== undefined ? { rfcRule: patch.rfcRule } : {}),
        ...(patch.defaultRoleId !== undefined ? { defaultRoleId: patch.defaultRoleId } : {}),
        ...(patch.sessionModelOverride !== undefined
          ? { sessionModelOverride: patch.sessionModelOverride }
          : {}),
        ...(patch.sessionEffortOverride !== undefined
          ? { sessionEffortOverride: patch.sessionEffortOverride }
          : {}),
        ...(patch.autoApprovePlans !== undefined
          ? { autoApprovePlans: patch.autoApprovePlans }
          : {}),
      };

      if (existing.type === 'planner') {
        const merged = ChannelSchema.parse({
          ...existing,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.plannerAgentId !== undefined ? { plannerAgentId: patch.plannerAgentId } : {}),
          ...(patch.activePlanId !== undefined ? { activePlanId: patch.activePlanId } : {}),
          ...commonPatch,
          updatedAt,
        }) as PlannerChannel;

        this.store.run(
          `UPDATE channels
           SET title = ?, planner_agent_id = ?, active_plan_id = ?,
               pinned = ?, active_scenario_id = ?, isolation_mode = ?, rfc_rule = ?,
               default_role_id = ?, session_model_override = ?, session_effort_override = ?,
               auto_approve_plans = ?, updated_at = ?
           WHERE id = ?`,
          merged.title,
          merged.plannerAgentId,
          merged.activePlanId,
          toSqliteBool(merged.pinned),
          merged.activeScenarioId,
          merged.isolationMode,
          merged.rfcRule,
          merged.defaultRoleId,
          merged.sessionModelOverride,
          merged.sessionEffortOverride,
          toSqliteBool(merged.autoApprovePlans),
          merged.updatedAt,
          merged.id,
        );
        return merged;
      }

      const merged = ChannelSchema.parse({
        ...existing,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.roomMode !== undefined ? { roomMode: patch.roomMode } : {}),
        ...(patch.scenarioPrompt !== undefined ? { scenarioPrompt: patch.scenarioPrompt } : {}),
        ...(patch.maxAutoTurns !== undefined ? { maxAutoTurns: patch.maxAutoTurns } : {}),
        ...(patch.autoTurnsRemaining !== undefined
          ? { autoTurnsRemaining: patch.autoTurnsRemaining }
          : {}),
        ...(patch.isPausedForUser !== undefined ? { isPausedForUser: patch.isPausedForUser } : {}),
        ...(patch.templateId !== undefined ? { templateId: patch.templateId } : {}),
        ...commonPatch,
        updatedAt,
      }) as GroupRoom;

      this.store.run(
        `UPDATE channels
         SET title = ?, room_mode = ?, scenario_prompt = ?, max_auto_turns = ?,
             auto_turns_remaining = ?, is_paused_for_user = ?, template_id = ?,
             pinned = ?, active_scenario_id = ?, isolation_mode = ?, rfc_rule = ?,
             default_role_id = ?, session_model_override = ?, session_effort_override = ?,
             auto_approve_plans = ?, updated_at = ?
         WHERE id = ?`,
        merged.title,
        merged.roomMode,
        merged.scenarioPrompt,
        merged.maxAutoTurns,
        merged.autoTurnsRemaining,
        toSqliteBool(merged.isPausedForUser),
        merged.templateId,
        toSqliteBool(merged.pinned),
        merged.activeScenarioId,
        merged.isolationMode,
        merged.rfcRule,
        merged.defaultRoleId,
        merged.sessionModelOverride,
        merged.sessionEffortOverride,
        toSqliteBool(merged.autoApprovePlans),
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM channels WHERE id = ?', validId);
    return res.changes > 0;
  }
}

export interface AddChannelMemberInput {
  channelId: string;
  rosterAgentId: string;
  roleInRoom?: string | null;
  stanceRole?: string | null;
  addedAt?: string;
}

function mapChannelMemberRow(row: Record<string, unknown>): ChannelMember {
  return ChannelMemberSchema.parse({
    channelId: expectString(row['channel_id'], 'channel_id'),
    rosterAgentId: expectString(row['roster_agent_id'], 'roster_agent_id'),
    roleInRoom: expectNullableString(row['role_in_room'], 'role_in_room'),
    stanceRole: expectNullableString(row['stance_role'], 'stance_role'),
    addedAt: expectString(row['added_at'], 'added_at'),
  });
}

export class ChannelMembersRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  add(input: AddChannelMemberInput): ChannelMember {
    const parsed = ChannelMemberSchema.parse({
      channelId: input.channelId,
      rosterAgentId: input.rosterAgentId,
      roleInRoom: input.roleInRoom ?? null,
      stanceRole: input.stanceRole ?? null,
      addedAt: input.addedAt ?? new Date().toISOString(),
    });
    this.store.run(
      `INSERT INTO channel_members (channel_id, roster_agent_id, role_in_room, stance_role, added_at)
       VALUES (?, ?, ?, ?, ?)`,
      parsed.channelId,
      parsed.rosterAgentId,
      parsed.roleInRoom,
      parsed.stanceRole,
      parsed.addedAt,
    );
    return parsed;
  }

  find(channelId: string, rosterAgentId: string): ChannelMember | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT channel_id, roster_agent_id, role_in_room, stance_role, added_at
       FROM channel_members
       WHERE channel_id = ? AND roster_agent_id = ?`,
      validChannelId,
      validAgentId,
    );
    return row === null ? null : mapChannelMemberRow(row);
  }

  listByChannel(channelId: string): ChannelMember[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT channel_id, roster_agent_id, role_in_room, stance_role, added_at
       FROM channel_members
       WHERE channel_id = ?
       ORDER BY added_at ASC, roster_agent_id ASC`,
      validChannelId,
    );
    return rows.map(mapChannelMemberRow);
  }

  listByAgent(rosterAgentId: string): ChannelMember[] {
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT channel_id, roster_agent_id, role_in_room, stance_role, added_at
       FROM channel_members
       WHERE roster_agent_id = ?
       ORDER BY added_at ASC, channel_id ASC`,
      validAgentId,
    );
    return rows.map(mapChannelMemberRow);
  }

  updateRole(
    channelId: string,
    rosterAgentId: string,
    roleInRoom: string | null,
    stanceRole?: string | null,
  ): ChannelMember | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const validRoleInRoom = ChannelMemberSchema.shape.roleInRoom.parse(roleInRoom);
    if (stanceRole !== undefined) {
      const validStanceRole = ChannelMemberSchema.shape.stanceRole.parse(stanceRole);
      const res = this.store.run(
        `UPDATE channel_members
         SET role_in_room = ?, stance_role = ?
         WHERE channel_id = ? AND roster_agent_id = ?`,
        validRoleInRoom,
        validStanceRole,
        validChannelId,
        validAgentId,
      );
      if (res.changes === 0) {
        return null;
      }
      return this.find(validChannelId, validAgentId);
    }
    const res = this.store.run(
      `UPDATE channel_members SET role_in_room = ? WHERE channel_id = ? AND roster_agent_id = ?`,
      validRoleInRoom,
      validChannelId,
      validAgentId,
    );
    if (res.changes === 0) {
      return null;
    }
    return this.find(validChannelId, validAgentId);
  }

  updateStanceRole(
    channelId: string,
    rosterAgentId: string,
    stanceRole: string | null,
  ): ChannelMember | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const validStanceRole = ChannelMemberSchema.shape.stanceRole.parse(stanceRole);
    const res = this.store.run(
      `UPDATE channel_members SET stance_role = ? WHERE channel_id = ? AND roster_agent_id = ?`,
      validStanceRole,
      validChannelId,
      validAgentId,
    );
    if (res.changes === 0) {
      return null;
    }
    return this.find(validChannelId, validAgentId);
  }

  remove(channelId: string, rosterAgentId: string): boolean {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const res = this.store.run(
      'DELETE FROM channel_members WHERE channel_id = ? AND roster_agent_id = ?',
      validChannelId,
      validAgentId,
    );
    return res.changes > 0;
  }
}

export interface CreateMessageInput {
  channelId: string;
  senderType: MessageSenderType;
  senderAgentId?: string | null;
  content: string;
  metadata?: MessageMetadata;
  createdAt?: string;
}

function mapMessageRow(row: Record<string, unknown>): Message {
  return MessageSchema.parse({
    id: expectInt(row['id'], 'id'),
    channelId: expectString(row['channel_id'], 'channel_id'),
    senderType: expectString(row['sender_type'], 'sender_type'),
    senderAgentId: expectNullableString(row['sender_agent_id'], 'sender_agent_id'),
    content: expectString(row['content'], 'content'),
    metadata: parseJsonColumn<unknown>(row['metadata_json'], 'metadata_json'),
    createdAt: expectString(row['created_at'], 'created_at'),
  });
}

export class MessagesRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateMessageInput): Message {
    const createdAt = input.createdAt ?? new Date().toISOString();
    // Validate with placeholder positive id before inserting.
    const validated = MessageSchema.parse({
      id: 1,
      channelId: input.channelId,
      senderType: input.senderType,
      senderAgentId: input.senderAgentId ?? null,
      content: input.content,
      metadata: input.metadata ?? {},
      createdAt,
    });

    const res = this.store.run(
      `INSERT INTO messages (channel_id, sender_type, sender_agent_id, content, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      validated.channelId,
      validated.senderType,
      validated.senderAgentId,
      validated.content,
      JSON.stringify(validated.metadata),
      validated.createdAt,
    );

    return MessageSchema.parse({
      ...validated,
      id: res.lastInsertRowid,
    });
  }

  append(input: CreateMessageInput): Message {
    return this.create(input);
  }

  findById(id: number): Message | null {
    const validId = PositiveSafeIntSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
       FROM messages
       WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapMessageRow(row);
  }

  listByChannel(channelId: string, options?: { limit?: number }): Message[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    if (options?.limit !== undefined) {
      const limit = PositiveSafeIntSchema.parse(options.limit);
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
         FROM messages
         WHERE channel_id = ?
         ORDER BY id ASC
         LIMIT ?`,
        validChannelId,
        limit,
      );
      return rows.map(mapMessageRow);
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
       FROM messages
       WHERE channel_id = ?
       ORDER BY id ASC`,
      validChannelId,
    );
    return rows.map(mapMessageRow);
  }

  listAfterId(channelId: string, afterMsgId: number, limit = 500): Message[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAfter = NonNegativeSafeIntSchema.parse(afterMsgId);
    const validLimit = PositiveSafeIntSchema.parse(limit);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
       FROM messages
       WHERE channel_id = ? AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
      validChannelId,
      validAfter,
      validLimit,
    );
    return rows.map(mapMessageRow);
  }

  listRecent(channelId: string, limit = 50): Message[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    if (!Number.isFinite(limit)) {
      throw new RangeError('limit must be a finite number.');
    }
    const clampedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
       FROM messages
       WHERE channel_id = ?
       ORDER BY id DESC
       LIMIT ?`,
      validChannelId,
      clampedLimit,
    );
    return rows.reverse().map(mapMessageRow);
  }

  delete(id: number): boolean {
    const validId = PositiveSafeIntSchema.parse(id);
    const res = this.store.run('DELETE FROM messages WHERE id = ?', validId);
    return res.changes > 0;
  }
}

export interface UpsertRoomAgentSessionInput {
  channelId: string;
  rosterAgentId: string;
  cliSessionId?: string | null;
  sandboxPath?: string | null;
  lastSeenMsgId?: number;
  updatedAt?: string;
}

function mapRoomAgentSessionRow(row: Record<string, unknown>): RoomAgentSession {
  return RoomAgentSessionSchema.parse({
    channelId: expectString(row['channel_id'], 'channel_id'),
    rosterAgentId: expectString(row['roster_agent_id'], 'roster_agent_id'),
    cliSessionId: expectNullableString(row['cli_session_id'], 'cli_session_id'),
    sandboxPath: expectNullableString(row['sandbox_path'], 'sandbox_path'),
    lastSeenMsgId: expectInt(row['last_seen_msg_id'], 'last_seen_msg_id'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class RoomAgentSessionsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  upsert(input: UpsertRoomAgentSessionInput): RoomAgentSession {
    const parsed = RoomAgentSessionSchema.parse({
      channelId: input.channelId,
      rosterAgentId: input.rosterAgentId,
      cliSessionId: input.cliSessionId ?? null,
      sandboxPath: input.sandboxPath ?? null,
      lastSeenMsgId: input.lastSeenMsgId ?? 0,
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    });

    this.store.run(
      `INSERT INTO room_agent_sessions (
        channel_id, roster_agent_id, cli_session_id, sandbox_path, last_seen_msg_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel_id, roster_agent_id) DO UPDATE SET
        cli_session_id = excluded.cli_session_id,
        sandbox_path = excluded.sandbox_path,
        last_seen_msg_id = excluded.last_seen_msg_id,
        updated_at = excluded.updated_at`,
      parsed.channelId,
      parsed.rosterAgentId,
      parsed.cliSessionId,
      parsed.sandboxPath,
      parsed.lastSeenMsgId,
      parsed.updatedAt,
    );
    return parsed;
  }

  find(channelId: string, rosterAgentId: string): RoomAgentSession | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT channel_id, roster_agent_id, cli_session_id, sandbox_path, last_seen_msg_id, updated_at
       FROM room_agent_sessions
       WHERE channel_id = ? AND roster_agent_id = ?`,
      validChannelId,
      validAgentId,
    );
    return row === null ? null : mapRoomAgentSessionRow(row);
  }

  listByChannel(channelId: string): RoomAgentSession[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT channel_id, roster_agent_id, cli_session_id, sandbox_path, last_seen_msg_id, updated_at
       FROM room_agent_sessions
       WHERE channel_id = ?
       ORDER BY roster_agent_id ASC`,
      validChannelId,
    );
    return rows.map(mapRoomAgentSessionRow);
  }

  updateLastSeenMsgId(
    channelId: string,
    rosterAgentId: string,
    lastSeenMsgId: number,
    updatedAt?: string,
  ): RoomAgentSession | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const validMsgId = NonNegativeSafeIntSchema.parse(lastSeenMsgId);
    const ts = IsoDateTimeSchema.parse(updatedAt ?? new Date().toISOString());

    const res = this.store.run(
      `UPDATE room_agent_sessions
       SET last_seen_msg_id = ?, updated_at = ?
       WHERE channel_id = ? AND roster_agent_id = ?`,
      validMsgId,
      ts,
      validChannelId,
      validAgentId,
    );
    if (res.changes === 0) {
      return null;
    }
    return this.find(validChannelId, validAgentId);
  }

  clearCliSession(
    channelId: string,
    rosterAgentId: string,
    opts?: { resetLastSeen?: boolean; updatedAt?: string },
  ): RoomAgentSession | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const ts = IsoDateTimeSchema.parse(opts?.updatedAt ?? new Date().toISOString());
    const resetLastSeen = opts?.resetLastSeen === true;

    const res = resetLastSeen
      ? this.store.run(
          `UPDATE room_agent_sessions
           SET cli_session_id = NULL, last_seen_msg_id = 0, updated_at = ?
           WHERE channel_id = ? AND roster_agent_id = ?`,
          ts,
          validChannelId,
          validAgentId,
        )
      : this.store.run(
          `UPDATE room_agent_sessions
           SET cli_session_id = NULL, updated_at = ?
           WHERE channel_id = ? AND roster_agent_id = ?`,
          ts,
          validChannelId,
          validAgentId,
        );
    if (res.changes === 0) {
      return null;
    }
    return this.find(validChannelId, validAgentId);
  }

  delete(channelId: string, rosterAgentId: string): boolean {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const res = this.store.run(
      'DELETE FROM room_agent_sessions WHERE channel_id = ? AND roster_agent_id = ?',
      validChannelId,
      validAgentId,
    );
    return res.changes > 0;
  }
}

export interface CreateRequirementCardInput {
  id: string;
  workspaceId: string;
  sourceGroupRoomId: string;
  targetPlannerChannelId?: string | null;
  sourceMessageIds?: number[];
  title: string;
  backgroundGoal: string;
  agreedDecisions?: string[];
  excludedScope?: string[];
  relatedCodePaths?: string[];
  status?: RequirementCardStatus;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateRequirementCardInput {
  targetPlannerChannelId?: string | null;
  sourceMessageIds?: number[];
  title?: string;
  backgroundGoal?: string;
  agreedDecisions?: string[];
  excludedScope?: string[];
  relatedCodePaths?: string[];
  status?: RequirementCardStatus;
  updatedAt?: string;
}

const SELECT_REQ_CARD_COLUMNS = `
  id, workspace_id, source_group_room_id, target_planner_channel_id,
  source_message_ids_json, title, background_goal, agreed_decisions_json,
  excluded_scope_json, related_code_paths_json, status, created_at, updated_at
`;

function mapRequirementCardRow(row: Record<string, unknown>): RequirementCard {
  return RequirementCardSchema.parse({
    id: expectString(row['id'], 'id'),
    workspaceId: expectString(row['workspace_id'], 'workspace_id'),
    sourceGroupRoomId: expectString(row['source_group_room_id'], 'source_group_room_id'),
    targetPlannerChannelId: expectNullableString(
      row['target_planner_channel_id'],
      'target_planner_channel_id',
    ),
    sourceMessageIds: parseJsonColumn<unknown>(
      row['source_message_ids_json'],
      'source_message_ids_json',
    ),
    title: expectString(row['title'], 'title'),
    backgroundGoal: expectString(row['background_goal'], 'background_goal'),
    agreedDecisions: parseJsonColumn<unknown>(
      row['agreed_decisions_json'],
      'agreed_decisions_json',
    ),
    excludedScope: parseJsonColumn<unknown>(row['excluded_scope_json'], 'excluded_scope_json'),
    relatedCodePaths: parseJsonColumn<unknown>(
      row['related_code_paths_json'],
      'related_code_paths_json',
    ),
    status: expectString(row['status'], 'status'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class RequirementCardsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateRequirementCardInput): RequirementCard {
    const now = new Date().toISOString();
    const parsed = RequirementCardSchema.parse({
      id: input.id,
      workspaceId: input.workspaceId,
      sourceGroupRoomId: input.sourceGroupRoomId,
      targetPlannerChannelId: input.targetPlannerChannelId ?? null,
      sourceMessageIds: input.sourceMessageIds ?? [],
      title: input.title,
      backgroundGoal: input.backgroundGoal,
      agreedDecisions: input.agreedDecisions ?? [],
      excludedScope: input.excludedScope ?? [],
      relatedCodePaths: input.relatedCodePaths ?? [],
      status: input.status ?? 'draft',
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO requirement_cards (
        id, workspace_id, source_group_room_id, target_planner_channel_id,
        source_message_ids_json, title, background_goal, agreed_decisions_json,
        excluded_scope_json, related_code_paths_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.workspaceId,
      parsed.sourceGroupRoomId,
      parsed.targetPlannerChannelId,
      JSON.stringify(parsed.sourceMessageIds),
      parsed.title,
      parsed.backgroundGoal,
      JSON.stringify(parsed.agreedDecisions),
      JSON.stringify(parsed.excludedScope),
      JSON.stringify(parsed.relatedCodePaths),
      parsed.status,
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): RequirementCard | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_REQ_CARD_COLUMNS} FROM requirement_cards WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapRequirementCardRow(row);
  }

  listByWorkspace(workspaceId: string): RequirementCard[] {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_REQ_CARD_COLUMNS}
       FROM requirement_cards
       WHERE workspace_id = ?
       ORDER BY created_at ASC, id ASC`,
      validWsId,
    );
    return rows.map(mapRequirementCardRow);
  }

  listBySourceRoom(sourceGroupRoomId: string): RequirementCard[] {
    const validRoomId = EntityIdSchema.parse(sourceGroupRoomId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_REQ_CARD_COLUMNS}
       FROM requirement_cards
       WHERE source_group_room_id = ?
       ORDER BY created_at ASC, id ASC`,
      validRoomId,
    );
    return rows.map(mapRequirementCardRow);
  }

  update(id: string, patch: UpdateRequirementCardInput): RequirementCard | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = RequirementCardSchema.parse({
        ...existing,
        ...(patch.targetPlannerChannelId !== undefined
          ? { targetPlannerChannelId: patch.targetPlannerChannelId }
          : {}),
        ...(patch.sourceMessageIds !== undefined
          ? { sourceMessageIds: patch.sourceMessageIds }
          : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.backgroundGoal !== undefined ? { backgroundGoal: patch.backgroundGoal } : {}),
        ...(patch.agreedDecisions !== undefined ? { agreedDecisions: patch.agreedDecisions } : {}),
        ...(patch.excludedScope !== undefined ? { excludedScope: patch.excludedScope } : {}),
        ...(patch.relatedCodePaths !== undefined
          ? { relatedCodePaths: patch.relatedCodePaths }
          : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE requirement_cards
         SET target_planner_channel_id = ?, source_message_ids_json = ?, title = ?,
             background_goal = ?, agreed_decisions_json = ?, excluded_scope_json = ?,
             related_code_paths_json = ?, status = ?, updated_at = ?
         WHERE id = ?`,
        merged.targetPlannerChannelId,
        JSON.stringify(merged.sourceMessageIds),
        merged.title,
        merged.backgroundGoal,
        JSON.stringify(merged.agreedDecisions),
        JSON.stringify(merged.excludedScope),
        JSON.stringify(merged.relatedCodePaths),
        merged.status,
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM requirement_cards WHERE id = ?', validId);
    return res.changes > 0;
  }
}
