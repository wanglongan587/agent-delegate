import type { WsClientFrame } from '@agent-delegate/contracts';
import type { EventsLogRepositoryPort as EventsLogRepository } from '../../ports/repositories.js';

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
  readonly isStoreOpen?: () => boolean;
  readonly replayPageSize?: number;
  readonly maxBufferedBytes?: number;
  readonly maxPendingQueueSize?: number;
  readonly maxClientFrameBytes?: number;
  readonly slowConsumerCloseCode?: number;
  readonly closeGraceMs?: number;
  readonly yieldPage?: () => Promise<void>;
  readonly validateOutboundFrames?: boolean;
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
  readonly afterSeq?: number;
  readonly daemonInstanceId?: string;
  readonly onDetach?: (reason: SubscriberDetachReason) => void;
}

export interface EventBusSubscriberSession {
  readonly id: string;
  readonly mode: SubscriberMode;
  readonly closed: boolean;
  readonly lastDeliveredSeqId: number;
  resubscribe(afterSeq: number): void;
  handleClientFrame(frame: WsClientFrame): void;
  handleRawMessage(raw: string | Buffer | ArrayBuffer | Buffer[], isBinary?: boolean): void;
  whenReplayIdle(): Promise<void>;
  detach(reason?: SubscriberDetachReason): void;
}
