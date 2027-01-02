import type { CanonicalAgentEvent, TurnFailureReason } from '@agent-delegate/contracts';
import type { WorkspaceBaselinePort as WorkspaceBaseline } from '../../../ports/session-overlay.js';
import type { OversizedLineInfo, StdoutLineFrame } from '../../../ports/process-supervisor.js';
import type { ManagedExitResult, ManagedProcessHandle } from '../../../ports/process-supervisor.js';
import {
  describeStartupFailure,
  isStartupFailure,
  readTailOfFile,
  StderrTail,
} from '../_shared/driver-utils.js';
import {
  type AsyncEventQueue,
  classifyTurnFailure,
  createCanonicalEvent,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  type PermissionBroker,
} from '../core/index.js';
import {
  buildPiTurnPlan,
  DEFAULT_PI_GRACE_MS,
  DEFAULT_PI_SUPPORTED_FLAGS,
  type DriverMounter,
  type DriverSupervisor,
  filterPiSessionStatePaths,
  looksLikeUnsupportedPiFlagError,
  PI_ABORT_MESSAGE,
  piFlagsEqual,
  type PiSupportedFlags,
  type PiTurnPlan,
  probePiSupportedFlags,
} from './pi-config-injector.js';
import { PI_MISSING_SESSION_ID_MESSAGE, PiStreamParser } from './pi-stream-parser.js';

function messageOrAbortDefault(message: string | null): string {
  return message !== null && message.trim().length > 0 ? message : PI_ABORT_MESSAGE;
}

async function resolvePiJsonOutcome(params: {
  readonly req: DriverTurnRequest;
  readonly sessionId: string;
  readonly processRunId: string;
  readonly plan: PiTurnPlan;
  readonly parser: PiStreamParser;
  readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
  readonly exit: ManagedExitResult;
  readonly logPath: string;
  readonly stderrPath: string;
  readonly startedAtMs: number;
  readonly stderrTail: string;
  readonly baseline: WorkspaceBaseline | null;
  readonly abortRequested: boolean;
  readonly mounter?: DriverMounter;
  readonly now: () => string;
}): Promise<{ result: DriverTurnResult; terminal: CanonicalAgentEvent }> {
  const {
    req,
    sessionId,
    processRunId,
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
  } = params;
  const runId = req.runId;
  const snapshot = parser.snapshot();
  const nativeSessionId = parser.nativeSessionId();
  const stopReason = parser.stopReason() ?? undefined;
  const normalizedStopReason = stopReason?.trim().toLowerCase();
  const piErrorMessage = parser.errorMessage();
  const usage = parser.usage();
  const durationMs = Date.now() - startedAtMs;

  const failed = (
    status: DriverTurnTerminalStatus,
    reason: TurnFailureReason,
    message: string,
    outOfScopePaths?: readonly string[],
  ): { result: DriverTurnResult; terminal: CanonicalAgentEvent } => ({
    result: {
      runId,
      sessionId,
      adapterId: 'pi',
      status,
      nativeSessionId,
      processRunId,
      logPath,
      stderrPath,
      text: snapshot.text,
      ...(stopReason !== undefined ? { stopReason } : {}),
      durationMs,
      exitCode: exit.exitCode,
      failureReason: reason,
      errorMessage: message,
      ...(usage !== null ? { usage } : {}),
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
    return failed('timed_out', 'error', `Pi turn timed out after ${req.timeoutMs ?? '?'}ms.`);
  }
  if (abortRequested || exit.stopRequested) {
    return failed('aborted', 'aborted', PI_ABORT_MESSAGE);
  }

  const authoritativeStderr = readTailOfFile(stderrPath, stderrTail);

  const stopIsError =
    normalizedStopReason === 'error' ||
    normalizedStopReason === 'length' ||
    piErrorMessage !== null;
  if (stopIsError) {
    const message = piErrorMessage ?? `Pi reported stopReason "${stopReason ?? 'unknown'}".`;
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

  const sawSessionHeader = snapshot.headerSessionId !== null;
  const sawTerminalFact = snapshot.sawAgentEnd || snapshot.turnEnd !== null;
  const sawUsableOutput = snapshot.text.length > 0 || snapshot.startedToolCalls.size > 0;
  const genuineStartupFailure = !sawSessionHeader && !sawTerminalFact && !sawUsableOutput;
  if (isStartupFailure(exit) && genuineStartupFailure) {
    const message = describeStartupFailure('Pi', exit, authoritativeStderr);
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

  if (nativeSessionId === null) {
    return failed('failed', 'error', PI_MISSING_SESSION_ID_MESSAGE);
  }

  const stopIsAbort =
    normalizedStopReason !== undefined &&
    /^(?:aborted|cancelled|canceled)$/.test(normalizedStopReason);
  if (stopIsAbort) {
    return failed('aborted', 'aborted', messageOrAbortDefault(piErrorMessage));
  }

  if (!snapshot.sawAgentEnd) {
    const tail = authoritativeStderr.trim();
    const message =
      tail.length > 0
        ? tail
        : exit.signal !== null
          ? `Pi terminated by ${exit.signal} before agent_end.`
          : `Pi exited with code ${exit.exitCode} before agent_end.`;
    return failed('failed', 'error', message);
  }

  if (usage !== null) {
    queue.push(
      createCanonicalEvent({
        type: 'usage_updated',
        runId,
        sessionId,
        timestamp: now(),
        ...usage,
      }),
    );
  }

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
        outOfScope = filterPiSessionStatePaths(
          plan.cwd,
          plan.agentDir,
          verification.outOfScopePaths,
        );
      }
      if (outOfScope.length === 0) {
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
      return failed(
        'failed',
        'error',
        `Out-of-scope workspace edits detected: ${outOfScope.join(', ')}`,
        outOfScope,
      );
    }
  }

  const completedUsage: DriverTurnUsage | undefined = usage ?? undefined;
  return {
    result: {
      runId,
      sessionId,
      adapterId: 'pi',
      status: 'completed',
      nativeSessionId,
      processRunId,
      logPath,
      stderrPath,
      text: snapshot.text,
      ...(stopReason !== undefined ? { stopReason } : {}),
      durationMs,
      exitCode: exit.exitCode,
      ...(completedUsage !== undefined ? { usage: completedUsage } : {}),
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

export async function executePiJsonLegacyTurn(params: {
  readonly req: DriverTurnRequest;
  readonly env: NodeJS.ProcessEnv;
  readonly plan: PiTurnPlan;
  readonly sessionId: string;
  readonly supervisor: DriverSupervisor;
  readonly mounter?: DriverMounter;
  readonly broker: PermissionBroker;
  readonly flagCache: Map<string, PiSupportedFlags>;
  readonly baseline: WorkspaceBaseline | null;
  readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
  readonly parser: PiStreamParser;
  readonly stderrTail: StderrTail;
  readonly startedAtMs: number;
  readonly now: () => string;
  readonly isAborted: () => boolean;
  readonly markAborted: () => void;
  readonly setHandle: (handle: ManagedProcessHandle | null) => void;
  readonly publishSpawnOutcome: (handle: ManagedProcessHandle | null) => void;
  readonly pushTurnStartedOnce: () => void;
  readonly finish: (result: DriverTurnResult, terminal: CanonicalAgentEvent | null) => void;
  readonly failWithError: (err: unknown, exitCode: number | null) => void;
  readonly abortResult: () => DriverTurnResult;
  readonly abortTerminal: () => CanonicalAgentEvent;
}): Promise<void> {
  const { req, env, plan, sessionId } = params;
  const runId = req.runId;
  let supportedFlags = req.isolatedExtraction
    ? DEFAULT_PI_SUPPORTED_FLAGS
    : (params.flagCache.get(plan.binary) ?? DEFAULT_PI_SUPPORTED_FLAGS);
  let activeParser = params.parser;
  let activeStderrTail = params.stderrTail;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const spawnPlan = buildPiTurnPlan(req, { env, supportedFlags });
    const attemptRunId = attempt === 0 ? runId : `${runId}_compat`;
    if (attempt > 0) {
      activeParser = new PiStreamParser();
      activeStderrTail = new StderrTail();
    }

    let spawned: ManagedProcessHandle;
    try {
      spawned = await params.supervisor.spawnManaged({
        runId: attemptRunId,
        command: spawnPlan.binary,
        args: spawnPlan.args,
        cwd: spawnPlan.cwd,
        env: spawnPlan.env,
        graceMs: DEFAULT_PI_GRACE_MS,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        onStdoutLine: (frame: StdoutLineFrame) => {
          for (const ev of activeParser.ingest(frame, {
            runId,
            sessionId,
            timestamp: params.now(),
          })) {
            params.queue.push(createCanonicalEvent(ev));
          }
        },
        onOversizedStdoutLine: (_info: OversizedLineInfo) => {
          activeParser.noteOversizedLine();
        },
        onStderrChunk: (chunk: Buffer) => {
          activeStderrTail.append(chunk);
        },
      });
    } catch (err) {
      params.publishSpawnOutcome(null);
      params.failWithError(err, null);
      return;
    }
    params.setHandle(spawned);
    params.publishSpawnOutcome(spawned);
    params.pushTurnStartedOnce();

    if (params.isAborted()) {
      params.markAborted();
      params.setHandle(null);
      await spawned.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
      await spawned.wait().catch(() => null);
      params.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
      params.finish(params.abortResult(), params.abortTerminal());
      return;
    }

    try {
      if (req.prompt.length > 0) {
        await spawned.writeStdin(req.prompt);
      }
      await spawned.closeStdin();
    } catch {
      // Process may already be gone; `wait()` reports the real status.
    }

    try {
      const exit = await spawned.wait();
      const logPath = exit.logPath;
      const stderrPath = exit.stderrPath;
      params.setHandle(null);

      if (
        !req.isolatedExtraction &&
        attempt === 0 &&
        !params.isAborted() &&
        !exit.timedOut &&
        !exit.stopRequested &&
        exit.exitCode !== 0 &&
        activeParser.nativeSessionId() === null &&
        activeParser.snapshot().text.length === 0
      ) {
        const attemptStderr = readTailOfFile(stderrPath, activeStderrTail.value);
        if (looksLikeUnsupportedPiFlagError(attemptStderr)) {
          const nextFlags = await probePiSupportedFlags({
            flagCache: params.flagCache,
            binary: plan.binary,
            env: plan.env,
            cwd: plan.cwd,
            attempted: supportedFlags,
          });
          if (params.isAborted()) {
            params.markAborted();
            params.broker.expirePendingForRun(
              runId,
              'Turn aborted before permission was resolved.',
            );
            params.finish(params.abortResult(), params.abortTerminal());
            return;
          }
          if (!piFlagsEqual(nextFlags, supportedFlags)) {
            supportedFlags = nextFlags;
            continue;
          }
        }
      }

      params.broker.expirePendingForRun(runId, 'Turn finished before permission was resolved.');
      const outcome = await resolvePiJsonOutcome({
        req,
        sessionId,
        processRunId: attemptRunId,
        plan,
        parser: activeParser,
        queue: params.queue,
        exit,
        logPath,
        stderrPath,
        startedAtMs: params.startedAtMs,
        stderrTail: activeStderrTail.value,
        baseline: params.baseline,
        abortRequested: params.isAborted(),
        ...(params.mounter !== undefined ? { mounter: params.mounter } : {}),
        now: params.now,
      });
      params.finish(outcome.result, outcome.terminal);
      return;
    } catch (err) {
      params.setHandle(null);
      params.failWithError(err, null);
      return;
    }
  }
}
