import { RECOVERY_SQL } from './schema-recovery.js';
import { AUTOMATIC_MEMORY_SQL } from './schema-automatic-memory.js';
import { delegationMigration } from './schema-delegation.js';
import crypto from 'node:crypto';
import { expectInt, expectString, type SqliteStoreLike } from './row-normalizer.js';
import {
  type SqliteMigration,
  V1_INITIAL_SCHEMA_MIGRATION,
  V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
  V3_UNIFIED_WORKBENCH_MIGRATION,
  V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION,
  V5_SKILLS_ENABLED_MIGRATION,
  V6_OPENMAUS_CHANNEL_DEFAULTS_MIGRATION,
  V7_CHANNEL_ADAPTER_OVERRIDE_MIGRATION,
  V8_PLAN_HUNK_DECISIONS_MIGRATION,
  V9_PLAN_HUNK_DECISIONS_VIA_BULK_MIGRATION,
  V10_REQUIREMENT_CARD_UNRESOLVED_MIGRATION,
} from './schema-foundation-migrations.js';
import {
  V11_ROSTER_DEFAULT_STANCE_MIGRATION,
  V12_TASK_ROUTING_GROUPS_MIGRATION,
  V13_ANTIGRAVITY_ADAPTER_MIGRATION,
  V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION,
  V15_SUBTASK_BLOCKED_ESCALATED_MIGRATION,
} from './schema-routing-adapter-migrations.js';
import { V17_SPEC_TRACE_TOURNAMENTS_AND_DECISIONS_MIGRATION } from './schema-spec-tournament-migrations.js';
import { V18_WORKSPACE_LESSONS_MIGRATION } from './schema-lessons-migrations.js';

export interface AppliedMigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

export class MigrationChecksumMismatchError extends Error {
  readonly version: number;
  readonly migrationName: string;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;

  constructor(input: {
    version: number;
    name: string;
    expectedChecksum: string;
    actualChecksum: string;
    message?: string;
  }) {
    super(
      input.message ??
        `Migration checksum mismatch for version ${input.version} (${input.name}): stored=${input.expectedChecksum}, computed=${input.actualChecksum}.`,
    );
    this.name = 'MigrationChecksumMismatchError';
    this.version = input.version;
    this.migrationName = input.name;
    this.expectedChecksum = input.expectedChecksum;
    this.actualChecksum = input.actualChecksum;
  }
}

export function computeMigrationChecksum(sql: string): string {
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`;

export const DEFAULT_MIGRATIONS: readonly SqliteMigration[] = [
  V1_INITIAL_SCHEMA_MIGRATION,
  V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
  V3_UNIFIED_WORKBENCH_MIGRATION,
  V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION,
  V5_SKILLS_ENABLED_MIGRATION,
  V6_OPENMAUS_CHANNEL_DEFAULTS_MIGRATION,
  V7_CHANNEL_ADAPTER_OVERRIDE_MIGRATION,
  V8_PLAN_HUNK_DECISIONS_MIGRATION,
  V9_PLAN_HUNK_DECISIONS_VIA_BULK_MIGRATION,
  V10_REQUIREMENT_CARD_UNRESOLVED_MIGRATION,
  V11_ROSTER_DEFAULT_STANCE_MIGRATION,
  V12_TASK_ROUTING_GROUPS_MIGRATION,
  V13_ANTIGRAVITY_ADAPTER_MIGRATION,
  V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION,
  V15_SUBTASK_BLOCKED_ESCALATED_MIGRATION,
  {
    version: 16,
    name: '0016_delegation_continuity',
    sql: `
ALTER TABLE channels ADD COLUMN pending_lead_json TEXT;
CREATE INDEX messages_task_origin ON messages(channel_id, json_extract(metadata_json,'$.routingReceipt.taskMessageId'),id);
CREATE INDEX messages_task_plan ON messages(channel_id, json_extract(metadata_json,'$.planId'),id);
CREATE TABLE delegation_steps (
  slot TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  attempt TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
);
CREATE INDEX delegation_steps_channel ON delegation_steps(channel_id);
`,
  },
  V17_SPEC_TRACE_TOURNAMENTS_AND_DECISIONS_MIGRATION,
  V18_WORKSPACE_LESSONS_MIGRATION,
  delegationMigration,
  { version: 20, name: '0020_automatic_memory', sql: AUTOMATIC_MEMORY_SQL },
  { version: 21, name: '0021_delegation_attempts', sql: RECOVERY_SQL },
];

function hasSchemaMigrationsTable(store: SqliteStoreLike): boolean {
  const row = store.queryOne<Record<string, unknown>>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  );
  return row !== null;
}

function queryAppliedMigrations(store: SqliteStoreLike): AppliedMigrationRecord[] {
  const rows = store.queryAll<Record<string, unknown>>(
    'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC',
  );
  return rows.map((row) => ({
    version: expectInt(row['version'], 'version'),
    name: expectString(row['name'], 'name'),
    checksum: expectString(row['checksum'], 'checksum'),
    appliedAt: expectString(row['applied_at'], 'applied_at'),
  }));
}

function verifyAppliedMigrationRecord(
  existing: AppliedMigrationRecord,
  migration: SqliteMigration,
  computedChecksum: string,
): void {
  if (existing.name !== migration.name || existing.checksum !== computedChecksum) {
    throw new MigrationChecksumMismatchError({
      version: migration.version,
      name: migration.name,
      expectedChecksum: existing.checksum,
      actualChecksum: computedChecksum,
      message:
        existing.name !== migration.name
          ? `Migration name mismatch for version ${migration.version}: stored="${existing.name}", expected="${migration.name}".`
          : undefined,
    });
  }
}

export function listAppliedMigrations(store: SqliteStoreLike): AppliedMigrationRecord[] {
  if (!hasSchemaMigrationsTable(store)) {
    return [];
  }
  return queryAppliedMigrations(store);
}

/**
 * Applies pending migrations atomically inside `BEGIN IMMEDIATE` transactions and verifies SHA-256
 * checksums for every previously applied migration. Throws `MigrationChecksumMismatchError` on
 * tamper/drift. Safe under concurrent multi-process cold-start initialization.
 * Returns the list of newly applied migration records.
 */
export function runMigrations(
  store: SqliteStoreLike,
  migrations: readonly SqliteMigration[] = DEFAULT_MIGRATIONS,
): AppliedMigrationRecord[] {
  let prevVersion = 0;
  const seenNames = new Set<string>();
  const prepared: Array<{ readonly migration: SqliteMigration; readonly checksum: string }> = [];
  for (const migration of migrations) {
    if (!Number.isSafeInteger(migration.version) || migration.version <= prevVersion) {
      throw new Error(
        `Migrations must have strictly ascending positive integer versions (saw ${migration.version} after ${prevVersion}).`,
      );
    }
    if (migration.name.trim().length === 0 || seenNames.has(migration.name)) {
      throw new Error(`Invalid or duplicate migration name: "${migration.name}".`);
    }
    prevVersion = migration.version;
    seenNames.add(migration.name);
    prepared.push({
      migration,
      checksum: computeMigrationChecksum(migration.sql),
    });
  }

  // Fast read-only warm-start check: if schema_migrations already exists and every requested
  // migration is already committed with matching name & checksum, skip acquiring a write lock.
  if (hasSchemaMigrationsTable(store)) {
    const applied = queryAppliedMigrations(store);
    const appliedByVersion = new Map<number, AppliedMigrationRecord>(
      applied.map((rec) => [rec.version, rec]),
    );
    let hasPending = false;
    for (const { migration, checksum } of prepared) {
      const existing = appliedByVersion.get(migration.version);
      if (existing !== undefined) {
        verifyAppliedMigrationRecord(existing, migration, checksum);
      } else {
        hasPending = true;
      }
    }
    if (!hasPending) {
      return [];
    }
  }

  const hasFkToggleMigration = prepared.some(
    ({ migration }) => migration.disableForeignKeys === true,
  );

  if (hasFkToggleMigration) {
    store.withTransaction(() => {
      store.exec(CREATE_SCHEMA_MIGRATIONS_SQL);
    });

    const applied = queryAppliedMigrations(store);
    const appliedByVersion = new Map<number, AppliedMigrationRecord>(
      applied.map((rec) => [rec.version, rec]),
    );
    const newlyApplied: AppliedMigrationRecord[] = [];

    for (const { migration, checksum } of prepared) {
      const existing = appliedByVersion.get(migration.version);
      if (existing !== undefined) {
        verifyAppliedMigrationRecord(existing, migration, checksum);
        continue;
      }

      const appliedAt = new Date().toISOString();
      let appliedByPeer: AppliedMigrationRecord | undefined;
      const runMigrationStep = (): void => {
        store.withTransaction(() => {
          const race = queryAppliedMigrations(store).find((r) => r.version === migration.version);
          if (race !== undefined) {
            verifyAppliedMigrationRecord(race, migration, checksum);
            appliedByPeer = race;
            return;
          }
          if (migration.apply !== undefined) {
            migration.apply(store);
          } else {
            store.exec(migration.sql);
          }
          if (migration.disableForeignKeys === true) {
            const fkViolations = store.queryAll<Record<string, unknown>>(
              'PRAGMA foreign_key_check',
            );
            if (fkViolations.length > 0) {
              throw new Error(
                `Foreign key check failed after migration ${migration.version} (${migration.name}): ${JSON.stringify(fkViolations.slice(0, 5))}`,
              );
            }
          }
          store.run(
            'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
            migration.version,
            migration.name,
            checksum,
            appliedAt,
          );
        });
      };
      if (migration.disableForeignKeys === true) {
        store.exec('PRAGMA foreign_keys = OFF');
        try {
          runMigrationStep();
        } finally {
          store.exec('PRAGMA foreign_keys = ON');
        }
      } else {
        runMigrationStep();
      }
      if (appliedByPeer !== undefined) {
        appliedByVersion.set(migration.version, appliedByPeer);
        continue;
      }

      const record: AppliedMigrationRecord = {
        version: migration.version,
        name: migration.name,
        checksum,
        appliedAt,
      };
      appliedByVersion.set(migration.version, record);
      newlyApplied.push(record);
    }

    return newlyApplied;
  }

  return store.withTransaction(() => {
    store.exec(CREATE_SCHEMA_MIGRATIONS_SQL);
    const applied = queryAppliedMigrations(store);
    const appliedByVersion = new Map<number, AppliedMigrationRecord>(
      applied.map((rec) => [rec.version, rec]),
    );
    const newlyApplied: AppliedMigrationRecord[] = [];
    for (const { migration, checksum } of prepared) {
      const existing = appliedByVersion.get(migration.version);
      if (existing !== undefined) {
        verifyAppliedMigrationRecord(existing, migration, checksum);
        continue;
      }
      const appliedAt = new Date().toISOString();
      store.withTransaction(() => {
        if (migration.apply !== undefined) {
          migration.apply(store);
        } else {
          store.exec(migration.sql);
        }
        store.run(
          'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
          migration.version,
          migration.name,
          checksum,
          appliedAt,
        );
      });
      const record = { version: migration.version, name: migration.name, checksum, appliedAt };
      appliedByVersion.set(migration.version, record);
      newlyApplied.push(record);
    }
    return newlyApplied;
  });
}
