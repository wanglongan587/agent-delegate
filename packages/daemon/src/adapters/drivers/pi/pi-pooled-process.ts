import fs from 'node:fs';
import type { ManagedProcessHandle } from '../../../ports/process-supervisor.js';
import { SessionProcessPool, type PooledSessionProcess } from '../core/index.js';
import { type PiRpcState, validatePiRpcStateData } from './pi-rpc-approval.js';
import type { PiRpcProcess, PiRpcRecordSink, PiRpcResponse } from './pi-rpc-process.js';
import { classifyUiRequest } from './pi-rpc-protocol.js';
import type { PiRpcTimeouts } from './pi-rpc-turn.js';

export const PI_SLOT_GATE_CAP_MS = 10 * 60_000;

export function raceWithCap(p: Promise<void>, capMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, capMs);
    t.unref?.();
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      () => {
        clearTimeout(t);
        resolve();
      },
    );
  });
}

function raceBounded(p: Promise<unknown>, ms: number): Promise<'done' | 'timeout'> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), Math.max(0, ms));
    t.unref?.();
    p.then(
      () => {
        clearTimeout(t);
        resolve('done');
      },
      () => {
        clearTimeout(t);
        resolve('done');
      },
    );
  });
}

export function removeDirBestEffort(dirPath: string | null): void {
  if (dirPath === null) {
    return;
  }
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Best effort temp directory cleanup.
  }
}

export class PiPooledProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly slotKey: string;
  readonly sessionId: string;
  readonly handle: ManagedProcessHandle;
  readonly proc: PiRpcProcess;
  readonly processRunId: string;
  readonly pid: number | null;

  nativeSessionId: string | null = null;
  corrupted = false;

  private activeLogPath: string | null = null;
  private activeStderrPath: string | null = null;
  private stderrSink: ((chunk: Buffer) => void) | null = null;
  private readonly earlyStderr: Buffer[] = [];
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private readonly exitWaitMs: number;
  private readonly graceMs: number;
  private readonly cleanupAssets: () => void;
  private readonly onClosingStart: (slotKey: string, promise: Promise<void>) => void;

  private readonly idleSink: PiRpcRecordSink = {
    onMalformed: () => {
      this.corrupted = true;
    },
    onParseError: () => {
      this.corrupted = true;
    },
    onClosed: () => {},
    onRecord: (record) => {
      const type = record['type'];
      if (type === 'extension_ui_request') {
        const cls = classifyUiRequest(record);
        if (cls.kind !== 'notify') {
          if (cls.uiId !== null) {
            void this.proc.respondUi(cls.uiId, { cancelled: true });
          }
          this.corrupted = true;
        }
        return;
      }
      if (type === 'tool_execution_start' || type === 'tool_execution_end') {
        this.corrupted = true;
      }
    },
  };

  constructor(opts: {
    readonly fingerprint: string;
    readonly slotKey: string;
    readonly sessionId: string;
    readonly handle: ManagedProcessHandle;
    readonly proc: PiRpcProcess;
    readonly exitWaitMs: number;
    readonly graceMs: number;
    readonly cleanupAssets: () => void;
    readonly onClosingStart: (slotKey: string, promise: Promise<void>) => void;
  }) {
    this.fingerprint = opts.fingerprint;
    this.slotKey = opts.slotKey;
    this.sessionId = opts.sessionId;
    this.handle = opts.handle;
    this.proc = opts.proc;
    this.processRunId = opts.handle.runId;
    this.pid = opts.handle.pid;
    this.exitWaitMs = opts.exitWaitMs;
    this.graceMs = opts.graceMs;
    this.cleanupAssets = opts.cleanupAssets;
    this.onClosingStart = opts.onClosingStart;
  }

  get logPath(): string {
    return this.activeLogPath ?? this.handle.logPath;
  }

  get stderrPath(): string {
    return this.activeStderrPath ?? this.handle.stderrPath;
  }

  rotateLogs(nextRunId: string): { readonly logPath: string; readonly stderrPath: string } {
    const rotated = this.handle.rotateLogs?.(nextRunId);
    if (rotated !== undefined) {
      this.activeLogPath = rotated.logPath;
      this.activeStderrPath = rotated.stderrPath;
      return rotated;
    }
    return { logPath: this.logPath, stderrPath: this.stderrPath };
  }

  setStderrSink(sink: ((chunk: Buffer) => void) | null): void {
    this.stderrSink = sink;
    if (sink !== null && this.earlyStderr.length > 0) {
      while (this.earlyStderr.length > 0) {
        sink(this.earlyStderr.shift()!);
      }
    }
  }

  dispatchStderr(chunk: Buffer): void {
    if (this.stderrSink !== null) {
      this.stderrSink(chunk);
    } else if (this.earlyStderr.length < 64) {
      this.earlyStderr.push(chunk);
    }
  }

  parkIdle(): void {
    this.stderrSink = null;
    this.proc.setSink(this.idleSink);
  }

  isAlive(): boolean {
    return !this.closing && !this.corrupted && !this.proc.closed;
  }

  close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closing = true;
    this.stderrSink = null;
    if (this.proc.currentSink === this.idleSink) {
      this.proc.setSink(null);
    }
    const p = (async () => {
      try {
        if (!this.proc.closed) {
          await this.proc.closeStdin();
          await raceBounded(this.proc.waitForClose(), this.exitWaitMs);
          if (!this.proc.closed) {
            await this.handle.stop(this.graceMs).catch(() => {});
            await raceBounded(this.proc.waitForClose(), this.graceMs + 2_000);
          }
        }
        await this.handle.wait().catch(() => {});
      } finally {
        this.cleanupAssets();
      }
    })();
    this.closePromise = p;
    this.onClosingStart(this.slotKey, p);
    return p;
  }
}

export class PiPoolSlotTracker {
  readonly pool: SessionProcessPool<PiPooledProcess>;
  private readonly sessionSlotKeys = new Map<string, Set<string>>();
  private readonly closingBySlot = new Map<string, Promise<void>>();

  constructor(idleTtlMs?: number) {
    this.pool = new SessionProcessPool<PiPooledProcess>(
      idleTtlMs !== undefined ? { idleTtlMs } : undefined,
    );
  }

  trackSessionSlotKey(sessionId: string, slotKey: string): void {
    let keys = this.sessionSlotKeys.get(sessionId);
    if (keys === undefined) {
      keys = new Set();
      this.sessionSlotKeys.set(sessionId, keys);
    }
    keys.add(slotKey);
  }

  async evictOtherSessionSlots(sessionId: string, activeSlotKey: string): Promise<void> {
    const keys = this.sessionSlotKeys.get(sessionId);
    if (keys === undefined) {
      return;
    }
    for (const key of [...keys]) {
      if (key !== activeSlotKey) {
        keys.delete(key);
        await this.pool.evict(key);
      }
    }
    if (keys.size === 0) {
      this.sessionSlotKeys.delete(sessionId);
    }
  }

  async evictSessionSlots(sessionId: string): Promise<void> {
    const keys = this.sessionSlotKeys.get(sessionId);
    if (keys === undefined) {
      return;
    }
    this.sessionSlotKeys.delete(sessionId);
    for (const key of [...keys]) {
      await this.pool.evict(key);
    }
  }

  registerSlotClosing(slotKey: string, promise: Promise<void>): void {
    this.closingBySlot.set(slotKey, promise);
    void promise.finally(() => {
      if (this.closingBySlot.get(slotKey) === promise) {
        this.closingBySlot.delete(slotKey);
      }
    });
  }

  getPendingSlotClose(slotKey: string): Promise<void> | undefined {
    return this.closingBySlot.get(slotKey);
  }

  async releaseTurnProcess(
    slotKey: string,
    pooled: PiPooledProcess,
    usePool: boolean,
    keepWarm: boolean,
  ): Promise<void> {
    if (usePool) {
      await this.pool.release(slotKey, pooled, keepWarm);
      return;
    }
    await pooled.close();
  }

  async disposeAll(): Promise<void> {
    await this.pool.disposeAll();
    await Promise.allSettled([...this.closingBySlot.values()]);
  }
}

export async function checkPiPooledProcessHealth(params: {
  readonly pooled: PiPooledProcess;
  readonly plannedSessionPath: string;
  readonly resumeId: string | undefined;
  readonly rpcTimeouts: PiRpcTimeouts;
}): Promise<{ readonly ok: true; readonly state: PiRpcState } | { readonly ok: false }> {
  const { pooled, plannedSessionPath, resumeId, rpcTimeouts } = params;
  const proc = pooled.proc;
  if (pooled.corrupted || proc.closed || !proc.readySeen || proc.pendingCount > 0) {
    return { ok: false };
  }
  const parseErrorsBefore = proc.stats.parseErrors;
  const malformedBefore = proc.stats.malformedLines;
  const healthTimeoutMs = Math.min(rpcTimeouts.commandMs, rpcTimeouts.handshakeMs);

  const rawRes = await new Promise<PiRpcResponse | 'timeout' | Error>((resolve) => {
    let settled = false;
    const timer = setTimeout(
      () => {
        if (!settled) {
          settled = true;
          resolve('timeout');
        }
      },
      Math.max(1, healthTimeoutMs),
    );
    timer.unref?.();
    try {
      proc.sendCommand('get_state', {}, healthTimeoutMs).then(
        (res) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(res);
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(err instanceof Error ? err : new Error(String(err)));
          }
        },
      );
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });

  if (
    rawRes === 'timeout' ||
    rawRes instanceof Error ||
    !rawRes.success ||
    rawRes.data === undefined ||
    pooled.corrupted ||
    proc.closed ||
    proc.stats.parseErrors !== parseErrorsBefore ||
    proc.stats.malformedLines !== malformedBefore
  ) {
    return { ok: false };
  }
  const validated = validatePiRpcStateData(rawRes.data, plannedSessionPath, {
    requireIdle: true,
    ...(resumeId !== undefined ? { expectedNativeSessionId: resumeId } : {}),
  });
  if (!validated.ok) {
    return { ok: false };
  }
  return { ok: true, state: validated.state };
}
