import crypto from 'node:crypto';
import fs from 'node:fs';
import type { ReasoningEffort } from '@agent-delegate/contracts';
import type { DriverImageAttachment } from '../core/types.js';
import type { ManagedExitResult, ManagedProcessHandle, ProcessSupervisor } from '../../supervisor/process-supervisor.js';
import { SseFrameParser, parseSseJson, type SseFrame } from './sse-parser.js';

/**
 * HTTP/SSE client for one `opencode serve --hostname 127.0.0.1 --port 0`
 * process. The process is always spawned via `ProcessSupervisor.spawnManaged`
 * (run id `<runId>_serve`); readiness is parsed from the stdout line
 * `opencode server listening on http://127.0.0.1:<port>`.
 *
 * Routes used (all with `Authorization: Basic base64(<user>:<password>)`):
 *   GET  /event                          -> text/event-stream (SSE)
 *   POST /session                        -> { id, title, directory, time }
 *   GET  /session/<id>                   -> { id, title, directory, time } | 404
 *   POST /session/<id>/prompt_async      -> 204
 *   POST /session/<id>/abort             -> { aborted: true }
 *   POST /permission/<id>/reply          -> { resolved: true, id, reply }
 *   GET  /global/health                  -> { healthy, version }
 */

export const OPENCODE_SERVER_USERNAME = 'opencode';
export const OPENCODE_SERVE_READY_LINE_REGEX = /^opencode server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/;

export interface OpenCodeServeClientOptions {
  readonly supervisor: ProcessSupervisor;
  readonly runId: string;
  readonly binary: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly readyTimeoutMs: number;
  readonly httpTimeoutMs: number;
  readonly graceMs?: number;
  readonly username?: string;
  readonly onSseFrame?: (frame: SseFrame) => void;
  readonly onSseClosed?: (err?: unknown) => void;
  readonly onStderrChunk?: (chunk: Buffer) => void;
  readonly onStdoutLine?: (line: string) => void;
  /**
   * Called exactly once when the serve process has exited (any cause). Lets the
   * driver fail a turn whose serve died mid-turn WITHOUT a `session.error` /
   * `session.idle` SSE event (crash scenario) instead of waiting forever.
   */
  readonly onProcessExit?: (exit: ManagedExitResult) => void;
  /**
   * Invoked exactly once, as the first step of `dispose()` (which is idempotent). The driver uses it
   * to retire the serve password it registered in the live-secret registry (Wave 2 / B1), so the
   * registration lives exactly as long as this client.
   */
  readonly onPasswordRetired?: () => void;
}

export class OpenCodeServeError extends Error {
  readonly code: 'READY_TIMEOUT' | 'PROCESS_EXITED' | 'HTTP_ERROR' | 'NOT_READY' | 'ABORTED';
  readonly status: number | null;

  constructor(code: 'READY_TIMEOUT' | 'PROCESS_EXITED' | 'HTTP_ERROR' | 'NOT_READY' | 'ABORTED', message: string, status: number | null = null) {
    super(message);
    this.name = 'OpenCodeServeError';
    this.code = code;
    this.status = status;
  }
}

export interface OpenCodeSessionInfo {
  readonly id: string;
  readonly title: string;
  readonly directory: string;
}

export interface OpenCodeModelRef {
  readonly providerID: string;
  readonly modelID: string;
}

export interface OpenCodeSplitModelVariant {
  readonly baseModel: string | undefined;
  readonly variant: string | undefined;
}

export function mapReasoningEffortToOpenCodeVariant(effort?: ReasoningEffort): string | undefined {
  switch (effort) {
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
    case 'xhigh':
      return 'high';
    case 'max':
    case 'ultra':
      return 'max';
    default:
      return undefined;
  }
}

/**
 * Strips any trailing `#<variant>` from an OpenCode model identifier BEFORE `parseOpenCodeModelRef`
 * or `-m <baseModel>`, preferring the explicit `#<variant>` over mapped `reasoningEffort`.
 */
export function splitOpenCodeModelVariant(
  model?: string,
  reasoningEffort?: ReasoningEffort,
): OpenCodeSplitModelVariant {
  let baseModel: string | undefined;
  let explicitVariant: string | undefined;
  if (typeof model === 'string') {
    const trimmed = model.trim();
    if (trimmed.length > 0) {
      const hashIdx = trimmed.lastIndexOf('#');
      if (hashIdx > 0) {
        const prefix = trimmed.slice(0, hashIdx).trim();
        const suffix = trimmed.slice(hashIdx + 1).trim();
        baseModel = prefix.length > 0 ? prefix : undefined;
        if (suffix.length > 0) {
          explicitVariant = suffix;
        }
      } else {
        baseModel = trimmed;
      }
    }
  }
  const variant = explicitVariant ?? mapReasoningEffortToOpenCodeVariant(reasoningEffort);
  return { baseModel, variant };
}

/**
 * Parses an OpenCode `provider/model` identifier (e.g. `anthropic/claude-sonnet-4-5`)
 * into the structured `{ providerID, modelID }` object expected by `POST /session/:id/prompt_async`.
 */
export function parseOpenCodeModelRef(model?: string): OpenCodeModelRef | undefined {
  if (typeof model !== 'string') {
    return undefined;
  }
  const trimmed = model.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) {
    return undefined;
  }
  return {
    providerID: trimmed.slice(0, slashIdx),
    modelID: trimmed.slice(slashIdx + 1),
  };
}

export interface OpenCodeServeTurnHandlers {
  readonly onSseFrame?: (frame: SseFrame) => void;
  readonly onSseClosed?: (err?: unknown) => void;
  readonly onStderrChunk?: (chunk: Buffer) => void;
  readonly onProcessExit?: (exit: ManagedExitResult) => void;
}

export class OpenCodeServeClient {
  readonly runId: string;
  private readonly options: OpenCodeServeClientOptions;
  private handle: ManagedProcessHandle | null = null;
  private baseUrl: string | null = null;
  private password: string;
  private basicAuth: string;
  private stderrBuffer = '';
  private stdoutBuffer = '';
  private exitResult: ManagedExitResult | null = null;
  private sseAbort = new AbortController();
  private sseReader: Promise<void> | null = null;
  private sseReadyPromise: Promise<void> | null = null;
  private resolveSseReady: (() => void) | null = null;
  private sseOpenError: unknown = undefined;
  private disposed = false;
  private handlers: OpenCodeServeTurnHandlers;
  /** Resolves when the ready line has been parsed (event-driven; no polling timers). */
  private readySignal: Promise<void> = Promise.resolve();
  private signalReady: () => void = () => {};
  private readyUrl: string | null = null;

  constructor(options: OpenCodeServeClientOptions, password: string) {
    this.options = options;
    this.runId = options.runId;
    this.password = password;
    this.basicAuth = `Basic ${Buffer.from(`${options.username ?? OPENCODE_SERVER_USERNAME}:${password}`).toString('base64')}`;
    this.handlers = {
      ...(options.onSseFrame !== undefined ? { onSseFrame: options.onSseFrame } : {}),
      ...(options.onSseClosed !== undefined ? { onSseClosed: options.onSseClosed } : {}),
      ...(options.onStderrChunk !== undefined ? { onStderrChunk: options.onStderrChunk } : {}),
      ...(options.onProcessExit !== undefined ? { onProcessExit: options.onProcessExit } : {}),
    };
    this.readySignal = new Promise<void>((resolve) => {
      this.signalReady = resolve;
    });
  }

  /** Replaces per-turn SSE/stderr/exit handlers for persistent multi-turn reuse (ADR 0003). */
  setTurnHandlers(handlers: OpenCodeServeTurnHandlers): void {
    this.handlers = handlers;
  }

  /** Resets active turn handlers to no-ops while this persistent serve sits idle in the pool. */
  clearTurnHandlers(): void {
    this.handlers = {};
  }

  get url(): string | null {
    return this.baseUrl;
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

  rotateLogs(nextRunId: string): { readonly logPath: string | null; readonly stderrPath: string | null } {
    if (this.handle?.rotateLogs !== undefined) {
      return this.handle.rotateLogs(nextRunId);
    }
    return { logPath: this.logPath, stderrPath: this.stderrPath };
  }

  get stderrTail(): string {
    return this.stderrBuffer;
  }

  get exit(): ManagedExitResult | null {
    return this.exitResult;
  }

  get isReady(): boolean {
    return this.baseUrl !== null;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get isAlive(): boolean {
    return !this.disposed && this.exitResult === null && this.handle !== null && this.baseUrl !== null;
  }

  /** Spawns `opencode serve` and waits for the listening line. */
  async start(): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...this.options.env, OPENCODE_SERVER_PASSWORD: this.password };
    const handle = await this.options.supervisor.spawnManaged({
      runId: this.options.runId,
      command: this.options.binary,
      args: ['serve', '--hostname', '127.0.0.1', '--port', '0'],
      cwd: this.options.cwd,
      env,
      ...(this.options.graceMs !== undefined ? { graceMs: this.options.graceMs } : {}),
      onStdoutLine: (frame) => {
        this.stdoutBuffer += `${frame.line}\n`;
        const m = OPENCODE_SERVE_READY_LINE_REGEX.exec(frame.line);
        if (m?.[1] && this.readyUrl === null) {
          this.readyUrl = m[1];
          this.signalReady();
        }
        this.options.onStdoutLine?.(frame.line);
      },
      onStderrChunk: (chunk) => {
        this.stderrBuffer = (this.stderrBuffer + chunk.toString('utf8')).slice(-4096);
        this.handlers.onStderrChunk?.(chunk);
      },
    });
    this.handle = handle;
    // Observe the exit for the whole lifetime of the client (never rejects):
    // records the exit result and notifies the driver so a mid-turn crash can
    // fail the turn even when no terminal SSE event ever arrives.
    handle
      .wait()
      .then(
        (exit) => {
          if (this.exitResult === null) {
            this.exitResult = exit;
          }
          this.handlers.onProcessExit?.(exit);
        },
        () => {
          // wait() rejections are re-delivered by dispose(); nothing to observe here.
        },
      );

    // Readiness is event-driven (resolved from onStdoutLine); the timeout timer
    // is ref'd while pending and ALWAYS cleared when the race settles so no
    // stray timer keeps the process alive after start() returns or throws.
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
      readyTimer = setTimeout(() => resolve({ kind: 'timeout' }), this.options.readyTimeoutMs);
    });
    let ready: { kind: 'ready'; url: string } | { kind: 'exited'; exit: ManagedExitResult } | { kind: 'timeout' };
    try {
      ready = await Promise.race([
        this.readySignal.then(() => ({ kind: 'ready' as const, url: this.readyUrl! })),
        handle.wait().then((exit) => {
          this.exitResult = exit;
          return { kind: 'exited' as const, exit };
        }),
        timeout,
      ]);
    } finally {
      if (readyTimer !== undefined) {
        clearTimeout(readyTimer);
      }
    }

    if (ready.kind === 'timeout') {
      throw new OpenCodeServeError('READY_TIMEOUT', 'opencode serve did not report a listening port');
    }
    if (ready.kind === 'exited') {
      const exit = ready.exit;
      throw new OpenCodeServeError(
        'PROCESS_EXITED',
        `opencode serve exited before listening (exit code ${exit.exitCode ?? 'null'}${this.stderrBuffer.trim().length > 0 ? `: ${this.stderrBuffer.trim()}` : ''})`,
        exit.exitCode,
      );
    }
    this.baseUrl = ready.url;
    return ready.url;
  }

  private assertReady(): string {
    if (this.baseUrl === null) {
      throw new OpenCodeServeError('NOT_READY', 'opencode serve is not ready.');
    }
    return this.baseUrl;
  }

  private async request(method: string, route: string, body?: unknown, accept?: string): Promise<Response> {
    const url = `${this.assertReady()}${route}`;
    return fetch(url, {
      method,
      headers: {
        Authorization: this.basicAuth,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(accept !== undefined ? { Accept: accept } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.options.httpTimeoutMs),
    });
  }

  /** `GET /global/health` */
  async health(): Promise<{ healthy: boolean; version: string }> {
    const res = await this.request('GET', '/global/health');
    if (!res.ok) {
      throw new OpenCodeServeError('HTTP_ERROR', `GET /global/health -> ${res.status}`, res.status);
    }
    return (await res.json()) as { healthy: boolean; version: string };
  }

  /** `POST /session` — body `{title}`; returns the newly created session. */
  async createSession(body: { title: string }): Promise<OpenCodeSessionInfo> {
    const res = await this.request('POST', '/session', body);
    if (!res.ok) {
      throw new OpenCodeServeError('HTTP_ERROR', `POST /session -> ${res.status}`, res.status);
    }
    const json = (await res.json()) as Record<string, unknown>;
    const id = typeof json['id'] === 'string' ? json['id'] : '';
    if (id.length === 0) {
      throw new OpenCodeServeError('HTTP_ERROR', 'POST /session response is missing id', res.status);
    }
    return {
      id,
      title: typeof json['title'] === 'string' ? json['title'] : '',
      directory: typeof json['directory'] === 'string' ? json['directory'] : '',
    };
  }

  /** `GET /session/<id>` — returns the existing session or `null` on 404. */
  async getSession(sessionId: string): Promise<OpenCodeSessionInfo | null> {
    const res = await this.request('GET', `/session/${encodeURIComponent(sessionId)}`);
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new OpenCodeServeError('HTTP_ERROR', `GET /session/${sessionId} -> ${res.status}`, res.status);
    }
    const json = (await res.json()) as Record<string, unknown>;
    const id = typeof json['id'] === 'string' ? json['id'] : '';
    if (id.length === 0) {
      throw new OpenCodeServeError('HTTP_ERROR', `GET /session/${sessionId} response is missing id`, res.status);
    }
    return {
      id,
      title: typeof json['title'] === 'string' ? json['title'] : '',
      directory: typeof json['directory'] === 'string' ? json['directory'] : '',
    };
  }

  /** `POST /session/<id>/fork` — creates a forked child session from an existing session. */
  async forkSession(sessionId: string): Promise<OpenCodeSessionInfo> {
    const res = await this.request('POST', `/session/${encodeURIComponent(sessionId)}/fork`, {});
    if (!res.ok) {
      throw new OpenCodeServeError('HTTP_ERROR', `POST /session/${sessionId}/fork -> ${res.status}`, res.status);
    }
    const json = (await res.json()) as Record<string, unknown>;
    const id = typeof json['id'] === 'string' ? json['id'] : '';
    if (id.length === 0) {
      throw new OpenCodeServeError('HTTP_ERROR', `POST /session/${sessionId}/fork response is missing id`, res.status);
    }
    return {
      id,
      title: typeof json['title'] === 'string' ? json['title'] : '',
      directory: typeof json['directory'] === 'string' ? json['directory'] : '',
    };
  }

  /** `POST /session/<id>/prompt_async` — body `{parts: [...], model?, variant?}` -> 204. */
  async promptAsync(
    sessionId: string,
    prompt: string,
    model?: string,
    variant?: string,
    images?: readonly DriverImageAttachment[],
  ): Promise<void> {
    const split = splitOpenCodeModelVariant(model);
    const parsedModel = parseOpenCodeModelRef(split.baseModel);
    const effectiveVariant = variant ?? split.variant;
    const parts: Array<Record<string, unknown>> = [];
    if (images !== undefined && images.length > 0) {
      for (const img of images) {
        const data = fs.readFileSync(img.filePath).toString('base64');
        parts.push({
          type: 'file',
          mime: img.mimeType,
          filename: img.name,
          url: `data:${img.mimeType};base64,${data}`,
        });
      }
    }
    parts.push({ type: 'text', text: prompt });
    const res = await this.request('POST', `/session/${encodeURIComponent(sessionId)}/prompt_async`, {
      parts,
      ...(parsedModel !== undefined ? { model: parsedModel } : {}),
      ...(effectiveVariant !== undefined ? { variant: effectiveVariant } : {}),
    });
    if (!res.ok && res.status !== 204) {
      throw new OpenCodeServeError('HTTP_ERROR', `POST /session/${sessionId}/prompt_async -> ${res.status}`, res.status);
    }
  }

  /** `POST /session/<id>/abort` -> `{aborted:true}`. */
  async abort(sessionId: string): Promise<boolean> {
    const res = await this.request('POST', `/session/${encodeURIComponent(sessionId)}/abort`, {});
    if (!res.ok) {
      throw new OpenCodeServeError('HTTP_ERROR', `POST /session/${sessionId}/abort -> ${res.status}`, res.status);
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return json['aborted'] === true;
  }

  /** Alias for `abort(sessionId)` matching `SPEC_M2.md`. */
  abortSession(sessionId: string): Promise<boolean> {
    return this.abort(sessionId);
  }

  /** `POST /permission/<id>/reply` — body `{reply}`; returns the server's echoed reply or `null` on 404/409. */
  async replyPermission(permissionId: string, reply: 'once' | 'always' | 'reject'): Promise<string | null> {
    const res = await this.request('POST', `/permission/${encodeURIComponent(permissionId)}/reply`, { reply });
    if (res.status === 404 || res.status === 409) {
      return null;
    }
    if (!res.ok) {
      throw new OpenCodeServeError('HTTP_ERROR', `POST /permission/${permissionId}/reply -> ${res.status}`, res.status);
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return typeof json['reply'] === 'string' ? json['reply'] : null;
  }

  /** Opens `GET /event` and streams frames to `onSseFrame` until `stopSse()`. */
  startEventStream(): void {
    if (this.sseReader !== null) {
      return;
    }
    if (this.sseAbort.signal.aborted) {
      this.sseAbort = new AbortController();
    }
    this.sseOpenError = undefined;
    this.sseReadyPromise = new Promise<void>((resolve) => {
      this.resolveSseReady = resolve;
    });
    const abortCtl = this.sseAbort;
    this.sseReader = this.readEventStream(abortCtl);
  }

  /**
   * Ensures `GET /event` is subscribed and has returned HTTP 200 before prompting so early
   * SSE frames (e.g. fast model responses or permission prompts) cannot race subscription.
   */
  async startEventStreamAndWaitReady(timeoutMs = 2000): Promise<void> {
    this.startEventStream();
    if (this.sseReadyPromise === null) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.sseReadyPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Verifies server health and cleanly cycles `GET /event` SSE on warm-pool reuse
   * so stale/dropped connections from a prior turn cannot silently swallow events.
   */
  async ensureFreshEventStream(timeoutMs = 2000): Promise<void> {
    if (this.disposed || this.exitResult !== null) {
      throw new OpenCodeServeError('PROCESS_EXITED', 'opencode serve is no longer running.');
    }
    const health = await this.health();
    if (!health.healthy) {
      throw new OpenCodeServeError('HTTP_ERROR', 'opencode serve reported unhealthy on reuse.', 503);
    }
    await this.stopSse();
    this.sseAbort = new AbortController();
    await this.startEventStreamAndWaitReady(timeoutMs);
    if (this.sseOpenError !== undefined) {
      const err = this.sseOpenError;
      await this.stopSse();
      throw err instanceof Error ? err : new OpenCodeServeError('HTTP_ERROR', String(err));
    }
    if (this.sseReader === null || this.resolveSseReady !== null) {
      await this.stopSse();
      throw new OpenCodeServeError('NOT_READY', 'opencode serve GET /event stream did not become ready.');
    }
  }

  private signalSseReady(): void {
    const resolve = this.resolveSseReady;
    this.resolveSseReady = null;
    resolve?.();
  }

  private async readEventStream(abortCtl: AbortController): Promise<void> {
    const parser = new SseFrameParser();
    let unexpectedCloseError: unknown = undefined;
    let opened = false;
    try {
      const res = await fetch(`${this.assertReady()}/event`, {
        headers: { Authorization: this.basicAuth, Accept: 'text/event-stream' },
        signal: abortCtl.signal,
      });
      if (!res.ok || res.body === null) {
        const err = new OpenCodeServeError('HTTP_ERROR', `GET /event -> ${res.status}`, res.status);
        this.sseOpenError = err;
        this.signalSseReady();
        throw err;
      }
      // HTTP 200 response headers received: server has registered this SSE subscriber.
      opened = true;
      this.signalSseReady();
      const decoder = new TextDecoder();
      for await (const chunk of res.body) {
        if (abortCtl.signal.aborted) {
          break;
        }
        const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
        for (const frame of parser.push(text)) {
          this.handlers.onSseFrame?.(frame);
        }
      }
      if (!abortCtl.signal.aborted) {
        const tail = decoder.decode();
        if (tail.length > 0) {
          for (const frame of parser.push(tail)) {
            this.handlers.onSseFrame?.(frame);
          }
        }
        for (const frame of parser.end()) {
          this.handlers.onSseFrame?.(frame);
        }
      }
    } catch (err) {
      if (!abortCtl.signal.aborted) {
        if (!opened) {
          this.sseOpenError = err;
        }
        unexpectedCloseError = err;
        this.stderrBuffer += `\n[event-stream] ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      this.signalSseReady();
      if (this.sseAbort === abortCtl) {
        this.sseReader = null;
        this.sseReadyPromise = null;
      }
      if (!abortCtl.signal.aborted && !this.disposed) {
        this.handlers.onSseClosed?.(unexpectedCloseError);
      }
    }
  }

  /** Stops the SSE reader (idempotent). Resolves once the reader loop has exited. */
  async stopSse(): Promise<void> {
    const reader = this.sseReader;
    this.sseAbort.abort();
    this.signalSseReady();
    if (reader !== null) {
      await reader.catch(() => {});
    }
    this.sseReader = null;
    this.sseReadyPromise = null;
  }

  /** Generates a fresh random server password (never logged). */
  static generatePassword(): string {
    return crypto.randomBytes(18).toString('base64url');
  }

  /**
   * Disposes the serve process: stops SSE, then `handle.stop()` + `wait()`.
   * Idempotent. Never leaves a serve process running.
   */
  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.options.onPasswordRetired?.();
    await this.stopSse();
    const handle = this.handle;
    if (handle === null) {
      return;
    }
    if (this.exitResult === null) {
      await handle.stop(2000);
      this.exitResult = await handle.wait();
    }
  }
}
