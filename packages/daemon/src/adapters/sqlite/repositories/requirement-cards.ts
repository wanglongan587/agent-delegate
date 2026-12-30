import {
  EntityIdSchema,
  type RequirementCard,
  RequirementCardSchema,
  type RequirementClause,
} from '@agent-delegate/contracts';
import { buildRequirementClauses } from '../../../domain/plan/spec-trace-policy.js';
import {
  expectNullableString,
  expectString,
  parseJsonColumn,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export interface CreateRequirementCardInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly sourceGroupRoomId: string;
  readonly sourceMessageIds: readonly number[];
  readonly title: string;
  readonly backgroundGoal: string;
  readonly agreedDecisions: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly excludedScope: readonly string[];
  readonly unresolved: readonly string[];
  readonly relatedCodePaths: readonly string[];
  readonly clauses?: readonly RequirementClause[];
  readonly createdAt: string;
  readonly updatedAt?: string;
}

const SELECT_COLUMNS = `
  id, workspace_id, source_group_room_id, target_planner_channel_id, source_message_ids_json,
  title, background_goal, agreed_decisions_json, acceptance_criteria_json, excluded_scope_json,
  unresolved_json, related_code_paths_json, clauses_json, status, created_at, updated_at
`;

function mapRow(row: Record<string, unknown>): RequirementCard {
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
    acceptanceCriteria:
      row['acceptance_criteria_json'] == null
        ? []
        : parseJsonColumn<unknown>(row['acceptance_criteria_json'], 'acceptance_criteria_json'),
    excludedScope: parseJsonColumn<unknown>(row['excluded_scope_json'], 'excluded_scope_json'),
    unresolved: parseJsonColumn<unknown>(row['unresolved_json'], 'unresolved_json'),
    relatedCodePaths: parseJsonColumn<unknown>(
      row['related_code_paths_json'],
      'related_code_paths_json',
    ),
    clauses:
      row['clauses_json'] == null
        ? []
        : parseJsonColumn<unknown>(row['clauses_json'], 'clauses_json'),
    status: expectString(row['status'], 'status'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class RequirementCardsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateRequirementCardInput): RequirementCard {
    const createdAt = input.createdAt;
    const updatedAt = input.updatedAt ?? createdAt;
    const acceptanceCriteria = [...(input.acceptanceCriteria ?? [])];
    const clauses = buildRequirementClauses({
      agreedDecisions: input.agreedDecisions,
      acceptanceCriteria,
      excludedScope: input.excludedScope,
      ...(input.clauses !== undefined ? { clauses: input.clauses } : {}),
      defaultMessageIds: input.sourceMessageIds,
    });
    const validated = RequirementCardSchema.parse({
      id: EntityIdSchema.parse(input.id),
      workspaceId: input.workspaceId,
      sourceGroupRoomId: input.sourceGroupRoomId,
      targetPlannerChannelId: null,
      sourceMessageIds: [...input.sourceMessageIds],
      title: input.title,
      backgroundGoal: input.backgroundGoal,
      agreedDecisions: [...input.agreedDecisions],
      acceptanceCriteria,
      excludedScope: [...input.excludedScope],
      unresolved: [...input.unresolved],
      relatedCodePaths: [...input.relatedCodePaths],
      clauses,
      status: 'draft',
      createdAt,
      updatedAt,
    });

    this.store.run(
      `INSERT INTO requirement_cards (
         id, workspace_id, source_group_room_id, target_planner_channel_id, source_message_ids_json,
         title, background_goal, agreed_decisions_json, acceptance_criteria_json, excluded_scope_json,
         unresolved_json, related_code_paths_json, clauses_json, status, created_at, updated_at
       ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      validated.id,
      validated.workspaceId,
      validated.sourceGroupRoomId,
      JSON.stringify(validated.sourceMessageIds),
      validated.title,
      validated.backgroundGoal,
      JSON.stringify(validated.agreedDecisions),
      JSON.stringify(validated.acceptanceCriteria),
      JSON.stringify(validated.excludedScope),
      JSON.stringify(validated.unresolved),
      JSON.stringify(validated.relatedCodePaths),
      JSON.stringify(validated.clauses),
      validated.createdAt,
      validated.updatedAt,
    );

    return validated;
  }

  findById(id: string): RequirementCard | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_COLUMNS} FROM requirement_cards WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapRow(row);
  }

  listBySourceRoom(sourceGroupRoomId: string): RequirementCard[] {
    const validId = EntityIdSchema.parse(sourceGroupRoomId);
    return this.store
      .queryAll<Record<string, unknown>>(
        `SELECT ${SELECT_COLUMNS} FROM requirement_cards
         WHERE source_group_room_id = ?
         ORDER BY created_at ASC, id ASC`,
        validId,
      )
      .map(mapRow);
  }

  listByTargetChannel(targetPlannerChannelId: string): RequirementCard[] {
    const validId = EntityIdSchema.parse(targetPlannerChannelId);
    return this.store
      .queryAll<Record<string, unknown>>(
        `SELECT ${SELECT_COLUMNS} FROM requirement_cards
         WHERE target_planner_channel_id = ?
         ORDER BY created_at ASC, id ASC`,
        validId,
      )
      .map(mapRow);
  }

  markHandedOff(id: string, targetPlannerChannelId: string, updatedAt: string): RequirementCard {
    const validId = EntityIdSchema.parse(id);
    const validChannelId = EntityIdSchema.parse(targetPlannerChannelId);
    const res = this.store.run(
      `UPDATE requirement_cards
       SET status = 'handed_off', target_planner_channel_id = ?, updated_at = ?
       WHERE id = ? AND status != 'handed_off'`,
      validChannelId,
      updatedAt,
      validId,
    );
    if (res.changes === 0) {
      const existing = this.findById(validId);
      if (existing === null) {
        throw new Error(`RequirementCard "${validId}" not found.`);
      }
      throw new Error(`RequirementCard "${validId}" is already handed off.`);
    }
    const updated = this.findById(validId);
    if (updated === null) {
      throw new Error(`RequirementCard "${validId}" disappeared after hand-off.`);
    }
    return updated;
  }
}
