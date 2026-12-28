import type {
  SessionOverlayFullPort as SessionOverlay,
  WorkspaceBaselinePort as WorkspaceBaseline,
} from '../../../ports/session-overlay.js';
import type { ProcessSupervisorPort as ProcessSupervisor } from '../../../ports/process-supervisor.js';
import {
  classifyTurnFailure,
  sanitizeNativeSessionId,
} from '../../../domain/runs/session-and-failure-policy.js';
import { createCanonicalEvent } from '../core/event-stream.js';
import type { DriverTurnResult } from '../core/types.js';
import {
  buildOpenCodeRunArgs,
  buildOpenCodeRunEnv,
  describeOpenCodeBinaryMissing,
  detectOpenCodeRunInvalidMutatingToolStart,
  detectOpenCodeRunMutatingPermissionRejection,
  isOpenCodeBinaryMissing,
} from './opencode-config-injector.js';
import { createOpenCodeRunState, parseOpenCodeRunLine } from './opencode-run-parser.js';
import {
  abortSignalPromise,
  finishOpenCodeAborted,
  finishOpenCodeCompleted,
  finishOpenCodeFailed,
  finishOpenCodeTimedOut,
  nowOpenCodeIso,
  OPENCODE_STDERR_TAIL_BYTES,
  OPENCODE_STOP_GRACE_MS,
  type OpenCodeTurnRuntime,
  readOpenCodeStderrTail,
  usageFromOpenCodeEvent,
} from './opencode-turn-runtime.js';

export async function executeOpenCodeRunFallback(params: {
  readonly rt: OpenCodeTurnRuntime;
  readonly supervisor: ProcessSupervisor;
  readonly mounter: SessionOverlay;
  readonly binary: string;
  readonly resumeId: string | undefined;
  readonly model: string | undefined;
  readonly baseline: WorkspaceBaseline | null;
}): Promise<DriverTurnResult> {
  const { rt, supervisor, mounter, binary, resumeId, model, baseline } = params;
  rt.isRunFallback = true;
  rt.steerImpl = null;
  const queue = rt.queue;
  let state = createOpenCodeRunState();
  let mutatingPermissionRejection: string | null = null;
  const runEnv = buildOpenCodeRunEnv(rt.req, rt.env);

  const handle = await supervisor.spawnManaged({
    runId: rt.req.runId,
    command: binary,
    args: buildOpenCodeRunArgs(
      resumeId,
      model,
      rt.variant,
      rt.req.forkSession,
      rt.req.images !== undefined && rt.req.images.length > 0
        ? rt.req.images.map((img) => img.filePath)
        : undefined,
    ),
    cwd: rt.cwd,
    env: runEnv,
    graceMs: OPENCODE_STOP_GRACE_MS,
    onStdoutLine: (frame) => {
      const parsed = parseOpenCodeRunLine(frame.line, state, frame, {
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
      });
      state = parsed.state;
      if (state.nativeSessionId !== null && rt.nativeSessionId === null) {
        rt.nativeSessionId = sanitizeNativeSessionId(state.nativeSessionId);
        queue.push(
          createCanonicalEvent({
            type: 'turn_started',
            adapterId: 'opencode',
            ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
            runId: rt.req.runId,
            sessionId: rt.req.sessionId,
            timestamp: nowOpenCodeIso(),
          }),
        );
      }
      if (parsed.kind === 'events') {
        for (const ev of parsed.events) {
          if (ev.type === 'usage_updated') {
            rt.usage = usageFromOpenCodeEvent(ev);
          } else if (ev.type === 'tool_call_started' && mutatingPermissionRejection === null) {
            const invalidRejection = detectOpenCodeRunInvalidMutatingToolStart(ev, rt.req);
            if (invalidRejection !== null) {
              mutatingPermissionRejection = invalidRejection;
            }
          } else if (ev.type === 'tool_call_finished' && mutatingPermissionRejection === null) {
            const rejection = detectOpenCodeRunMutatingPermissionRejection(ev, rt.req);
            if (rejection !== null) {
              mutatingPermissionRejection = rejection;
            }
          }
          queue.push(ev);
        }
      }
      if (state.stopReason !== undefined) {
        rt.stopReason = state.stopReason;
      }
      if (state.terminal === 'completed') {
        rt.text = state.text;
      }
    },
    onStderrChunk: (chunk) => {
      rt.stderrTail = (rt.stderrTail + chunk.toString('utf8')).slice(-OPENCODE_STDERR_TAIL_BYTES);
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
      await handle.stop(OPENCODE_STOP_GRACE_MS);
      return handle.wait();
    }),
  ]);

  rt.exitCode = exit.exitCode;
  const stderr = readOpenCodeStderrTail(handle.stderrPath, rt.stderrTail);

  if (rt.timedOut && !rt.userAborted) {
    return finishOpenCodeTimedOut(rt);
  }
  if (rt.abortRequested || exit.stopRequested) {
    return finishOpenCodeAborted(rt);
  }

  if (isOpenCodeBinaryMissing(null, exit.exitCode, stderr)) {
    rt.exitCode = null;
    rt.stopReason = 'error';
    return finishOpenCodeFailed(rt, 'error', describeOpenCodeBinaryMissing(binary));
  }
  if (state.terminal === 'failed') {
    const reason = classifyTurnFailure({
      aborted: false,
      timedOut: false,
      errorCode: state.errorName,
      httpStatus: state.statusCode,
      message: state.errorMessage ?? undefined,
      stderr,
      exitCode: exit.exitCode,
    });
    rt.stopReason = 'error';
    return finishOpenCodeFailed(rt, reason, state.errorMessage ?? 'opencode run reported an error');
  }
  if (mutatingPermissionRejection !== null) {
    rt.stopReason = 'error';
    return finishOpenCodeFailed(rt, 'error', mutatingPermissionRejection);
  }
  if (state.terminal === 'completed') {
    return finishOpenCodeCompleted(rt, mounter, baseline);
  }
  if (exit.exitCode !== null && exit.exitCode !== 0) {
    const message =
      stderr.trim().length > 0 ? stderr.trim() : `opencode run exited with code ${exit.exitCode}`;
    rt.stopReason = 'error';
    return finishOpenCodeFailed(
      rt,
      classifyTurnFailure({ message, stderr, exitCode: exit.exitCode }),
      message,
    );
  }
  return finishOpenCodeCompleted(rt, mounter, baseline);
}
