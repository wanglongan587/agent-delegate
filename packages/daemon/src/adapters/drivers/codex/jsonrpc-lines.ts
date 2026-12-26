import type { RawLogPointer } from '@agent-delegate/contracts';

/**
 * A single newline-delimited stdout frame handed over by the supervisor's
 * `ByteOffsetLineFramer` (see `StdoutLineFrame`). Re-declared locally so the
 * JSON-RPC correlator stays transport-agnostic and free of supervisor imports.
 */
export interface JsonRpcLineFrame extends RawLogPointer {
  readonly line: string;
}

/** Shape of a parsed (or failed) JSON line. Never throws. */
export type ParsedJsonRpcLine =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: 'empty' | 'invalid_json' };

/**
 * Tolerant JSON-line parser for CLI stdout. Blank lines, stray diagnostic
 * banners and broken JSON are reported as `ok:false` instead of throwing so
 * one malformed frame can never take down a whole turn.
 */
export function parseJsonLineSafe(line: string): ParsedJsonRpcLine {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'empty' };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type JsonRpcServerRequestHandler = (
  request: JsonRpcServerRequest,
  frame: JsonRpcLineFrame,
) => void | Promise<void>;

export type JsonRpcNotificationHandler = (
  notification: JsonRpcNotification,
  frame: JsonRpcLineFrame,
) => void | Promise<void>;

export interface JsonRpcServerRequest {
  /** Server-originated request id (string in the fake harness, e.g. `req_approval_1`). */
  readonly id: string | number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface JsonRpcNotification {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface PendingEntry {
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: JsonRpcRequestError) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

export type JsonRpcErrorCode = 'METHOD_NOT_FOUND' | 'RPC_ERROR' | 'TIMEOUT' | 'TRANSPORT_CLOSED' | 'INVALID_RESPONSE';

export class JsonRpcRequestError extends Error {
  readonly code: JsonRpcErrorCode;
  readonly rpcCode: number | null;

  constructor(code: JsonRpcErrorCode, message: string, rpcCode: number | null = null) {
    super(message);
    this.name = 'JsonRpcRequestError';
    this.code = code;
    this.rpcCode = rpcCode;
  }
}

export interface JsonRpcLineClientOptions<TFrame extends JsonRpcLineFrame = JsonRpcLineFrame> {
  /** Called for every server response/notification line. Handlers are awaited in arrival order. */
  readonly onServerRequest?: (request: JsonRpcServerRequest, frame: TFrame) => void | Promise<void>;
  readonly onNotification?: (notification: JsonRpcNotification, frame: TFrame) => void | Promise<void>;
  readonly onInvalidLine?: (frame: TFrame, reason: 'empty' | 'invalid_json' | 'not_object') => void;
  /** Milliseconds a request may stay pending before it is rejected with `TIMEOUT`. */
  readonly defaultRequestTimeoutMs: number;
}

/**
 * Client-side JSON-RPC 2.0 correlator over newline-delimited stdio. It owns
 * an integer id counter and the pending-request map; the actual transport
 * (`writeStdin`) is injected by the caller. Messages arriving with
 * `method` + `id` are server-originated requests (approval callbacks); with
 * `method` only, notifications; with `id` only, responses to our requests.
 */
export class JsonRpcLineClient<TFrame extends JsonRpcLineFrame = JsonRpcLineFrame> {
  private nextId = 1;
  private readonly pending = new Map<string | number, PendingEntry>();
  private closed = false;
  private readonly onServerRequest?: JsonRpcLineClientOptions<TFrame>['onServerRequest'];
  private readonly onNotification?: JsonRpcLineClientOptions<TFrame>['onNotification'];
  private readonly onInvalidLine?: JsonRpcLineClientOptions<TFrame>['onInvalidLine'];
  private readonly defaultRequestTimeoutMs: number;

  /** Serialized handler chain so notification side-effects keep arrival order. */
  private handlerChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: JsonRpcLineClientOptions<TFrame>) {
    this.defaultRequestTimeoutMs = options.defaultRequestTimeoutMs;
    // The dispatch paths below read these instance fields; they MUST be wired
    // from the options here (reading `this.onNotification` without assignment
    // silently drops every notification and server request).
    this.onServerRequest = options.onServerRequest;
    this.onNotification = options.onNotification;
    this.onInvalidLine = options.onInvalidLine;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Feeds one framed stdout line. Correlation is synchronous; handlers run on
   * the serialized chain and errors inside them are isolated.
   */
  onLine(frame: TFrame): void {
    const parsed = parseJsonLineSafe(frame.line);
    if (!parsed.ok) {
      this.onInvalidLine?.(frame, parsed.error);
      return;
    }
    if (!isRecord(parsed.value)) {
      this.onInvalidLine?.(frame, 'not_object');
      return;
    }
    const msg = parsed.value;
    const hasId = msg['id'] !== undefined;
    const method = typeof msg['method'] === 'string' ? msg['method'] : undefined;

    if (hasId && method !== undefined) {
      const params = isRecord(msg['params']) ? (msg['params'] as Record<string, unknown>) : {};
      const request: JsonRpcServerRequest = { id: msg['id'] as string | number, method, params };
      this.enqueueHandler(() => this.onServerRequest?.(request, { ...frame }));
      return;
    }
    if (method !== undefined) {
      const params = isRecord(msg['params']) ? (msg['params'] as Record<string, unknown>) : {};
      this.enqueueHandler(() => this.onNotification?.({ method, params }, { ...frame }));
      return;
    }
    if (hasId) {
      this.settleResponse(msg['id'] as string | number, msg['error'], msg['result']);
    }
    // Neither id nor method: ignore silently.
  }

  /** Rejects every pending request with `TRANSPORT_CLOSED`. Idempotent. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
      }
      entry.reject(new JsonRpcRequestError('TRANSPORT_CLOSED', `Transport closed while "${entry.method}" was pending.`));
    }
  }

  /**
   * Sends a request and returns its `result`. `error` responses become
   * `JsonRpcRequestError` (`METHOD_NOT_FOUND` for `-32601`, otherwise `RPC_ERROR`).
   */
  async request(
    write: (line: string) => Promise<void>,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.closed) {
      throw new JsonRpcRequestError('TRANSPORT_CLOSED', `Cannot send "${method}": transport is closed.`);
    }
    const id = this.nextId;
    this.nextId += 1;
    const effectiveTimeout = timeoutMs ?? this.defaultRequestTimeoutMs;

    let resolvePending!: (result: unknown) => void;
    let rejectPending!: (err: JsonRpcRequestError) => void;
    const promise = new Promise<unknown>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    const timer = setTimeout(() => {
      this.pending.delete(id);
      rejectPending(new JsonRpcRequestError('TIMEOUT', `Request "${method}" timed out after ${effectiveTimeout}ms.`));
    }, effectiveTimeout);
    // Ref'd: a pending request timeout must keep the loop alive until the
    // request settles (settleResponse/close clear the timer).
    // Register BEFORE writing: the transport (or a synchronous test stub) may
    // deliver the response — or close() may reject pending entries — before
    // `write()` resolves. Registering afterwards would drop the response and
    // leave an unhandled TRANSPORT_CLOSED rejection behind.
    this.pending.set(id, { method, resolve: resolvePending, reject: rejectPending, timer });

    try {
      await write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    } catch (err) {
      if (this.pending.delete(id)) {
        clearTimeout(timer);
      }
      throw err;
    }
    return promise;
  }

  /** Sends a notification (no id, no response expected). */
  async notify(write: (line: string) => Promise<void>, method: string, params: Record<string, unknown>): Promise<void> {
    if (this.closed) {
      throw new JsonRpcRequestError('TRANSPORT_CLOSED', `Cannot send "${method}": transport is closed.`);
    }
    await write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  /** Answers a server-originated request (e.g. an approval callback). */
  async respond(write: (line: string) => Promise<void>, id: string | number, result: Record<string, unknown>): Promise<void> {
    if (this.closed) {
      return;
    }
    await write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  /** Rejects a server-originated request with a JSON-RPC error (never auto-approves). */
  async respondError(write: (line: string) => Promise<void>, id: string | number, code: number, message: string): Promise<void> {
    if (this.closed) {
      return;
    }
    await write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
  }

  private settleResponse(id: string | number, error: unknown, result: unknown): void {
    const entry = this.pending.get(id);
    if (entry === undefined) {
      return;
    }
    this.pending.delete(id);
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    if (error !== undefined && error !== null) {
      const rec = isRecord(error) ? error : {};
      const rpcCode = typeof rec['code'] === 'number' ? rec['code'] : null;
      const message = typeof rec['message'] === 'string' ? rec['message'] : 'JSON-RPC error';
      if (rpcCode === -32601) {
        entry.reject(new JsonRpcRequestError('METHOD_NOT_FOUND', message, rpcCode));
        return;
      }
      entry.reject(new JsonRpcRequestError('RPC_ERROR', message, rpcCode));
      return;
    }
    entry.resolve(result);
  }

  private enqueueHandler(fn: () => void | Promise<void>): void {
    this.handlerChain = this.handlerChain.then(async () => {
      try {
        await fn();
      } catch {
        // Isolate handler failures so one bad notification never stops the stream.
      }
    });
  }

  /** Resolves once all enqueued handlers have completed (used at turn end before disposing). */
  async idle(): Promise<void> {
    await this.handlerChain;
  }
}
