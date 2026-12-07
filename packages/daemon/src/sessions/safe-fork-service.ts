import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  type AdapterId,
  type Channel,
  EntityIdSchema,
  type ForkNativeSessionRequest,
  ForkNativeSessionRequestSchema,
  type ForkNativeSessionResponse,
  ForkNativeSessionResponseSchema,
  type IsolationMode,
  type NativeSessionSummary,
  type PlannerChannel,
  type RosterAgent,
  type Workspace,
} from '@agent-delegate/shared';
import {
  assertPathContained,
  ensurePrivateDirectory,
  isPosixPlatform,
  PRIVATE_FILE_MODE,
  writePrivateFileAtomic,
} from '../config/fs-security.js';
import { resolveSandboxDir, type StatePaths } from '../config/state-paths.js';
import type {
  ChannelsRepository,
  RoomAgentSessionsRepository,
} from '../db/repositories/channels.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { GroupService } from '../group/group-service.js';
import { buildDirectSpecialistSessionId } from '../planner/dag-orchestrator.js';
import type { WorktreeManager } from '../planner/worktree-manager.js';
import type { WorktreeSnapshotService } from '../planner/worktree-snapshot-service.js';
import type { DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import type { NativeSessionIndexer } from './native-session-indexer.js';
import {
  encodeClaudeProjectDir,
  extractPiBranchRawForFork,
  getSqliteTableColumns,
  MAX_ZSTD_DECOMPRESSED_BYTES,
  resolveAgyBinary,
  safeJsonParse,
  streamLinesBounded,
  withSqliteReadOnly,
} from './parsers/index.js';

const PREFERRED_SPECIALIST_PRESET_IDS = [
  'preset_backend_executor',
  'preset_frontend_executor',
  'preset_architect',
  'preset_code_reviewer',
  'preset_data_compliance',
] as const;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function generateValidUuid(idGenerator: () => string): string {
  const candidate = idGenerator().trim();
  if (UUID_REGEX.test(candidate)) {
    return candidate.toLowerCase();
  }
  return randomUUID().toLowerCase();
}

function formatUtcRolloutParts(nowIso: string): {
  readonly yyyy: string;
  readonly mm: string;
  readonly dd: string;
  readonly hh: string;
  readonly min: string;
  readonly sec: string;
} {
  const parsed = new Date(nowIso);
  const d = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return {
    yyyy: String(d.getUTCFullYear()).padStart(4, '0'),
    mm: String(d.getUTCMonth() + 1).padStart(2, '0'),
    dd: String(d.getUTCDate()).padStart(2, '0'),
    hh: String(d.getUTCHours()).padStart(2, '0'),
    min: String(d.getUTCMinutes()).padStart(2, '0'),
    sec: String(d.getUTCSeconds()).padStart(2, '0'),
  };
}

function quoteSqliteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export interface SafeForkServiceOptions {
  readonly statePaths: StatePaths;
  readonly nativeSessionIndexer: NativeSessionIndexer;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  readonly groupService: GroupService;
  readonly worktreeManager: WorktreeManager;
  readonly worktreeSnapshotService?: WorktreeSnapshotService;
  readonly driverRunService?: Pick<DriverRunService, 'getActiveRunsForChannel'>;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
}

function ensureNestedPrivateDirs(rootDir: string, segments: readonly string[]): string {
  ensurePrivateDirectory(rootDir);
  let curr = rootDir;
  for (const seg of segments) {
    curr = path.join(curr, seg);
    assertPathContained(rootDir, curr);
    ensurePrivateDirectory(curr);
  }
  return curr;
}

async function cloneClaudeSessionToOverlay(opts: {
  readonly sourceFilePath: string;
  readonly targetCwd: string;
  readonly forkedNativeSessionId: string;
  readonly overlayDir: string;
  readonly branchId?: string;
}): Promise<string> {
  const encodedDir = encodeClaudeProjectDir(opts.targetCwd);
  const projectDir = ensureNestedPrivateDirs(opts.overlayDir, [
    'claude-config',
    'projects',
    encodedDir,
  ]);
  const targetJsonlPath = path.join(projectDir, `${opts.forkedNativeSessionId}.jsonl`);
  assertPathContained(projectDir, targetJsonlPath);

  const rawRecords: Array<{
    readonly line: string;
    readonly obj: Record<string, unknown> | null;
    readonly uuid: string | null;
    readonly parentUuid: string | null;
    readonly isConversational: boolean;
    readonly orderIdx: number;
  }> = [];

  let orderIdx = 0;
  await streamLinesBounded({
    filePath: opts.sourceFilePath,
    isZstd: false,
    onLine: (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      const parsed = safeJsonParse(trimmed);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return;
      }
      const obj = parsed as Record<string, unknown>;
      const t = typeof obj['type'] === 'string' ? obj['type'] : '';
      const isConversational = (t === 'user' || t === 'assistant') && obj['isSidechain'] !== true;
      const uuid =
        typeof obj['uuid'] === 'string' && obj['uuid'].trim().length > 0 ? obj['uuid'].trim() : null;
      const parentUuid =
        typeof obj['parentUuid'] === 'string' && obj['parentUuid'].trim().length > 0
          ? obj['parentUuid'].trim()
          : typeof obj['logicalParentUuid'] === 'string' && obj['logicalParentUuid'].trim().length > 0
            ? obj['logicalParentUuid'].trim()
            : null;
      rawRecords.push({ line: trimmed, obj, uuid, parentUuid, isConversational, orderIdx: orderIdx++ });
    },
  });

  // If branchId is requested (or multi-branch exists), filter conversational entries to that branch lineage.
  let allowedUuids: Set<string> | null = null;
  const convWithUuid = rawRecords.filter((r) => r.isConversational && r.uuid !== null);
  if (convWithUuid.length > 0) {
    const byUuid = new Map(convWithUuid.map((r) => [r.uuid!, r]));
    const parents = new Set<string>();
    for (const r of convWithUuid) {
      if (r.parentUuid !== null && byUuid.has(r.parentUuid)) {
        parents.add(r.parentUuid);
      }
    }
    const leaves = convWithUuid
      .filter((r) => !parents.has(r.uuid!))
      .sort((a, b) => b.orderIdx - a.orderIdx);

    if (leaves.length > 1 || (opts.branchId !== undefined && opts.branchId !== 'main')) {
      const targetLeaf =
        opts.branchId !== undefined && opts.branchId !== 'main'
          ? leaves.find((l) => l.uuid === opts.branchId) ?? byUuid.get(opts.branchId) ?? leaves[0]
          : leaves[0];
      if (targetLeaf !== undefined) {
        allowedUuids = new Set<string>();
        let curr: (typeof convWithUuid)[number] | undefined = targetLeaf;
        while (curr !== undefined && !allowedUuids.has(curr.uuid!)) {
          allowedUuids.add(curr.uuid!);
          curr = curr.parentUuid !== null ? byUuid.get(curr.parentUuid) : undefined;
        }
      }
    }
  }

  const outLines: string[] = [];
  for (const rec of rawRecords) {
    if (allowedUuids !== null && rec.isConversational && rec.uuid !== null && !allowedUuids.has(rec.uuid)) {
      continue;
    }
    if (rec.obj !== null) {
      const cloned: Record<string, unknown> = { ...rec.obj };
      cloned['cwd'] = opts.targetCwd;
      cloned['sessionId'] = opts.forkedNativeSessionId;
      outLines.push(JSON.stringify(cloned));
    }
  }

  writePrivateFileAtomic(
    targetJsonlPath,
    outLines.length > 0 ? `${outLines.join('\n')}\n` : '',
  );
  return targetJsonlPath;
}

async function clonePiSessionToOverlay(opts: {
  readonly sourceFilePath: string;
  readonly targetCwd: string;
  readonly forkedNativeSessionId: string;
  readonly overlayDir: string;
  readonly branchId?: string;
  readonly nowIso: string;
}): Promise<string> {
  const piAgentDir = ensureNestedPrivateDirs(opts.overlayDir, ['pi-agent']);
  const targetSessionPath = path.join(piAgentDir, 'session.jsonl');
  assertPathContained(piAgentDir, targetSessionPath);

  const extracted = await extractPiBranchRawForFork(opts.sourceFilePath, opts.branchId);
  const newHeader = {
    type: 'session',
    version: extracted.header?.version ?? 3,
    id: opts.forkedNativeSessionId,
    timestamp: extracted.header?.timestamp ?? opts.nowIso,
    cwd: opts.targetCwd,
    parentSession: opts.sourceFilePath,
  };

  const lines = [JSON.stringify(newHeader), ...extracted.entries.map((e) => e.rawLine)];
  writePrivateFileAtomic(targetSessionPath, `${lines.join('\n')}\n`);
  return targetSessionPath;
}

async function cloneCodexSessionToOverlay(opts: {
  readonly session: NativeSessionSummary;
  readonly forkedNativeSessionId: string;
  readonly targetCwd: string;
  readonly overlayDir: string;
  readonly nowIso: string;
}): Promise<string> {
  const ts = opts.nowIso;
  const { yyyy, mm, dd, hh, min, sec } = formatUtcRolloutParts(ts);
  const sessionsDir = ensureNestedPrivateDirs(opts.overlayDir, [
    'codex-home',
    'sessions',
    yyyy,
    mm,
    dd,
  ]);
  const targetFile = path.join(
    sessionsDir,
    `rollout-${yyyy}-${mm}-${dd}T${hh}-${min}-${sec}-${opts.forkedNativeSessionId}.jsonl`,
  );
  assertPathContained(sessionsDir, targetFile);

  const outLines: string[] = [];
  let sawSessionMeta = false;
  if (opts.session.filePath.endsWith('.sqlite')) {
    sawSessionMeta = true;
    outLines.push(
      JSON.stringify({
        timestamp: ts,
        type: 'session_meta',
        payload: {
          id: opts.forkedNativeSessionId,
          timestamp: ts,
          cwd: opts.targetCwd,
        },
      }),
    );
  } else {
    const isZst = opts.session.filePath.endsWith('.jsonl.zst');
    await streamLinesBounded({
      filePath: opts.session.filePath,
      isZstd: isZst,
      maxDecompressedBytes: MAX_ZSTD_DECOMPRESSED_BYTES,
      onLine: (line) => {
        const trimmed = line.trim();
        if (trimmed.length === 0) return;
        const parsed = safeJsonParse(trimmed);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return;
        }
        const rec = { ...(parsed as Record<string, unknown>) };
        if (
          rec['type'] === 'session_meta' &&
          typeof rec['payload'] === 'object' &&
          rec['payload'] !== null &&
          !Array.isArray(rec['payload'])
        ) {
          sawSessionMeta = true;
          rec['payload'] = {
            ...(rec['payload'] as Record<string, unknown>),
            id: opts.forkedNativeSessionId,
            cwd: opts.targetCwd,
          };
        } else if (
          rec['type'] === 'turn_context' &&
          typeof rec['payload'] === 'object' &&
          rec['payload'] !== null &&
          !Array.isArray(rec['payload'])
        ) {
          rec['payload'] = {
            ...(rec['payload'] as Record<string, unknown>),
            cwd: opts.targetCwd,
          };
        }
        outLines.push(JSON.stringify(rec));
      },
    });
  }

  if (!sawSessionMeta) {
    outLines.unshift(
      JSON.stringify({
        timestamp: ts,
        type: 'session_meta',
        payload: {
          id: opts.forkedNativeSessionId,
          timestamp: ts,
          cwd: opts.targetCwd,
        },
      }),
    );
  }

  writePrivateFileAtomic(
    targetFile,
    outLines.length > 0 ? `${outLines.join('\n')}\n` : '',
  );

  const pendingForkPath = path.join(opts.overlayDir, 'pending-fork.json');
  assertPathContained(opts.overlayDir, pendingForkPath);
  writePrivateFileAtomic(
    pendingForkPath,
    JSON.stringify({ nativeSessionId: opts.forkedNativeSessionId }),
  );

  return targetFile;
}

function removeSqliteDbWithSidecars(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function cloneOpenCodeSessionToOverlay(opts: {
  readonly session: NativeSessionSummary;
  readonly targetCwd: string;
  readonly overlayDir: string;
}): string {
  const opencodeDbDir = ensureNestedPrivateDirs(opts.overlayDir, ['opencode-data', 'opencode']);
  const targetDbPath = path.join(opencodeDbDir, 'opencode.db');
  assertPathContained(opencodeDbDir, targetDbPath);

  const extractedRes = withSqliteReadOnly('opencode', opts.session.filePath, (srcDb) => {
    const ddlRows = srcDb
      .prepare(
        `SELECT type, name, tbl_name, sql
         FROM sqlite_master
         WHERE sql IS NOT NULL
           AND type IN ('table', 'index', 'trigger', 'view')
           AND name NOT LIKE 'sqlite_%'
           AND tbl_name NOT LIKE 'sqlite_%'`,
      )
      .all() as Array<{ type?: unknown; name?: unknown; tbl_name?: unknown; sql?: unknown }>;

    const tableNames = new Set(
      ddlRows
        .filter((r) => r.type === 'table' && typeof r.name === 'string')
        .map((r) => r.name as string),
    );

    const readCols = (table: string): string[] =>
      tableNames.has(table) ? [...getSqliteTableColumns(srcDb, table)] : [];

    const migrationCols = readCols('migration');
    const drizzleMigrationCols = readCols('__drizzle_migrations');
    const projectCols = readCols('project');
    const workspaceCols = readCols('workspace');
    const sessionCols = readCols('session');
    const messageCols = readCols('message');
    const partCols = readCols('part');

    const migrationRows =
      migrationCols.length > 0
        ? (srcDb
            .prepare(`SELECT ${migrationCols.map(quoteSqliteIdent).join(', ')} FROM "migration" ORDER BY rowid ASC`)
            .all() as Array<Record<string, unknown>>)
        : [];
    const drizzleMigrationRows =
      drizzleMigrationCols.length > 0
        ? (srcDb
            .prepare(
              `SELECT ${drizzleMigrationCols.map(quoteSqliteIdent).join(', ')} FROM "__drizzle_migrations" ORDER BY rowid ASC`,
            )
            .all() as Array<Record<string, unknown>>)
        : [];

    const sessionRows =
      sessionCols.length > 0
        ? (srcDb
            .prepare(`SELECT ${sessionCols.map(quoteSqliteIdent).join(', ')} FROM "session" WHERE "id" = ?`)
            .all(opts.session.nativeSessionId) as Array<Record<string, unknown>>)
        : [];

    let hasSessionSelfParentFk = false;
    if (tableNames.has('session')) {
      const fkRows = srcDb.prepare('PRAGMA foreign_key_list("session")').all() as Array<{
        table?: unknown;
        from?: unknown;
      }>;
      hasSessionSelfParentFk = fkRows.some(
        (fk) => fk.table === 'session' && fk.from === 'parent_id',
      );
    }

    let workspaceRows: Array<Record<string, unknown>> = [];
    if (workspaceCols.length > 0 && sessionRows.length > 0 && sessionCols.includes('workspace_id')) {
      const wsIds = Array.from(
        new Set(
          sessionRows
            .map((r) => r['workspace_id'])
            .filter((v): v is string => typeof v === 'string' && v.length > 0),
        ),
      );
      if (wsIds.length > 0) {
        const placeholders = wsIds.map(() => '?').join(', ');
        workspaceRows = srcDb
          .prepare(
            `SELECT ${workspaceCols.map(quoteSqliteIdent).join(', ')} FROM "workspace" WHERE "id" IN (${placeholders})`,
          )
          .all(...wsIds) as Array<Record<string, unknown>>;
      }
    }

    let projectRows: Array<Record<string, unknown>> = [];
    if (projectCols.length > 0 && sessionRows.length > 0) {
      const projectIds = new Set<string>();
      if (sessionCols.includes('project_id')) {
        for (const r of sessionRows) {
          if (typeof r['project_id'] === 'string' && r['project_id'].length > 0) {
            projectIds.add(r['project_id']);
          }
        }
      }
      if (workspaceCols.includes('project_id')) {
        for (const r of workspaceRows) {
          if (typeof r['project_id'] === 'string' && r['project_id'].length > 0) {
            projectIds.add(r['project_id']);
          }
        }
      }
      if (projectIds.size > 0) {
        const ids = Array.from(projectIds);
        const placeholders = ids.map(() => '?').join(', ');
        projectRows = srcDb
          .prepare(
            `SELECT ${projectCols.map(quoteSqliteIdent).join(', ')} FROM "project" WHERE "id" IN (${placeholders})`,
          )
          .all(...ids) as Array<Record<string, unknown>>;
      }
    }

    const messageRows =
      messageCols.length > 0 && messageCols.includes('session_id')
        ? (srcDb
            .prepare(
              `SELECT ${messageCols.map(quoteSqliteIdent).join(', ')} FROM "message" WHERE "session_id" = ? ORDER BY rowid ASC`,
            )
            .all(opts.session.nativeSessionId) as Array<Record<string, unknown>>)
        : [];

    let partRows: Array<Record<string, unknown>> = [];
    if (partCols.length > 0) {
      if (partCols.includes('session_id')) {
        partRows = srcDb
          .prepare(
            `SELECT ${partCols.map(quoteSqliteIdent).join(', ')} FROM "part" WHERE "session_id" = ? ORDER BY rowid ASC`,
          )
          .all(opts.session.nativeSessionId) as Array<Record<string, unknown>>;
      } else if (partCols.includes('message_id') && messageRows.length > 0) {
        const msgIds = messageRows.map((m) => String(m['id']));
        const placeholders = msgIds.map(() => '?').join(', ');
        partRows = srcDb
          .prepare(
            `SELECT ${partCols.map(quoteSqliteIdent).join(', ')} FROM "part" WHERE "message_id" IN (${placeholders}) ORDER BY rowid ASC`,
          )
          .all(...msgIds) as Array<Record<string, unknown>>;
      }
    }

    return {
      ddlRows,
      migrationCols,
      drizzleMigrationCols,
      projectCols,
      workspaceCols,
      sessionCols,
      messageCols,
      partCols,
      migrationRows,
      drizzleMigrationRows,
      projectRows,
      workspaceRows,
      sessionRows,
      messageRows,
      partRows,
      hasSessionSelfParentFk,
    };
  });

  if (!extractedRes.ok) {
    throw new DaemonServiceError(
      500,
      'OPENCODE_SOURCE_DB_UNREADABLE',
      `Failed to read OpenCode session database "${opts.session.filePath}": ${extractedRes.diagnostic.message}`,
    );
  }

  const data = extractedRes.value;
  if (data.sessionRows.length === 0) {
    throw new DaemonServiceError(
      404,
      'NATIVE_SESSION_NOT_FOUND',
      `OpenCode session "${opts.session.nativeSessionId}" not found in "${opts.session.filePath}".`,
    );
  }

  removeSqliteDbWithSidecars(targetDbPath);

  const destDb = new DatabaseSync(targetDbPath);
  let cloneSucceeded = false;
  try {
    destDb.exec('PRAGMA foreign_keys = OFF;');

    const rawTableDdls = data.ddlRows.filter(
      (r) => r.type === 'table' && typeof r.sql === 'string' && r.sql.trim().length > 0,
    );
    const virtualTablePrefixes = rawTableDdls
      .filter((r) => /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(r.sql as string) && typeof r.name === 'string')
      .map((r) => `${r.name as string}_`);
    const shadowSuffixes = ['data', 'idx', 'content', 'docsize', 'config'];

    for (const ddl of rawTableDdls) {
      const name = typeof ddl.name === 'string' ? ddl.name : '';
      const isFtsShadow =
        virtualTablePrefixes.some(
          (prefix) =>
            name.startsWith(prefix) && shadowSuffixes.includes(name.slice(prefix.length)),
        );
      if (isFtsShadow) {
        continue;
      }
      destDb.exec(ddl.sql as string);
    }

    destDb.exec('PRAGMA foreign_keys = ON;');

    const insertRows = (
      tableName: string,
      cols: readonly string[],
      rows: readonly Record<string, unknown>[],
      transform?: (row: Record<string, unknown>) => Record<string, unknown>,
    ): void => {
      if (cols.length === 0 || rows.length === 0) return;
      const placeholders = cols.map(() => '?').join(', ');
      const stmt = destDb.prepare(
        `INSERT OR REPLACE INTO ${quoteSqliteIdent(tableName)} (${cols.map(quoteSqliteIdent).join(', ')}) VALUES (${placeholders})`,
      );
      for (const rawRow of rows) {
        const row = transform ? transform(rawRow) : rawRow;
        const values = cols.map((c) => {
          const v = row[c];
          if (v === undefined) return null;
          return v as SQLInputValue;
        });
        stmt.run(...values);
      }
    };

    const repointCwdFields = (
      row: Record<string, unknown>,
      cols: readonly string[],
    ): Record<string, unknown> => {
      const updated = { ...row };
      if (cols.includes('worktree')) {
        updated['worktree'] = opts.targetCwd;
      }
      if (cols.includes('directory')) {
        updated['directory'] = opts.targetCwd;
      }
      if (cols.includes('cwd')) {
        updated['cwd'] = opts.targetCwd;
      }
      return updated;
    };

    insertRows('migration', data.migrationCols, data.migrationRows);
    insertRows('__drizzle_migrations', data.drizzleMigrationCols, data.drizzleMigrationRows);
    insertRows('project', data.projectCols, data.projectRows, (row) =>
      repointCwdFields(row, data.projectCols),
    );
    insertRows('workspace', data.workspaceCols, data.workspaceRows, (row) =>
      repointCwdFields(row, data.workspaceCols),
    );
    const copiedSessionIds = new Set(data.sessionRows.map((r) => String(r['id'])));
    insertRows('session', data.sessionCols, data.sessionRows, (row) => {
      const updated = repointCwdFields(row, data.sessionCols);
      if (
        data.hasSessionSelfParentFk &&
        typeof updated['parent_id'] === 'string' &&
        !copiedSessionIds.has(updated['parent_id'])
      ) {
        updated['parent_id'] = null;
      }
      return updated;
    });
    insertRows('message', data.messageCols, data.messageRows);
    insertRows('part', data.partCols, data.partRows);

    const postDataDdls = data.ddlRows.filter(
      (r) =>
        (r.type === 'index' || r.type === 'view' || r.type === 'trigger') &&
        typeof r.sql === 'string' &&
        r.sql.trim().length > 0,
    );
    for (const ddl of postDataDdls) {
      destDb.exec(ddl.sql as string);
    }

    const fkViolations = destDb.prepare('PRAGMA foreign_key_check;').all();
    if (fkViolations.length > 0) {
      throw new DaemonServiceError(
        500,
        'OPENCODE_CLONE_FK_VIOLATION',
        `Cloned OpenCode database failed foreign key validation (${fkViolations.length} violations).`,
      );
    }
    cloneSucceeded = true;
  } finally {
    try {
      destDb.close();
    } finally {
      if (!cloneSucceeded) {
        removeSqliteDbWithSidecars(targetDbPath);
      }
    }
  }

  if (isPosixPlatform()) {
    fs.chmodSync(targetDbPath, PRIVATE_FILE_MODE);
  }

  const pendingForkPath = path.join(opts.overlayDir, 'pending-fork.json');
  assertPathContained(opts.overlayDir, pendingForkPath);
  writePrivateFileAtomic(
    pendingForkPath,
    JSON.stringify({ nativeSessionId: opts.session.nativeSessionId }),
  );

  return targetDbPath;
}

export class SafeForkService {
  private readonly statePaths: StatePaths;
  private readonly nativeSessionIndexer: NativeSessionIndexer;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly channelsRepo: ChannelsRepository;
  private readonly rosterAgentsRepo: RosterAgentsRepository;
  private readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  private readonly groupService: GroupService;
  private readonly worktreeManager: WorktreeManager;
  private readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  private readonly driverRunService: Pick<DriverRunService, 'getActiveRunsForChannel'> | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => string;
  private readonly idGenerator: () => string;

  constructor(options: SafeForkServiceOptions) {
    this.statePaths = options.statePaths;
    this.nativeSessionIndexer = options.nativeSessionIndexer;
    this.workspacesRepo = options.workspacesRepo;
    this.channelsRepo = options.channelsRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.roomAgentSessionsRepo = options.roomAgentSessionsRepo;
    this.groupService = options.groupService;
    this.worktreeManager = options.worktreeManager;
    this.worktreeSnapshotService = options.worktreeSnapshotService;
    this.driverRunService = options.driverRunService;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? randomUUID;
  }

  private resolveSpecialistForSource(
    source: NativeSessionSummary['source'],
    explicitRosterAgentId?: string,
  ): RosterAgent | null {
    if (source === 'antigravity') {
      if (explicitRosterAgentId !== undefined) {
        const agent = this.rosterAgentsRepo.findById(explicitRosterAgentId);
        if (agent === null) {
          throw new DaemonServiceError(
            404,
            'ROSTER_AGENT_NOT_FOUND',
            `RosterAgent "${explicitRosterAgentId}" not found.`,
          );
        }
        if (agent.canDelegate) {
          throw new DaemonServiceError(
            400,
            'INVALID_ROLE_FOR_SAFE_FORK',
            `RosterAgent "${agent.id}" has canDelegate=true and cannot be used for Safe Fork (use a canDelegate=false specialist).`,
          );
        }
        return agent.enabled ? agent : null;
      }
      return null;
    }

    const requiredAdapter = source as AdapterId;
    if (explicitRosterAgentId !== undefined) {
      const agent = this.rosterAgentsRepo.findById(explicitRosterAgentId);
      if (agent === null) {
        throw new DaemonServiceError(
          404,
          'ROSTER_AGENT_NOT_FOUND',
          `RosterAgent "${explicitRosterAgentId}" not found.`,
        );
      }
      if (!agent.enabled) {
        throw new DaemonServiceError(
          400,
          'ROSTER_AGENT_DISABLED',
          `RosterAgent "${agent.id}" is disabled.`,
        );
      }
      if (agent.canDelegate) {
        throw new DaemonServiceError(
          400,
          'INVALID_ROLE_FOR_SAFE_FORK',
          `RosterAgent "${agent.id}" has canDelegate=true; Safe Fork requires a canDelegate=false specialist so worktree isolation is preserved.`,
        );
      }
      if (agent.adapterId !== requiredAdapter) {
        throw new DaemonServiceError(
          400,
          'INVALID_ROLE_FOR_SAFE_FORK',
          `RosterAgent "${agent.id}" uses adapter "${agent.adapterId}", incompatible with source "${source}".`,
        );
      }
      return agent;
    }

    const allAgents = this.rosterAgentsRepo.list();
    const eligible = allAgents.filter(
      (a) => a.enabled && !a.canDelegate && a.adapterId === requiredAdapter,
    );
    for (const presetId of PREFERRED_SPECIALIST_PRESET_IDS) {
      const found = eligible.find((a) => a.id === presetId);
      if (found !== undefined) {
        return found;
      }
    }
    if (eligible.length > 0) {
      return eligible[0]!;
    }

    throw new DaemonServiceError(
      400,
      'INVALID_ROLE_FOR_SAFE_FORK',
      `No enabled canDelegate=false specialist RosterAgent available for adapter "${requiredAdapter}".`,
    );
  }

  private resolveTargetWorkspace(workspaceId: string): Workspace {
    const validId = EntityIdSchema.safeParse(workspaceId);
    if (!validId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid workspace id "${String(workspaceId)}".`);
    }
    const ws = this.workspacesRepo.findById(validId.data);
    if (ws === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${validId.data}" not found.`);
    }
    return ws;
  }

  async forkSession(sessionId: string, rawInput: unknown): Promise<ForkNativeSessionResponse> {
    const parsed = ForkNativeSessionRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid safe fork request.', {
        details: parsed.error.issues,
      });
    }
    const req: ForkNativeSessionRequest = parsed.data;

    const session = this.nativeSessionIndexer.getSessionById(sessionId);
    if (!session.supportsNativeResume) {
      throw new DaemonServiceError(
        400,
        'NATIVE_RESUME_UNSUPPORTED',
        session.resumeDisabledReason ??
          `Source "${session.source}" does not support native session resume.`,
      );
    }

    const workspace = this.resolveTargetWorkspace(req.targetWorkspaceId);
    if (workspace.repoPath === null) {
      throw new DaemonServiceError(
        400,
        'WORKSPACE_PATH_REQUIRED',
        `Workspace "${workspace.id}" is virtual (no repoPath); use BriefingExtractor handoff instead of Safe Fork.`,
      );
    }

    const specialist = this.resolveSpecialistForSource(session.source, req.rosterAgentId);
    const effectiveIsolationMode: IsolationMode =
      workspace.kind === 'git' ? (req.isolationMode ?? 'worktree') : 'local';

    let channel: PlannerChannel;
    if (req.targetChannelId !== undefined) {
      const existing = this.channelsRepo.findById(req.targetChannelId);
      if (existing === null) {
        throw new DaemonServiceError(
          404,
          'CHANNEL_NOT_FOUND',
          `Channel "${req.targetChannelId}" not found.`,
        );
      }
      if (existing.workspaceId !== workspace.id) {
        throw new DaemonServiceError(
          400,
          'CHANNEL_WORKSPACE_MISMATCH',
          `Channel "${existing.id}" does not belong to workspace "${workspace.id}".`,
        );
      }
      if (existing.type !== 'planner') {
        throw new DaemonServiceError(
          400,
          'INVALID_CHANNEL_TYPE',
          `Safe Fork requires a "planner" channel; "${existing.id}" is "${existing.type}".`,
        );
      }
      if (
        (specialist !== null && existing.defaultRoleId !== specialist.id) ||
        existing.isolationMode !== effectiveIsolationMode ||
        existing.plannerAgentId !== null
      ) {
        channel = this.groupService.updateChannel(existing.id, {
          plannerAgentId: null,
          defaultRoleId: specialist?.id ?? existing.defaultRoleId,
          isolationMode: effectiveIsolationMode,
        }) as PlannerChannel;
      } else {
        channel = existing;
      }
    } else {
      const title =
        req.title?.trim() ||
        `Fork · ${session.title.slice(0, 60) || session.nativeSessionId}`;
      channel = this.groupService.createChannel(workspace.id, {
        type: 'planner',
        title,
        plannerAgentId: null,
        defaultRoleId: specialist?.id ?? null,
        isolationMode: effectiveIsolationMode,
      }) as PlannerChannel;
    }

    let targetCwd: string = workspace.repoPath;
    if (workspace.kind === 'git' && effectiveIsolationMode === 'worktree') {
      const wt = await this.worktreeManager.ensureDirectChannelWorktree({
        workspaceId: workspace.id,
        workspace,
        channelId: channel.id,
        worktreeInclude: workspace.worktreeInclude,
      });
      targetCwd = wt.worktreePath;
      if (this.worktreeSnapshotService !== undefined) {
        const snap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
          workspaceId: workspace.id,
          channelId: channel.id,
          worktreePath: wt.worktreePath,
          baseCommit: wt.baseCommit,
          headCommit: wt.baseCommit,
          branchName: `refs/delegate/channels/${channel.id}`,
          state: 'active',
        });
        if (wt.created) {
          await this.worktreeSnapshotService.enforceRollingRetentionLimit(
            workspace.id,
            undefined,
            {
              repoPath: workspace.repoPath,
              protectedSnapshotIds: new Set([snap.id]),
            },
          );
        }
      }
    }

    // Antigravity external desktop/CLI flow
    if (session.source === 'antigravity') {
      const agyBin = resolveAgyBinary(this.env, this.platform);
      if (agyBin === null) {
        throw new DaemonServiceError(
          400,
          'NATIVE_RESUME_UNSUPPORTED',
          '本机未检测到 agy CLI 可执行文件，仅支持「生成简报转交」接力。',
        );
      }
      const resumeCommand = `agy --conversation ${session.nativeSessionId}`;
      let launchedExternalApp = false;
      if (req.autoStartRun === true) {
        try {
          const child = spawn(agyBin, ['--conversation', session.nativeSessionId], {
            cwd: targetCwd,
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          });
          child.unref();
          launchedExternalApp = true;
        } catch {
          launchedExternalApp = false;
        }
      }
      return ForkNativeSessionResponseSchema.parse({
        sourceSessionId: session.id,
        source: session.source,
        channel: channel as Channel,
        targetCwd,
        isolationMode: effectiveIsolationMode,
        adapterId: null,
        forkedNativeSessionId: session.nativeSessionId,
        resumeCommand,
        launchedExternalApp,
        runTriggered: false,
        runId: null,
      });
    }

    const agent = specialist!;
    const overlaySessionId = buildDirectSpecialistSessionId(channel.id, agent.id);
    const overlayDir = resolveSandboxDir(this.statePaths, overlaySessionId);
    const stateParent = path.dirname(this.statePaths.stateDir);
    if (stateParent !== this.statePaths.stateDir) {
      fs.mkdirSync(stateParent, { recursive: true });
    }
    ensurePrivateDirectory(this.statePaths.stateDir);
    ensurePrivateDirectory(this.statePaths.sandboxesDir);
    ensurePrivateDirectory(overlayDir);
    assertPathContained(
      fs.realpathSync(this.statePaths.sandboxesDir),
      fs.realpathSync(overlayDir),
    );

    const nowIso = this.now();
    let forkedNativeSessionId: string;
    let resumeCommand: string;

    switch (session.source) {
      case 'claude-code': {
        forkedNativeSessionId = this.idGenerator();
        await cloneClaudeSessionToOverlay({
          sourceFilePath: session.filePath,
          targetCwd,
          forkedNativeSessionId,
          overlayDir,
          ...(req.branchId !== undefined ? { branchId: req.branchId } : {}),
        });
        resumeCommand = `claude --resume ${forkedNativeSessionId}`;
        break;
      }
      case 'pi': {
        forkedNativeSessionId = this.idGenerator();
        const clonedPiPath = await clonePiSessionToOverlay({
          sourceFilePath: session.filePath,
          targetCwd,
          forkedNativeSessionId,
          overlayDir,
          ...(req.branchId !== undefined ? { branchId: req.branchId } : {}),
          nowIso,
        });
        resumeCommand = `pi --session ${clonedPiPath}`;
        break;
      }
      case 'codex': {
        forkedNativeSessionId = generateValidUuid(this.idGenerator);
        await cloneCodexSessionToOverlay({
          session,
          forkedNativeSessionId,
          targetCwd,
          overlayDir,
          nowIso,
        });
        resumeCommand = `codex exec resume ${forkedNativeSessionId}`;
        break;
      }
      case 'opencode': {
        forkedNativeSessionId = session.nativeSessionId;
        cloneOpenCodeSessionToOverlay({
          session,
          targetCwd,
          overlayDir,
        });
        resumeCommand = `opencode run --session ${session.nativeSessionId} --fork`;
        break;
      }
      default:
        throw new DaemonServiceError(
          400,
          'NATIVE_RESUME_UNSUPPORTED',
          `Source "${session.source}" is not supported for Safe Fork.`,
        );
    }

    this.roomAgentSessionsRepo.upsert({
      channelId: channel.id,
      rosterAgentId: agent.id,
      cliSessionId: forkedNativeSessionId,
      sandboxPath: overlayDir,
      lastSeenMsgId: 0,
      updatedAt: nowIso,
    });

    let runTriggered = false;
    let runId: string | null = null;
    if (req.autoStartRun === true && req.prompt && req.prompt.trim().length > 0) {
      const postRes = await this.groupService.postMessage(
        channel.id,
        {
          senderType: 'user',
          content: req.prompt.trim(),
          triggerTurnLoop: true,
        },
        {
          roleId: agent.id,
          immediate: true,
        },
      );
      runTriggered = postRes.triggeredTurnLoop;
      if (runTriggered && this.driverRunService !== undefined) {
        runId = this.driverRunService.getActiveRunsForChannel(channel.id)[0]?.runId ?? null;
      }
    }

    return ForkNativeSessionResponseSchema.parse({
      sourceSessionId: session.id,
      source: session.source,
      channel: channel as Channel,
      targetCwd,
      isolationMode: effectiveIsolationMode,
      adapterId: agent.adapterId,
      forkedNativeSessionId,
      resumeCommand,
      launchedExternalApp: false,
      runTriggered,
      runId,
    });
  }
}
