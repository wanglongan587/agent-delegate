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
  type WsServerFrame,
  WsServerFrameSchema,
} from '@agent-delegate/contracts';
import type {
  EventSequenceBoundsPort as EventSequenceBounds,
  EventsLogRepositoryPort as EventsLogRepository,
  ListEventsAfterSeqOptionsPort as ListEventsAfterSeqOptions,
} from '../../ports/repositories.js';
import { DEFAULT_WS_MAX_CLIENT_FRAME_BYTES } from '../../security/ws-auth.js';
import {
  createClosedSessionHandle,
  createSessionHandle,
  type EventBusReplayHost,
  type InternalSubscriber,
  startSubscriberReplayEpoch,
} from './event-bus-replay.js';
import {
  type AttachSubscriberOptions,
  type BusSubscriberTransport,
  EventBusClosedError,
  type EventBusOptions,
  type EventBusSubscriberSession,
  type PublishCanonicalAgentEventOptions,
  type PublishEventInput,
  type SubscriberDetachReason,
} from './event-bus-types.js';
import { sanitizeEventPayload } from './payload-sanitizer.js';

export const DEFAULT_REPLAY_PAGE_SIZE = 200;
export const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_PENDING_QUEUE_SIZE = 2048;
export const DEFAULT_SLOW_CONSUMER_CLOSE_CODE = 1013;
export const DEFAULT_CLOSE_GRACE_MS = 250;
export const WS_READY_STATE_OPEN = 1;
export const WS_READY_STATE_CLOSED = 3;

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
    throw new RangeError(
      `${name} must be a safe integer in [${min}, ${max}], received ${String(value)}.`,
    );
  }
  return value;
}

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
  private readonly replayHost: EventBusReplayHost;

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

    this.replayHost = {
      eventsLog: this.eventsLog,
      isStoreOpen: this.isStoreOpen,
      replayPageSize: this.replayPageSize,
      maxClientFrameBytes: this.maxClientFrameBytes,
      yieldPage: this.yieldPage,
      inFlightReplays: this.inFlightReplays,
      isBusClosed: () => this.closed,
      sendServerFrame: (sub, frame) => this.sendServerFrame(sub, frame),
      detachSubscriber: (sub, reason) => this.detachSubscriber(sub, reason),
      closeAndDetachSubscriber: (sub, reason, code, closeReason) =>
        this.closeAndDetachSubscriber(sub, reason, code, closeReason),
      reportInternalError: (error, context) => this.reportInternalError(error, context),
    };
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  getLatestSeqId(): number {
    return this.eventsLog.getSequenceBounds().highWaterSeqId;
  }

  getSequenceBounds(): EventSequenceBounds {
    return this.eventsLog.getSequenceBounds();
  }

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
      return createClosedSessionHandle(id);
    }

    if (this.isStoreOpen && !this.isStoreOpen()) {
      this.safeCloseTransport(transport, 1001, 'Event store closed');
      this.invokeOnDetachOnce(options.onDetach, 'store_closed');
      return createClosedSessionHandle(id);
    }

    if (transport.readyState !== WS_READY_STATE_OPEN) {
      this.invokeOnDetachOnce(options.onDetach, 'client_closed');
      return createClosedSessionHandle(id);
    }

    let bounds: EventSequenceBounds;
    try {
      bounds = this.eventsLog.getSequenceBounds();
    } catch {
      this.safeCloseTransport(transport, 1001, 'Event store closed');
      this.invokeOnDetachOnce(options.onDetach, 'store_closed');
      return createClosedSessionHandle(id);
    }

    const sub: InternalSubscriber = {
      id,
      transport,
      onDetach: options.onDetach,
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
      return createSessionHandle(this.replayHost, sub);
    }

    if (requestedAfterSeq !== undefined) {
      startSubscriberReplayEpoch(this.replayHost, sub, requestedAfterSeq, bounds);
    } else {
      sub.lastDeliveredSeqId = bounds.highWaterSeqId;
      while (sub.pendingLiveQueue.length > 0) {
        const batch = sub.pendingLiveQueue;
        sub.pendingLiveQueue = [];
        for (const event of batch) {
          if (sub.closed || this.closed || sub.replayEpoch !== 0) {
            return createSessionHandle(this.replayHost, sub);
          }
          if (event.seq_id > sub.lastDeliveredSeqId) {
            if (!this.sendServerFrame(sub, { type: 'event', event })) {
              return createSessionHandle(this.replayHost, sub);
            }
            if (sub.closed || this.closed || sub.replayEpoch !== 0) {
              return createSessionHandle(this.replayHost, sub);
            }
            sub.lastDeliveredSeqId = event.seq_id;
          }
        }
      }
      if (!sub.closed && !this.closed && sub.replayEpoch === 0) {
        sub.mode = 'LIVE';
      }
    }

    return createSessionHandle(this.replayHost, sub);
  }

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
