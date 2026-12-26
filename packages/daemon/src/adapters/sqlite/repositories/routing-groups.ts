import { randomUUID } from 'node:crypto';
import {
  EntityIdSchema,
  type RoutingRevisionSource,
  type TaskRoutingClassifierConfig,
  type TaskRoutingGroup,
  type TaskRoutingGroupRevision,
  TaskRoutingGroupRevisionSchema,
  TaskRoutingGroupSchema,
  type TaskRoutingRule,
} from '@agent-delegate/contracts';
import {
  expectInt,
  expectNullableString,
  expectString,
  parseJsonColumn,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export interface SaveTaskRoutingGroupInput {
  readonly id?: string;
  readonly workspaceId: string | null;
  readonly name: string;
  readonly note?: string;
  readonly mainPlannerRoleId: string;
  readonly fallbackPlannerRoleIds?: readonly string[];
  readonly classifierConfig?: TaskRoutingClassifierConfig;
  readonly candidateRolePoolIds?: readonly string[];
  readonly rules?: readonly TaskRoutingRule[];
  readonly revisionSource?: RoutingRevisionSource;
  readonly revisionSummary?: string;
  readonly updatedAt?: string;
}

const SELECT_ROUTING_GROUP_COLUMNS = `
  id, workspace_id, name, note, main_planner_role_id, fallback_planner_role_ids_json,
  classifier_config_json, candidate_role_pool_json, rules_json, revision, updated_at
`;

function mapRoutingGroupRow(row: Record<string, unknown>): TaskRoutingGroup {
  return TaskRoutingGroupSchema.parse({
    id: expectString(row['id'], 'id'),
    workspaceId: expectNullableString(row['workspace_id'], 'workspace_id'),
    name: expectString(row['name'], 'name'),
    note: expectString(row['note'], 'note'),
    mainPlannerRoleId: expectString(row['main_planner_role_id'], 'main_planner_role_id'),
    fallbackPlannerRoleIds: parseJsonColumn<unknown>(
      row['fallback_planner_role_ids_json'],
      'fallback_planner_role_ids_json',
    ),
    classifierConfig: parseJsonColumn<unknown>(
      row['classifier_config_json'],
      'classifier_config_json',
    ),
    candidateRolePoolIds: parseJsonColumn<unknown>(
      row['candidate_role_pool_json'],
      'candidate_role_pool_json',
    ),
    rules: parseJsonColumn<unknown>(row['rules_json'], 'rules_json'),
    revision: expectInt(row['revision'], 'revision'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

function mapRevisionRow(row: Record<string, unknown>): TaskRoutingGroupRevision {
  return TaskRoutingGroupRevisionSchema.parse({
    id: expectString(row['id'], 'id'),
    routingGroupId: expectString(row['routing_group_id'], 'routing_group_id'),
    revision: expectInt(row['revision'], 'revision'),
    source: expectString(row['source'], 'source'),
    summary: expectString(row['summary'], 'summary'),
    snapshot: parseJsonColumn<unknown>(row['snapshot_json'], 'snapshot_json'),
    createdAt: expectString(row['created_at'], 'created_at'),
  });
}

export class TaskRoutingGroupsRepository {
  private hasTableCache = false;

  constructor(private readonly store: SqliteStoreLike) {}

  private hasTable(): boolean {
    if (this.hasTableCache) {
      return true;
    }
    const row = this.store.queryOne<Record<string, unknown>>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_routing_groups'",
    );
    if (row !== null) {
      this.hasTableCache = true;
    }
    return row !== null;
  }

  findById(id: string): TaskRoutingGroup | null {
    if (!this.hasTable()) {
      return null;
    }
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_ROUTING_GROUP_COLUMNS} FROM task_routing_groups WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapRoutingGroupRow(row);
  }

  findGlobal(): TaskRoutingGroup | null {
    if (!this.hasTable()) {
      return null;
    }
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_ROUTING_GROUP_COLUMNS} FROM task_routing_groups WHERE workspace_id IS NULL LIMIT 1`,
    );
    return row === null ? null : mapRoutingGroupRow(row);
  }

  findByWorkspace(workspaceId: string): TaskRoutingGroup | null {
    if (!this.hasTable()) {
      return null;
    }
    const validWsId = EntityIdSchema.parse(workspaceId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_ROUTING_GROUP_COLUMNS} FROM task_routing_groups WHERE workspace_id = ? LIMIT 1`,
      validWsId,
    );
    return row === null ? null : mapRoutingGroupRow(row);
  }

  findActive(workspaceId?: string | null): {
    readonly group: TaskRoutingGroup | null;
    readonly inheritedFromGlobal: boolean;
  } {
    if (workspaceId !== undefined && workspaceId !== null) {
      const wsGroup = this.findByWorkspace(workspaceId);
      if (wsGroup !== null) {
        return { group: wsGroup, inheritedFromGlobal: false };
      }
      const globalGroup = this.findGlobal();
      return { group: globalGroup, inheritedFromGlobal: globalGroup !== null };
    }
    return { group: this.findGlobal(), inheritedFromGlobal: false };
  }

  save(input: SaveTaskRoutingGroupInput): {
    readonly group: TaskRoutingGroup;
    readonly revisionRecord: TaskRoutingGroupRevision;
  } {
    const now = input.updatedAt ?? new Date().toISOString();
    return this.store.withTransaction(() => {
      const existing =
        input.workspaceId !== null
          ? this.findByWorkspace(input.workspaceId)
          : this.findGlobal();
      const groupId =
        existing?.id ??
        (input.id !== undefined
          ? EntityIdSchema.parse(input.id)
          : input.workspaceId === null
            ? 'rg_global_default'
            : `rg_${randomUUID()}`);
      const nextRevision = (existing?.revision ?? 0) + 1;

      const parsed = TaskRoutingGroupSchema.parse({
        id: groupId,
        workspaceId: input.workspaceId,
        name: input.name,
        note: input.note ?? '',
        mainPlannerRoleId: input.mainPlannerRoleId,
        fallbackPlannerRoleIds: [...(input.fallbackPlannerRoleIds ?? [])],
        classifierConfig: input.classifierConfig ??
          existing?.classifierConfig ?? {
            mode: 'auto_fast',
            model: null,
            confidenceThreshold: 0.45,
          },
        candidateRolePoolIds: [...(input.candidateRolePoolIds ?? [])],
        rules: [...(input.rules ?? [])],
        revision: nextRevision,
        updatedAt: now,
      });

      if (existing === null) {
        this.store.run(
          `INSERT INTO task_routing_groups (
            id, workspace_id, name, note, main_planner_role_id, fallback_planner_role_ids_json,
            classifier_config_json, candidate_role_pool_json, rules_json, revision, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          parsed.id,
          parsed.workspaceId,
          parsed.name,
          parsed.note,
          parsed.mainPlannerRoleId,
          JSON.stringify(parsed.fallbackPlannerRoleIds),
          JSON.stringify(parsed.classifierConfig),
          JSON.stringify(parsed.candidateRolePoolIds),
          JSON.stringify(parsed.rules),
          parsed.revision,
          parsed.updatedAt,
        );
      } else {
        this.store.run(
          `UPDATE task_routing_groups
           SET name = ?, note = ?, main_planner_role_id = ?, fallback_planner_role_ids_json = ?,
               classifier_config_json = ?, candidate_role_pool_json = ?, rules_json = ?,
               revision = ?, updated_at = ?
           WHERE id = ?`,
          parsed.name,
          parsed.note,
          parsed.mainPlannerRoleId,
          JSON.stringify(parsed.fallbackPlannerRoleIds),
          JSON.stringify(parsed.classifierConfig),
          JSON.stringify(parsed.candidateRolePoolIds),
          JSON.stringify(parsed.rules),
          parsed.revision,
          parsed.updatedAt,
          parsed.id,
        );
      }

      const revRecord = TaskRoutingGroupRevisionSchema.parse({
        id: `rgrev_${randomUUID()}`,
        routingGroupId: parsed.id,
        revision: parsed.revision,
        source: input.revisionSource ?? 'manual',
        summary: input.revisionSummary ?? '',
        snapshot: parsed,
        createdAt: now,
      });

      this.store.run(
        `INSERT INTO task_routing_group_revisions (
          id, routing_group_id, revision, source, summary, snapshot_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        revRecord.id,
        revRecord.routingGroupId,
        revRecord.revision,
        revRecord.source,
        revRecord.summary,
        JSON.stringify(revRecord.snapshot),
        revRecord.createdAt,
      );

      return { group: parsed, revisionRecord: revRecord };
    });
  }

  listRevisions(routingGroupId: string, limit = 50): TaskRoutingGroupRevision[] {
    if (!this.hasTable()) {
      return [];
    }
    const validId = EntityIdSchema.parse(routingGroupId);
    const clamped = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT id, routing_group_id, revision, source, summary, snapshot_json, created_at
       FROM task_routing_group_revisions
       WHERE routing_group_id = ?
       ORDER BY revision DESC
       LIMIT ?`,
      validId,
      clamped,
    );
    return rows.map(mapRevisionRow);
  }

  findRevision(routingGroupId: string, revision: number): TaskRoutingGroupRevision | null {
    if (!this.hasTable()) {
      return null;
    }
    const validId = EntityIdSchema.parse(routingGroupId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT id, routing_group_id, revision, source, summary, snapshot_json, created_at
       FROM task_routing_group_revisions
       WHERE routing_group_id = ? AND revision = ?`,
      validId,
      revision,
    );
    return row === null ? null : mapRevisionRow(row);
  }
}
