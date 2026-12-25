import {
  type CanonicalAgentEvent,
  CanonicalAgentEventSchema,
  DEFAULT_EVENTS_PAGE_LIMIT,
  type EventEnvelope,
  type EventsPageResponse,
  MAX_EVENTS_PAGE_LIMIT,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  toAgentBusEventType,
  type WsClientFrame,
  WsClientFrameSchema,
  type WsServerFrame,
  WsServerFrameSchema,
} from '@agent-delegate/contracts';
import type {
  EventSequenceBounds,
  EventsLogRepository,
  ListEventsAfterSeqOptions,
} from '../db/repositories/events-log.js';
import {
  DEFAULT_WS_MAX_CLIENT_FRAME_BYTES,
  rawWsDataByteLength,
  rawWsDataToUtf8,
} from '../security/ws-auth.js';
import { sanitizeEventPayload } from './payload-sanitizer.js';

export const DEFAULT_REPLAY_PAGE_SIZE = 200;
export const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_PENDING_QUEUE_SIZE = 2048;
export const DEFAULT_SLOW_CONSUMER_CLOSE_CODE = 1013;
export const DEFAULT_CLOSE_GRACE_MS = 250;
export const WS_READY_STATE_OPEN = 1;
export const WS_READY_STATE_CLOSED = 3;

export class EventBusClosedError extends Error {
  constructor(message = 'EventBus is closed.') {
    super(message);
    this.name = 'EventBusClosedError';
  }
}

export interface BusSubscriberTransport {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
}

export type SubscriberMode = 'REPLAYING' | 'LIVE' | 'CLOSED';

export type SubscriberDetachReason =
  | 'client_closed'
  | 'slow_consumer_buffer'
  | 'slow_consumer_queue'
  | 'send_error'
  | 'bus_closed'
  | 'store_closed'
  | 'manual_detach';

export interface EventBusOptions {
  readonly eventsLog: EventsLogRepository;
  /** Optional open-state probe (e.g. `() => store.isOpen`) for fast closed-DB detection. */
  readonly isStoreOpen?: () => boolean;
  /** DB rows fetched per replay page before yielding. Defaults to 200. */
  readonly replayPageSize?: number;
  /** Max `transport.bufferedAmount` (bytes) before disconnecting a slow consumer. Defaults to 1 MiB. */
  readonly maxBufferedBytes?: number;
  /** Max live events buffered in `pendingLiveQueue` during replay before disconnecting. Defaults to 2048. */
  readonly maxPendingQueueSize?: number;
  /** Max UTF-8 byte length for post-auth client WS frames. Defaults to 16384. */
  readonly maxClientFrameBytes?: number;
  /** RFC 6455 close code for slow-consumer eviction. Defaults to 1013. */
  readonly slowConsumerCloseCode?: number;
  /** Grace period (ms) after `close()` before escalating to `terminate()`. Defaults to 250. */
  readonly closeGraceMs?: number;
  /** Optional yield hook between replay pages (defaults to `setImmediate`). */
  readonly yieldPage?: () => Promise<void>;
  /** Validate every outbound WS server frame against `WsServerFrameSchema`. Defaults to `true`. */
  readonly validateOutboundFrames?: boolean;
  /** Optional hook invoked when an in-process listener or detach callback throws. */
  readonly onInternalError?: (error: unknown, context: string) => void;
}

export interface PublishEventInput {
  readonly event_type: string;
  readonly workspace_id?: string | null;
  readonly channel_id?: string | null;
  readonly run_id?: string | null;
  readonly payload: unknown;
  readonly created_at?: string;
}

export interface PublishCanonicalAgentEventOptions {
  readonly workspace_id?: string | null;
  readonly channel_id?: string | null;
  readonly created_at?: string;
}

export interface AttachSubscriberOptions {
  /**
   * When defined (`0..MAX_SAFE_INTEGER`): emits `authenticated`, then executes `REPLAYING -> LIVE`
   * from `afterSeq` (`replay_truncated` if pruned, replayed events, drained live events, `replay_complete`).
   * When `undefined`: emits `authenticated` and immediately enters `LIVE` mode from `latest_seq_id`
   * (no historical replay and no unsolicited `replay_complete`).
   */
  readonly afterSeq?: number;
  /** Optional unique daemon server instance identifier included on `authenticated` frames. */
  readonly daemonInstanceId?: string;
  /** Invoked at most once when the subscriber detaches or is evicted. */
  readonly onDetach?: (reason: SubscriberDetachReason) => void;
}

export interface EventBusSubscriberSession {
  readonly id: string;
  readonly mode: SubscriberMode;
  readonly closed: boolean;
  readonly lastDeliveredSeqId: number;
  /** Starts a fresh replay epoch (`REPLAYING -> LIVE`) from `afterSeq`. */
  resubscribe(afterSeq: number): void;
  /** Dispatches a typed `WsClientFrame` (`ping`, `subscribe`, or post-auth `auth` -> error). */
  handleClientFrame(frame: WsClientFrame): void;
  /** Parses raw WS message (`RawData` / string), validating with `WsClientFrameSchema`. */
  handleRawMessage(raw: string | Buffer | ArrayBuffer | Buffer[], isBinary?: boolean): void;
  /** Resolves (never rejects) once all currently in-flight replay passes for this session settle. */
  whenReplayIdle(): Promise<void>;
  /** Idempotently detaches subscriber from bus. */
  detach(reason?: SubscriberDetachReason): void;
}

interface InternalSubscriber {
  readonly id: string;
  readonly transport: BusSubscriberTransport;
  readonly onDetach?: (reason: SubscriberDetachReason) => void;
  mode: SubscriberMode;
  closed: boolean;
  detachNotified: boolean;
  replayEpoch: number;
  lastDeliveredSeqId: number;
  pendingLiveQueue: EventEnvelope[];
  readonly inFlightReplays: Set<Promise<void>>;
}

function defaultYieldPage(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function isValidWsCloseCode(code: number): boolean {
  if (!Number.isSafeInteger(code)) {
    return false;
  }
  if (code >= 1000 && code <= 1014) {
    return code !== 1004 && code !== 1005 && code !== 1006;
  }
  return code >= 3000 && code <= 4999;
}

function assertBoundedSafeInt(
  value: number,
  name: string,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a safe integer in [${min}, ${max}], received ${String(value)}.`);
  }
  return value;
}

/**
 * SQLite-backed monotonic `seq_id` event bus with per-subscriber `REPLAYING -> LIVE` cursor
 * replay, `pendingLiveQueue` gapless deduplication, `replay_truncated` detection, and
 * slow-consumer `bufferedAmount` / queue backpressure eviction.
 */
export class EventBus {
  private readonly eventsLog: EventsLogRepository;
  private readonly isStoreOpen?: () => boolean;
  private readonly replayPageSize: number;
  private readonly maxBufferedBytes: number;
  private readonly maxPendingQueueSize: number;
  private readonly maxClientFrameBytes: number;
  private readonly slowConsumerCloseCode: number;
  private readonly closeGraceMs: number;
  private readonly yieldPage: () => Promise<void>;
  private readonly validateOutboundFrames: boolean;
  private readonly onInternalError?: (error: unknown, context: string) => void;

  private readonly subscribers = new Set<InternalSubscriber>();
  private readonly listeners = new Set<(event: EventEnvelope) => void>();
  private readonly inFlightReplays = new Set<Promise<void>>();
  private readonly pendingTerminateTimers = new Map<
    ReturnType<typeof setTimeout>,
    BusSubscriberTransport
  >();

  private nextSubscriberSeq = 1;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: EventBusOptions) {
    if (!options || !options.eventsLog) {
      throw new TypeError('EventBus requires an eventsLog repository.');
    }
    this.eventsLog = options.eventsLog;
    this.isStoreOpen = options.isStoreOpen;
    this.replayPageSize = assertBoundedSafeInt(
      options.replayPageSize ?? DEFAULT_REPLAY_PAGE_SIZE,
      'replayPageSize',
      1,
      MAX_EVENTS_PAGE_LIMIT,
    );
    this.maxBufferedBytes = assertBoundedSafeInt(
      options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES,
      'maxBufferedBytes',
      1,
    );
    this.maxPendingQueueSize = assertBoundedSafeInt(
      options.maxPendingQueueSize ?? DEFAULT_MAX_PENDING_QUEUE_SIZE,
      'maxPendingQueueSize',
      1,
    );
    this.maxClientFrameBytes = assertBoundedSafeInt(
      options.maxClientFrameBytes ?? DEFAULT_WS_MAX_CLIENT_FRAME_BYTES,
      'maxClientFrameBytes',
      1,
    );
    const closeCode = options.slowConsumerCloseCode ?? DEFAULT_SLOW_CONSUMER_CLOSE_CODE;
    if (!isValidWsCloseCode(closeCode)) {
      throw new RangeError(
        `slowConsumerCloseCode must be a valid RFC 6455 close code, received ${String(closeCode)}.`,
      );
    }
    this.slowConsumerCloseCode = closeCode;
    this.closeGraceMs = assertBoundedSafeInt(
      options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS,
      'closeGraceMs',
      0,
    );
    this.yieldPage = options.yieldPage ?? defaultYieldPage;
    this.validateOutboundFrames = options.validateOutboundFrames ?? true;
    this.onInternalError = options.onInternalError;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Returns the monotonic high-water `seq_id` (`0` on a brand-new empty log; never regresses
   * even after history pruning).
   */
  getLatestSeqId(): number {
    return this.eventsLog.getSequenceBounds().highWaterSeqId;
  }

  getSequenceBounds(): EventSequenceBounds {
    return this.eventsLog.getSequenceBounds();
  }

  /**
   * Queries persisted events with `seq_id > afterSeq` for REST `GET /api/events`.
   */
  listEventsAfter(afterSeq: number, options?: ListEventsAfterSeqOptions): EventsPageResponse {
    const validAfterSeq = NonNegativeSafeIntSchema.parse(afterSeq);
    const rawLimit = options?.limit ?? DEFAULT_EVENTS_PAGE_LIMIT;
    const validLimit = PositiveSafeIntSchema.parse(rawLimit);
    if (validLimit > MAX_EVENTS_PAGE_LIMIT) {
      throw new RangeError(
        `limit must be <= ${MAX_EVENTS_PAGE_LIMIT}, received ${String(validLimit)}.`,
      );
    }

    const events = this.eventsLog.listAfterSeq(validAfterSeq, {
      ...options,
      limit: validLimit,
    });
    const bounds = this.eventsLog.getSequenceBounds();
    const lastPageSeq = events.length > 0 ? events[events.length - 1]!.seq_id : 0;
    const latestSeqId = Math.max(bounds.highWaterSeqId, lastPageSeq);

    return { events, latestSeqId };
  }

  /**
   * Sanitizes payload (stripping `undefined` keys without mutating input), persists to `events_log`,
   * broadcasts to all `LIVE` subscribers, queues for `REPLAYING` subscribers, and notifies in-process listeners.
   */
  publish(input: PublishEventInput): EventEnvelope {
    if (this.closed) {
      throw new EventBusClosedError('Cannot publish event: EventBus is closed.');
    }
    if (this.isStoreOpen && !this.isStoreOpen()) {
      throw new Error('Cannot publish event: backing SQLite store is closed.');
    }

    const sanitizedPayload = sanitizeEventPayload(input.payload);
    const envelope = this.eventsLog.append({
      event_type: input.event_type,
      workspace_id: input.workspace_id,
      channel_id: input.channel_id,
      run_id: input.run_id,
      created_at: input.created_at,
      payload: sanitizedPayload,
    });

    const serializedFrame = this.serializeServerFrame({ type: 'event', event: envelope });

    for (const sub of Array.from(this.subscribers)) {
      if (sub.closed) {
        continue;
      }
      if (sub.mode === 'REPLAYING') {
        if (sub.pendingLiveQueue.length >= this.maxPendingQueueSize) {
          this.closeAndDetachSubscriber(
            sub,
            'slow_consumer_queue',
            this.slowConsumerCloseCode,
            'Slow consumer: replay queue exceeded',
          );
          continue;
        }
        sub.pendingLiveQueue.push(envelope);
      } else if (sub.mode === 'LIVE') {
        if (envelope.seq_id > sub.lastDeliveredSeqId) {
          const epochBefore = sub.replayEpoch;
          const sent = this.sendSerializedFrame(sub, serializedFrame);
          if (sent && !sub.closed && sub.mode === 'LIVE' && sub.replayEpoch === epochBefore) {
            sub.lastDeliveredSeqId = Math.max(sub.lastDeliveredSeqId, envelope.seq_id);
          }
        }
      }
    }

    for (const listener of Array.from(this.listeners)) {
      try {
        listener(envelope);
      } catch (err) {
        this.reportInternalError(err, 'listener');
      }
    }

    return envelope;
  }

  /**
   * Validates and publishes a `CanonicalAgentEvent` as `agent.<canonical_type>`, automatically
   * stripping any optional `undefined` properties before persistence.
   */
  publishCanonicalAgentEvent(
    event: CanonicalAgentEvent,
    options?: PublishCanonicalAgentEventOptions,
  ): EventEnvelope {
    const parsed = CanonicalAgentEventSchema.parse(event);
    return this.publish({
      event_type: toAgentBusEventType(parsed.type),
      run_id: parsed.runId,
      workspace_id: options?.workspace_id ?? null,
      channel_id: options?.channel_id ?? null,
      created_at: options?.created_at ?? parsed.timestamp,
      payload: parsed,
    });
  }

  /**
   * Registers an in-process listener invoked synchronously after each persisted `publish()`.
   * Returns an idempotent unsubscribe function.
   */
  addListener(listener: (event: EventEnvelope) => void): () => void {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      this.listeners.delete(listener);
    };
  }

  /**
   * Attaches an authenticated WebSocket transport to the bus.
   * Immediately sends `{ type: 'authenticated', latest_seq_id }` and then either runs
   * `REPLAYING -> LIVE` (if `options.afterSeq` is provided) or enters `LIVE` mode directly.
   */
  attachSubscriber(
    transport: BusSubscriberTransport,
    options: AttachSubscriberOptions = {},
  ): EventBusSubscriberSession {
    const requestedAfterSeq =
      options.afterSeq === undefined ? undefined : NonNegativeSafeIntSchema.parse(options.afterSeq);

    const id = `sub_${this.nextSubscriberSeq++}`;

    if (this.closed) {
      this.safeCloseTransport(transport, 1001, 'Server shutting down');
      this.invokeOnDetachOnce(options.onDetach, 'bus_closed');
      return this.createClosedSessionHandle(id);
    }

    if (this.isStoreOpen && !this.isStoreOpen()) {
      this.safeCloseTransport(transport, 1001, 'Event store closed');
      this.invokeOnDetachOnce(options.onDetach, 'store_closed');
      return this.createClosedSessionHandle(id);
    }

    if (transport.readyState !== WS_READY_STATE_OPEN) {
      this.invokeOnDetachOnce(options.onDetach, 'client_closed');
      return this.createClosedSessionHandle(id);
    }

    let bounds: EventSequenceBounds;
    try {
      bounds = this.eventsLog.getSequenceBounds();
    } catch {
      this.safeCloseTransport(transport, 1001, 'Event store closed');
      this.invokeOnDetachOnce(options.onDetach, 'store_closed');
      return this.createClosedSessionHandle(id);
    }

    const sub: InternalSubscriber = {
      id,
      transport,
      onDetach: options.onDetach,
      // Start in REPLAYING even while sending `authenticated` so synchronous re-entrant
      // publish() calls cannot interleave a live event ahead of `authenticated`.
      mode: 'REPLAYING',
      closed: false,
      detachNotified: false,
      replayEpoch: 0,
      lastDeliveredSeqId: 0,
      pendingLiveQueue: [],
      inFlightReplays: new Set<Promise<void>>(),
    };

    this.subscribers.add(sub);

    const authSent = this.sendServerFrame(sub, {
      type: 'authenticated',
      latest_seq_id: bounds.highWaterSeqId,
      ...(options.daemonInstanceId !== undefined
        ? { daemonInstanceId: options.daemonInstanceId }
        : {}),
    });
    if (!authSent || sub.closed || sub.replayEpoch !== 0) {
      return this.createSessionHandle(sub);
    }

    if (requestedAfterSeq !== undefined) {
      this.startReplayEpoch(sub, requestedAfterSeq, bounds);
    } else {
      sub.lastDeliveredSeqId = bounds.highWaterSeqId;
      while (sub.pendingLiveQueue.length > 0) {
        const batch = sub.pendingLiveQueue;
        sub.pendingLiveQueue = [];
        for (const event of batch) {
          if (sub.closed || this.closed || sub.replayEpoch !== 0) {
            return this.createSessionHandle(sub);
          }
          if (event.seq_id > sub.lastDeliveredSeqId) {
            if (!this.sendServerFrame(sub, { type: 'event', event })) {
              return this.createSessionHandle(sub);
            }
            if (sub.closed || this.closed || sub.replayEpoch !== 0) {
              return this.createSessionHandle(sub);
            }
            sub.lastDeliveredSeqId = event.seq_id;
          }
        }
      }
      if (!sub.closed && !this.closed && sub.replayEpoch === 0) {
        sub.mode = 'LIVE';
      }
    }

    return this.createSessionHandle(sub);
  }

  /**
   * Idempotently closes the bus, detaches and closes all subscribers, clears listeners and
   * watchdog timers for closed transports, and awaits settlement of all in-flight replay loops.
   */
  async close(options?: { readonly code?: number; readonly reason?: string }): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }

    this.closed = true;
    const code = options?.code ?? 1001;
    const reason = options?.reason ?? 'Server shutting down';

    this.closePromise = (async () => {
      for (const sub of Array.from(this.subscribers)) {
        this.closeAndDetachSubscriber(sub, 'bus_closed', code, reason);
      }
      this.listeners.clear();

      while (this.inFlightReplays.size > 0) {
        const snapshot = Array.from(this.inFlightReplays);
        await Promise.allSettled(snapshot);
      }

      for (const [timer, transport] of Array.from(this.pendingTerminateTimers.entries())) {
        if (transport.readyState === WS_READY_STATE_CLOSED) {
          clearTimeout(timer);
          this.pendingTerminateTimers.delete(timer);
        }
      }
    })();

    return this.closePromise;
  }

  private createClosedSessionHandle(id: string): EventBusSubscriberSession {
    return {
      id,
      get mode(): SubscriberMode {
        return 'CLOSED';
      },
      get closed(): boolean {
        return true;
      },
      get lastDeliveredSeqId(): number {
        return 0;
      },
      resubscribe(): void {
        // No-op on closed session.
      },
      handleClientFrame(): void {
        // No-op on closed session.
      },
      handleRawMessage(): void {
        // No-op on closed session.
      },
      async whenReplayIdle(): Promise<void> {
        return;
      },
      detach(): void {
        // No-op on closed session.
      },
    };
  }

  private createSessionHandle(sub: InternalSubscriber): EventBusSubscriberSession {
    return {
      id: sub.id,
      get mode(): SubscriberMode {
        return sub.mode;
      },
      get closed(): boolean {
        return sub.closed;
      },
      get lastDeliveredSeqId(): number {
        return sub.lastDeliveredSeqId;
      },
      resubscribe: (afterSeq: number): void => {
        const validAfterSeq = NonNegativeSafeIntSchema.parse(afterSeq);
        if (sub.closed || this.closed) {
          return;
        }
        this.startReplayEpoch(sub, validAfterSeq);
      },
      handleClientFrame: (frame: WsClientFrame): void => {
        this.handleSubscriberClientFrame(sub, frame);
      },
      handleRawMessage: (
        raw: string | Buffer | ArrayBuffer | Buffer[],
        isBinary = false,
      ): void => {
        this.handleSubscriberRawMessage(sub, raw, isBinary);
      },
      whenReplayIdle: async (): Promise<void> => {
        while (sub.inFlightReplays.size > 0) {
          const snapshot = Array.from(sub.inFlightReplays);
          await Promise.allSettled(snapshot);
        }
      },
      detach: (reason: SubscriberDetachReason = 'manual_detach'): void => {
        this.detachSubscriber(sub, reason);
      },
    };
  }

  private handleSubscriberRawMessage(
    sub: InternalSubscriber,
    raw: string | Buffer | ArrayBuffer | Buffer[],
    isBinary: boolean,
  ): void {
    if (sub.closed || this.closed) {
      return;
    }

    if (isBinary) {
      this.sendServerFrame(sub, {
        type: 'error',
        code: 'INVALID_FRAME',
        message: 'Binary WebSocket frames are not supported.',
      });
      return;
    }

    const byteLength = rawWsDataByteLength(raw);
    if (byteLength > this.maxClientFrameBytes) {
      this.sendServerFrame(sub, {
        type: 'error',
        code: 'FRAME_TOO_LARGE',
        message: 'Client frame exceeds maximum size.',
      });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawWsDataToUtf8(raw));
    } catch {
      this.sendServerFrame(sub, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'WebSocket frame must be valid JSON.',
      });
      return;
    }

    const result = WsClientFrameSchema.safeParse(parsedJson);
    if (!result.success) {
      this.sendServerFrame(sub, {
        type: 'error',
        code: 'INVALID_FRAME',
        message: 'Invalid WebSocket client frame.',
      });
      return;
    }

    this.handleSubscriberClientFrame(sub, result.data);
  }

  private handleSubscriberClientFrame(sub: InternalSubscriber, frame: WsClientFrame): void {
    if (sub.closed || this.closed) {
      return;
    }

    const parsed = WsClientFrameSchema.safeParse(frame);
    if (!parsed.success) {
      this.sendServerFrame(sub, {
        type: 'error',
        code: 'INVALID_FRAME',
        message: 'Invalid WebSocket client frame.',
      });
      return;
    }

    switch (parsed.data.type) {
      case 'ping':
        this.sendServerFrame(sub, { type: 'pong' });
        break;
      case 'subscribe':
        this.startReplayEpoch(sub, parsed.data.after_seq);
        break;
      case 'auth':
        // Never echo `parsed.data.token` in error responses.
        this.sendServerFrame(sub, {
          type: 'error',
          code: 'ALREADY_AUTHENTICATED',
          message: 'WebSocket session is already authenticated.',
        });
        break;
    }
  }

  private startReplayEpoch(
    sub: InternalSubscriber,
    requestedAfterSeq: number,
    precomputedBounds?: EventSequenceBounds,
  ): void {
    if (sub.closed || this.closed) {
      return;
    }

    sub.replayEpoch += 1;
    const myEpoch = sub.replayEpoch;
    sub.mode = 'REPLAYING';
    sub.pendingLiveQueue = [];

    let bounds: EventSequenceBounds;
    try {
      if (this.isStoreOpen && !this.isStoreOpen()) {
        this.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
        return;
      }
      bounds = precomputedBounds ?? this.eventsLog.getSequenceBounds();
    } catch {
      this.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
      return;
    }

    // Overflow-safe truncation detection guaranteeing all WsServerReplayTruncatedFrameSchema invariants.
    if (bounds.earliestSeqId !== null) {
      if (bounds.earliestSeqId - 1 > requestedAfterSeq) {
        const latestSeq = Math.max(bounds.latestSeqId ?? bounds.earliestSeqId, bounds.highWaterSeqId);
        const sent = this.sendServerFrame(sub, {
          type: 'replay_truncated',
          requested_after_seq: requestedAfterSeq,
          earliest_seq_id: bounds.earliestSeqId,
          latest_seq_id: latestSeq,
        });
        if (!sent || sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
          return;
        }
      }
    } else if (bounds.highWaterSeqId > 0 && requestedAfterSeq < bounds.highWaterSeqId) {
      const sent = this.sendServerFrame(sub, {
        type: 'replay_truncated',
        requested_after_seq: requestedAfterSeq,
        earliest_seq_id: bounds.highWaterSeqId,
        latest_seq_id: bounds.highWaterSeqId,
      });
      if (!sent || sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
        return;
      }
    }

    // Set `lastDeliveredSeqId` capped at `highWaterSeqId` so future cursors (`after_seq > latest`)
    // skip history via `dbCursor` without blackholing subsequent live events.
    sub.lastDeliveredSeqId = Math.min(requestedAfterSeq, bounds.highWaterSeqId);

    const replayPromise = this.runReplayLoop(sub, myEpoch, requestedAfterSeq);
    sub.inFlightReplays.add(replayPromise);
    this.inFlightReplays.add(replayPromise);
    void replayPromise.finally(() => {
      sub.inFlightReplays.delete(replayPromise);
      this.inFlightReplays.delete(replayPromise);
    });
  }

  private async runReplayLoop(
    sub: InternalSubscriber,
    myEpoch: number,
    initialCursor: number,
  ): Promise<void> {
    let dbCursor = initialCursor;

    try {
      while (true) {
        if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
          return;
        }

        let page: EventEnvelope[];
        try {
          if (this.isStoreOpen && !this.isStoreOpen()) {
            this.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
            return;
          }
          page = this.eventsLog.listAfterSeq(dbCursor, { limit: this.replayPageSize });
        } catch {
          this.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
          return;
        }

        for (const event of page) {
          if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
            return;
          }
          dbCursor = event.seq_id;
          if (event.seq_id > sub.lastDeliveredSeqId) {
            if (!this.sendServerFrame(sub, { type: 'event', event })) {
              return;
            }
            if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
              return;
            }
            sub.lastDeliveredSeqId = event.seq_id;
          }
        }

        if (page.length < this.replayPageSize) {
          break;
        }

        await this.yieldPage();
      }

      if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
        return;
      }

      // Synchronous pendingLiveQueue drain + atomic switch to LIVE (zero awaits!).
      while (sub.pendingLiveQueue.length > 0) {
        const batch = sub.pendingLiveQueue;
        sub.pendingLiveQueue = [];
        for (const event of batch) {
          if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
            return;
          }
          if (event.seq_id > sub.lastDeliveredSeqId) {
            if (!this.sendServerFrame(sub, { type: 'event', event })) {
              return;
            }
            if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
              return;
            }
            sub.lastDeliveredSeqId = event.seq_id;
          }
        }
      }

      let endHighWater: number;
      try {
        if (this.isStoreOpen && !this.isStoreOpen()) {
          this.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
          return;
        }
        endHighWater = this.eventsLog.getSequenceBounds().highWaterSeqId;
      } catch {
        this.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
        return;
      }

      const throughSeqId = Math.max(sub.lastDeliveredSeqId, endHighWater);
      sub.lastDeliveredSeqId = throughSeqId;

      if (
        !this.sendServerFrame(sub, {
          type: 'replay_complete',
          through_seq_id: throughSeqId,
        })
      ) {
        return;
      }

      if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
        return;
      }

      // Synchronously drain any live events published re-entrantly while sending `replay_complete`
      // (or while sending any drained events) BEFORE switching `sub.mode` to `'LIVE'`.
      while (sub.pendingLiveQueue.length > 0) {
        const batch = sub.pendingLiveQueue;
        sub.pendingLiveQueue = [];
        for (const event of batch) {
          if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
            return;
          }
          if (event.seq_id > sub.lastDeliveredSeqId) {
            if (!this.sendServerFrame(sub, { type: 'event', event })) {
              return;
            }
            if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
              return;
            }
            sub.lastDeliveredSeqId = event.seq_id;
          }
        }
      }

      if (sub.closed || this.closed || sub.replayEpoch !== myEpoch) {
        return;
      }

      sub.mode = 'LIVE';
    } catch (err) {
      this.reportInternalError(err, 'replay_loop');
      if (!sub.closed) {
        this.closeAndDetachSubscriber(sub, 'send_error', 1011, 'Replay failed');
      }
    }
  }

  private serializeServerFrame(frame: WsServerFrame): string {
    const validated = this.validateOutboundFrames ? WsServerFrameSchema.parse(frame) : frame;
    return JSON.stringify(validated);
  }

  private sendServerFrame(sub: InternalSubscriber, frame: WsServerFrame): boolean {
    if (sub.closed || this.closed) {
      return false;
    }
    const serialized = this.serializeServerFrame(frame);
    return this.sendSerializedFrame(sub, serialized);
  }

  private sendSerializedFrame(sub: InternalSubscriber, serialized: string): boolean {
    if (sub.closed || this.closed) {
      return false;
    }
    if (sub.transport.readyState !== WS_READY_STATE_OPEN) {
      this.detachSubscriber(sub, 'client_closed');
      return false;
    }

    const frameBytes = Buffer.byteLength(serialized, 'utf8');
    const currentBuffered = sub.transport.bufferedAmount;
    if (
      currentBuffered > this.maxBufferedBytes ||
      (currentBuffered > 0 && currentBuffered + frameBytes > this.maxBufferedBytes)
    ) {
      this.closeAndDetachSubscriber(
        sub,
        'slow_consumer_buffer',
        this.slowConsumerCloseCode,
        'Slow consumer: outbound buffer exceeded',
      );
      return false;
    }

    try {
      sub.transport.send(serialized, (err?: Error | null) => {
        if (err != null && !sub.closed) {
          this.closeAndDetachSubscriber(sub, 'send_error', 1011, 'Transport send failed');
        }
      });
    } catch {
      this.closeAndDetachSubscriber(sub, 'send_error', 1011, 'Transport send failed');
      return false;
    }

    if (!sub.closed && sub.transport.bufferedAmount > this.maxBufferedBytes) {
      this.closeAndDetachSubscriber(
        sub,
        'slow_consumer_buffer',
        this.slowConsumerCloseCode,
        'Slow consumer: outbound buffer exceeded',
      );
      return false;
    }

    return !sub.closed;
  }

  private detachSubscriber(sub: InternalSubscriber, reason: SubscriberDetachReason): void {
    if (sub.closed) {
      return;
    }
    sub.closed = true;
    sub.mode = 'CLOSED';
    sub.replayEpoch += 1;
    sub.pendingLiveQueue = [];
    this.subscribers.delete(sub);
    if (!sub.detachNotified) {
      sub.detachNotified = true;
      this.invokeOnDetachOnce(sub.onDetach, reason);
    }
  }

  private closeAndDetachSubscriber(
    sub: InternalSubscriber,
    reason: SubscriberDetachReason,
    code: number,
    closeReason: string,
  ): void {
    this.detachSubscriber(sub, reason);
    this.safeCloseTransport(sub.transport, code, closeReason);
  }

  private safeCloseTransport(
    transport: BusSubscriberTransport,
    code: number,
    reason: string,
  ): void {
    try {
      if (transport.readyState === WS_READY_STATE_OPEN) {
        transport.close(code, reason);
      }
    } catch {
      // Ignore close errors on broken sockets.
    }

    if (
      typeof transport.terminate === 'function' &&
      transport.readyState !== WS_READY_STATE_CLOSED
    ) {
      const timer = setTimeout(() => {
        this.pendingTerminateTimers.delete(timer);
        if (transport.readyState !== WS_READY_STATE_CLOSED) {
          try {
            transport.terminate?.();
          } catch {
            // Ignore terminate errors.
          }
        }
      }, this.closeGraceMs);
      timer.unref?.();
      this.pendingTerminateTimers.set(timer, transport);
    }
  }

  private invokeOnDetachOnce(
    onDetach: ((reason: SubscriberDetachReason) => void) | undefined,
    reason: SubscriberDetachReason,
  ): void {
    if (!onDetach) {
      return;
    }
    try {
      onDetach(reason);
    } catch (err) {
      this.reportInternalError(err, 'onDetach');
    }
  }

  private reportInternalError(error: unknown, context: string): void {
    if (!this.onInternalError) {
      return;
    }
    try {
      this.onInternalError(error, context);
    } catch {
      // Never propagate internal error hook failures.
    }
  }
}
