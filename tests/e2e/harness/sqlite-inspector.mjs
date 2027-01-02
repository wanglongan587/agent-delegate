import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Pin the schema supported by the fixture writer. A future database must not
// be able to declare this harness compatible by reporting its own version.
const FIXTURE_WRITER_VERSION = 21;
const IGNORED_SUBDIRS = new Set(['logs', 'sessions', 'worktrees', 'skills', 'memories']);

export function normalizeRow(row) {
  if (row === null || row === undefined || typeof row !== 'object') {
    return row;
  }
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v;
  }
  return out;
}

export function normalizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(normalizeRow);
}

/**
 * Ambiguity Guard #5: Checks canonical `<stateDir>/state.sqlite` (`SPEC.md:193`) first,
 * falling back to scanning `<stateDir>` (and immediate non-runtime subdirs) for `*.sqlite`,
 * `*.sqlite3`, or `*.db` (ignoring `-wal`/`-shm`/`*.jsonl`).
 */
export function resolveStateDbPath(stateDir) {
  const canonical = path.join(stateDir, 'state.sqlite');
  if (fs.existsSync(canonical)) {
    return canonical;
  }
  if (!fs.existsSync(stateDir)) {
    return canonical;
  }

  const isSqliteFile = (name) =>
    /\.(sqlite|sqlite3|db)$/i.test(name) &&
    !name.endsWith('-wal') &&
    !name.endsWith('-shm') &&
    !name.endsWith('.jsonl');

  const topEntries = fs.readdirSync(stateDir, { withFileTypes: true });
  for (const entry of topEntries) {
    if (entry.isFile() && isSqliteFile(entry.name)) {
      return path.join(stateDir, entry.name);
    }
  }
  for (const entry of topEntries) {
    if (entry.isDirectory() && !IGNORED_SUBDIRS.has(entry.name)) {
      const subDir = path.join(stateDir, entry.name);
      for (const subEntry of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (subEntry.isFile() && isSqliteFile(subEntry.name)) {
          return path.join(subDir, subEntry.name);
        }
      }
    }
  }
  return canonical;
}

/**
 * Opens `<stateDir>/state.sqlite` (or an explicit sqlite file path) using built-in
 * `node:sqlite` `DatabaseSync` with `{ enableForeignKeyConstraints, timeout: 5000 }`
 * (Ambiguity Guard #6).
 */
export function openStateDb(
  stateDirOrDbPath,
  { readOnly = false, foreignKeys = true, timeout = 5000, tracker } = {},
) {
  let dbPath = stateDirOrDbPath;
  if (fs.existsSync(stateDirOrDbPath) && fs.statSync(stateDirOrDbPath).isDirectory()) {
    dbPath = resolveStateDbPath(stateDirOrDbPath);
  } else if (!/\.(sqlite|sqlite3|db)$/i.test(stateDirOrDbPath)) {
    dbPath = resolveStateDbPath(stateDirOrDbPath);
  }

  const db = new DatabaseSync(dbPath, {
    open: true,
    readOnly,
    enableForeignKeyConstraints: !readOnly && foreignKeys,
    timeout,
  });

  if (!readOnly) {
    db.function('ad_writer_version', () => FIXTURE_WRITER_VERSION);
  }
  if (tracker) {
    tracker.trackDatabase(db);
  }
  return db;
}

export function copyStateDbForIsolatedMutation(stateDir, destDir, tracker) {
  const srcPath = resolveStateDbPath(stateDir);
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const copyPath = path.join(destDir, 'isolated-copy.sqlite');
  fs.copyFileSync(srcPath, copyPath);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(`${srcPath}${suffix}`)) {
      fs.copyFileSync(`${srcPath}${suffix}`, `${copyPath}${suffix}`);
    }
  }
  return openStateDb(copyPath, { readOnly: false, foreignKeys: true, timeout: 5000, tracker });
}

export function inspectPragmas(db) {
  const jm = normalizeRow(db.prepare('PRAGMA journal_mode').get());
  const fk = normalizeRow(db.prepare('PRAGMA foreign_keys').get());
  const sync = normalizeRow(db.prepare('PRAGMA synchronous').get());
  const bt = normalizeRow(db.prepare('PRAGMA busy_timeout').get());
  return {
    journalMode: String(jm?.journal_mode ?? '').toLowerCase(),
    foreignKeys: Number(fk?.foreign_keys ?? 0),
    synchronous: Number(sync?.synchronous ?? -1),
    busyTimeout: Number(bt?.timeout ?? bt?.busy_timeout ?? 0),
  };
}

export function listTables(db) {
  const rows = normalizeRows(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
      )
      .all(),
  );
  return rows.map((r) => r.name);
}

export function getTableDdl(db, tableName) {
  const row = normalizeRow(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
  return row?.sql ?? null;
}

export function getTableColumns(db, tableName) {
  if (!/^[a-zA-Z0-9_]+$/.test(tableName)) {
    throw new Error(`Unsafe table identifier: ${tableName}`);
  }
  return normalizeRows(db.prepare(`PRAGMA table_info(${tableName})`).all());
}

export function getForeignKeys(db, tableName) {
  if (!/^[a-zA-Z0-9_]+$/.test(tableName)) {
    throw new Error(`Unsafe table identifier: ${tableName}`);
  }
  return normalizeRows(db.prepare(`PRAGMA foreign_key_list(${tableName})`).all());
}

export function queryEventsLog(db, { afterSeq = 0, limit = 1000 } = {}) {
  const rows = normalizeRows(
    db
      .prepare(
        'SELECT seq_id, event_type, workspace_id, channel_id, run_id, payload_json, created_at FROM events_log WHERE seq_id > ? ORDER BY seq_id ASC LIMIT ?',
      )
      .all(afterSeq, limit),
  );
  return rows.map((r) => ({
    ...r,
    payload: (() => {
      try {
        return JSON.parse(r.payload_json);
      } catch {
        return r.payload_json;
      }
    })(),
  }));
}

export function queryProcessRuns(db) {
  return normalizeRows(
    db.prepare('SELECT * FROM process_runs ORDER BY started_at ASC, id ASC').all(),
  );
}

export function getProcessRun(db, id) {
  return normalizeRow(db.prepare('SELECT * FROM process_runs WHERE id = ?').get(id)) ?? null;
}

export function seedProcessRun(db, overrides = {}) {
  const id = overrides.id ?? `pr-seed-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const nowIso = new Date().toISOString();
  const row = {
    id,
    backend: 'subreaper',
    status: 'running',
    pid: 999999,
    pgid: 999999,
    boot_id: '00000000-0000-4000-8000-000000000000',
    process_start_ticks: '12345',
    systemd_unit: null,
    command_json: JSON.stringify([process.execPath, '-e', 'setInterval(()=>{},1000)']),
    cwd: '/tmp',
    log_path: `/tmp/${id}-agent.jsonl`,
    stderr_path: `/tmp/${id}-stderr.log`,
    stop_requested: 0,
    exit_code: null,
    signal: null,
    started_at: nowIso,
    finished_at: null,
    ...overrides,
  };

  db.prepare(
    `INSERT INTO process_runs (
      id, backend, status, pid, pgid, boot_id, process_start_ticks, systemd_unit,
      command_json, cwd, log_path, stderr_path, stop_requested, exit_code, signal,
      started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.backend,
    row.status,
    row.pid,
    row.pgid,
    row.boot_id,
    row.process_start_ticks,
    row.systemd_unit,
    row.command_json,
    row.cwd,
    row.log_path,
    row.stderr_path,
    row.stop_requested,
    row.exit_code,
    row.signal,
    row.started_at,
    row.finished_at,
  );

  return row;
}

export function seedEventsBatch(
  db,
  count,
  { eventType = 'test.seeded', workspaceId = null, channelId = null, runId = null } = {},
) {
  const insertStmt = db.prepare(
    `INSERT INTO events_log (event_type, workspace_id, channel_id, run_id, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertedSeqs = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < count; i += 1) {
      const nowIso = new Date().toISOString();
      const payloadJson = JSON.stringify({ index: i, marker: `seed-${i}` });
      const res = insertStmt.run(eventType, workspaceId, channelId, runId, payloadJson, nowIso);
      insertedSeqs.push(Number(res.lastInsertRowid));
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
  return insertedSeqs;
}
