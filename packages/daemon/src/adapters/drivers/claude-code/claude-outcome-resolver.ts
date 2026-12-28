import type { CanonicalAgentEvent, TurnFailureReason } from '@agent-delegate/contracts';
import type {
  SessionOverlayFullPort as SessionOverlay,
  WorkspaceBaselinePort as WorkspaceBaseline,
} from '../../../ports/session-overlay.js';
import type { ManagedExitResult } from '../../../ports/process-supervisor.js';
import {
  describeStartupFailure,
  isStartupFailure,
  readTailOfFile,
} from '../_shared/driver-utils.js';
import {
  type AsyncEventQueue,
  classifyTurnFailure,
  createCanonicalEvent,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  type PermissionPolicyContext,
} from '../core/index.js';
import type { ClaudeTurnPlan } from './claude-config-injector.js';
import {
  claudeFailureMessage,
  type ClaudeStreamParser,
  usageFromClaudeResult,
} from './claude-stream-parser.js';

export type DriverMounter = Pick<SessionOverlay, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;

export const CLAUDE_ABORT_MESSAGE = 'Turn aborted by user.';

export function buildClaudeTrustContext(
  req: DriverTurnRequest,
  cwd: string,
): PermissionPolicyContext {
  return {
    cwd,
    trustMode: req.trustMode,
    readOnly: req.readOnly,
    workspaceBound: req.workspaceBound,
    disableAllTools: req.disableAllTools,
    interactiveApproval: true,
    allowPaths: req.allowPaths,
    ...(req.allowedMcpTools !== undefined ? { allowedMcpTools: req.allowedMcpTools } : {}),
  };
}

export async function resolveClaudeTurnOutcome(input: {
  readonly req: DriverTurnRequest;
  readonly sessionId: string;
  readonly plan: ClaudeTurnPlan;
  readonly parser: ClaudeStreamParser;
  readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
  readonly exit: Pick<ManagedExitResult, 'exitCode' | 'signal' | 'timedOut' | 'stopRequested'>;
  readonly logPath: string;
  readonly stderrPath: string;
  readonly startedAtMs: number;
  readonly stderrTail: string;
  readonly baseline: WorkspaceBaseline | null;
  readonly abortRequested: boolean;
  readonly actualProcessRunId?: string;
  readonly mounter?: DriverMounter;
  readonly now: () => string;
}): Promise<{ result: DriverTurnResult; terminal: CanonicalAgentEvent }> {
  const {
    req,
    sessionId,
    plan,
    parser,
    queue,
    exit,
    logPath,
    stderrPath,
    startedAtMs,
    stderrTail,
    baseline,
    abortRequested,
    mounter,
    now,
  } = input;
  const actualProcessRunId = input.actualProcessRunId ?? req.runId;
  const runId = req.runId;
  const snapshot = parser.snapshot();
  const nativeSessionId = parser.nativeSessionId();
  const resultFrame = snapshot.result;
  const durationMs = resultFrame?.durationMs ?? Date.now() - startedAtMs;
  const stopReason = resultFrame?.subtype || undefined;

  const failed = (
    status: DriverTurnTerminalStatus,
    reason: TurnFailureReason,
    message: string,
    outOfScopePaths?: readonly string[],
  ): { result: DriverTurnResult; terminal: CanonicalAgentEvent } => ({
    result: {
      runId,
      sessionId,
      adapterId: 'claude-code',
      status,
      nativeSessionId,
      processRunId: actualProcessRunId,
      logPath,
      stderrPath,
      text: snapshot.text,
      ...(stopReason !== undefined ? { stopReason } : {}),
      durationMs,
      exitCode: exit.exitCode,
      failureReason: reason,
      errorMessage: message,
      ...(outOfScopePaths !== undefined ? { outOfScopePaths } : {}),
    },
    terminal: createCanonicalEvent({
      type: 'turn_failed',
      runId,
      sessionId,
      timestamp: now(),
      ...(nativeSessionId !== null ? { nativeSessionId } : {}),
      reason,
      message,
      exitCode: exit.exitCode,
    }),
  });

  if (exit.timedOut) {
    return failed(
      'timed_out',
      'error',
      `Claude Code turn timed out after ${req.timeoutMs ?? '?'}ms (exit ${exit.exitCode ?? 'n/a'}).`,
    );
  }
  if (abortRequested || exit.stopRequested) {
    return failed('aborted', 'aborted', CLAUDE_ABORT_MESSAGE);
  }

  const authoritativeStderr = readTailOfFile(stderrPath, stderrTail);
  if (resultFrame === null) {
    const sawSessionHeader = snapshot.initSessionId !== null;
    const sawUsableOutput = snapshot.text.length > 0 || snapshot.startedToolCalls.size > 0;
    const genuineStartupFailure = !sawSessionHeader && !sawUsableOutput;
    if (isStartupFailure(exit) && genuineStartupFailure) {
      const message = describeStartupFailure('Claude Code', exit, authoritativeStderr);
      const reason = classifyTurnFailure({
        aborted: false,
        stopReason,
        message,
        stderr: authoritativeStderr,
        exitCode: exit.exitCode,
        signal: exit.signal,
      });
      return failed('failed', reason, message);
    }
    const tail = authoritativeStderr.trim();
    const message =
      tail.length > 0
        ? tail
        : exit.signal !== null
          ? `Claude Code terminated by ${exit.signal} without a result frame.`
          : `Claude Code exited with code ${exit.exitCode} without a result frame.`;
    return failed('failed', 'error', message);
  }
  if (resultFrame.isError) {
    const message = claudeFailureMessage(resultFrame, authoritativeStderr);
    const reason = classifyTurnFailure({
      aborted: false,
      stopReason: resultFrame.subtype,
      message,
      stderr: authoritativeStderr,
      exitCode: exit.exitCode,
      signal: exit.signal,
    });
    return failed('failed', reason, message);
  }

  const usage: DriverTurnUsage = usageFromClaudeResult(resultFrame);
  const usageEvent: CanonicalAgentEvent = createCanonicalEvent({
    type: 'usage_updated',
    runId,
    sessionId,
    timestamp: now(),
    ...usage,
  });

  let allowPathsVerified = false;
  let verifiedChangedPaths: readonly string[] | undefined;
  if (mounter !== undefined && baseline !== null && req.workspaceBound !== false) {
    let outOfScope: readonly string[] = [];
    let verifyError: unknown = null;
    try {
      const verification = await mounter.verifyAllowPaths(
        plan.cwd,
        baseline,
        req.allowPaths ?? [],
        {
          readOnly: req.readOnly === true || req.disableAllTools === true,
          allowWholeWorkspace:
            req.allowWholeWorkspace === true &&
            req.readOnly !== true &&
            req.disableAllTools !== true,
          ...(req.skipNestedGitScan !== undefined
            ? { skipNestedGitScan: req.skipNestedGitScan }
            : {}),
        },
      );
      if (!verification.ok) {
        outOfScope = verification.outOfScopePaths;
      } else {
        allowPathsVerified = true;
        verifiedChangedPaths = verification.changedPaths;
      }
    } catch (err) {
      verifyError = err;
    }
    if (verifyError !== null) {
      const message = verifyError instanceof Error ? verifyError.message : String(verifyError);
      return failed('failed', 'error', `Post-turn workspace verification failed: ${message}`);
    }
    if (outOfScope.length > 0) {
      queue.push(usageEvent);
      return failed(
        'failed',
        'error',
        `Out-of-scope workspace edits detected: ${outOfScope.join(', ')}`,
        outOfScope,
      );
    }
  }

  if (nativeSessionId === null) {
    queue.push(usageEvent);
    return failed('failed', 'error', 'Claude Code completed without reporting a valid session id.');
  }

  queue.push(usageEvent);
  return {
    result: {
      runId,
      sessionId,
      adapterId: 'claude-code',
      status: 'completed',
      nativeSessionId,
      processRunId: actualProcessRunId,
      logPath,
      stderrPath,
      text: snapshot.text,
      ...(stopReason !== undefined ? { stopReason } : {}),
      durationMs,
      exitCode: exit.exitCode,
      usage,
      ...(allowPathsVerified ? { allowPathsVerified: true, verifiedChangedPaths } : {}),
    },
    terminal: createCanonicalEvent({
      type: 'turn_completed',
      runId,
      sessionId,
      timestamp: now(),
      nativeSessionId,
      ...(stopReason !== undefined ? { stopReason } : {}),
      durationMs,
    }),
  };
}
