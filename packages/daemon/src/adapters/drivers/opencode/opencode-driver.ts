import os from 'node:os';
import type {
  AdapterDoctorStatus,
  CanonicalAgentEvent,
  PermissionDecision,
} from '@agent-delegate/contracts';
import { DEFAULT_DRIVER_CAPABILITIES } from '@agent-delegate/contracts';
import type { SessionOverlayFullPort as SessionOverlay } from '../../../ports/session-overlay.js';
import type { ProcessSupervisorPort as ProcessSupervisor } from '../../../ports/process-supervisor.js';
import {
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
} from '../../../domain/runs/session-and-failure-policy.js';
import {
  withProcessSpawnObserver,
  type DriverProcessSpawnListener,
} from '../_shared/driver-process-info.js';
import { LiveSecretRegistry, processLiveSecrets } from '../../../ports/live-secret-registry.js';
import { AsyncEventQueue } from '../core/event-stream.js';
import type { PermissionBroker } from '../core/permission-broker.js';
import { SessionProcessPool } from '../core/session-process-pool.js';
import {
  type AgentDriver,
  type DriverProbeOptions,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  resolveAdapterBinary,
  SteerFallbackError,
} from '../core/types.js';
import { buildOpenCodeRunArgs, probeOpenCodeAdapter } from './opencode-config-injector.js';
import { executeOpenCodeRunFallback } from './opencode-run-turn.js';
import { OPENCODE_SERVER_USERNAME, splitOpenCodeModelVariant } from './opencode-serve-client.js';
import { executeOpenCodeServeTurn } from './opencode-serve-turn.js';
import {
  finishOpenCodeAborted,
  finishOpenCodeError,
  finishOpenCodeTimedOut,
  isOpenCodeFallbackEligible,
  OpenCodeAbortedError,
  OpenCodePersistentProcess,
  type OpenCodeTurnRuntime,
} from './opencode-turn-runtime.js';

interface OpenCodeDriverOptions {
  readonly supervisor: ProcessSupervisor;
  readonly mounter: SessionOverlay;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly timeouts?: {
    readonly readyMs?: number;
    readonly httpMs?: number;
    readonly probeMs?: number;
  };
  readonly persistentSessionPool?: boolean;
  readonly persistentIdleTtlMs?: number;
  readonly mode?: 'auto' | 'serve' | 'run';
  readonly serverUsername?: string;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly liveSecrets?: LiveSecretRegistry;
}

const OPENCODE_DRIVER_CAPABILITIES = DEFAULT_DRIVER_CAPABILITIES.opencode;

const DEFAULT_READY_MS = 15_000;
const DEFAULT_HTTP_MS = 30_000;
const DEFAULT_PROBE_MS = 10_000;

/** F18 — `opencode` CLI driver: primary `opencode serve` (HTTP REST + SSE), fallback `opencode run --format json`. */
export class OpenCodeDriver implements AgentDriver {
  readonly adapterId = 'opencode' as const;
  readonly capabilities = OPENCODE_DRIVER_CAPABILITIES;

  private readonly supervisor: ProcessSupervisor;
  private readonly mounter: SessionOverlay;
  private readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string | undefined;
  private readonly readyMs: number;
  private readonly httpMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly probeMs: number;
  private readonly mode: 'auto' | 'serve' | 'run';
  private readonly username: string;
  private readonly liveSecrets: LiveSecretRegistry;
  private readonly onProcessSpawned: DriverProcessSpawnListener | undefined;
  private readonly persistentSessionPool: boolean;
  private readonly pool: SessionProcessPool<OpenCodePersistentProcess>;
  private readonly inFlight = new Map<
    string,
    { readonly rt: OpenCodeTurnRuntime; readonly done: Promise<DriverTurnResult> }
  >();

  constructor(options: OpenCodeDriverOptions) {
    this.onProcessSpawned = options.onProcessSpawned;
    this.supervisor =
      options.onProcessSpawned !== undefined
        ? withProcessSpawnObserver(options.supervisor, options.onProcessSpawned)
        : options.supervisor;
    this.mounter = options.mounter;
    this.broker = options.broker;
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir;
    this.readyMs = options.timeouts?.readyMs ?? DEFAULT_READY_MS;
    this.httpMs = options.timeouts?.httpMs ?? DEFAULT_HTTP_MS;
    this.sessionTimeoutMs = options.timeouts?.httpMs ?? 90_000;
    this.probeMs = options.timeouts?.probeMs ?? DEFAULT_PROBE_MS;
    this.mode = options.mode ?? 'auto';
    this.username = options.serverUsername ?? OPENCODE_SERVER_USERNAME;
    this.liveSecrets = options.liveSecrets ?? processLiveSecrets;
    this.persistentSessionPool = options.persistentSessionPool ?? false;
    this.pool = new SessionProcessPool<OpenCodePersistentProcess>(
      options.persistentIdleTtlMs !== undefined
        ? { idleTtlMs: options.persistentIdleTtlMs }
        : undefined,
    );
  }

  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void> {
    const result = this.broker.resolve(requestId, decision, reason);
    if (result.status === 'not_found') {
      return Promise.reject(new Error(`Unknown permission request: ${requestId}`));
    }
    return Promise.resolve();
  }

  async disposeSession(sessionId: string): Promise<void> {
    assertSafeSessionId(sessionId);
    const matching = [...this.inFlight.values()].filter(
      (entry) => entry.rt.req.sessionId === sessionId,
    );
    await Promise.allSettled(
      matching.map(async (entry) => {
        await this.requestAbort(entry.rt, true);
        await entry.done;
      }),
    );
    await this.pool.evict(sessionId);
    this.broker.disposeSession(sessionId, 'opencode session disposed.');
  }

  async disposeAll(): Promise<void> {
    const active = [...this.inFlight.values()];
    await Promise.allSettled(
      active.map(async (entry) => {
        await this.requestAbort(entry.rt, true);
        await entry.done;
      }),
    );
    await this.pool.disposeAll();
  }

  async probe(opts: DriverProbeOptions = {}): Promise<AdapterDoctorStatus> {
    return probeOpenCodeAdapter({
      opts,
      defaultEnv: this.env,
      defaultUserHomeDir: this.userHomeDir,
      defaultProbeMs: this.probeMs,
      capabilities: this.capabilities,
    });
  }

  buildRunArgs(
    resumeId: string | undefined,
    model: string | undefined,
    variant?: string,
    forkSession?: boolean,
    imagePaths?: readonly string[],
  ): string[] {
    return buildOpenCodeRunArgs(resumeId, model, variant, forkSession, imagePaths);
  }

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    assertSafeSessionId(req.sessionId);
    const resumeId =
      req.resumeNativeSessionId !== undefined
        ? assertSafeNativeSessionId(req.resumeNativeSessionId)
        : undefined;
    const rawModel =
      req.model !== undefined ? assertSafeCliFlagValue(req.model, 'model') : undefined;
    if (req.reasoningEffort !== undefined) {
      assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort');
    }
    const split = splitOpenCodeModelVariant(rawModel, req.reasoningEffort);
    const baseModel =
      split.baseModel !== undefined ? assertSafeCliFlagValue(split.baseModel, 'model') : undefined;
    const variant =
      split.variant !== undefined ? assertSafeCliFlagValue(split.variant, 'variant') : undefined;

    const rt: OpenCodeTurnRuntime = {
      req,
      queue: new AsyncEventQueue<CanonicalAgentEvent>(),
      abortCtl: new AbortController(),
      startedAt: Date.now(),
      env: req.env ?? this.env,
      cwd: req.cwd ?? req.sandboxDir ?? os.tmpdir(),
      baseModel,
      variant,
      steerImpl: null,
      isRunFallback: false,
      turnFinished: false,
      nativeSessionId: null,
      text: '',
      usage: undefined,
      stopReason: undefined,
      processRunId: null,
      logPath: null,
      stderrPath: null,
      exitCode: null,
      stderrTail: '',
      timedOut: false,
      abortRequested: false,
      userAborted: false,
    };

    const result = this.runTurn(rt, resumeId, baseModel);
    this.inFlight.set(req.runId, { rt, done: result });
    void result.finally(() => {
      this.inFlight.delete(req.runId);
    });

    return {
      runId: req.runId,
      sessionId: req.sessionId,
      adapterId: 'opencode',
      events: rt.queue,
      result,
      abort: async () => {
        await this.requestAbort(rt, true);
      },
      steer: async (prompt: string) => {
        await this.steerTurn(rt, prompt);
      },
    };
  }

  private async steerTurn(rt: OpenCodeTurnRuntime, prompt: string): Promise<void> {
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new Error('Steer prompt must be a non-empty string.');
    }
    if (
      rt.turnFinished ||
      rt.abortRequested ||
      rt.timedOut ||
      rt.isRunFallback ||
      rt.steerImpl === null
    ) {
      throw new SteerFallbackError('OpenCode turn is not eligible for native mid-flight steer.');
    }
    await rt.steerImpl(prompt);
  }

  private async requestAbort(rt: OpenCodeTurnRuntime, userInitiated: boolean): Promise<void> {
    rt.abortRequested = true;
    if (userInitiated) {
      rt.userAborted = true;
    }
    if (!rt.abortCtl.signal.aborted) {
      rt.abortCtl.abort(
        new OpenCodeAbortedError(userInitiated ? 'Turn aborted by caller.' : 'Turn timed out.'),
      );
    }
    this.broker.expirePendingForRun(rt.req.runId, 'Turn aborted before permission was resolved.');
  }

  private async runTurn(
    rt: OpenCodeTurnRuntime,
    resumeId: string | undefined,
    model: string | undefined,
  ): Promise<DriverTurnResult> {
    const signal = rt.req.signal;
    const onExternalAbort = (): void => {
      void this.requestAbort(rt, true);
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        rt.abortRequested = true;
        rt.userAborted = true;
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    if (rt.req.timeoutMs !== undefined) {
      timeoutHandle = setTimeout(() => {
        rt.timedOut = true;
        void this.requestAbort(rt, false);
      }, rt.req.timeoutMs);
      rt.cancelTimeout = () => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
      };
    }

    try {
      const resolved = resolveAdapterBinary('opencode', {
        binaryPath: rt.req.binaryPath,
        env: rt.env,
      });
      if (rt.timedOut && !rt.userAborted) {
        return finishOpenCodeTimedOut(rt);
      }
      if (rt.abortRequested) {
        return finishOpenCodeAborted(rt);
      }
      const suppliedBaseline = rt.req.getPrecomputedBaseline?.() ?? rt.req.precomputedBaseline;
      const baseline =
        rt.req.workspaceBound !== false && rt.req.cwd
          ? suppliedBaseline != null
            ? (suppliedBaseline as Awaited<ReturnType<SessionOverlay['captureWorkspaceBaseline']>>)
            : await this.mounter.captureWorkspaceBaseline(rt.req.cwd, {
                requireGitRepo: false,
                ...(rt.req.skipNestedGitScan !== undefined
                  ? { skipNestedGitScan: rt.req.skipNestedGitScan }
                  : {}),
              })
          : null;
      if (rt.timedOut && !rt.userAborted) {
        return finishOpenCodeTimedOut(rt);
      }
      if (rt.abortRequested) {
        return finishOpenCodeAborted(rt);
      }

      const serveDeps = {
        supervisor: this.supervisor,
        mounter: this.mounter,
        broker: this.broker,
        pool: this.pool,
        persistentSessionPool: this.persistentSessionPool,
        readyMs: this.readyMs,
        httpMs: this.httpMs,
        sessionTimeoutMs: this.sessionTimeoutMs,
        username: this.username,
        liveSecrets: this.liveSecrets,
        capabilities: this.capabilities,
        onProcessSpawned: this.onProcessSpawned,
      };

      try {
        if (this.mode === 'run') {
          return await executeOpenCodeRunFallback({
            rt,
            supervisor: this.supervisor,
            mounter: this.mounter,
            binary: resolved.binary,
            resumeId,
            model,
            baseline,
          });
        }
        return await executeOpenCodeServeTurn({
          rt,
          deps: serveDeps,
          binary: resolved.binary,
          resumeId,
          model,
          baseline,
        });
      } catch (err) {
        if (rt.timedOut && !rt.userAborted) {
          return finishOpenCodeTimedOut(rt);
        }
        if (err instanceof OpenCodeAbortedError || rt.abortRequested) {
          return finishOpenCodeAborted(rt);
        }
        if (this.mode === 'serve' || !isOpenCodeFallbackEligible(err)) {
          return finishOpenCodeError(rt, err, resolved.binary);
        }
        rt.stderrTail = '';
        rt.exitCode = null;
        rt.processRunId = null;
        rt.logPath = null;
        rt.stderrPath = null;
        try {
          return await executeOpenCodeRunFallback({
            rt,
            supervisor: this.supervisor,
            mounter: this.mounter,
            binary: resolved.binary,
            resumeId,
            model,
            baseline,
          });
        } catch (fallbackErr) {
          if (rt.timedOut && !rt.userAborted) {
            return finishOpenCodeTimedOut(rt);
          }
          if (fallbackErr instanceof OpenCodeAbortedError || rt.abortRequested) {
            return finishOpenCodeAborted(rt);
          }
          return finishOpenCodeError(rt, fallbackErr, resolved.binary);
        }
      }
    } finally {
      rt.turnFinished = true;
      rt.steerImpl = null;
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (signal !== undefined) {
        signal.removeEventListener('abort', onExternalAbort);
      }
      this.inFlight.delete(rt.req.runId);
      this.broker.expirePendingForRun(rt.req.runId, 'opencode turn ended.');
    }
  }
}
