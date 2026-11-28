import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeQuotaAdmission, QuotaSnapshotSchema, type QuotaSnapshot } from '@agent-delegate/shared';
import { resolveAdapterBinary } from '../drivers/core/types.js';

/** Hard cap for a single JSON-RPC stdout line (defense against runaway CLI output). */
const MAX_LINE_BYTES = 1024 * 1024;
const DEFAULT_QUOTA_TIMEOUT_MS = 15_000;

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
}

export interface FetchQuotaOptions {
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly binaryPath?: string;
  readonly userHomeDir?: string;
  readonly cwd?: string;
  /**
   * Optional cancellation signal (e.g. a superseded doctor scan). On abort the app-server
   * child is SIGKILLed promptly and `fetchQuota` resolves `null` — it never throws.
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
  private readonly now: () => string;

  constructor(options: CodexQuotaClientOptions = {}) {
    this.defaultEnv = options.env;
    this.defaultBinaryPath = options.binaryPath;
    this.defaultCwd = options.cwd;
    this.defaultUserHomeDir = options.userHomeDir;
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

    let child: ChildProcess;
    try {
      child = spawn(binary, ['app-server'], {
        cwd: opts.cwd ?? this.defaultCwd ?? os.tmpdir(),
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      return null;
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
    return await new Promise<QuotaSnapshot | null>((resolve) => {
      let settled = false;
      let buffer = '';
      let nextId = 1;
      const pending = new Map<number, PendingRpc>();
      const childRef = child;

      const settle = (value: QuotaSnapshot | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(overallTimer);
        opts.signal?.removeEventListener('abort', onAbort);
        for (const [, p] of pending) {
          clearTimeout(p.timer);
        }
        pending.clear();
        resolve(value);
      };

      const killChild = (): void => {
        if (childRef.exitCode === null && childRef.signalCode === null) {
          try {
            childRef.kill('SIGKILL');
          } catch {
            // Ignore ESRCH / already-exited.
          }
        }
      };

      const onAbort = (): void => {
        killChild();
        settle(null);
      };
      if (opts.signal !== undefined) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      const overallTimer = setTimeout(() => {
        killChild();
        settle(null);
      }, timeoutMs);
      overallTimer.unref?.();

      const send = (message: unknown): void => {
        if (childRef.stdin !== null && !childRef.stdin.destroyed && childRef.stdin.writable) {
          childRef.stdin.write(`${JSON.stringify(message)}\n`);
        }
      };

      const request = (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
        new Promise((resolveRpc, rejectRpc) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            rejectRpc(new Error(`codex app-server RPC "${method}" timed out.`));
          }, timeoutMs);
          timer.unref?.();
          pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer });
          send({ jsonrpc: '2.0', id, method, params });
        });

      const handleLine = (line: string): void => {
        if (line.trim().length === 0) {
          return;
        }
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(line) as JsonRpcResponse;
        } catch {
          return; // Non-JSON noise on stdout is ignored (probe, not a managed run).
        }
        if (typeof msg.id !== 'number') {
          return; // Server-initiated notification; irrelevant for quota.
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
          killChild();
          settle(null);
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
      // Drain stderr so the child never blocks on a full pipe; contents are not surfaced.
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
        settle(null);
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
          const snapshot = toQuotaSnapshot(wire, this.now());
          childRef.stdin?.end();
          settle(snapshot);
        } catch {
          killChild();
          settle(null);
        }
      })();
    });
  }
}
