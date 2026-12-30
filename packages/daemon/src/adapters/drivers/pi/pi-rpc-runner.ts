import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import type { CanonicalAgentEvent, TurnFailureReason } from '@agent-delegate/contracts';
import type { WorkspaceBaselinePort as WorkspaceBaseline } from '../../../ports/session-overlay.js';
import type { OversizedLineInfo, StdoutLineFrame } from '../../../ports/process-supervisor.js';
import type { ManagedProcessHandle } from '../../../ports/process-supervisor.js';
import type { DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import { readTailOfFile, type StderrTail } from '../_shared/driver-utils.js';
import {
  type AsyncEventQueue,
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  classifyTurnFailure,
  createCanonicalEvent,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  type PermissionBroker,
} from '../core/index.js';
import {
  buildPiRpcArgs,
  computePiPoolFingerprint,
  type DriverMounter,
  type DriverSupervisor,
  filterPiSessionStatePaths,
  PI_ABORT_MESSAGE,
  type PiTurnPlan,
} from './pi-config-injector.js';
import {
  checkPiPooledProcessHealth,
  PiPooledProcess,
  type PiPoolSlotTracker,
  removeDirBestEffort,
} from './pi-pooled-process.js';
import type { PiRpcState } from './pi-rpc-approval.js';
import { materializeVerifiedAsset } from './pi-rpc-assets.js';
import {
  LEGACY_WRITABLE_ENV,
  type PiRpcCertification,
  type PiRpcFlags,
  transportFromHandle,
} from './pi-rpc-capability-probe.js';
import { PiRpcProcess } from './pi-rpc-process.js';
import { PiRpcTurnRuntime, type PiRpcTimeouts, type PiRpcTurnOutcome } from './pi-rpc-turn.js';

interface PiRpcTurnContext {
  readonly req: DriverTurnRequest;
  readonly plan: PiTurnPlan;
  readonly sessionId: string;
  readonly slotKey: string;
  readonly usePool: boolean;
  readonly enableMcp: boolean;
  readonly cert: PiRpcCertification;
  readonly baseline: WorkspaceBaseline | null;
  readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
  readonly startedAtMs: number;
  readonly stderrTail: StderrTail;
  readonly supervisor: DriverSupervisor;
  readonly mounter?: DriverMounter;
  readonly broker: PermissionBroker;
  readonly poolSlots: PiPoolSlotTracker;
  readonly rpcTimeouts: PiRpcTimeouts;
  readonly assetDir: string;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly now: () => string;
  readonly finish: (result: DriverTurnResult, terminal: CanonicalAgentEvent | null) => void;
  readonly failWithError: (err: unknown, exitCode: number | null) => void;
  readonly abortResult: () => DriverTurnResult;
  readonly abortTerminal: () => CanonicalAgentEvent;
  readonly isAborted: () => boolean;
  readonly publishSpawnOutcome: (h: ManagedProcessHandle | null) => void;
  readonly pushTurnStartedOnce: () => void;
  readonly setHandle: (h: ManagedProcessHandle | null) => void;
  readonly setRuntime: (rt: PiRpcTurnRuntime | null) => void;
}

function messageOrAbortDefault(message: string | null): string {
  return message !== null && message.trim().length > 0 ? message : PI_ABORT_MESSAGE;
}

async function spawnPiRpcPooledProcess(opts: {
  readonly c: PiRpcTurnContext;
  readonly fingerprint: string;
  readonly env: NodeJS.ProcessEnv;
  readonly flags: PiRpcFlags;
  readonly enableMcp: boolean;
}): Promise<PiPooledProcess | null> {
  const { c, fingerprint, env, flags, enableMcp } = opts;
  const { req, plan, sessionId, slotKey } = c;
  const runId = req.runId;
  const t = c.rpcTimeouts;
  const privateDir = path.join(c.assetDir, `${runId}-${crypto.randomBytes(3).toString('hex')}`);
  const cleanup = (): void => removeDirBestEffort(privateDir);

  let hookPath: string;
  try {
    hookPath = materializeVerifiedAsset({ name: 'approval-hook.mjs', privateDir });
  } catch (err) {
    c.publishSpawnOutcome(null);
    cleanup();
    c.failWithError(err, null);
    return null;
  }

  let args: string[];
  try {
    args = buildPiRpcArgs(req, plan, flags, hookPath, { enableMcp });
  } catch (err) {
    c.publishSpawnOutcome(null);
    cleanup();
    c.failWithError(err, null);
    return null;
  }

  const proc = new PiRpcProcess();
  let pooled: PiPooledProcess | null = null;
  const earlyStderr: Buffer[] = [];
  let handle: ManagedProcessHandle;
  try {
    handle = await c.supervisor.spawnManaged({
      runId,
      command: plan.binary,
      args,
      cwd: plan.cwd,
      env,
      graceMs: t.graceMs,
      onStdoutLine: (frame: StdoutLineFrame) => proc.ingestFrame(frame),
      onOversizedStdoutLine: (info: OversizedLineInfo) => proc.ingestOversized(info),
      onStderrChunk: (chunk: Buffer) => {
        if (pooled !== null) {
          pooled.dispatchStderr(chunk);
        } else if (earlyStderr.length < 64) {
          earlyStderr.push(chunk);
        }
      },
    });
  } catch (err) {
    proc.abandon();
    c.publishSpawnOutcome(null);
    cleanup();
    c.failWithError(err, null);
    return null;
  }

  proc.attach(transportFromHandle(handle));
  pooled = new PiPooledProcess({
    fingerprint,
    slotKey,
    sessionId,
    handle,
    proc,
    exitWaitMs: t.exitWaitMs,
    graceMs: t.graceMs,
    cleanupAssets: cleanup,
    onClosingStart: (key, promise) => c.poolSlots.registerSlotClosing(key, promise),
  });
  for (const chunk of earlyStderr) {
    pooled.dispatchStderr(chunk);
  }
  pooled.setStderrSink((chunk: Buffer) => c.stderrTail.append(chunk));
  return pooled;
}

async function finishPiRpcOutcome(
  c: PiRpcTurnContext,
  runtime: PiRpcTurnRuntime,
  pooled: PiPooledProcess,
  logPath: string,
  stderrPath: string,
  usePool: boolean,
  markPoolFinalized: () => void,
  outcome: PiRpcTurnOutcome,
): Promise<void> {
  const { req, plan, sessionId, slotKey } = c;
  const runId = req.runId;
  const proc = pooled.proc;
  const nativeSessionId = runtime.nativeState?.nativeSessionId ?? pooled.nativeSessionId ?? null;
  const snapshot = runtime.parser.snapshot();
  const usage = runtime.parser.usage();
  const stopReason = runtime.parser.stopReason() ?? undefined;
  const normalizedStop = stopReason?.trim().toLowerCase();
  const piErrorMessage = runtime.parser.errorMessage();
  const durationMs = Date.now() - c.startedAtMs;

  const fail = (
    status: DriverTurnTerminalStatus,
    reason: TurnFailureReason,
    message: string,
    extra: {
      readonly policyFailureKind?: 'permission_denied' | 'ungated_tool_execution';
      readonly outOfScopePaths?: readonly string[];
    } = {},
  ): void => {
    const exitCode = proc.exit?.exitCode ?? null;
    c.finish(
      {
        runId,
        sessionId,
        adapterId: 'pi',
        status,
        nativeSessionId,
        processRunId: pooled.processRunId,
        logPath,
        stderrPath,
        text: snapshot.text,
        ...(stopReason !== undefined ? { stopReason } : {}),
        durationMs,
        exitCode,
        failureReason: reason,
        errorMessage: message,
        ...(usage !== null ? { usage } : {}),
        ...extra,
      },
      createCanonicalEvent({
        type: 'turn_failed',
        runId,
        sessionId,
        timestamp: c.now(),
        ...(nativeSessionId !== null ? { nativeSessionId } : {}),
        reason,
        message,
        exitCode,
      }),
    );
  };

  const evictAndClose = async (): Promise<void> => {
    markPoolFinalized();
    await runtime.finalize();
    await c.poolSlots.releaseTurnProcess(slotKey, pooled, usePool, false);
    c.setRuntime(null);
    c.setHandle(null);
  };

  const readStderr = (): string => readTailOfFile(stderrPath, c.stderrTail.value).trim();
  const withStderr = (m: string): string => {
    const stderr = readStderr();
    return stderr.length > 0 ? `${m} | stderr: ${stderr.slice(-400)}` : m;
  };

  switch (outcome.kind) {
    case 'handshake_failed':
      await evictAndClose();
      fail('failed', 'error', withStderr(outcome.message));
      return;
    case 'closed':
      await evictAndClose();
      fail('failed', 'error', withStderr(outcome.message));
      return;
    case 'prompt_rejected':
      await evictAndClose();
      fail('failed', 'error', outcome.message);
      return;
    case 'terminated':
      await evictAndClose();
      if (outcome.cause === 'user') {
        fail('aborted', 'aborted', PI_ABORT_MESSAGE);
      } else if (outcome.cause === 'timeout') {
        fail('timed_out', 'error', `Pi turn timed out after ${String(req.timeoutMs ?? '?')}ms.`);
      } else {
        fail(
          'failed',
          'error',
          outcome.message,
          outcome.policyFailureKind !== undefined
            ? { policyFailureKind: outcome.policyFailureKind }
            : {},
        );
      }
      return;
    case 'settled':
      if (outcome.aborted) {
        await evictAndClose();
        fail('aborted', 'aborted', PI_ABORT_MESSAGE);
        return;
      }
      break;
    case 'handled':
      break;
  }

  if (outcome.kind === 'settled') {
    const stopIsError =
      normalizedStop === 'error' || normalizedStop === 'length' || piErrorMessage !== null;
    if (stopIsError) {
      await evictAndClose();
      const stderr = readStderr();
      const exit = proc.exit;
      const message = piErrorMessage ?? `Pi reported stopReason "${stopReason ?? 'unknown'}".`;
      const reason = classifyTurnFailure({
        aborted: false,
        stopReason,
        message,
        stderr,
        exitCode: exit?.exitCode ?? null,
        signal: exit?.signal ?? null,
      });
      fail('failed', reason, message);
      return;
    }
    if (normalizedStop !== undefined && /^(?:aborted|cancelled|canceled)$/.test(normalizedStop)) {
      await evictAndClose();
      fail('aborted', 'aborted', messageOrAbortDefault(piErrorMessage));
      return;
    }
  }

  if (!usePool) {
    await evictAndClose();
  } else {
    await runtime.waitForTurnTasks();
  }

  let allowPathsVerified = false;
  let verifiedChangedPaths: readonly string[] | undefined;
  if (c.mounter !== undefined && c.baseline !== null && req.workspaceBound !== false) {
    let outOfScope: readonly string[] = [];
    try {
      const verification = await c.mounter.verifyAllowPaths(
        plan.cwd,
        c.baseline,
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
      if (usePool) {
        await evictAndClose();
      }
      fail(
        'failed',
        'error',
        `Post-turn workspace verification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    if (outOfScope.length > 0) {
      if (usePool) {
        await evictAndClose();
      }
      fail('failed', 'error', `Out-of-scope workspace edits detected: ${outOfScope.join(', ')}`, {
        outOfScopePaths: outOfScope,
      });
      return;
    }
  }

  if (usePool) {
    if (c.isAborted() || pooled.corrupted || proc.closed) {
      await evictAndClose();
      if (c.isAborted()) {
        fail('aborted', 'aborted', PI_ABORT_MESSAGE);
      } else {
        fail(
          'failed',
          'error',
          withStderr('Pi RPC process became unhealthy before turn completion.'),
        );
      }
      return;
    }
    pooled.nativeSessionId = nativeSessionId;
    c.setRuntime(null);
    c.setHandle(null);
    runtime.detachForPool();
    pooled.parkIdle();
    markPoolFinalized();
    await c.poolSlots.releaseTurnProcess(slotKey, pooled, true, true);
  }

  if (outcome.kind === 'settled' && usage !== null) {
    c.queue.push(
      createCanonicalEvent({
        type: 'usage_updated',
        runId,
        sessionId,
        timestamp: c.now(),
        ...usage,
      }),
    );
  }

  const exitCode = proc.exit?.exitCode ?? null;
  const completedUsage: DriverTurnUsage | undefined =
    outcome.kind === 'settled' ? (usage ?? undefined) : undefined;
  c.finish(
    {
      runId,
      sessionId,
      adapterId: 'pi',
      status: 'completed',
      nativeSessionId,
      processRunId: pooled.processRunId,
      logPath,
      stderrPath,
      text: outcome.kind === 'settled' ? snapshot.text : '',
      ...(stopReason !== undefined && outcome.kind === 'settled' ? { stopReason } : {}),
      durationMs,
      exitCode,
      ...(completedUsage !== undefined ? { usage: completedUsage } : {}),
      ...(allowPathsVerified ? { allowPathsVerified: true, verifiedChangedPaths } : {}),
    },
    createCanonicalEvent({
      type: 'turn_completed',
      runId,
      sessionId,
      timestamp: c.now(),
      nativeSessionId: nativeSessionId ?? '',
      ...(stopReason !== undefined && outcome.kind === 'settled' ? { stopReason } : {}),
      durationMs,
    }),
  );
}

export async function executePiRpcTurn(c: PiRpcTurnContext): Promise<void> {
  const { req, plan, sessionId, slotKey, usePool, enableMcp, cert } = c;
  const runId = req.runId;
  const t = c.rpcTimeouts;
  const flags = cert.flags;
  const env: NodeJS.ProcessEnv = { ...plan.env, PI_OFFLINE: '1' };
  delete env[LEGACY_WRITABLE_ENV];

  const resumeId =
    req.resumeNativeSessionId !== undefined
      ? assertSafeNativeSessionId(req.resumeNativeSessionId)
      : undefined;

  let pooled: PiPooledProcess | null = null;
  let reused = false;
  let initialState: PiRpcState | null = null;

  if (usePool) {
    await c.poolSlots.evictOtherSessionSlots(sessionId, slotKey);
    let fingerprint: string;
    try {
      if (req.model !== undefined) {
        assertSafeCliFlagValue(req.model, 'model');
      }
      if (req.reasoningEffort !== undefined) {
        assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort');
      }
      if (req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0) {
        assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', {
          allowLeadingDash: true,
          allowMultiline: true,
        });
      }
      fingerprint = computePiPoolFingerprint({
        certKey: cert.key,
        binary: plan.binary,
        plan,
        slotKey,
        sessionId,
        req,
        env,
        flags,
        enableMcp,
      });
    } catch (err) {
      c.publishSpawnOutcome(null);
      c.failWithError(err, null);
      return;
    }

    if (req.forkSession === true) {
      await c.poolSlots.pool.evict(slotKey);
    } else {
      pooled = await c.poolSlots.pool.acquire(
        slotKey,
        fingerprint,
        (entry) => resumeId === undefined || entry.nativeSessionId === resumeId,
      );
    }

    if (pooled !== null) {
      const probeRotated = pooled.handle.rotateLogs?.(
        `pi_probe_${crypto.randomBytes(6).toString('hex')}`,
      );
      const probeLogDir = probeRotated !== undefined ? path.dirname(probeRotated.logPath) : null;
      const health = await checkPiPooledProcessHealth({
        pooled,
        plannedSessionPath: plan.sessionPath,
        resumeId,
        rpcTimeouts: t,
      });
      if (!health.ok || c.isAborted()) {
        await c.poolSlots.pool.release(slotKey, pooled, false);
        removeDirBestEffort(probeLogDir);
        pooled = null;
        if (c.isAborted()) {
          c.publishSpawnOutcome(null);
          c.finish(c.abortResult(), c.abortTerminal());
          return;
        }
      } else {
        const rotated = pooled.rotateLogs(runId);
        removeDirBestEffort(probeLogDir);
        try {
          c.onProcessSpawned?.({
            processRunId: pooled.processRunId,
            driverRunId: runId,
            logPath: rotated.logPath,
            stderrPath: rotated.stderrPath,
          });
        } catch {
          // Observer failures are isolated.
        }
        pooled.setStderrSink((chunk: Buffer) => c.stderrTail.append(chunk));
        reused = true;
        initialState = health.state;
      }
    }

    if (pooled === null) {
      const pendingClose = c.poolSlots.getPendingSlotClose(slotKey);
      if (pendingClose !== undefined) {
        await pendingClose.catch(() => {});
      }
      if (c.isAborted()) {
        c.publishSpawnOutcome(null);
        c.finish(c.abortResult(), c.abortTerminal());
        return;
      }
      pooled = await spawnPiRpcPooledProcess({
        c,
        fingerprint,
        env,
        flags,
        enableMcp,
      });
      if (pooled === null) {
        return;
      }
      c.poolSlots.trackSessionSlotKey(sessionId, slotKey);
      await c.poolSlots.pool.register(slotKey, pooled);
    }
  } else {
    if (c.poolSlots.pool.has(slotKey)) {
      await c.poolSlots.pool.evict(slotKey);
    }
    const pendingClose = c.poolSlots.getPendingSlotClose(slotKey);
    if (pendingClose !== undefined) {
      await pendingClose.catch(() => {});
    }
    if (c.isAborted()) {
      c.publishSpawnOutcome(null);
      c.finish(c.abortResult(), c.abortTerminal());
      return;
    }
    pooled = await spawnPiRpcPooledProcess({
      c,
      fingerprint: '',
      env,
      flags,
      enableMcp,
    });
    if (pooled === null) {
      return;
    }
  }

  const activeProcess = pooled;
  const proc = activeProcess.proc;
  const handle = activeProcess.handle;
  const activeLogPath = activeProcess.logPath;
  const activeStderrPath = activeProcess.stderrPath;

  const runtime = new PiRpcTurnRuntime({
    process: proc,
    broker: c.broker,
    runId,
    sessionId,
    processRunId: activeProcess.processRunId,
    policyContext: {
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      ...(req.trustMode !== undefined ? { trustMode: req.trustMode } : {}),
      readOnly: req.readOnly === true,
      workspaceBound: req.workspaceBound !== false,
      disableAllTools: req.disableAllTools === true,
      interactiveApproval: true,
      ...(req.allowPaths !== undefined ? { allowPaths: req.allowPaths } : {}),
      ...(req.allowedMcpTools !== undefined ? { allowedMcpTools: req.allowedMcpTools } : {}),
      ...(req.subtaskId != null ? { isSubtaskTurn: true } : {}),
    },
    workspaceId: req.workspaceId ?? null,
    channelId: req.channelId ?? null,
    subtaskId: req.subtaskId ?? null,
    agentId: req.agentId ?? null,
    plannedSessionPath: plan.sessionPath,
    timeouts: t,
    emit: (ev) => c.queue.push(ev),
    now: c.now,
  });
  if (reused && initialState !== null) {
    runtime.seedVerifiedState(initialState);
  }

  c.setRuntime(runtime);
  c.setHandle(handle);
  c.publishSpawnOutcome(handle);
  c.pushTurnStartedOnce();

  if (c.isAborted()) {
    c.setRuntime(null);
    c.setHandle(null);
    await runtime.abort('user').catch(() => {});
    await c.poolSlots.releaseTurnProcess(slotKey, activeProcess, usePool, false).catch(() => {});
    c.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
    c.finish(c.abortResult(), c.abortTerminal());
    return;
  }

  let timer: ReturnType<typeof setTimeout> | null =
    req.timeoutMs !== undefined
      ? setTimeout(() => {
          void runtime.abort('timeout');
        }, req.timeoutMs)
      : null;
  timer?.unref?.();

  let finalizedPool = false;
  const markPoolFinalized = (): void => {
    finalizedPool = true;
  };

  try {
    if (!reused) {
      const hs = await runtime.handshake();
      if (hs.ok && !c.isAborted()) {
        runtime.submitPrompt(
          req.prompt,
          req.images?.map((img) => ({
            type: 'image',
            mimeType: img.mimeType,
            data: readFileSync(img.filePath).toString('base64'),
          })),
        );
      } else if (hs.ok) {
        void runtime.abort('user');
      }
    } else {
      runtime.submitPrompt(
        req.prompt,
        req.images?.map((img) => ({
          type: 'image',
          mimeType: img.mimeType,
          data: readFileSync(img.filePath).toString('base64'),
        })),
      );
    }
    const outcome = await runtime.outcome;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    await finishPiRpcOutcome(
      c,
      runtime,
      activeProcess,
      activeLogPath,
      activeStderrPath,
      usePool,
      markPoolFinalized,
      outcome,
    );
  } catch (err) {
    c.setRuntime(null);
    c.setHandle(null);
    if (!finalizedPool) {
      finalizedPool = true;
      await runtime.finalize().catch(() => {});
      await c.poolSlots.releaseTurnProcess(slotKey, activeProcess, usePool, false).catch(() => {});
    }
    c.failWithError(err, null);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    c.setRuntime(null);
    c.setHandle(null);
    if (!finalizedPool) {
      await runtime.finalize().catch(() => {});
      await c.poolSlots.releaseTurnProcess(slotKey, activeProcess, usePool, false).catch(() => {});
    }
    c.broker.expirePendingForRun(runId, 'Turn finished before permission was resolved.');
  }
}
