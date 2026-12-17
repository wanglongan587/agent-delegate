import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ensurePrivateDirectory } from '../../config/index.js';
import {
  type AdapterDoctorStatus,
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  type DriverCapabilities,
  type PermissionDecision,
  type TurnFailureReason,
} from '@agent-delegate/shared';
import type { SandboxMounter, WorkspaceBaseline } from '../../sandbox/index.js';
import type { ManagedExitResult, ManagedProcessHandle, ProcessSupervisor } from '../../supervisor/index.js';
import { resolveSpawnTarget } from '../../supervisor/win32-spawn.js';
import type { OversizedLineInfo, StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';
import {
  describeStartupFailure,
  getAmbientProbeAbortSignal,
  isStartupFailure,
  looksLikeAuthFile,
  probeCliVersion,
  readTailOfFile,
  runProbeCommand,
  StderrTail,
} from '../_shared/driver-utils.js';
import { withProcessSpawnObserver, type DriverProcessSpawnListener } from '../_shared/driver-process-info.js';
import {
  AsyncEventQueue,
  assertSafeCliFlagValue,
  assertSafeNativeSessionId,
  assertSafeSessionId,
  classifyTurnFailure,
  createCanonicalEvent,
  getStartupToolPolicy,
  type DriverProbeOptions,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  type DriverTurnTerminalStatus,
  type DriverTurnUsage,
  type PermissionBroker,
  resolveAdapterBinary,
} from '../core/index.js';
import {
  PI_MISSING_SESSION_ID_MESSAGE,
  PiStreamParser,
} from './pi-stream-parser.js';

export { PI_MISSING_SESSION_ID_MESSAGE, PiStreamParser } from './pi-stream-parser.js';
export { StderrTail } from '../_shared/driver-utils.js';

/** Minimal mounter surface the driver consumes: baseline capture + post-turn allowPaths verification. */
export type DriverMounter = Pick<SandboxMounter, 'captureWorkspaceBaseline' | 'verifyAllowPaths'>;

/** Minimal supervisor surface the driver consumes (structural; `ProcessSupervisor` satisfies it). */
export type DriverSupervisor = Pick<ProcessSupervisor, 'spawnManaged'>;

export interface PiDriverOptions {
  readonly supervisor: DriverSupervisor;
  /** Post-turn allowPaths verification seam (SandboxMounter satisfies it; tests use structural stubs). */
  readonly mounter?: DriverMounter;
  readonly broker: PermissionBroker;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  /**
   * Live process identity observer: fired the moment the turn's managed process spawn resolves
   * (process_runs row already carries pid + log paths), so orchestrators can report the live
   * `processRunId` while the turn is still active. Never fired on spawn failure.
   */
  readonly onProcessSpawned?: DriverProcessSpawnListener;
}

export const PI_DRIVER_CAPABILITIES: Readonly<DriverCapabilities> = DEFAULT_DRIVER_CAPABILITIES.pi;

/** Environment variable Pi reads `models.json` / default session from. */
export const PI_CODING_AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';
export const PI_SESSION_FILE_NAME = 'session.jsonl';
export const PI_AGENT_DIR_NAME = 'pi-agent';
export const DEFAULT_PI_GRACE_MS = 3000;
/**
 * Pi's own session bookkeeping lives inside its agent dir (`session.jsonl`, models cache, …).
 * When the session file sits INSIDE the verified workspace (e.g. the F20 service falls back to
 * `cwd = sandboxDir`), that subtree is driver-managed state, not a user workspace edit, and is
 * excluded from post-turn allowPaths verification. Edits anywhere else stay fully verified.
 */
export const PI_SESSION_STATE_DIR_NAME = PI_AGENT_DIR_NAME;
const ABORT_MESSAGE = 'Turn aborted by user.';
const DEFAULT_LIST_MODELS_TIMEOUT_MS = 10_000;

export type PiSessionResolution =
  | { readonly ok: true; readonly sessionPath: string; readonly agentDir: string }
  | { readonly ok: false; readonly message: string };

/**
 * Pure resolution of the Pi session file:
 * 1. `req.sandboxDir` → `<sandboxDir>/pi-agent/session.jsonl`
 * 2. `req.env.PI_CODING_AGENT_DIR` → `<dir>/session.jsonl`
 * 3. otherwise → `ok: false` (the driver throws synchronously from `startTurn`).
 */
export function resolvePiSessionPath(req: DriverTurnRequest): PiSessionResolution {
  if (req.sandboxDir !== undefined && req.sandboxDir.trim().length > 0) {
    const agentDir = path.join(path.resolve(req.sandboxDir), PI_AGENT_DIR_NAME);
    return { ok: true, sessionPath: path.join(agentDir, PI_SESSION_FILE_NAME), agentDir };
  }
  const envDir = req.env?.[PI_CODING_AGENT_DIR_ENV];
  if (envDir !== undefined && envDir.trim().length > 0) {
    const agentDir = path.resolve(envDir);
    return { ok: true, sessionPath: path.join(agentDir, PI_SESSION_FILE_NAME), agentDir };
  }
  return {
    ok: false,
    message: `PiDriver requires req.sandboxDir or env.${PI_CODING_AGENT_DIR_ENV} to locate the Pi session file.`,
  };
}

export interface PiSupportedFlags {
  readonly noContextFiles: '--no-context-files' | '-nc' | null;
  readonly noExtensions: '--no-extensions' | '-ne' | null;
  readonly noMcp: boolean;
}

export const DEFAULT_PI_SUPPORTED_FLAGS: Readonly<PiSupportedFlags> = {
  noContextFiles: '-nc',
  noExtensions: '-ne',
  noMcp: true,
};

/**
 * Parses `pi --help` stdout/stderr to detect which isolation flags this Pi binary actually
 * supports (real `@mariozechner/pi-coding-agent` 0.x omits `--no-mcp` and `-nc` in some versions).
 */
export function parsePiHelpSupportedFlags(helpOutput: string): PiSupportedFlags {
  const hasShortNc = /(?:^|[\s,])(-nc)(?=[\s,]|$)/m.test(helpOutput);
  const hasLongNc = /(?:^|[\s,])(--no-context-files)(?=[\s,]|$)/m.test(helpOutput);
  const hasShortNe = /(?:^|[\s,])(-ne)(?=[\s,]|$)/m.test(helpOutput);
  const hasLongNe = /(?:^|[\s,])(--no-extensions)(?=[\s,]|$)/m.test(helpOutput);
  const hasNoMcp = /(?:^|[\s,])(--no-mcp)(?=[\s,]|$)/m.test(helpOutput);
  return {
    noContextFiles: hasShortNc ? '-nc' : hasLongNc ? '--no-context-files' : null,
    noExtensions: hasShortNe ? '-ne' : hasLongNe ? '--no-extensions' : null,
    noMcp: hasNoMcp,
  };
}

export interface PiTurnPlan {
  readonly binary: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionPath: string;
  readonly agentDir: string;
  readonly policyMode: 'none' | 'read_only' | 'writable';
}

/**
 * Builds the exact `pi` argv for one turn (pure; throws synchronously on unsafe input).
 *
 * ```
 * pi --mode json --session <path> [-nc|--no-context-files] [-ne|--no-extensions] [--no-mcp]
 *    [--model <m>] [--append-system-prompt <text>] <toolsFlag>
 * ```
 * with prompt delivered via `stdin` and `env.PI_CODING_AGENT_DIR = dirname(sessionPath)` forced.
 */
export function buildPiTurnPlan(
  req: DriverTurnRequest,
  deps: { readonly env: NodeJS.ProcessEnv; readonly supportedFlags?: PiSupportedFlags },
): PiTurnPlan {
  const session = resolvePiSessionPath(req);
  if (!session.ok) {
    throw new Error(session.message);
  }
  const resolved = resolveAdapterBinary('pi', { binaryPath: req.binaryPath, env: deps.env });
  const startupPolicy = getStartupToolPolicy({
    disableAllTools: req.disableAllTools,
    workspaceBound: req.workspaceBound,
    readOnly: req.readOnly,
    trustMode: req.trustMode,
    allowPaths: req.allowPaths,
  });

  const flags = deps.supportedFlags ?? DEFAULT_PI_SUPPORTED_FLAGS;
  const isolationArgs: string[] = [];
  if (flags.noContextFiles !== null) {
    isolationArgs.push(flags.noContextFiles);
  }
  if (flags.noExtensions !== null) {
    isolationArgs.push(flags.noExtensions);
  }
  if (flags.noMcp) {
    isolationArgs.push('--no-mcp');
  }

  const modelArgs = req.model !== undefined ? ['--model', assertSafeCliFlagValue(req.model, 'model')] : [];
  const thinkingArgs = req.reasoningEffort !== undefined
    ? ['--thinking', assertSafeCliFlagValue(req.reasoningEffort, 'reasoningEffort')]
    : [];
  const systemPromptArgs = req.systemPrompt !== undefined && req.systemPrompt.trim().length > 0
    ? ['--append-system-prompt', assertSafeCliFlagValue(req.systemPrompt, 'systemPrompt', { allowLeadingDash: true, allowMultiline: true })]
    : [];
  const toolsFlag = startupPolicy.piToolsFlag;

  const imageFileArgs =
    req.images !== undefined && req.images.length > 0
      ? ['--', ...req.images.map((img) => `@${img.filePath}`)]
      : [];

  const args = [
    '--mode',
    'json',
    '--session',
    session.sessionPath,
    ...isolationArgs,
    ...modelArgs,
    ...thinkingArgs,
    ...systemPromptArgs,
    ...toolsFlag,
    ...imageFileArgs,
  ];

  const env: NodeJS.ProcessEnv = { ...deps.env, [PI_CODING_AGENT_DIR_ENV]: session.agentDir };

  return {
    binary: resolved.binary,
    args,
    cwd: req.cwd ?? req.sandboxDir ?? os.tmpdir(),
    env,
    sessionPath: session.sessionPath,
    agentDir: session.agentDir,
    policyMode: startupPolicy.mode,
  };
}

/**
 * Parses `pi --list-models` stdout, handling both single-column `<provider>/<model>` lines and
 * multi-column tables (`provider  model  context  max-out  thinking  images`), while filtering
 * headers, dividers, and empty/login hints such as `"No models available..."`.
 */
export function parsePiListModelsOutput(stdout: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    if (/^[-─=]+(?:\s+[-─=]+)*$/.test(line)) {
      continue;
    }
    if (/^provider\s+model\b/i.test(line)) {
      continue;
    }
    if (
      /^no models available\b/i.test(line) ||
      /^set an api key\b/i.test(line) ||
      /^run \/login\b/i.test(line)
    ) {
      continue;
    }
    const cols = line.split(/\s+/);
    let modelId: string | null = null;
    if (cols.length === 1) {
      const single = cols[0]!;
      if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/.test(single)) {
        modelId = single;
      }
    } else if (cols.length >= 2) {
      const provider = cols[0]!;
      const model = cols[1]!;
      if (/^[A-Za-z0-9._-]+$/.test(provider) && /^[A-Za-z0-9._:/-]+$/.test(model)) {
        modelId = model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
      }
    }
    if (modelId !== null && !seen.has(modelId)) {
      seen.add(modelId);
      models.push(modelId);
    }
  }
  return models;
}

export class PiDriver {
  readonly adapterId = 'pi' as const;
  readonly capabilities: Readonly<DriverCapabilities> = PI_DRIVER_CAPABILITIES;

  private readonly supervisor: DriverSupervisor;
  private readonly mounter?: DriverMounter;
  readonly broker: PermissionBroker;
  private readonly env: NodeJS.ProcessEnv;
  private readonly userHomeDir: string;
  private readonly now: () => string;

  private readonly inFlight = new Map<
    string,
    { readonly sessionId: string | undefined; readonly abort: () => Promise<void> }
  >();
  private readonly flagCache = new Map<string, PiSupportedFlags>();

  constructor(options: PiDriverOptions) {
    // Observe the spawn seam (not the turn code): every managed process this driver spawns
    // reports its live identity through the same wrapper.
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

  // ---------------------------------------------------------------------------------------
  // probe()
  // ---------------------------------------------------------------------------------------

  async probe(opts: DriverProbeOptions = {}): Promise<AdapterDoctorStatus> {
    const env = opts.env ?? this.env;
    const resolved = resolveAdapterBinary('pi', { binaryPath: opts.binaryPath, env });
    const probeCwd = opts.cwd ?? os.tmpdir();
    const capabilities = this.capabilities;

    const probe = await probeCliVersion({ binary: resolved.binary, env, cwd: probeCwd, timeoutMs: opts.timeoutMs });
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

    const availableModels = await this.listModels(resolved.binary, env, probeCwd);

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

  /** `pi --list-models` → one model id per line; any failure or abort degrades to `[]`. */
  private async listModels(binary: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string[]> {
    const res = await runProbeCommand({
      binary,
      args: ['--list-models'],
      env,
      cwd,
      timeoutMs: DEFAULT_LIST_MODELS_TIMEOUT_MS,
      maxBytes: 1024 * 1024,
    });
    if (!res.ok) {
      return [];
    }
    return parsePiListModelsOutput(res.stdout);
  }

  /**
   * Probes `pi --help` asynchronously on demand (only triggered when a Pi binary exits non-zero
   * rejecting an isolation flag like `--no-mcp` or `-nc`) and caches the detected flags per binary
   * path so subsequent turns never pay the probe cost or retry.
   */
  private probeSupportedFlags(
    binary: string,
    env: NodeJS.ProcessEnv,
    cwd: string,
    attempted: PiSupportedFlags,
  ): Promise<PiSupportedFlags> {
    const cached = this.flagCache.get(binary);
    if (cached !== undefined && !piFlagsEqual(cached, attempted)) {
      return Promise.resolve(cached);
    }
    return new Promise<PiSupportedFlags>((resolve) => {
      const target = resolveSpawnTarget(binary, ['--help'], env);
      execFile(
        target.command,
        [...target.args],
        {
          cwd,
          env,
          timeout: 2000,
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 512 * 1024,
        },
        (_err, stdout, stderr) => {
          const combined = `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`;
          let next: PiSupportedFlags;
          if (/--mode\b|--session\b/.test(combined)) {
            next = parsePiHelpSupportedFlags(combined);
          } else {
            next = { noContextFiles: null, noExtensions: null, noMcp: false };
          }
          // If --help didn't narrow the flags we just failed with, fall back to minimal flags.
          if (piFlagsEqual(next, attempted)) {
            next = { noContextFiles: null, noExtensions: null, noMcp: false };
          }
          this.flagCache.set(binary, next);
          resolve(next);
        },
      ).stdin?.end();
    });
  }

  // ---------------------------------------------------------------------------------------
  // startTurn()
  // ---------------------------------------------------------------------------------------

  startTurn(req: DriverTurnRequest): DriverTurnHandle {
    // Synchronous guards: unsafe ids / flag values throw BEFORE anything is spawned.
    const sessionId = assertSafeSessionId(req.sessionId);
    // Pi resumes via the sandbox session FILE, never a raw remote id: validate only.
    if (req.resumeNativeSessionId !== undefined) {
      assertSafeNativeSessionId(req.resumeNativeSessionId);
    }
    const env = req.env ?? this.env;
    const plan = buildPiTurnPlan(req, { env });

    // An ALREADY-aborted signal is strictly knowable here: a cancelled turn performs NO
    // side-effecting setup (no session directory is created), and the run body settles
    // `aborted` with zero spawns.
    const preAborted = req.signal?.aborted === true;

    // 0700 private directory for the session file. `ensurePrivateDirectory` never creates
    // ancestors (and never changes ancestor permissions), so missing ancestors are created
    // first — the same two-step pattern `SandboxMounter` uses — then the agent dir is hardened.
    if (!preAborted) {
      try {
        fs.mkdirSync(path.dirname(plan.agentDir), { recursive: true });
        ensurePrivateDirectory(plan.agentDir);
      } catch (err) {
        throw new Error(
          `PiDriver could not prepare the session directory "${plan.agentDir}": ${err instanceof Error ? err.message : String(err)}`,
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

    // `turn_started` marks "the CLI process exists". It is pushed right after `spawnManaged`
    // resolves (post-spawn) so a `running` run always has a live process identity — matching
    // codex/opencode, which emit it only after their transport is up. Pre-spawn terminal paths
    // (pre-abort / baseline failure) push it just before their terminal event via
    // `pushTurnStartedOnce`, preserving the [turn_started, turn_failed] shape with zero spawns.
    let turnStartedPushed = false;
    const pushTurnStartedOnce = (): void => {
      if (turnStartedPushed) {
        return;
      }
      turnStartedPushed = true;
      queue.push(createCanonicalEvent({ type: 'turn_started', ...eventBase(), adapterId: 'pi' }));
    };

    let handleRef: ManagedProcessHandle | null = null;
    let abortRequested = false;
    let abortPromise: Promise<void> | null = null;
    let removeSignalListener: (() => void) | null = null;
    // Latch for the spawn window: an abort requested BEFORE `spawnManaged` resolves has no handle
    // to stop. It waits here and is RE-APPLIED to the handle the run path publishes, instead of
    // caching a resolved no-op promise (which left `result` unresolved forever and leaked the child
    // until `shutdownAll()`; `disposeSession()` inherited the same trap).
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

    const doAbort = (): Promise<void> => {
      abortRequested = true;
      if (abortPromise !== null) {
        return abortPromise;
      }
      abortPromise = (async () => {
        this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
        const live = handleRef;
        if (live !== null) {
          await live.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
          return;
        }
        // No handle YET: wait for the spawn window to close (the run path settles the latch on
        // EVERY exit: pre-aborted, baseline failure, spawn failure, spawned) and stop what exists.
        const spawned = await spawnOutcome;
        if (spawned !== null) {
          await spawned.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
        }
      })();
      return abortPromise;
    };

    // Exactly ONE terminal event and ONE `result` resolution, whatever the abort/spawn interleaving.
    let settled = false;
    const finish = (result: DriverTurnResult, terminal: CanonicalAgentEvent | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      // Preserve the [turn_started, terminal] event shape on paths that finalize before the
      // post-spawn push (pre-abort, baseline capture failure, spawn failure).
      pushTurnStartedOnce();
      if (terminal !== null) {
        // Terminal event is pushed BEFORE `result` resolves.
        queue.push(terminal);
      }
      this.inFlight.delete(runId);
      removeSignalListener?.();
      removeSignalListener = null;
      resolveResult(result);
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
          // No handle ⇒ no process was ever spawned (e.g. ENOENT): never fabricate a process id
          // (matches the abort path below, which already reports handleRef?.runId ?? null).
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
      errorMessage: ABORT_MESSAGE,
    });

    const abortTerminal = (): CanonicalAgentEvent => {
      const nativeSessionId = parser.nativeSessionId();
      return createCanonicalEvent({
        type: 'turn_failed',
        ...eventBase(),
        ...(nativeSessionId !== null ? { nativeSessionId } : {}),
        reason: 'aborted',
        message: ABORT_MESSAGE,
      });
    };

    const run = async (): Promise<void> => {
      let baseline: WorkspaceBaseline | null = null;

      // Strictly-knowable pre-abort: an ALREADY-aborted signal (or an abort requested during the
      // synchronous section above) is knowable before ANY pre-spawn work — settle `aborted` with
      // zero spawns and zero side-effecting setup, even when no mounter provides a pre-spawn await.
      if (abortRequested || req.signal?.aborted) {
        abortRequested = true;
        publishSpawnOutcome(null);
        finish(abortResult(), abortTerminal());
        return;
      }

      try {
        if (this.mounter !== undefined && req.workspaceBound !== false) {
          baseline = await this.mounter.captureWorkspaceBaseline(plan.cwd, {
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
        finish(abortResult(), abortTerminal());
        return;
      }

      let supportedFlags = this.flagCache.get(plan.binary) ?? DEFAULT_PI_SUPPORTED_FLAGS;
      let activeParser = parser;
      let activeStderrTail = stderrTail;
      let attemptRunId = runId;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const spawnPlan = buildPiTurnPlan(req, { env, supportedFlags });
        attemptRunId = attempt === 0 ? runId : `${runId}_compat`;
        if (attempt > 0) {
          activeParser = new PiStreamParser();
          activeStderrTail = new StderrTail();
        }

        let spawned: ManagedProcessHandle;
        try {
          spawned = await this.supervisor.spawnManaged({
            runId: attemptRunId,
            command: spawnPlan.binary,
            args: spawnPlan.args,
            cwd: spawnPlan.cwd,
            env: spawnPlan.env,
            graceMs: DEFAULT_PI_GRACE_MS,
            ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
            onStdoutLine: (frame: StdoutLineFrame) => {
              for (const ev of activeParser.ingest(frame, { runId, sessionId, timestamp: this.now() })) {
                queue.push(createCanonicalEvent(ev));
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
          publishSpawnOutcome(null);
          failWithError(err, null);
          return;
        }
        handleRef = spawned;
        // The handle now exists: release any abort that arrived during the spawn window BEFORE the
        // stdin close below, so `abort()` / `disposeSession()` / an external signal act on it.
        publishSpawnOutcome(spawned);
        // The CLI process exists (the supervisor row already carries pid + log paths and the
        // spawn observer has fired): NOW the turn is observably started.
        pushTurnStartedOnce();

        // Abort racing the spawn: the process is running and nothing was delivered to it. Stop it
        // through the normal grace path and finalize `aborted` — never leave it running.
        if (abortRequested || req.signal?.aborted) {
          abortRequested = true;
          handleRef = null;
          await spawned.stop(DEFAULT_PI_GRACE_MS).catch(() => {});
          await spawned.wait().catch(() => null);
          this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
          finish(abortResult(), abortTerminal());
          return;
        }

        // Deliver prompt via stdin so `@`-prefixed prompts are not parsed as `@file` attachments.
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
          handleRef = null;

          // Reactive compatibility recovery for Pi 0.x CLIs that reject `--no-mcp` / `-nc`:
          // only probe `--help` when the CLI actually exited non-zero complaining about a flag
          // before producing any session output, then transparently retry once with cached flags.
          if (
            attempt === 0 &&
            !abortRequested &&
            !req.signal?.aborted &&
            !exit.timedOut &&
            !exit.stopRequested &&
            exit.exitCode !== 0 &&
            activeParser.nativeSessionId() === null &&
            activeParser.snapshot().text.length === 0
          ) {
            const attemptStderr = readTailOfFile(stderrPath, activeStderrTail.value);
            if (looksLikeUnsupportedPiFlagError(attemptStderr)) {
              const nextFlags = await this.probeSupportedFlags(
                plan.binary,
                plan.env,
                plan.cwd,
                supportedFlags,
              );
              if (abortRequested || req.signal?.aborted) {
                abortRequested = true;
                this.broker.expirePendingForRun(runId, 'Turn aborted before permission was resolved.');
                finish(abortResult(), abortTerminal());
                return;
              }
              if (!piFlagsEqual(nextFlags, supportedFlags)) {
                supportedFlags = nextFlags;
                continue;
              }
            }
          }

          this.broker.expirePendingForRun(runId, 'Turn finished before permission was resolved.');
          const outcome = await this.resolveOutcome(
            req,
            sessionId,
            attemptRunId,
            plan,
            activeParser,
            queue,
            exit,
            logPath,
            stderrPath,
            startedAtMs,
            activeStderrTail.value,
            baseline,
            abortRequested,
          );
          finish(outcome.result, outcome.terminal);
          return;
        } catch (err) {
          handleRef = null;
          failWithError(err, null);
          return;
        }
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

    const handle: DriverTurnHandle = {
      runId,
      sessionId,
      adapterId: 'pi',
      events: queue,
      result: resultPromise,
      abort: doAbort,
    };
    this.inFlight.set(runId, { sessionId, abort: doAbort });
    void run();
    return handle;
  }

  // ---------------------------------------------------------------------------------------
  // Terminal mapping (after `wait()`)
  // ---------------------------------------------------------------------------------------

  private async resolveOutcome(
    req: DriverTurnRequest,
    sessionId: string,
    processRunId: string,
    plan: PiTurnPlan,
    parser: PiStreamParser,
    queue: AsyncEventQueue<CanonicalAgentEvent>,
    exit: ManagedExitResult,
    logPath: string,
    stderrPath: string,
    startedAtMs: number,
    stderrTail: string,
    baseline: WorkspaceBaseline | null,
    abortRequested: boolean,
  ): Promise<{ result: DriverTurnResult; terminal: CanonicalAgentEvent }> {
    const runId = req.runId;
    const snapshot = parser.snapshot();
    const nativeSessionId = parser.nativeSessionId();
    const stopReason = parser.stopReason() ?? undefined;
    // Single normalization for CLASSIFICATION only (matches classifyTurnFailure, which trims
    // and case-folds): padded/mixed-case forms like "Length", " length ", "ERROR\n", " aborted "
    // must hit the same failure/abort gates as their exact forms. The RAW stopReason stays in
    // emitted result fields and diagnostic messages — nothing user-visible changes.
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
        timestamp: this.now(),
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
      return failed('aborted', 'aborted', ABORT_MESSAGE);
    }

    const authoritativeStderr = readTailOfFile(stderrPath, stderrTail);

    // `stopReason: 'length'` is a silent exit-0 failure (F19): the model hit its output-token
    // limit and the answer is truncated — the requested work did NOT complete. It must fail
    // with reason 'error' (classifyTurnFailure maps a non-abort/non-429 stopReason to 'error'),
    // never `completed`. `error` / `aborted` / 429 paths are unchanged.
    const stopIsError = normalizedStopReason === 'error' || normalizedStopReason === 'length' || piErrorMessage !== null;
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

    // Error fidelity: ONLY a genuine STARTUP failure (the process failed AND never produced a
    // session header, assistant output, or a terminal agent_end/turn_end fact) reports the real
    // process outcome + stderr tail — e.g. a systemd spawn refusal ("Unit ... was already loaded
    // or has a fragment file") must never be masked by the downstream "no session id" symptom.
    // Mid-turn failures with a structured CLI diagnostic (rate-limit, exit-0 error) keep their
    // exact clean message above; mid-turn crashes keep the stderr-tail crash branch below.
    // The exit record's stderr log is authoritative (synced by `wait()`); the streamed tail is
    // the fallback. The F19 missing-session-id message stays reserved for the GENUINE case: the
    // process ran (exit 0 / produced output) but the session file yielded no usable id.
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

    // Missing session id is a hard failure (F19 "missing session_id check").
    if (nativeSessionId === null) {
      return failed('failed', 'error', PI_MISSING_SESSION_ID_MESSAGE);
    }

    const stopIsAbort = normalizedStopReason !== undefined && /^(?:aborted|cancelled|canceled)$/.test(normalizedStopReason);
    if (stopIsAbort) {
      return failed('aborted', 'aborted', messageOrDefault(piErrorMessage));
    }

    if (!snapshot.sawAgentEnd) {
      // Crashed before the agent_end frame: exit≠0 (crash) or signal.
      const tail = authoritativeStderr.trim();
      const message = tail.length > 0
        ? tail
        : exit.signal !== null
          ? `Pi terminated by ${exit.signal} before agent_end.`
          : `Pi exited with code ${exit.exitCode} before agent_end.`;
      return failed('failed', 'error', message);
    }

    // Success: exactly one usage_updated, then post-turn allowPaths verification.
    if (usage !== null) {
      queue.push(createCanonicalEvent({ type: 'usage_updated', runId, sessionId, timestamp: this.now(), ...usage }));
    }

    if (this.mounter !== undefined && baseline !== null && req.workspaceBound !== false) {
      let outOfScope: readonly string[] = [];
      let verifyError: unknown = null;
      try {
        const verification = await this.mounter.verifyAllowPaths(plan.cwd, baseline, req.allowPaths ?? [], {
          readOnly: req.readOnly,
          allowWholeWorkspace:
            req.allowWholeWorkspace === true && req.readOnly !== true && req.disableAllTools !== true,
          ...(req.skipNestedGitScan !== undefined
            ? { skipNestedGitScan: req.skipNestedGitScan }
            : {}),
        });
        if (!verification.ok) {
          outOfScope = filterPiSessionStatePaths(plan.cwd, plan.agentDir, verification.outOfScopePaths);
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
      },
      terminal: createCanonicalEvent({
        type: 'turn_completed',
        runId,
        sessionId,
        timestamp: this.now(),
        nativeSessionId,
        ...(stopReason !== undefined ? { stopReason } : {}),
        durationMs,
      }),
    };
  }

  // ---------------------------------------------------------------------------------------
  // AgentDriver: resolvePermission / disposeSession (Pi: interactiveApproval = false)
  // ---------------------------------------------------------------------------------------

  /** Pi never suspends on permissions; resolving an unknown id is a no-op. */
  async resolvePermission(requestId: string, decision: PermissionDecision, reason?: string): Promise<void> {
    this.broker.resolve(requestId, decision, reason);
  }

  async disposeSession(sessionId: string): Promise<void> {
    const aborts: Array<() => Promise<void>> = [];
    for (const entry of this.inFlight.values()) {
      if (entry.sessionId === sessionId) {
        aborts.push(entry.abort);
      }
    }
    for (const abort of aborts) {
      await abort();
    }
    this.broker.disposeSession(sessionId, 'Session disposed.');
  }

  async disposeAll(): Promise<void> {
    const aborts = [...this.inFlight.values()].map((entry) => entry.abort);
    await Promise.allSettled(aborts.map((abort) => abort()));
  }
}

function messageOrDefault(message: string | null): string {
  return message !== null && message.trim().length > 0 ? message : ABORT_MESSAGE;
}

function piFlagsEqual(a: PiSupportedFlags, b: PiSupportedFlags): boolean {
  return (
    a.noContextFiles === b.noContextFiles &&
    a.noExtensions === b.noExtensions &&
    a.noMcp === b.noMcp
  );
}

function looksLikeUnsupportedPiFlagError(stderr: string): boolean {
  if (stderr.trim().length === 0) {
    return false;
  }
  return (
    /(?:unknown|unrecognized|invalid|unexpected)\s+(?:option|flag|argument|switch)/i.test(stderr) ||
    /(?:--no-mcp|-nc|--no-context-files|-ne|--no-extensions)/i.test(stderr)
  );
}

/**
 * Removes reported out-of-scope paths that lie inside Pi's own session-state directory
 * (`<sandboxDir>/pi-agent` by default) WHEN that directory is inside the verified workspace.
 * The Pi CLI writes its session JSONL there on every turn; that write is driver infrastructure,
 * not an agent workspace edit. Paths outside the agent dir are returned untouched, and nothing
 * is filtered when the agent dir lives outside the workspace (the normal sandbox layout).
 */
export function filterPiSessionStatePaths(
  cwd: string,
  agentDir: string,
  outOfScopePaths: readonly string[],
): readonly string[] {
  const rel = path.relative(path.resolve(cwd), path.resolve(agentDir));
  if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
    return outOfScopePaths;
  }
  const prefix = rel.split(path.sep).join('/') + '/';
  return outOfScopePaths.filter((p) => !p.startsWith(prefix));
}
