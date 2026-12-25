import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeQuotaAdmission,
  QuotaSnapshotSchema,
  type QuotaSnapshot,
  SupervisorBackendConfigSchema,
} from '@agent-delegate/contracts';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { resolveAdapterBinary } from '../drivers/core/types.js';
import {
  type ManagedProcessHandle,
  ProcessSupervisor,
  stopWin32ProcessTree,
} from '../supervisor/process-supervisor.js';
import { resolveSpawnTarget } from '../supervisor/win32-spawn.js';

/** Hard cap for a single JSON-RPC stdout line (defense against runaway CLI output). */
const MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_QUOTA_TIMEOUT_MS = 15_000;

export type QuotaProcessSupervisor = Pick<ProcessSupervisor, 'spawnManaged'>;

export interface CodexQuotaClientOptions {
  /** Environment snapshot used for `AGENT_DELEGATE_CODEX_BIN`, `CODEX_HOME`, `HOME`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Explicit binary path override (takes precedence over `AGENT_DELEGATE_CODEX_BIN`). */
  readonly binaryPath?: string;
  /** Working directory for the probe subprocess (defaults to `os.tmpdir()`). */
  readonly cwd?: string;
  /** Home directory override for `~/.codex/auth.json` discovery in tests. */
  readonly userHomeDir?: string;
  /** Clock used for `fetchedAt` (ISO string). */
  readonly now?: () => string;
  /** Optional shared `ProcessSupervisor` for spawning the short-lived `codex app-server`. */
  readonly supervisor?: QuotaProcessSupervisor;
}

export interface FetchQuotaOptions {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly binaryPath?: string;
  readonly userHomeDir?: string;
  readonly cwd?: string;
  /** Optional per-call `ProcessSupervisor` override. */
  readonly supervisor?: QuotaProcessSupervisor;
  /**
   * Optional cancellation signal (e.g. a superseded doctor scan). On abort the app-server
   * child is reaped promptly and `fetchQuota` resolves `null` — it never throws.
   */
  readonly signal?: AbortSignal;
}

/** Raw wire shape of one rate-limit window as emitted by `codex app-server`. */
export interface CodexRateLimitWindowWire {
  readonly used_percent?: number;
  readonly usedPercent?: number;
  readonly window_minutes?: number;
  readonly windowMinutes?: number;
  readonly window_duration_mins?: number;
  readonly windowDurationMins?: number;
  /** Epoch seconds (fake-codex) or epoch milliseconds, or an ISO-8601 string. */
  readonly resets_at?: number | string;
  readonly resetsAt?: number | string;
}

/** Raw wire shape of `account/rateLimits/read` → `result` (or `result.rateLimits`). */
export interface CodexRateLimitsWire {
  readonly primary?: CodexRateLimitWindowWire;
  readonly secondary?: CodexRateLimitWindowWire;
  readonly rate_limit_reached_type?: string | null;
  readonly rateLimitReachedType?: string | null;
  readonly ordinary_usage_allowed?: boolean;
  readonly ordinaryUsageAllowed?: boolean;
  readonly rateLimits?: CodexRateLimitsWire;
  readonly rateLimitsByLimitId?: Record<string, CodexRateLimitsWire | undefined>;
}

interface QuotaWindowNormalized {
  readonly usedPercent: number;
  readonly windowDurationMins: number | null;
  readonly resetsAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickNumber(w: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = w[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

/** Heuristic: values below 1e12 are treated as epoch seconds (ms epoch is ~1.7e12 today). */
function epochNumberToIso(value: number): string | null {
  const ms = Math.abs(value) < 1e12 ? value * 1000 : value;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Normalizes `resetsAt` (epoch seconds / epoch ms / digit string / ISO string) → ISO-8601 or `null`. */
export function normalizeQuotaResetsAt(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return epochNumberToIso(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (/^-?\d+$/.test(trimmed)) {
      return epochNumberToIso(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return null;
}

function toWindow(
  raw: CodexRateLimitWindowWire | Record<string, unknown> | undefined,
  fallbackMins: number,
): QuotaWindowNormalized | null {
  if (!isRecord(raw)) {
    return null;
  }
  const usedPercent = pickNumber(raw, ['used_percent', 'usedPercent']);
  if (usedPercent === undefined) {
    return null;
  }
  const mins =
    pickNumber(raw, ['window_minutes', 'windowMinutes', 'window_duration_mins', 'windowDurationMins']) ??
    fallbackMins;
  return {
    usedPercent: Math.min(100, Math.max(0, usedPercent)),
    windowDurationMins: Number.isSafeInteger(mins) && mins >= 1 ? mins : fallbackMins,
    resetsAt: normalizeQuotaResetsAt(raw['resets_at'] ?? raw['resetsAt']),
  };
}

function toQuotaSnapshot(wire: CodexRateLimitsWire, fetchedAt: string): QuotaSnapshot {
  // Prefer the dedicated `codex` limit id, then the primary/secondary pair, then the object itself.
  const byLimitId = isRecord(wire.rateLimitsByLimitId) ? wire.rateLimitsByLimitId : undefined;
  const codexLimit =
    (byLimitId !== undefined && isRecord(byLimitId['codex']) ? byLimitId['codex'] : undefined) ??
    (isRecord(wire.rateLimits) ? wire.rateLimits : undefined) ??
    wire;

  const primary = toWindow(codexLimit['primary'] as Record<string, unknown> | undefined, 300);
  const secondary = toWindow(codexLimit['secondary'] as Record<string, unknown> | undefined, 10080);
  const ordinaryUsageAllowed =
    typeof codexLimit['ordinaryUsageAllowed'] === 'boolean'
      ? codexLimit['ordinaryUsageAllowed']
      : typeof codexLimit['ordinary_usage_allowed'] === 'boolean'
        ? codexLimit['ordinary_usage_allowed']
        : undefined;
  const rateLimitReachedTypeRaw = codexLimit['rateLimitReachedType'] ?? codexLimit['rate_limit_reached_type'];
  const rateLimitReachedType =
    typeof rateLimitReachedTypeRaw === 'string' && rateLimitReachedTypeRaw.length > 0
      ? rateLimitReachedTypeRaw
      : null;

  const admission = computeQuotaAdmission({
    primary,
    secondary,
    ...(ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {}),
    rateLimitReachedType,
  });

  return QuotaSnapshotSchema.parse({
    adapterId: 'codex',
    fetchedAt,
    primary,
    secondary,
    recommendedMaxParallel: admission.recommendedMaxParallel,
    blocked: admission.blocked,
    blockedReason: admission.blockedReason,
    blockPercent: admission.blockPercent,
  });
}

/**
 * Resolves the codex `auth.json` path the same way the CLI does: `$CODEX_HOME/auth.json` when
 * `CODEX_HOME` is set, otherwise `<userHomeDir>/.codex/auth.json`.
 */
export function resolveCodexAuthJsonPath(
  env: NodeJS.ProcessEnv = process.env,
  userHomeDir: string = os.homedir(),
): string {
  const codexHome = env['CODEX_HOME'];
  if (typeof codexHome === 'string' && codexHome.trim().length > 0) {
    return path.join(path.resolve(codexHome.trim()), 'auth.json');
  }
  return path.join(userHomeDir, '.codex', 'auth.json');
}

interface JsonRpcResponse {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * Self-contained minimal JSON-RPC stdio client for `codex app-server account/rateLimits/read`.
 *
 * Deliberately independent of `drivers/codex` (3-message exchange with its own timeout) so the
 * doctor scanner can query quota without constructing a full `CodexDriver` turn pipeline.
 */
export class CodexQuotaClient {
  private readonly defaultEnv: NodeJS.ProcessEnv | undefined;
  private readonly defaultBinaryPath: string | undefined;
  private readonly defaultCwd: string | undefined;
  private readonly defaultUserHomeDir: string | undefined;
  private readonly defaultSupervisor: QuotaProcessSupervisor | undefined;
  private readonly now: () => string;

  constructor(options: CodexQuotaClientOptions = {}) {
    this.defaultEnv = options.env;
    this.defaultBinaryPath = options.binaryPath;
    this.defaultCwd = options.cwd;
    this.defaultUserHomeDir = options.userHomeDir;
    this.defaultSupervisor = options.supervisor;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Fetches the current Codex quota snapshot. Resolves `null` (never throws) when the binary is
   * not installed, `auth.json` is missing, or the RPC exchange fails or times out.
   */
  async fetchQuota(opts: FetchQuotaOptions = {}): Promise<QuotaSnapshot | null> {
    if (opts.signal?.aborted === true) {
      return null;
    }
    const env = opts.env ?? this.defaultEnv ?? process.env;
    const userHomeDir = opts.userHomeDir ?? this.defaultUserHomeDir ?? os.homedir();
    const binary = resolveAdapterBinary('codex', {
      ...(opts.binaryPath !== undefined
        ? { binaryPath: opts.binaryPath }
        : this.defaultBinaryPath !== undefined
          ? { binaryPath: this.defaultBinaryPath }
          : {}),
      env,
    }).binary;

    // Path-like overrides (absolute or containing a separator) must point at an existing file;
    // bare command names are resolved by `PATH` inside `spawn` (ENOENT → `error` → `null`).
    if (path.isAbsolute(binary) || binary.includes(path.sep)) {
      if (!fs.existsSync(binary)) {
        return null;
      }
    }

    const authJsonPath = resolveCodexAuthJsonPath(env, userHomeDir);
    if (!fs.existsSync(authJsonPath)) {
      return null;
    }

    const cwd = opts.cwd ?? this.defaultCwd ?? os.tmpdir();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
    const providedSupervisor = opts.supervisor ?? this.defaultSupervisor;

    if (providedSupervisor !== undefined) {
      return await this.fetchQuotaWithSupervisor(providedSupervisor, {
        binary,
        cwd,
        env,
        timeoutMs,
        signal: opts.signal,
      });
    }

    if (process.platform !== 'win32') {
      const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-quota-sup-'));
      let store: SqliteStore | null = null;
      let ephemeral: ProcessSupervisor | null = null;
      try {
        const { paths } = initializeStateRoot(tmpState);
        store = new SqliteStore({ dbPath: ':memory:' });
        const envBackend = SupervisorBackendConfigSchema.safeParse(
          env['AGENT_DELEGATE_SUPERVISOR_BACKEND'],
        );
        ephemeral = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          backend: envBackend.success ? envBackend.data : 'process_group',
          env,
        });
        return await this.fetchQuotaWithSupervisor(ephemeral, {
          binary,
          cwd,
          env,
          timeoutMs,
          signal: opts.signal,
        });
      } catch {
        return null;
      } finally {
        await ephemeral?.shutdownAll(150).catch(() => {});
        store?.close();
        try {
          fs.rmSync(tmpState, { recursive: true, force: true });
        } catch {
          // Best-effort temp cleanup.
        }
      }
    }

    return await this.fetchQuotaWin32Fallback({
      binary,
      cwd,
      env,
      timeoutMs,
      signal: opts.signal,
    });
  }

  private async fetchQuotaWithSupervisor(
    supervisor: QuotaProcessSupervisor,
    params: {
      readonly binary: string;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly timeoutMs: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<QuotaSnapshot | null> {
    let nextId = 1;
    const pending = new Map<number, PendingRpc>();
    let aborted = params.signal?.aborted === true;
    let handle: ManagedProcessHandle | null = null;
    let overallTimer: NodeJS.Timeout | undefined;
    let rejectAllPending = (_err: Error): void => {};

    const handleLine = (line: string): void => {
      if (line.trim().length === 0) {
        return;
      }
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        return;
      }
      if (typeof msg.id !== 'number') {
        return;
      }
      const entry = pending.get(msg.id);
      if (entry === undefined) {
        return;
      }
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error !== undefined && msg.error !== null) {
        entry.reject(
          new Error(
            `codex app-server RPC error ${String(msg.error.code)}: ${msg.error.message ?? 'unknown'}`,
          ),
        );
        return;
      }
      entry.resolve(msg.result);
    };

    rejectAllPending = (err: Error): void => {
      for (const [, p] of pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      pending.clear();
    };

    try {
      handle = await supervisor.spawnManaged({
        runId: `quota_codex_${crypto.randomBytes(6).toString('hex')}`,
        command: params.binary,
        args: ['app-server'],
        cwd: params.cwd,
        env: params.env,
        graceMs: 150,
        timeoutMs: params.timeoutMs,
        maxLineBytes: MAX_LINE_BYTES,
        onStdoutLine: (frame) => {
          handleLine(frame.line);
        },
        onOversizedStdoutLine: () => {
          aborted = true;
          rejectAllPending(new Error('codex app-server exceeded MAX_LINE_BYTES.'));
          if (handle !== null) {
            void handle.stop(0).catch(() => {});
          }
        },
      });
    } catch {
      return null;
    }

    const liveHandle = handle;
    const waitPromise = liveHandle.wait().then(
      () => {
        rejectAllPending(new Error('codex app-server exited before answering quota request.'));
      },
      () => {
        rejectAllPending(new Error('codex app-server exited with error.'));
      },
    );

    const onAbort = (): void => {
      aborted = true;
      rejectAllPending(new Error('codex quota probe aborted.'));
      void liveHandle.stop(0).catch(() => {});
    };
    if (params.signal !== undefined) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    overallTimer = setTimeout(() => {
      aborted = true;
      rejectAllPending(new Error('codex quota probe timed out.'));
      void liveHandle.stop(0).catch(() => {});
    }, params.timeoutMs);
    overallTimer.unref?.();

    const send = async (message: unknown): Promise<void> => {
      await liveHandle.writeStdin(`${JSON.stringify(message)}\n`);
    };

    const request = (method: string, reqParams: Record<string, unknown> = {}): Promise<unknown> =>
      new Promise((resolveRpc, rejectRpc) => {
        if (aborted) {
          rejectRpc(new Error('codex quota probe aborted.'));
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRpc(new Error(`codex app-server RPC "${method}" timed out.`));
        }, params.timeoutMs);
        timer.unref?.();
        pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer });
        void send({ jsonrpc: '2.0', id, method, params: reqParams }).catch((err) => {
          const entry = pending.get(id);
          if (entry !== undefined) {
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });

    let snapshot: QuotaSnapshot | null = null;
    try {
      await request('initialize', {
        clientInfo: { name: 'agent-delegate', version: '0.1.0' },
        capabilities: {},
      });
      await send({ jsonrpc: '2.0', method: 'initialized', params: {} });
      const result = await request('account/rateLimits/read', {});
      if (!aborted) {
        const wire = isRecord(result) ? (result as CodexRateLimitsWire) : {};
        snapshot = toQuotaSnapshot(wire, this.now());
      }
      await liveHandle.closeStdin().catch(() => {});
    } catch {
      snapshot = null;
      await liveHandle.stop(0).catch(() => {});
    } finally {
      if (overallTimer !== undefined) {
        clearTimeout(overallTimer);
      }
      params.signal?.removeEventListener('abort', onAbort);
      rejectAllPending(new Error('codex quota probe finalized.'));
      let exitTimer: NodeJS.Timeout | undefined;
      const exitedOnEof = await Promise.race([
        waitPromise.then(() => true),
        new Promise<false>((resolve) => {
          exitTimer = setTimeout(() => resolve(false), 300);
        }),
      ]);
      if (exitTimer !== undefined) {
        clearTimeout(exitTimer);
      }
      if (!exitedOnEof) {
        await liveHandle.stop(0).catch(() => {});
        await waitPromise.catch(() => {});
      }
    }
    return snapshot;
  }

  private async fetchQuotaWin32Fallback(params: {
    readonly binary: string;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  }): Promise<QuotaSnapshot | null> {
    let child: ChildProcess;
    try {
      const target = resolveSpawnTarget(params.binary, ['app-server'], params.env);
      child = spawn(target.command, [...target.args], {
        cwd: params.cwd,
        env: params.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      return null;
    }

    const childClosed = new Promise<void>((resolve) => {
      child.once('close', () => resolve());
      child.once('error', () => resolve());
    });

    return await new Promise<QuotaSnapshot | null>((resolve) => {
      let settled = false;
      let resultSnapshot: QuotaSnapshot | null = null;
      let buffer = '';
      let nextId = 1;
      const pending = new Map<number, PendingRpc>();
      const childRef = child;

      let killPromise: Promise<void> | null = null;
      const killTree = async (): Promise<void> => {
        if (killPromise !== null) {
          return killPromise;
        }
        killPromise = (async () => {
          if (childRef.pid !== undefined && childRef.exitCode === null && childRef.signalCode === null) {
            await stopWin32ProcessTree(childRef.pid, 0, childClosed);
          }
        })();
        return killPromise;
      };

      const settle = (value: QuotaSnapshot | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(overallTimer);
        params.signal?.removeEventListener('abort', onAbort);
        for (const [, p] of pending) {
          clearTimeout(p.timer);
        }
        pending.clear();
        resolve(value);
      };

      const onAbort = (): void => {
        void killTree().finally(() => settle(null));
      };
      if (params.signal !== undefined) {
        if (params.signal.aborted) {
          onAbort();
        } else {
          params.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const overallTimer = setTimeout(() => {
        void killTree().finally(() => settle(null));
      }, params.timeoutMs);
      overallTimer.unref?.();

      const send = (message: unknown): void => {
        if (childRef.stdin !== null && !childRef.stdin.destroyed && childRef.stdin.writable) {
          childRef.stdin.write(`${JSON.stringify(message)}\n`);
        }
      };

      const request = (method: string, reqParams: Record<string, unknown> = {}): Promise<unknown> =>
        new Promise((resolveRpc, rejectRpc) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            rejectRpc(new Error(`codex app-server RPC "${method}" timed out.`));
          }, params.timeoutMs);
          timer.unref?.();
          pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer });
          send({ jsonrpc: '2.0', id, method, params: reqParams });
        });

      const handleLine = (line: string): void => {
        if (line.trim().length === 0) {
          return;
        }
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(line) as JsonRpcResponse;
        } catch {
          return;
        }
        if (typeof msg.id !== 'number') {
          return;
        }
        const entry = pending.get(msg.id);
        if (entry === undefined) {
          return;
        }
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error !== undefined && msg.error !== null) {
          entry.reject(
            new Error(
              `codex app-server RPC error ${String(msg.error.code)}: ${msg.error.message ?? 'unknown'}`,
            ),
          );
          return;
        }
        entry.resolve(msg.result);
      };

      childRef.stdout?.on('data', (chunk: Buffer | string) => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
          void killTree().finally(() => settle(null));
          return;
        }
        let nl = buffer.indexOf('\n');
        while (nl !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          handleLine(line);
          nl = buffer.indexOf('\n');
        }
      });
      childRef.stderr?.on('data', () => {});

      childRef.once('error', () => {
        settle(null);
      });
      childRef.once('exit', () => {
        for (const [, p] of pending) {
          clearTimeout(p.timer);
          p.reject(new Error('codex app-server exited before answering quota request.'));
        }
        pending.clear();
        settle(resultSnapshot);
      });

      void (async () => {
        try {
          await request('initialize', {
            clientInfo: { name: 'agent-delegate', version: '0.1.0' },
            capabilities: {},
          });
          send({ jsonrpc: '2.0', method: 'initialized', params: {} });
          const result = await request('account/rateLimits/read', {});
          const wire = isRecord(result) ? (result as CodexRateLimitsWire) : {};
          resultSnapshot = toQuotaSnapshot(wire, this.now());
          childRef.stdin?.end();
          let eofTimer: NodeJS.Timeout | undefined;
          const exitedOnEof = await Promise.race([
            childClosed.then(() => true),
            new Promise<false>((res) => {
              eofTimer = setTimeout(() => res(false), 300);
              eofTimer.unref?.();
            }),
          ]);
          if (eofTimer !== undefined) {
            clearTimeout(eofTimer);
          }
          if (!exitedOnEof) {
            await killTree();
          }
          settle(resultSnapshot);
        } catch {
          void killTree().finally(() => settle(null));
        }
      })();
    });
  }
}
