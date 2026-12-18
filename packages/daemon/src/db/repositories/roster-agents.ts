import {
  type AdapterId,
  AdapterIdSchema,
  type AgentDomain,
  AgentDomainSchema,
  type AgentStance,
  DEFAULT_AGENT_STANCE,
  DEFAULT_TRUST_MODE,
  EntityIdSchema,
  type McpServerRef,
  type ReasoningEffort,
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
  monogram?: string | null;
  domain?: AgentDomain;
  canDelegate?: boolean;
  specialtySummary?: string;
  adapterId: AdapterId;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  personaPrompt?: string;
  skillIds?: string[];
  mcpRefs?: McpServerRef[];
  defaultTrustMode?: TrustMode;
  defaultStance?: AgentStance;
  memoPath?: string | null;
  isBuiltinPreset?: boolean;
  enabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateRosterAgentInput {
  displayName?: string;
  avatar?: string | null;
  monogram?: string | null;
  domain?: AgentDomain;
  canDelegate?: boolean;
  specialtySummary?: string;
  adapterId?: AdapterId;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  personaPrompt?: string;
  skillIds?: string[];
  mcpRefs?: McpServerRef[];
  defaultTrustMode?: TrustMode;
  defaultStance?: AgentStance;
  memoPath?: string | null;
  isBuiltinPreset?: boolean;
  enabled?: boolean;
  updatedAt?: string;
}

const SELECT_ROSTER_AGENT_COLUMNS_V11 = `
  id, display_name, avatar, monogram, domain, can_delegate, specialty_summary, adapter_id, model,
  reasoning_effort, persona_prompt, skill_ids_json, mcp_refs_json, default_trust_mode,
  default_stance, memo_path, is_builtin_preset, enabled, created_at, updated_at
`;

const SELECT_ROSTER_AGENT_COLUMNS_LEGACY = `
  id, display_name, avatar, monogram, domain, can_delegate, specialty_summary, adapter_id, model,
  reasoning_effort, persona_prompt, skill_ids_json, mcp_refs_json, default_trust_mode,
  memo_path, is_builtin_preset, enabled, created_at, updated_at
`;

function mapRosterAgentRow(row: Record<string, unknown>): RosterAgent {
  return RosterAgentSchema.parse({
    id: expectString(row['id'], 'id'),
    displayName: expectString(row['display_name'], 'display_name'),
    avatar: expectNullableString(row['avatar'], 'avatar'),
    monogram: expectNullableString(row['monogram'], 'monogram'),
    domain: expectString(row['domain'], 'domain'),
    canDelegate: fromSqliteBool(row['can_delegate'], 'can_delegate'),
    specialtySummary: expectString(row['specialty_summary'], 'specialty_summary'),
    adapterId: expectString(row['adapter_id'], 'adapter_id'),
    model: expectNullableString(row['model'], 'model'),
    reasoningEffort: expectNullableString(row['reasoning_effort'], 'reasoning_effort'),
    personaPrompt: expectString(row['persona_prompt'], 'persona_prompt'),
    skillIds: parseJsonColumn<unknown>(row['skill_ids_json'], 'skill_ids_json'),
    mcpRefs: parseJsonColumn<unknown>(row['mcp_refs_json'], 'mcp_refs_json'),
    defaultTrustMode: expectString(row['default_trust_mode'], 'default_trust_mode'),
    defaultStance:
      row['default_stance'] !== undefined && row['default_stance'] !== null
        ? expectString(row['default_stance'], 'default_stance')
        : DEFAULT_AGENT_STANCE,
    memoPath: expectNullableString(row['memo_path'], 'memo_path'),
    isBuiltinPreset: fromSqliteBool(row['is_builtin_preset'], 'is_builtin_preset'),
    enabled: fromSqliteBool(row['enabled'], 'enabled'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class RosterAgentsRepository {
  private hasDefaultStanceCache = false;

  constructor(private readonly store: SqliteStoreLike) {}

  private hasDefaultStanceColumn(): boolean {
    if (this.hasDefaultStanceCache) {
      return true;
    }
    const cols = this.store.queryAll<{ name?: string }>('PRAGMA table_info(roster_agents)');
    const found = cols.some((c) => c.name === 'default_stance');
    if (found) {
      this.hasDefaultStanceCache = true;
    }
    return found;
  }

  private selectColumns(): string {
    return this.hasDefaultStanceColumn()
      ? SELECT_ROSTER_AGENT_COLUMNS_V11
      : SELECT_ROSTER_AGENT_COLUMNS_LEGACY;
  }

  create(input: CreateRosterAgentInput): RosterAgent {
    const now = new Date().toISOString();
    const parsed = RosterAgentSchema.parse({
      id: input.id,
      displayName: input.displayName,
      avatar: input.avatar ?? null,
      monogram: input.monogram ?? null,
      domain: input.domain ?? 'engineering',
      canDelegate: input.canDelegate ?? true,
      specialtySummary: input.specialtySummary ?? '',
      adapterId: input.adapterId,
      model: input.model ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      personaPrompt: input.personaPrompt ?? '',
      skillIds: input.skillIds ?? [],
      mcpRefs: input.mcpRefs ?? [],
      defaultTrustMode: input.defaultTrustMode ?? DEFAULT_TRUST_MODE,
      defaultStance: input.defaultStance ?? DEFAULT_AGENT_STANCE,
      memoPath: input.memoPath ?? null,
      isBuiltinPreset: input.isBuiltinPreset ?? false,
      enabled: input.enabled ?? true,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    if (this.hasDefaultStanceColumn()) {
      this.store.run(
        `INSERT INTO roster_agents (
          id, display_name, avatar, monogram, domain, can_delegate, specialty_summary, adapter_id, model,
          reasoning_effort, persona_prompt, skill_ids_json, mcp_refs_json, default_trust_mode,
          default_stance, memo_path, is_builtin_preset, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        parsed.id,
        parsed.displayName,
        parsed.avatar,
        parsed.monogram,
        parsed.domain,
        toSqliteBool(parsed.canDelegate),
        parsed.specialtySummary,
        parsed.adapterId,
        parsed.model,
        parsed.reasoningEffort,
        parsed.personaPrompt,
        JSON.stringify(parsed.skillIds),
        JSON.stringify(parsed.mcpRefs),
        parsed.defaultTrustMode,
        parsed.defaultStance ?? DEFAULT_AGENT_STANCE,
        parsed.memoPath,
        toSqliteBool(parsed.isBuiltinPreset),
        toSqliteBool(parsed.enabled),
        parsed.createdAt,
        parsed.updatedAt,
      );
    } else {
      this.store.run(
        `INSERT INTO roster_agents (
          id, display_name, avatar, monogram, domain, can_delegate, specialty_summary, adapter_id, model,
          reasoning_effort, persona_prompt, skill_ids_json, mcp_refs_json, default_trust_mode,
          memo_path, is_builtin_preset, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        parsed.id,
        parsed.displayName,
        parsed.avatar,
        parsed.monogram,
        parsed.domain,
        toSqliteBool(parsed.canDelegate),
        parsed.specialtySummary,
        parsed.adapterId,
        parsed.model,
        parsed.reasoningEffort,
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
    }
    return parsed;
  }

  findById(id: string): RosterAgent | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${this.selectColumns()} FROM roster_agents WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapRosterAgentRow(row);
  }

  list(options?: { enabledOnly?: boolean; adapterId?: AdapterId; domain?: AgentDomain }): RosterAgent[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.enabledOnly) {
      clauses.push('enabled = 1');
    }
    if (options?.adapterId !== undefined) {
      clauses.push('adapter_id = ?');
      params.push(AdapterIdSchema.parse(options.adapterId));
    }
    if (options?.domain !== undefined) {
      clauses.push('domain = ?');
      params.push(AgentDomainSchema.parse(options.domain));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${this.selectColumns()} FROM roster_agents ${where} ORDER BY created_at ASC, id ASC`,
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
        ...(patch.monogram !== undefined ? { monogram: patch.monogram } : {}),
        ...(patch.domain !== undefined ? { domain: patch.domain } : {}),
        ...(patch.canDelegate !== undefined ? { canDelegate: patch.canDelegate } : {}),
        ...(patch.specialtySummary !== undefined
          ? { specialtySummary: patch.specialtySummary }
          : {}),
        ...(patch.adapterId !== undefined ? { adapterId: patch.adapterId } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.reasoningEffort !== undefined
          ? { reasoningEffort: patch.reasoningEffort }
          : {}),
        ...(patch.personaPrompt !== undefined ? { personaPrompt: patch.personaPrompt } : {}),
        ...(patch.skillIds !== undefined ? { skillIds: patch.skillIds } : {}),
        ...(patch.mcpRefs !== undefined ? { mcpRefs: patch.mcpRefs } : {}),
        ...(patch.defaultTrustMode !== undefined
          ? { defaultTrustMode: patch.defaultTrustMode }
          : {}),
        ...(patch.defaultStance !== undefined ? { defaultStance: patch.defaultStance } : {}),
        ...(patch.memoPath !== undefined ? { memoPath: patch.memoPath } : {}),
        ...(patch.isBuiltinPreset !== undefined ? { isBuiltinPreset: patch.isBuiltinPreset } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      if (this.hasDefaultStanceColumn()) {
        this.store.run(
          `UPDATE roster_agents
           SET display_name = ?, avatar = ?, monogram = ?, domain = ?, can_delegate = ?,
               specialty_summary = ?, adapter_id = ?, model = ?, reasoning_effort = ?,
               persona_prompt = ?, skill_ids_json = ?, mcp_refs_json = ?, default_trust_mode = ?,
               default_stance = ?, memo_path = ?, is_builtin_preset = ?, enabled = ?, updated_at = ?
           WHERE id = ?`,
          merged.displayName,
          merged.avatar,
          merged.monogram,
          merged.domain,
          toSqliteBool(merged.canDelegate),
          merged.specialtySummary,
          merged.adapterId,
          merged.model,
          merged.reasoningEffort,
          merged.personaPrompt,
          JSON.stringify(merged.skillIds),
          JSON.stringify(merged.mcpRefs),
          merged.defaultTrustMode,
          merged.defaultStance ?? DEFAULT_AGENT_STANCE,
          merged.memoPath,
          toSqliteBool(merged.isBuiltinPreset),
          toSqliteBool(merged.enabled),
          merged.updatedAt,
          merged.id,
        );
      } else {
        this.store.run(
          `UPDATE roster_agents
           SET display_name = ?, avatar = ?, monogram = ?, domain = ?, can_delegate = ?,
               specialty_summary = ?, adapter_id = ?, model = ?, reasoning_effort = ?,
               persona_prompt = ?, skill_ids_json = ?, mcp_refs_json = ?, default_trust_mode = ?,
               memo_path = ?, is_builtin_preset = ?, enabled = ?, updated_at = ?
           WHERE id = ?`,
          merged.displayName,
          merged.avatar,
          merged.monogram,
          merged.domain,
          toSqliteBool(merged.canDelegate),
          merged.specialtySummary,
          merged.adapterId,
          merged.model,
          merged.reasoningEffort,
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
      }
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM roster_agents WHERE id = ?', validId);
    return res.changes > 0;
  }
}
