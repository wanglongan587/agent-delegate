import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RawLogPointer } from '@agent-delegate/contracts';
import { RAW_LOG_POINTER_HEADER_MAX_BYTES } from '../../../ports/process-supervisor.js';

/**
 * "Normalized driver frame" log for events that are NOT sourced from the CLI's
 * stdio (e.g. OpenCode serve SSE frames arriving over HTTP). The supervisor
 * already gives every stdio line a real `{filePath, byteOffset, byteLength}`
 * pointer into `<logsDir>/<runId>/agent.jsonl`; this class provides the same
 * guarantee for driver-observed frames by appending each normalized frame as
 * ONE JSON line to `<logsDir>/<runId>/driver-events.jsonl` and tracking the
 * running byte offset.
 *
 * - The file lives inside the run-log tree the supervisor already owns
 *   (`<stateDir>/logs/<runId>/`), never in a parallel location.
 * - Directory is created `0700`, file is written `0600`.
 * - `rawPointer.byteOffset`/`byteLength` point at the EXACT JSON line (without
 *   the trailing `\n`) so a reader can `read(byteOffset, byteLength)` and get the
 *   frame back verbatim.
 * - This is NOT raw CLI output: it is the driver's normalized view of a source
 *   event (e.g. `{"source":"sse","seq":3,"event":{...}}`).
 */
const DRIVER_EVENTS_FILENAME = 'driver-events.jsonl';

export class DriverFrameLog {
  readonly filePath: string;
  private readonly dirPath: string;
  private offset = 0;
  private fd: number | null = null;
  private closed = false;
  private seq = 0;
  private fileIno: string | undefined;
  private headerPrefix: Buffer = Buffer.alloc(0);
  private headerSha256: string | undefined;

  private constructor(dirPath: string, filePath: string) {
    this.dirPath = dirPath;
    this.filePath = filePath;
  }

  get dir(): string {
    return this.dirPath;
  }

  get bytesWritten(): number {
    return this.offset;
  }

  get framesWritten(): number {
    return this.seq;
  }

  /**
   * Derives the run-log directory from the serve process's `agent.logPath`
   * (`<logsDir>/<runId>_serve/agent.jsonl` -> `<logsDir>/<runId>`) and opens
   * `<logsDir>/<runId>/driver-events.jsonl` for appending. The directory is
   * created `0700` if missing (the supervisor may not have created `<runId>/`
   * because its own run id is `<runId>_serve`).
   */
  static open(serveLogPath: string): DriverFrameLog {
    const serveDir = path.dirname(serveLogPath);
    const logsDir = path.dirname(serveDir);
    const serveDirName = path.basename(serveDir);
    const runId = serveDirName.endsWith('_serve')
      ? serveDirName.slice(0, -'_serve'.length)
      : serveDirName;
    const dirPath = path.join(logsDir, runId);
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // Best effort on platforms without POSIX modes.
    }
    const filePath = path.join(dirPath, DRIVER_EVENTS_FILENAME);
    const log = new DriverFrameLog(dirPath, filePath);
    log.fd = fs.openSync(filePath, 'w', 0o600);
    try {
      log.fileIno = fs.fstatSync(log.fd, { bigint: true }).ino.toString();
    } catch {
      log.fileIno = undefined;
    }
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best effort on platforms without POSIX modes.
    }
    return log;
  }

  /**
   * Appends one normalized frame and returns the pointer to the JSON line.
   * The frame is wrapped with driver metadata (`seq`, `source`, `observedAt`)
   * so the file is self-describing; `rawPointer.byteLength` excludes the `\n`.
   */
  append(source: 'sse' | 'rest' | 'stdout', event: unknown): RawLogPointer {
    if (this.fd === null || this.closed) {
      throw new Error('DriverFrameLog is closed.');
    }
    this.seq += 1;
    const record =
      JSON.stringify({ seq: this.seq, source, observedAt: new Date().toISOString(), event }) + '\n';
    const buf = Buffer.from(record, 'utf8');
    const byteOffset = this.offset;
    const byteLength = buf.byteLength - 1; // exclude trailing LF
    fs.writeSync(this.fd, buf);
    this.offset += buf.byteLength;
    if (this.headerPrefix.byteLength < RAW_LOG_POINTER_HEADER_MAX_BYTES) {
      const remaining = RAW_LOG_POINTER_HEADER_MAX_BYTES - this.headerPrefix.byteLength;
      const take = buf.subarray(0, Math.min(remaining, buf.byteLength));
      if (take.byteLength > 0) {
        this.headerPrefix =
          this.headerPrefix.byteLength === 0
            ? Buffer.from(take)
            : Buffer.concat([this.headerPrefix, take]);
        this.headerSha256 = crypto.createHash('sha256').update(this.headerPrefix).digest('hex');
      }
    }
    return {
      filePath: this.filePath,
      byteOffset,
      byteLength,
      ...(this.fileIno !== undefined ? { fileIno: this.fileIno } : {}),
      fileSize: this.offset,
      headerByteLength: this.headerPrefix.byteLength,
      ...(this.headerSha256 !== undefined ? { headerSha256: this.headerSha256 } : {}),
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } finally {
        this.fd = null;
      }
    }
  }
}

/** Reads the exact bytes a `rawPointer` refers to (used by tests to round-trip frames). */
export function readDriverFrame(pointer: RawLogPointer): string {
  const fd = fs.openSync(pointer.filePath, 'r');
  try {
    const buf = Buffer.alloc(pointer.byteLength);
    let total = 0;
    while (total < pointer.byteLength) {
      const n = fs.readSync(fd, buf, total, pointer.byteLength - total, pointer.byteOffset + total);
      if (n <= 0) {
        break;
      }
      total += n;
    }
    return buf.subarray(0, total).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}
