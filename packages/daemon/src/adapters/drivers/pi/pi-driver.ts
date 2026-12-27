import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type AdapterDoctorStatus,
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  type DriverCapabilities,
  type PermissionDecision,
} from '@agent-delegate/contracts';
import { ensurePrivateDirectory } from '../../../config/index.js';
import type { WorkspaceBaselinePort as WorkspaceBaseline } from '../../../ports/session-overlay.js';
import type { ManagedProcessHandle } from '../../../ports/process-supervisor.js';
import {
  withProcessSpawnObserver,
  type DriverProcessSpawnListener,
} from '../_shared/driver-process-info.js';
import { getAmbientProbeAbortSignal, probeCliVersion } from '../../../config/probe-runner.js';
import { looksLikeAuthFile, StderrTail } from '../_shared/driver-utils.js';
import {
  AsyncEventQueue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
  createCanonicalEvent,
  type DriverExecutionMode,
  type DriverProbeOptions,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type PermissionBroker,
  resolveAdapterBinary,
} from '../core/index.js';
import {
  buildPiTurnPlan,
  DEFAULT_PI_GRACE_MS,
  type DriverMounter,
  type DriverSupervisor,
  ensurePlannerPiMcpConfigIfMissing,
  hasConfiguredPiMcpServers,
  listPiModels,
  PI_ABORT_MESSAGE,
  PI_CODING_AGENT_DIR_ENV,
  type PiSupportedFlags,
  type PiTurnPlan,
} from './pi-config-injector.js';
import { executePiJsonLegacyTurn } from './pi-json-turn.js';
import { PI_SLOT_GATE_CAP_MS, PiPoolSlotTracker, raceWithCap } from './pi-pooled-process.js';
import type { PiRpcCertification, PiRpcCertifier } from './pi-rpc-capability-probe.js';
import {
  certifyPiRpc,
  LEGACY_WRITABLE_ENV,
  PiRpcCertificationCache,
} from './pi-rpc-capability-probe.js';
import { canonicalPiSessionKey } from './pi-rpc-protocol.js';
import { executePiRpcTurn } from './pi-rpc-runner.js';
import {
  DEFAULT_PI_RPC_TIMEOUTS,
  type PiRpcTimeouts,
  type PiRpcTurnRuntime,
} from './pi-rpc-turn.js';
import { PiSessionLock } from './pi-session-lock.js';
import { PiStreamParser } from './pi-stream-parser.js';

export interface PiDriverOptions {
  readonly supervisor: DriverSupervisor;
  readonly mounter?: DriverMounter;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly assetDir?: string;
  readonly rpcCertifier?: PiRpcCertifier;
  readonly rpcTimeouts?: Partial<PiRpcTimeouts>;
  readonly persistentSessionPool?: boolean;
  readonly persistentIdleTtlMs?: number;
}

export const PI_DRIVER_CAPABILITIES: Readonly<DriverCapabilities> = DEFAULT_DRIVER_CAPABILITIES.pi;

export class PiDriver {
  readonly adapterId = 'pi' as const;
  readonly capabilities: Readonly<DriverCapabilities> = PI_DRIVER_CAPABILITIES;
  readonly supportsSessionSlotAcquired = true;

  private readonly supervisor: DriverSupervisor;
  private readonly mounter?: DriverMounter;
  readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string;
  private readonly now: () => string;

  private readonly inFlight = new Map<
    string,
    {
      readonly sessionId: string | undefined;
      readonly abort: () => Promise<void>;
      readonly done: Promise<void>;
      readonly isLive?: (requestId: string) => boolean;
    }
  >();
  private readonly flagCache = new Map<string, PiSupportedFlags>();
  private readonly sessionLock = new PiSessionLock();
  private readonly certCache: PiRpcCertificationCache;
  private readonly baseSupervisor: DriverSupervisor;
  private readonly onProcessSpawned?: DriverProcessSpawnListener;
  private readonly assetDir: string;
  private readonly rpcTimeouts: PiRpcTimeouts;
  private readonly persistentSessionPool: boolean;
  private readonly poolSlots: PiPoolSlotTracker;

  constructor(options: PiDriverOptions) {
    this.baseSupervisor = options.supervisor;
    this.certCache = new PiRpcCertificationCache(options.rpcCertifier ?? certifyPiRpc);
    this.assetDir =
      options.assetDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'agent-delegate-pi-assets-'));
    this.rpcTimeouts = { ...DEFAULT_PI_RPC_TIMEOUTS, ...(options.rpcTimeouts ?? {}) };
    this.persistentSessionPool = options.persistentSessionPool === true;
    this.poolSlots = new PiPoolSlotTracker(options.persistentIdleTtlMs);
    this.onProcessSpawned = options.onProcessSpawned;
    this.supervisor =
      options.onProcessSpawned !== undefined
        ? withProcessSpawnObserver(options.supervisor, options.onProcessSpawned)
        : options.supervisor;
    if (options.mounter !== undefined) {
      this.mounter = options.mounter;
    }
    this.broker = options.broker;
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir ?? os.homedir();
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async probe(opts: DriverProbeOptions = {}): Promise<AdapterDoctorStatus> {
    const env = opts.env ?? this.env;
    const resolved = resolveAdapterBinary('pi', { binaryPath: opts.binaryPath, env });
    const probeCwd = opts.cwd ?? os.tmpdir();
    let capabilities: Readonly<DriverCapabilities> = Object.freeze({ ...PI_DRIVER_CAPABILITIES });

    const probe = await probeCliVersion({
      binary: resolved.binary,
      env,
      cwd: probeCwd,
      timeoutMs: opts.timeoutMs,
    });
    if (!probe.ok || getAmbientProbeAbortSignal()?.aborted === true) {
      return {
        adapterId: 'pi',
        capabilities,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        error: probe.ok ? 'Probe aborted.' : probe.error,
      };
    }

    const home = opts.userHomeDir ?? this.userHomeDir;
    const piAgentDir = env[PI_CODING_AGENT_DIR_ENV] ?? path.join(home, '.pi', 'agent');
    const authStatus = looksLikeAuthFile(path.join(piAgentDir, 'auth.json'));
    const availableModels = await listPiModels(resolved.binary, env, probeCwd);

    try {
      const cert = await this.certCache.get({
        supervisor: this.baseSupervisor,
        binary: resolved.binary,
        env,
        budgetMs: opts.timeoutMs ?? 15_000,
        ...(getAmbientProbeAbortSignal() !== undefined
          ? { signal: getAmbientProbeAbortSignal()! }
          : {}),
      });
      capabilities = Object.freeze({
        ...PI_DRIVER_CAPABILITIES,
        interactiveApproval: cert.certified,
        persistentProcess: this.persistentSessionPool && cert.certified,
        mcpStdio: cert.certified && cert.mcpSupported,
        mcpStreamableHttp: cert.certified && cert.mcpSupported,
      });
    } catch {
      // Certification failure leaves frozen capabilities uncertified.
    }

    return {
      adapterId: 'pi',
      capabilities,
      installed: true,
      executablePath: resolved.binary,
      version: probe.version,
      authStatus,
      credentialSource: piAgentDir,
      availableModels,
    };
  }

  isPermissionRequestLive(requestId: string): boolean {
    for (const entry of this.inFlight.values()) {
      if (entry.isLive?.(requestId) === true) {
        return true;
      }
    }
    return false;
  }

  private async resolveExecutionMode(
    req: DriverTurnRequest,
    plan: PiTurnPlan,
    usePool: boolean,
    enableMcp: boolean,
  ): Promise<
    | { readonly kind: 'json'; readonly diagnostic?: string }
    | { readonly kind: 'rpc'; readonly cert: PiRpcCertification }
    | { readonly kind: 'fail'; readonly message: string }
  > {
    if (plan.policyMode !== 'writable' && !usePool && !enableMcp) {
      return { kind: 'json' };
    }
    const cert = await this.certCache.get({
      supervisor: this.baseSupervisor,
      binary: plan.binary,
      env: plan.env,
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });
    return this.decideFromCert(req, plan, cert, enableMcp);
  }

  private decideFromCert(
    req: DriverTurnRequest,
    plan: PiTurnPlan,
    cert: PiRpcCertification,
    enableMcp: boolean,
  ):
    | { readonly kind: 'json'; readonly diagnostic?: string }
    | { readonly kind: 'rpc'; readonly cert: PiRpcCertification }
    | { readonly kind: 'fail'; readonly message: string } {
    if (cert.certified) {
      if (enableMcp && !cert.mcpSupported) {
        return {
          kind: 'fail',
          message:
            'Pi built-in MCP (builtin:mcp) is not certified for this binary. Upgrade Pi (reference: @earendil-works/pi-coding-agent 1.9.1+).',
        };
      }
      return { kind: 'rpc', cert };
    }
    if (enableMcp) {
      const reasons = cert.reasons.join('; ') || 'not certified';
      return {
        kind: 'fail',
        message:
          `Pi RPC approval is not certified for this binary: ${reasons}. ` +
          'Pi built-in MCP turns require certified RPC + builtin:mcp; upgrade Pi (reference: @earendil-works/pi-coding-agent 1.9.1+).',
      };
    }
    if (plan.policyMode !== 'writable') {
      return { kind: 'json' };
    }
    const reasons = cert.reasons.join('; ') || 'not certified';
    const strict = req.trustMode === 'strict';
    const compat = this.env[LEGACY_WRITABLE_ENV] === '1';
    if (!strict && compat) {
      return {
        kind: 'json',
        diagnostic: `json-legacy: Pi RPC approval is not certified (${reasons}); running WITHOUT interactive approval because ${LEGACY_WRITABLE_ENV}=1 was set at daemon startup.`,
      };
    }
    return {
      kind: 'fail',
      message:
        `Pi RPC approval is not certified for this binary: ${reasons}. ` +
        `Writable Pi turns require native approval; upgrade Pi (reference: @earendil-works/pi-coding-agent 1.9.1)` +
        (strict
          ? '. Strict trust never falls back to an unapproved mode.'
          : `, or start the daemon with ${LEGACY_WRITABLE_ENV}=1 to accept json-legacy (no approvals).`),
    };
  }

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    const sessionId = assertSafeSessionId(req.sessionId);
    if (req.resumeNativeSessionId !== undefined) {
      assertSafeNativeSessionId(req.resumeNativeSessionId);
    }
    const env = req.env ?? this.env;
    const plan = buildPiTurnPlan(req, { env });
    const preAborted = req.signal?.aborted === true;

    if (!preAborted) {
      try {
        fs.mkdirSync(path.dirname(plan.agentDir), { recursive: true });
        ensurePrivateDirectory(plan.agentDir);
        ensurePlannerPiMcpConfigIfMissing(req, plan);
      } catch (err) {
        throw new Error(
          `PiDriver could not prepare the session directory "${plan.agentDir}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }

    const queue = new AsyncEventQueue<CanonicalAgentEvent>();
    const startedAtMs = Date.now();
    const stderrTail = new StderrTail();
    const parser = new PiStreamParser();
    const runId = req.runId;

    let resolveResult!: (result: DriverTurnResult) => void;
    const resultPromise = new Promise<DriverTurnResult>((resolve) => {
      resolveResult = resolve;
    });
    resultPromise.catch(() => {});

    const eventBase = (): { runId: string; sessionId: string; timestamp: string } => ({
      runId,
      sessionId,
      timestamp: this.now(),
    });

    let turnStartedPushed = false;
    const pushTurnStartedOnce = (): void => {
      if (turnStartedPushed) {
        return;
      }
      turnStartedPushed = true;
      queue.push(createCanonicalEvent({ type: 'turn_started', ...eventBase(), adapterId: 'pi' }));
    };

    let handleRef: ManagedProcessHandle | null = null;
    let rpcRuntime: PiRpcTurnRuntime | null = null;
    let releaseSlot: (() => void) | null = null;
    const queueAbort = new AbortController();
    let execMode: DriverExecutionMode | undefined;
    let execDiag: string | undefined;
    let abortRequested = false;
    let abortPromise: Promise<void> | null = null;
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

    let settled = false;
    const doAbort = (): Promise<void> => {
      abortRequested = true;
      if (settled) {
        return Promise.resolve();
      }
      if (abortPromise !== null) {
        return abortPromise;
      }
      abortPromise = (async () => {
        queueAbort.abort();
        this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
        const rt = rpcRuntime;
        if (rt !== null) {
          await rt.abort('user').catch(() => {});
          return;
        }
        const live = handleRef;
        if (live !== null) {
          await live.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
          return;
        }
        const spawned = await spawnOutcome;
        if (spawned !== null) {
          await spawned.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
        }
      })();
      return abortPromise;
    };

    const finish = (result: DriverTurnResult, terminal: CanonicalAgentEvent | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      handleRef = null;
      rpcRuntime = null;
      pushTurnStartedOnce();
      if (terminal !== null) {
        queue.push(terminal);
      }
      this.inFlight.delete(runId);
      removeSignalListener?.();
      removeSignalListener = null;
      resolveResult(
        execMode !== undefined
          ? {
              ...result,
              executionMode: execMode,
              ...(execDiag !== undefined ? { executionDiagnostic: execDiag } : {}),
            }
          : result,
      );
      const rel = releaseSlot;
      releaseSlot = null;
      if (rel !== null) {
        void raceWithCap(req.sessionSlotReleaseGate ?? Promise.resolve(), PI_SLOT_GATE_CAP_MS).then(
          rel,
        );
      }
      queue.complete();
    };

    const failWithError = (err: unknown, exitCode: number | null): void => {
      const message = err instanceof Error ? err.message : String(err);
      const nativeSessionId = parser.nativeSessionId();
      finish(
        {
          runId,
          sessionId,
          adapterId: 'pi',
          status: 'failed',
          nativeSessionId,
          processRunId: handleRef?.runId ?? null,
          logPath: handleRef?.logPath ?? null,
          stderrPath: handleRef?.stderrPath ?? null,
          text: parser.snapshot().text,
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
          message: message.length > 0 ? message : 'Pi turn failed.',
          exitCode,
        }),
      );
    };

    const abortResult = (): DriverTurnResult => ({
      runId,
      sessionId,
      adapterId: 'pi',
      status: 'aborted',
      nativeSessionId: parser.nativeSessionId(),
      processRunId: handleRef?.runId ?? null,
      logPath: handleRef?.logPath ?? null,
      stderrPath: handleRef?.stderrPath ?? null,
      text: parser.snapshot().text,
      durationMs: Date.now() - startedAtMs,
      exitCode: null,
      failureReason: 'aborted',
      errorMessage: PI_ABORT_MESSAGE,
    });

    const abortTerminal = (): CanonicalAgentEvent => {
      const nativeSessionId = parser.nativeSessionId();
      return createCanonicalEvent({
        type: 'turn_failed',
        ...eventBase(),
        ...(nativeSessionId !== null ? { nativeSessionId } : {}),
        reason: 'aborted',
        message: PI_ABORT_MESSAGE,
      });
    };

    const isAborted = (): boolean => abortRequested || req.signal?.aborted === true;

    const run = async (): Promise<void> => {
      let baseline: WorkspaceBaseline | null = null;

      if (isAborted()) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }

      const slotKey = canonicalPiSessionKey(plan.sessionPath);
      releaseSlot = this.sessionLock.tryAcquire(slotKey);
      if (releaseSlot === null) {
        try {
          releaseSlot = await this.sessionLock.acquire(slotKey, queueAbort.signal);
        } catch {
          abortRequested = true;
          publishSpawnOutcome(null);
          finish(abortResult(), abortTerminal());
          return;
        }
      }
      if (isAborted()) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }
      if (req.onSessionSlotAcquired !== undefined) {
        try {
          await req.onSessionSlotAcquired();
        } catch (err) {
          publishSpawnOutcome(null);
          failWithError(err, null);
          return;
        }
      }

      try {
        if (this.mounter !== undefined && req.workspaceBound !== false) {
          const suppliedBaseline = req.getPrecomputedBaseline?.() ?? req.precomputedBaseline;
          baseline =
            suppliedBaseline != null
              ? (suppliedBaseline as WorkspaceBaseline)
              : await this.mounter.captureWorkspaceBaseline(plan.cwd, {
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

      if (isAborted()) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }

      const enableMcp =
        req.disableAllTools !== true &&
        (req.mcpSessionRole === 'planner' || hasConfiguredPiMcpServers(plan.agentDir));
      const usePool = this.persistentSessionPool && req.persistentSession !== false;
      const needsRpcCheck = plan.policyMode === 'writable' || usePool || enableMcp;
      let flagsDecision: Awaited<ReturnType<PiDriver['resolveExecutionMode']>>;
      const cachedCert = needsRpcCheck
        ? this.certCache.peek({ binary: plan.binary, env: plan.env })
        : null;
      if (!needsRpcCheck) {
        flagsDecision = { kind: 'json' };
      } else if (cachedCert !== null) {
        flagsDecision = this.decideFromCert(req, plan, cachedCert, enableMcp);
      } else {
        try {
          flagsDecision = await this.resolveExecutionMode(req, plan, usePool, enableMcp);
        } catch (err) {
          flagsDecision = {
            kind: 'fail',
            message: `Pi RPC certification failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      if (isAborted()) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }
      if (flagsDecision.kind === 'fail') {
        publishSpawnOutcome(null);
        failWithError(new Error(flagsDecision.message), null);
        return;
      }
      if (flagsDecision.kind === 'rpc') {
        execMode = 'rpc-hook';
        await executePiRpcTurn({
          req,
          plan,
          sessionId,
          slotKey,
          usePool,
          enableMcp,
          cert: flagsDecision.cert,
          baseline,
          queue,
          startedAtMs,
          stderrTail,
          supervisor: this.supervisor,
          ...(this.mounter !== undefined ? { mounter: this.mounter } : {}),
          broker: this.broker,
          poolSlots: this.poolSlots,
          rpcTimeouts: this.rpcTimeouts,
          assetDir: this.assetDir,
          ...(this.onProcessSpawned !== undefined
            ? { onProcessSpawned: this.onProcessSpawned }
            : {}),
          now: this.now,
          finish,
          failWithError,
          abortResult,
          abortTerminal,
          isAborted,
          publishSpawnOutcome,
          pushTurnStartedOnce,
          setHandle: (h) => {
            handleRef = h;
          },
          setRuntime: (rt) => {
            rpcRuntime = rt;
          },
        });
        return;
      }
      execMode = 'json-legacy';
      execDiag = flagsDecision.diagnostic;

      await executePiJsonLegacyTurn({
        req,
        env,
        plan,
        sessionId,
        supervisor: this.supervisor,
        ...(this.mounter !== undefined ? { mounter: this.mounter } : {}),
        broker: this.broker,
        flagCache: this.flagCache,
        baseline,
        queue,
        parser,
        stderrTail,
        startedAtMs,
        now: this.now,
        isAborted,
        markAborted: () => {
          abortRequested = true;
        },
        setHandle: (h) => {
          handleRef = h;
        },
        publishSpawnOutcome,
        pushTurnStartedOnce,
        finish,
        failWithError,
        abortResult,
        abortTerminal,
      });
    };

    if (req.signal !== undefined) {
      const signal = req.signal;
      const onAbort = (): void => {
        void doAbort();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      removeSignalListener = () => signal.removeEventListener('abort', onAbort);
    }

    const handle: DriverTurnHandle = {
      runId,
      sessionId,
      adapterId: 'pi',
      events: queue,
      result: resultPromise,
      abort: doAbort,
    };
    this.inFlight.set(runId, {
      sessionId,
      abort: doAbort,
      done: resultPromise.then(
        () => undefined,
        () => undefined,
      ),
      isLive: (id: string) => rpcRuntime?.isPermissionRequestLive(id) === true,
    });
    void run().catch((err: unknown) => {
      publishSpawnOutcome(null);
      failWithError(err, null);
    });
    return handle;
  }

  async resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void> {
    if (
      decision === 'allow_session' &&
      !(this.broker.hasPending(requestId) && this.isPermissionRequestLive(requestId))
    ) {
      this.broker.expire(requestId, 'Permission request is no longer live.');
      return;
    }
    this.broker.resolve(requestId, decision, reason);
  }

  async disposeSession(sessionId: string): Promise<void> {
    const matching = [...this.inFlight.values()].filter((entry) => entry.sessionId === sessionId);
    await Promise.allSettled(
      matching.map(async (entry) => {
        await entry.abort();
        await entry.done;
      }),
    );
    await this.poolSlots.evictSessionSlots(sessionId);
    this.broker.disposeSession(sessionId, 'Session disposed.');
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.inFlight.values()];
    await Promise.allSettled(
      entries.map(async (entry) => {
        await entry.abort();
        await entry.done;
      }),
    );
    await this.poolSlots.disposeAll();
  }
}
