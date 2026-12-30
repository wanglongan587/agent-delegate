import type { DriverCapabilities, PermissionDecision } from '@agent-delegate/contracts';
import type {
  SessionOverlayFullPort as SessionOverlay,
  WorkspaceBaselinePort as WorkspaceBaseline,
} from '../../../ports/session-overlay.js';
import type {
  ManagedExitResult,
  ProcessSupervisorPort as ProcessSupervisor,
} from '../../../ports/process-supervisor.js';
import {
  classifyTurnFailure,
  sanitizeNativeSessionId,
} from '../../../domain/runs/session-and-failure-policy.js';
import type { DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import { buildToolDescription } from '../_shared/driver-utils.js';
import type { LiveSecretRegistry } from '../../../ports/live-secret-registry.js';
import { createCanonicalEvent } from '../core/event-stream.js';
import type { PermissionBroker } from '../core/permission-broker.js';
import {
  evaluatePermissionPolicy,
  type PermissionPolicyContext,
} from '../core/permission-policy.js';
import {
  computeSessionProcessFingerprint,
  type SessionProcessPool,
} from '../core/session-process-pool.js';
import { type DriverTurnResult, SteerFallbackError } from '../core/types.js';
import { DriverFrameLog } from './driver-frame-log.js';
import {
  buildOpenCodePermissionTrustInput,
  describeOpenCodeBinaryMissing,
  isOpenCodeBinaryMissing,
} from './opencode-config-injector.js';
import {
  OpenCodeServeClient,
  OpenCodeServeError,
  type OpenCodeServeTurnHandlers,
  type OpenCodeSessionInfo,
} from './opencode-serve-client.js';
import {
  createOpenCodeSseMapperState,
  mapServeEvent,
  toOpenCodeReply,
  type OpenCodePermissionRecord,
  type OpenCodeSseEvent,
  type OpenCodeTerminal,
} from './opencode-sse-mapper.js';
import {
  abortSignalPromise,
  classifyOpenCodeStartupError,
  finishOpenCodeAborted,
  finishOpenCodeCompleted,
  finishOpenCodeFailed,
  finishOpenCodeFromTerminal,
  finishOpenCodeTimedOut,
  nowOpenCodeIso,
  OPENCODE_STDERR_TAIL_BYTES,
  OPENCODE_STOP_GRACE_MS,
  OpenCodeAbortedError,
  OpenCodePersistentProcess,
  type OpenCodeTerminalOutcome,
  type OpenCodeTurnRuntime,
  readOpenCodeStderrTail,
  usageFromOpenCodeEvent,
} from './opencode-turn-runtime.js';
import { parseSseJson } from './sse-parser.js';

interface OpenCodeServeTurnDeps {
  readonly supervisor: ProcessSupervisor;
  readonly mounter: SessionOverlay;
  readonly broker: PermissionBroker;
  readonly pool: SessionProcessPool<OpenCodePersistentProcess>;
  readonly persistentSessionPool: boolean;
  readonly readyMs: number;
  readonly httpMs: number;
  readonly sessionTimeoutMs?: number;
  readonly username: string;
  readonly liveSecrets: LiveSecretRegistry;
  readonly capabilities: Readonly<DriverCapabilities>;
  readonly onProcessSpawned: DriverProcessSpawnListener | undefined;
}

function buildTrustContext(rt: OpenCodeTurnRuntime): PermissionPolicyContext {
  return {
    cwd: rt.req.cwd,
    trustMode: rt.req.trustMode,
    readOnly: rt.req.readOnly,
    workspaceBound: rt.req.workspaceBound,
    disableAllTools: rt.req.disableAllTools,
    interactiveApproval: true,
    allowPaths: rt.req.allowPaths,
    ...(rt.req.allowedMcpTools !== undefined ? { allowedMcpTools: rt.req.allowedMcpTools } : {}),
    ...(rt.req.subtaskId != null ? { isSubtaskTurn: true } : {}),
  };
}

async function handlePermissionAsked(
  rt: OpenCodeTurnRuntime,
  deps: OpenCodeServeTurnDeps,
  client: OpenCodeServeClient,
  record: OpenCodePermissionRecord,
): Promise<void> {
  if (rt.abortCtl.signal.aborted || rt.abortRequested || rt.timedOut) {
    await client.replyPermission(record.id, 'reject').catch(() => null);
    return;
  }
  const { toolName, category, rawInput, targetPaths, cwdPaths, command } =
    buildOpenCodePermissionTrustInput(record);
  const evaluated = evaluatePermissionPolicy({
    toolName,
    category,
    rawInput,
    ...(command !== undefined ? { command } : {}),
    targetPaths,
    context: buildTrustContext(rt),
  });
  const policy =
    record.permission === 'external_directory' && evaluated.decision === 'allow'
      ? {
          ...evaluated,
          decision: 'ask' as const,
          reason: 'OpenCode external_directory access requires explicit approval.',
        }
      : evaluated;

  let decision: PermissionDecision;
  if (policy.decision === 'allow') {
    decision = 'allow_once';
  } else if (policy.decision === 'deny' || !deps.capabilities.interactiveApproval) {
    decision = 'deny';
  } else {
    const description = buildToolDescription(toolName, {
      targetPaths,
      cwdPaths,
      ...(command !== undefined ? { command } : {}),
    });
    const outcome = await deps.broker.requestApproval({
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      adapterId: 'opencode',
      toolName,
      category,
      description,
      targetPaths,
      ...(command !== undefined ? { command } : {}),
      rawInput,
      processRunId: rt.processRunId,
      workspaceId: rt.req.workspaceId ?? null,
      channelId: rt.req.channelId ?? null,
      subtaskId: rt.req.subtaskId ?? null,
      agentId: rt.req.agentId ?? null,
      signal: rt.abortCtl.signal,
      onEvent: (ev) => {
        rt.queue.push(createCanonicalEvent(ev));
      },
    });
    decision = outcome.decision;
  }
  await client.replyPermission(record.id, toOpenCodeReply(decision)).catch(() => null);
}

export async function executeOpenCodeServeTurn(params: {
  readonly rt: OpenCodeTurnRuntime;
  readonly deps: OpenCodeServeTurnDeps;
  readonly binary: string;
  readonly resumeId: string | undefined;
  readonly model: string | undefined;
  readonly baseline: WorkspaceBaseline | null;
  readonly allowPooledReuse?: boolean;
}): Promise<DriverTurnResult> {
  const { rt, deps, binary, resumeId, model, baseline, allowPooledReuse = true } = params;
  const queue = rt.queue;
  let terminal: OpenCodeTerminal | null = null;
  let terminalWaiters: Array<(t: OpenCodeTerminal) => void> = [];
  let frameLog: DriverFrameLog | null = null;
  let currentSession: string | null = resumeId ?? null;
  const mapperState = createOpenCodeSseMapperState();
  let processExited: ManagedExitResult | null = null;
  let exitWaiters: Array<() => void> = [];
  let sseClosedUnexpectedly = false;
  let sseClosedWaiters: Array<() => void> = [];
  let sseClosedGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let steeringInProgress = false;
  let absorbNextAbortIdle = false;
  let sawSteerIdle = false;
  let sawSteerStatusIdle = false;
  let sawSteerAborted = false;
  let steerIdleWaiter: (() => void) | null = null;
  let steerAbortedWaiter: (() => void) | null = null;

  const clearSseClosedTimer = (): void => {
    if (sseClosedGraceTimer !== undefined) {
      clearTimeout(sseClosedGraceTimer);
      sseClosedGraceTimer = undefined;
    }
  };
  const waitTerminal = async (): Promise<OpenCodeTerminalOutcome> => {
    if (terminal !== null) {
      return { kind: 'terminal', terminal };
    }
    return new Promise<OpenCodeTerminalOutcome>((resolve) => {
      terminalWaiters.push((t) => resolve({ kind: 'terminal', terminal: t }));
    });
  };
  const waitForAbort = async (): Promise<OpenCodeTerminalOutcome> => {
    await abortSignalPromise(rt.abortCtl.signal);
    return { kind: 'aborted' };
  };
  const waitForProcessExit = async (): Promise<OpenCodeTerminalOutcome> => {
    if (processExited === null) {
      await new Promise<void>((resolve) => {
        exitWaiters.push(resolve);
      });
    }
    return { kind: 'process_exited', exit: processExited };
  };
  const waitForSseClosed = async (): Promise<OpenCodeTerminalOutcome> => {
    if (!sseClosedUnexpectedly) {
      await new Promise<void>((resolve) => {
        sseClosedWaiters.push(resolve);
      });
    }
    return { kind: 'sse_closed' };
  };

  const usePool = deps.persistentSessionPool && rt.req.persistentSession !== false;
  const opencodeConfig =
    typeof rt.env['OPENCODE_CONFIG'] === 'string' && rt.env['OPENCODE_CONFIG'].trim().length > 0
      ? rt.env['OPENCODE_CONFIG'].trim()
      : undefined;
  const fingerprint = usePool
    ? computeSessionProcessFingerprint({
        parts: {
          binary,
          cwd: rt.cwd,
          username: deps.username,
          fakeScenario: rt.env['FAKE_OPENCODE_SCENARIO'] ?? null,
          opencodeConfig: opencodeConfig ?? null,
          opencodeConfigContent: rt.env['OPENCODE_CONFIG_CONTENT'] ?? null,
        },
        configFilePaths: [opencodeConfig],
      })
    : '';

  const buildTurnHandlers = (getClient: () => OpenCodeServeClient): OpenCodeServeTurnHandlers => ({
    onSseFrame: (frame) => {
      if (frameLog === null) {
        return;
      }
      const evt = parseSseJson<OpenCodeSseEvent>(frame);
      if (evt === null) {
        return;
      }
      const rawPointer = frameLog.append('sse', evt);
      const mapped = mapServeEvent(evt, rawPointer, {
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
        sessionIdFilter: currentSession,
        state: mapperState,
      });
      if (mapped.kind === 'events') {
        if (mapped.stopReason !== undefined) {
          rt.stopReason = mapped.stopReason;
        }
        for (const ev of mapped.events) {
          if (ev.type === 'text_delta') {
            rt.text += ev.delta;
          } else if (ev.type === 'usage_updated') {
            rt.usage = usageFromOpenCodeEvent(ev);
          }
          queue.push(ev);
        }
      } else if (mapped.kind === 'permission') {
        void handlePermissionAsked(rt, deps, getClient(), mapped.record);
      } else if (mapped.kind === 'terminal') {
        if (
          absorbNextAbortIdle &&
          (mapped.terminal.kind === 'aborted' || mapped.terminal.kind === 'idle')
        ) {
          if (evt.type === 'session.idle') {
            sawSteerIdle = true;
            steerIdleWaiter?.();
          } else if (mapped.terminal.kind === 'idle') {
            sawSteerStatusIdle = true;
            steerAbortedWaiter?.();
          } else {
            sawSteerAborted = true;
            steerAbortedWaiter?.();
          }
          return;
        }
        if (terminal === null) {
          terminal = mapped.terminal;
          clearSseClosedTimer();
          for (const w of terminalWaiters) {
            w(mapped.terminal);
          }
          terminalWaiters = [];
        }
      }
    },
    onSseClosed: () => {
      if (
        terminal !== null ||
        rt.abortRequested ||
        rt.timedOut ||
        sseClosedGraceTimer !== undefined
      ) {
        return;
      }
      sseClosedGraceTimer = setTimeout(() => {
        sseClosedGraceTimer = undefined;
        if (terminal === null && !rt.abortRequested && !rt.timedOut && processExited === null) {
          sseClosedUnexpectedly = true;
          for (const w of sseClosedWaiters) {
            w();
          }
          sseClosedWaiters = [];
        }
      }, 200);
      sseClosedGraceTimer.unref?.();
    },
    onStderrChunk: (chunk) => {
      rt.stderrTail = (rt.stderrTail + chunk.toString('utf8')).slice(-OPENCODE_STDERR_TAIL_BYTES);
    },
    onProcessExit: (exit) => {
      processExited = exit;
      clearSseClosedTimer();
      for (const w of exitWaiters) {
        w();
      }
      exitWaiters = [];
    },
  });

  let pooled: OpenCodePersistentProcess | null =
    usePool && allowPooledReuse && rt.req.forkSession !== true
      ? await deps.pool.acquire(
          rt.req.sessionId,
          fingerprint,
          (entry) => resumeId === undefined || entry.nativeSessionId === resumeId,
        )
      : null;
  const reused = pooled !== null;
  let client: OpenCodeServeClient;

  if (pooled !== null) {
    client = pooled.client;
    const rotated = client.rotateLogs(rt.req.runId);
    currentSession = pooled.nativeSessionId;
    rt.nativeSessionId = sanitizeNativeSessionId(pooled.nativeSessionId);
    rt.processRunId = client.runId;
    rt.logPath = rotated.logPath;
    rt.stderrPath = rotated.stderrPath;
    client.setTurnHandlers(buildTurnHandlers(() => client));
    try {
      deps.onProcessSpawned?.({
        processRunId: client.runId,
        driverRunId: rt.req.runId,
        logPath: rt.logPath ?? '',
        stderrPath: rt.stderrPath ?? '',
      });
    } catch {
      // Observer failures are isolated.
    }
  } else {
    const servePassword = OpenCodeServeClient.generatePassword();
    let createdClient!: OpenCodeServeClient;
    const handlers = buildTurnHandlers(() => createdClient);
    createdClient = new OpenCodeServeClient(
      {
        supervisor: deps.supervisor,
        runId: `${rt.req.runId}_serve`,
        binary,
        cwd: rt.cwd,
        env: rt.env,
        readyTimeoutMs: deps.readyMs,
        httpTimeoutMs: deps.httpMs,
        sessionTimeoutMs: deps.sessionTimeoutMs ?? deps.httpMs,
        graceMs: OPENCODE_STOP_GRACE_MS,
        username: deps.username,
        onSseFrame: handlers.onSseFrame,
        onSseClosed: handlers.onSseClosed,
        onStderrChunk: handlers.onStderrChunk,
        onProcessExit: handlers.onProcessExit,
        onPasswordRetired: deps.liveSecrets.add(servePassword),
      },
      servePassword,
    );
    client = createdClient;

    try {
      await client.start();
    } catch (err) {
      await client.dispose();
      const exited = client.exit;
      rt.exitCode = exited?.exitCode ?? null;
      const exitStderr =
        exited !== null
          ? readOpenCodeStderrTail(exited.stderrPath, client.stderrTail)
          : client.stderrTail;
      const missing =
        isOpenCodeBinaryMissing(err, rt.exitCode, client.stderrTail) ||
        (exited !== null && isOpenCodeBinaryMissing(null, exited.exitCode, exitStderr));
      if (missing) {
        rt.exitCode = null;
        throw new Error(describeOpenCodeBinaryMissing(binary), { cause: err });
      }
      throw classifyOpenCodeStartupError(err, client.stderrTail, binary);
    }

    rt.processRunId = client.runId;
    rt.logPath = client.logPath;
    rt.stderrPath = client.stderrPath;
  }

  let outcome: OpenCodeTerminalOutcome;
  try {
    if (rt.logPath !== null) {
      frameLog = DriverFrameLog.open(rt.logPath);
    }

    if (rt.abortRequested || rt.timedOut) {
      if (reused && pooled !== null) {
        client.clearTurnHandlers();
        await deps.pool.release(rt.req.sessionId, pooled, true);
        pooled = null;
      }
      throw new OpenCodeAbortedError();
    }

    if (reused) {
      await client.ensureFreshEventStream(Math.min(deps.httpMs, 3000));
      const existing = currentSession !== null ? await client.getSession(currentSession) : null;
      if (existing === null) {
        throw new OpenCodeServeError(
          'HTTP_ERROR',
          `Session not found: ${currentSession ?? ''}`,
          404,
        );
      }
    } else {
      await client.startEventStreamAndWaitReady(Math.min(deps.httpMs, 3000));

      let session: OpenCodeSessionInfo;
      if (resumeId !== undefined && rt.req.forkSession === true) {
        session = await client.forkSession(resumeId);
      } else if (resumeId !== undefined) {
        const existing = await client.getSession(resumeId);
        if (existing === null) {
          throw new OpenCodeServeError('HTTP_ERROR', `Session not found: ${resumeId}`, 404);
        }
        session = existing;
      } else {
        session = await client.createSession({ title: rt.req.sessionId });
      }
      currentSession = session.id;
      rt.nativeSessionId = sanitizeNativeSessionId(session.id);
      if (usePool) {
        pooled = new OpenCodePersistentProcess(fingerprint, client, session.id);
        await deps.pool.register(rt.req.sessionId, pooled);
      }
    }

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

    rt.steerImpl = async (prompt: string): Promise<void> => {
      if (
        steeringInProgress ||
        rt.turnFinished ||
        rt.abortRequested ||
        rt.timedOut ||
        !client.isAlive ||
        processExited !== null ||
        currentSession === null
      ) {
        throw new SteerFallbackError('OpenCode serve turn is no longer active for steer.');
      }
      steeringInProgress = true;
      absorbNextAbortIdle = true;
      sawSteerIdle = false;
      sawSteerStatusIdle = false;
      sawSteerAborted = false;
      let resolveIdle!: () => void;
      const idlePromise = new Promise<void>((resolve) => {
        resolveIdle = resolve;
      });
      let resolveAborted!: () => void;
      const abortedPromise = new Promise<void>((resolve) => {
        resolveAborted = resolve;
      });
      steerIdleWaiter = () => {
        resolveIdle();
      };
      steerAbortedWaiter = () => {
        resolveAborted();
      };
      try {
        await client.abortSession(currentSession);
        let steerTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          idlePromise,
          abortedPromise,
          new Promise<void>((resolve) => {
            steerTimer = setTimeout(resolve, 1500);
          }),
        ]);
        if (steerTimer !== undefined) {
          clearTimeout(steerTimer);
        }
        if (!sawSteerIdle && (sawSteerAborted || sawSteerStatusIdle)) {
          let idleGraceTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            idlePromise,
            new Promise<void>((resolve) => {
              idleGraceTimer = setTimeout(resolve, 250);
            }),
          ]);
          if (idleGraceTimer !== undefined) {
            clearTimeout(idleGraceTimer);
          }
        }
        if (rt.abortRequested || rt.timedOut || !client.isAlive || processExited !== null) {
          throw new SteerFallbackError('OpenCode serve became unavailable during steer.');
        }
        absorbNextAbortIdle = false;
        steeringInProgress = false;
        sawSteerIdle = false;
        sawSteerStatusIdle = false;
        sawSteerAborted = false;
        steerIdleWaiter = null;
        steerAbortedWaiter = null;
        terminal = null;
        mapperState.sawBusy = false;
        mapperState.emittedAnyPart = false;
        await client.promptAsync(currentSession, prompt, rt.baseModel, rt.variant);
      } catch (err) {
        absorbNextAbortIdle = false;
        steeringInProgress = false;
        sawSteerIdle = false;
        sawSteerStatusIdle = false;
        sawSteerAborted = false;
        steerIdleWaiter = null;
        steerAbortedWaiter = null;
        if (err instanceof SteerFallbackError) {
          throw err;
        }
        throw new SteerFallbackError(
          err instanceof Error ? err.message : 'OpenCode serve steer failed.',
          { cause: err },
        );
      }
    };

    await client.promptAsync(
      currentSession!,
      rt.req.prompt,
      rt.baseModel,
      rt.variant,
      rt.req.images,
    );
    outcome = await Promise.race([
      waitTerminal(),
      waitForAbort(),
      waitForProcessExit(),
      waitForSseClosed(),
    ]);
    clearSseClosedTimer();
    rt.cancelTimeout?.();
    rt.steerImpl = null;
  } catch (err) {
    clearSseClosedTimer();
    rt.cancelTimeout?.();
    rt.steerImpl = null;
    frameLog?.close();
    await client.dispose();
    if (pooled !== null) {
      await deps.pool.release(rt.req.sessionId, pooled, false);
    }
    const isWarmTransportError =
      reused &&
      !rt.abortRequested &&
      !rt.timedOut &&
      !(
        err instanceof OpenCodeServeError &&
        err.status !== null &&
        err.status >= 400 &&
        err.status < 500
      );
    if (isWarmTransportError) {
      rt.stderrTail = '';
      rt.exitCode = null;
      rt.processRunId = null;
      rt.logPath = null;
      rt.stderrPath = null;
      return executeOpenCodeServeTurn({
        rt,
        deps,
        binary,
        resumeId,
        model,
        baseline,
        allowPooledReuse: false,
      });
    }
    rt.exitCode = client.exit?.exitCode ?? null;
    throw err;
  }

  if (outcome.kind === 'process_exited') {
    const timedOutBeforeDispose = rt.timedOut && !rt.userAborted;
    const abortedBeforeDispose = rt.abortRequested;
    await client.dispose();
    if (pooled !== null) {
      await deps.pool.release(rt.req.sessionId, pooled, false);
    }
    rt.exitCode = client.exit?.exitCode ?? outcome.exit?.exitCode ?? null;
    frameLog?.close();
    if (terminal === null) {
      if (timedOutBeforeDispose) {
        return finishOpenCodeTimedOut(rt);
      }
      if (abortedBeforeDispose) {
        return finishOpenCodeAborted(rt);
      }
      const stderr = readOpenCodeStderrTail(client.stderrPath ?? '', rt.stderrTail).trim();
      const message =
        stderr.length > 0
          ? stderr
          : `opencode serve exited unexpectedly (code ${rt.exitCode ?? 'null'})`;
      const reason = classifyTurnFailure({
        aborted: false,
        timedOut: false,
        message,
        stderr,
        exitCode: rt.exitCode,
      });
      rt.stopReason = 'error';
      return finishOpenCodeFailed(rt, reason, message);
    }
    return finishOpenCodeFromTerminal(rt, deps.mounter, terminal, baseline);
  }

  if (outcome.kind === 'sse_closed') {
    const timedOutBeforeDispose = rt.timedOut && !rt.userAborted;
    const abortedBeforeDispose = rt.abortRequested;
    await client.dispose();
    if (pooled !== null) {
      await deps.pool.release(rt.req.sessionId, pooled, false);
    }
    rt.exitCode = client.exit?.exitCode ?? null;
    frameLog?.close();
    if (terminal !== null) {
      return finishOpenCodeFromTerminal(rt, deps.mounter, terminal, baseline);
    }
    if (timedOutBeforeDispose) {
      return finishOpenCodeTimedOut(rt);
    }
    if (abortedBeforeDispose) {
      return finishOpenCodeAborted(rt);
    }
    rt.stopReason = 'error';
    return finishOpenCodeFailed(rt, 'error', 'opencode serve SSE event stream closed unexpectedly');
  }

  if (outcome.kind === 'aborted') {
    if (currentSession !== null) {
      try {
        await client.abort(currentSession);
      } catch {
        // server may already be gone
      }
    }
    let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      waitTerminal(),
      new Promise<null>((resolve) => {
        abortGraceTimer = setTimeout(() => resolve(null), 1500);
      }),
    ]);
    if (abortGraceTimer !== undefined) {
      clearTimeout(abortGraceTimer);
    }
    await client.dispose();
    if (pooled !== null) {
      await deps.pool.release(rt.req.sessionId, pooled, false);
    }
    rt.exitCode = null;
    frameLog?.close();
    if (rt.timedOut && !rt.userAborted) {
      return finishOpenCodeTimedOut(rt);
    }
    return finishOpenCodeAborted(rt);
  }

  frameLog?.close();
  if (usePool && pooled !== null) {
    if (outcome.terminal.kind === 'idle') {
      const result = await finishOpenCodeCompleted(rt, deps.mounter, baseline);
      const keepWarm = result.status === 'completed' && client.isAlive;
      if (keepWarm) {
        client.clearTurnHandlers();
      }
      await deps.pool.release(rt.req.sessionId, pooled, keepWarm);
      return result;
    }
    await deps.pool.release(rt.req.sessionId, pooled, false);
    rt.exitCode = client.exit?.exitCode ?? null;
    return finishOpenCodeFromTerminal(rt, deps.mounter, outcome.terminal, baseline);
  }

  await client.dispose();
  rt.exitCode = client.exit?.exitCode ?? null;
  return finishOpenCodeFromTerminal(rt, deps.mounter, outcome.terminal, baseline);
}
