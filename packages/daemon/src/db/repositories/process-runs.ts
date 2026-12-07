import {
  type ContextDeliveryReceipt,
  ContextDeliveryReceiptSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  PositiveSafeIntSchema,
  type ProcessBackend,
  type ProcessRunRecord,
  ProcessRunRecordSchema,
  type ProcessRunStatus,
  ProcessRunStatusSchema,
  SafeIntSchema,
  TERMINAL_PROCESS_RUN_STATUSES,
} from '@agent-delegate/shared';
import {
  expectNullableInt,
  expectNullableString,
  expectString,
  fromSqliteBool,
  parseJsonColumn,
  type SqliteStoreLike,
  toSqliteBool,
} from '../row-normalizer.js';

export type TerminalProcessRunStatus = (typeof TERMINAL_PROCESS_RUN_STATUSES)[number];

export interface CreateProcessRunInput {
  id: string;
  backend: ProcessBackend;
  status?: ProcessRunStatus;
  pid?: number | null;
  pgid?: number | null;
  bootId?: string | null;
  processStartTicks?: string | null;
  systemdUnit?: string | null;
  command: string[];
  cwd: string;
  logPath: string;
  stderrPath: string;
  stopRequested?: boolean;
  exitCode?: number | null;
  signal?: string | null;
  startedAt?: string;
  finishedAt?: string | null;
  contextReceipt?: ContextDeliveryReceipt | null;
}

export interface ProcessRuntimeIdentityUpdate {
  pid?: number | null;
  pgid?: number | null;
  bootId?: string | null;
  processStartTicks?: string | null;
  systemdUnit?: string | null;
}

export interface MarkProcessFinishedInput {
  status: TerminalProcessRunStatus;
  exitCode?: number | null;
  signal?: string | null;
  stopRequested?: boolean;
  finishedAt?: string;
}

const SELECT_PROCESS_RUN_COLUMNS = `
  id, backend, status, pid, pgid, boot_id, process_start_ticks, systemd_unit,
  command_json, cwd, log_path, stderr_path, stop_requested, exit_code, signal,
  started_at, finished_at, context_receipt_json
`;

function mapProcessRunRow(row: Record<string, unknown>): ProcessRunRecord {
  const candidate: Record<string, unknown> = {
    id: expectString(row['id'], 'id'),
    backend: expectString(row['backend'], 'backend'),
    status: expectString(row['status'], 'status'),
    pid: expectNullableInt(row['pid'], 'pid'),
    pgid: expectNullableInt(row['pgid'], 'pgid'),
    bootId: expectNullableString(row['boot_id'], 'boot_id'),
    processStartTicks: expectNullableString(row['process_start_ticks'], 'process_start_ticks'),
    systemdUnit: expectNullableString(row['systemd_unit'], 'systemd_unit'),
    command: parseJsonColumn<unknown>(row['command_json'], 'command_json'),
    cwd: expectString(row['cwd'], 'cwd'),
    logPath: expectString(row['log_path'], 'log_path'),
    stderrPath: expectString(row['stderr_path'], 'stderr_path'),
    stopRequested: fromSqliteBool(row['stop_requested'], 'stop_requested'),
    exitCode: expectNullableInt(row['exit_code'], 'exit_code'),
    signal: expectNullableString(row['signal'], 'signal'),
    startedAt: expectString(row['started_at'], 'started_at'),
    finishedAt: expectNullableString(row['finished_at'], 'finished_at'),
  };
  if (row['context_receipt_json'] !== null && row['context_receipt_json'] !== undefined) {
    candidate['contextReceipt'] = parseJsonColumn<unknown>(
      row['context_receipt_json'],
      'context_receipt_json',
    );
  }
  return ProcessRunRecordSchema.parse(candidate);
}

export class ProcessRunsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateProcessRunInput): ProcessRunRecord {
    const candidate: Record<string, unknown> = {
      id: input.id,
      backend: input.backend,
      status: input.status ?? 'starting',
      pid: input.pid ?? null,
      pgid: input.pgid ?? null,
      bootId: input.bootId ?? null,
      processStartTicks: input.processStartTicks ?? null,
      systemdUnit: input.systemdUnit ?? null,
      command: input.command,
      cwd: input.cwd,
      logPath: input.logPath,
      stderrPath: input.stderrPath,
      stopRequested: input.stopRequested ?? false,
      exitCode: input.exitCode ?? null,
      signal: input.signal ?? null,
      startedAt: input.startedAt ?? new Date().toISOString(),
      finishedAt: input.finishedAt ?? null,
    };

    let contextReceiptJson: string | null = null;
    if (input.contextReceipt !== undefined && input.contextReceipt !== null) {
      const validatedReceipt = ContextDeliveryReceiptSchema.parse(input.contextReceipt);
      candidate['contextReceipt'] = validatedReceipt;
      contextReceiptJson = JSON.stringify(validatedReceipt);
    }

    const parsed = ProcessRunRecordSchema.parse(candidate);

    this.store.run(
      `INSERT INTO process_runs (
        id, backend, status, pid, pgid, boot_id, process_start_ticks, systemd_unit,
        command_json, cwd, log_path, stderr_path, stop_requested, exit_code, signal,
        started_at, finished_at, context_receipt_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.backend,
      parsed.status,
      parsed.pid,
      parsed.pgid,
      parsed.bootId,
      parsed.processStartTicks,
      parsed.systemdUnit,
      JSON.stringify(parsed.command),
      parsed.cwd,
      parsed.logPath,
      parsed.stderrPath,
      toSqliteBool(parsed.stopRequested),
      parsed.exitCode,
      parsed.signal,
      parsed.startedAt,
      parsed.finishedAt,
      contextReceiptJson,
    );

    return parsed;
  }

  findById(id: string): ProcessRunRecord | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_PROCESS_RUN_COLUMNS} FROM process_runs WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapProcessRunRow(row);
  }

  listNonTerminal(): ProcessRunRecord[] {
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_PROCESS_RUN_COLUMNS}
       FROM process_runs
       WHERE status IN ('starting', 'running', 'stopping')
       ORDER BY started_at ASC, id ASC`,
    );
    return rows.map(mapProcessRunRow);
  }

  listByStatus(status: ProcessRunStatus): ProcessRunRecord[] {
    const validStatus = ProcessRunStatusSchema.parse(status);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_PROCESS_RUN_COLUMNS}
       FROM process_runs
       WHERE status = ?
       ORDER BY started_at DESC, id ASC`,
      validStatus,
    );
    return rows.map(mapProcessRunRow);
  }

  listAll(options?: { limit?: number }): ProcessRunRecord[] {
    if (options?.limit !== undefined) {
      const limit = PositiveSafeIntSchema.parse(options.limit);
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT ${SELECT_PROCESS_RUN_COLUMNS}
         FROM process_runs
         ORDER BY started_at DESC, id ASC
         LIMIT ?`,
        limit,
      );
      return rows.map(mapProcessRunRow);
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_PROCESS_RUN_COLUMNS}
       FROM process_runs
       ORDER BY started_at DESC, id ASC`,
    );
    return rows.map(mapProcessRunRow);
  }

  /**
   * Monotonic transition: advances `starting -> running` (never regressing `stopping` and never
   * overwriting an already-terminal row) while recording OS runtime identity fields.
   * Returns the updated `ProcessRunRecord`, or `null` if the row does not exist or is already terminal.
   */
  updateRuntimeIdentity(
    id: string,
    identity: ProcessRuntimeIdentityUpdate,
  ): ProcessRunRecord | null {
    const validId = EntityIdSchema.parse(id);
    const pid =
      identity.pid === undefined || identity.pid === null
        ? null
        : PositiveSafeIntSchema.parse(identity.pid);
    const pgid =
      identity.pgid === undefined || identity.pgid === null
        ? null
        : PositiveSafeIntSchema.parse(identity.pgid);
    const bootId =
      identity.bootId === undefined || identity.bootId === null
        ? null
        : NonEmptyStringSchema.parse(identity.bootId);
    const startTicks =
      identity.processStartTicks === undefined || identity.processStartTicks === null
        ? null
        : /^\d+$/.test(identity.processStartTicks)
          ? identity.processStartTicks
          : (() => {
              throw new TypeError(
                `Invalid processStartTicks "${identity.processStartTicks}": expected unsigned decimal digits.`,
              );
            })();
    const systemdUnit =
      identity.systemdUnit === undefined || identity.systemdUnit === null
        ? null
        : NonEmptyStringSchema.parse(identity.systemdUnit);

    return this.store.withTransaction(() => {
      const res = this.store.run(
        `UPDATE process_runs
         SET
           status = CASE WHEN status = 'starting' THEN 'running' ELSE status END,
           pid = COALESCE(?, pid),
           pgid = COALESCE(?, pgid),
           boot_id = COALESCE(?, boot_id),
           process_start_ticks = COALESCE(?, process_start_ticks),
           systemd_unit = COALESCE(?, systemd_unit)
         WHERE id = ? AND status IN ('starting', 'running', 'stopping')`,
        pid,
        pgid,
        bootId,
        startTicks,
        systemdUnit,
        validId,
      );
      if (res.changes === 0) {
        return null;
      }
      return this.findById(validId);
    });
  }

  markRunning(id: string, identity: ProcessRuntimeIdentityUpdate): ProcessRunRecord | null {
    return this.updateRuntimeIdentity(id, identity);
  }

  /**
   * Monotonic transition: marks a non-terminal run as `stopping`, optionally setting `stop_requested = 1`
   * (defaults to `true`; pass `{ stopRequested: false }` for wall-clock timeout teardowns so a crash
   * mid-timeout reconciles as `'failed'` rather than `'stopped'`). Never modifies an already-terminal row.
   */
  markStopping(id: string, options?: { stopRequested?: boolean }): ProcessRunRecord | null {
    const validId = EntityIdSchema.parse(id);
    const stopRequested = options?.stopRequested ?? true;
    return this.store.withTransaction(() => {
      const res = this.store.run(
        `UPDATE process_runs
         SET status = 'stopping', stop_requested = CASE WHEN ? = 1 THEN 1 ELSE stop_requested END
         WHERE id = ? AND status IN ('starting', 'running', 'stopping')`,
        toSqliteBool(stopRequested),
        validId,
      );
      if (res.changes === 0) {
        return null;
      }
      return this.findById(validId);
    });
  }

  markStopRequested(id: string): ProcessRunRecord | null {
    return this.markStopping(id);
  }

  /**
   * Monotonic transition: marks a non-terminal run as terminal (`completed | failed | stopped | timed_out`).
   * Never overwrites an already-terminal row.
   */
  markFinished(id: string, input: MarkProcessFinishedInput): ProcessRunRecord | null {
    const validId = EntityIdSchema.parse(id);
    if (!(TERMINAL_PROCESS_RUN_STATUSES as readonly string[]).includes(input.status)) {
      throw new TypeError(`Status "${input.status}" is not a terminal process_run status.`);
    }
    const exitCode =
      input.exitCode === undefined || input.exitCode === null
        ? null
        : SafeIntSchema.parse(input.exitCode);
    const signal =
      input.signal === undefined || input.signal === null
        ? null
        : NonEmptyStringSchema.parse(input.signal);
    const finishedAt = IsoDateTimeSchema.parse(input.finishedAt ?? new Date().toISOString());
    const stopRequestedParam =
      input.stopRequested === undefined ? null : toSqliteBool(input.stopRequested);

    return this.store.withTransaction(() => {
      const res = this.store.run(
        `UPDATE process_runs
         SET
           status = ?,
           exit_code = ?,
           signal = ?,
           finished_at = ?,
           stop_requested = COALESCE(?, stop_requested)
         WHERE id = ? AND status IN ('starting', 'running', 'stopping')`,
        input.status,
        exitCode,
        signal,
        finishedAt,
        stopRequestedParam,
        validId,
      );
      if (res.changes === 0) {
        return null;
      }
      return this.findById(validId);
    });
  }

  markTerminal(id: string, input: MarkProcessFinishedInput): ProcessRunRecord | null {
    return this.markFinished(id, input);
  }

  updateContextReceipt(id: string, receipt: ContextDeliveryReceipt | null): ProcessRunRecord | null {
    const validId = EntityIdSchema.parse(id);
    const receiptJson =
      receipt === null ? null : JSON.stringify(ContextDeliveryReceiptSchema.parse(receipt));
    const res = this.store.run(
      'UPDATE process_runs SET context_receipt_json = ? WHERE id = ?',
      receiptJson,
      validId,
    );
    if (res.changes === 0) {
      return null;
    }
    return this.findById(validId);
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM process_runs WHERE id = ?', validId);
    return res.changes > 0;
  }
}
