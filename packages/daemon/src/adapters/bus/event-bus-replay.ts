import {
  type EventEnvelope,
  NonNegativeSafeIntSchema,
  type WsClientFrame,
  WsClientFrameSchema,
  type WsServerFrame,
} from '@agent-delegate/contracts';
import type {
  EventSequenceBoundsPort as EventSequenceBounds,
  EventsLogRepositoryPort as EventsLogRepository,
} from '../../ports/repositories.js';
import { rawWsDataByteLength, rawWsDataToUtf8 } from '../../security/ws-auth.js';
import type {
  BusSubscriberTransport,
  EventBusSubscriberSession,
  SubscriberDetachReason,
  SubscriberMode,
} from './event-bus-types.js';

export interface InternalSubscriber {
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

export interface EventBusReplayHost {
  readonly eventsLog: EventsLogRepository;
  readonly isStoreOpen?: () => boolean;
  readonly replayPageSize: number;
  readonly maxClientFrameBytes: number;
  readonly yieldPage: () => Promise<void>;
  readonly inFlightReplays: Set<Promise<void>>;
  readonly isBusClosed: () => boolean;
  readonly sendServerFrame: (sub: InternalSubscriber, frame: WsServerFrame) => boolean;
  readonly detachSubscriber: (sub: InternalSubscriber, reason: SubscriberDetachReason) => void;
  readonly closeAndDetachSubscriber: (
    sub: InternalSubscriber,
    reason: SubscriberDetachReason,
    code: number,
    closeReason: string,
  ) => void;
  readonly reportInternalError: (error: unknown, context: string) => void;
}

export function createClosedSessionHandle(id: string): EventBusSubscriberSession {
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

export function createSessionHandle(
  host: EventBusReplayHost,
  sub: InternalSubscriber,
): EventBusSubscriberSession {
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
      if (sub.closed || host.isBusClosed()) {
        return;
      }
      startSubscriberReplayEpoch(host, sub, validAfterSeq);
    },
    handleClientFrame: (frame: WsClientFrame): void => {
      handleSubscriberClientFrame(host, sub, frame);
    },
    handleRawMessage: (raw: string | Buffer | ArrayBuffer | Buffer[], isBinary = false): void => {
      handleSubscriberRawMessage(host, sub, raw, isBinary);
    },
    whenReplayIdle: async (): Promise<void> => {
      while (sub.inFlightReplays.size > 0) {
        const snapshot = Array.from(sub.inFlightReplays);
        await Promise.allSettled(snapshot);
      }
    },
    detach: (reason: SubscriberDetachReason = 'manual_detach'): void => {
      host.detachSubscriber(sub, reason);
    },
  };
}

function handleSubscriberRawMessage(
  host: EventBusReplayHost,
  sub: InternalSubscriber,
  raw: string | Buffer | ArrayBuffer | Buffer[],
  isBinary: boolean,
): void {
  if (sub.closed || host.isBusClosed()) {
    return;
  }

  if (isBinary) {
    host.sendServerFrame(sub, {
      type: 'error',
      code: 'INVALID_FRAME',
      message: 'Binary WebSocket frames are not supported.',
    });
    return;
  }

  const byteLength = rawWsDataByteLength(raw);
  if (byteLength > host.maxClientFrameBytes) {
    host.sendServerFrame(sub, {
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
    host.sendServerFrame(sub, {
      type: 'error',
      code: 'INVALID_JSON',
      message: 'WebSocket frame must be valid JSON.',
    });
    return;
  }

  const result = WsClientFrameSchema.safeParse(parsedJson);
  if (!result.success) {
    host.sendServerFrame(sub, {
      type: 'error',
      code: 'INVALID_FRAME',
      message: 'Invalid WebSocket client frame.',
    });
    return;
  }

  handleSubscriberClientFrame(host, sub, result.data);
}

function handleSubscriberClientFrame(
  host: EventBusReplayHost,
  sub: InternalSubscriber,
  frame: WsClientFrame,
): void {
  if (sub.closed || host.isBusClosed()) {
    return;
  }

  const parsed = WsClientFrameSchema.safeParse(frame);
  if (!parsed.success) {
    host.sendServerFrame(sub, {
      type: 'error',
      code: 'INVALID_FRAME',
      message: 'Invalid WebSocket client frame.',
    });
    return;
  }

  switch (parsed.data.type) {
    case 'ping':
      host.sendServerFrame(sub, { type: 'pong' });
      break;
    case 'subscribe':
      startSubscriberReplayEpoch(host, sub, parsed.data.after_seq);
      break;
    case 'auth':
      host.sendServerFrame(sub, {
        type: 'error',
        code: 'ALREADY_AUTHENTICATED',
        message: 'WebSocket session is already authenticated.',
      });
      break;
  }
}

export function startSubscriberReplayEpoch(
  host: EventBusReplayHost,
  sub: InternalSubscriber,
  requestedAfterSeq: number,
  precomputedBounds?: EventSequenceBounds,
): void {
  if (sub.closed || host.isBusClosed()) {
    return;
  }

  sub.replayEpoch += 1;
  const myEpoch = sub.replayEpoch;
  sub.mode = 'REPLAYING';
  sub.pendingLiveQueue = [];

  let bounds: EventSequenceBounds;
  try {
    if (host.isStoreOpen && !host.isStoreOpen()) {
      host.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
      return;
    }
    bounds = precomputedBounds ?? host.eventsLog.getSequenceBounds();
  } catch {
    host.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
    return;
  }

  if (bounds.earliestSeqId !== null) {
    if (bounds.earliestSeqId - 1 > requestedAfterSeq) {
      const latestSeq = Math.max(bounds.latestSeqId ?? bounds.earliestSeqId, bounds.highWaterSeqId);
      const sent = host.sendServerFrame(sub, {
        type: 'replay_truncated',
        requested_after_seq: requestedAfterSeq,
        earliest_seq_id: bounds.earliestSeqId,
        latest_seq_id: latestSeq,
      });
      if (!sent || sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
        return;
      }
    }
  } else if (bounds.highWaterSeqId > 0 && requestedAfterSeq < bounds.highWaterSeqId) {
    const sent = host.sendServerFrame(sub, {
      type: 'replay_truncated',
      requested_after_seq: requestedAfterSeq,
      earliest_seq_id: bounds.highWaterSeqId,
      latest_seq_id: bounds.highWaterSeqId,
    });
    if (!sent || sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
      return;
    }
  }

  sub.lastDeliveredSeqId = Math.min(requestedAfterSeq, bounds.highWaterSeqId);

  const replayPromise = runSubscriberReplayLoop(host, sub, myEpoch, requestedAfterSeq);
  sub.inFlightReplays.add(replayPromise);
  host.inFlightReplays.add(replayPromise);
  void replayPromise.finally(() => {
    sub.inFlightReplays.delete(replayPromise);
    host.inFlightReplays.delete(replayPromise);
  });
}

async function runSubscriberReplayLoop(
  host: EventBusReplayHost,
  sub: InternalSubscriber,
  myEpoch: number,
  initialCursor: number,
): Promise<void> {
  let dbCursor = initialCursor;

  try {
    while (true) {
      if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
        return;
      }

      let page: EventEnvelope[];
      try {
        if (host.isStoreOpen && !host.isStoreOpen()) {
          host.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
          return;
        }
        page = host.eventsLog.listAfterSeq(dbCursor, { limit: host.replayPageSize });
      } catch {
        host.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
        return;
      }

      for (const event of page) {
        if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
          return;
        }
        dbCursor = event.seq_id;
        if (event.seq_id > sub.lastDeliveredSeqId) {
          if (!host.sendServerFrame(sub, { type: 'event', event })) {
            return;
          }
          if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
            return;
          }
          sub.lastDeliveredSeqId = event.seq_id;
        }
      }

      if (page.length < host.replayPageSize) {
        break;
      }

      await host.yieldPage();
    }

    if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
      return;
    }

    while (sub.pendingLiveQueue.length > 0) {
      const batch = sub.pendingLiveQueue;
      sub.pendingLiveQueue = [];
      for (const event of batch) {
        if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
          return;
        }
        if (event.seq_id > sub.lastDeliveredSeqId) {
          if (!host.sendServerFrame(sub, { type: 'event', event })) {
            return;
          }
          if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
            return;
          }
          sub.lastDeliveredSeqId = event.seq_id;
        }
      }
    }

    let endHighWater: number;
    try {
      if (host.isStoreOpen && !host.isStoreOpen()) {
        host.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
        return;
      }
      endHighWater = host.eventsLog.getSequenceBounds().highWaterSeqId;
    } catch {
      host.closeAndDetachSubscriber(sub, 'store_closed', 1001, 'Event store closed');
      return;
    }

    const throughSeqId = Math.max(sub.lastDeliveredSeqId, endHighWater);
    sub.lastDeliveredSeqId = throughSeqId;

    if (
      !host.sendServerFrame(sub, {
        type: 'replay_complete',
        through_seq_id: throughSeqId,
      })
    ) {
      return;
    }

    if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
      return;
    }

    while (sub.pendingLiveQueue.length > 0) {
      const batch = sub.pendingLiveQueue;
      sub.pendingLiveQueue = [];
      for (const event of batch) {
        if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
          return;
        }
        if (event.seq_id > sub.lastDeliveredSeqId) {
          if (!host.sendServerFrame(sub, { type: 'event', event })) {
            return;
          }
          if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
            return;
          }
          sub.lastDeliveredSeqId = event.seq_id;
        }
      }
    }

    if (sub.closed || host.isBusClosed() || sub.replayEpoch !== myEpoch) {
      return;
    }

    sub.mode = 'LIVE';
  } catch (err) {
    host.reportInternalError(err, 'replay_loop');
    if (!sub.closed) {
      host.closeAndDetachSubscriber(sub, 'send_error', 1011, 'Replay failed');
    }
  }
}
