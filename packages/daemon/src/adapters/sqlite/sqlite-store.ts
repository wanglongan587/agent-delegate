import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import {
  assertOwnedByCurrentUid,
  getErrnoCode,
  isPosixPlatform,
  PRIVATE_FILE_MODE,
  StateRootSecurityError,
} from '../../config/fs-security.js';
import {
  type AppliedMigrationRecord,
  DEFAULT_MIGRATIONS,
  listAppliedMigrations,
  runMigrations,
} from './migrations.js';
import type { SqliteMigration } from './schema-foundation-migrations.js';
import { createRepositories, type SqliteRepositories } from './repositories/index.js';
import {
  normalizeRow,
  normalizeRows,
  type RunResult,
  type SqliteStoreLike,
  toSafeInt,
} from './row-normalizer.js';

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5000;

export interface SqliteStoreOptions {
  /** Absolute or relative path to the SQLite database file, or `':memory:'`. */
  dbPath: string;
  /** SQLite busy timeout in milliseconds. Defaults to `5000`. */
  busyTimeoutMs?: number;
  /** Whether to run `migrations` automatically upon open. Defaults to `true`. */
  autoMigrate?: boolean;
  /** Custom migration list (defaults to `DEFAULT_MIGRATIONS`). */
  migrations?: readonly SqliteMigration[];
  /** Enforce POSIX `0o600` mode on file-backed DB/WAL/SHM files. Defaults to `true`. */
  enforceFilePermissions?: boolean;
}

const SYNC_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) {
    return;
  }
  Atomics.wait(SYNC_SLEEP_VIEW, 0, 0, ms);
}

function isSqliteBusyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const errcode = (err as { errcode?: unknown }).errcode;
  if (errcode === 5 || errcode === 6 || errcode === 261 || errcode === 517) {
    return true;
  }
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && /database is locked|database table is locked/i.test(msg);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Validates that `filePath` (if present) is a regular non-symlink file owned by the current POSIX UID,
 * and optionally repairs loose or locked (`0o000`) modes to `0o600` via `chmodSync`.
 *
 * IMPORTANT: Never calls `fs.openSync` + `fs.closeSync` on an existing SQLite DB/WAL/SHM/journal inode,
 * because POSIX `close(fd)` cancels ALL `fcntl(F_SETLK)` WAL-index locks held by the current process
 * on that inode (causing `SIGBUS` / `SQLITE_PROTOCOL` under concurrency).
 */
function validateAndRepairDbFilePath(
  filePath: string,
  enforcePermissions: boolean,
): fs.Stats | null {
  let lst: fs.Stats | null = null;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }
  if (lst === null) {
    return null;
  }
  if (lst.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing symlink for SQLite database file: ${filePath}`,
      { targetPath: filePath },
    );
  }
  if (!lst.isFile()) {
    throw new StateRootSecurityError(
      'NOT_A_REGULAR_FILE',
      `Expected regular file for SQLite database path: ${filePath}`,
      { targetPath: filePath },
    );
  }
  assertOwnedByCurrentUid(lst, filePath);

  if (enforcePermissions && isPosixPlatform() && (lst.mode & 0o777) !== PRIVATE_FILE_MODE) {
    try {
      fs.chmodSync(filePath, PRIVATE_FILE_MODE);
    } catch (err) {
      // A concurrent process closing WAL mode may unlink -wal/-shm between lstatSync and chmodSync.
      if (getErrnoCode(err) === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  return lst;
}

/**
 * Atomically pre-creates a missing `dbPath` with mode `0o600` BEFORE `new DatabaseSync(dbPath)`.
 * SQLite inherits `dbPath`'s `0o600` mode when creating `-wal` and `-shm`, guaranteeing `0o600`
 * on all three files even under `umask(0o000)` without ever closing an fd on an already-open inode.
 */
function precreatePrivateDbFileIfMissing(dbPath: string, enforcePermissions: boolean): void {
  const existing = validateAndRepairDbFilePath(dbPath, enforcePermissions);
  if (existing !== null) {
    return;
  }

  const createFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  try {
    fd = fs.openSync(dbPath, createFlags, PRIVATE_FILE_MODE);
    if (enforcePermissions && isPosixPlatform()) {
      fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    }
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'EEXIST') {
      // Another process created dbPath concurrently; re-validate via lstatSync (+ chmodSync if needed).
      validateAndRepairDbFilePath(dbPath, enforcePermissions);
      return;
    }
    if (code === 'ELOOP') {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink for SQLite database file: ${dbPath}`,
        { targetPath: dbPath, cause: err },
      );
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

export class SqliteStore implements SqliteStoreLike {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  readonly dbPath: string;
  readonly isMemory: boolean;
  readonly busyTimeoutMs: number;
  readonly journalMode: string;
  readonly sqliteWal: boolean;
  readonly foreignKeysEnabled: boolean;
  readonly synchronousMode: number;
  readonly repos: SqliteRepositories;

  constructor(options: SqliteStoreOptions) {
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
    if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new RangeError(`Invalid busyTimeoutMs: ${String(busyTimeoutMs)}`);
    }

    const isMemory = options.dbPath === ':memory:';
    this.isMemory = isMemory;
    this.dbPath = isMemory ? ':memory:' : path.resolve(options.dbPath);
    this.busyTimeoutMs = busyTimeoutMs;

    const enforcePermissions = options.enforceFilePermissions !== false;

    if (!isMemory) {
      if (options.dbPath.includes('\0') || options.dbPath.trim().length === 0) {
        throw new StateRootSecurityError(
          'INVALID_PATH',
          'SQLite dbPath must be a non-empty file path or ":memory:".',
        );
      }
      // Validate/repair existing files (including user-owned 0o000 recovery) and pre-create
      // missing dbPath as 0o600 strictly BEFORE opening DatabaseSync.
      validateAndRepairDbFilePath(`${this.dbPath}-wal`, enforcePermissions);
      validateAndRepairDbFilePath(`${this.dbPath}-shm`, enforcePermissions);
      validateAndRepairDbFilePath(`${this.dbPath}-journal`, enforcePermissions);
      precreatePrivateDbFileIfMissing(this.dbPath, enforcePermissions);
    }

    this.db = new DatabaseSync(this.dbPath);

    try {
      // 1. PRAGMA busy_timeout FIRST so concurrent WAL openers wait rather than immediately failing with SQLITE_BUSY.
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      this.db.function('ad_writer_version', () => DEFAULT_MIGRATIONS.at(-1)!.version);
      const busyRow = this.queryOne<Record<string, unknown>>('PRAGMA busy_timeout');
      const actualTimeoutRaw = busyRow?.['timeout'] ?? busyRow?.['busy_timeout'];
      if (
        actualTimeoutRaw === undefined ||
        toSafeInt(actualTimeoutRaw as number | bigint, 'busy_timeout') !== busyTimeoutMs
      ) {
        throw new Error(
          `Failed to apply PRAGMA busy_timeout = ${busyTimeoutMs} (observed ${String(actualTimeoutRaw)}).`,
        );
      }

      // 2. PRAGMA journal_mode = WAL (retry on SQLITE_BUSY lock-upgrade contention during simultaneous cold-starts)
      const walDeadline = Date.now() + Math.max(busyTimeoutMs, 100);
      let journalMode = '';
      let walAttempt = 0;
      for (;;) {
        try {
          const walRow = this.queryOne<Record<string, unknown>>('PRAGMA journal_mode = WAL');
          const journalModeRaw = walRow?.['journal_mode'];
          journalMode = typeof journalModeRaw === 'string' ? journalModeRaw.toLowerCase() : '';
          if (isMemory || journalMode === 'wal' || Date.now() >= walDeadline) {
            break;
          }
        } catch (walErr) {
          if (!isMemory && isSqliteBusyError(walErr) && Date.now() < walDeadline) {
            // Retry after brief PID-jittered backoff.
          } else {
            throw walErr;
          }
        }
        walAttempt += 1;
        const backoffMs = Math.min(25, 5 + ((walAttempt * 7 + (process.pid % 11)) % 20));
        sleepSyncMs(Math.min(backoffMs, Math.max(1, walDeadline - Date.now())));
      }
      if (!isMemory && journalMode !== 'wal') {
        throw new Error(
          `Failed to enable SQLite WAL mode on ${this.dbPath} (observed "${journalMode}").`,
        );
      }
      if (isMemory && journalMode !== 'memory' && journalMode !== 'wal') {
        throw new Error(
          `Unexpected journal_mode on :memory: database (observed "${journalMode}").`,
        );
      }
      this.journalMode = journalMode;
      this.sqliteWal = journalMode === 'wal';

      // 3. PRAGMA foreign_keys = ON
      this.db.exec('PRAGMA foreign_keys = ON');
      const fkRow = this.queryOne<Record<string, unknown>>('PRAGMA foreign_keys');
      const fkVal = fkRow?.['foreign_keys'];
      const fkNum = fkVal === undefined ? 0 : toSafeInt(fkVal as number | bigint, 'foreign_keys');
      if (fkNum !== 1) {
        throw new Error(`Failed to enable PRAGMA foreign_keys = ON (observed ${fkNum}).`);
      }
      this.foreignKeysEnabled = true;

      // 4. PRAGMA synchronous = NORMAL (integer 1)
      this.db.exec('PRAGMA synchronous = NORMAL');
      const syncRow = this.queryOne<Record<string, unknown>>('PRAGMA synchronous');
      const syncVal = syncRow?.['synchronous'];
      const syncNum =
        syncVal === undefined ? -1 : toSafeInt(syncVal as number | bigint, 'synchronous');
      if (syncNum !== 1) {
        throw new Error(`Failed to set PRAGMA synchronous = NORMAL (observed ${syncNum}).`);
      }
      this.synchronousMode = syncNum;

      if (!isMemory && enforcePermissions) {
        // Defense-in-depth mode verification via lock-safe lstatSync + conditional chmodSync only.
        validateAndRepairDbFilePath(this.dbPath, true);
        validateAndRepairDbFilePath(`${this.dbPath}-wal`, true);
        validateAndRepairDbFilePath(`${this.dbPath}-shm`, true);
        validateAndRepairDbFilePath(`${this.dbPath}-journal`, true);
      }

      if (options.autoMigrate !== false) {
        if (
          !options.migrations &&
          this.queryOne(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'",
          )
        ) {
          const version = Number(
            this.queryOne<{ v: number }>('SELECT max(version) v FROM schema_migrations')?.v,
          );
          if (version > DEFAULT_MIGRATIONS.at(-1)!.version)
            throw new Error('数据库版本高于当前应用，已停止启动。');
          if (!isMemory && version > 0 && version < 19) {
            // VACUUM INTO includes committed WAL frames. A private, unique backup also
            // keeps concurrent cold starts from truncating another process's copy.
            const dir = fs.mkdtempSync(this.dbPath + '.before-delegation-');
            const backupPath = path.join(dir, 'database.sqlite');
            precreatePrivateDbFileIfMissing(backupPath, true);
            this.db.prepare('VACUUM INTO ?').run(backupPath);
          }
        }
        runMigrations(this, options.migrations ?? DEFAULT_MIGRATIONS);
      }

      this.repos = createRepositories(this);
    } catch (err) {
      if (this.db.isOpen) {
        try {
          this.db.close();
        } catch {
          // Ignore close failure while unwinding constructor error.
        }
      }
      throw err;
    }
  }

  get isOpen(): boolean {
    return this.db.isOpen;
  }

  get database(): DatabaseSync {
    return this.db;
  }

  /**
   * Executes `fn` inside a synchronous SQLite transaction:
   * - Outermost call uses `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` so concurrent WAL writers honor `busy_timeout`.
   * - Nested calls use `SAVEPOINT sp_N` / `RELEASE SAVEPOINT sp_N` / `ROLLBACK TO SAVEPOINT sp_N` + `RELEASE SAVEPOINT sp_N`.
   * - Rejects async/Promise callbacks with `TypeError` and rolls back cleanly.
   */
  withTransaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const savepoint = `sp_${depth}`;

    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${savepoint}`);
    }

    this.txDepth = depth + 1;
    try {
      const result = fn();
      if (isThenable(result)) {
        // Attach a no-op rejection handler so an abandoned async callback cannot trigger an unhandledRejection.
        try {
          result.then(undefined, () => {});
        } catch {
          // Ignore misbehaving custom thenables.
        }
        throw new TypeError(
          'SqliteStore.withTransaction() requires a synchronous callback; Promise/thenable return values are not supported.',
        );
      }

      if (depth === 0) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      return result;
    } catch (err) {
      try {
        if (this.db.isOpen) {
          if (depth === 0) {
            this.db.exec('ROLLBACK');
          } else {
            this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
          }
        }
      } catch {
        // Preserve original error if SQLite already aborted the transaction.
      }
      throw err;
    } finally {
      this.txDepth = depth;
    }
  }

  queryOne<T extends Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T | null {
    const row = this.db.prepare(sql).get(...params) as Record<string, SQLOutputValue> | undefined;
    if (row === undefined) {
      return null;
    }
    return normalizeRow<T>(row);
  }

  queryAll<T extends Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[] {
    const rows = this.db.prepare(sql).all(...params) as Record<string, SQLOutputValue>[];
    return normalizeRows<T>(rows);
  }

  run(sql: string, ...params: SQLInputValue[]): RunResult {
    const res = this.db.prepare(sql).run(...params);
    return {
      changes: toSafeInt(res.changes, 'changes'),
      lastInsertRowid: toSafeInt(res.lastInsertRowid, 'lastInsertRowid'),
    };
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  runMigrations(
    migrations: readonly SqliteMigration[] = DEFAULT_MIGRATIONS,
  ): AppliedMigrationRecord[] {
    return runMigrations(this, migrations);
  }

  listAppliedMigrations(): AppliedMigrationRecord[] {
    return listAppliedMigrations(this);
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}
