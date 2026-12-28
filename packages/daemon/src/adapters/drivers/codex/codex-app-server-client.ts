import { computeQuotaAdmission, type ReasoningEffort } from '@agent-delegate/contracts';
import type { DriverImageAttachment } from '../core/types.js';
import type {
  ManagedExitResult,
  ManagedProcessHandle,
  ProcessSupervisorPort as ProcessSupervisor,
} from '../../../ports/process-supervisor.js';
import type { StdoutLineFrame } from '../../../ports/process-supervisor.js';
import type { CodexApprovalPolicy, CodexSandboxMode } from '../../../ports/workspace-vcs.js';
import { normalizeQuotaResetsAt } from '../../../domain/runs/codex-quota-policy.js';
import { JsonRpcLineClient, JsonRpcRequestError } from './jsonrpc-lines.js';

/**
 * JSON-RPC 2.0 client for `codex app-server` (newline-delimited JSON over the
 * child's stdio). The process itself is always spawned through
 * `ProcessSupervisor.spawnManaged` (never `child_process` directly), so one
 * instance == one managed process. The daemon uses one client per turn; the
 * doctor's quota reader may use a short-lived client for
 * `account/rateLimits/read` only.
 *
 * Exact sequence used (ids are integers, assigned in order):
 *   initialize -> initialized -> thread/start | thread/resume -> turn/start
 *   -> (notifications; server requests `item/commandExecution/requestApproval`)
 *   -> turn/completed -> closeStdin() (fake exits 0) or stop() on abort.
 */

export const CODEX_APP_SERVER_METHOD_INITIALIZE = 'initialize';
const CODEX_APP_SERVER_METHOD_INITIALIZED = 'initialized';
const CODEX_APP_SERVER_METHOD_THREAD_START = 'thread/start';
const CODEX_APP_SERVER_METHOD_THREAD_RESUME = 'thread/resume';
const CODEX_APP_SERVER_METHOD_THREAD_FORK = 'thread/fork';
const CODEX_APP_SERVER_METHOD_TURN_START = 'turn/start';
const CODEX_APP_SERVER_METHOD_TURN_STEER = 'turn/steer';
const CODEX_APP_SERVER_METHOD_TURN_INTERRUPT = 'turn/interrupt';
const CODEX_APP_SERVER_METHOD_RATE_LIMITS = 'account/rateLimits/read';
export const CODEX_APP_SERVER_APPROVAL_METHOD = 'item/commandExecution/requestApproval';
export const CODEX_APP_SERVER_FILE_CHANGE_APPROVAL_METHOD = 'item/fileChange/requestApproval';
export const CODEX_APP_SERVER_PERMISSIONS_APPROVAL_METHOD = 'item/permissions/requestApproval';

type CodexMcpElicitationAction = 'accept' | 'decline' | 'cancel';

interface CodexMcpElicitationResponse {
  readonly action: CodexMcpElicitationAction;
  readonly content: Record<string, unknown> | null;
  readonly _meta: Record<string, unknown> | null;
}

const CODEX_APP_SERVER_CLIENT_INFO = { name: 'agent-delegate', version: '2.0.0' } as const;

interface CodexNotificationMessage {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface CodexServerRequestMessage {
  readonly id: string | number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface CodexAppServerClientOptions {
  readonly supervisor: ProcessSupervisor;
  /** Must satisfy `EntityIdSchema` (e.g. `${runId}_appsrv`). */
  readonly runId: string;
  readonly binary: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly initializeTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly graceMs?: number;
  readonly onNotification: (notification: CodexNotificationMessage, frame: StdoutLineFrame) => void;
  readonly onServerRequest: (request: CodexServerRequestMessage, frame: StdoutLineFrame) => void;
  readonly onStderrChunk?: (chunk: Buffer) => void;
  readonly onInvalidLine?: (
    frame: StdoutLineFrame,
    reason: 'empty' | 'invalid_json' | 'not_object',
  ) => void;
  /**
   * Called exactly once when the managed process has exited (any cause) and the
   * correlator has been closed. Lets the driver fail a turn whose CLI died
   * mid-turn WITHOUT a `turn/completed` notification (crash scenario) instead of
   * waiting forever for a terminal that can never arrive.
   */
  readonly onTransportClosed?: (exit: ManagedExitResult | null) => void;
  readonly extraArgs?: readonly string[];
}

interface CodexThreadHandle {
  readonly threadId: string;
  readonly resumed: boolean;
}

interface CodexTurnHandle {
  readonly threadId: string;
  readonly turnId: string;
}

interface CodexInitializeResult {
  readonly userAgent: string;
  readonly serverName: string;
  readonly serverVersion: string;
  readonly supportsApprovals: boolean;
  readonly supportsRateLimits: boolean;
}

/** Wire shape of `account/rateLimits/read` (converted by `toQuotaSnapshot`). */
interface CodexRateLimitWindowWire {
  readonly usedPercent: number;
  readonly windowDurationMins: number | null;
  /** Epoch seconds, epoch ms, or ISO string. */
  readonly resetsAt: number | string | null;
}

interface CodexRateLimitsWire {
  readonly ordinaryUsageAllowed: boolean | null;
  readonly primary: CodexRateLimitWindowWire | null;
  readonly secondary: CodexRateLimitWindowWire | null;
  readonly rateLimitReachedType: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface CodexTurnHandlers {
  readonly onNotification: (notification: CodexNotificationMessage, frame: StdoutLineFrame) => void;
  readonly onServerRequest: (request: CodexServerRequestMessage, frame: StdoutLineFrame) => void;
  readonly onStderrChunk?: (chunk: Buffer) => void;
  readonly onTransportClosed?: (exit: ManagedExitResult | null) => void;
}

export class CodexAppServerClient {
  readonly runId: string;
  private readonly options: CodexAppServerClientOptions;
  private readonly client: JsonRpcLineClient<StdoutLineFrame>;
  private handle: ManagedProcessHandle | null = null;
  private stderrBuffer = '';
  private disposed = false;
  private teardownPromise: Promise<void> | null = null;
  private exitResult: ManagedExitResult | null = null;
  /** Resolves once the spawned process exited and the correlator was closed (never rejects). */
  private exitWatch: Promise<void> | null = null;
  private handlers: CodexTurnHandlers;

  constructor(options: CodexAppServerClientOptions) {
    this.options = options;
    this.runId = options.runId;
    this.handlers = {
      onNotification: options.onNotification,
      onServerRequest: options.onServerRequest,
      ...(options.onStderrChunk !== undefined ? { onStderrChunk: options.onStderrChunk } : {}),
      ...(options.onTransportClosed !== undefined
        ? { onTransportClosed: options.onTransportClosed }
        : {}),
    };
    this.client = new JsonRpcLineClient<StdoutLineFrame>({
      defaultRequestTimeoutMs: options.requestTimeoutMs,
      onNotification: (n, frame) => this.handlers.onNotification(n, frame),
      onServerRequest: (r, frame) => this.handlers.onServerRequest(r, frame),
      onInvalidLine: options.onInvalidLine,
    });
  }

  /** Replaces active per-turn notification/approval/exit handlers for persistent multi-turn reuse. */
  setTurnHandlers(handlers: CodexTurnHandlers): void {
    this.handlers = handlers;
  }

  /** Resets active turn handlers to no-ops while this persistent client sits idle in the pool. */
  clearTurnHandlers(): void {
    this.handlers = {
      onNotification: () => {},
      onServerRequest: () => {},
    };
  }

  get pid(): number | null {
    return this.handle?.pid ?? null;
  }

  get logPath(): string | null {
    return this.handle?.logPath ?? null;
  }

  get stderrPath(): string | null {
    return this.handle?.stderrPath ?? null;
  }

  rotateLogs(nextRunId: string): {
    readonly logPath: string | null;
    readonly stderrPath: string | null;
  } {
    if (this.handle?.rotateLogs !== undefined) {
      return this.handle.rotateLogs(nextRunId);
    }
    return { logPath: this.logPath, stderrPath: this.stderrPath };
  }

  /** Last 4 KiB of child stderr (used for crash / binary-missing diagnostics). */
  get stderrTail(): string {
    return this.stderrBuffer;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get isAlive(): boolean {
    return !this.disposed && this.exitResult === null && this.handle !== null;
  }

  /** The managed process exit result once `close()`/`kill()` completed (`null` before). */
  get exit(): ManagedExitResult | null {
    return this.exitResult;
  }

  /** Spawns `codex app-server` and performs the `initialize` handshake. */
  async start(): Promise<CodexInitializeResult> {
    let handle: ManagedProcessHandle;
    try {
      handle = await this.options.supervisor.spawnManaged({
        runId: this.options.runId,
        command: this.options.binary,
        args: ['app-server', ...(this.options.extraArgs ?? [])],
        cwd: this.options.cwd,
        env: this.options.env,
        ...(this.options.graceMs !== undefined ? { graceMs: this.options.graceMs } : {}),
        onStdoutLine: (frame) => {
          this.client.onLine(frame);
        },
        onStderrChunk: (chunk) => {
          this.stderrBuffer = (this.stderrBuffer + chunk.toString('utf8')).slice(-4096);
          this.handlers.onStderrChunk?.(chunk);
        },
      });
    } catch (err) {
      // Nothing was spawned (e.g. process_group ENOENT): mark disposed WITHOUT
      // closing the correlator so a caller's cleanup kill() stays a no-op.
      this.disposed = true;
      throw err;
    }
    this.handle = handle;

    // Observe the process exit concurrently with the handshake: a child that
    // dies before answering `initialize` (missing binary under the subreaper
    // wrapper → exit 127) must reject the pending request immediately instead
    // of waiting out the full initialize timeout — and the exit rejection must
    // never surface as an unhandledRejection while `request()` is in flight.
    const exitWatch: Promise<void> = handle
      .wait()
      .then(
        (exit) => {
          this.exitResult = exit;
        },
        () => {
          // wait() rejections are re-delivered by close()/kill(); ignore here.
        },
      )
      .then(() => {
        // Transport is gone: reject any still-pending request immediately
        // instead of letting it wait out its full timeout.
        this.client.close();
        this.handlers.onTransportClosed?.(this.exitResult);
      });
    this.exitWatch = exitWatch;

    // Do NOT wait for the child here if `initialize` fails: a live child that
    // refuses `initialize` (e.g. -32601 from an older build) must fail the
    // handshake immediately; reaping is the caller's `kill()`/`close()` job.
    // The exit watch is already attached and observed, so it can never surface
    // as an unhandled rejection.
    const result: unknown = await this.client.request(
      this.write.bind(this),
      CODEX_APP_SERVER_METHOD_INITIALIZE,
      { clientInfo: CODEX_APP_SERVER_CLIENT_INFO },
      this.options.initializeTimeoutMs,
    );
    if (!isRecord(result)) {
      throw new JsonRpcRequestError('INVALID_RESPONSE', 'initialize returned a non-object result.');
    }
    const serverInfo = isRecord(result['serverInfo']) ? result['serverInfo'] : {};
    const capabilities = isRecord(result['capabilities']) ? result['capabilities'] : {};
    await this.client.notify(this.write.bind(this), CODEX_APP_SERVER_METHOD_INITIALIZED, {});
    return {
      userAgent: typeof result['userAgent'] === 'string' ? result['userAgent'] : '',
      serverName: typeof serverInfo['name'] === 'string' ? serverInfo['name'] : '',
      serverVersion: typeof serverInfo['version'] === 'string' ? serverInfo['version'] : '',
      supportsApprovals: capabilities['approvalRequests'] === true,
      supportsRateLimits: capabilities['rateLimits'] === true,
    };
  }

  async startThread(params: {
    readonly cwd: string;
    readonly model?: string;
    readonly approvalPolicy?: CodexApprovalPolicy;
    readonly sandbox?: CodexSandboxMode;
    readonly developerInstructions?: string;
  }): Promise<CodexThreadHandle> {
    const result = await this.client.request(
      this.write.bind(this),
      CODEX_APP_SERVER_METHOD_THREAD_START,
      {
        cwd: params.cwd,
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.approvalPolicy !== undefined ? { approvalPolicy: params.approvalPolicy } : {}),
        ...(params.sandbox !== undefined ? { sandbox: params.sandbox } : {}),
        ...(params.developerInstructions !== undefined &&
        params.developerInstructions.trim().length > 0
          ? { developerInstructions: params.developerInstructions }
          : {}),
      },
    );
    return toThreadHandle(result, false);
  }

  async resumeThread(params: {
    readonly threadId: string;
    readonly cwd: string;
    readonly model?: string;
    readonly approvalPolicy?: CodexApprovalPolicy;
    readonly sandbox?: CodexSandboxMode;
    readonly developerInstructions?: string;
  }): Promise<CodexThreadHandle> {
    const result = await this.client.request(
      this.write.bind(this),
      CODEX_APP_SERVER_METHOD_THREAD_RESUME,
      {
        threadId: params.threadId,
        cwd: params.cwd,
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.approvalPolicy !== undefined ? { approvalPolicy: params.approvalPolicy } : {}),
        ...(params.sandbox !== undefined ? { sandbox: params.sandbox } : {}),
        ...(params.developerInstructions !== undefined &&
        params.developerInstructions.trim().length > 0
          ? { developerInstructions: params.developerInstructions }
          : {}),
      },
    );
    return toThreadHandle(result, true);
  }

  async forkThread(params: {
    readonly threadId: string;
    readonly cwd: string;
    readonly model?: string;
    readonly approvalPolicy?: CodexApprovalPolicy;
    readonly sandbox?: CodexSandboxMode;
    readonly developerInstructions?: string;
  }): Promise<CodexThreadHandle> {
    const result = await this.client.request(
      this.write.bind(this),
      CODEX_APP_SERVER_METHOD_THREAD_FORK,
      {
        threadId: params.threadId,
        cwd: params.cwd,
        ...(params.model !== undefined ? { model: params.model } : {}),
        ...(params.approvalPolicy !== undefined ? { approvalPolicy: params.approvalPolicy } : {}),
        ...(params.sandbox !== undefined ? { sandbox: params.sandbox } : {}),
        ...(params.developerInstructions !== undefined &&
        params.developerInstructions.trim().length > 0
          ? { developerInstructions: params.developerInstructions }
          : {}),
      },
    );
    return toThreadHandle(result, true);
  }

  async startTurn(params: {
    readonly threadId: string;
    readonly prompt: string;
    readonly images?: readonly DriverImageAttachment[];
    readonly effort?: ReasoningEffort;
  }): Promise<CodexTurnHandle> {
    const input: Array<Record<string, unknown>> = [];
    if (params.images !== undefined && params.images.length > 0) {
      for (const img of params.images) {
        input.push({ type: 'localImage', path: img.filePath });
      }
    }
    input.push({ type: 'text', text: params.prompt });
    const result = await this.client.request(
      this.write.bind(this),
      CODEX_APP_SERVER_METHOD_TURN_START,
      {
        threadId: params.threadId,
        input,
        ...(params.effort !== undefined ? { effort: params.effort } : {}),
      },
    );
    if (!isRecord(result)) {
      throw new JsonRpcRequestError('INVALID_RESPONSE', 'turn/start returned a non-object result.');
    }
    const turn = isRecord(result['turn']) ? result['turn'] : null;
    const turnId =
      turn !== null && typeof turn['id'] === 'string' && turn['id'].length > 0
        ? turn['id']
        : typeof result['turnId'] === 'string'
          ? result['turnId']
          : '';
    const threadId =
      typeof result['threadId'] === 'string'
        ? result['threadId']
        : turn !== null && typeof turn['threadId'] === 'string'
          ? turn['threadId']
          : params.threadId;
    if (turnId.length === 0) {
      throw new JsonRpcRequestError('INVALID_RESPONSE', 'turn/start result is missing turnId.');
    }
    return { threadId, turnId };
  }

  /** Sends `turn/steer` to inject a mid-flight user steering prompt into an active turn. */
  async steerTurn(params: {
    readonly threadId: string;
    readonly expectedTurnId: string;
    readonly prompt: string;
  }): Promise<void> {
    await this.client.request(
      this.write.bind(this),
      CODEX_APP_SERVER_METHOD_TURN_STEER,
      {
        threadId: params.threadId,
        expectedTurnId: params.expectedTurnId,
        input: [{ type: 'text', text: params.prompt }],
      },
      Math.min(this.options.requestTimeoutMs, 5000),
    );
  }

  /** Sends `turn/interrupt`; the server answers `{interrupted:true}` then emits `turn/completed(interrupted)`. */
  async interrupt(params: {
    readonly threadId: string;
    readonly turnId: string;
  }): Promise<boolean> {
    const result = await this.client.request(
      this.write.bind(this),
      CODEX_APP_SERVER_METHOD_TURN_INTERRUPT,
      { threadId: params.threadId, turnId: params.turnId },
      Math.min(this.options.requestTimeoutMs, 1500),
    );
    return isRecord(result) && result['interrupted'] === true;
  }

  /** `account/rateLimits/read` — used by the doctor quota client. */
  async readRateLimits(): Promise<CodexRateLimitsWire> {
    const result = await this.client.request(
      this.write.bind(this),
      CODEX_APP_SERVER_METHOD_RATE_LIMITS,
      {},
    );
    return normalizeRateLimitsWire(result);
  }

  /** Answers a server approval request. Never called implicitly — the driver decides. */
  async respondApproval(
    id: string | number,
    decision: 'accept' | 'acceptForSession' | 'decline',
  ): Promise<void> {
    await this.client.respond(this.write.bind(this), id, { decision });
  }

  /** Answers `item/permissions/requestApproval` with `{ permissions, scope }`. */
  async respondPermissionsApproval(
    id: string | number,
    result: { readonly permissions: Record<string, unknown>; readonly scope?: 'turn' | 'session' },
  ): Promise<void> {
    await this.client.respond(this.write.bind(this), id, result);
  }

  /** Answers `mcpServer/elicitation/request` with `{ action, content, _meta }`. */
  async respondMcpElicitation(
    id: string | number,
    response: CodexMcpElicitationResponse,
  ): Promise<void> {
    await this.client.respond(this.write.bind(this), id, {
      action: response.action,
      content: response.content,
      _meta: response._meta,
    });
  }

  /** Answers a server request with a JSON-RPC error (used when the transport is going away). */
  async respondServerError(id: string | number, code: number, message: string): Promise<void> {
    await this.client.respondError(this.write.bind(this), id, code, message);
  }

  /** Drains all queued notification/server-request handlers (called before disposal). */
  async idle(): Promise<void> {
    await this.client.idle();
  }

  private async write(line: string): Promise<void> {
    if (this.handle === null) {
      throw new JsonRpcRequestError(
        'TRANSPORT_CLOSED',
        'Cannot write: app-server process is not running.',
      );
    }
    await this.handle.writeStdin(line);
  }

  /**
   * Disposes the process: closes stdin (the real and fake app-server exit 0
   * on EOF), waits a short grace period, then escalates to `stop()` + `wait()`.
   * Idempotent. Always leaves the process tree reaped.
   */
  async close(graceMs = 1500): Promise<void> {
    if (this.teardownPromise !== null) {
      return this.teardownPromise;
    }
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const handle = this.handle;
    this.client.close();
    if (handle === null) {
      return;
    }
    const run = (async (): Promise<void> => {
      try {
        await handle.closeStdin();
      } catch {
        // stdin may already be closed; fall through to stop().
      }
      // Wait for the REAL exit (the exit watch rejects pending requests when the
      // process dies). The grace period only bounds how long we wait before
      // escalating to stop(); the losing wait() stays observed by the watch, so
      // no unhandled rejection can escape after close() returns.
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const exited = await Promise.race([
        this.exitWatch !== null
          ? this.exitWatch.then(() => true)
          : handle.wait().then((r) => {
              this.exitResult = r;
              return true;
            }),
        new Promise<false>((resolve) => {
          // Ref'd: the grace bound must fire even if the loop would otherwise drain.
          graceTimer = setTimeout(() => resolve(false), graceMs);
        }),
      ]);
      if (graceTimer !== undefined) {
        // The race has settled, so the timer can no longer influence the result (its
        // only effect is resolve(false) on an already-settled promise). It stays ref'd
        // while pending, so without this clear a real exit that wins the race leaves
        // the timer holding the event loop open for the rest of `graceMs` — after every
        // completed codex turn and doctor quota probe, delaying `daemon serve` SIGTERM
        // shutdown by up to STOP_GRACE_MS.
        clearTimeout(graceTimer);
      }
      if (!exited) {
        await handle.stop(2000);
        await this.exitWatch;
      }
      if (this.exitResult === null) {
        this.exitResult = await handle.wait();
      }
    })();
    this.teardownPromise = run;
    return run;
  }

  /** Forces termination without the stdin-EOF grace (timeout / crash path). Idempotent. */
  async kill(graceMs = 2000): Promise<void> {
    if (this.teardownPromise !== null) {
      if (this.handle !== null && this.exitResult === null) {
        await this.handle.stop(graceMs).catch(() => {});
      }
      await this.teardownPromise;
      return;
    }
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const handle = this.handle;
    if (handle === null) {
      return;
    }
    this.client.close();
    const run = (async (): Promise<void> => {
      await handle.stop(graceMs);
      // Await the exit FIRST so exitResult is recorded even when the exit watch's
      // callbacks are still queued (EPIPE can reject a request before wait() settles).
      const exit = await handle.wait().catch(() => null);
      if (exit !== null && this.exitResult === null) {
        this.exitResult = exit;
      }
      await this.exitWatch;
      if (this.exitResult === null) {
        this.exitResult = await handle.wait();
      }
    })();
    this.teardownPromise = run;
    return run;
  }
}

function toThreadHandle(result: unknown, resumed: boolean): CodexThreadHandle {
  if (!isRecord(result)) {
    throw new JsonRpcRequestError(
      'INVALID_RESPONSE',
      'thread/start|resume returned a non-object result.',
    );
  }
  const thread = isRecord(result['thread']) ? result['thread'] : {};
  const threadId =
    typeof result['threadId'] === 'string'
      ? result['threadId']
      : typeof thread['id'] === 'string'
        ? thread['id']
        : '';
  if (threadId.length === 0) {
    throw new JsonRpcRequestError(
      'INVALID_RESPONSE',
      'thread/start|resume result is missing threadId.',
    );
  }
  return { threadId, resumed };
}

function pickFiniteNumber(v: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const raw = v[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw;
    }
  }
  return undefined;
}

function toWindow(v: unknown): CodexRateLimitWindowWire | null {
  if (!isRecord(v)) {
    return null;
  }
  const rawUsed = pickFiniteNumber(v, ['usedPercent', 'used_percent']);
  const usedPercent = rawUsed !== undefined ? Math.min(100, Math.max(0, rawUsed)) : 0;
  const rawDuration = pickFiniteNumber(v, [
    'windowDurationMins',
    'window_duration_mins',
    'windowMinutes',
    'window_minutes',
  ]);
  const windowDurationMins =
    rawDuration !== undefined && Number.isSafeInteger(rawDuration) && rawDuration >= 1
      ? rawDuration
      : null;
  const rawResets = v['resetsAt'] ?? v['resets_at'];
  const resetsAt =
    typeof rawResets === 'number' && Number.isFinite(rawResets)
      ? rawResets
      : typeof rawResets === 'string' && rawResets.trim().length > 0
        ? rawResets.trim()
        : null;
  return { usedPercent, windowDurationMins, resetsAt };
}

/** Normalizes the two wire layouts (`rateLimitsByLimitId.codex` / `rateLimits`) into one shape. */
export function normalizeRateLimitsWire(result: unknown): CodexRateLimitsWire {
  const rec = isRecord(result) ? result : {};
  const byLimit = isRecord(rec['rateLimitsByLimitId']) ? rec['rateLimitsByLimitId'] : {};
  const codexEntry = isRecord(byLimit['codex']) ? byLimit['codex'] : null;
  const legacy = isRecord(rec['rateLimits']) ? rec['rateLimits'] : null;
  const source = codexEntry ?? legacy ?? rec;
  const primary = toWindow(source['primary']);
  const secondary = toWindow(source['secondary']);
  const reachedRaw =
    source['rateLimitReachedType'] ??
    source['rate_limit_reached_type'] ??
    rec['rateLimitReachedType'] ??
    rec['rate_limit_reached_type'];
  const reached = typeof reachedRaw === 'string' && reachedRaw.length > 0 ? reachedRaw : null;
  const rawOrdinary =
    source['ordinaryUsageAllowed'] ??
    source['ordinary_usage_allowed'] ??
    rec['ordinaryUsageAllowed'] ??
    rec['ordinary_usage_allowed'];
  const ordinaryUsageAllowed = typeof rawOrdinary === 'boolean' ? rawOrdinary : null;
  return {
    ordinaryUsageAllowed,
    primary,
    secondary,
    rateLimitReachedType: reached,
  };
}

/** `QuotaSnapshot`-shaped object for the doctor, derived from `account/rateLimits/read` (`resetsAt` normalized via `normalizeQuotaResetsAt`). */
export function toQuotaSnapshot(
  adapterId: 'codex',
  wire: CodexRateLimitsWire,
  fetchedAt: string,
): {
  readonly adapterId: 'codex';
  readonly fetchedAt: string;
  readonly primary: {
    readonly usedPercent: number;
    readonly windowDurationMins: number | null;
    readonly resetsAt: string | null;
  } | null;
  readonly secondary: {
    readonly usedPercent: number;
    readonly windowDurationMins: number | null;
    readonly resetsAt: string | null;
  } | null;
  readonly recommendedMaxParallel: number;
  readonly blocked?: boolean;
  readonly blockedReason?: string | null;
  readonly blockPercent?: number;
} {
  const toWin = (w: CodexRateLimitWindowWire | null) =>
    w === null
      ? null
      : {
          usedPercent: Math.min(100, Math.max(0, w.usedPercent)),
          windowDurationMins: w.windowDurationMins,
          resetsAt: normalizeQuotaResetsAt(w.resetsAt),
        };
  const primary = toWin(wire.primary);
  const secondary = toWin(wire.secondary);
  const admission = computeQuotaAdmission({
    primary,
    secondary,
    ...(wire.ordinaryUsageAllowed !== null
      ? { ordinaryUsageAllowed: wire.ordinaryUsageAllowed }
      : {}),
    rateLimitReachedType: wire.rateLimitReachedType,
  });
  return {
    adapterId,
    fetchedAt,
    primary,
    secondary,
    recommendedMaxParallel: admission.recommendedMaxParallel,
    ...(admission.blocked
      ? {
          blocked: true,
          blockedReason: wire.rateLimitReachedType
            ? `rate limit reached (${wire.rateLimitReachedType})`
            : (admission.blockedReason ?? 'ordinary usage not allowed'),
          blockPercent: admission.blockPercent,
        }
      : {}),
  };
}
