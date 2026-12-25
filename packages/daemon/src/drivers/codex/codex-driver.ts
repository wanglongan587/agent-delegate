import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterDoctorStatus,
  CanonicalAgentEvent,
  PermissionDecision,
  QuotaSnapshot,
  ReasoningEffort,
  ToolCategory,
  TrustMode,
} from '@agent-delegate/contracts';
import { DEFAULT_DRIVER_CAPABILITIES } from '@agent-delegate/contracts';
import { resolveCodexSandboxPolicy, type SessionOverlay, type WorkspaceBaseline } from '../../overlay/index.js';
import { getErrnoCode } from '../../config/index.js';
import { resolveCodexAuthJsonPath } from '../../domain/runs/codex-quota-policy.js';
import type { ManagedExitResult, ProcessSupervisor } from '../../supervisor/process-supervisor.js';
import { runProbeCommand } from '../_shared/driver-utils.js';
import { AsyncEventQueue, createCanonicalEvent } from '../core/event-stream.js';
import type { PermissionBroker } from '../core/permission-broker.js';
import {
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
  buildSafeResumeArgs,
  classifyTurnFailure,
  sanitizeNativeSessionId,
} from '../../domain/runs/session-and-failure-policy.js';
import { evaluatePermissionPolicy, type PermissionPolicyContext } from '../core/permission-policy.js';
import {
  type DriverProbeOptions,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnUsage,
  type AgentDriver,
  resolveAdapterBinary,
  SteerFallbackError,
} from '../core/types.js';
import {
  CODEX_APP_SERVER_APPROVAL_METHOD,
  CODEX_APP_SERVER_FILE_CHANGE_APPROVAL_METHOD,
  CODEX_APP_SERVER_PERMISSIONS_APPROVAL_METHOD,
  CodexAppServerClient,
  type CodexTurnHandlers,
  toQuotaSnapshot,
} from './codex-app-server-client.js';
import {
  computeSessionProcessFingerprint,
  type PooledSessionProcess,
  SessionProcessPool,
} from '../core/session-process-pool.js';
import { JsonRpcRequestError } from './jsonrpc-lines.js';
import {
  CODEX_APP_SERVER_MCP_ELICITATION_METHOD,
  mapAppServerNotification,
  parseCodexServerApprovalRequest,
  toCodexApprovalDecision,
  type CodexTurnTerminal,
} from './codex-notification-mapper.js';
import { createCodexExecState, parseCodexExecLine } from './codex-exec-parser.js';
import { buildToolDescription, looksLikeAuthFile } from '../_shared/driver-utils.js';
import { withProcessSpawnObserver, type DriverProcessSpawnListener } from '../_shared/driver-process-info.js';

export interface CodexDriverOptions {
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
  /**
   * Keep warm `codex app-server` processes alive across consecutive turns for the same
   * `sessionId` (ADR 0003). Default `false` for isolated unit tests; enabled (`true`) in
   * the daemon runtime (`m5-serve-config.ts`).
   */
  readonly persistentSessionPool?: boolean;
  /** Idle TTL (ms) before an unused pooled Codex app-server process is reaped (unref'd timer). */
  readonly persistentIdleTtlMs?: number;
  /**
   * Internal seam for tests. `'auto'` (default, and what production uses) tries
   * `codex app-server` and falls back to `codex exec --json` when the primary
   * path is unavailable (`initialize` -> `-32601`, initialize timeout, spawn
   * ENOENT/EACCES, or the subreaper wrapper reporting `command not found`).
   * Never read from the environment.
   */
  readonly mode?: 'auto' | 'app-server' | 'exec';
  /**
   * Live process identity observer: fired the moment a managed process spawn resolves — for the
   * app-server transport (`<runId>_appsrv`, before the initialize handshake) AND the exec
   * fallback (`runId`). On fallback the LAST call is the durable process. Never fired on spawn
   * failure. Doctor quota probes (`probe_codex_*` ids) are also observed; orchestrators must
   * ignore ids they did not register.
   */
  readonly onProcessSpawned?: DriverProcessSpawnListener;
}

export const CODEX_DRIVER_CAPABILITIES = DEFAULT_DRIVER_CAPABILITIES.codex;

/** Curated default Codex CLI models advertised by `probe()` when authenticated. */
export const CODEX_KNOWN_MODELS: readonly string[] = [
  'gpt-5-codex',
  'gpt-5.3-codex',
  'o4-mini',
  'gpt-5-mini',
];

const DEFAULT_INITIALIZE_MS = 10_000;
const DEFAULT_REQUEST_MS = 30_000;
const DEFAULT_QUOTA_MS = 10_000;
const DEFAULT_PROBE_MS = 10_000;
const STOP_GRACE_MS = 2000;
const STDERR_TAIL_BYTES = 8192;

/** Thrown internally when the primary path must give way to `codex exec`. */
class FallbackSignalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FallbackSignalError';
  }
}

class AbortedError extends Error {
  constructor(message = 'Turn aborted') {
    super(message);
    this.name = 'AbortedError';
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Ref'd grace timer used as a `Promise.race` arm. Keep the timer ref'd: an
 * in-flight grace/timeout must hold the event loop open until it settles (an
 * unref'd timer lets node:test cancel pending siblings when the loop momentarily
 * drains). The handle is exposed so the caller can `clear()` it once the race has
 * settled — otherwise the losing ref'd timer outlives its purpose and pins the
 * event loop for the rest of `ms`.
 */
function refedSleep(ms: number): { promise: Promise<void>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    clear: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Binary-resolution failures surface two ways depending on the supervisor
 * backend: `process_group` throws ENOENT/EACCES from `spawn`; the Linux
 * `subreaper` wrapper spawns python3 fine and then exits 127/126 with
 * `subreaper-wrapper: command not found: <bin>` on stderr.
 */
export function isCodexBinaryMissing(err: unknown, exitCode: number | null, stderrTail: string): boolean {
  const code = getErrnoCode(err);
  if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR') {
    return true;
  }
  if (err instanceof Error && /\b(ENOENT|EACCES|ENOTDIR)\b/.test(err.message)) {
    return true;
  }
  if (exitCode !== null && (exitCode === 127 || exitCode === 126)) {
    return true;
  }
  // systemd-run (Tier 1) reports a missing executable on ITS stderr and exits 1.
  if (/Failed to find executable/.test(stderrTail)) {
    return true;
  }
  return /subreaper-wrapper: (?:command not found|permission denied|failed to spawn)/.test(stderrTail);
}

export function describeCodexBinaryMissing(binary: string): string {
  return `Codex binary not found: "${binary}" (set AGENT_DELEGATE_CODEX_BIN)`;
}

const CODEX_EXEC_STDERR_POLICY_REJECTION_PATTERNS: readonly RegExp[] = [
  /rejected:\s*blocked by policy/i,
  /CreateProcess\s*\{\s*message:\s*"Rejected\(/i,
  /client approval request failed/i,
  /exec_command failed:.*(?:CreateProcess|rejected|blocked by policy|approval request failed|permission denied|access is denied|sandbox)/i,
  /(?:apply_patch|file_change|command_execution).*?(?:rejected:\s*blocked by policy|approval request failed|permission denied|blocked by sandbox)/i,
];

export function detectCodexExecStderrPolicyRejection(stderr: string): string | null {
  if (typeof stderr !== 'string' || stderr.trim().length === 0) {
    return null;
  }
  const lines = stderr.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    if (CODEX_EXEC_STDERR_POLICY_REJECTION_PATTERNS.some((re) => re.test(line))) {
      return `Codex exec command failed due to policy/sandbox rejection: ${line.slice(0, 300)}`;
    }
  }
  return null;
}

/** `codex-cli 0.42.0 (fake-codex)` -> `0.42.0`. */
export function parseCodexVersion(stdout: string): string | null {
  const match = /(?:codex-cli|codex)\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i.exec(stdout);
  return match?.[1] ?? null;
}

interface TurnRuntime {
  readonly req: DriverTurnRequest;
  readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
  readonly abortCtl: AbortController;
  readonly startedAt: number;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly reasoningEffort: ReasoningEffort | undefined;
  activeClient: CodexAppServerClient | null;
  activeThreadId: string | null;
  activeTurnId: string | null;
  isExecFallback: boolean;
  turnFinished: boolean;
  nativeSessionId: string | null;
  text: string;
  usage: DriverTurnUsage | undefined;
  stopReason: string | undefined;
  processRunId: string | null;
  logPath: string | null;
  stderrPath: string | null;
  exitCode: number | null;
  stderrTail: string;
  timedOut: boolean;
  abortRequested: boolean;
  /** True when `abortRequested` came from the caller/timeout rather than a CLI-side interrupt. */
  userAborted: boolean;
  interruptSent: boolean;
}

type TerminalOutcome =
  | { readonly kind: 'terminal'; readonly terminal: CodexTurnTerminal }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'transport_closed'; readonly exit: ManagedExitResult | null };

class CodexPersistentProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly client: CodexAppServerClient;
  threadId: string;

  constructor(fingerprint: string, client: CodexAppServerClient, threadId: string) {
    this.fingerprint = fingerprint;
    this.client = client;
    this.threadId = threadId;
  }

  get processRunId(): string {
    return this.client.runId;
  }

  get pid(): number | null {
    return this.client.pid;
  }

  get logPath(): string | null {
    return this.client.logPath;
  }

  get stderrPath(): string | null {
    return this.client.stderrPath;
  }

  isAlive(): boolean {
    return this.client.isAlive;
  }

  async close(): Promise<void> {
    this.client.clearTurnHandlers();
    await this.client.close(STOP_GRACE_MS);
  }
}

function readConfiguredCodexModel(env: NodeJS.ProcessEnv, home: string): string | null {
  const fromEnv = env['CODEX_MODEL'];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  const codexHome = typeof env['CODEX_HOME'] === 'string' && env['CODEX_HOME'].trim().length > 0
    ? env['CODEX_HOME'].trim()
    : path.join(home, '.codex');
  const configPath = path.join(codexHome, 'config.toml');
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    // Match top-level `model = "..."` before the first [table] section.
    const topLevel = raw.split(/^\s*\[/m)[0] ?? raw;
    const match = /^\s*model\s*=\s*"([^"]+)"/m.exec(topLevel);
    if (match?.[1] !== undefined && match[1].trim().length > 0) {
      return match[1].trim();
    }
  } catch {
    // Missing or unreadable config.toml is non-fatal.
  }
  return null;
}

/** F17 — `codex` CLI driver: primary `codex app-server` stdio JSON-RPC, fallback `codex exec [resume <threadId>] --json`. */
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
  private readonly inFlight = new Map<string, { readonly rt: TurnRuntime; readonly done: Promise<DriverTurnResult> }>();

  constructor(options: CodexDriverOptions) {
    // Observe the spawn seam: the app-server client, the exec fallback and quota probes all
    // spawn through this supervisor instance, so one wrapper covers every codex process.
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
      options.persistentIdleTtlMs !== undefined ? { idleTtlMs: options.persistentIdleTtlMs } : undefined,
    );
  }

  resolvePermission(requestId: string, decision: PermissionDecision, reason?: string): Promise<void> {
    const result = this.broker.resolve(requestId, decision, reason);
    if (result.status === 'not_found') {
      return Promise.reject(new Error(`Unknown permission request: ${requestId}`));
    }
    return Promise.resolve();
  }

  async disposeSession(sessionId: string): Promise<void> {
    assertSafeSessionId(sessionId);
    const matching = [...this.inFlight.values()].filter((entry) => entry.rt.req.sessionId === sessionId);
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

  // ---------------------------------------------------------------------------------------------
  // probe
  // ---------------------------------------------------------------------------------------------

  async probe(opts: DriverProbeOptions = {}): Promise<AdapterDoctorStatus> {
    const env = opts.env ?? this.env;
    const resolved = resolveAdapterBinary('codex', { binaryPath: opts.binaryPath, env });
    const base: AdapterDoctorStatus = {
      adapterId: 'codex',
      installed: false,
      // executablePath is reported ONLY when the probe actually found/ran the binary (below).
      // A configured-but-nonexistent override must report null, not echo the configured path
      // (T3-16: doctor truthfulness — found vs not found, not override vs default).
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
    const codexHomeSet = typeof env['CODEX_HOME'] === 'string' && env['CODEX_HOME'].trim().length > 0;
    const authJsonPath = resolveCodexAuthJsonPath(env, home);
    const defaultAuthSource = codexHomeSet ? '$CODEX_HOME/auth.json' : '~/.codex/auth.json';
    const hasAuthJson = looksLikeAuthFile(authJsonPath) === 'authenticated';
    const hasApiKey = typeof env['OPENAI_API_KEY'] === 'string' && env['OPENAI_API_KEY'].trim().length > 0;
    const authStatus = hasAuthJson || hasApiKey ? 'authenticated' : 'unauthenticated';
    const credentialSource = hasAuthJson ? defaultAuthSource : hasApiKey ? 'OPENAI_API_KEY' : defaultAuthSource;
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

  /** Short-lived app-server used only for `account/rateLimits/read` (doctor quota). */
  async readQuota(opts: { binary: string; env: NodeJS.ProcessEnv; cwd?: string }): Promise<QuotaSnapshot | null> {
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

  // ---------------------------------------------------------------------------------------------
  // startTurn
  // ---------------------------------------------------------------------------------------------

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    assertSafeSessionId(req.sessionId);
    const resumeId = req.resumeNativeSessionId !== undefined ? assertSafeNativeSessionId(req.resumeNativeSessionId) : undefined;
    const model = req.model !== undefined ? assertSafeCliFlagValue(req.model, 'model') : undefined;
    const reasoningEffort = req.reasoningEffort !== undefined
      ? (assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort') as ReasoningEffort)
      : undefined;

    const queue = new AsyncEventQueue<CanonicalAgentEvent>();
    const rt: TurnRuntime = {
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

  private async steerTurn(rt: TurnRuntime, prompt: string): Promise<void> {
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
        err instanceof Error ? err.message : 'Codex turn/steer failed; falling back to abort-and-resume.',
        { cause: err },
      );
    }
  }

  private async requestAbort(rt: TurnRuntime, userInitiated: boolean): Promise<void> {
    rt.abortRequested = true;
    if (userInitiated) {
      rt.userAborted = true;
    }
    if (!rt.abortCtl.signal.aborted) {
      rt.abortCtl.abort(new AbortedError(userInitiated ? 'Turn aborted by caller.' : 'Turn timed out.'));
    }
    this.broker.expirePendingForRun(rt.req.runId, 'Turn aborted before permission was resolved.');
  }

  private async runTurn(
    rt: TurnRuntime,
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
      // Ref'd on purpose: a pending turn timeout must keep the loop alive;
      // runTurn's finally clears it when the turn settles first.
    }

    try {
      const resolved = resolveAdapterBinary('codex', { binaryPath: rt.req.binaryPath, env: rt.env });
      // A pre-aborted signal (or one fired during setup) must short-circuit
      // BEFORE any spawn: the contract is "aborted without spawning a turn process".
      if (rt.abortRequested) {
        return this.finishAborted(rt, null);
      }
      const baseline = rt.req.workspaceBound !== false && rt.req.cwd
        ? await this.mounter.captureWorkspaceBaseline(rt.req.cwd, {
            requireGitRepo: false,
            ...(rt.req.skipNestedGitScan !== undefined
              ? { skipNestedGitScan: rt.req.skipNestedGitScan }
              : {}),
          })
        : null;
      if (rt.abortRequested) {
        return this.finishAborted(rt, null);
      }

      try {
        if (this.mode === 'exec') {
          return await this.runExecFallback(rt, resolved.binary, resumeId, model, baseline);
        }
        return await this.runAppServerTurn(rt, resolved.binary, resumeId, model, baseline);
      } catch (err) {
        if (rt.timedOut && !rt.userAborted) {
          return this.finishTimedOut(rt);
        }
        if (err instanceof AbortedError || rt.abortRequested) {
          return this.finishAborted(rt, null);
        }
        if (this.mode === 'app-server' || !this.isFallbackEligible(err)) {
          return this.finishError(rt, err, resolved.binary);
        }
        // Primary path unavailable -> exactly ONE fallback attempt via `codex exec --json`.
        this.resetProcessState(rt);
        try {
          return await this.runExecFallback(rt, resolved.binary, resumeId, model, baseline);
        } catch (fallbackErr) {
          if (rt.timedOut && !rt.userAborted) {
            return this.finishTimedOut(rt);
          }
          if (fallbackErr instanceof AbortedError || rt.abortRequested) {
            return this.finishAborted(rt, null);
          }
          return this.finishError(rt, fallbackErr, resolved.binary);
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

  private resetProcessState(rt: TurnRuntime): void {
    rt.stderrTail = '';
    rt.exitCode = null;
    rt.processRunId = null;
    rt.logPath = null;
    rt.stderrPath = null;
  }

  /** Only "primary path unavailable" conditions trigger fallback; never retry after `turn/start` was accepted. */
  private isFallbackEligible(err: unknown): boolean {
    if (err instanceof FallbackSignalError) {
      return true;
    }
    if (err instanceof JsonRpcRequestError) {
      return err.code === 'METHOD_NOT_FOUND' || err.code === 'TIMEOUT' || err.code === 'TRANSPORT_CLOSED';
    }
    return false;
  }

  // ---------------------------------------------------------------------------------------------
  // Primary: codex app-server
  // ---------------------------------------------------------------------------------------------

  private async runAppServerTurn(
    rt: TurnRuntime,
    binary: string,
    resumeId: string | undefined,
    model: string | undefined,
    baseline: WorkspaceBaseline | null,
    allowPooledReuse = true,
  ): Promise<DriverTurnResult> {
    const queue = rt.queue;
    let currentThreadId: string | null = null;
    let currentTurnId: string | null = null;
    let terminal: CodexTurnTerminal | null = null;
    let terminalWaiters: Array<(t: CodexTurnTerminal) => void> = [];
    let transportClosedExit: ManagedExitResult | null = null;
    let transportClosed = false;
    let transportWaiters: Array<() => void> = [];
    let sawTextDelta = false;
    let sawThinkingDelta = false;

    const isCurrentTurn = (thread: unknown, turn: unknown): boolean => {
      if (currentThreadId === null || thread !== currentThreadId) {
        return false;
      }
      return turn === undefined || currentTurnId === null || turn === currentTurnId;
    };
    const waitTerminal = async (): Promise<TerminalOutcome> => {
      if (terminal !== null) {
        return { kind: 'terminal', terminal };
      }
      return new Promise<TerminalOutcome>((resolve) => {
        terminalWaiters.push((t) => resolve({ kind: 'terminal', terminal: t }));
      });
    };
    const waitForAbort = async (): Promise<TerminalOutcome> => {
      await abortSignalPromise(rt.abortCtl.signal);
      return { kind: 'aborted' };
    };
    const waitForTransportClosed = async (): Promise<TerminalOutcome> => {
      if (!transportClosed) {
        await new Promise<void>((resolve) => {
          transportWaiters.push(resolve);
        });
      }
      return { kind: 'transport_closed', exit: transportClosedExit };
    };

    const sandboxPolicy = resolveCodexSandboxPolicy({
      disableAllTools: rt.req.disableAllTools,
      workspaceBound: rt.req.workspaceBound,
      readOnly: rt.req.readOnly,
      trustMode: rt.req.trustMode,
    });

    const usePool = this.persistentSessionPool && rt.req.persistentSession !== false;
    const codexHome =
      typeof rt.env['CODEX_HOME'] === 'string' && rt.env['CODEX_HOME'].trim().length > 0
        ? rt.env['CODEX_HOME'].trim()
        : undefined;
    const codexConfigPath = codexHome !== undefined ? path.join(codexHome, 'config.toml') : undefined;
    const fingerprint = usePool
      ? computeSessionProcessFingerprint({
          parts: {
            binary,
            cwd: rt.cwd,
            model: model ?? null,
            approvalPolicy: sandboxPolicy.approvalPolicy,
            sandboxMode: sandboxPolicy.sandboxMode,
            systemPrompt: rt.req.systemPrompt ?? null,
            fakeScenario: rt.env['FAKE_CODEX_SCENARIO'] ?? null,
            codexHome: codexHome ?? null,
          },
          configFilePaths: [codexConfigPath],
        })
      : '';

    const buildTurnHandlers = (getClient: () => CodexAppServerClient): CodexTurnHandlers => ({
      onNotification: (msg, frame) => {
        const mapped = mapAppServerNotification(msg, frame, {
          runId: rt.req.runId,
          sessionId: rt.req.sessionId,
          isCurrentTurn,
          sawTextDelta: () => sawTextDelta,
          sawThinkingDelta: () => sawThinkingDelta,
        });
        if (mapped.kind === 'events') {
          for (const ev of mapped.events) {
            if (ev.type === 'text_delta') {
              sawTextDelta = true;
              rt.text += ev.delta;
            } else if (ev.type === 'thinking_delta') {
              sawThinkingDelta = true;
            } else if (ev.type === 'usage_updated') {
              rt.usage = usageFromEvent(ev);
            }
            queue.push(ev);
          }
        } else if (mapped.kind === 'terminal' && terminal === null) {
          terminal = mapped;
          rt.activeTurnId = null;
          for (const w of terminalWaiters) {
            w(mapped);
          }
          terminalWaiters = [];
        }
      },
      onServerRequest: (request) => {
        void this.handleAppServerApproval(rt, getClient(), request);
      },
      onStderrChunk: (chunk) => {
        rt.stderrTail = (rt.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
      },
      onTransportClosed: (exit) => {
        transportClosedExit = exit;
        transportClosed = true;
        for (const w of transportWaiters) {
          w();
        }
        transportWaiters = [];
      },
    });

    let pooled: CodexPersistentProcess | null =
      usePool && allowPooledReuse && rt.req.forkSession !== true
        ? await this.pool.acquire(
            rt.req.sessionId,
            fingerprint,
            (entry) => resumeId === undefined || entry.threadId === resumeId,
          )
        : null;
    const reused = pooled !== null;
    let client: CodexAppServerClient;

    if (pooled !== null) {
      client = pooled.client;
      const rotated = client.rotateLogs(rt.req.runId);
      client.setTurnHandlers(buildTurnHandlers(() => client));
      currentThreadId = pooled.threadId;
      rt.nativeSessionId = sanitizeNativeSessionId(pooled.threadId);
      rt.processRunId = client.runId;
      rt.logPath = rotated.logPath;
      rt.stderrPath = rotated.stderrPath;
      try {
        this.onProcessSpawned?.({
          processRunId: client.runId,
          driverRunId: rt.req.runId,
          logPath: rt.logPath ?? '',
          stderrPath: rt.stderrPath ?? '',
        });
      } catch {
        // Observer failures are isolated.
      }
    } else {
      let createdClient!: CodexAppServerClient;
      const handlers = buildTurnHandlers(() => createdClient);
      createdClient = new CodexAppServerClient({
        supervisor: this.supervisor,
        runId: `${rt.req.runId}_appsrv`,
        binary,
        cwd: rt.cwd,
        env: rt.env,
        initializeTimeoutMs: this.initializeMs,
        requestTimeoutMs: this.requestMs,
        graceMs: STOP_GRACE_MS,
        onNotification: handlers.onNotification,
        onServerRequest: handlers.onServerRequest,
        onStderrChunk: handlers.onStderrChunk,
        onTransportClosed: handlers.onTransportClosed,
      });
      client = createdClient;

      try {
        await client.start();
      } catch (err) {
        await client.kill();
        const exited = client.exit;
        rt.exitCode = exited?.exitCode ?? null;
        // When the managed process already exited, the exit record (wrapper
        // stderr included) is the authoritative binary-missing evidence — the
        // surfaced error may just be the resulting EPIPE/TRANSPORT_CLOSED.
        const exitStderr = exited !== null ? readStderrTail(exited.stderrPath, client.stderrTail) : client.stderrTail;
        const missing =
          isCodexBinaryMissing(err, rt.exitCode, client.stderrTail) ||
          (exited !== null && isCodexBinaryMissing(null, exited.exitCode, exitStderr));
        if (missing) {
          rt.exitCode = null;
          throw new Error(describeCodexBinaryMissing(binary));
        }
        throw this.classifyStartupError(err, client.stderrTail, binary);
      }

      rt.processRunId = client.runId;
      rt.logPath = client.logPath;
      rt.stderrPath = client.stderrPath;
    }

    let outcome: TerminalOutcome;
    try {
      if (rt.abortRequested || rt.timedOut) {
        if (reused && pooled !== null) {
          client.clearTurnHandlers();
          await this.pool.release(rt.req.sessionId, pooled, true);
          pooled = null;
        }
        throw new AbortedError();
      }

      if (!reused) {
        const developerInstructions =
          rt.req.systemPrompt !== undefined && rt.req.systemPrompt.trim().length > 0
            ? rt.req.systemPrompt
            : undefined;
        let thread;
        if (resumeId !== undefined && rt.req.forkSession === true) {
          try {
            thread = await client.forkThread({
              threadId: resumeId,
              cwd: rt.cwd,
              model,
              approvalPolicy: sandboxPolicy.approvalPolicy,
              sandbox: sandboxPolicy.sandboxMode,
              ...(developerInstructions !== undefined ? { developerInstructions } : {}),
            });
          } catch (forkErr) {
            if (forkErr instanceof JsonRpcRequestError && forkErr.code === 'METHOD_NOT_FOUND') {
              thread = await client.resumeThread({
                threadId: resumeId,
                cwd: rt.cwd,
                model,
                approvalPolicy: sandboxPolicy.approvalPolicy,
                sandbox: sandboxPolicy.sandboxMode,
                ...(developerInstructions !== undefined ? { developerInstructions } : {}),
              });
            } else {
              throw forkErr;
            }
          }
        } else if (resumeId !== undefined) {
          thread = await client.resumeThread({
            threadId: resumeId,
            cwd: rt.cwd,
            model,
            approvalPolicy: sandboxPolicy.approvalPolicy,
            sandbox: sandboxPolicy.sandboxMode,
            ...(developerInstructions !== undefined ? { developerInstructions } : {}),
          });
        } else {
          thread = await client.startThread({
            cwd: rt.cwd,
            model,
            approvalPolicy: sandboxPolicy.approvalPolicy,
            sandbox: sandboxPolicy.sandboxMode,
            ...(developerInstructions !== undefined ? { developerInstructions } : {}),
          });
        }
        currentThreadId = thread.threadId;
        rt.nativeSessionId = sanitizeNativeSessionId(thread.threadId);
        if (usePool) {
          pooled = new CodexPersistentProcess(fingerprint, client, thread.threadId);
          await this.pool.register(rt.req.sessionId, pooled);
        }
      }

      const turn = await client.startTurn({
        threadId: currentThreadId!,
        prompt: rt.req.prompt,
        ...(rt.req.images !== undefined && rt.req.images.length > 0
          ? { images: rt.req.images }
          : {}),
        ...(rt.reasoningEffort !== undefined ? { effort: rt.reasoningEffort } : {}),
      });
      currentTurnId = turn.turnId;
      rt.activeClient = client;
      rt.activeThreadId = currentThreadId;
      rt.activeTurnId = currentTurnId;

      queue.push(createCanonicalEvent({
        type: 'turn_started',
        adapterId: 'codex',
        ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
        timestamp: nowIso(),
      }));

      outcome = await Promise.race([waitTerminal(), waitForAbort(), waitForTransportClosed()]);
    } catch (err) {
      rt.activeTurnId = null;
      rt.activeClient = null;
      await client.kill();
      if (pooled !== null) {
        await this.pool.release(rt.req.sessionId, pooled, false);
        pooled = null;
      }
      // If a warm pooled app-server died right before turn/start succeeded, cleanly respawn once
      // instead of needlessly downgrading to `codex exec`.
      if (
        reused &&
        !rt.abortRequested &&
        !rt.timedOut &&
        err instanceof JsonRpcRequestError &&
        err.code === 'TRANSPORT_CLOSED'
      ) {
        this.resetProcessState(rt);
        return this.runAppServerTurn(rt, binary, resumeId, model, baseline, false);
      }
      rt.exitCode = client.exit?.exitCode ?? null;
      throw err;
    }

    if (outcome.kind === 'transport_closed') {
      // The CLI exited. Drain any in-flight notification handlers first: a
      // terminal frame queued ahead of the exit observation still wins.
      await client.idle();
      await client.close(STOP_GRACE_MS);
      if (pooled !== null) {
        await this.pool.release(rt.req.sessionId, pooled, false);
      }
      rt.exitCode = client.exit?.exitCode ?? outcome.exit?.exitCode ?? null;
      if (terminal !== null) {
        return this.finishFromTerminal(rt, terminal, baseline);
      }
      if (rt.timedOut && !rt.userAborted) {
        return this.finishTimedOut(rt);
      }
      if (rt.abortRequested) {
        return this.finishAborted(rt, null);
      }
      // Crash: the CLI died mid-turn WITHOUT a turn/completed notification.
      const stderr = rt.stderrTail.trim();
      const message = stderr.length > 0 ? stderr : `codex app-server exited unexpectedly (code ${rt.exitCode ?? 'null'})`;
      const reason = classifyTurnFailure({
        aborted: false,
        timedOut: false,
        message,
        stderr,
        exitCode: rt.exitCode,
      });
      rt.stopReason = 'failed';
      return this.finishFailed(rt, reason, message);
    }

    if (outcome.kind === 'aborted') {
      if (!rt.interruptSent && currentThreadId !== null && currentTurnId !== null) {
        rt.interruptSent = true;
        try {
          await client.interrupt({ threadId: currentThreadId, turnId: currentTurnId });
        } catch {
          // process may already be gone
        }
      }
      // Same shape as CodexAppServerClient.close(): a ref'd grace bound raced against
      // the real signal (here: the interrupted turn's terminal notification). Clear
      // the timer once the race has settled so a losing grace never pins the loop.
      const grace = refedSleep(STOP_GRACE_MS);
      const settled = await Promise.race([waitTerminal(), grace.promise.then(() => null)]);
      grace.clear();
      await client.kill();
      if (pooled !== null) {
        await this.pool.release(rt.req.sessionId, pooled, false);
      }
      rt.exitCode = null;
      if (rt.timedOut && !rt.userAborted) {
        return this.finishTimedOut(rt);
      }
      return this.finishAborted(rt, settled !== null && settled.kind === 'terminal' ? settled.terminal : null);
    }

    await client.idle();
    if (usePool && pooled !== null) {
      if (outcome.terminal.status === 'completed') {
        const result = await this.finishCompleted(rt, baseline);
        const keepWarm = result.status === 'completed' && client.isAlive;
        if (keepWarm) {
          client.clearTurnHandlers();
        }
        await this.pool.release(rt.req.sessionId, pooled, keepWarm);
        return result;
      }
      await this.pool.release(rt.req.sessionId, pooled, false);
      rt.exitCode = client.exit?.exitCode ?? null;
      return this.finishFromTerminal(rt, outcome.terminal, baseline);
    }

    await client.close(STOP_GRACE_MS);
    rt.exitCode = client.exit?.exitCode ?? null;
    return this.finishFromTerminal(rt, outcome.terminal, baseline);
  }

  private classifyStartupError(err: unknown, stderrTail: string, binary: string): Error {
    if (isCodexBinaryMissing(err, null, stderrTail)) {
      return new Error(describeCodexBinaryMissing(binary));
    }
    if (err instanceof JsonRpcRequestError && (err.code === 'TIMEOUT' || err.code === 'TRANSPORT_CLOSED')) {
      return new FallbackSignalError(err.message);
    }
    return err instanceof Error ? err : new Error(String(err));
  }

  private async handleAppServerApproval(
    rt: TurnRuntime,
    client: CodexAppServerClient,
    request: { readonly id: string | number; readonly method: string; readonly params: Record<string, unknown> },
  ): Promise<void> {
    if (
      request.method !== CODEX_APP_SERVER_APPROVAL_METHOD &&
      request.method !== CODEX_APP_SERVER_FILE_CHANGE_APPROVAL_METHOD &&
      request.method !== CODEX_APP_SERVER_PERMISSIONS_APPROVAL_METHOD &&
      request.method !== CODEX_APP_SERVER_MCP_ELICITATION_METHOD
    ) {
      await client.respondServerError(request.id, -32601, `Unsupported server request: ${request.method}`);
      return;
    }
    const parsed = parseCodexServerApprovalRequest(request.method, request.params);
    if (parsed === null) {
      await client.respondServerError(request.id, -32602, 'Invalid approval request params.');
      return;
    }
    const respond = async (decision: PermissionDecision): Promise<void> => {
      if (request.method === CODEX_APP_SERVER_PERMISSIONS_APPROVAL_METHOD) {
        await client.respondPermissionsApproval(request.id, {
          permissions: decision === 'deny' ? {} : (parsed.requestedPermissions ?? {}),
          scope: decision === 'allow_session' ? 'session' : 'turn',
        });
      } else if (request.method === CODEX_APP_SERVER_MCP_ELICITATION_METHOD) {
        const acceptContent = parsed.mcpElicitationMode === 'url' ? null : {};
        if (decision === 'allow_session') {
          await client.respondMcpElicitation(request.id, {
            action: 'accept',
            content: acceptContent,
            _meta: { persist: 'session' },
          });
        } else if (decision === 'allow_once') {
          await client.respondMcpElicitation(request.id, {
            action: 'accept',
            content: acceptContent,
            _meta: null,
          });
        } else {
          await client.respondMcpElicitation(request.id, {
            action: 'decline',
            content: null,
            _meta: null,
          });
        }
      } else {
        await client.respondApproval(request.id, toCodexApprovalDecision(decision));
      }
    };
    if (rt.abortCtl.signal.aborted || rt.abortRequested || rt.timedOut) {
      await respond('deny');
      return;
    }

    const trustContext = this.trustContext(rt);
    if (request.method === CODEX_APP_SERVER_MCP_ELICITATION_METHOD) {
      const candidateToolNames: string[] = [parsed.toolName];
      if (parsed.mcpToolName !== undefined && parsed.mcpServerName !== undefined) {
        candidateToolNames.push(
          parsed.mcpToolName,
          `mcp__${parsed.mcpServerName.replace(/-/g, '_')}__${parsed.mcpToolName}`,
          `${parsed.mcpServerName}__${parsed.mcpToolName}`,
        );
      }
      let policy = evaluatePermissionPolicy({
        toolName: parsed.toolName,
        category: parsed.category,
        rawInput: parsed.rawInput,
        targetPaths: parsed.targetPaths,
        context: trustContext,
      });
      if (
        policy.decision === 'ask' &&
        trustContext.allowedMcpTools !== undefined &&
        trustContext.allowedMcpTools.length > 0
      ) {
        for (let i = 1; i < candidateToolNames.length; i += 1) {
          const altPolicy = evaluatePermissionPolicy({
            toolName: candidateToolNames[i]!,
            category: parsed.category,
            rawInput: parsed.rawInput,
            targetPaths: parsed.targetPaths,
            context: trustContext,
          });
          if (altPolicy.decision === 'deny') {
            policy = altPolicy;
            break;
          }
          if (altPolicy.decision === 'allow') {
            policy = altPolicy;
            break;
          }
        }
      }

      if (parsed.mcpServerName === 'agent-delegate') {
        await respond(policy.decision === 'allow' ? 'allow_session' : 'deny');
        return;
      }

      let decision: PermissionDecision;
      if (policy.decision === 'allow') {
        decision = 'allow_once';
      } else if (policy.decision === 'deny' || !this.capabilities.interactiveApproval) {
        decision = 'deny';
      } else {
        const description =
          parsed.reason.length > 0
            ? parsed.reason
            : buildToolDescription(parsed.toolName, {
                targetPaths: parsed.targetPaths,
                cwdPaths: [],
              });
        const outcome = await this.broker.requestApproval({
          runId: rt.req.runId,
          sessionId: rt.req.sessionId,
          adapterId: 'codex',
          toolName: parsed.toolName,
          category: policy.category,
          description,
          targetPaths: parsed.targetPaths,
          rawInput: parsed.rawInput,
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
        decision = outcome.decision === 'allow_session' ? 'allow_session' : outcome.decision === 'allow_once' ? 'allow_once' : 'deny';
      }
      await respond(decision);
      return;
    }

    const categoriesToEvaluate: readonly ToolCategory[] =
      parsed.permissionCategories !== undefined && parsed.permissionCategories.length > 0
        ? parsed.permissionCategories
        : [parsed.category];
    const decisionRank = { allow: 0, ask: 1, deny: 2 } as const;
    let policy = evaluatePermissionPolicy({
      toolName: parsed.toolName,
      category: categoriesToEvaluate[0]!,
      rawInput: parsed.rawInput,
      ...(parsed.command !== undefined ? { command: parsed.command } : {}),
      targetPaths: parsed.targetPaths,
      context: trustContext,
    });
    for (let i = 1; i < categoriesToEvaluate.length; i += 1) {
      const next = evaluatePermissionPolicy({
        toolName: parsed.toolName,
        category: categoriesToEvaluate[i]!,
        rawInput: parsed.rawInput,
        ...(parsed.command !== undefined ? { command: parsed.command } : {}),
        targetPaths: parsed.targetPaths,
        context: trustContext,
      });
      if (decisionRank[next.decision] > decisionRank[policy.decision]) {
        policy = next;
      }
    }

    let decision: PermissionDecision;
    if (policy.decision === 'allow') {
      decision = 'allow_once';
    } else if (policy.decision === 'deny' || !this.capabilities.interactiveApproval) {
      decision = 'deny';
    } else {
      const description =
        parsed.reason.length > 0
          ? parsed.reason
          : buildToolDescription(parsed.toolName, {
              targetPaths: parsed.targetPaths,
              cwdPaths: [],
              ...(parsed.command !== undefined ? { command: parsed.command } : {}),
            });
      const outcome = await this.broker.requestApproval({
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
        adapterId: 'codex',
        toolName: parsed.toolName,
        category: policy.category,
        description,
        targetPaths: parsed.targetPaths,
        ...(parsed.command !== undefined ? { command: parsed.command } : {}),
        rawInput: parsed.rawInput,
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
      decision = outcome.decision === 'allow_session' ? 'allow_session' : outcome.decision === 'allow_once' ? 'allow_once' : 'deny';
    }
    await respond(decision);
  }

  private trustContext(rt: TurnRuntime): PermissionPolicyContext {
    return {
      cwd: rt.req.cwd,
      trustMode: rt.req.trustMode,
      readOnly: rt.req.readOnly,
      workspaceBound: rt.req.workspaceBound,
      disableAllTools: rt.req.disableAllTools,
      interactiveApproval: true,
      allowPaths: rt.req.allowPaths,
      ...(rt.req.allowedMcpTools !== undefined ? { allowedMcpTools: rt.req.allowedMcpTools } : {}),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Fallback: codex exec [resume <threadId>] --json  (prompt on stdin)
  // ---------------------------------------------------------------------------------------------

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
    const isResume = resumeId !== undefined;
    const sandboxArgs: string[] = [];
    if (policy !== undefined) {
      const restricted =
        policy.readOnly === true ||
        policy.disableAllTools === true ||
        policy.workspaceBound === false ||
        policy.trustMode === 'strict';
      if (restricted) {
        if (isResume) {
          sandboxArgs.push('-c', 'sandbox_mode="read-only"');
        } else {
          sandboxArgs.push('-s', 'read-only');
        }
      } else if (policy.trustMode === 'full_trust') {
        sandboxArgs.push('--dangerously-bypass-approvals-and-sandbox');
      } else {
        // On Windows (Codex 0.174.0), `--sandbox workspace-write` in non-interactive `exec`
        // blocks `exec_command` with `rejected: blocked by policy` (Windows sandbox disabled)
        // or `CreateProcessAsUserW failed: 5`. Use `danger-full-access` + `approval_policy="never"`
        // on win32 so `sandbox_smart` can write inside cwd while `SessionOverlay.verifyAllowPaths`
        // still enforces workspace & allowPaths bounds on turn completion.
        const platform = policy.platform ?? process.platform;
        const smartSandboxMode = platform === 'win32' ? 'danger-full-access' : 'workspace-write';
        if (isResume) {
          sandboxArgs.push('-c', `sandbox_mode="${smartSandboxMode}"`, '-c', 'approval_policy="never"');
        } else {
          sandboxArgs.push('--sandbox', smartSandboxMode, '-c', 'approval_policy="never"');
        }
      }
    }
    const effortArgs = reasoningEffort !== undefined
      ? ['-c', `model_reasoning_effort=${assertSafeCliFlagValue(reasoningEffort, 'reasoningEffort')}`]
      : [];
    const imageArgs: string[] = [];
    if (policy?.imagePaths !== undefined && policy.imagePaths.length > 0) {
      for (const imgPath of policy.imagePaths) {
        imageArgs.push('-i', imgPath);
      }
    }
    return [
      ...(isResume ? buildSafeResumeArgs('codex', resumeId) : ['exec']),
      ...sandboxArgs,
      ...effortArgs,
      '--json',
      ...(model !== undefined ? ['-m', model] : []),
      ...(!isResume && cwd !== undefined ? ['-C', cwd] : []),
      ...imageArgs,
      '-',
    ];
  }

  private async runExecFallback(
    rt: TurnRuntime,
    binary: string,
    resumeId: string | undefined,
    model: string | undefined,
    baseline: WorkspaceBaseline | null,
  ): Promise<DriverTurnResult> {
    rt.isExecFallback = true;
    rt.activeClient = null;
    rt.activeThreadId = null;
    rt.activeTurnId = null;
    const queue = rt.queue;
    let state = createCodexExecState();

    const handle = await this.supervisor.spawnManaged({
      runId: rt.req.runId,
      command: binary,
      args: this.buildExecArgs(resumeId, model, rt.req.cwd, rt.reasoningEffort, {
        trustMode: rt.req.trustMode,
        readOnly: rt.req.readOnly,
        disableAllTools: rt.req.disableAllTools,
        workspaceBound: rt.req.workspaceBound,
        ...(rt.req.images !== undefined && rt.req.images.length > 0
          ? { imagePaths: rt.req.images.map((img) => img.filePath) }
          : {}),
      }),
      cwd: rt.cwd,
      env: rt.env,
      graceMs: STOP_GRACE_MS,
      onStdoutLine: (frame) => {
        const parsed = parseCodexExecLine(frame.line, state, frame, { runId: rt.req.runId, sessionId: rt.req.sessionId });
        state = parsed.state;
        if (state.nativeSessionId !== null && rt.nativeSessionId === null) {
          rt.nativeSessionId = sanitizeNativeSessionId(state.nativeSessionId);
          queue.push(createCanonicalEvent({
            type: 'turn_started',
            adapterId: 'codex',
            ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
            runId: rt.req.runId,
            sessionId: rt.req.sessionId,
            timestamp: nowIso(),
          }));
        }
        if (parsed.kind === 'events') {
          for (const ev of parsed.events) {
            if (ev.type === 'text_delta') {
              rt.text += ev.delta;
            } else if (ev.type === 'usage_updated') {
              rt.usage = usageFromEvent(ev);
            }
            queue.push(ev);
          }
        }
      },
      onStderrChunk: (chunk) => {
        rt.stderrTail = (rt.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
      },
    });

    rt.processRunId = handle.runId;
    rt.logPath = handle.logPath;
    rt.stderrPath = handle.stderrPath;

    try {
      await handle.writeStdin(rt.req.prompt);
      await handle.closeStdin();
    } catch {
      // Process may have exited already (crash scenario); the exit path below reports it.
    }

    const exit = await Promise.race([
      handle.wait(),
      abortSignalPromise(rt.abortCtl.signal).then(async () => {
        await handle.stop(STOP_GRACE_MS);
        return handle.wait();
      }),
    ]);

    rt.exitCode = exit.exitCode;
    const stderr = readStderrTail(handle.stderrPath, rt.stderrTail);

    if (rt.timedOut && !rt.userAborted) {
      return this.finishTimedOut(rt);
    }
    if (rt.abortRequested || exit.stopRequested) {
      return this.finishAborted(rt, null);
    }

    if (isCodexBinaryMissing(null, exit.exitCode, stderr)) {
      // The CLI never ran (spawn ENOENT or wrapper 127/126): exitCode stays null.
      rt.exitCode = null;
      rt.stopReason = 'error';
      return this.finishFailed(rt, 'error', describeCodexBinaryMissing(binary));
    }
    const stderrRejection = detectCodexExecStderrPolicyRejection(stderr);
    const denialMessage = state.permissionDeniedError ?? stderrRejection;
    if (state.terminal === 'completed') {
      if (denialMessage !== null) {
        rt.stopReason = 'failed';
        return this.finishFailed(rt, 'error', denialMessage);
      }
      return this.finishCompleted(rt, baseline);
    }
    const message =
      state.errorMessage ??
      denialMessage ??
      (stderr.trim().length > 0 ? stderr.trim() : `codex exec exited with code ${exit.exitCode}`);
    const reason = classifyTurnFailure({
      aborted: false,
      timedOut: false,
      isRateLimitFlag: state.sawErrorLine,
      message,
      stderr,
      exitCode: exit.exitCode,
    });
    rt.stopReason = 'failed';
    return this.finishFailed(rt, reason, message);
  }

  // ---------------------------------------------------------------------------------------------
  // Terminal helpers
  // ---------------------------------------------------------------------------------------------

  private finishFromTerminal(rt: TurnRuntime, terminal: CodexTurnTerminal, baseline: WorkspaceBaseline | null): Promise<DriverTurnResult> {
    if (terminal.status === 'completed') {
      return this.finishCompleted(rt, baseline);
    }
    if (terminal.status === 'interrupted') {
      if (rt.timedOut && !rt.userAborted) {
        return Promise.resolve(this.finishTimedOut(rt));
      }
      return Promise.resolve(this.finishAborted(rt, terminal));
    }
    const reason = classifyTurnFailure({
      aborted: false,
      timedOut: false,
      errorCode: terminal.errorCode,
      message: terminal.errorMessage,
      stderr: rt.stderrTail,
      exitCode: rt.exitCode,
    });
    const message = terminal.errorMessage ?? 'codex app-server reported a failed turn';
    rt.stopReason = 'failed';
    return Promise.resolve(this.finishFailed(rt, reason, message));
  }

  private async finishCompleted(rt: TurnRuntime, baseline: WorkspaceBaseline | null): Promise<DriverTurnResult> {
    if (rt.req.workspaceBound !== false && rt.req.cwd && baseline !== null) {
      const allowWholeWorkspace =
        rt.req.allowWholeWorkspace !== undefined
          ? rt.req.allowWholeWorkspace === true &&
            rt.req.readOnly !== true &&
            rt.req.disableAllTools !== true
          : (rt.req.allowPaths ?? []).length === 0 &&
            rt.req.readOnly !== true &&
            rt.req.disableAllTools !== true;
      const verification = await this.mounter.verifyAllowPaths(rt.req.cwd, baseline, rt.req.allowPaths ?? [], {
        readOnly: rt.req.readOnly,
        allowWholeWorkspace,
        requireGitRepo: false,
        ...(rt.req.skipNestedGitScan !== undefined
          ? { skipNestedGitScan: rt.req.skipNestedGitScan }
          : {}),
      });
      if (!verification.ok) {
        rt.stopReason = 'error';
        return this.finishFailed(
          rt,
          'error',
          `Out-of-scope workspace changes detected: ${verification.outOfScopePaths.join(', ')}`,
          verification.outOfScopePaths,
        );
      }
    }
    rt.stopReason = 'completed';
    rt.queue.push(createCanonicalEvent({
      type: 'turn_completed',
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      timestamp: nowIso(),
      nativeSessionId: rt.nativeSessionId ?? '',
      stopReason: rt.stopReason,
      durationMs: Date.now() - rt.startedAt,
    }));
    const result: DriverTurnResult = {
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      adapterId: 'codex',
      status: 'completed',
      nativeSessionId: rt.nativeSessionId,
      processRunId: rt.processRunId,
      logPath: rt.logPath,
      stderrPath: rt.stderrPath,
      text: rt.text,
      stopReason: rt.stopReason,
      durationMs: Date.now() - rt.startedAt,
      exitCode: rt.exitCode,
      ...(rt.usage !== undefined ? { usage: rt.usage } : {}),
    };
    rt.queue.complete();
    return result;
  }

  private finishFailed(
    rt: TurnRuntime,
    reason: 'rate_limited' | 'aborted' | 'error',
    message: string,
    outOfScopePaths?: readonly string[],
    status: DriverTurnResult['status'] = reason === 'aborted' ? 'aborted' : 'failed',
  ): DriverTurnResult {
    rt.queue.push(createCanonicalEvent({
      type: 'turn_failed',
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      timestamp: nowIso(),
      ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
      reason,
      message,
      ...(rt.exitCode !== null ? { exitCode: rt.exitCode } : {}),
    }));
    const result: DriverTurnResult = {
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      adapterId: 'codex',
      status,
      nativeSessionId: rt.nativeSessionId,
      processRunId: rt.processRunId,
      logPath: rt.logPath,
      stderrPath: rt.stderrPath,
      text: rt.text,
      ...(rt.stopReason !== undefined ? { stopReason: rt.stopReason } : {}),
      durationMs: Date.now() - rt.startedAt,
      exitCode: rt.exitCode,
      failureReason: reason,
      errorMessage: message,
      ...(rt.usage !== undefined ? { usage: rt.usage } : {}),
      ...(outOfScopePaths !== undefined && outOfScopePaths.length > 0 ? { outOfScopePaths } : {}),
    };
    rt.queue.complete();
    return result;
  }

  private finishTimedOut(rt: TurnRuntime): DriverTurnResult {
    rt.exitCode = null;
    rt.stopReason = 'timeout';
    const message = `Turn timed out after ${rt.req.timeoutMs}ms`;
    return this.finishFailed(rt, 'error', message, undefined, 'timed_out');
  }

  private finishAborted(rt: TurnRuntime, settled: CodexTurnTerminal | null): DriverTurnResult {
    rt.exitCode = null;
    rt.stopReason = settled?.status === 'interrupted' ? 'interrupted' : 'aborted';
    return this.finishFailed(rt, 'aborted', 'Turn aborted');
  }

  private finishError(rt: TurnRuntime, err: unknown, binary: string): DriverTurnResult {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const binaryMissing = isCodexBinaryMissing(err, rt.exitCode, rt.stderrTail);
    const message = binaryMissing ? describeCodexBinaryMissing(binary) : rawMessage;
    if (binaryMissing) {
      // The CLI never ran; the wrapper's own exit code is not the turn's.
      rt.exitCode = null;
    }
    const reason = classifyTurnFailure({
      aborted: false,
      timedOut: false,
      errorCode: err instanceof JsonRpcRequestError ? err.code : null,
      message,
      stderr: rt.stderrTail,
      exitCode: rt.exitCode,
    });
    rt.stopReason = 'error';
    return this.finishFailed(rt, reason, message);
  }
}

function usageFromEvent(ev: Extract<CanonicalAgentEvent, { type: 'usage_updated' }>): DriverTurnUsage {
  return {
    inputTokens: ev.inputTokens,
    outputTokens: ev.outputTokens,
    ...(ev.cachedInputTokens !== undefined ? { cachedInputTokens: ev.cachedInputTokens } : {}),
    ...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}),
  };
}

function abortSignalPromise(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** Reads the tail of the supervisor's `stderr.log` (fallback to the streamed tail if unreadable). */
function readStderrTail(stderrPath: string, streamedTail: string): string {
  try {
    const stat = fs.statSync(stderrPath);
    if (stat.size === 0) {
      return '';
    }
    const fd = fs.openSync(stderrPath, 'r');
    try {
      const len = Math.min(stat.size, STDERR_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, stat.size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return streamedTail;
  }
}
