import type { SQLInputValue } from 'node:sqlite';
import {
  type AssetKind,
  AssetKindSchema,
  type AssetSyncMode,
  type AssetSyncRecord,
  AssetSyncRecordSchema,
  type AssetSyncSettings,
  AssetSyncSettingsSchema,
  type AssetSyncStatus,
  AssetSyncStatusSchema,
  type AssetTargetCliId,
  AssetTargetCliIdSchema,
  EntityIdSchema,
  type McpAssetLifecycle,
  type McpAssetServer,
  McpAssetServerSchema,
  type MemoryAssetBlock,
  MemoryAssetBlockSchema,
  NonEmptyStringSchema,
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

// --- 1. AssetsMcpServersRepository ---

export interface CreateMcpAssetServerInput {
  id: string;
  name: string;
  transport: 'stdio' | 'streamable_http';
  command?: string | null;
  args?: string[];
  url?: string | null;
  envKeys?: string[];
  bearerTokenEnvVar?: string | null;
  lifecycle?: McpAssetLifecycle;
  scope?: 'global' | 'workspace';
  enabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateMcpAssetServerInput {
  name?: string;
  transport?: 'stdio' | 'streamable_http';
  command?: string | null;
  args?: string[];
  url?: string | null;
  envKeys?: string[];
  bearerTokenEnvVar?: string | null;
  lifecycle?: McpAssetLifecycle;
  scope?: 'global' | 'workspace';
  enabled?: boolean;
  updatedAt?: string;
}

const SELECT_MCP_ASSET_COLUMNS = `
  id, name, transport, command, args_json, url, env_keys_json,
  bearer_token_env_var, lifecycle, scope, enabled, created_at, updated_at
`;

function mapMcpAssetServerRow(row: Record<string, unknown>): McpAssetServer {
  return McpAssetServerSchema.parse({
    id: expectString(row['id'], 'id'),
    name: expectString(row['name'], 'name'),
    transport: expectString(row['transport'], 'transport'),
    command: expectNullableString(row['command'], 'command'),
    args: parseJsonColumn<unknown>(row['args_json'], 'args_json'),
    url: expectNullableString(row['url'], 'url'),
    envKeys: parseJsonColumn<unknown>(row['env_keys_json'], 'env_keys_json'),
    bearerTokenEnvVar: expectNullableString(
      row['bearer_token_env_var'],
      'bearer_token_env_var',
    ),
    lifecycle: expectString(row['lifecycle'], 'lifecycle'),
    scope: expectString(row['scope'], 'scope'),
    enabled: fromSqliteBool(row['enabled'], 'enabled'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class AssetsMcpServersRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateMcpAssetServerInput): McpAssetServer {
    const now = new Date().toISOString();
    const parsed = McpAssetServerSchema.parse({
      id: input.id,
      name: input.name,
      transport: input.transport,
      command: input.command ?? null,
      args: input.args ?? [],
      url: input.url ?? null,
      envKeys: input.envKeys ?? [],
      bearerTokenEnvVar: input.bearerTokenEnvVar ?? null,
      lifecycle: input.lifecycle ?? 'stateless',
      scope: input.scope ?? 'global',
      enabled: input.enabled ?? true,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO assets_mcp_servers (
        id, name, transport, command, args_json, url, env_keys_json,
        bearer_token_env_var, lifecycle, scope, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.name,
      parsed.transport,
      parsed.command,
      JSON.stringify(parsed.args),
      parsed.url,
      JSON.stringify(parsed.envKeys),
      parsed.bearerTokenEnvVar,
      parsed.lifecycle,
      parsed.scope,
      toSqliteBool(parsed.enabled),
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): McpAssetServer | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_MCP_ASSET_COLUMNS} FROM assets_mcp_servers WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapMcpAssetServerRow(row);
  }

  findByName(name: string): McpAssetServer | null {
    const validName = NonEmptyStringSchema.parse(name);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_MCP_ASSET_COLUMNS} FROM assets_mcp_servers WHERE name = ?`,
      validName,
    );
    return row === null ? null : mapMcpAssetServerRow(row);
  }

  list(filter?: { scope?: 'global' | 'workspace'; enabledOnly?: boolean }): McpAssetServer[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.scope !== undefined) {
      conditions.push('scope = ?');
      params.push(McpAssetServerSchema.shape.scope.parse(filter.scope));
    }
    if (filter?.enabledOnly) {
      conditions.push('enabled = 1');
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_MCP_ASSET_COLUMNS}
       FROM assets_mcp_servers
       ${whereClause}
       ORDER BY name ASC, id ASC`,
      ...params,
    );
    return rows.map(mapMcpAssetServerRow);
  }

  update(id: string, patch: UpdateMcpAssetServerInput): McpAssetServer | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = McpAssetServerSchema.parse({
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.transport !== undefined ? { transport: patch.transport } : {}),
        ...(patch.command !== undefined ? { command: patch.command } : {}),
        ...(patch.args !== undefined ? { args: patch.args } : {}),
        ...(patch.url !== undefined ? { url: patch.url } : {}),
        ...(patch.envKeys !== undefined ? { envKeys: patch.envKeys } : {}),
        ...(patch.bearerTokenEnvVar !== undefined
          ? { bearerTokenEnvVar: patch.bearerTokenEnvVar }
          : {}),
        ...(patch.lifecycle !== undefined ? { lifecycle: patch.lifecycle } : {}),
        ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE assets_mcp_servers
         SET name = ?, transport = ?, command = ?, args_json = ?, url = ?, env_keys_json = ?,
             bearer_token_env_var = ?, lifecycle = ?, scope = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
        merged.name,
        merged.transport,
        merged.command,
        JSON.stringify(merged.args),
        merged.url,
        JSON.stringify(merged.envKeys),
        merged.bearerTokenEnvVar,
        merged.lifecycle,
        merged.scope,
        toSqliteBool(merged.enabled),
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM assets_mcp_servers WHERE id = ?', validId);
    return res.changes > 0;
  }
}

// --- 2. AssetsMemoryBlocksRepository ---

export interface CreateMemoryAssetBlockInput {
  id: string;
  name: string;
  title: string;
  scope?: 'global' | 'workspace' | 'role';
  targetId?: string | null;
  contentMd?: string;
  priority?: number;
  enabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateMemoryAssetBlockInput {
  name?: string;
  title?: string;
  scope?: 'global' | 'workspace' | 'role';
  targetId?: string | null;
  contentMd?: string;
  priority?: number;
  enabled?: boolean;
  updatedAt?: string;
}

const SELECT_MEMORY_ASSET_COLUMNS = `
  id, name, title, scope, target_id, content_md, priority, enabled, created_at, updated_at
`;

function mapMemoryAssetBlockRow(row: Record<string, unknown>): MemoryAssetBlock {
  return MemoryAssetBlockSchema.parse({
    id: expectString(row['id'], 'id'),
    name: expectString(row['name'], 'name'),
    title: expectString(row['title'], 'title'),
    scope: expectString(row['scope'], 'scope'),
    targetId: expectNullableString(row['target_id'], 'target_id'),
    contentMd: expectString(row['content_md'], 'content_md'),
    priority: expectInt(row['priority'], 'priority'),
    enabled: fromSqliteBool(row['enabled'], 'enabled'),
    createdAt: expectString(row['created_at'], 'created_at'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class AssetsMemoryBlocksRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateMemoryAssetBlockInput): MemoryAssetBlock {
    const now = new Date().toISOString();
    const parsed = MemoryAssetBlockSchema.parse({
      id: input.id,
      name: input.name,
      title: input.title,
      scope: input.scope ?? 'global',
      targetId: input.targetId ?? null,
      contentMd: input.contentMd ?? '',
      priority: input.priority ?? 100,
      enabled: input.enabled ?? true,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO assets_memory_blocks (
        id, name, title, scope, target_id, content_md, priority, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.name,
      parsed.title,
      parsed.scope,
      parsed.targetId,
      parsed.contentMd,
      parsed.priority,
      toSqliteBool(parsed.enabled),
      parsed.createdAt,
      parsed.updatedAt,
    );
    return parsed;
  }

  findById(id: string): MemoryAssetBlock | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_MEMORY_ASSET_COLUMNS} FROM assets_memory_blocks WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapMemoryAssetBlockRow(row);
  }

  findByName(name: string): MemoryAssetBlock | null {
    const validName = NonEmptyStringSchema.parse(name);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_MEMORY_ASSET_COLUMNS} FROM assets_memory_blocks WHERE name = ?`,
      validName,
    );
    return row === null ? null : mapMemoryAssetBlockRow(row);
  }

  list(filter?: {
    scope?: 'global' | 'workspace' | 'role';
    targetId?: string;
    enabledOnly?: boolean;
  }): MemoryAssetBlock[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.scope !== undefined) {
      conditions.push('scope = ?');
      params.push(MemoryAssetBlockSchema.shape.scope.parse(filter.scope));
    }
    if (filter?.targetId !== undefined) {
      conditions.push('target_id = ?');
      params.push(EntityIdSchema.parse(filter.targetId));
    }
    if (filter?.enabledOnly) {
      conditions.push('enabled = 1');
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_MEMORY_ASSET_COLUMNS}
       FROM assets_memory_blocks
       ${whereClause}
       ORDER BY priority ASC, created_at ASC, id ASC`,
      ...params,
    );
    return rows.map(mapMemoryAssetBlockRow);
  }

  update(id: string, patch: UpdateMemoryAssetBlockInput): MemoryAssetBlock | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = MemoryAssetBlockSchema.parse({
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
        ...(patch.targetId !== undefined ? { targetId: patch.targetId } : {}),
        ...(patch.contentMd !== undefined ? { contentMd: patch.contentMd } : {}),
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });

      this.store.run(
        `UPDATE assets_memory_blocks
         SET name = ?, title = ?, scope = ?, target_id = ?, content_md = ?,
             priority = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
        merged.name,
        merged.title,
        merged.scope,
        merged.targetId,
        merged.contentMd,
        merged.priority,
        toSqliteBool(merged.enabled),
        merged.updatedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM assets_memory_blocks WHERE id = ?', validId);
    return res.changes > 0;
  }
}

// --- 3. AssetSyncLedgerRepository ---

export interface UpsertAssetSyncRecordInput {
  id: string;
  assetKind: AssetKind;
  assetId: string;
  targetCli: AssetTargetCliId;
  targetPath: string;
  syncMode?: AssetSyncMode;
  status?: AssetSyncStatus;
  lastSyncedSha256: string;
  lastSyncedAt?: string;
  errorMessage?: string | null;
}

const SELECT_ASSET_SYNC_LEDGER_COLUMNS = `
  id, asset_kind, asset_id, target_cli, target_path, sync_mode,
  status, last_synced_sha256, last_synced_at, error_message
`;

function mapAssetSyncRecordRow(row: Record<string, unknown>): AssetSyncRecord {
  return AssetSyncRecordSchema.parse({
    id: expectString(row['id'], 'id'),
    assetKind: expectString(row['asset_kind'], 'asset_kind'),
    assetId: expectString(row['asset_id'], 'asset_id'),
    targetCli: expectString(row['target_cli'], 'target_cli'),
    targetPath: expectString(row['target_path'], 'target_path'),
    syncMode: expectString(row['sync_mode'], 'sync_mode'),
    status: expectString(row['status'], 'status'),
    lastSyncedSha256: expectString(row['last_synced_sha256'], 'last_synced_sha256'),
    lastSyncedAt: expectString(row['last_synced_at'], 'last_synced_at'),
    errorMessage: expectNullableString(row['error_message'], 'error_message'),
  });
}

export class AssetSyncLedgerRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  upsert(input: UpsertAssetSyncRecordInput): AssetSyncRecord {
    const parsed = AssetSyncRecordSchema.parse({
      id: input.id,
      assetKind: input.assetKind,
      assetId: input.assetId,
      targetCli: input.targetCli,
      targetPath: input.targetPath,
      syncMode: input.syncMode ?? 'manual',
      status: input.status ?? 'synced',
      lastSyncedSha256: input.lastSyncedSha256,
      lastSyncedAt: input.lastSyncedAt ?? new Date().toISOString(),
      errorMessage: input.errorMessage ?? null,
    });

    return this.store.withTransaction(() => {
      this.store.run(
        `INSERT INTO asset_sync_ledger (
          id, asset_kind, asset_id, target_cli, target_path, sync_mode,
          status, last_synced_sha256, last_synced_at, error_message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_kind, asset_id, target_cli) DO UPDATE SET
          target_path = excluded.target_path,
          sync_mode = excluded.sync_mode,
          status = excluded.status,
          last_synced_sha256 = excluded.last_synced_sha256,
          last_synced_at = excluded.last_synced_at,
          error_message = excluded.error_message`,
        parsed.id,
        parsed.assetKind,
        parsed.assetId,
        parsed.targetCli,
        parsed.targetPath,
        parsed.syncMode,
        parsed.status,
        parsed.lastSyncedSha256,
        parsed.lastSyncedAt,
        parsed.errorMessage,
      );
      const persisted = this.findByKey(parsed.assetKind, parsed.assetId, parsed.targetCli);
      if (persisted === null) {
        throw new Error('AssetSyncRecord disappeared immediately after upsert.');
      }
      return persisted;
    });
  }

  findById(id: string): AssetSyncRecord | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_ASSET_SYNC_LEDGER_COLUMNS} FROM asset_sync_ledger WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapAssetSyncRecordRow(row);
  }

  findByKey(
    assetKind: AssetKind,
    assetId: string,
    targetCli: AssetTargetCliId,
  ): AssetSyncRecord | null {
    const validKind = AssetKindSchema.parse(assetKind);
    const validAssetId = EntityIdSchema.parse(assetId);
    const validCli = AssetTargetCliIdSchema.parse(targetCli);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_ASSET_SYNC_LEDGER_COLUMNS}
       FROM asset_sync_ledger
       WHERE asset_kind = ? AND asset_id = ? AND target_cli = ?`,
      validKind,
      validAssetId,
      validCli,
    );
    return row === null ? null : mapAssetSyncRecordRow(row);
  }

  list(filter?: {
    assetKind?: AssetKind;
    assetId?: string;
    targetCli?: AssetTargetCliId;
    status?: AssetSyncStatus;
  }): AssetSyncRecord[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.assetKind !== undefined) {
      conditions.push('asset_kind = ?');
      params.push(AssetKindSchema.parse(filter.assetKind));
    }
    if (filter?.assetId !== undefined) {
      conditions.push('asset_id = ?');
      params.push(EntityIdSchema.parse(filter.assetId));
    }
    if (filter?.targetCli !== undefined) {
      conditions.push('target_cli = ?');
      params.push(AssetTargetCliIdSchema.parse(filter.targetCli));
    }
    if (filter?.status !== undefined) {
      conditions.push('status = ?');
      params.push(AssetSyncStatusSchema.parse(filter.status));
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_ASSET_SYNC_LEDGER_COLUMNS}
       FROM asset_sync_ledger
       ${whereClause}
       ORDER BY asset_kind ASC, asset_id ASC, target_cli ASC`,
      ...params,
    );
    return rows.map(mapAssetSyncRecordRow);
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM asset_sync_ledger WHERE id = ?', validId);
    return res.changes > 0;
  }

  deleteByKey(assetKind: AssetKind, assetId: string, targetCli: AssetTargetCliId): boolean {
    const validKind = AssetKindSchema.parse(assetKind);
    const validAssetId = EntityIdSchema.parse(assetId);
    const validCli = AssetTargetCliIdSchema.parse(targetCli);
    const res = this.store.run(
      'DELETE FROM asset_sync_ledger WHERE asset_kind = ? AND asset_id = ? AND target_cli = ?',
      validKind,
      validAssetId,
      validCli,
    );
    return res.changes > 0;
  }

  deleteByAsset(assetKind: AssetKind, assetId: string): number {
    const validKind = AssetKindSchema.parse(assetKind);
    const validAssetId = EntityIdSchema.parse(assetId);
    const res = this.store.run(
      'DELETE FROM asset_sync_ledger WHERE asset_kind = ? AND asset_id = ?',
      validKind,
      validAssetId,
    );
    return Number(res.changes);
  }
}

// --- 4. AssetSyncSettingsRepository ---

export interface UpsertAssetSyncSettingsInput {
  targetCli: AssetTargetCliId;
  autoSyncSkills?: boolean;
  autoSyncMcp?: boolean;
  autoSyncMemory?: boolean;
  updatedAt?: string;
}

const SELECT_ASSET_SYNC_SETTINGS_COLUMNS = `
  target_cli, auto_sync_skills, auto_sync_mcp, auto_sync_memory, updated_at
`;

function mapAssetSyncSettingsRow(row: Record<string, unknown>): AssetSyncSettings {
  return AssetSyncSettingsSchema.parse({
    targetCli: expectString(row['target_cli'], 'target_cli'),
    autoSyncSkills: fromSqliteBool(row['auto_sync_skills'], 'auto_sync_skills'),
    autoSyncMcp: fromSqliteBool(row['auto_sync_mcp'], 'auto_sync_mcp'),
    autoSyncMemory: fromSqliteBool(row['auto_sync_memory'], 'auto_sync_memory'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class AssetSyncSettingsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  get(targetCli: AssetTargetCliId): AssetSyncSettings | null {
    const validCli = AssetTargetCliIdSchema.parse(targetCli);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_ASSET_SYNC_SETTINGS_COLUMNS}
       FROM asset_sync_settings
       WHERE target_cli = ?`,
      validCli,
    );
    return row === null ? null : mapAssetSyncSettingsRow(row);
  }

  upsert(input: UpsertAssetSyncSettingsInput): AssetSyncSettings {
    const parsed = AssetSyncSettingsSchema.parse({
      targetCli: input.targetCli,
      autoSyncSkills: input.autoSyncSkills ?? false,
      autoSyncMcp: input.autoSyncMcp ?? false,
      autoSyncMemory: input.autoSyncMemory ?? false,
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    });

    this.store.run(
      `INSERT INTO asset_sync_settings (
        target_cli, auto_sync_skills, auto_sync_mcp, auto_sync_memory, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(target_cli) DO UPDATE SET
        auto_sync_skills = excluded.auto_sync_skills,
        auto_sync_mcp = excluded.auto_sync_mcp,
        auto_sync_memory = excluded.auto_sync_memory,
        updated_at = excluded.updated_at`,
      parsed.targetCli,
      toSqliteBool(parsed.autoSyncSkills),
      toSqliteBool(parsed.autoSyncMcp),
      toSqliteBool(parsed.autoSyncMemory),
      parsed.updatedAt,
    );
    return parsed;
  }

  list(): AssetSyncSettings[] {
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_ASSET_SYNC_SETTINGS_COLUMNS}
       FROM asset_sync_settings
       ORDER BY target_cli ASC`,
    );
    return rows.map(mapAssetSyncSettingsRow);
  }

  delete(targetCli: AssetTargetCliId): boolean {
    const validCli = AssetTargetCliIdSchema.parse(targetCli);
    const res = this.store.run('DELETE FROM asset_sync_settings WHERE target_cli = ?', validCli);
    return res.changes > 0;
  }
}
