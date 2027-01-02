import { TaskBindings } from './task-bindings.js';
import { randomUUID } from 'node:crypto';
import {
  EntityIdSchema,
  type RoutingLibrary,
  type TaskRoutingClassifierConfig,
  type TaskRoutingGroup,
  type TaskRoutingGroupRevision,
  TaskRoutingGroupRevisionSchema,
  TaskRoutingGroupSchema,
} from '@agent-delegate/contracts';
import {
  expectInt,
  expectNullableString,
  expectString,
  parseJsonColumn,
  type SqliteStoreLike,
} from '../row-normalizer.js';

import type { SaveTaskRoutingGroupInputPort as SaveTaskRoutingGroupInput } from '../../../ports/repositories-plans.js';
import { DaemonServiceError } from '../../../ports/service-errors.js';
type Overrides = Record<string, NonNullable<TaskRoutingClassifierConfig['sources']>>;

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

  readonly tasks: TaskBindings;
  constructor(private readonly store: SqliteStoreLike) {
    this.tasks = new TaskBindings(store);
  }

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

  atomic<T>(fn: () => T) {
    return this.store.withTransaction(fn);
  }

  private selection(ws: string | null) {
    const row = this.store.queryOne<{
      group_id: string | null;
      version: number;
      overrides_json: string;
    }>(
      'SELECT group_id,version,overrides_json FROM routing_selections WHERE workspace_id IS ?',
      ws,
    );
    return {
      id: row?.group_id ?? null,
      version: row?.version ?? 0,
      overrides: parseJsonColumn<Overrides>(row?.overrides_json ?? '{}', 'overrides_json'),
    };
  }

  findGlobal() {
    const id = this.selection(null).id;
    return id ? this.findById(id) : null;
  }

  findByWorkspace(ws: string) {
    const id = this.selection(ws).id;
    return id ? this.findById(id) : null;
  }

  library(ws: string | null): RoutingLibrary {
    const current = this.selection(ws);
    const defaultId = this.selection(null).id;
    const groups = this.store
      .queryAll(
        `SELECT ${SELECT_ROUTING_GROUP_COLUMNS} FROM task_routing_groups
       WHERE workspace_id IS NULL OR workspace_id IS ? ORDER BY name,id`,
        ws,
      )
      .map(mapRoutingGroupRow);
    const id = current.id ?? defaultId;
    const affectedWorkspaceIds = id
      ? this.store
          .queryAll<{ id: string }>(
            `SELECT w.id FROM workspaces w
       LEFT JOIN routing_selections s ON w.id=s.workspace_id WHERE coalesce(s.group_id,?)=? ORDER BY w.id`,
            defaultId,
            id,
          )
          .map((w) => w.id)
      : [];
    return {
      groups,
      defaultId,
      selectedId: current.id,
      version: current.version,
      overrides: Object.keys(current.overrides),
      affectedWorkspaceIds,
    };
  }

  private updateSelection(ws: string | null, id: string | null, overrides: Overrides) {
    this.store.run(
      `INSERT INTO routing_selections(workspace_id,group_id,overrides_json) VALUES(?,?,?)
      ON CONFLICT DO UPDATE SET group_id=excluded.group_id,version=version+1,overrides_json=excluded.overrides_json`,
      ws,
      id,
      JSON.stringify(overrides),
    );
  }

  select(ws: string | null, id: string | null) {
    const group = id ? this.findById(id) : null;
    if (
      (id && (!group || (group.workspaceId !== null && group.workspaceId !== ws))) ||
      (!id && !ws)
    )
      throw new DaemonServiceError(
        409,
        'ROUTING_UNAVAILABLE',
        '不可选择其他项目的方案或清空全局方案。',
      );
    const current = this.selection(ws);
    if (!ws && current.id)
      this.store.run(
        `INSERT OR IGNORE INTO routing_selections(workspace_id,group_id) SELECT id,NULL FROM workspaces`,
      );
    this.updateSelection(ws, id, current.overrides);
    if (!ws)
      this.store.run(
        'UPDATE routing_selections SET version=version+1 WHERE workspace_id IS NOT NULL AND group_id IS NULL',
      );
  }

  override(ws: string, ruleId: string, sources: Overrides[string] | null) {
    const current = this.selection(ws);
    const overrides = new Map(Object.entries(current.overrides));
    if (sources) overrides.set(ruleId, sources);
    else overrides.delete(ruleId);
    this.updateSelection(ws, current.id, Object.fromEntries(overrides));
  }

  findActive(workspaceId?: string | null) {
    const ws = workspaceId ?? null;
    const selection = this.selection(ws);
    const group = selection.id ? this.findById(selection.id) : this.findGlobal();
    const inheritedFromGlobal = !!ws && !selection.id && !!group;
    if (!group || !Object.keys(selection.overrides).length) return { group, inheritedFromGlobal };
    const sources = new Map(group.classifierConfig.sources?.map((s) => [s.roleId, s]));
    const rules = group.rules.map((rule) => {
      const override = Object.hasOwn(selection.overrides, rule.id)
        ? selection.overrides[rule.id]
        : undefined;
      if (!override) return rule;
      for (const source of override) sources.set(source.roleId, source);
      return { ...rule, targetRoleIds: override.map((s) => s.roleId) };
    });
    const lead = selection.overrides['team_plan'];
    const workers = selection.overrides['team_execute'];
    return {
      group: TaskRoutingGroupSchema.parse({
        ...group,
        rules,
        ...(lead
          ? {
              mainPlannerRoleId: lead[0]!.roleId,
              fallbackPlannerRoleIds: lead.slice(1).map((s) => s.roleId),
            }
          : {}),
        ...(workers ? { candidateRolePoolIds: workers.map((s) => s.roleId) } : {}),
        classifierConfig: { ...group.classifierConfig, sources: [...sources.values()] },
      }),
      inheritedFromGlobal,
    };
  }

  forTask(ws: string, taskId?: number) {
    if (taskId !== undefined) {
      const row = this.store.queryOne<{ snapshot: string }>(
        `SELECT b.snapshot FROM task_bindings b JOIN channels c ON c.id=b.channel_id
        WHERE b.task_id=? AND c.workspace_id=? ORDER BY b.version DESC LIMIT 1`,
        taskId,
        ws,
      );
      return row ? TaskRoutingGroupSchema.parse(parseJsonColumn(row.snapshot, 'snapshot')) : null;
    }
    return this.findActive(ws).group;
  }

  save(input: SaveTaskRoutingGroupInput): {
    readonly group: TaskRoutingGroup;
    readonly revisionRecord: TaskRoutingGroupRevision;
  } {
    const now = input.updatedAt ?? new Date().toISOString();
    return this.store.withTransaction(() => {
      const ws = input.workspaceId;
      const current = this.selection(ws);
      const scoped = current.id ? this.findById(current.id) : null;
      const target = input.id ? this.findById(input.id) : scoped;
      if (target?.workspaceId && target.workspaceId !== ws)
        throw new DaemonServiceError(403, 'ROUTING_UNAVAILABLE', '方案不属于此项目。');
      const visible = target ?? this.findGlobal();
      if (
        (input.expectedRevision !== undefined &&
          input.expectedRevision !== (visible?.revision ?? 0)) ||
        (input.expectedVersion !== undefined && input.expectedVersion !== current.version)
      )
        throw new DaemonServiceError(409, 'ROUTING_CONFLICT', '方案已变更，请刷新后核对。');
      const existing = input.create ? null : target;
      const groupId =
        existing?.id ??
        (input.create
          ? 'rg_' + randomUUID()
          : (input.id ?? (ws === null ? 'rg_global_default' : 'rg_' + randomUUID())));
      const nextRevision = (existing?.revision ?? 0) + 1;

      const parsed = TaskRoutingGroupSchema.parse({
        id: groupId,
        workspaceId: existing ? existing.workspaceId : input.create ? null : ws,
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

      if (!existing) this.select(ws, parsed.id);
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
