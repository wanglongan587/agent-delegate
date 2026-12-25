import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AdapterDoctorStatus,
  CanonicalAgentEvent,
  PermissionDecision,
  ReasoningEffort,
} from '@agent-delegate/contracts';
import {
  DEFAULT_TRUST_MODE,
  DEFAULT_DRIVER_CAPABILITIES,
  OPENCODE_RUN_FALLBACK_CAPABILITIES,
} from '@agent-delegate/contracts';
import type { SessionOverlay, WorkspaceBaseline } from '../../overlay/index.js';
import { getErrnoCode, readJsoncFileSafe } from '../../config/index.js';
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
import { categorizeTool, extractToolTargets } from '../../domain/tools/tool-categorizer.js';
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
import { DriverFrameLog } from './driver-frame-log.js';
import {
  OpenCodeServeClient,
  OpenCodeServeError,
  type OpenCodeServeTurnHandlers,
  type OpenCodeSessionInfo,
  OPENCODE_SERVER_USERNAME,
  splitOpenCodeModelVariant,
} from './opencode-serve-client.js';
import {
  computeSessionProcessFingerprint,
  type PooledSessionProcess,
  SessionProcessPool,
} from '../core/session-process-pool.js';
import {
  createOpenCodeSseMapperState,
  mapServeEvent,
  toOpenCodeReply,
  type OpenCodePermissionRecord,
  type OpenCodeSseEvent,
  type OpenCodeTerminal,
} from './opencode-sse-mapper.js';
import { parseSseJson } from './sse-parser.js';
import { createOpenCodeRunState, parseOpenCodeRunLine } from './opencode-run-parser.js';
import { buildToolDescription } from '../_shared/driver-utils.js';
import { withProcessSpawnObserver, type DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import { LiveSecretRegistry, processLiveSecrets } from '../_shared/live-secret-registry.js';

export interface OpenCodeDriverOptions {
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
  /**
   * Keep warm `opencode serve` processes + live SSE connections alive across consecutive turns
   * for the same `sessionId` (ADR 0003). Default `false` for isolated unit tests; enabled (`true`)
   * in the daemon runtime (`m5-serve-config.ts`).
   */
  readonly persistentSessionPool?: boolean;
  /** Idle TTL (ms) before an unused pooled OpenCode serve process is reaped (unref'd timer). */
  readonly persistentIdleTtlMs?: number;
  /**
   * Internal seam for tests. `'auto'` (default) tries `opencode serve` and
   * falls back to `opencode run --format json` when the primary path is
   * unavailable (serve exits non-zero before listening, ready timeout, spawn
   * ENOENT/EACCES / subreaper `command not found`). Never read from the environment.
   */
  readonly mode?: 'auto' | 'serve' | 'run';
  /** Overrides the Basic-Auth username (default `opencode`). */
  readonly serverUsername?: string;
  /**
   * Live process identity observer: fired the moment a managed process spawn resolves — for the
   * serve transport (`<runId>_serve`, before the readiness wait) AND the run fallback (`runId`).
   * On fallback the LAST call is the durable process. Never fired on spawn failure.
   */
  readonly onProcessSpawned?: DriverProcessSpawnListener;
  /**
   * Where each generated `opencode serve` password is registered for the duration of the serve
   * process (Wave 2 / B1: the daemon's route-error stderr line redacts live values by exact
   * match). Defaults to the process-scoped registry. Tests inject a fresh instance to observe
   * the register/unregister lifecycle deterministically.
   */
  readonly liveSecrets?: LiveSecretRegistry;
}

export const OPENCODE_DRIVER_CAPABILITIES = DEFAULT_DRIVER_CAPABILITIES.opencode;

const OPENCODE_PROVIDER_API_KEY_ENVS = [
  'OPENCODE_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
] as const;

const DEFAULT_READY_MS = 15_000;
const DEFAULT_HTTP_MS = 30_000;
const DEFAULT_PROBE_MS = 10_000;
const STOP_GRACE_MS = 2000;
const STDERR_TAIL_BYTES = 8192;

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

export function isOpenCodeBinaryMissing(err: unknown, exitCode: number | null, stderrTail: string): boolean {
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

export function describeOpenCodeBinaryMissing(binary: string): string {
  return `OpenCode binary not found: "${binary}" (set AGENT_DELEGATE_OPENCODE_BIN)`;
}

/** `1.2.0 (fake-opencode)` -> `1.2.0`. */
export function parseOpenCodeVersion(stdout: string): string | null {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(stdout);
  return match?.[1] ?? null;
}

const OPENCODE_CONFIG_FILENAMES = ['opencode.jsonc', 'opencode.json'] as const;
const MAX_KEY_FILE_BYTES = 64 * 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Every config OpenCode 1.19.x merges for the current user, in override order: the
 * `OPENCODE_CONFIG` file (a file path, not a directory), then `$OPENCODE_CONFIG_DIR`, then the
 * global directory `$XDG_CONFIG_HOME/opencode` (or `~/.config/opencode`). All of them can supply a
 * provider credential — verified against the CLI: a provider from the global dir still loads when
 * OPENCODE_CONFIG/OPENCODE_CONFIG_DIR are set. Project-local configs are out of scope for this
 * probe because it has no project context.
 */
function openCodeConfigCandidates(env: NodeJS.ProcessEnv, home: string): string[] {
  const candidates: string[] = [];
  const envConfig = readNonEmptyString(env['OPENCODE_CONFIG']);
  if (envConfig !== null) {
    candidates.push(envConfig);
  }
  const dirs: string[] = [];
  const envConfigDir = readNonEmptyString(env['OPENCODE_CONFIG_DIR']);
  if (envConfigDir !== null) {
    dirs.push(envConfigDir);
  }
  const xdgConfig = readNonEmptyString(env['XDG_CONFIG_HOME']) ?? path.join(home, '.config');
  dirs.push(path.join(xdgConfig, 'opencode'));
  for (const dir of dirs) {
    for (const name of OPENCODE_CONFIG_FILENAMES) {
      candidates.push(path.join(dir, name));
    }
  }
  return candidates;
}

/**
 * `{file:path}` keys are read from a regular, non-empty file of bounded size. A directory, FIFO or
 * oversized file never counts as a credential and is never read into memory unbounded.
 */
function keyFileHasContent(filePath: string): boolean {
  let fd: number | null = null;
  try {
    // Open first, then fstat/read the same descriptor: no separate stat-then-open window where the
    // path could be swapped for a FIFO or a larger file. O_NONBLOCK keeps a POSIX FIFO from blocking
    // the probe (ignored on Windows) and the fstat check then rejects anything that is not a regular
    // file before a single bounded read.
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_KEY_FILE_BYTES) {
      return false;
    }
    const buffer = Buffer.alloc(stat.size);
    const bytesRead = fs.readSync(fd, buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead).toString('utf8').trim().length > 0;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close
      }
    }
  }
}

/**
 * A provider whose key is configured in `opencode.jsonc` needs no `opencode auth login` (this is
 * how local gateways such as a `127.0.0.1` proxy provider are wired). OpenCode substitutes
 * `{env:NAME}` and `{file:path}` placeholders inside config strings (exact names, unresolved
 * placeholders become empty), so a key is credential evidence only when every placeholder it
 * contains resolves to non-empty content; a literal key with no placeholder is evidence as written.
 * Blank values, unresolved or unknown placeholders and leftover braces never count.
 */
function apiKeyResolves(value: unknown, env: NodeJS.ProcessEnv, configDir: string, home: string): boolean {
  const raw = readNonEmptyString(value);
  if (raw === null) {
    return false;
  }
  let sawPlaceholder = false;
  let allResolved = true;
  const literal = raw.replace(/\{([^{}]*)\}/g, (_whole, token: string) => {
    sawPlaceholder = true;
    const separator = token.indexOf(':');
    const kind = separator < 0 ? '' : token.slice(0, separator);
    const argument = separator < 0 ? '' : token.slice(separator + 1);
    if (kind === 'env') {
      if (argument.length === 0 || readNonEmptyString(env[argument]) === null) {
        allResolved = false;
      }
    } else if (kind === 'file') {
      if (argument.length === 0) {
        allResolved = false;
      } else {
        const target = argument.startsWith('~/')
          ? path.join(home, argument.slice(2))
          : path.resolve(configDir, argument);
        if (!keyFileHasContent(target)) {
          allResolved = false;
        }
      }
    } else {
      allResolved = false;
    }
    return '';
  });
  if (!allResolved) {
    return false;
  }
  if (/[{}]/.test(literal)) {
    // Leftover braces mean an unbalanced or nested placeholder, which is not a literal secret.
    return false;
  }
  return sawPlaceholder || literal.trim().length > 0;
}

function findInlineProviderApiKey(config: Record<string, unknown>, configPath: string, env: NodeJS.ProcessEnv, home: string): string | null {
  const providerMap = config['provider'];
  if (!isPlainRecord(providerMap)) {
    return null;
  }
  const configDir = path.dirname(configPath);
  for (const [providerId, providerVal] of Object.entries(providerMap)) {
    if (!isPlainRecord(providerVal)) {
      continue;
    }
    const options = providerVal['options'];
    if (isPlainRecord(options) && apiKeyResolves(options['apiKey'], env, configDir, home)) {
      return `${configPath}#provider:${providerId}.options.apiKey`;
    }
  }
  return null;
}

interface OpenCodeConfigEvidence {
  /** Root `model` from the first config that declares one (may carry a `#variant` suffix). */
  readonly configuredModel: string | null;
  /** `<config path>#provider:<id>.<key path>` when a provider carries a usable static key. */
  readonly inlineApiKeySource: string | null;
}

function readOpenCodeConfigEvidence(env: NodeJS.ProcessEnv, home: string): OpenCodeConfigEvidence {
  let configuredModel: string | null = null;
  let inlineApiKeySource: string | null = null;
  const seen = new Set<string>();
  for (const candidate of openCodeConfigCandidates(env, home)) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    const parsed = readJsoncFileSafe(resolved);
    if (!isPlainRecord(parsed)) {
      continue;
    }
    if (configuredModel === null) {
      configuredModel = readNonEmptyString(parsed['model']);
    }
    if (inlineApiKeySource === null) {
      inlineApiKeySource = findInlineProviderApiKey(parsed, resolved, env, home);
    }
  }
  return { configuredModel, inlineApiKeySource };
}

class OpenCodePersistentProcess implements PooledSessionProcess {
  readonly fingerprint: string;
  readonly client: OpenCodeServeClient;
  nativeSessionId: string;

  constructor(fingerprint: string, client: OpenCodeServeClient, nativeSessionId: string) {
    this.fingerprint = fingerprint;
    this.client = client;
    this.nativeSessionId = nativeSessionId;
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
    await this.client.dispose();
  }
}

interface TurnRuntime {
  readonly req: DriverTurnRequest;
  readonly queue: AsyncEventQueue<CanonicalAgentEvent>;
  readonly abortCtl: AbortController;
  readonly startedAt: number;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly baseModel: string | undefined;
  readonly variant: string | undefined;
  steerImpl: ((prompt: string) => Promise<void>) | null;
  isRunFallback: boolean;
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
  userAborted: boolean;
  cancelTimeout?: () => void;
}

type TerminalOutcome =
  | { readonly kind: 'terminal'; readonly terminal: OpenCodeTerminal }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'process_exited'; readonly exit: ManagedExitResult | null }
  | { readonly kind: 'sse_closed' };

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
  private readonly probeMs: number;
  private readonly mode: 'auto' | 'serve' | 'run';
  private readonly username: string;
  private readonly liveSecrets: LiveSecretRegistry;
  private readonly onProcessSpawned: DriverProcessSpawnListener | undefined;
  private readonly persistentSessionPool: boolean;
  private readonly pool: SessionProcessPool<OpenCodePersistentProcess>;
  private readonly inFlight = new Map<string, { readonly rt: TurnRuntime; readonly done: Promise<DriverTurnResult> }>();

  constructor(options: OpenCodeDriverOptions) {
    // Observe the spawn seam: the serve client and the run fallback both spawn through this
    // supervisor instance, so one wrapper covers every opencode process.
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
    this.probeMs = options.timeouts?.probeMs ?? DEFAULT_PROBE_MS;
    this.mode = options.mode ?? 'auto';
    this.username = options.serverUsername ?? OPENCODE_SERVER_USERNAME;
    this.liveSecrets = options.liveSecrets ?? processLiveSecrets;
    this.persistentSessionPool = options.persistentSessionPool ?? false;
    this.pool = new SessionProcessPool<OpenCodePersistentProcess>(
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

  // ---------------------------------------------------------------------------------------------
  // probe
  // ---------------------------------------------------------------------------------------------

  async probe(opts: DriverProbeOptions = {}): Promise<AdapterDoctorStatus> {
    const env = opts.env ?? this.env;
    const resolved = resolveAdapterBinary('opencode', { binaryPath: opts.binaryPath, env });
    const base: AdapterDoctorStatus = {
      adapterId: 'opencode',
      installed: false,
      // executablePath is reported ONLY when the probe actually found/ran the binary (below).
      // A configured-but-nonexistent override must report null, not echo the configured path
      // (T3-16: doctor truthfulness — found vs not found, not override vs default).
      executablePath: null,
      version: null,
      authStatus: 'unknown',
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
      return { ...base, error: `opencode --version failed: ${probeRes.error ?? probeRes.code}` };
    }
    const stdout = probeRes.stdout;
    const home = opts.userHomeDir ?? this.userHomeDir ?? os.homedir();
    const xdgData = typeof env['XDG_DATA_HOME'] === 'string' && env['XDG_DATA_HOME'].trim().length > 0
      ? env['XDG_DATA_HOME'].trim()
      : null;
    const xdgAuthPath = xdgData !== null ? path.join(xdgData, 'opencode', 'auth.json') : null;
    const defaultAuthPath = path.join(home, '.local', 'share', 'opencode', 'auth.json');
    let authStatus: AdapterDoctorStatus['authStatus'] = 'unknown';
    let credentialSource: string | undefined;
    if (xdgAuthPath !== null && fs.existsSync(xdgAuthPath)) {
      authStatus = 'authenticated';
      credentialSource = '$XDG_DATA_HOME/opencode/auth.json';
    } else if (fs.existsSync(defaultAuthPath)) {
      authStatus = 'authenticated';
      credentialSource = '~/.local/share/opencode/auth.json';
    } else {
      for (const envKey of OPENCODE_PROVIDER_API_KEY_ENVS) {
        const val = env[envKey];
        if (typeof val === 'string' && val.trim().length > 0) {
          authStatus = 'authenticated';
          credentialSource = `env:${envKey}`;
          break;
        }
      }
    }
    const configEvidence = readOpenCodeConfigEvidence(env, home);
    if (authStatus === 'unknown' && configEvidence.inlineApiKeySource !== null) {
      // `opencode auth login` is not the only credential path: a provider key written straight into
      // `opencode.jsonc` (local gateways, self-hosted endpoints) needs no auth.json and no env var.
      authStatus = 'authenticated';
      credentialSource = configEvidence.inlineApiKeySource;
    }
    const configuredModel = configEvidence.configuredModel;
    const availableModels = configuredModel !== null ? [configuredModel] : [];
    const status: AdapterDoctorStatus = {
      ...base,
      installed: true,
      executablePath: resolved.binary,
      version: parseOpenCodeVersion(stdout),
      authStatus,
      ...(credentialSource !== undefined ? { credentialSource } : {}),
      availableModels,
    };
    return status;
  }

  // ---------------------------------------------------------------------------------------------
  // startTurn
  // ---------------------------------------------------------------------------------------------

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    assertSafeSessionId(req.sessionId);
    const resumeId = req.resumeNativeSessionId !== undefined ? assertSafeNativeSessionId(req.resumeNativeSessionId) : undefined;
    const rawModel = req.model !== undefined ? assertSafeCliFlagValue(req.model, 'model') : undefined;
    if (req.reasoningEffort !== undefined) {
      assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort');
    }
    const split = splitOpenCodeModelVariant(rawModel, req.reasoningEffort);
    const baseModel = split.baseModel !== undefined ? assertSafeCliFlagValue(split.baseModel, 'model') : undefined;
    const variant = split.variant !== undefined ? assertSafeCliFlagValue(split.variant, 'variant') : undefined;

    const rt: TurnRuntime = {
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

  private async steerTurn(rt: TurnRuntime, prompt: string): Promise<void> {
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

  private async runTurn(rt: TurnRuntime, resumeId: string | undefined, model: string | undefined): Promise<DriverTurnResult> {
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
      // Ref'd on purpose: cleared when outcome settles or in runTurn's finally.
      rt.cancelTimeout = () => {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
      };
    }

    try {
      const resolved = resolveAdapterBinary('opencode', { binaryPath: rt.req.binaryPath, env: rt.env });
      // A pre-aborted signal (or one fired during setup) must short-circuit
      // BEFORE any spawn: "aborted with no process".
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
        if (this.mode === 'run') {
          return await this.runRunFallback(rt, resolved.binary, resumeId, model, baseline);
        }
        return await this.runServeTurn(rt, resolved.binary, resumeId, model, baseline);
      } catch (err) {
        if (rt.timedOut && !rt.userAborted) {
          return this.finishTimedOut(rt);
        }
        if (err instanceof AbortedError || rt.abortRequested) {
          return this.finishAborted(rt, null);
        }
        if (this.mode === 'serve' || !this.isFallbackEligible(err)) {
          return this.finishError(rt, err, resolved.binary);
        }
        rt.stderrTail = '';
        rt.exitCode = null;
        rt.processRunId = null;
        rt.logPath = null;
        rt.stderrPath = null;
        try {
          return await this.runRunFallback(rt, resolved.binary, resumeId, model, baseline);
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

  private isFallbackEligible(err: unknown): boolean {
    if (err instanceof FallbackSignalError) {
      return true;
    }
    if (err instanceof OpenCodeServeError) {
      return err.code === 'READY_TIMEOUT' || err.code === 'PROCESS_EXITED';
    }
    return false;
  }

  // ---------------------------------------------------------------------------------------------
  // Primary: opencode serve
  // ---------------------------------------------------------------------------------------------

  private async runServeTurn(
    rt: TurnRuntime,
    binary: string,
    resumeId: string | undefined,
    model: string | undefined,
    baseline: WorkspaceBaseline | null,
    allowPooledReuse = true,
  ): Promise<DriverTurnResult> {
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
    const waitForProcessExit = async (): Promise<TerminalOutcome> => {
      if (processExited === null) {
        await new Promise<void>((resolve) => {
          exitWaiters.push(resolve);
        });
      }
      return { kind: 'process_exited', exit: processExited };
    };
    const waitForSseClosed = async (): Promise<TerminalOutcome> => {
      if (!sseClosedUnexpectedly) {
        await new Promise<void>((resolve) => {
          sseClosedWaiters.push(resolve);
        });
      }
      return { kind: 'sse_closed' };
    };

    const usePool = this.persistentSessionPool && rt.req.persistentSession !== false;
    const opencodeConfig =
      typeof rt.env['OPENCODE_CONFIG'] === 'string' && rt.env['OPENCODE_CONFIG'].trim().length > 0
        ? rt.env['OPENCODE_CONFIG'].trim()
        : undefined;
    const fingerprint = usePool
      ? computeSessionProcessFingerprint({
          parts: {
            binary,
            cwd: rt.cwd,
            username: this.username,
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
        // Every normalized SSE frame is appended to <logsDir>/<runId>/driver-events.jsonl
        // and the resulting pointer is what tool events carry as rawPointer.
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
              rt.usage = usageFromEvent(ev);
            }
            queue.push(ev);
          }
        } else if (mapped.kind === 'permission') {
          void this.handlePermissionAsked(rt, getClient(), mapped.record);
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
        if (terminal !== null || rt.abortRequested || rt.timedOut || sseClosedGraceTimer !== undefined) {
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
        rt.stderrTail = (rt.stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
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
        ? await this.pool.acquire(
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
      // Fresh password per serve process. Registered as a live secret until the client is disposed
      // (`onPasswordRetired`), so the daemon's route-error stderr line can redact it by exact value.
      const servePassword = OpenCodeServeClient.generatePassword();
      let createdClient!: OpenCodeServeClient;
      const handlers = buildTurnHandlers(() => createdClient);
      createdClient = new OpenCodeServeClient(
        {
          supervisor: this.supervisor,
          runId: `${rt.req.runId}_serve`,
          binary,
          cwd: rt.cwd,
          env: rt.env,
          readyTimeoutMs: this.readyMs,
          httpTimeoutMs: this.httpMs,
          graceMs: STOP_GRACE_MS,
          username: this.username,
          onSseFrame: handlers.onSseFrame,
          onSseClosed: handlers.onSseClosed,
          onStderrChunk: handlers.onStderrChunk,
          onProcessExit: handlers.onProcessExit,
          onPasswordRetired: this.liveSecrets.add(servePassword),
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
        const exitStderr = exited !== null ? readStderrTail(exited.stderrPath, client.stderrTail) : client.stderrTail;
        const missing =
          isOpenCodeBinaryMissing(err, rt.exitCode, client.stderrTail) ||
          (exited !== null && isOpenCodeBinaryMissing(null, exited.exitCode, exitStderr));
        if (missing) {
          rt.exitCode = null;
          throw new Error(describeOpenCodeBinaryMissing(binary));
        }
        throw this.classifyStartupError(err, client.stderrTail, binary);
      }

      rt.processRunId = client.runId;
      rt.logPath = client.logPath;
      rt.stderrPath = client.stderrPath;
    }

    let outcome: TerminalOutcome;
    try {
      if (rt.logPath !== null) {
        frameLog = DriverFrameLog.open(rt.logPath);
      }

      if (rt.abortRequested || rt.timedOut) {
        if (reused && pooled !== null) {
          client.clearTurnHandlers();
          await this.pool.release(rt.req.sessionId, pooled, true);
          pooled = null;
        }
        throw new AbortedError();
      }

      if (reused) {
        // Warm-pool reuse: verify serve health, cycle GET /event cleanly, and confirm the
        // native session still exists BEFORE prompting so a dropped SSE stream cannot hang.
        await client.ensureFreshEventStream(Math.min(this.httpMs, 3000));
        const existing = currentSession !== null ? await client.getSession(currentSession) : null;
        if (existing === null) {
          throw new OpenCodeServeError('HTTP_ERROR', `Session not found: ${currentSession ?? ''}`, 404);
        }
      } else {
        // Subscribe and await HTTP 200 SSE readiness BEFORE prompting so no early event can race.
        await client.startEventStreamAndWaitReady(Math.min(this.httpMs, 3000));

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
          await this.pool.register(rt.req.sessionId, pooled);
        }
      }

      queue.push(createCanonicalEvent({
        type: 'turn_started',
        adapterId: 'opencode',
        ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
        runId: rt.req.runId,
        sessionId: rt.req.sessionId,
        timestamp: nowIso(),
      }));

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

      await client.promptAsync(currentSession!, rt.req.prompt, rt.baseModel, rt.variant, rt.req.images);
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
      frameLog = null;
      await client.dispose();
      if (pooled !== null) {
        await this.pool.release(rt.req.sessionId, pooled, false);
        pooled = null;
      }
      // If a warm pooled `opencode serve` died between turns before `promptAsync` succeeded,
      // respawn a fresh serve process once instead of degrading to `opencode run`.
      const isWarmTransportError =
        reused &&
        !rt.abortRequested &&
        !rt.timedOut &&
        !(err instanceof OpenCodeServeError && err.status !== null && err.status >= 400 && err.status < 500);
      if (isWarmTransportError) {
        rt.stderrTail = '';
        rt.exitCode = null;
        rt.processRunId = null;
        rt.logPath = null;
        rt.stderrPath = null;
        return this.runServeTurn(rt, binary, resumeId, model, baseline, false);
      }
      rt.exitCode = client.exit?.exitCode ?? null;
      throw err;
    }

    if (outcome.kind === 'process_exited') {
      // The serve process died. A terminal SSE event queued before the exit
      // observation still wins; otherwise this is a mid-turn crash.
      const timedOutBeforeDispose = rt.timedOut && !rt.userAborted;
      const abortedBeforeDispose = rt.abortRequested;
      await client.dispose();
      if (pooled !== null) {
        await this.pool.release(rt.req.sessionId, pooled, false);
      }
      rt.exitCode = client.exit?.exitCode ?? outcome.exit?.exitCode ?? null;
      frameLog?.close();
      if (terminal === null) {
        if (timedOutBeforeDispose) {
          return this.finishTimedOut(rt);
        }
        if (abortedBeforeDispose) {
          return this.finishAborted(rt, null);
        }
        const stderr = readStderrTail(client.stderrPath ?? '', rt.stderrTail).trim();
        const message = stderr.length > 0 ? stderr : `opencode serve exited unexpectedly (code ${rt.exitCode ?? 'null'})`;
        const reason = classifyTurnFailure({
          aborted: false,
          timedOut: false,
          message,
          stderr,
          exitCode: rt.exitCode,
        });
        rt.stopReason = 'error';
        return this.finishFailed(rt, reason, message);
      }
      return this.finishFromTerminal(rt, terminal, baseline);
    }

    if (outcome.kind === 'sse_closed') {
      const timedOutBeforeDispose = rt.timedOut && !rt.userAborted;
      const abortedBeforeDispose = rt.abortRequested;
      await client.dispose();
      if (pooled !== null) {
        await this.pool.release(rt.req.sessionId, pooled, false);
      }
      rt.exitCode = client.exit?.exitCode ?? null;
      frameLog?.close();
      if (terminal !== null) {
        return this.finishFromTerminal(rt, terminal, baseline);
      }
      if (timedOutBeforeDispose) {
        return this.finishTimedOut(rt);
      }
      if (abortedBeforeDispose) {
        return this.finishAborted(rt, null);
      }
      rt.stopReason = 'error';
      return this.finishFailed(rt, 'error', 'opencode serve SSE event stream closed unexpectedly');
    }

    if (outcome.kind === 'aborted') {
      // Ask the server to abort the session turn (-> MessageAbortedError), then tear down.
      if (currentSession !== null) {
        try {
          await client.abort(currentSession);
        } catch {
          // server may already be gone
        }
      }
      let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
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
        await this.pool.release(rt.req.sessionId, pooled, false);
      }
      rt.exitCode = null;
      frameLog?.close();
      if (rt.timedOut && !rt.userAborted) {
        return this.finishTimedOut(rt);
      }
      return this.finishAborted(rt, settled !== null && settled.kind === 'terminal' ? settled.terminal : null);
    }

    frameLog?.close();
    if (usePool && pooled !== null) {
      if (outcome.terminal.kind === 'idle') {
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

    await client.dispose();
    rt.exitCode = client.exit?.exitCode ?? null;
    return this.finishFromTerminal(rt, outcome.terminal, baseline);
  }

  private classifyStartupError(err: unknown, stderrTail: string, binary: string): Error {
    if (isOpenCodeBinaryMissing(err, null, stderrTail)) {
      return new Error(describeOpenCodeBinaryMissing(binary));
    }
    if (err instanceof OpenCodeServeError && (err.code === 'READY_TIMEOUT' || err.code === 'PROCESS_EXITED')) {
      return new FallbackSignalError(err.message);
    }
    return err instanceof Error ? err : new Error(String(err));
  }

  private async handlePermissionAsked(rt: TurnRuntime, client: OpenCodeServeClient, record: OpenCodePermissionRecord): Promise<void> {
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
      context: this.trustContext(rt),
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
    } else if (policy.decision === 'deny' || !this.capabilities.interactiveApproval) {
      decision = 'deny';
    } else {
      const description = buildToolDescription(toolName, {
        targetPaths,
        cwdPaths,
        ...(command !== undefined ? { command } : {}),
      });
      const outcome = await this.broker.requestApproval({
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
  // Fallback: opencode run --format json [--session <id>] [-m model]  (prompt on piped stdin)
  // ---------------------------------------------------------------------------------------------

  buildRunArgs(
    resumeId: string | undefined,
    model: string | undefined,
    variant?: string,
    forkSession?: boolean,
    imagePaths?: readonly string[],
  ): string[] {
    const split = splitOpenCodeModelVariant(model);
    const effectiveModel = split.baseModel;
    const effectiveVariant = variant ?? split.variant;
    const fileArgs: string[] = [];
    if (imagePaths !== undefined && imagePaths.length > 0) {
      for (const imgPath of imagePaths) {
        fileArgs.push('-f', imgPath);
      }
    }
    return [
      'run',
      '--format',
      'json',
      ...(resumeId !== undefined ? buildSafeResumeArgs('opencode', resumeId) : []),
      ...(resumeId !== undefined && forkSession === true ? ['--fork'] : []),
      ...(effectiveModel !== undefined ? ['-m', assertSafeCliFlagValue(effectiveModel, 'model')] : []),
      ...(effectiveVariant !== undefined
        ? ['--variant', assertSafeCliFlagValue(effectiveVariant, 'variant')]
        : []),
      ...fileArgs,
    ];
  }

  private async runRunFallback(
    rt: TurnRuntime,
    binary: string,
    resumeId: string | undefined,
    model: string | undefined,
    baseline: WorkspaceBaseline | null,
  ): Promise<DriverTurnResult> {
    rt.isRunFallback = true;
    rt.steerImpl = null;
    const queue = rt.queue;
    let state = createOpenCodeRunState();
    let mutatingPermissionRejection: string | null = null;
    const runEnv = buildOpenCodeRunEnv(rt.req, rt.env);

    const handle = await this.supervisor.spawnManaged({
      runId: rt.req.runId,
      command: binary,
      args: this.buildRunArgs(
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
      graceMs: STOP_GRACE_MS,
      onStdoutLine: (frame) => {
        const parsed = parseOpenCodeRunLine(frame.line, state, frame, { runId: rt.req.runId, sessionId: rt.req.sessionId });
        state = parsed.state;
        if (state.nativeSessionId !== null && rt.nativeSessionId === null) {
          rt.nativeSessionId = sanitizeNativeSessionId(state.nativeSessionId);
          queue.push(createCanonicalEvent({
            type: 'turn_started',
            adapterId: 'opencode',
            ...(rt.nativeSessionId !== null ? { nativeSessionId: rt.nativeSessionId } : {}),
            runId: rt.req.runId,
            sessionId: rt.req.sessionId,
            timestamp: nowIso(),
          }));
        }
        if (parsed.kind === 'events') {
          for (const ev of parsed.events) {
            if (ev.type === 'usage_updated') {
              rt.usage = usageFromEvent(ev);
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
        // `step_finish` (and only a completed run) carries the stopReason; the
        // no-step-finish scenario must keep `stopReason` undefined.
        if (state.stopReason !== undefined) {
          rt.stopReason = state.stopReason;
        }
        if (state.terminal === 'completed') {
          rt.text = state.text;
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
      // Process may have exited already; the exit path below reports it.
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

    if (isOpenCodeBinaryMissing(null, exit.exitCode, stderr)) {
      // The CLI never ran (spawn ENOENT or wrapper 127/126): exitCode stays null.
      rt.exitCode = null;
      rt.stopReason = 'error';
      return this.finishFailed(rt, 'error', describeOpenCodeBinaryMissing(binary));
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
      return this.finishFailed(rt, reason, state.errorMessage ?? 'opencode run reported an error');
    }
    if (mutatingPermissionRejection !== null) {
      rt.stopReason = 'error';
      return this.finishFailed(rt, 'error', mutatingPermissionRejection);
    }
    if (state.terminal === 'completed') {
      // `opencode-no-step-finish`: exit 0 WITHOUT step_finish -> completed, stopReason undefined.
      return this.finishCompleted(rt, baseline);
    }
    if (exit.exitCode !== null && exit.exitCode !== 0) {
      const message = stderr.trim().length > 0 ? stderr.trim() : `opencode run exited with code ${exit.exitCode}`;
      rt.stopReason = 'error';
      return this.finishFailed(rt, classifyTurnFailure({ message, stderr, exitCode: exit.exitCode }), message);
    }
    return this.finishCompleted(rt, baseline);
  }

  // ---------------------------------------------------------------------------------------------
  // Terminal helpers
  // ---------------------------------------------------------------------------------------------

  private finishFromTerminal(rt: TurnRuntime, terminal: OpenCodeTerminal, baseline: WorkspaceBaseline | null): Promise<DriverTurnResult> {
    if (terminal.kind === 'idle') {
      return this.finishCompleted(rt, baseline);
    }
    if (terminal.kind === 'aborted') {
      if (rt.timedOut && !rt.userAborted) {
        return Promise.resolve(this.finishTimedOut(rt));
      }
      rt.abortRequested = true;
      return Promise.resolve(this.finishAborted(rt, terminal));
    }
    const reason = classifyTurnFailure({
      aborted: false,
      timedOut: false,
      errorCode: terminal.errorName,
      httpStatus: terminal.statusCode,
      message: terminal.message,
      stderr: rt.stderrTail,
      exitCode: rt.exitCode,
    });
    rt.stopReason = 'error';
    return Promise.resolve(this.finishFailed(rt, reason, terminal.message));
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
    rt.queue.push(createCanonicalEvent({
      type: 'turn_completed',
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      timestamp: nowIso(),
      nativeSessionId: rt.nativeSessionId ?? '',
      ...(rt.stopReason !== undefined ? { stopReason: rt.stopReason } : {}),
      durationMs: Date.now() - rt.startedAt,
    }));
    const result: DriverTurnResult = {
      runId: rt.req.runId,
      sessionId: rt.req.sessionId,
      adapterId: 'opencode',
      status: 'completed',
      nativeSessionId: rt.nativeSessionId,
      processRunId: rt.processRunId,
      logPath: rt.logPath,
      stderrPath: rt.stderrPath,
      text: rt.text,
      ...(rt.stopReason !== undefined ? { stopReason: rt.stopReason } : {}),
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
      adapterId: 'opencode',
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
    return this.finishFailed(rt, 'error', `Turn timed out after ${rt.req.timeoutMs}ms`, undefined, 'timed_out');
  }

  private finishAborted(rt: TurnRuntime, settled: OpenCodeTerminal | null): DriverTurnResult {
    rt.exitCode = null;
    rt.stopReason = 'aborted';
    return this.finishFailed(rt, 'aborted', 'Turn aborted');
  }

  private finishError(rt: TurnRuntime, err: unknown, binary: string): DriverTurnResult {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const binaryMissing = isOpenCodeBinaryMissing(err, rt.exitCode, rt.stderrTail);
    const message = binaryMissing ? describeOpenCodeBinaryMissing(binary) : rawMessage;
    if (binaryMissing) {
      // The CLI never ran; the wrapper's own exit code is not the turn's.
      rt.exitCode = null;
    }
    const reason = classifyTurnFailure({
      aborted: false,
      timedOut: false,
      errorCode: err instanceof OpenCodeServeError ? err.code : null,
      message,
      stderr: rt.stderrTail,
      exitCode: rt.exitCode,
    });
    rt.stopReason = 'error';
    return this.finishFailed(rt, reason, message);
  }
}

const OPENCODE_RAW_PATH_METADATA_KEYS = [
  'filepath',
  'filePath',
  'file_path',
  'path',
  'target_file',
  'targetFile',
  'target_path',
  'targetPath',
  'parentDir',
  'directory',
  'dir',
  'files',
  'paths',
] as const;

export function buildOpenCodePermissionTrustInput(record: OpenCodePermissionRecord): {
  readonly toolName: string;
  readonly category: ReturnType<typeof categorizeTool>;
  readonly rawInput: Record<string, unknown>;
  readonly targetPaths: readonly string[];
  readonly cwdPaths: readonly string[];
  readonly command?: string;
} {
  const category =
    record.permission === 'external_directory' ? 'edit' : categorizeTool(record.permission);
  const rawInput: Record<string, unknown> = { ...(record.metadata ?? {}) };
  if (rawInput['filePath'] === undefined && rawInput['filepath'] !== undefined) {
    rawInput['filePath'] = rawInput['filepath'];
  }
  if (rawInput['directory'] === undefined && rawInput['parentDir'] !== undefined) {
    rawInput['directory'] = rawInput['parentDir'];
  }
  const rawPaths: string[] = [];
  for (const key of OPENCODE_RAW_PATH_METADATA_KEYS) {
    const val = rawInput[key];
    if (typeof val === 'string') {
      rawPaths.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          rawPaths.push(item);
        }
      }
    }
  }
  if (category !== 'bash' && record.patterns.length > 0) {
    rawPaths.push(...record.patterns);
  }
  if (rawPaths.length > 0) {
    rawInput['paths'] = rawPaths;
  }
  if (record.command.length > 0 && rawInput['command'] === undefined) {
    rawInput['command'] = record.command;
  }

  const extracted = extractToolTargets(record.permission, rawInput);
  const targetPaths = [...new Set([...record.targetPaths, ...extracted.targetPaths])];
  const command = record.command.length > 0 ? record.command : extracted.command;
  return {
    toolName: record.permission,
    category,
    rawInput,
    targetPaths,
    cwdPaths: extracted.cwdPaths,
    ...(command !== undefined ? { command } : {}),
  };
}

function usageFromEvent(ev: Extract<CanonicalAgentEvent, { type: 'usage_updated' }>): DriverTurnUsage {
  return {
    inputTokens: ev.inputTokens,
    outputTokens: ev.outputTokens,
    ...(ev.cachedInputTokens !== undefined ? { cachedInputTokens: ev.cachedInputTokens } : {}),
    ...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}),
    ...(ev.costUsd !== undefined ? { costUsd: ev.costUsd } : {}),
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

/** Exported for the fallback capability description (`interactiveApproval:false`). */
export const OPENCODE_RUN_FALLBACK = OPENCODE_RUN_FALLBACK_CAPABILITIES;

function hasObjectExternalDirectoryRuleInConfig(env?: NodeJS.ProcessEnv): boolean {
  const cfgPath = typeof env?.['OPENCODE_CONFIG'] === 'string' ? env['OPENCODE_CONFIG'].trim() : '';
  if (cfgPath.length === 0) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    const perm = parsed['permission'];
    if (typeof perm === 'object' && perm !== null && !Array.isArray(perm)) {
      const ext = (perm as Record<string, unknown>)['external_directory'];
      return typeof ext === 'object' && ext !== null && !Array.isArray(ext);
    }
  } catch {
    // Ignore missing or invalid config file.
  }
  return false;
}

/**
 * Computes `OPENCODE_PERMISSION` rules for non-interactive `opencode run` fallback
 * (`interactiveApproval: false`) matching the turn's trust mode and sandbox constraints.
 */
export function buildOpenCodeRunPermissionConfig(
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
  env?: NodeJS.ProcessEnv,
): Record<string, 'allow' | 'ask' | 'deny'> {
  if (req.disableAllTools === true) {
    return { '*': 'deny' };
  }
  if (req.workspaceBound === false) {
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      read: 'deny',
      glob: 'deny',
      grep: 'deny',
      list: 'deny',
      external_directory: 'deny',
    };
  }
  if (req.readOnly === true) {
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      multiedit: 'deny',
      bash: 'deny',
      ...(hasObjectExternalDirectoryRuleInConfig(env) ? {} : { external_directory: 'deny' as const }),
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    };
  }
  const trustMode = req.trustMode ?? DEFAULT_TRUST_MODE;
  if (trustMode === 'strict') {
    // Non-interactive `opencode run` auto-rejects `'ask'` with PermissionRejectedError while keeping
    // mutating tools in the model's tool schema (whereas `'deny'` hides them and turns calls into
    // `tool: 'invalid'`, allowing the run to settle `completed` with 0 bytes on disk).
    return {
      edit: 'ask',
      write: 'ask',
      patch: 'ask',
      multiedit: 'ask',
      bash: 'ask',
      external_directory: 'ask',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
    };
  }
  if (trustMode === 'full_trust') {
    return { '*': 'allow' };
  }
  return {
    edit: 'allow',
    write: 'allow',
    patch: 'allow',
    multiedit: 'allow',
    bash: 'allow',
    external_directory: 'ask',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
  };
}

export function buildOpenCodeRunEnv(
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    OPENCODE_PERMISSION: JSON.stringify(buildOpenCodeRunPermissionConfig(req, baseEnv)),
  };
}

const OPENCODE_RUN_PERMISSION_REJECTION_PATTERNS: readonly RegExp[] = [
  /\bPermission(?:Rejected|Denied|Corrected)Error\b/i,
  /\buser rejected permission\b/i,
  /\bspecified a rule which prevents you from using this specific tool call\b/i,
  /\bpermission\b[\s\S]{0,60}\b(?:rejected|denied|blocked|prohibited|not allowed|unauthorized|required)\b/i,
  /\bsandbox\b[\s\S]{0,60}\b(?:rejected|denied|blocked|read-only|readonly|violation|not permitted)\b/i,
  /\b(?:EACCES|EPERM|EROFS)\b/,
  /\b(?:operation not permitted|access is denied|read-only file system)\b/i,
];

function stringifyToolOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  if (output === undefined || output === null) {
    return '';
  }
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

const OPENCODE_RUN_UNAVAILABLE_TOOL_PATTERN =
  /\bunavailable tool\s+['"]?([A-Za-z0-9_.:-]+)['"]?/i;

function isMutatingBlockedByPolicy(
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
): boolean {
  return (
    req.disableAllTools === true ||
    req.workspaceBound === false ||
    req.readOnly === true ||
    (req.trustMode ?? DEFAULT_TRUST_MODE) === 'strict'
  );
}

function isMutatingToolName(name: string): boolean {
  const cat = categorizeTool(name);
  return cat === 'edit' || cat === 'bash';
}

export function detectOpenCodeRunInvalidMutatingToolStart(
  ev: Extract<CanonicalAgentEvent, { type: 'tool_call_started' }>,
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
): string | null {
  if (ev.toolName !== 'invalid' || !isMutatingBlockedByPolicy(req)) {
    return null;
  }
  if (typeof ev.input === 'object' && ev.input !== null && !Array.isArray(ev.input)) {
    const rec = ev.input as Record<string, unknown>;
    const attemptedTool = typeof rec['tool'] === 'string' ? rec['tool'].trim() : '';
    if (attemptedTool.length > 0 && isMutatingToolName(attemptedTool)) {
      const detail = typeof rec['error'] === 'string' && rec['error'].trim().length > 0
        ? rec['error'].trim()
        : `unavailable tool '${attemptedTool}'`;
      return `OpenCode run mutating tool "${attemptedTool}" blocked by permission/sandbox policy: ${detail}`;
    }
    if (typeof rec['error'] === 'string') {
      const match = OPENCODE_RUN_UNAVAILABLE_TOOL_PATTERN.exec(rec['error']);
      if (match?.[1] && isMutatingToolName(match[1])) {
        return `OpenCode run mutating tool "${match[1]}" blocked by permission/sandbox policy: ${rec['error'].trim()}`;
      }
    }
  }
  return null;
}

/**
 * Returns a truthful failure message when a mutating tool (`edit` or `bash`) in
 * `opencode run` fallback fails because of a permission or sandbox rejection,
 * while ignoring benign non-permission errors (such as `read` `ENOENT`).
 */
export function detectOpenCodeRunMutatingPermissionRejection(
  ev: Extract<CanonicalAgentEvent, { type: 'tool_call_finished' }>,
  req: Pick<DriverTurnRequest, 'disableAllTools' | 'workspaceBound' | 'readOnly' | 'trustMode'>,
): string | null {
  const text = stringifyToolOutput(ev.output).trim();
  const mutatingBlockedByPolicy = isMutatingBlockedByPolicy(req);
  if (ev.toolName === 'invalid' && mutatingBlockedByPolicy) {
    const match = OPENCODE_RUN_UNAVAILABLE_TOOL_PATTERN.exec(text);
    if (match?.[1] && isMutatingToolName(match[1])) {
      return `OpenCode run mutating tool "${match[1]}" blocked by permission/sandbox policy: ${text}`;
    }
  }
  if (!ev.isError) {
    return null;
  }
  if (ev.category !== 'edit' && ev.category !== 'bash') {
    return null;
  }
  if (OPENCODE_RUN_PERMISSION_REJECTION_PATTERNS.some((re) => re.test(text))) {
    return `OpenCode run mutating tool "${ev.toolName}" rejected by permission/sandbox policy: ${text}`;
  }
  if (text.length === 0 && mutatingBlockedByPolicy) {
    return `OpenCode run mutating tool "${ev.toolName}" failed under restrictive permission policy (${req.trustMode ?? DEFAULT_TRUST_MODE}).`;
  }
  return null;
}
