import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { EventBusSubscriberSessionPort as EventBusSubscriberSession } from '../../ports/runtime.js';
import type { LoopbackSecurityPolicy } from '../../security/headers.js';
import {
  DEFAULT_WS_AUTH_TIMEOUT_MS,
  DEFAULT_WS_MAX_AUTH_FRAME_BYTES,
  DEFAULT_WS_MAX_CLIENT_FRAME_BYTES,
  DEFAULT_WS_MAX_PAYLOAD_BYTES,
  parseWsFirstAuthFrame,
  parseWsUpgradeRequest,
  rawWsDataByteLength,
  WS_CLOSE_GOING_AWAY,
  WS_CLOSE_POLICY_VIOLATION,
  type WsUpgradeValidationResult,
} from '../../security/ws-auth.js';
import { rejectUpgradeHttp } from '../http/http-utils.js';
import type { DaemonEventBusLike } from '../http/types.js';

export interface WsControllerOptions {
  readonly policy: LoopbackSecurityPolicy;
  readonly daemonToken: string;
  readonly eventBus: DaemonEventBusLike;
  readonly daemonInstanceId?: string;
  readonly authTimeoutMs?: number;
  readonly maxAuthFrameBytes?: number;
  readonly maxClientFrameBytes?: number;
  readonly maxPayloadBytes?: number;
  readonly closeGraceMs?: number;
}

interface TrackedSocketRecord {
  readonly ws: WebSocket;
  getSession(): EventBusSubscriberSession | null;
  cleanup(): void;
}

/**
 * Pure-JS WebSocket upgrade & authentication controller (`noServer: true`, `perMessageDeflate: false`,
 * `allowSynchronousEvents: false`) implementing F10 dual authentication:
 * - Pre-upgrade `Host` / `Origin` / `Sec-WebSocket-Origin` / path / query / version validation
 * - Header `Authorization: Bearer <daemon_token>` auth (CLI/Node)
 * - Browser First-Frame `{ type: 'auth', token, after_seq? }` auth with strict timeout & `1008` closure
 */
export class WsController {
  private readonly policy: LoopbackSecurityPolicy;
  private readonly daemonToken: string;
  private readonly eventBus: DaemonEventBusLike;
  private readonly daemonInstanceId?: string;
  private readonly authTimeoutMs: number;
  private readonly maxAuthFrameBytes: number;
  private readonly maxClientFrameBytes: number;
  private readonly closeGraceMs: number;
  private readonly wss: WebSocketServer;

  private readonly trackedSockets = new Set<TrackedSocketRecord>();
  private readonly pendingAuthSockets = new Set<TrackedSocketRecord>();
  private closing = false;

  constructor(options: WsControllerOptions) {
    this.policy = options.policy;
    this.daemonToken = options.daemonToken;
    this.eventBus = options.eventBus;
    this.daemonInstanceId = options.daemonInstanceId;
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_WS_AUTH_TIMEOUT_MS;
    this.maxAuthFrameBytes = options.maxAuthFrameBytes ?? DEFAULT_WS_MAX_AUTH_FRAME_BYTES;
    this.maxClientFrameBytes = options.maxClientFrameBytes ?? DEFAULT_WS_MAX_CLIENT_FRAME_BYTES;
    this.closeGraceMs = options.closeGraceMs ?? 250;

    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES,
      allowSynchronousEvents: false,
    });
  }

  get activeConnectionCount(): number {
    return this.trackedSockets.size;
  }

  get pendingAuthCount(): number {
    return this.pendingAuthSockets.size;
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => {
      // Prevent unhandled socket error crashes during raw pre-upgrade teardown.
    });

    if (this.closing) {
      rejectUpgradeHttp(socket, 503, 'SERVER_STOPPING', 'Server is shutting down.');
      return;
    }

    const validation = parseWsUpgradeRequest(req, this.policy);
    if (!validation.ok) {
      rejectUpgradeHttp(
        socket,
        validation.statusCode,
        validation.code,
        validation.message,
        validation.extraHeaders,
      );
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attachSocket(ws, validation);
    });
  }

  private attachSocket(
    ws: WebSocket,
    upgrade: Extract<WsUpgradeValidationResult, { readonly ok: true }>,
  ): void {
    let state: 'awaiting_auth' | 'authenticated' | 'closed' = 'awaiting_auth';
    let authTimer: ReturnType<typeof setTimeout> | null = null;
    let terminateTimer: ReturnType<typeof setTimeout> | null = null;
    let session: EventBusSubscriberSession | null = null;

    const clearTimers = () => {
      if (authTimer !== null) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (terminateTimer !== null) {
        clearTimeout(terminateTimer);
        terminateTimer = null;
      }
    };

    const cleanup = () => {
      if (state === 'closed' && authTimer === null && terminateTimer === null && session === null) {
        this.pendingAuthSockets.delete(record);
        this.trackedSockets.delete(record);
        return;
      }
      state = 'closed';
      clearTimers();
      this.pendingAuthSockets.delete(record);
      this.trackedSockets.delete(record);
      if (session !== null) {
        const currentSession = session;
        session = null;
        currentSession.detach('client_closed');
      }
    };

    const record: TrackedSocketRecord = {
      ws,
      getSession: () => session,
      cleanup,
    };

    // Attach 'error' and 'close' listeners synchronously FIRST before any I/O or timer setup.
    ws.on('error', () => {
      cleanup();
    });
    ws.on('close', () => {
      cleanup();
    });

    if (this.closing || ws.readyState !== ws.OPEN) {
      try {
        if (ws.readyState === ws.OPEN) {
          ws.close(WS_CLOSE_GOING_AWAY, 'Server shutting down');
        }
      } catch {
        // Ignore close errors.
      }
      return;
    }

    this.trackedSockets.add(record);

    const failAuth = (reason: string) => {
      if (state === 'closed') {
        return;
      }
      state = 'closed';
      if (authTimer !== null) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      this.pendingAuthSockets.delete(record);

      try {
        if (ws.readyState === ws.OPEN) {
          ws.close(WS_CLOSE_POLICY_VIOLATION, reason);
        }
      } catch {
        // Ignore close errors.
      }

      if (ws.readyState !== ws.CLOSED) {
        terminateTimer = setTimeout(() => {
          terminateTimer = null;
          if (ws.readyState !== ws.CLOSED) {
            try {
              ws.terminate();
            } catch {
              // Ignore terminate errors.
            }
          }
        }, this.closeGraceMs);
        terminateTimer.unref?.();
      }
    };

    const completeAuthentication = (effectiveAfterSeq: number | undefined) => {
      if (state !== 'awaiting_auth' || this.closing || ws.readyState !== ws.OPEN) {
        return;
      }
      if (authTimer !== null) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      this.pendingAuthSockets.delete(record);
      state = 'authenticated';

      session = this.eventBus.attachSubscriber(ws, {
        afterSeq: effectiveAfterSeq,
        ...(this.daemonInstanceId !== undefined ? { daemonInstanceId: this.daemonInstanceId } : {}),
        onDetach: () => {
          session = null;
        },
      });
    };

    // Single unified message handler attached synchronously so pipelined frames are never dropped
    // and coalesced [bad-auth, valid-auth] or [valid-auth, ping] packets behave deterministically.
    ws.on('message', (rawData, isBinary) => {
      if (state === 'closed') {
        return;
      }

      if (state === 'awaiting_auth') {
        const result = parseWsFirstAuthFrame(
          rawData,
          isBinary,
          this.daemonToken,
          this.maxAuthFrameBytes,
        );
        if (!result.ok) {
          failAuth(result.closeReason);
          return;
        }
        // Precedence: explicit auth.after_seq overrides query ?after_seq=.
        const effectiveAfterSeq = result.afterSeq ?? upgrade.queryAfterSeq;
        completeAuthentication(effectiveAfterSeq);
        return;
      }

      if (session === null || session.closed) {
        return;
      }

      if (!isBinary && rawWsDataByteLength(rawData) > this.maxClientFrameBytes) {
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'FRAME_TOO_LARGE',
              message: 'Client frame exceeds maximum size.',
            }),
            () => {
              // Ignore send error callback; 'close'/'error' handles cleanup.
            },
          );
        }
        return;
      }

      session.handleRawMessage(rawData, isBinary);
    });

    if (upgrade.authMode === 'header') {
      completeAuthentication(upgrade.queryAfterSeq);
    } else {
      this.pendingAuthSockets.add(record);
      authTimer = setTimeout(() => {
        authTimer = null;
        if (state === 'awaiting_auth') {
          failAuth('Authentication timeout');
        }
      }, this.authTimeoutMs);
      authTimer.unref?.();
    }
  }

  /**
   * Gracefully closes all pending-auth and authenticated WebSockets with `1001`, detaches bus
   * subscriptions, awaits in-flight replays, and escalates stragglers via `terminate()`.
   */
  async closeAll(graceMs: number = this.closeGraceMs): Promise<void> {
    this.closing = true;
    const records = Array.from(this.trackedSockets);
    const replayWaiters: Promise<void>[] = [];
    const closeWaiters: Promise<void>[] = [];

    for (const record of records) {
      const session = record.getSession();
      if (session !== null) {
        session.detach('bus_closed');
        replayWaiters.push(session.whenReplayIdle());
      }
      record.cleanup();

      const { ws } = record;
      if (ws.readyState !== ws.CLOSED) {
        closeWaiters.push(
          new Promise<void>((resolve) => {
            ws.once('close', () => resolve());
            try {
              if (ws.readyState === ws.OPEN) {
                ws.close(WS_CLOSE_GOING_AWAY, 'Server shutting down');
              } else if (ws.readyState === ws.CONNECTING) {
                ws.terminate();
              }
            } catch {
              try {
                ws.terminate();
              } catch {
                // Ignore.
              }
              resolve();
            }
          }),
        );
      }
    }

    if (replayWaiters.length > 0) {
      await Promise.allSettled(replayWaiters);
    }

    if (closeWaiters.length > 0) {
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled(closeWaiters),
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(() => {
            graceTimer = null;
            for (const record of records) {
              if (record.ws.readyState !== record.ws.CLOSED) {
                try {
                  record.ws.terminate();
                } catch {
                  // Ignore.
                }
              }
            }
            resolve();
          }, graceMs);
          graceTimer.unref?.();
        }),
      ]);
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
      }
    }

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
