import type { EventEnvelope, EventsPageResponse, WsServerFrame } from '@agent-delegate/contracts';
import {
  applyWsServerFrame,
  buildWsAuthFrame,
  buildWsSubscribeFrame,
  createInitialCursorStreamState,
  type CursorStreamState,
  parseWsServerFrame,
} from '../../../index.js';

export type WsConnectionStatus =
  'DISCONNECTED' | 'CONNECTING' | 'REPLAYING' | 'LIVE' | 'AUTH_ERROR';

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

type WebSocketFactory = (url: string) => WebSocketLike;

interface TimerScheduler {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ReplayTruncatedContext {
  readonly reason: 'replay_truncated' | 'sequence_gap';
  readonly previousAfter: number;
  readonly earliestSeqId?: number;
  readonly latestSeqId: number;
}

interface DaemonWsClientOptions {
  readonly wsUrl?: string;
  readonly fetchEvents: (afterSeq: number, limit: number) => Promise<EventsPageResponse>;
  readonly onEvent: (event: EventEnvelope) => void;
  readonly onStatusChange?: (status: WsConnectionStatus, latestSeqId: number) => void;
  readonly onReplayTruncated?: (context: ReplayTruncatedContext) => void;
  readonly onUnauthorized?: (reason: string) => void;
  readonly onError?: (error: Error) => void;
  readonly webSocketFactory?: WebSocketFactory;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly catchupPageSize?: number;
  readonly timerScheduler?: TimerScheduler;
}

const WS_OPEN_STATE = 1;
const WS_CLOSE_POLICY_VIOLATION = 1008;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_CATCHUP_PAGE_SIZE = 500;
const MAX_CLIENT_RETAINED_EVENTS = 128;

function appendBoundedEvent(
  events: readonly EventEnvelope[],
  event: EventEnvelope,
): readonly EventEnvelope[] {
  if (events.length < MAX_CLIENT_RETAINED_EVENTS) {
    return [...events, event];
  }
  return [...events.slice(events.length - MAX_CLIENT_RETAINED_EVENTS + 1), event];
}

const UNBOUND_DEFAULT_WS_URL = 'ws://127.0.0.1:0/ws';

function resolveDefaultWsUrl(): string {
  if (typeof globalThis.location === 'undefined') {
    return UNBOUND_DEFAULT_WS_URL;
  }
  const proto = globalThis.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${globalThis.location.host}/ws`;
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  const native = new globalThis.WebSocket(url);
  const wrapper: WebSocketLike = {
    get readyState() {
      return native.readyState;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      native.send(data);
    },
    close(code?: number, reason?: string) {
      native.close(code, reason);
    },
  };
  native.addEventListener('open', (ev) => wrapper.onopen?.(ev));
  native.addEventListener('message', (ev) => wrapper.onmessage?.({ data: ev.data }));
  native.addEventListener('error', (ev) => wrapper.onerror?.(ev));
  native.addEventListener('close', (ev) => wrapper.onclose?.({ code: ev.code, reason: ev.reason }));
  return wrapper;
}

export class DaemonWsClient {
  private wsUrl: string;
  private readonly fetchEvents: (afterSeq: number, limit: number) => Promise<EventsPageResponse>;
  private readonly onEvent: (event: EventEnvelope) => void;
  private readonly onStatusChange:
    ((status: WsConnectionStatus, latestSeqId: number) => void) | undefined;
  private readonly onReplayTruncated: ((context: ReplayTruncatedContext) => void) | undefined;
  private readonly onUnauthorized: ((reason: string) => void) | undefined;
  private readonly onError: ((error: Error) => void) | undefined;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly catchupPageSize: number;
  private readonly timerScheduler: TimerScheduler;

  private streamState: CursorStreamState = createInitialCursorStreamState(0);
  private status: WsConnectionStatus = 'DISCONNECTED';
  private token: string | null = null;
  private socket: WebSocketLike | null = null;
  private reconnectTimer: unknown = null;
  private reconnectAttempt = 0;
  private manuallyClosed = true;
  private catchupPromise: Promise<void> | null = null;
  private connectionGeneration = 0;

  constructor(options: DaemonWsClientOptions) {
    this.wsUrl = options.wsUrl ?? resolveDefaultWsUrl();
    this.fetchEvents = options.fetchEvents;
    this.onEvent = options.onEvent;
    this.onStatusChange = options.onStatusChange;
    this.onReplayTruncated = options.onReplayTruncated;
    this.onUnauthorized = options.onUnauthorized;
    this.onError = options.onError;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.catchupPageSize = options.catchupPageSize ?? DEFAULT_CATCHUP_PAGE_SIZE;
    this.timerScheduler = options.timerScheduler ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => {
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    };
  }

  getWsUrl(): string {
    return this.wsUrl;
  }

  setWsUrl(wsUrl: string): void {
    const normalized = wsUrl.trim();
    if (normalized.length === 0 || normalized === this.wsUrl) {
      return;
    }
    this.wsUrl = normalized;
    if (!this.manuallyClosed || this.socket !== null) {
      this.connectionGeneration += 1;
      this.catchupPromise = null;
      this.clearReconnectTimer();
      this.closeActiveSocket();
      this.setStatus('DISCONNECTED');
    }
  }

  getStatus(): WsConnectionStatus {
    return this.status;
  }

  getLatestSeqId(): number {
    return this.streamState.latestSeqId;
  }

  getStreamState(): CursorStreamState {
    return this.streamState;
  }

  connect(token: string, afterSeq?: number): void {
    const trimmed = token.trim();
    if (trimmed.length === 0) {
      throw new Error('Cannot connect WebSocket without a non-empty token.');
    }
    this.clearReconnectTimer();
    this.closeActiveSocket();
    this.token = trimmed;
    this.manuallyClosed = false;
    this.reconnectAttempt = 0;
    const cursor = afterSeq ?? this.streamState.latestSeqId;
    this.streamState = createInitialCursorStreamState(cursor);
    this.openSocket();
  }

  close(): void {
    this.manuallyClosed = true;
    this.connectionGeneration += 1;
    this.catchupPromise = null;
    this.clearReconnectTimer();
    this.closeActiveSocket();
    this.setStatus('DISCONNECTED');
  }

  dispose(): void {
    this.close();
    this.token = null;
  }

  private setStatus(next: WsConnectionStatus): void {
    if (this.status === next && next !== 'LIVE') {
      return;
    }
    this.status = next;
    this.onStatusChange?.(next, this.streamState.latestSeqId);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.timerScheduler.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeActiveSocket(): void {
    const current = this.socket;
    this.socket = null;
    if (current !== null) {
      current.onopen = null;
      current.onmessage = null;
      current.onerror = null;
      current.onclose = null;
      try {
        current.close(1000, 'Client closed');
      } catch {
        // Socket may already be closing or closed.
      }
    }
  }

  private openSocket(): void {
    if (this.manuallyClosed || this.token === null) {
      return;
    }
    if (
      this.webSocketFactory === defaultWebSocketFactory &&
      this.wsUrl === UNBOUND_DEFAULT_WS_URL
    ) {
      const refreshed = resolveDefaultWsUrl();
      if (refreshed === UNBOUND_DEFAULT_WS_URL) {
        this.setStatus('DISCONNECTED');
        return;
      }
      this.wsUrl = refreshed;
    }
    const generation = ++this.connectionGeneration;
    this.catchupPromise = null;
    this.streamState = createInitialCursorStreamState(this.streamState.latestSeqId);
    this.setStatus('CONNECTING');

    let ws: WebSocketLike;
    try {
      ws = this.webSocketFactory(this.wsUrl);
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
      this.scheduleReconnect(generation);
      return;
    }

    this.socket = ws;

    ws.onopen = () => {
      if (generation !== this.connectionGeneration || this.manuallyClosed || this.token === null) {
        return;
      }
      try {
        const authFrame = buildWsAuthFrame(this.token, this.streamState.latestSeqId);
        ws.send(JSON.stringify(authFrame));
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    };

    ws.onmessage = (msgEvent) => {
      if (generation !== this.connectionGeneration || this.manuallyClosed) {
        return;
      }
      if (typeof msgEvent.data !== 'string') {
        return;
      }
      let frame: WsServerFrame;
      try {
        frame = parseWsServerFrame(msgEvent.data);
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.handleServerFrame(frame, generation);
    };

    ws.onerror = () => {
      if (generation !== this.connectionGeneration || this.manuallyClosed) {
        return;
      }
      this.onError?.(new Error('WebSocket transport error.'));
    };

    ws.onclose = (closeEvent) => {
      if (generation !== this.connectionGeneration) {
        return;
      }
      this.socket = null;
      if (this.manuallyClosed) {
        this.setStatus('DISCONNECTED');
        return;
      }
      if (closeEvent.code === WS_CLOSE_POLICY_VIOLATION) {
        this.manuallyClosed = true;
        this.setStatus('AUTH_ERROR');
        this.onUnauthorized?.(closeEvent.reason ?? 'WebSocket authentication rejected.');
        return;
      }
      this.setStatus('DISCONNECTED');
      this.scheduleReconnect(generation);
    };
  }

  private handleServerFrame(frame: WsServerFrame, generation: number): void {
    const prevSeqId = this.streamState.latestSeqId;
    if (frame.type === 'event') {
      if (frame.event.seq_id <= prevSeqId) {
        return;
      }
      this.streamState = {
        ...this.streamState,
        latestSeqId: frame.event.seq_id,
        serverLatestSeqId: Math.max(this.streamState.serverLatestSeqId, frame.event.seq_id),
        receivedEvents: appendBoundedEvent(this.streamState.receivedEvents, frame.event),
      };
      this.onEvent(frame.event);
      this.onStatusChange?.(this.status, this.streamState.latestSeqId);
      return;
    }

    this.streamState = applyWsServerFrame(this.streamState, frame);

    switch (frame.type) {
      case 'authenticated':
        this.reconnectAttempt = 0;
        this.setStatus('REPLAYING');
        break;
      case 'replay_complete':
        this.setStatus('LIVE');
        break;
      case 'replay_truncated':
        this.setStatus('REPLAYING');
        this.onReplayTruncated?.({
          reason: 'replay_truncated',
          previousAfter: prevSeqId,
          earliestSeqId: frame.earliest_seq_id,
          latestSeqId: frame.latest_seq_id,
        });
        void this.runTruncatedCatchup(generation, prevSeqId);
        break;
      case 'error':
        this.onError?.(new Error(`${frame.code}: ${frame.message}`));
        break;
      case 'pong':
        break;
    }
  }

  private async runTruncatedCatchup(
    generation: number,
    notifiedAfterSeq: number | null = null,
  ): Promise<void> {
    if (this.catchupPromise !== null) {
      return this.catchupPromise;
    }
    let currentPromise: Promise<void> | null = null;
    currentPromise = (async () => {
      try {
        while (generation === this.connectionGeneration && !this.manuallyClosed) {
          const previousAfter = this.streamState.latestSeqId;
          const page = await this.fetchEvents(previousAfter, this.catchupPageSize);
          if (generation !== this.connectionGeneration || this.manuallyClosed) {
            return;
          }
          const ordered = [...page.events].sort((a, b) => a.seq_id - b.seq_id);
          const firstEvent = ordered[0];
          const hasSequenceGap =
            (firstEvent !== undefined && firstEvent.seq_id > previousAfter + 1) ||
            (ordered.length === 0 && page.latestSeqId > previousAfter);
          if (hasSequenceGap && notifiedAfterSeq !== previousAfter) {
            notifiedAfterSeq = previousAfter;
            this.onReplayTruncated?.({
              reason: 'sequence_gap',
              previousAfter,
              ...(firstEvent !== undefined ? { earliestSeqId: firstEvent.seq_id } : {}),
              latestSeqId: page.latestSeqId,
            });
          }
          for (const ev of ordered) {
            if (ev.seq_id > this.streamState.latestSeqId) {
              this.streamState = {
                ...this.streamState,
                latestSeqId: ev.seq_id,
                serverLatestSeqId: Math.max(
                  this.streamState.serverLatestSeqId,
                  ev.seq_id,
                  page.latestSeqId,
                ),
                receivedEvents: appendBoundedEvent(this.streamState.receivedEvents, ev),
              };
              this.onEvent(ev);
            }
          }
          const latestAfter = this.streamState.latestSeqId;
          const zeroCursorProgress = latestAfter <= previousAfter;
          const reachedTip =
            ordered.length < this.catchupPageSize ||
            latestAfter >= page.latestSeqId ||
            zeroCursorProgress;
          if (reachedTip) {
            this.streamState = {
              ...this.streamState,
              serverLatestSeqId: Math.max(this.streamState.serverLatestSeqId, page.latestSeqId),
              replayTruncated: false,
            };
            break;
          }
        }
        if (
          generation === this.connectionGeneration &&
          !this.manuallyClosed &&
          this.socket !== null &&
          this.socket.readyState === WS_OPEN_STATE
        ) {
          const subscribeFrame = buildWsSubscribeFrame(this.streamState.latestSeqId);
          this.socket.send(JSON.stringify(subscribeFrame));
        }
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      } finally {
        if (currentPromise !== null && this.catchupPromise === currentPromise) {
          this.catchupPromise = null;
        }
      }
    })();

    this.catchupPromise = currentPromise;
    return currentPromise;
  }

  private scheduleReconnect(generation: number): void {
    if (this.manuallyClosed || generation !== this.connectionGeneration) {
      return;
    }
    this.clearReconnectTimer();
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.timerScheduler.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed && generation === this.connectionGeneration) {
        this.openSocket();
      }
    }, exp);
  }
}
