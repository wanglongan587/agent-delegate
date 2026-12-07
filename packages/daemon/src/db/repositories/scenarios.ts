import type { SQLInputValue } from 'node:sqlite';
import {
  type AgentDomain,
  AgentDomainSchema,
  EntityIdSchema,
  type IsolationMode,
  type ReasoningEffort,
  type ScenarioMcpMount,
  type ScenarioProfile,
  ScenarioProfileSchema,
  type ScenarioRoleSkillGrant,
} from '@agent-delegate/shared';
import {
  expectNullableString,
  expectString,
  fromSqliteBool,
  parseJsonColumn,
  type SqliteStoreLike,
  toSqliteBool,
} from '../row-normalizer.js';

export interface CreateScenarioProfileInput {
  id: string;
  name: string;
  description?: string;
  workspaceId?: string | null;
  preferredDomain?: AgentDomain | null;
  defaultRoleId?: string | null;
  memoryBlockIds?: string[];
  mcpMounts?: ScenarioMcpMount[];
  roleSkillGrants?: ScenarioRoleSkillGrant[];
  isolationMode?: IsolationMode;
  modelOverride?: string | null;
  effortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  isBuiltin?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateScenarioProfileInput {
  name?: string;
  description?: string;
  workspaceId?: string | null;
  preferredDomain?: AgentDomain | null;
  defaultRoleId?: string | null;
  memoryBlockIds?: string[];
  mcpMounts?: ScenarioMcpMount[];
  roleSkillGrants?: ScenarioRoleSkillGrant[];
  isolationMode?: IsolationMode;
  modelOverride?: string | null;
  effortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  isBuiltin?: boolean;
  updatedAt?: string;
}

const SELECT_SCENARIO_PROFILE_COLUMNS = `
  id, name, description, workspace_id, preferred_domain, default_role_id,
  memory_block_ids_json, mcp_mounts_json, role_skill_grants_json,
  isolation_mode, model_override, effort_override, auto_approve_plans,
  is_builtin, created_at, updated_at
`;

function mapScenarioProfileRow(row: Record<string, unknown>): ScenarioProfile {
  return ScenarioProfileSchema.parse({
    id: expectString(row['id'], 'id'),
    name: expectString(row['name'], 'name'),
    description: expectString(row['description'], 'description'),
    workspaceId: expectNullableString(row['workspace_id'], 'workspace_id'),
    preferredDomain: expectNullableString(row['preferred_domain'], 'preferred_domain'),
    defaultRoleId: expectNullableString(row['default_role_id'], 'default_role_id'),
    memoryBlockIds: parseJsonColumn<unknown>(row['memory_block_ids_json'], 'memory_block_ids_json'),
    mcpMounts: parseJsonColumn<unknown>(row['mcp_mounts_json'], 'mcp_mounts_json'),
    roleSkillGrants: parseJsonColumn<unknown>(
      row['role_skill_grants_json'],
      'role_skill_grants_json',
    ),
    isolationMode: expectString(row['isolation_mode'], 'isolation_mode'),
    modelOverride: expectNullableString(row['model_override'], 'model_override'),
    effortOverride: expectNullableString(row['effort_override'], 'effort_override'),
    autoApprovePlans: fromSqliteBool(row['auto_approve_plans'], 'auto_approve_plans'),
    isBuiltin: fromSqliteBool(row['is_builtin'], 'is_builtin'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class ScenarioProfilesRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateScenarioProfileInput): ScenarioProfile {
    const now = new Date().toISOString();
    const parsed = ScenarioProfileSchema.parse({
      id: input.id,
      name: input.name,
      description: input.description ?? '',
      workspaceId: input.workspaceId ?? null,
      preferredDomain: input.preferredDomain ?? null,
      defaultRoleId: input.defaultRoleId ?? null,
      memoryBlockIds: input.memoryBlockIds ?? [],
      mcpMounts: input.mcpMounts ?? [],
      roleSkillGrants: input.roleSkillGrants ?? [],
      isolationMode: input.isolationMode ?? 'worktree',
      modelOverride: input.modelOverride ?? null,
      effortOverride: input.effortOverride ?? null,
      autoApprovePlans: input.autoApprovePlans ?? false,
      isBuiltin: input.isBuiltin ?? false,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO scenario_profiles (
        id, name, description, workspace_id, preferred_domain, default_role_id,
        memory_block_ids_json, mcp_mounts_json, role_skill_grants_json,
        isolation_mode, model_override, effort_override, auto_approve_plans,
        is_builtin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.name,
      parsed.description,
      parsed.workspaceId,
      parsed.preferredDomain,
      parsed.defaultRoleId,
      JSON.stringify(parsed.memoryBlockIds),
      JSON.stringify(parsed.mcpMounts),
      JSON.stringify(parsed.roleSkillGrants),
      parsed.isolationMode,
      parsed.modelOverride,
      parsed.effortOverride,
      toSqliteBool(parsed.autoApprovePlans),
      toSqliteBool(parsed.isBuiltin),
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): ScenarioProfile | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_SCENARIO_PROFILE_COLUMNS} FROM scenario_profiles WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapScenarioProfileRow(row);
  }

  list(filter?: {
    workspaceId?: string | null;
    isBuiltin?: boolean;
    preferredDomain?: AgentDomain;
  }): ScenarioProfile[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.workspaceId !== undefined) {
      if (filter.workspaceId === null) {
        conditions.push('workspace_id IS NULL');
      } else {
        conditions.push('workspace_id = ?');
        params.push(EntityIdSchema.parse(filter.workspaceId));
      }
    }
    if (filter?.isBuiltin !== undefined) {
      conditions.push('is_builtin = ?');
      params.push(toSqliteBool(filter.isBuiltin));
    }
    if (filter?.preferredDomain !== undefined) {
      conditions.push('preferred_domain = ?');
      params.push(AgentDomainSchema.parse(filter.preferredDomain));
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_SCENARIO_PROFILE_COLUMNS}
       FROM scenario_profiles
       ${whereClause}
       ORDER BY is_builtin DESC, created_at ASC, id ASC`,
      ...params,
    );
    return rows.map(mapScenarioProfileRow);
  }

  update(id: string, patch: UpdateScenarioProfileInput): ScenarioProfile | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = ScenarioProfileSchema.parse({
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
        ...(patch.preferredDomain !== undefined
          ? { preferredDomain: patch.preferredDomain }
          : {}),
        ...(patch.defaultRoleId !== undefined ? { defaultRoleId: patch.defaultRoleId } : {}),
        ...(patch.memoryBlockIds !== undefined ? { memoryBlockIds: patch.memoryBlockIds } : {}),
        ...(patch.mcpMounts !== undefined ? { mcpMounts: patch.mcpMounts } : {}),
        ...(patch.roleSkillGrants !== undefined
          ? { roleSkillGrants: patch.roleSkillGrants }
          : {}),
        ...(patch.isolationMode !== undefined ? { isolationMode: patch.isolationMode } : {}),
        ...(patch.modelOverride !== undefined ? { modelOverride: patch.modelOverride } : {}),
        ...(patch.effortOverride !== undefined ? { effortOverride: patch.effortOverride } : {}),
        ...(patch.autoApprovePlans !== undefined
          ? { autoApprovePlans: patch.autoApprovePlans }
          : {}),
        ...(patch.isBuiltin !== undefined ? { isBuiltin: patch.isBuiltin } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE scenario_profiles
         SET name = ?, description = ?, workspace_id = ?, preferred_domain = ?,
             default_role_id = ?, memory_block_ids_json = ?, mcp_mounts_json = ?,
             role_skill_grants_json = ?, isolation_mode = ?, model_override = ?,
             effort_override = ?, auto_approve_plans = ?, is_builtin = ?, updated_at = ?
         WHERE id = ?`,
        merged.name,
        merged.description,
        merged.workspaceId,
        merged.preferredDomain,
        merged.defaultRoleId,
        JSON.stringify(merged.memoryBlockIds),
        JSON.stringify(merged.mcpMounts),
        JSON.stringify(merged.roleSkillGrants),
        merged.isolationMode,
        merged.modelOverride,
        merged.effortOverride,
        toSqliteBool(merged.autoApprovePlans),
        toSqliteBool(merged.isBuiltin),
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM scenario_profiles WHERE id = ?', validId);
    return res.changes > 0;
  }
}
