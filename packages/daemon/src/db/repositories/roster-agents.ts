import {
  type AdapterId,
  AdapterIdSchema,
  DEFAULT_TRUST_MODE,
  EntityIdSchema,
  type McpServerRef,
  type RosterAgent,
  RosterAgentSchema,
  type TrustMode,
} from '@agent-delegate/shared';
import {
  expectNullableString,
  expectString,
  fromSqliteBool,
  parseJsonColumn,
  type SqliteStoreLike,
  toSqliteBool,
} from '../row-normalizer.js';

export interface CreateRosterAgentInput {
  id: string;
  displayName: string;
  avatar?: string | null;
  specialtySummary?: string;
  adapterId: AdapterId;
  model?: string | null;
  personaPrompt?: string;
  skillIds?: string[];
  mcpRefs?: McpServerRef[];
  defaultTrustMode?: TrustMode;
  memoPath?: string | null;
  isBuiltinPreset?: boolean;
  enabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateRosterAgentInput {
  displayName?: string;
  avatar?: string | null;
  specialtySummary?: string;
  adapterId?: AdapterId;
  model?: string | null;
  personaPrompt?: string;
  skillIds?: string[];
  mcpRefs?: McpServerRef[];
  defaultTrustMode?: TrustMode;
  memoPath?: string | null;
  isBuiltinPreset?: boolean;
  enabled?: boolean;
  updatedAt?: string;
}

const SELECT_ROSTER_AGENT_COLUMNS = `
  id, display_name, avatar, specialty_summary, adapter_id, model,
  persona_prompt, skill_ids_json, mcp_refs_json, default_trust_mode,
  memo_path, is_builtin_preset, enabled, created_at, updated_at
`;

function mapRosterAgentRow(row: Record<string, unknown>): RosterAgent {
  return RosterAgentSchema.parse({
    id: expectString(row['id'], 'id'),
    displayName: expectString(row['display_name'], 'display_name'),
    avatar: expectNullableString(row['avatar'], 'avatar'),
    specialtySummary: expectString(row['specialty_summary'], 'specialty_summary'),
    adapterId: expectString(row['adapter_id'], 'adapter_id'),
    model: expectNullableString(row['model'], 'model'),
    personaPrompt: expectString(row['persona_prompt'], 'persona_prompt'),
    skillIds: parseJsonColumn<unknown>(row['skill_ids_json'], 'skill_ids_json'),
    mcpRefs: parseJsonColumn<unknown>(row['mcp_refs_json'], 'mcp_refs_json'),
    defaultTrustMode: expectString(row['default_trust_mode'], 'default_trust_mode'),
    memoPath: expectNullableString(row['memo_path'], 'memo_path'),
    isBuiltinPreset: fromSqliteBool(row['is_builtin_preset'], 'is_builtin_preset'),
    enabled: fromSqliteBool(row['enabled'], 'enabled'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class RosterAgentsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateRosterAgentInput): RosterAgent {
    const now = new Date().toISOString();
    const parsed = RosterAgentSchema.parse({
      id: input.id,
      displayName: input.displayName,
      avatar: input.avatar ?? null,
      specialtySummary: input.specialtySummary ?? '',
      adapterId: input.adapterId,
      model: input.model ?? null,
      personaPrompt: input.personaPrompt ?? '',
      skillIds: input.skillIds ?? [],
      mcpRefs: input.mcpRefs ?? [],
      defaultTrustMode: input.defaultTrustMode ?? DEFAULT_TRUST_MODE,
      memoPath: input.memoPath ?? null,
      isBuiltinPreset: input.isBuiltinPreset ?? false,
      enabled: input.enabled ?? true,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO roster_agents (
        id, display_name, avatar, specialty_summary, adapter_id, model,
        persona_prompt, skill_ids_json, mcp_refs_json, default_trust_mode,
        memo_path, is_builtin_preset, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.displayName,
      parsed.avatar,
      parsed.specialtySummary,
      parsed.adapterId,
      parsed.model,
      parsed.personaPrompt,
      JSON.stringify(parsed.skillIds),
      JSON.stringify(parsed.mcpRefs),
      parsed.defaultTrustMode,
      parsed.memoPath,
      toSqliteBool(parsed.isBuiltinPreset),
      toSqliteBool(parsed.enabled),
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): RosterAgent | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_ROSTER_AGENT_COLUMNS} FROM roster_agents WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapRosterAgentRow(row);
  }

  list(options?: { enabledOnly?: boolean; adapterId?: AdapterId }): RosterAgent[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.enabledOnly) {
      clauses.push('enabled = 1');
    }
    if (options?.adapterId !== undefined) {
      clauses.push('adapter_id = ?');
      params.push(AdapterIdSchema.parse(options.adapterId));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_ROSTER_AGENT_COLUMNS} FROM roster_agents ${where} ORDER BY created_at ASC, id ASC`,
      ...params,
    );
    return rows.map(mapRosterAgentRow);
  }

  update(id: string, patch: UpdateRosterAgentInput): RosterAgent | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = RosterAgentSchema.parse({
        ...existing,
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
        ...(patch.specialtySummary !== undefined
          ? { specialtySummary: patch.specialtySummary }
          : {}),
        ...(patch.adapterId !== undefined ? { adapterId: patch.adapterId } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.personaPrompt !== undefined ? { personaPrompt: patch.personaPrompt } : {}),
        ...(patch.skillIds !== undefined ? { skillIds: patch.skillIds } : {}),
        ...(patch.mcpRefs !== undefined ? { mcpRefs: patch.mcpRefs } : {}),
        ...(patch.defaultTrustMode !== undefined
          ? { defaultTrustMode: patch.defaultTrustMode }
          : {}),
        ...(patch.memoPath !== undefined ? { memoPath: patch.memoPath } : {}),
        ...(patch.isBuiltinPreset !== undefined ? { isBuiltinPreset: patch.isBuiltinPreset } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE roster_agents
         SET display_name = ?, avatar = ?, specialty_summary = ?, adapter_id = ?, model = ?,
             persona_prompt = ?, skill_ids_json = ?, mcp_refs_json = ?, default_trust_mode = ?,
             memo_path = ?, is_builtin_preset = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
        merged.displayName,
        merged.avatar,
        merged.specialtySummary,
        merged.adapterId,
        merged.model,
        merged.personaPrompt,
        JSON.stringify(merged.skillIds),
        JSON.stringify(merged.mcpRefs),
        merged.defaultTrustMode,
        merged.memoPath,
        toSqliteBool(merged.isBuiltinPreset),
        toSqliteBool(merged.enabled),
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM roster_agents WHERE id = ?', validId);
    return res.changes > 0;
  }
}
