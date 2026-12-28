import type { CanonicalAgentEvent } from '@agent-delegate/contracts';
import type { WorkspaceBaselinePort as WorkspaceBaseline } from '../../../ports/session-overlay.js';
import type { OversizedLineInfo, StdoutLineFrame } from '../../../ports/process-supervisor.js';
import type {
  ManagedExitResult,
  ManagedProcessHandle,
  ProcessSupervisorPort as ProcessSupervisor,
} from '../../../ports/process-supervisor.js';
import type { DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import { StderrTail } from '../_shared/driver-utils.js';
import {
  AsyncEventQueue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
  createCanonicalEvent,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type McpPermissionServer,
  type PermissionBroker,
  type SessionProcessPool,
  SteerFallbackError,
} from '../core/index.js';
import {
  buildClaudeProcessFingerprint,
  buildClaudeTurnPlan,
  buildClaudeUserMessageLine,
  DEFAULT_CLAUDE_GRACE_MS,
} from './claude-config-injector.js';
import {
  buildClaudeTrustContext,
  CLAUDE_ABORT_MESSAGE,
  type DriverMounter,
  resolveClaudeTurnOutcome,
} from './claude-outcome-resolver.js';
import { ClaudePersistentProcess, interruptClaudeCli } from './claude-protocol-client.js';
import { type ClaudeResultFrame, ClaudeStreamParser } from './claude-stream-parser.js';

export type DriverSupervisor = Pick<ProcessSupervisor, 'spawnManaged'>;

export interface ClaudeCodeDriverOptions {
  readonly supervisor: DriverSupervisor;
  readonly mounter?: DriverMounter;
  readonly mcpServer?: McpPermissionServer;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  readonly keepMcpSessionAcrossTurns?: boolean;
  readonly persistentSessionPool?: boolean;
  readonly persistentIdleTtlMs?: number;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly checkDarwinKeychain?: () => Promise<boolean>;
}

export interface ClaudeDriverRuntimeContext {
  readonly supervisor: DriverSupervisor;
  readonly mounter?: DriverMounter;
  readonly mcpServer?: McpPermissionServer;
  readonly broker: PermissionBroker;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => string;
  readonly keepMcpSessionAcrossTurns: boolean;
  readonly persistentSessionPool: boolean;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly pool: SessionProcessPool<ClaudePersistentProcess>;
  readonly inFlight: Map<
    string,
    { readonly sessionId: string | undefined; readonly abort: () => Promise<void> }
  >;
  readonly registeredMcpSessions: Set<string>;
}

export function startClaudeTurnImpl(
  ctx: ClaudeDriverRuntimeContext,
  req: DriverTurnRequest,
): DriverTurnHandle {
  const sessionId = assertSafeSessionId(req.sessionId);
  const resumeId =
    req.resumeNativeSessionId !== undefined
      ? assertSafeNativeSessionId(req.resumeNativeSessionId)
      : undefined;
  const env = req.env ?? ctx.env;
  const plan = buildClaudeTurnPlan(req, { env, hasMcpServer: ctx.mcpServer !== undefined });

  const queue = new AsyncEventQueue<CanonicalAgentEvent>();
  const startedAtMs = Date.now();
  const stderrTail = new StderrTail();
  const parser = new ClaudeStreamParser();
  const runId = req.runId;

  let resolveResult!: (result: DriverTurnResult) => void;
  const resultPromise = new Promise<DriverTurnResult>((resolve) => {
    resolveResult = resolve;
  });
  resultPromise.catch(() => {});

  const eventBase = (): { runId: string; sessionId: string; timestamp: string } => ({
    runId,
    sessionId,
    timestamp: ctx.now(),
  });

  let turnStartedPushed = false;
  const pushTurnStartedOnce = (): void => {
    if (turnStartedPushed) {
      return;
    }
    turnStartedPushed = true;
    queue.push(
      createCanonicalEvent({
        type: 'turn_started',
        ...eventBase(),
        adapterId: 'claude-code',
        ...(resumeId !== undefined ? { nativeSessionId: resumeId } : {}),
      }),
    );
  };

  let handleRef: ManagedProcessHandle | null = null;
  let abortRequested = false;
  let turnFinished = false;
  let stdinClosedForResult = false;
  let pendingSteerCount = 0;
  let inflightSteerWrites = 0;
  let succeededSteerCount = 0;
  let receivedResults = 0;
  let turnResultCommitted = false;
  let lastConsumedSteerResult: ClaudeResultFrame | null = null;
  let activeSignalTurnDone: ((kind: 'result' | 'exited') => void) | null = null;
  let abortPromise: Promise<void> | null = null;
  let registeredMcp = false;
  let removeSignalListener: (() => void) | null = null;

  let resolveSpawnOutcome!: (handle: ManagedProcessHandle | null) => void;
  const spawnOutcome = new Promise<ManagedProcessHandle | null>((resolve) => {
    resolveSpawnOutcome = resolve;
  });
  let spawnPublished = false;
  const publishSpawnOutcome = (handle: ManagedProcessHandle | null): void => {
    if (spawnPublished) {
      return;
    }
    spawnPublished = true;
    resolveSpawnOutcome(handle);
  };

  const finalizeMcp = (): void => {
    ctx.broker.expirePendingForRun(runId, 'Turn finished before permission was resolved.');
    if (registeredMcp && ctx.mcpServer !== undefined && !ctx.keepMcpSessionAcrossTurns) {
      ctx.mcpServer.revokeSession(sessionId, 'Turn finished; session MCP token revoked.');
      ctx.registeredMcpSessions.delete(sessionId);
    }
  };

  const doAbort = (): Promise<void> => {
    abortRequested = true;
    if (abortPromise !== null) {
      return abortPromise;
    }
    abortPromise = (async () => {
      ctx.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
      const live = handleRef;
      if (live !== null) {
        await interruptClaudeCli(live);
        await live.stop(DEFAULT_CLAUDE_GRACE_MS).catch(() => {});
        return;
      }
      const spawned = await spawnOutcome;
      if (spawned === null) {
        return;
      }
      await interruptClaudeCli(spawned);
      await spawned.stop(DEFAULT_CLAUDE_GRACE_MS).catch(() => {});
    })();
    return abortPromise;
  };

  let settled = false;
  const finish = (result: DriverTurnResult, terminal: CanonicalAgentEvent | null): void => {
    if (settled) {
      return;
    }
    settled = true;
    turnFinished = true;
    pushTurnStartedOnce();
    if (terminal !== null) {
      queue.push(terminal);
    }
    ctx.inFlight.delete(runId);
    removeSignalListener?.();
    removeSignalListener = null;
    resolveResult(result);
    queue.complete();
  };

  const failWithError = (
    err: unknown,
    exitCode: number | null,
    status: DriverTurnTerminalStatus = 'failed',
  ): void => {
    const message = err instanceof Error ? err.message : String(err);
    const nativeSessionId = parser.nativeSessionId();
    const text = parser.snapshot().text;
    finish(
      {
        runId,
        sessionId,
        adapterId: 'claude-code',
        status,
        nativeSessionId,
        processRunId: handleRef?.runId ?? null,
        logPath: handleRef?.logPath ?? null,
        stderrPath: handleRef?.stderrPath ?? null,
        text,
        durationMs: Date.now() - startedAtMs,
        exitCode,
        failureReason: 'error',
        errorMessage: message,
      },
      createCanonicalEvent({
        type: 'turn_failed',
        ...eventBase(),
        ...(nativeSessionId !== null ? { nativeSessionId } : {}),
        reason: 'error',
        message: message.length > 0 ? message : 'Claude Code turn failed.',
        exitCode,
      }),
    );
  };

  const abortResult = (): DriverTurnResult => ({
    runId,
    sessionId,
    adapterId: 'claude-code',
    status: 'aborted',
    nativeSessionId: resumeId ?? null,
    processRunId: null,
    logPath: null,
    stderrPath: null,
    text: '',
    durationMs: Date.now() - startedAtMs,
    exitCode: null,
    failureReason: 'aborted',
    errorMessage: CLAUDE_ABORT_MESSAGE,
  });

  const abortTerminal = (): CanonicalAgentEvent =>
    createCanonicalEvent({
      type: 'turn_failed',
      ...eventBase(),
      ...(resumeId !== undefined ? { nativeSessionId: resumeId } : {}),
      reason: 'aborted',
      message: CLAUDE_ABORT_MESSAGE,
    });

  const run = async (): Promise<void> => {
    let baseline: WorkspaceBaseline | null = null;
    let turnTimedOut = false;
    let turnTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTurnTimer = (): void => {
      if (turnTimer !== null) {
        clearTimeout(turnTimer);
        turnTimer = null;
      }
    };

    if (abortRequested || req.signal?.aborted) {
      abortRequested = true;
      publishSpawnOutcome(null);
      finish(abortResult(), abortTerminal());
      return;
    }

    try {
      if (ctx.mounter !== undefined && req.workspaceBound !== false) {
        const suppliedBaseline = req.getPrecomputedBaseline?.() ?? req.precomputedBaseline;
        baseline =
          suppliedBaseline != null
            ? (suppliedBaseline as WorkspaceBaseline)
            : await ctx.mounter.captureWorkspaceBaseline(plan.cwd, {
                requireGitRepo: false,
                ...(req.skipNestedGitScan !== undefined
                  ? { skipNestedGitScan: req.skipNestedGitScan }
                  : {}),
              });
      }
    } catch (err) {
      publishSpawnOutcome(null);
      failWithError(err, null);
      return;
    }

    if (abortRequested || req.signal?.aborted) {
      abortRequested = true;
      publishSpawnOutcome(null);
      finalizeMcp();
      finish(abortResult(), abortTerminal());
      return;
    }

    const registerMcpIfEnabled = (processRunIdForMcp: string): boolean => {
      if (!plan.mcpEnabled || ctx.mcpServer === undefined || req.sessionMcpToken === undefined) {
        return true;
      }
      try {
        const mcpSessionRole =
          req.mcpSessionRole ?? ctx.mcpServer.getSession(sessionId)?.mcpSessionRole ?? 'executor';
        ctx.mcpServer.registerSession({
          sessionId,
          runId,
          adapterId: 'claude-code',
          token: req.sessionMcpToken,
          processRunId: processRunIdForMcp,
          workspaceId: req.workspaceId ?? null,
          channelId: req.channelId ?? null,
          subtaskId: req.subtaskId ?? null,
          agentId: req.agentId ?? null,
          mcpSessionRole,
          trustContext: buildClaudeTrustContext(req, plan.cwd),
          onEvent: (ev) => {
            queue.push(createCanonicalEvent(ev));
          },
        });
        registeredMcp = true;
        ctx.registeredMcpSessions.add(sessionId);
        return true;
      } catch (err) {
        publishSpawnOutcome(null);
        failWithError(err, null);
        return false;
      }
    };

    if (ctx.persistentSessionPool && req.persistentSession !== false) {
      const fingerprint = buildClaudeProcessFingerprint(req, plan, env);

      let proc =
        req.forkSession === true
          ? null
          : await ctx.pool.acquire(
              sessionId,
              fingerprint,
              (entry) => resumeId === undefined || entry.nativeSessionId === resumeId,
            );
      const reused = proc !== null;

      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        if (proc !== null) {
          await ctx.pool.release(sessionId, proc, true);
        }
        publishSpawnOutcome(null);
        finalizeMcp();
        finish(abortResult(), abortTerminal());
        return;
      }

      if (!registerMcpIfEnabled(proc?.processRunId ?? runId)) {
        if (proc !== null) {
          await ctx.pool.release(sessionId, proc, true);
        }
        return;
      }

      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        if (proc !== null) {
          await ctx.pool.release(sessionId, proc, true);
        }
        publishSpawnOutcome(null);
        finalizeMcp();
        finish(abortResult(), abortTerminal());
        return;
      }

      if (proc === null) {
        let createdProc: ClaudePersistentProcess | null = null;
        const earlyLines: StdoutLineFrame[] = [];
        const earlyStderr: Buffer[] = [];
        let spawned: ManagedProcessHandle;
        try {
          spawned = await ctx.supervisor.spawnManaged({
            runId,
            command: plan.binary,
            args: plan.args,
            cwd: plan.cwd,
            env,
            graceMs: DEFAULT_CLAUDE_GRACE_MS,
            onStdoutLine: (frame: StdoutLineFrame) => {
              if (createdProc !== null) {
                createdProc.dispatchStdoutLine(frame);
              } else if (earlyLines.length < 256) {
                earlyLines.push(frame);
              }
            },
            onOversizedStdoutLine: (info: OversizedLineInfo) => {
              createdProc?.dispatchOversizedLine(info);
            },
            onStderrChunk: (chunk: Buffer) => {
              if (createdProc !== null) {
                createdProc.dispatchStderrChunk(chunk);
              } else if (earlyStderr.length < 64) {
                earlyStderr.push(chunk);
              }
            },
          });
        } catch (err) {
          publishSpawnOutcome(null);
          finalizeMcp();
          failWithError(err, null);
          return;
        }
        createdProc = new ClaudePersistentProcess(fingerprint, spawned, resumeId ?? null);
        for (const chunk of earlyStderr) {
          createdProc.dispatchStderrChunk(chunk);
        }
        for (const frame of earlyLines) {
          createdProc.dispatchStdoutLine(frame);
        }
        proc = createdProc;
        await ctx.pool.register(sessionId, proc);
      } else {
        proc.rotateLogs(runId);
        parser.seedInitialSessionId(proc.nativeSessionId);
        try {
          ctx.onProcessSpawned?.({
            processRunId: proc.processRunId,
            driverRunId: runId,
            logPath: proc.logPath,
            stderrPath: proc.stderrPath,
          });
        } catch {
          // Observer failures are isolated.
        }
      }

      handleRef = proc.handle;
      publishSpawnOutcome(proc.handle);
      pushTurnStartedOnce();

      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        handleRef = null;
        await ctx.pool.release(sessionId, proc, false);
        finalizeMcp();
        finish(abortResult(), abortTerminal());
        return;
      }

      let resolveTurnDone!: (kind: 'result' | 'exited') => void;
      const turnDonePromise = new Promise<'result' | 'exited'>((resolve) => {
        resolveTurnDone = resolve;
      });
      let turnDoneSettled = false;
      const signalTurnDone = (kind: 'result' | 'exited'): void => {
        if (!turnDoneSettled) {
          turnDoneSettled = true;
          turnResultCommitted = true;
          resolveTurnDone(kind);
        }
      };
      activeSignalTurnDone = signalTurnDone;

      proc.attachSink({
        onStdoutLine: (frame: StdoutLineFrame) => {
          for (const ev of parser.ingest(frame, { runId, sessionId, timestamp: ctx.now() })) {
            queue.push(createCanonicalEvent(ev));
          }
          if (parser.snapshot().result !== null) {
            receivedResults += 1;
            if (pendingSteerCount > 0) {
              pendingSteerCount -= 1;
              lastConsumedSteerResult = parser.consumeSteerResult();
              return;
            }
            lastConsumedSteerResult = null;
            signalTurnDone('result');
          }
        },
        onOversizedLine: (_info: OversizedLineInfo) => {
          parser.noteOversizedLine();
        },
        onStderrChunk: (chunk: Buffer) => {
          stderrTail.append(chunk);
        },
        onProcessExit: () => {
          signalTurnDone('exited');
        },
      });

      if (req.timeoutMs !== undefined && req.timeoutMs > 0) {
        turnTimer = setTimeout(() => {
          turnTimedOut = true;
          void doAbort();
        }, req.timeoutMs);
        turnTimer.unref?.();
      }

      try {
        await proc.handle.writeStdin(buildClaudeUserMessageLine(req.prompt, req.images));
      } catch {
        if (proc.exited) {
          signalTurnDone('exited');
        }
      }

      try {
        const doneKind = proc.exited ? 'exited' : await turnDonePromise;
        clearTurnTimer();
        activeSignalTurnDone = null;
        turnFinished = true;
        proc.detachSink();
        handleRef = null;
        finalizeMcp();

        const snap = parser.snapshot();
        const detectedSessionId = parser.nativeSessionId();
        const canKeepWarm =
          doneKind === 'result' &&
          !abortRequested &&
          !turnTimedOut &&
          !proc.exited &&
          snap.result !== null &&
          !snap.result.isError &&
          detectedSessionId !== null;

        if (canKeepWarm) {
          proc.nativeSessionId = detectedSessionId;
          const liveExit: Pick<
            ManagedExitResult,
            'exitCode' | 'signal' | 'timedOut' | 'stopRequested'
          > = {
            exitCode: 0,
            signal: null,
            timedOut: false,
            stopRequested: false,
          };
          const outcome = await resolveClaudeTurnOutcome({
            req,
            sessionId,
            plan,
            parser,
            queue,
            exit: liveExit,
            logPath: proc.logPath,
            stderrPath: proc.stderrPath,
            startedAtMs,
            stderrTail: stderrTail.value,
            baseline,
            abortRequested,
            actualProcessRunId: proc.processRunId,
            ...(ctx.mounter !== undefined ? { mounter: ctx.mounter } : {}),
            now: ctx.now,
          });
          const keepAfterVerify = outcome.result.status === 'completed';
          await ctx.pool.release(sessionId, proc, keepAfterVerify);
          finish(outcome.result, outcome.terminal);
          return;
        }

        await ctx.pool.release(sessionId, proc, false);
        const realExit: Pick<
          ManagedExitResult,
          'exitCode' | 'signal' | 'timedOut' | 'stopRequested'
        > = proc.exitResult ?? {
          exitCode: null,
          signal: null,
          timedOut: turnTimedOut,
          stopRequested: abortRequested,
        };
        const normalizedExit = turnTimedOut ? { ...realExit, timedOut: true } : realExit;
        const outcome = await resolveClaudeTurnOutcome({
          req,
          sessionId,
          plan,
          parser,
          queue,
          exit: normalizedExit,
          logPath: proc.logPath,
          stderrPath: proc.stderrPath,
          startedAtMs,
          stderrTail: stderrTail.value,
          baseline,
          abortRequested: abortRequested && !turnTimedOut,
          actualProcessRunId: proc.processRunId,
          ...(ctx.mounter !== undefined ? { mounter: ctx.mounter } : {}),
          now: ctx.now,
        });
        if (reused && outcome.result.status === 'failed' && !turnTimedOut) {
          // Stale reused handle already evicted by release(false) above.
        }
        finish(outcome.result, outcome.terminal);
      } catch (err) {
        clearTurnTimer();
        activeSignalTurnDone = null;
        proc.detachSink();
        handleRef = null;
        await ctx.pool.release(sessionId, proc, false);
        finalizeMcp();
        failWithError(err, null);
      }
      return;
    }

    if (!registerMcpIfEnabled(runId)) {
      return;
    }

    if (abortRequested || req.signal?.aborted) {
      abortRequested = true;
      publishSpawnOutcome(null);
      finalizeMcp();
      finish(abortResult(), abortTerminal());
      return;
    }

    let spawned: ManagedProcessHandle;
    try {
      spawned = await ctx.supervisor.spawnManaged({
        runId,
        command: plan.binary,
        args: plan.args,
        cwd: plan.cwd,
        env,
        graceMs: DEFAULT_CLAUDE_GRACE_MS,
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        onStdoutLine: (frame: StdoutLineFrame) => {
          for (const ev of parser.ingest(frame, { runId, sessionId, timestamp: ctx.now() })) {
            queue.push(createCanonicalEvent(ev));
          }
          if (parser.snapshot().result !== null) {
            receivedResults += 1;
            if (pendingSteerCount > 0) {
              pendingSteerCount -= 1;
              lastConsumedSteerResult = parser.consumeSteerResult();
              return;
            }
            lastConsumedSteerResult = null;
            turnResultCommitted = true;
            if (!abortRequested && !stdinClosedForResult) {
              stdinClosedForResult = true;
              void spawned.closeStdin().catch(() => {});
            }
          }
        },
        onOversizedStdoutLine: (_info: OversizedLineInfo) => {
          parser.noteOversizedLine();
        },
        onStderrChunk: (chunk: Buffer) => {
          stderrTail.append(chunk);
        },
      });
    } catch (err) {
      publishSpawnOutcome(null);
      finalizeMcp();
      failWithError(err, null);
      return;
    }
    handleRef = spawned;
    publishSpawnOutcome(spawned);
    pushTurnStartedOnce();

    if (abortRequested || req.signal?.aborted) {
      abortRequested = true;
      handleRef = null;
      await spawned.stop(DEFAULT_CLAUDE_GRACE_MS).catch(() => {});
      await spawned.wait().catch(() => null);
      finalizeMcp();
      finish(abortResult(), abortTerminal());
      return;
    }

    try {
      await spawned.writeStdin(buildClaudeUserMessageLine(req.prompt, req.images));
    } catch {
      // Process may have exited already; wait() below surfaces the real exit status.
    }

    try {
      const exit = await spawned.wait();
      turnFinished = true;
      const logPath = exit.logPath;
      const stderrPath = exit.stderrPath;
      handleRef = null;
      finalizeMcp();
      const outcome = await resolveClaudeTurnOutcome({
        req,
        sessionId,
        plan,
        parser,
        queue,
        exit,
        logPath,
        stderrPath,
        startedAtMs,
        stderrTail: stderrTail.value,
        baseline,
        abortRequested,
        actualProcessRunId: runId,
        ...(ctx.mounter !== undefined ? { mounter: ctx.mounter } : {}),
        now: ctx.now,
      });
      finish(outcome.result, outcome.terminal);
    } catch (err) {
      handleRef = null;
      finalizeMcp();
      failWithError(err, null);
    }
  };

  if (req.signal !== undefined) {
    const signal = req.signal;
    const onAbort = (): void => {
      void doAbort();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    removeSignalListener = () => signal.removeEventListener('abort', onAbort);
  }

  const doSteer = async (prompt: string): Promise<void> => {
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new Error('Steer prompt must be a non-empty string.');
    }
    const live = handleRef;
    if (
      settled ||
      turnFinished ||
      abortRequested ||
      stdinClosedForResult ||
      turnResultCommitted ||
      parser.snapshot().result !== null ||
      live === null
    ) {
      throw new SteerFallbackError('Claude Code turn is no longer active for mid-flight steer.');
    }
    pendingSteerCount += 1;
    inflightSteerWrites += 1;
    try {
      await live.writeStdin(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`,
      );
      inflightSteerWrites -= 1;
      succeededSteerCount += 1;
    } catch (err) {
      inflightSteerWrites -= 1;
      pendingSteerCount = Math.max(0, pendingSteerCount - 1);
      if (
        pendingSteerCount === 0 &&
        inflightSteerWrites === 0 &&
        lastConsumedSteerResult !== null &&
        receivedResults >= 1 + succeededSteerCount
      ) {
        parser.restoreSteerResult(lastConsumedSteerResult);
        lastConsumedSteerResult = null;
        turnResultCommitted = true;
        if (activeSignalTurnDone !== null) {
          activeSignalTurnDone('result');
        } else if (!abortRequested && !stdinClosedForResult) {
          stdinClosedForResult = true;
          void live.closeStdin().catch(() => {});
        }
      }
      throw new SteerFallbackError(
        'Claude Code stdin closed before mid-flight steer could be delivered.',
        { cause: err },
      );
    }
  };

  const handle: DriverTurnHandle = {
    runId,
    sessionId,
    adapterId: 'claude-code',
    events: queue,
    result: resultPromise,
    abort: doAbort,
    steer: doSteer,
  };
  ctx.inFlight.set(runId, { sessionId, abort: doAbort });
  void run();
  return handle;
}
