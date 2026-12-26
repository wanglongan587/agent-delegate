import crypto from 'node:crypto';
import type { OversizedLineInfo, StdoutLineFrame } from '../../../ports/process-supervisor.js';
import type { ManagedExitResult, ManagedProcessHandle } from '../../../ports/process-supervisor.js';
import type { PooledSessionProcess } from '../core/index.js';
import { DEFAULT_CLAUDE_GRACE_MS } from './claude-config-injector.js';

interface ClaudeTurnSink {
  onStdoutLine(frame: StdoutLineFrame): void;
  onOversizedLine(info: OversizedLineInfo): void;
  onStderrChunk(chunk: Buffer): void;
  onProcessExit(exit: ManagedExitResult): void;
}

export class ClaudePersistentProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly handle: ManagedProcessHandle;
  readonly processRunId: string;
  readonly pid: number | null;

  nativeSessionId: string | null = null;
  exited = false;
  exitResult: ManagedExitResult | null = null;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private activeSink: ClaudeTurnSink | null = null;
  private readonly pendingLines: StdoutLineFrame[] = [];
  private readonly pendingStderr: Buffer[] = [];
  private readonly exitPromise: Promise<ManagedExitResult>;

  constructor(
    fingerprint: string,
    handle: ManagedProcessHandle,
    initialNativeSessionId: string | null,
  ) {
    this.fingerprint = fingerprint;
    this.handle = handle;
    this.processRunId = handle.runId;
    this.pid = handle.pid;
    this.nativeSessionId = initialNativeSessionId;
    this.exitPromise = handle.wait().then((exit) => {
      this.exited = true;
      this.exitResult = exit;
      const sink = this.activeSink;
      this.activeSink = null;
      sink?.onProcessExit(exit);
      return exit;
    });
    this.exitPromise.catch(() => {});
  }

  get logPath(): string {
    return this.handle.logPath;
  }

  get stderrPath(): string {
    return this.handle.stderrPath;
  }

  rotateLogs(nextRunId: string): void {
    this.handle.rotateLogs?.(nextRunId);
  }

  attachSink(sink: ClaudeTurnSink): void {
    this.activeSink = sink;
    while (this.pendingStderr.length > 0) {
      const chunk = this.pendingStderr.shift()!;
      this.activeSink?.onStderrChunk(chunk);
    }
    while (this.pendingLines.length > 0) {
      const frame = this.pendingLines.shift()!;
      this.activeSink?.onStdoutLine(frame);
    }
  }

  detachSink(): void {
    this.activeSink = null;
  }

  dispatchStdoutLine(frame: StdoutLineFrame): void {
    if (this.activeSink !== null) {
      this.activeSink.onStdoutLine(frame);
    } else if (this.pendingLines.length < 256) {
      this.pendingLines.push(frame);
    }
  }

  dispatchOversizedLine(info: OversizedLineInfo): void {
    this.activeSink?.onOversizedLine(info);
  }

  dispatchStderrChunk(chunk: Buffer): void {
    if (this.activeSink !== null) {
      this.activeSink.onStderrChunk(chunk);
    } else if (this.pendingStderr.length < 64) {
      this.pendingStderr.push(chunk);
    }
  }

  isAlive(): boolean {
    return !this.exited && !this.closing;
  }

  waitExit(): Promise<ManagedExitResult> {
    return this.exitPromise;
  }

  close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closing = true;
    this.activeSink = null;
    this.closePromise = (async () => {
      if (this.exited) {
        return;
      }
      await this.handle.closeStdin().catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exitedGracefully = await Promise.race([
        this.exitPromise.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 1500);
        }),
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (!exitedGracefully && !this.exited) {
        await this.handle.stop(DEFAULT_CLAUDE_GRACE_MS).catch(() => {});
        await this.exitPromise.catch(() => {});
      }
    })();
    return this.closePromise;
  }
}

export function interruptClaudeCli(handle: ManagedProcessHandle): Promise<void> {
  const requestId = `req_${crypto.randomUUID()}`;
  const frame = `${JSON.stringify({
    type: 'control_request',
    request_id: requestId,
    request: { subtype: 'interrupt' },
  })}\n`;
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 150);
    void handle.writeStdin(frame).then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}
