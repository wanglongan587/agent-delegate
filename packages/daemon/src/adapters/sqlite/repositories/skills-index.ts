import {
  EntityIdSchema,
  NonEmptyStringSchema,
  type Skill,
  SkillSchema,
  type SkillSource,
} from '@agent-delegate/contracts';
import {
  expectNullableString,
  expectString,
  fromSqliteBool,
  type SqliteStoreLike,
  toSqliteBool,
} from '../row-normalizer.js';

export interface CreateSkillInput {
  id: string;
  name: string;
  description?: string;
  skillMdPath: string;
  source: SkillSource;
  originPath?: string | null;
  hasTemplates?: boolean;
  enabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateSkillInput {
  name?: string;
  description?: string;
  skillMdPath?: string;
  source?: SkillSource;
  originPath?: string | null;
  hasTemplates?: boolean;
  enabled?: boolean;
  updatedAt?: string;
}

const SELECT_SKILL_COLUMNS = `
  id, name, description, skill_md_path, source, origin_path, has_templates, enabled, created_at, updated_at
`;

function mapSkillRow(row: Record<string, unknown>): Skill {
  return SkillSchema.parse({
    id: expectString(row['id'], 'id'),
    name: expectString(row['name'], 'name'),
    description: expectString(row['description'], 'description'),
    skillMdPath: expectString(row['skill_md_path'], 'skill_md_path'),
    source: expectString(row['source'], 'source'),
    originPath: expectNullableString(row['origin_path'], 'origin_path'),
    hasTemplates: fromSqliteBool(row['has_templates'], 'has_templates'),
    enabled: fromSqliteBool(row['enabled'], 'enabled'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class SkillsIndexRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateSkillInput): Skill {
    const now = new Date().toISOString();
    const parsed = SkillSchema.parse({
      id: input.id,
      name: input.name,
      description: input.description ?? '',
      skillMdPath: input.skillMdPath,
      source: input.source,
      originPath: input.originPath ?? null,
      hasTemplates: input.hasTemplates ?? false,
      enabled: input.enabled ?? true,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO skills_index (
        id, name, description, skill_md_path, source, origin_path, has_templates, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.name,
      parsed.description,
      parsed.skillMdPath,
      parsed.source,
      parsed.originPath,
      toSqliteBool(parsed.hasTemplates),
      toSqliteBool(parsed.enabled ?? true),
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): Skill | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_SKILL_COLUMNS} FROM skills_index WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapSkillRow(row);
  }

  findByName(name: string): Skill | null {
    const validName = NonEmptyStringSchema.parse(name);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_SKILL_COLUMNS} FROM skills_index WHERE name = ?`,
      validName,
    );
    return row === null ? null : mapSkillRow(row);
  }

  list(): Skill[] {
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_SKILL_COLUMNS} FROM skills_index ORDER BY name ASC, id ASC`,
    );
    return rows.map(mapSkillRow);
  }

  update(id: string, patch: UpdateSkillInput): Skill | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = SkillSchema.parse({
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.skillMdPath !== undefined ? { skillMdPath: patch.skillMdPath } : {}),
        ...(patch.source !== undefined ? { source: patch.source } : {}),
        ...(patch.originPath !== undefined ? { originPath: patch.originPath } : {}),
        ...(patch.hasTemplates !== undefined ? { hasTemplates: patch.hasTemplates } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        enabled: patch.enabled ?? existing.enabled ?? true,
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE skills_index
         SET name = ?, description = ?, skill_md_path = ?, source = ?, origin_path = ?,
             has_templates = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
        merged.name,
        merged.description,
        merged.skillMdPath,
        merged.source,
        merged.originPath,
        toSqliteBool(merged.hasTemplates),
        toSqliteBool(merged.enabled ?? true),
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM skills_index WHERE id = ?', validId);
    return res.changes > 0;
  }
}
