import fs from 'node:fs';
import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import type {
  SessionOverlayFullPort as SessionOverlay,
  WorkspaceBaselinePort as WorkspaceBaseline,
} from '../../../ports/session-overlay.js';
import type { ManagedExitResult } from '../../../ports/process-supervisor.js';
import { classifyTurnFailure } from '../../../domain/runs/session-and-failure-policy.js';
import { AsyncEventQueue, createCanonicalEvent } from '../core/event-stream.js';
import type { PooledSessionProcess } from '../core/session-process-pool.js';
import type { DriverTurnRequest, DriverTurnResult, DriverTurnUsage } from '../core/types.js';
import {
  describeOpenCodeBinaryMissing,
  isOpenCodeBinaryMissing,
} from './opencode-config-injector.js';
import { OpenCodeServeClient, OpenCodeServeError } from './opencode-serve-client.js';
import type { OpenCodeTerminal } from './opencode-sse-mapper.js';

export const OPENCODE_STOP_GRACE_MS = 2000;
export const OPENCODE_STDERR_TAIL_BYTES = 8192;

class OpenCodeFallbackSignalError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'FallbackSignalError';
  }
}

export class OpenCodeAbortedError extends Error {
  constructor(message = 'Turn aborted') {
    super(message);
    this.name = 'AbortedError';
  }
}

export function nowOpenCodeIso(): string {
  return new Date().toISOString();
}

export class OpenCodePersistentProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly client: OpenCodeServeClient;
  nativeSessionId: string;

  constructor(fingerprint: string, client: OpenCodeServeClient, nativeSessionId: string) {
    this.fingerprint = fingerprint;
    this.client = client;
    this.nativeSessionId = nativeSessionId;
  }

  get processRunId(): string {
    return this.client.runId;
  }

  get pid(): number | null {
    return this.client.pid;
  }

  get logPath(): string | null {
    return this.client.logPath;
  }

  get stderrPath(): string | null {
    return this.client.stderrPath;
  }

  isAlive(): boolean {
    return this.client.isAlive;
  }

  async close(): Promise<void> {
    this.client.clearTurnHandlers();
    await this.client.dispose();
  }
}

export interface OpenCodeTurnRuntime {
  readonly req: DriverTurnRequest;
  readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
  readonly abortCtl: AbortController;
  readonly startedAt: number;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly baseModel: string | undefined;
  readonly variant: string | undefined;
  steerImpl: ((prompt: string) => Promise<void>) | null;
  isRunFallback: boolean;
  turnFinished: boolean;
  nativeSessionId: string | null;
  text: string;
  usage: DriverTurnUsage | undefined;
  stopReason: string | undefined;
  processRunId: string | null;
  logPath: string | null;
  stderrPath: string | null;
  exitCode: number | null;
  stderrTail: string;
  timedOut: boolean;
  abortRequested: boolean;
  userAborted: boolean;
  cancelTimeout?: () => void;
}

export type OpenCodeTerminalOutcome =
  | { readonly kind: 'terminal'; readonly terminal: OpenCodeTerminal }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'process_exited'; readonly exit: ManagedExitResult | null }
  | { readonly kind: 'sse_closed' };

export function classifyOpenCodeStartupError(
  err: unknown,
  stderrTail: string,
  binary: string,
): Error {
  if (isOpenCodeBinaryMissing(err, null, stderrTail)) {
    return new Error(describeOpenCodeBinaryMissing(binary), { cause: err });
  }
  if (
    err instanceof OpenCodeServeError &&
    (err.code === 'READY_TIMEOUT' || err.code === 'PROCESS_EXITED')
  ) {
    return new OpenCodeFallbackSignalError(err.message, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

export function isOpenCodeFallbackEligible(err: unknown): boolean {
  if (err instanceof OpenCodeFallbackSignalError) {
    return true;
  }
  if (err instanceof OpenCodeServeError) {
    return err.code === 'READY_TIMEOUT' || err.code === 'PROCESS_EXITED';
  }
  return false;
}

export function finishOpenCodeFromTerminal(
  rt: OpenCodeTurnRuntime,
  mounter: SessionOverlay,
  terminal: OpenCodeTerminal,
  baseline: WorkspaceBaseline | null,
): Promise<DriverTurnResult> {
  if (terminal.kind === 'idle') {
    return finishOpenCodeCompleted(rt, mounter, baseline);
  }
  if (terminal.kind === 'aborted') {
    if (rt.timedOut && !rt.userAborted) {
      return Promise.resolve(finishOpenCodeTimedOut(rt));
    }
    rt.abortRequested = true;
    return Promise.resolve(finishOpenCodeAborted(rt));
  }
  const reason = classifyTurnFailure({
    aborted: false,
    timedOut: false,
    errorCode: terminal.errorName,
    httpStatus: terminal.statusCode,
    message: terminal.message,
    stderr: rt.stderrTail,
    exitCode: rt.exitCode,
  });
  rt.stopReason = 'error';
  return Promise.resolve(finishOpenCodeFailed(rt, reason, terminal.message));
}

export async function finishOpenCodeCompleted(
  rt: OpenCodeTurnRuntime,
  mounter: SessionOverlay,
  baseline: WorkspaceBaseline | null,
): Promise<DriverTurnResult> {
  let allowPathsVerified = false;
  let verifiedChangedPaths: readonly string[] | undefined;
  if (rt.req.workspaceBound !== false && rt.req.cwd && baseline !== null) {
    const allowWholeWorkspace =
      rt.req.allowWholeWorkspace !== undefined
        ? rt.req.allowWholeWorkspace === true &&
          rt.req.readOnly !== true &&
          rt.req.disableAllTools !== true
        : (rt.req.allowPaths ?? []).length === 0 &&
          rt.req.readOnly !== true &&
          rt.req.disableAllTools !== true;
    const verification = await mounter.verifyAllowPaths(
      rt.req.cwd,
      baseline,
      rt.req.allowPaths ?? [],
      {
        readOnly: rt.req.readOnly === true || rt.req.disableAllTools === true,
        allowWholeWorkspace,
        requireGitRepo: false,
        ...(rt.req.skipNestedGitScan !== undefined
          ? { skipNestedGitScan: rt.req.skipNestedGitScan }
          : {}),
      },
    );
    if (!verification.ok) {
      rt.stopReason = 'error';
      return finishOpenCodeFailed(
        rt,
        'error',
        `Out-of-scope workspace changes detected: ${verification.outOfScopePaths.join(', ')}`,
        verification.outOfScopePaths,
      );
    }
    allowPathsVerified = true;
    verifiedChangedPaths = verification.changedPaths;
  }
  rt.queue.push(
    createCanonicalEvent({
      type: 'turn_completed',
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      timestamp: nowOpenCodeIso(),
      nativeSessionId: rt.nativeSessionId ?? '',
      ...(rt.stopReason !== undefined ? { stopReason: rt.stopReason } : {}),
      durationMs: Date.now() - rt.startedAt,
    }),
  );
  const result: DriverTurnResult = {
    runId: rt.req.runId,
    sessionId: rt.req.sessionId,
    adapterId: 'opencode',
    status: 'completed',
    nativeSessionId: rt.nativeSessionId,
    processRunId: rt.processRunId,
    logPath: rt.logPath,
    stderrPath: rt.stderrPath,
    text: rt.text,
    ...(rt.stopReason !== undefined ? { stopReason: rt.stopReason } : {}),
    durationMs: Date.now() - rt.startedAt,
    exitCode: rt.exitCode,
    ...(rt.usage !== undefined ? { usage: rt.usage } : {}),
    ...(allowPathsVerified ? { allowPathsVerified: true, verifiedChangedPaths } : {}),
  };
  rt.queue.complete();
  return result;
}

export function finishOpenCodeFailed(
  rt: OpenCodeTurnRuntime,
  reason: 'rate_limited' | 'aborted' | 'error',
  message: string,
  outOfScopePaths?: readonly string[],
  status: DriverTurnResult['status'] = reason === 'aborted' ? 'aborted' : 'failed',
): DriverTurnResult {
  rt.queue.push(
    createCanonicalEvent({
      type: 'turn_failed',
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      timestamp: nowOpenCodeIso(),
      ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
      reason,
      message,
      ...(rt.exitCode !== null ? { exitCode: rt.exitCode } : {}),
    }),
  );
  const result: DriverTurnResult = {
    runId: rt.req.runId,
    sessionId: rt.req.sessionId,
    adapterId: 'opencode',
    status,
    nativeSessionId: rt.nativeSessionId,
    processRunId: rt.processRunId,
    logPath: rt.logPath,
    stderrPath: rt.stderrPath,
    text: rt.text,
    ...(rt.stopReason !== undefined ? { stopReason: rt.stopReason } : {}),
    durationMs: Date.now() - rt.startedAt,
    exitCode: rt.exitCode,
    failureReason: reason,
    errorMessage: message,
    ...(rt.usage !== undefined ? { usage: rt.usage } : {}),
    ...(outOfScopePaths !== undefined && outOfScopePaths.length > 0 ? { outOfScopePaths } : {}),
  };
  rt.queue.complete();
  return result;
}

export function finishOpenCodeTimedOut(rt: OpenCodeTurnRuntime): DriverTurnResult {
  rt.exitCode = null;
  rt.stopReason = 'timeout';
  return finishOpenCodeFailed(
    rt,
    'error',
    `Turn timed out after ${rt.req.timeoutMs}ms`,
    undefined,
    'timed_out',
  );
}

export function finishOpenCodeAborted(rt: OpenCodeTurnRuntime): DriverTurnResult {
  rt.exitCode = null;
  rt.stopReason = 'aborted';
  return finishOpenCodeFailed(rt, 'aborted', 'Turn aborted');
}

export function finishOpenCodeError(
  rt: OpenCodeTurnRuntime,
  err: unknown,
  binary: string,
): DriverTurnResult {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const binaryMissing = isOpenCodeBinaryMissing(err, rt.exitCode, rt.stderrTail);
  const message = binaryMissing ? describeOpenCodeBinaryMissing(binary) : rawMessage;
  if (binaryMissing) {
    rt.exitCode = null;
  }
  const reason = classifyTurnFailure({
    aborted: false,
    timedOut: false,
    errorCode: err instanceof OpenCodeServeError ? err.code : null,
    message,
    stderr: rt.stderrTail,
    exitCode: rt.exitCode,
  });
  rt.stopReason = 'error';
  return finishOpenCodeFailed(rt, reason, message);
}

export function usageFromOpenCodeEvent(
  ev: Extract<CanonicalAgentEvent, { type: 'usage_updated' }>,
): DriverTurnUsage {
  return {
    inputTokens: ev.inputTokens,
    outputTokens: ev.outputTokens,
    ...(ev.cachedInputTokens !== undefined ? { cachedInputTokens: ev.cachedInputTokens } : {}),
    ...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}),
    ...(ev.costUsd !== undefined ? { costUsd: ev.costUsd } : {}),
  };
}

export function abortSignalPromise(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

export function readOpenCodeStderrTail(stderrPath: string, streamedTail: string): string {
  try {
    const stat = fs.statSync(stderrPath);
    if (stat.size === 0) {
      return '';
    }
    const fd = fs.openSync(stderrPath, 'r');
    try {
      const len = Math.min(stat.size, OPENCODE_STDERR_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, stat.size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return streamedTail;
  }
}
