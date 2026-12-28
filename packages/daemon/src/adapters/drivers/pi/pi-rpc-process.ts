import crypto from 'node:crypto';
import type { OversizedLineInfo, StdoutLineFrame } from '../../../ports/process-supervisor.js';
import { parseJsonlFrame } from '../_shared/driver-utils.js';
import { isAllowedPiRpcCommand, PI_READY_MESSAGE } from './pi-rpc-protocol.js';

export interface PiRpcExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut?: boolean;
  readonly stopRequested?: boolean;
  readonly logPath?: string;
  readonly stderrPath?: string;
  /** Set when the transport was declared closed because a stdin write failed (EPIPE etc.). */
  readonly reason?: 'exit' | 'write_failed';
}

/** Minimal process surface (the supervisor's `ManagedProcessHandle` satisfies it via an adapter). */
export interface PiRpcTransport {
  readonly processRunId: string;
  readonly pid: number | null;
  readonly logPath: string;
  readonly stderrPath: string;
  writeLine(line: string): Promise<void>;
  closeStdin(): Promise<void>;
  stop(graceMs: number): Promise<void>;
  wait(): Promise<PiRpcExit>;
}

export class PiRpcCommandTimeoutError extends Error {
  readonly command: string;
  constructor(command: string, timeoutMs: number) {
    super(`Pi RPC command "${command}" received no response within ${timeoutMs}ms.`);
    this.name = 'PiRpcCommandTimeoutError';
    this.command = command;
  }
}

export class PiRpcClosedError extends Error {
  constructor(message = 'Pi RPC transport closed.') {
    super(message);
    this.name = 'PiRpcClosedError';
  }
}

export interface PiRpcResponse {
  readonly id: string;
  readonly command: string;
  readonly success: boolean;
  readonly error?: string;
  readonly data?: Record<string, unknown>;
}

export type PiUiResponsePayload = { readonly confirmed: true } | { readonly cancelled: true };
type PiUiWriteResult = 'written' | 'duplicate' | 'closed' | 'failed';

/** Receiver of every non-response record (one per active turn). */
export interface PiRpcRecordSink {
  onRecord(record: Record<string, unknown>, frame: StdoutLineFrame): void;
  onMalformed(frame: StdoutLineFrame): void;
  onParseError(record: Record<string, unknown>): void;
  onClosed(exit: PiRpcExit): void;
}

interface PiRpcProcessStats {
  duplicateResponses: number;
  unknownResponses: number;
  oversizedLines: number;
  malformedLines: number;
  parseErrors: number;
  records: number;
}

interface PendingCommand {
  readonly type: string;
  resolve(res: PiRpcResponse): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout | null;
}

/**
 * Process-level JSONL RPC client for `pi --mode rpc`: LF framing arrives pre-split from the
 * supervisor; this class correlates command responses by id (out of order, duplicates accepted
 * once), serializes stdin writes, guarantees at most one `extension_ui_response` per UI id, and
 * reports transport closure (exit, EPIPE). It NEVER awaits anything inside the stdout callback.
 */
export class PiRpcProcess {
  readonly stats: PiRpcProcessStats = {
    duplicateResponses: 0,
    unknownResponses: 0,
    oversizedLines: 0,
    malformedLines: 0,
    parseErrors: 0,
    records: 0,
  };

  private transport: PiRpcTransport | null = null;
  private transportResolve!: (t: PiRpcTransport | null) => void;
  private readonly transportReady: Promise<PiRpcTransport | null>;
  private sink: PiRpcRecordSink | null = null;
  private closedFlag = false;
  private exitInfo: PiRpcExit | null = null;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly answered = new Set<string>();
  private readonly respondedUi = new Set<string>();
  private writeChain: Promise<void> = Promise.resolve();
  private seq = 0;
  private readySeenFlag = false;
  private readonly readyWaiters: Array<() => void> = [];
  private readonly closeWaiters: Array<() => void> = [];
  readonly sentCommandTypes: string[] = [];

  constructor() {
    this.transportReady = new Promise<PiRpcTransport | null>((resolve) => {
      this.transportResolve = resolve;
    });
    this.transportReady.catch(() => {});
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  get exit(): PiRpcExit | null {
    return this.exitInfo;
  }

  get readySeen(): boolean {
    return this.readySeenFlag;
  }

  get transportHandle(): PiRpcTransport | null {
    return this.transport;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get currentSink(): PiRpcRecordSink | null {
    return this.sink;
  }

  setSink(sink: PiRpcRecordSink | null): void {
    this.sink = sink;
  }

  /** Binds the spawned process. Safe to call once; frames may have arrived before this. */
  attach(transport: PiRpcTransport): void {
    if (this.transport !== null) {
      return;
    }
    this.transport = transport;
    this.transportResolve(transport);
    void transport
      .wait()
      .then((exit) => this.handleClosed({ ...exit, reason: exit.reason ?? 'exit' }))
      .catch(() => this.handleClosed({ exitCode: null, signal: null, reason: 'exit' }));
  }

  /** Declares the process closed without ever attaching (spawn failure). */
  abandon(): void {
    this.handleClosed({ exitCode: null, signal: null, reason: 'exit' });
  }

  waitForReady(): Promise<void> {
    if (this.readySeenFlag) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.readyWaiters.push(resolve);
    });
  }

  waitForClose(): Promise<void> {
    if (this.closedFlag) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.closeWaiters.push(resolve);
    });
  }

  // ------------------------------------------------------------------ inbound (O(1), sync)

  ingestOversized(_info?: OversizedLineInfo): void {
    this.stats.oversizedLines += 1;
  }

  ingestFrame(frame: StdoutLineFrame): void {
    const parsed = parseJsonlFrame(frame);
    if (!parsed.ok) {
      // Blank lines are tolerated; anything else is a malformed record.
      if (frame.line.trim().length === 0) {
        return;
      }
      this.stats.malformedLines += 1;
      this.sink?.onMalformed(frame);
      return;
    }
    this.stats.records += 1;
    this.ingestRecord(parsed.value, frame);
  }

  /** Unit-test / replay seam: feeds an already parsed record. */
  ingestRecord(record: Record<string, unknown>, frame: StdoutLineFrame): void {
    const type = record['type'];
    if (type === 'response') {
      this.handleResponse(record);
      return;
    }
    if (
      type === 'extension_ui_request' &&
      record['method'] === 'notify' &&
      record['message'] === PI_READY_MESSAGE &&
      !this.readySeenFlag
    ) {
      this.readySeenFlag = true;
      for (const w of this.readyWaiters.splice(0)) {
        w();
      }
    }
    this.sink?.onRecord(record, frame);
  }

  private handleResponse(record: Record<string, unknown>): void {
    const id = record['id'];
    if (typeof id !== 'string' || id.length === 0) {
      if (record['command'] === 'parse') {
        this.stats.parseErrors += 1;
        this.sink?.onParseError(record);
        return;
      }
      this.stats.unknownResponses += 1;
      return;
    }
    const waiter = this.pending.get(id);
    if (waiter === undefined) {
      if (this.answered.has(id)) {
        this.stats.duplicateResponses += 1;
      } else {
        this.stats.unknownResponses += 1;
      }
      return;
    }
    this.pending.delete(id);
    this.answered.add(id);
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer);
    }
    const data = record['data'];
    waiter.resolve({
      id,
      command: typeof record['command'] === 'string' ? record['command'] : waiter.type,
      success: record['success'] === true,
      ...(typeof record['error'] === 'string' ? { error: record['error'] } : {}),
      ...(typeof data === 'object' && data !== null && !Array.isArray(data)
        ? { data: data as Record<string, unknown> }
        : {}),
    });
  }

  // ------------------------------------------------------------------ outbound

  /** Serialized stdin write. Failure closes the transport (EPIPE ⇒ treated as transport closed). */
  private writeLine(line: string): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (this.closedFlag) {
        return false;
      }
      const t = await this.transportReady;
      if (this.closedFlag || t === null) {
        return false;
      }
      try {
        await t.writeLine(line);
        return true;
      } catch {
        this.handleClosed({ exitCode: null, signal: null, reason: 'write_failed' });
        return false;
      }
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Sends one of the whitelisted commands and resolves with the id-correlated response.
   * Throws synchronously for any non-whitelisted command type.
   */
  sendCommand(
    type: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<PiRpcResponse> {
    if (!isAllowedPiRpcCommand(type)) {
      throw new Error(`Pi RPC command "${type}" is not allowed.`);
    }
    if (this.closedFlag) {
      return Promise.reject(new PiRpcClosedError());
    }
    this.seq += 1;
    const id = `ad-${String(this.seq)}-${crypto.randomBytes(3).toString('hex')}`;
    const result = new Promise<PiRpcResponse>((resolve, reject) => {
      const entry: PendingCommand = { type, resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        if (this.pending.get(id) === entry) {
          this.pending.delete(id);
          this.answered.add(id);
          reject(new PiRpcCommandTimeoutError(type, timeoutMs));
        }
      }, timeoutMs);
      entry.timer.unref?.();
      this.pending.set(id, entry);
    });
    result.catch(() => {});
    this.sentCommandTypes.push(type);
    void this.writeLine(JSON.stringify({ id, type, ...payload })).then((ok) => {
      if (!ok) {
        const entry = this.pending.get(id);
        if (entry !== undefined) {
          this.pending.delete(id);
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
          }
          entry.reject(
            new PiRpcClosedError('Pi RPC transport closed before the command could be written.'),
          );
        }
      }
    });
    return result;
  }

  /** `extension_ui_response`: at most once per UI id for the lifetime of this process. */
  async respondUi(id: string, payload: PiUiResponsePayload): Promise<PiUiWriteResult> {
    if (this.closedFlag) {
      return 'closed';
    }
    if (this.respondedUi.has(id)) {
      return 'duplicate';
    }
    this.respondedUi.add(id);
    this.sentCommandTypes.push('extension_ui_response');
    const ok = await this.writeLine(
      JSON.stringify({ type: 'extension_ui_response', id, ...payload }),
    );
    return ok ? 'written' : this.closedFlag ? 'closed' : 'failed';
  }

  hasResponded(id: string): boolean {
    return this.respondedUi.has(id);
  }

  async closeStdin(): Promise<void> {
    const t = this.transport;
    if (t === null) {
      return;
    }
    try {
      await t.closeStdin();
    } catch {
      // Process may already be gone.
    }
  }

  // ------------------------------------------------------------------ closure

  private handleClosed(exit: PiRpcExit): void {
    if (this.closedFlag) {
      return;
    }
    this.closedFlag = true;
    this.exitInfo = exit;
    this.transportResolve(null);
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      entry.reject(new PiRpcClosedError());
    }
    for (const w of this.readyWaiters.splice(0)) {
      // Ready will never come; waiters re-check `closed`.
      w();
    }
    const sink = this.sink;
    try {
      sink?.onClosed(exit);
    } finally {
      for (const w of this.closeWaiters.splice(0)) {
        w();
      }
    }
  }
}
