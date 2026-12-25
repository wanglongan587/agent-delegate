import {
  type AdapterId,
  type Channel,
  type ChannelMember,
  ChannelMemberSchema,
  ChannelSchema,
  type ChannelType,
  ChannelTypeSchema,
  DEFAULT_CHANNEL_ISOLATION_MODE,
  type DefaultResponderMode,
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
  type RoomAgentSession,
  RoomAgentSessionSchema,
  type RoomMode,
  RoomModeSchema,
} from '@agent-delegate/contracts';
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
  isolationMode?: IsolationMode;
  defaultRoleId?: string | null;
  sessionAdapterOverride?: AdapterId | null;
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
  defaultResponderMode?: DefaultResponderMode;
  defaultResponderMemberId?: string | null;
  /** M5 ④（07 §7）：房间调性；不传则沿用 DB 默认 consensus。 */
  roomMode?: RoomMode;
  pinned?: boolean;
  isolationMode?: IsolationMode;
  defaultRoleId?: string | null;
  sessionAdapterOverride?: AdapterId | null;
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
  defaultResponderMode?: DefaultResponderMode;
  defaultResponderMemberId?: string | null;
  /** M5 ④（07 §7）：房间调性；不传则沿用 DB 默认 consensus。 */
  roomMode?: RoomMode;
  pinned?: boolean;
  isolationMode?: IsolationMode;
  defaultRoleId?: string | null;
  sessionAdapterOverride?: AdapterId | null;
  sessionModelOverride?: string | null;
  sessionEffortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  updatedAt?: string;
}

const SELECT_CHANNEL_COLUMNS_LEGACY = `
  id, workspace_id, type, title, planner_agent_id, active_plan_id, room_mode,
  pinned, isolation_mode, default_role_id,
  session_adapter_override, session_model_override, session_effort_override, auto_approve_plans,
  default_responder_mode, default_responder_member_id,
  created_at, updated_at
`;

const SELECT_CHANNEL_COLUMNS_V12 = `
  id, workspace_id, type, title, planner_agent_id, active_plan_id, room_mode,
  pinned, isolation_mode, default_role_id,
  session_adapter_override, session_model_override, session_effort_override, extended_session_effort_override,
  auto_approve_plans,
  default_responder_mode, default_responder_member_id,
  created_at, updated_at
`;

function clampSessionEffortForLegacyColumn(effort: ReasoningEffort | null): string | null {
  if (effort === null) {
    return null;
  }
  return effort === 'max' || effort === 'ultra' ? 'xhigh' : effort;
}

function mapChannelRow(row: Record<string, unknown>): Channel {
  const type = expectString(row['type'], 'type');
  const extendedSessionEffort =
    row['extended_session_effort_override'] !== undefined
      ? expectNullableString(
          row['extended_session_effort_override'],
          'extended_session_effort_override',
        )
      : null;
  const legacySessionEffort = expectNullableString(
    row['session_effort_override'],
    'session_effort_override',
  );
  const commonV4Fields = {
    pinned: fromSqliteBool(row['pinned'], 'pinned'),
    isolationMode: expectString(row['isolation_mode'], 'isolation_mode'),
    defaultRoleId: expectNullableString(row['default_role_id'], 'default_role_id'),
    sessionAdapterOverride: expectNullableString(
      row['session_adapter_override'],
      'session_adapter_override',
    ),
    sessionModelOverride: expectNullableString(
      row['session_model_override'],
      'session_model_override',
    ),
    sessionEffortOverride: extendedSessionEffort ?? legacySessionEffort,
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
  const rawDefaultMode = expectNullableString(
    row['default_responder_mode'] ?? null,
    'default_responder_mode',
  );
  const rawDefaultMemberId = expectNullableString(
    row['default_responder_member_id'] ?? null,
    'default_responder_member_id',
  );
  const rawRoomMode = expectNullableString(row['room_mode'] ?? null, 'room_mode');
  return ChannelSchema.parse({
    id: expectString(row['id'], 'id'),
    workspaceId: expectString(row['workspace_id'], 'workspace_id'),
    type: 'group',
    title: expectString(row['title'], 'title'),
    defaultResponderMode: rawDefaultMode ?? 'auto',
    defaultResponderMemberId: rawDefaultMemberId ?? null,
    ...(rawRoomMode !== null ? { roomMode: RoomModeSchema.parse(rawRoomMode) } : {}),
    ...commonV4Fields,
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class ChannelsRepository {
  private hasV12EffortCache = false;

  constructor(private readonly store: SqliteStoreLike) {}

  private hasV12EffortColumn(): boolean {
    if (this.hasV12EffortCache) {
      return true;
    }
    const cols = this.store.queryAll<{ name?: string }>('PRAGMA table_info(channels)');
    const found = cols.some((c) => c.name === 'extended_session_effort_override');
    if (found) {
      this.hasV12EffortCache = true;
    }
    return found;
  }

  private selectColumns(): string {
    return this.hasV12EffortColumn() ? SELECT_CHANNEL_COLUMNS_V12 : SELECT_CHANNEL_COLUMNS_LEGACY;
  }

  create(input: CreateChannelInput): Channel {
    const now = new Date().toISOString();
    const hasV12 = this.hasV12EffortColumn();
    const commonV4Input = {
      pinned: input.pinned ?? false,
      isolationMode: input.isolationMode ?? DEFAULT_CHANNEL_ISOLATION_MODE,
      defaultRoleId: input.defaultRoleId ?? null,
      sessionAdapterOverride: input.sessionAdapterOverride ?? null,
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

      const legacyEffort = clampSessionEffortForLegacyColumn(parsed.sessionEffortOverride);
      if (hasV12) {
        this.store.run(
          `INSERT INTO channels (
            id, workspace_id, type, title, planner_agent_id, active_plan_id,
            room_mode, scenario_prompt, max_auto_turns, auto_turns_remaining,
            is_paused_for_user, template_id,
            pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id,
            session_adapter_override, session_model_override, session_effort_override,
            extended_session_effort_override, auto_approve_plans,
            default_responder_mode, default_responder_member_id,
            created_at, updated_at
          ) VALUES (?, ?, 'planner', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, 'debate', ?, ?, ?, ?, ?, ?, 'auto', NULL, ?, ?)`,
          parsed.id,
          parsed.workspaceId,
          parsed.title,
          parsed.plannerAgentId,
          parsed.activePlanId,
          toSqliteBool(parsed.pinned),
          parsed.isolationMode,
          parsed.defaultRoleId,
          parsed.sessionAdapterOverride ?? null,
          parsed.sessionModelOverride,
          legacyEffort,
          parsed.sessionEffortOverride,
          toSqliteBool(parsed.autoApprovePlans),
          parsed.createdAt,
          parsed.updatedAt,
        );
      } else {
        this.store.run(
          `INSERT INTO channels (
            id, workspace_id, type, title, planner_agent_id, active_plan_id,
            room_mode, scenario_prompt, max_auto_turns, auto_turns_remaining,
            is_paused_for_user, template_id,
            pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id,
            session_adapter_override, session_model_override, session_effort_override, auto_approve_plans,
            default_responder_mode, default_responder_member_id,
            created_at, updated_at
          ) VALUES (?, ?, 'planner', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, 'debate', ?, ?, ?, ?, ?, 'auto', NULL, ?, ?)`,
          parsed.id,
          parsed.workspaceId,
          parsed.title,
          parsed.plannerAgentId,
          parsed.activePlanId,
          toSqliteBool(parsed.pinned),
          parsed.isolationMode,
          parsed.defaultRoleId,
          parsed.sessionAdapterOverride ?? null,
          parsed.sessionModelOverride,
          legacyEffort,
          toSqliteBool(parsed.autoApprovePlans),
          parsed.createdAt,
          parsed.updatedAt,
        );
      }
      return parsed;
    }

    const parsed = ChannelSchema.parse({
      id: input.id,
      workspaceId: input.workspaceId,
      type: 'group',
      title: input.title,
      defaultResponderMode: input.defaultResponderMode ?? 'auto',
      defaultResponderMemberId: input.defaultResponderMemberId ?? null,
      // M5 ④：DB CHECK 要求 group 行必须有 room_mode；不传时沿用既有默认 consensus。
      roomMode: input.roomMode ?? 'consensus',
      ...commonV4Input,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    }) as GroupRoom;

    const legacyEffort = clampSessionEffortForLegacyColumn(parsed.sessionEffortOverride);
    if (hasV12) {
      this.store.run(
        `INSERT INTO channels (
          id, workspace_id, type, title, planner_agent_id, active_plan_id,
          room_mode, scenario_prompt, max_auto_turns, auto_turns_remaining,
          is_paused_for_user, template_id,
          pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id,
          session_adapter_override, session_model_override, session_effort_override,
          extended_session_effort_override, auto_approve_plans,
          default_responder_mode, default_responder_member_id,
          created_at, updated_at
        ) VALUES (?, ?, 'group', ?, NULL, NULL, ?, NULL, 5, 5, 0, NULL, ?, NULL, ?, 'debate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        parsed.id,
        parsed.workspaceId,
        parsed.title,
        parsed.roomMode ?? 'consensus',
        toSqliteBool(parsed.pinned),
        parsed.isolationMode,
        parsed.defaultRoleId,
        parsed.sessionAdapterOverride ?? null,
        parsed.sessionModelOverride,
        legacyEffort,
        parsed.sessionEffortOverride,
        toSqliteBool(parsed.autoApprovePlans),
        parsed.defaultResponderMode,
        parsed.defaultResponderMemberId,
        parsed.createdAt,
        parsed.updatedAt,
      );
    } else {
      this.store.run(
        `INSERT INTO channels (
          id, workspace_id, type, title, planner_agent_id, active_plan_id,
          room_mode, scenario_prompt, max_auto_turns, auto_turns_remaining,
          is_paused_for_user, template_id,
          pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id,
          session_adapter_override, session_model_override, session_effort_override, auto_approve_plans,
          default_responder_mode, default_responder_member_id,
          created_at, updated_at
        ) VALUES (?, ?, 'group', ?, NULL, NULL, ?, NULL, 5, 5, 0, NULL, ?, NULL, ?, 'debate', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        parsed.id,
        parsed.workspaceId,
        parsed.title,
        parsed.roomMode ?? 'consensus',
        toSqliteBool(parsed.pinned),
        parsed.isolationMode,
        parsed.defaultRoleId,
        parsed.sessionAdapterOverride ?? null,
        parsed.sessionModelOverride,
        legacyEffort,
        toSqliteBool(parsed.autoApprovePlans),
        parsed.defaultResponderMode,
        parsed.defaultResponderMemberId,
        parsed.createdAt,
        parsed.updatedAt,
      );
    }
    return parsed;
  }

  findById(id: string): Channel | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${this.selectColumns()} FROM channels WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapChannelRow(row);
  }

  listByWorkspace(workspaceId: string, type?: ChannelType): Channel[] {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const cols = this.selectColumns();
    if (type !== undefined) {
      const validType = ChannelTypeSchema.parse(type);
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT ${cols}
         FROM channels
         WHERE workspace_id = ? AND type = ?
         ORDER BY created_at ASC, id ASC`,
        validWsId,
        validType,
      );
      return rows.map(mapChannelRow);
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${cols}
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
        ...(patch.autoApprovePlans !== undefined
          ? { autoApprovePlans: patch.autoApprovePlans }
          : {}),
      };

      const hasV12 = this.hasV12EffortColumn();
      if (existing.type === 'planner') {
        const merged = ChannelSchema.parse({
          ...existing,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.plannerAgentId !== undefined ? { plannerAgentId: patch.plannerAgentId } : {}),
          ...(patch.activePlanId !== undefined ? { activePlanId: patch.activePlanId } : {}),
          ...commonPatch,
          updatedAt,
        }) as PlannerChannel;

        const legacyEffort = clampSessionEffortForLegacyColumn(merged.sessionEffortOverride);
        if (hasV12) {
          this.store.run(
            `UPDATE channels
             SET title = ?, planner_agent_id = ?, active_plan_id = ?,
                 pinned = ?, isolation_mode = ?,
                 default_role_id = ?, session_adapter_override = ?, session_model_override = ?,
                 session_effort_override = ?, extended_session_effort_override = ?,
                 auto_approve_plans = ?, updated_at = ?
             WHERE id = ?`,
            merged.title,
            merged.plannerAgentId,
            merged.activePlanId,
            toSqliteBool(merged.pinned),
            merged.isolationMode,
            merged.defaultRoleId,
            merged.sessionAdapterOverride ?? null,
            merged.sessionModelOverride,
            legacyEffort,
            merged.sessionEffortOverride,
            toSqliteBool(merged.autoApprovePlans),
            merged.updatedAt,
            merged.id,
          );
        } else {
          this.store.run(
            `UPDATE channels
             SET title = ?, planner_agent_id = ?, active_plan_id = ?,
                 pinned = ?, isolation_mode = ?,
                 default_role_id = ?, session_adapter_override = ?, session_model_override = ?, session_effort_override = ?,
                 auto_approve_plans = ?, updated_at = ?
             WHERE id = ?`,
            merged.title,
            merged.plannerAgentId,
            merged.activePlanId,
            toSqliteBool(merged.pinned),
            merged.isolationMode,
            merged.defaultRoleId,
            merged.sessionAdapterOverride ?? null,
            merged.sessionModelOverride,
            legacyEffort,
            toSqliteBool(merged.autoApprovePlans),
            merged.updatedAt,
            merged.id,
          );
        }
        return merged;
      }

      const merged = ChannelSchema.parse({
        ...existing,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.roomMode !== undefined ? { roomMode: patch.roomMode } : {}),
        ...(patch.defaultResponderMode !== undefined
          ? { defaultResponderMode: patch.defaultResponderMode }
          : {}),
        ...(patch.defaultResponderMemberId !== undefined
          ? { defaultResponderMemberId: patch.defaultResponderMemberId }
          : {}),
        ...commonPatch,
        updatedAt,
      }) as GroupRoom;

      const legacyEffort = clampSessionEffortForLegacyColumn(merged.sessionEffortOverride);
      if (hasV12) {
        this.store.run(
          `UPDATE channels
           SET title = ?,
               room_mode = ?,
               max_auto_turns = COALESCE(max_auto_turns, 5),
               auto_turns_remaining = COALESCE(auto_turns_remaining, 5),
               is_paused_for_user = COALESCE(is_paused_for_user, 0),
               pinned = ?, isolation_mode = ?,
               default_role_id = ?, session_adapter_override = ?, session_model_override = ?,
               session_effort_override = ?, extended_session_effort_override = ?,
               auto_approve_plans = ?,
               default_responder_mode = ?, default_responder_member_id = ?,
               updated_at = ?
           WHERE id = ?`,
          merged.title,
          merged.roomMode ?? 'consensus',
          toSqliteBool(merged.pinned),
          merged.isolationMode,
          merged.defaultRoleId,
          merged.sessionAdapterOverride ?? null,
          merged.sessionModelOverride,
          legacyEffort,
          merged.sessionEffortOverride,
          toSqliteBool(merged.autoApprovePlans),
          merged.defaultResponderMode,
          merged.defaultResponderMemberId,
          merged.updatedAt,
          merged.id,
        );
      } else {
        this.store.run(
          `UPDATE channels
           SET title = ?,
               room_mode = ?,
               max_auto_turns = COALESCE(max_auto_turns, 5),
               auto_turns_remaining = COALESCE(auto_turns_remaining, 5),
               is_paused_for_user = COALESCE(is_paused_for_user, 0),
               pinned = ?, isolation_mode = ?,
               default_role_id = ?, session_adapter_override = ?, session_model_override = ?, session_effort_override = ?,
               auto_approve_plans = ?,
               default_responder_mode = ?, default_responder_member_id = ?,
               updated_at = ?
           WHERE id = ?`,
          merged.title,
          merged.roomMode ?? 'consensus',
          toSqliteBool(merged.pinned),
          merged.isolationMode,
          merged.defaultRoleId,
          merged.sessionAdapterOverride ?? null,
          merged.sessionModelOverride,
          legacyEffort,
          toSqliteBool(merged.autoApprovePlans),
          merged.defaultResponderMode,
          merged.defaultResponderMemberId,
          merged.updatedAt,
          merged.id,
        );
      }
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
  addedAt?: string;
}

function mapChannelMemberRow(row: Record<string, unknown>): ChannelMember {
  return ChannelMemberSchema.parse({
    channelId: expectString(row['channel_id'], 'channel_id'),
    rosterAgentId: expectString(row['roster_agent_id'], 'roster_agent_id'),
    roleInRoom: expectNullableString(row['role_in_room'], 'role_in_room'),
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
      addedAt: input.addedAt ?? new Date().toISOString(),
    });
    this.store.run(
      `INSERT INTO channel_members (channel_id, roster_agent_id, role_in_room, stance_role, added_at)
       VALUES (?, ?, ?, NULL, ?)`,
      parsed.channelId,
      parsed.rosterAgentId,
      parsed.roleInRoom,
      parsed.addedAt,
    );
    return parsed;
  }

  find(channelId: string, rosterAgentId: string): ChannelMember | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT channel_id, roster_agent_id, role_in_room, added_at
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
      `SELECT channel_id, roster_agent_id, role_in_room, added_at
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
      `SELECT channel_id, roster_agent_id, role_in_room, added_at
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
  ): ChannelMember | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const validRoleInRoom = ChannelMemberSchema.shape.roleInRoom.parse(roleInRoom);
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

function mapContentOnlyMessageRow(row: Record<string, unknown>): Message {
  const toolOnlyTurn = row['tool_only_turn'] === 1 || row['tool_only_turn'] === true;
  const rawAttachments = row['attachments_json'];
  let attachments: unknown = undefined;
  if (typeof rawAttachments === 'string' && rawAttachments.length > 0) {
    try {
      attachments = JSON.parse(rawAttachments);
    } catch {
      attachments = undefined;
    }
  }
  return MessageSchema.parse({
    id: expectInt(row['id'], 'id'),
    channelId: expectString(row['channel_id'], 'channel_id'),
    senderType: expectString(row['sender_type'], 'sender_type'),
    senderAgentId: expectNullableString(row['sender_agent_id'], 'sender_agent_id'),
    content: expectString(row['content'], 'content'),
    metadata: {
      ...(toolOnlyTurn ? { toolOnlyTurn: true } : {}),
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
    },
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

  listAfterId(
    channelId: string,
    afterMsgId: number,
    limit = 500,
    options?: { readonly fields?: 'full' | 'content_only' },
  ): Message[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAfter = NonNegativeSafeIntSchema.parse(afterMsgId);
    const validLimit = PositiveSafeIntSchema.parse(limit);
    if (options?.fields === 'content_only') {
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT id, channel_id, sender_type, sender_agent_id, content, created_at,
                json_extract(metadata_json, '$.toolOnlyTurn') AS tool_only_turn,
                json_extract(metadata_json, '$.attachments') AS attachments_json
         FROM messages
         WHERE channel_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        validChannelId,
        validAfter,
        validLimit,
      );
      return rows.map(mapContentOnlyMessageRow);
    }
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

  mergeMetadata(id: number, patch: Partial<MessageMetadata>): Message | null {
    const validId = PositiveSafeIntSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const nextMsg = MessageSchema.parse({
        ...existing,
        metadata: {
          ...existing.metadata,
          ...patch,
        },
      });
      this.store.run(
        'UPDATE messages SET metadata_json = ? WHERE id = ?',
        JSON.stringify(nextMsg.metadata),
        validId,
      );
      return nextMsg;
    });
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
