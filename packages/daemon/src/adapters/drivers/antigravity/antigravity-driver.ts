import os from 'node:os';
import type {
  AdapterDoctorStatus,
  CanonicalAgentEvent,
  PermissionDecision,
} from '@agent-delegate/contracts';
import type { SessionOverlayFullPort as SessionOverlay } from '../../../ports/session-overlay.js';
import type { ProcessSupervisorPort as ProcessSupervisor } from '../../../ports/process-supervisor.js';
import {
  type DriverProcessSpawnListener,
  withProcessSpawnObserver,
} from '../_shared/driver-process-info.js';
import { runProbeCommand } from '../../../config/probe-runner.js';
import {
  type AgentDriver,
  AsyncEventQueue,
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
  type DriverProbeOptions,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type PermissionBroker,
  SessionProcessPool,
} from '../core/index.js';
import {
  ANTIGRAVITY_DRIVER_CAPABILITIES,
  buildAntigravityChildEnv,
  firstNonEmptyLine,
  isAntigravityAuthErrorText,
  parseAgyModelsOutput,
  readAntigravityCliSettings,
  resolveAntigravityBinary,
} from './antigravity-config-injector.js';
import {
  type ActiveAntigravityTurnState,
  type AntigravityPersistentProcess,
  type AntigravityTurnRunnerDeps,
  runAntigravityTurnImpl,
} from './antigravity-turn-runner.js';

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

export interface AntigravityDriverOptions {
  readonly supervisor: Pick<ProcessSupervisor, 'spawnManaged'>;
  readonly mounter?: Pick<SessionOverlay, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  readonly persistentSessionPool?: boolean;
  readonly persistentIdleTtlMs?: number;
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  readonly detectSystemProxy?: () => string | null;
}

export class AntigravityDriver implements AgentDriver {
  readonly adapterId = 'antigravity' as const;
  readonly capabilities = ANTIGRAVITY_DRIVER_CAPABILITIES;

  private readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string | undefined;
  private readonly pool: SessionProcessPool<AntigravityPersistentProcess>;
  private readonly detectSystemProxy: (() => string | null) | undefined;
  private readonly turnDeps: AntigravityTurnRunnerDeps;
  private readonly inFlight = new Map<string, ActiveAntigravityTurnState>();

  constructor(options: AntigravityDriverOptions) {
    const supervisor =
      options.onProcessSpawned !== undefined
        ? withProcessSpawnObserver(options.supervisor, options.onProcessSpawned)
        : options.supervisor;
    this.broker = options.broker;
    this.env = options.env ?? process.env;
    this.userHomeDir = options.userHomeDir;
    const now = options.now ?? (() => new Date().toISOString());
    const persistentSessionPool = options.persistentSessionPool === true;
    this.pool = new SessionProcessPool<AntigravityPersistentProcess>({
      ...(options.persistentIdleTtlMs !== undefined
        ? { idleTtlMs: options.persistentIdleTtlMs }
        : {}),
    });
    this.detectSystemProxy = options.detectSystemProxy;
    this.turnDeps = {
      supervisor,
      ...(options.mounter !== undefined ? { mounter: options.mounter } : {}),
      broker: this.broker,
      env: this.env,
      ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
      now,
      persistentSessionPool,
      pool: this.pool,
      ...(options.onProcessSpawned !== undefined
        ? { onProcessSpawned: options.onProcessSpawned }
        : {}),
      ...(options.detectSystemProxy !== undefined
        ? { detectSystemProxy: options.detectSystemProxy }
        : {}),
    };
  }

  async probe(opts?: DriverProbeOptions): Promise<AdapterDoctorStatus> {
    const baseEnv = opts?.env ?? this.env;
    const home =
      opts?.userHomeDir ??
      this.userHomeDir ??
      baseEnv['USERPROFILE'] ??
      baseEnv['HOME'] ??
      os.homedir();
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const cwd = opts?.cwd ?? os.tmpdir();
    const binary = resolveAntigravityBinary({
      ...(opts?.binaryPath !== undefined ? { binaryPath: opts.binaryPath } : {}),
      env: baseEnv,
      userHomeDir: home,
    });
    const childEnv = buildAntigravityChildEnv(baseEnv, {
      userHomeDir: home,
      ...(this.detectSystemProxy !== undefined
        ? { detectSystemProxy: this.detectSystemProxy }
        : {}),
    });

    const versionRes = await runProbeCommand({
      binary,
      args: ['--version'],
      env: childEnv,
      cwd,
      timeoutMs,
    });
    if (!versionRes.ok) {
      return {
        adapterId: 'antigravity',
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        credentialSource: null,
        availableModels: [],
        capabilities: { ...this.capabilities },
        error: versionRes.error ?? `agy --version failed (${versionRes.code})`,
      };
    }

    const versionMatch = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(versionRes.stdout);
    const version = versionMatch?.[1] ?? firstNonEmptyLine(versionRes.stdout);
    const settings = readAntigravityCliSettings(home);

    const modelsRes = await runProbeCommand({
      binary,
      args: ['models'],
      env: childEnv,
      cwd,
      timeoutMs: Math.min(timeoutMs, 15_000),
    });

    const parsedModels = modelsRes.ok ? parseAgyModelsOutput(modelsRes.stdout) : [];
    const availableModels = [...parsedModels];
    if (settings.model !== null && !availableModels.includes(settings.model)) {
      availableModels.unshift(settings.model);
    }

    const hasGeminiApiKey =
      settings.modelProvider === 'gemini' &&
      typeof childEnv['GEMINI_API_KEY'] === 'string' &&
      childEnv['GEMINI_API_KEY'].trim().length > 0;
    const hasAdc = childEnv['AGY_ADC_AUTH']?.trim().toLowerCase() === 'true';

    let authStatus: AdapterDoctorStatus['authStatus'];
    let credentialSource: string | null = null;
    let error: string | undefined;

    if (modelsRes.ok && parsedModels.length > 0) {
      authStatus = 'authenticated';
      credentialSource = hasGeminiApiKey
        ? 'env:GEMINI_API_KEY'
        : hasAdc
          ? 'env:AGY_ADC_AUTH'
          : 'cli:keyring';
    } else if (hasGeminiApiKey) {
      authStatus = 'authenticated';
      credentialSource = 'env:GEMINI_API_KEY';
    } else {
      const combined = `${modelsRes.stderr ?? ''}\n${modelsRes.stdout ?? ''}`.trim();
      if (isAntigravityAuthErrorText(combined)) {
        authStatus = 'unauthenticated';
        if (
          /\b(?:eof|tls|ssl|handshake|timeout|timed out|econnrefused|econnreset|enotfound|proxy|network)\b/i.test(
            combined,
          )
        ) {
          error = firstNonEmptyLine(combined) ?? undefined;
        }
      } else if (!modelsRes.ok) {
        authStatus = 'unknown';
        error =
          firstNonEmptyLine(combined) ?? modelsRes.error ?? `agy models failed (${modelsRes.code})`;
      } else {
        authStatus = 'unknown';
      }
    }

    return {
      adapterId: 'antigravity',
      installed: true,
      executablePath: binary,
      version,
      authStatus,
      credentialSource,
      availableModels,
      capabilities: { ...this.capabilities },
      ...(error !== undefined ? { error } : {}),
    };
  }

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    assertSafeSessionId(req.sessionId);
    if (req.resumeNativeSessionId !== undefined) {
      assertSafeNativeSessionId(req.resumeNativeSessionId);
    }
    if (req.model !== undefined) {
      assertSafeCliFlagValue(req.model, 'model');
    }
    if (req.reasoningEffort !== undefined) {
      assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort');
    }

    const queue = new AsyncEventQueue<CanonicalAgentEvent>();
    const abortCtl = new AbortController();
    const state: ActiveAntigravityTurnState = {
      req,
      abortCtl,
      client: null,
      acpSessionId: null,
      abortRequested: false,
      timedOut: false,
    };
    this.inFlight.set(req.runId, state);

    const onExternalAbort = (): void => {
      state.abortRequested = true;
      abortCtl.abort();
      if (state.client !== null && state.acpSessionId !== null) {
        void state.client.cancel(state.acpSessionId);
      }
    };
    if (req.signal !== undefined) {
      if (req.signal.aborted) {
        onExternalAbort();
      } else {
        req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const resultPromise = runAntigravityTurnImpl(this.turnDeps, req, queue, state).finally(() => {
      this.inFlight.delete(req.runId);
      if (req.signal !== undefined) {
        req.signal.removeEventListener('abort', onExternalAbort);
      }
      queue.complete();
    });

    return {
      runId: req.runId,
      sessionId: req.sessionId,
      adapterId: 'antigravity',
      events: queue,
      result: resultPromise,
      abort: async () => {
        state.abortRequested = true;
        abortCtl.abort();
        if (state.client !== null && state.acpSessionId !== null) {
          await state.client.cancel(state.acpSessionId);
        }
        await this.pool.evict(req.sessionId);
      },
      steer: async (prompt: string) => {
        if (state.client === null || state.acpSessionId === null || !state.client.isAlive) {
          throw new Error('Cannot steer: no active Antigravity ACP session.');
        }
        await state.client.prompt(
          state.acpSessionId,
          [{ type: 'text', text: prompt }],
          req.timeoutMs,
        );
      },
    };
  }

  async resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void> {
    this.broker.resolve(requestId, decision, reason);
  }

  async disposeSession(sessionId: string): Promise<void> {
    const safeSessionId = assertSafeSessionId(sessionId);
    for (const active of this.inFlight.values()) {
      if (active.req.sessionId === safeSessionId) {
        active.abortRequested = true;
        active.abortCtl.abort();
        if (active.client !== null && active.acpSessionId !== null) {
          await active.client.cancel(active.acpSessionId);
        }
      }
    }
    await this.pool.evict(safeSessionId);
  }

  async disposeAll(): Promise<void> {
    for (const active of this.inFlight.values()) {
      active.abortRequested = true;
      active.abortCtl.abort();
      if (active.client !== null && active.acpSessionId !== null) {
        void active.client.cancel(active.acpSessionId);
      }
    }
    await this.pool.disposeAll();
  }
}
