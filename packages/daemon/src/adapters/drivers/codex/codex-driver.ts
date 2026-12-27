import crypto from 'node:crypto';
import os from 'node:os';
import type {
  AdapterDoctorStatus,
  CanonicalAgentEvent,
  PermissionDecision,
  QuotaSnapshot,
  ReasoningEffort,
  TrustMode,
} from '@agent-delegate/contracts';
import { resolveCodexAuthJsonPath } from '../../../domain/runs/codex-quota-policy.js';
import {
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
} from '../../../domain/runs/session-and-failure-policy.js';
import type { SessionOverlayFullPort as SessionOverlay } from '../../../ports/session-overlay.js';
import type { ProcessSupervisorPort as ProcessSupervisor } from '../../../ports/process-supervisor.js';
import {
  type DriverProcessSpawnListener,
  withProcessSpawnObserver,
} from '../_shared/driver-process-info.js';
import { looksLikeAuthFile } from '../_shared/driver-utils.js';
import { runProbeCommand } from '../../../config/probe-runner.js';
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
import { CodexAppServerClient, toQuotaSnapshot } from './codex-app-server-client.js';
import {
  AbortedError,
  type CodexPersistentProcess,
  FallbackSignalError,
  runCodexAppServerTurn,
} from './codex-app-server-turn.js';
import {
  buildCodexExecArgs,
  CODEX_DRIVER_CAPABILITIES,
  CODEX_KNOWN_MODELS,
  isCodexBinaryMissing,
  parseCodexVersion,
  readConfiguredCodexModel,
} from './codex-config-injector.js';
import {
  type CodexTurnRuntime,
  finishCodexAborted,
  finishCodexError,
  finishCodexTimedOut,
  nowIso,
  runCodexExecFallback,
} from './codex-exec-turn.js';
import { JsonRpcRequestError } from './jsonrpc-lines.js';

interface CodexDriverOptions {
  readonly supervisor: ProcessSupervisor;
  readonly mounter: SessionOverlay;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly timeouts?: {
    readonly initializeMs?: number;
    readonly quotaMs?: number;
    readonly probeMs?: number;
    readonly requestMs?: number;
  };
  readonly persistentSessionPool?: boolean;
  readonly persistentIdleTtlMs?: number;
  readonly mode?: 'auto' | 'app-server' | 'exec';
  readonly onProcessSpawned?: DriverProcessSpawnListener;
}

const DEFAULT_INITIALIZE_MS = 10_000;
const DEFAULT_REQUEST_MS = 30_000;
const DEFAULT_QUOTA_MS = 10_000;
const DEFAULT_PROBE_MS = 10_000;

export class CodexDriver implements AgentDriver {
  readonly adapterId = 'codex' as const;
  readonly capabilities = CODEX_DRIVER_CAPABILITIES;

  private readonly supervisor: ProcessSupervisor;
  private readonly mounter: SessionOverlay;
  private readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string | undefined;
  private readonly initializeMs: number;
  private readonly requestMs: number;
  private readonly quotaMs: number;
  private readonly probeMs: number;
  private readonly mode: 'auto' | 'app-server' | 'exec';
  private readonly onProcessSpawned: DriverProcessSpawnListener | undefined;
  private readonly persistentSessionPool: boolean;
  private readonly pool: SessionProcessPool<CodexPersistentProcess>;
  private readonly inFlight = new Map<
    string,
    { readonly rt: CodexTurnRuntime; readonly done: Promise<DriverTurnResult> }
  >();

  constructor(options: CodexDriverOptions) {
    this.onProcessSpawned = options.onProcessSpawned;
    this.supervisor =
      options.onProcessSpawned !== undefined
        ? withProcessSpawnObserver(options.supervisor, options.onProcessSpawned)
        : options.supervisor;
    this.mounter = options.mounter;
    this.broker = options.broker;
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir;
    this.initializeMs = options.timeouts?.initializeMs ?? DEFAULT_INITIALIZE_MS;
    this.requestMs = options.timeouts?.requestMs ?? DEFAULT_REQUEST_MS;
    this.quotaMs = options.timeouts?.quotaMs ?? DEFAULT_QUOTA_MS;
    this.probeMs = options.timeouts?.probeMs ?? DEFAULT_PROBE_MS;
    this.mode = options.mode ?? 'auto';
    this.persistentSessionPool = options.persistentSessionPool ?? false;
    this.pool = new SessionProcessPool<CodexPersistentProcess>(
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
    this.broker.disposeSession(sessionId, 'codex session disposed.');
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
    const env = opts.env ?? this.env;
    const resolved = resolveAdapterBinary('codex', { binaryPath: opts.binaryPath, env });
    const base: AdapterDoctorStatus = {
      adapterId: 'codex',
      installed: false,
      executablePath: null,
      version: null,
      authStatus: 'unknown',
      credentialSource: '~/.codex/auth.json',
      availableModels: [],
      capabilities: this.capabilities,
    };
    const probeRes = await runProbeCommand({
      binary: resolved.binary,
      args: ['--version'],
      env,
      cwd: opts.cwd ?? os.tmpdir(),
      timeoutMs: opts.timeoutMs ?? this.probeMs,
      maxBytes: 1024 * 1024,
    });
    if (!probeRes.ok) {
      return { ...base, error: `codex --version failed: ${probeRes.error ?? probeRes.code}` };
    }
    const stdout = probeRes.stdout;
    const home = opts.userHomeDir ?? this.userHomeDir ?? os.homedir();
    const codexHomeSet =
      typeof env['CODEX_HOME'] === 'string' && env['CODEX_HOME'].trim().length > 0;
    const authJsonPath = resolveCodexAuthJsonPath(env, home);
    const defaultAuthSource = codexHomeSet ? '$CODEX_HOME/auth.json' : '~/.codex/auth.json';
    const hasAuthJson = looksLikeAuthFile(authJsonPath) === 'authenticated';
    const hasApiKey =
      typeof env['OPENAI_API_KEY'] === 'string' && env['OPENAI_API_KEY'].trim().length > 0;
    const authStatus = hasAuthJson || hasApiKey ? 'authenticated' : 'unauthenticated';
    const credentialSource = hasAuthJson
      ? defaultAuthSource
      : hasApiKey
        ? 'OPENAI_API_KEY'
        : defaultAuthSource;
    const configuredModel = readConfiguredCodexModel(env, home);
    const availableModels: string[] = [];
    if (configuredModel !== null) {
      availableModels.push(configuredModel);
    }
    if (authStatus === 'authenticated') {
      for (const known of CODEX_KNOWN_MODELS) {
        if (!availableModels.includes(known)) {
          availableModels.push(known);
        }
      }
    }
    const status: AdapterDoctorStatus = {
      ...base,
      installed: true,
      executablePath: resolved.binary,
      version: parseCodexVersion(stdout),
      authStatus,
      credentialSource,
      availableModels,
    };
    if (opts.includeQuota) {
      try {
        const quota = await this.readQuota({ binary: resolved.binary, env, cwd: opts.cwd });
        if (quota !== null) {
          return { ...status, quota };
        }
      } catch {
        // Quota is best-effort in the doctor; omit it on failure.
      }
    }
    return status;
  }

  async readQuota(opts: {
    binary: string;
    env: NodeJS.ProcessEnv;
    cwd?: string;
  }): Promise<QuotaSnapshot | null> {
    const runId = `probe_codex_${crypto.randomBytes(6).toString('hex')}`;
    const client = new CodexAppServerClient({
      supervisor: this.supervisor,
      runId,
      binary: opts.binary,
      cwd: opts.cwd ?? os.tmpdir(),
      env: opts.env,
      initializeTimeoutMs: this.quotaMs,
      requestTimeoutMs: this.quotaMs,
      graceMs: 1000,
      onNotification: () => {},
      onServerRequest: () => {},
    });
    try {
      await client.start();
      const wire = await client.readRateLimits();
      return toQuotaSnapshot('codex', wire, nowIso()) as QuotaSnapshot;
    } catch (err) {
      if (isCodexBinaryMissing(err, null, client.stderrTail)) {
        return null;
      }
      throw err;
    } finally {
      await client.close(500);
    }
  }

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    assertSafeSessionId(req.sessionId);
    const resumeId =
      req.resumeNativeSessionId !== undefined
        ? assertSafeNativeSessionId(req.resumeNativeSessionId)
        : undefined;
    const model = req.model !== undefined ? assertSafeCliFlagValue(req.model, 'model') : undefined;
    const reasoningEffort =
      req.reasoningEffort !== undefined
        ? (assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort') as ReasoningEffort)
        : undefined;

    const queue = new AsyncEventQueue<CanonicalAgentEvent>();
    const rt: CodexTurnRuntime = {
      req,
      queue,
      abortCtl: new AbortController(),
      startedAt: Date.now(),
      env: req.env ?? this.env,
      cwd: req.cwd ?? req.sandboxDir ?? os.tmpdir(),
      reasoningEffort,
      activeClient: null,
      activeThreadId: null,
      activeTurnId: null,
      isExecFallback: false,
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
      interruptSent: false,
    };

    const result = this.runTurn(rt, resumeId, model);
    this.inFlight.set(req.runId, { rt, done: result });
    void result.finally(() => {
      this.inFlight.delete(req.runId);
    });

    return {
      runId: req.runId,
      sessionId: req.sessionId,
      adapterId: 'codex',
      events: queue,
      result,
      abort: async () => {
        await this.requestAbort(rt, true);
      },
      steer: async (prompt: string) => {
        await this.steerTurn(rt, prompt);
      },
    };
  }

  buildExecArgs(
    resumeId: string | undefined,
    model: string | undefined,
    cwd: string | undefined,
    reasoningEffort?: ReasoningEffort,
    policy?: {
      readonly trustMode?: TrustMode;
      readonly readOnly?: boolean;
      readonly disableAllTools?: boolean;
      readonly workspaceBound?: boolean;
      readonly platform?: NodeJS.Platform;
      readonly imagePaths?: readonly string[];
    },
  ): string[] {
    return buildCodexExecArgs(resumeId, model, cwd, reasoningEffort, policy);
  }

  private async steerTurn(rt: CodexTurnRuntime, prompt: string): Promise<void> {
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new Error('Steer prompt must be a non-empty string.');
    }
    const client = rt.activeClient;
    const threadId = rt.activeThreadId;
    const turnId = rt.activeTurnId;
    if (
      rt.turnFinished ||
      rt.abortRequested ||
      rt.timedOut ||
      rt.isExecFallback ||
      client === null ||
      !client.isAlive ||
      threadId === null ||
      turnId === null
    ) {
      throw new SteerFallbackError('Codex turn is not eligible for native mid-flight steer.');
    }
    try {
      await client.steerTurn({ threadId, expectedTurnId: turnId, prompt });
    } catch (err) {
      throw new SteerFallbackError(
        err instanceof Error
          ? err.message
          : 'Codex turn/steer failed; falling back to abort-and-resume.',
        { cause: err },
      );
    }
  }

  private async requestAbort(rt: CodexTurnRuntime, userInitiated: boolean): Promise<void> {
    rt.abortRequested = true;
    if (userInitiated) {
      rt.userAborted = true;
    }
    if (!rt.abortCtl.signal.aborted) {
      rt.abortCtl.abort(
        new AbortedError(userInitiated ? 'Turn aborted by caller.' : 'Turn timed out.'),
      );
    }
    this.broker.expirePendingForRun(rt.req.runId, 'Turn aborted before permission was resolved.');
  }

  private resetProcessState(rt: CodexTurnRuntime): void {
    rt.stderrTail = '';
    rt.exitCode = null;
    rt.processRunId = null;
    rt.logPath = null;
    rt.stderrPath = null;
  }

  private isFallbackEligible(err: unknown): boolean {
    if (err instanceof FallbackSignalError) {
      return true;
    }
    if (err instanceof JsonRpcRequestError) {
      return (
        err.code === 'METHOD_NOT_FOUND' || err.code === 'TIMEOUT' || err.code === 'TRANSPORT_CLOSED'
      );
    }
    return false;
  }

  private async runTurn(
    rt: CodexTurnRuntime,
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
    }

    const appServerDeps = {
      supervisor: this.supervisor,
      mounter: this.mounter,
      broker: this.broker,
      initializeMs: this.initializeMs,
      requestMs: this.requestMs,
      persistentSessionPool: this.persistentSessionPool,
      pool: this.pool,
      ...(this.onProcessSpawned !== undefined ? { onProcessSpawned: this.onProcessSpawned } : {}),
      resetProcessState: (target: CodexTurnRuntime) => this.resetProcessState(target),
    };

    try {
      const resolved = resolveAdapterBinary('codex', {
        binaryPath: rt.req.binaryPath,
        env: rt.env,
      });
      if (rt.timedOut && !rt.userAborted) {
        return finishCodexTimedOut(rt);
      }
      if (rt.abortRequested) {
        return finishCodexAborted(rt, null);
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
        return finishCodexTimedOut(rt);
      }
      if (rt.abortRequested) {
        return finishCodexAborted(rt, null);
      }

      try {
        if (this.mode === 'exec') {
          return await runCodexExecFallback({
            rt,
            supervisor: this.supervisor,
            mounter: this.mounter,
            binary: resolved.binary,
            resumeId,
            model,
            baseline,
          });
        }
        return await runCodexAppServerTurn(
          appServerDeps,
          rt,
          resolved.binary,
          resumeId,
          model,
          baseline,
        );
      } catch (err) {
        if (rt.timedOut && !rt.userAborted) {
          return finishCodexTimedOut(rt);
        }
        if (err instanceof AbortedError || rt.abortRequested) {
          return finishCodexAborted(rt, null);
        }
        if (this.mode === 'app-server' || !this.isFallbackEligible(err)) {
          return finishCodexError(rt, err, resolved.binary);
        }
        this.resetProcessState(rt);
        try {
          return await runCodexExecFallback({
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
            return finishCodexTimedOut(rt);
          }
          if (fallbackErr instanceof AbortedError || rt.abortRequested) {
            return finishCodexAborted(rt, null);
          }
          return finishCodexError(rt, fallbackErr, resolved.binary);
        }
      }
    } finally {
      rt.turnFinished = true;
      rt.activeTurnId = null;
      rt.activeClient = null;
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (signal !== undefined) {
        signal.removeEventListener('abort', onExternalAbort);
      }
      this.inFlight.delete(rt.req.runId);
      this.broker.expirePendingForRun(rt.req.runId, 'codex turn ended.');
    }
  }
}
