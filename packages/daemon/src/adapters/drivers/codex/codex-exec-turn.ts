import type { CanonicalAgentEvent, ReasoningEffort } from '@agent-delegate/contracts';
import {
  classifyTurnFailure,
  sanitizeNativeSessionId,
} from '../../../domain/runs/session-and-failure-policy.js';
import type {
  SessionOverlayFullPort as SessionOverlay,
  WorkspaceBaselinePort as WorkspaceBaseline,
} from '../../../ports/session-overlay.js';
import type { ProcessSupervisorPort as ProcessSupervisor } from '../../../ports/process-supervisor.js';
import { type AsyncEventQueue, createCanonicalEvent } from '../core/event-stream.js';
import type { DriverTurnRequest, DriverTurnResult, DriverTurnUsage } from '../core/types.js';
import type { CodexAppServerClient } from './codex-app-server-client.js';
import {
  buildCodexExecArgs,
  CODEX_STDERR_TAIL_BYTES,
  CODEX_STOP_GRACE_MS,
  describeCodexBinaryMissing,
  detectCodexExecStderrPolicyRejection,
  isCodexBinaryMissing,
  readCodexStderrTail,
} from './codex-config-injector.js';
import { createCodexExecState, parseCodexExecLine } from './codex-exec-parser.js';
import type { CodexTurnTerminal } from './codex-notification-mapper.js';
import { JsonRpcRequestError } from './jsonrpc-lines.js';

export interface CodexTurnRuntime {
  readonly req: DriverTurnRequest;
  readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
  readonly abortCtl: AbortController;
  readonly startedAt: number;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly reasoningEffort: ReasoningEffort | undefined;
  activeClient: CodexAppServerClient | null;
  activeThreadId: string | null;
  activeTurnId: string | null;
  isExecFallback: boolean;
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
  interruptSent: boolean;
}

export function nowIso(): string {
  return new Date().toISOString();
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

export function usageFromCodexEvent(
  ev: Extract<CanonicalAgentEvent, { type: 'usage_updated' }>,
): DriverTurnUsage {
  return {
    inputTokens: ev.inputTokens,
    outputTokens: ev.outputTokens,
    ...(ev.cachedInputTokens !== undefined ? { cachedInputTokens: ev.cachedInputTokens } : {}),
    ...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}),
  };
}

export function finishCodexFailed(
  rt: CodexTurnRuntime,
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
      timestamp: nowIso(),
      ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
      reason,
      message,
      ...(rt.exitCode !== null ? { exitCode: rt.exitCode } : {}),
    }),
  );
  const result: DriverTurnResult = {
    runId: rt.req.runId,
    sessionId: rt.req.sessionId,
    adapterId: 'codex',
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

export function finishCodexTimedOut(rt: CodexTurnRuntime): DriverTurnResult {
  rt.exitCode = null;
  rt.stopReason = 'timeout';
  const message = `Turn timed out after ${rt.req.timeoutMs}ms`;
  return finishCodexFailed(rt, 'error', message, undefined, 'timed_out');
}

export function finishCodexAborted(
  rt: CodexTurnRuntime,
  settled: CodexTurnTerminal | null,
): DriverTurnResult {
  rt.exitCode = null;
  rt.stopReason = settled?.status === 'interrupted' ? 'interrupted' : 'aborted';
  return finishCodexFailed(rt, 'aborted', 'Turn aborted');
}

export function finishCodexError(
  rt: CodexTurnRuntime,
  err: unknown,
  binary: string,
): DriverTurnResult {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const binaryMissing = isCodexBinaryMissing(err, rt.exitCode, rt.stderrTail);
  const message = binaryMissing ? describeCodexBinaryMissing(binary) : rawMessage;
  if (binaryMissing) {
    rt.exitCode = null;
  }
  const reason = classifyTurnFailure({
    aborted: false,
    timedOut: false,
    errorCode: err instanceof JsonRpcRequestError ? err.code : null,
    message,
    stderr: rt.stderrTail,
    exitCode: rt.exitCode,
  });
  rt.stopReason = 'error';
  return finishCodexFailed(rt, reason, message);
}

export async function finishCodexCompleted(
  rt: CodexTurnRuntime,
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
      return finishCodexFailed(
        rt,
        'error',
        `Out-of-scope workspace changes detected: ${verification.outOfScopePaths.join(', ')}`,
        verification.outOfScopePaths,
      );
    }
    allowPathsVerified = true;
    verifiedChangedPaths = verification.changedPaths;
  }
  rt.stopReason = 'completed';
  rt.queue.push(
    createCanonicalEvent({
      type: 'turn_completed',
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      timestamp: nowIso(),
      nativeSessionId: rt.nativeSessionId ?? '',
      stopReason: rt.stopReason,
      durationMs: Date.now() - rt.startedAt,
    }),
  );
  const result: DriverTurnResult = {
    runId: rt.req.runId,
    sessionId: rt.req.sessionId,
    adapterId: 'codex',
    status: 'completed',
    nativeSessionId: rt.nativeSessionId,
    processRunId: rt.processRunId,
    logPath: rt.logPath,
    stderrPath: rt.stderrPath,
    text: rt.text,
    stopReason: rt.stopReason,
    durationMs: Date.now() - rt.startedAt,
    exitCode: rt.exitCode,
    ...(rt.usage !== undefined ? { usage: rt.usage } : {}),
    ...(allowPathsVerified ? { allowPathsVerified: true, verifiedChangedPaths } : {}),
  };
  rt.queue.complete();
  return result;
}

export function finishCodexFromTerminal(
  rt: CodexTurnRuntime,
  mounter: SessionOverlay,
  terminal: CodexTurnTerminal,
  baseline: WorkspaceBaseline | null,
): Promise<DriverTurnResult> {
  if (terminal.status === 'completed') {
    return finishCodexCompleted(rt, mounter, baseline);
  }
  if (terminal.status === 'interrupted') {
    if (rt.timedOut && !rt.userAborted) {
      return Promise.resolve(finishCodexTimedOut(rt));
    }
    return Promise.resolve(finishCodexAborted(rt, terminal));
  }
  const reason = classifyTurnFailure({
    aborted: false,
    timedOut: false,
    errorCode: terminal.errorCode,
    message: terminal.errorMessage,
    stderr: rt.stderrTail,
    exitCode: rt.exitCode,
  });
  const message = terminal.errorMessage ?? 'codex app-server reported a failed turn';
  rt.stopReason = 'failed';
  return Promise.resolve(finishCodexFailed(rt, reason, message));
}

export async function runCodexExecFallback(input: {
  readonly rt: CodexTurnRuntime;
  readonly supervisor: ProcessSupervisor;
  readonly mounter: SessionOverlay;
  readonly binary: string;
  readonly resumeId: string | undefined;
  readonly model: string | undefined;
  readonly baseline: WorkspaceBaseline | null;
}): Promise<DriverTurnResult> {
  const { rt, supervisor, mounter, binary, resumeId, model, baseline } = input;
  rt.isExecFallback = true;
  rt.activeClient = null;
  rt.activeThreadId = null;
  rt.activeTurnId = null;
  const queue = rt.queue;
  let state = createCodexExecState();

  const handle = await supervisor.spawnManaged({
    runId: rt.req.runId,
    command: binary,
    args: buildCodexExecArgs(resumeId, model, rt.req.cwd, rt.reasoningEffort, {
      trustMode: rt.req.trustMode,
      readOnly: rt.req.readOnly,
      disableAllTools: rt.req.disableAllTools,
      workspaceBound: rt.req.workspaceBound,
      ...(rt.req.images !== undefined && rt.req.images.length > 0
        ? { imagePaths: rt.req.images.map((img) => img.filePath) }
        : {}),
    }),
    cwd: rt.cwd,
    env: rt.env,
    graceMs: CODEX_STOP_GRACE_MS,
    onStdoutLine: (frame) => {
      const parsed = parseCodexExecLine(frame.line, state, frame, {
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
      });
      state = parsed.state;
      if (state.nativeSessionId !== null && rt.nativeSessionId === null) {
        rt.nativeSessionId = sanitizeNativeSessionId(state.nativeSessionId);
        queue.push(
          createCanonicalEvent({
            type: 'turn_started',
            adapterId: 'codex',
            ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
            runId: rt.req.runId,
            sessionId: rt.req.sessionId,
            timestamp: nowIso(),
          }),
        );
      }
      if (parsed.kind === 'events') {
        for (const ev of parsed.events) {
          if (ev.type === 'text_delta') {
            rt.text += ev.delta;
          } else if (ev.type === 'usage_updated') {
            rt.usage = usageFromCodexEvent(ev);
          }
          queue.push(ev);
        }
      }
    },
    onStderrChunk: (chunk) => {
      rt.stderrTail = (rt.stderrTail + chunk.toString('utf8')).slice(-CODEX_STDERR_TAIL_BYTES);
    },
  });

  rt.processRunId = handle.runId;
  rt.logPath = handle.logPath;
  rt.stderrPath = handle.stderrPath;

  try {
    await handle.writeStdin(rt.req.prompt);
    await handle.closeStdin();
  } catch {
    // Process may have exited already; the exit path below reports it.
  }

  const exit = await Promise.race([
    handle.wait(),
    abortSignalPromise(rt.abortCtl.signal).then(async () => {
      await handle.stop(CODEX_STOP_GRACE_MS);
      return handle.wait();
    }),
  ]);

  rt.exitCode = exit.exitCode;
  const stderr = readCodexStderrTail(handle.stderrPath, rt.stderrTail);

  if (rt.timedOut && !rt.userAborted) {
    return finishCodexTimedOut(rt);
  }
  if (rt.abortRequested || exit.stopRequested) {
    return finishCodexAborted(rt, null);
  }

  if (isCodexBinaryMissing(null, exit.exitCode, stderr)) {
    rt.exitCode = null;
    rt.stopReason = 'error';
    return finishCodexFailed(rt, 'error', describeCodexBinaryMissing(binary));
  }
  const stderrRejection = detectCodexExecStderrPolicyRejection(stderr);
  const denialMessage = state.permissionDeniedError ?? stderrRejection;
  if (state.terminal === 'completed') {
    if (denialMessage !== null) {
      rt.stopReason = 'failed';
      return finishCodexFailed(rt, 'error', denialMessage);
    }
    return finishCodexCompleted(rt, mounter, baseline);
  }
  const message =
    state.errorMessage ??
    denialMessage ??
    (stderr.trim().length > 0 ? stderr.trim() : `codex exec exited with code ${exit.exitCode}`);
  const reason = classifyTurnFailure({
    aborted: false,
    timedOut: false,
    isRateLimitFlag: state.sawErrorLine,
    message,
    stderr,
    exitCode: exit.exitCode,
  });
  rt.stopReason = 'failed';
  return finishCodexFailed(rt, reason, message);
}
