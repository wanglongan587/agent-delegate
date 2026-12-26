import {
  type EventEnvelope,
  type WsClientAuthFrame,
  WsClientAuthFrameSchema,
  type WsClientSubscribeFrame,
  WsClientSubscribeFrameSchema,
  type WsServerFrame,
  WsServerFrameSchema,
} from '@agent-delegate/contracts';

export const WEB_PACKAGE_VERSION = '0.1.0';

export interface CursorStreamState {
  readonly authenticated: boolean;
  readonly latestSeqId: number;
  readonly serverLatestSeqId: number;
  readonly replayComplete: boolean;
  readonly replayTruncated: boolean;
  readonly receivedEvents: readonly EventEnvelope[];
}

export function createInitialCursorStreamState(initialSeqId: number = 0): CursorStreamState {
  if (!Number.isSafeInteger(initialSeqId) || initialSeqId < 0) {
    throw new RangeError('initialSeqId must be a non-negative safe integer.');
  }
  return {
    authenticated: false,
    latestSeqId: initialSeqId,
    serverLatestSeqId: initialSeqId,
    replayComplete: false,
    replayTruncated: false,
    receivedEvents: [],
  };
}

export function buildWsAuthFrame(token: string, afterSeq?: number): WsClientAuthFrame {
  return WsClientAuthFrameSchema.parse(
    afterSeq === undefined ? { type: 'auth', token } : { type: 'auth', token, after_seq: afterSeq },
  );
}

export function buildWsSubscribeFrame(afterSeq: number): WsClientSubscribeFrame {
  return WsClientSubscribeFrameSchema.parse({
    type: 'subscribe',
    after_seq: afterSeq,
  });
}

export function parseWsServerFrame(rawJson: string): WsServerFrame {
  const parsed: unknown = JSON.parse(rawJson);
  return WsServerFrameSchema.parse(parsed);
}

export function applyWsServerFrame(
  state: CursorStreamState,
  frame: WsServerFrame,
): CursorStreamState {
  switch (frame.type) {
    case 'authenticated':
      return {
        ...state,
        authenticated: true,
        serverLatestSeqId: Math.max(state.serverLatestSeqId, frame.latest_seq_id),
      };
    case 'event': {
      if (frame.event.seq_id <= state.latestSeqId) {
        return state;
      }
      return {
        ...state,
        latestSeqId: frame.event.seq_id,
        serverLatestSeqId: Math.max(state.serverLatestSeqId, frame.event.seq_id),
        receivedEvents: [...state.receivedEvents, frame.event],
      };
    }
    case 'replay_complete': {
      const nextSeqId = Math.max(state.latestSeqId, frame.through_seq_id);
      return {
        ...state,
        latestSeqId: nextSeqId,
        serverLatestSeqId: Math.max(state.serverLatestSeqId, nextSeqId),
        replayComplete: true,
      };
    }
    case 'replay_truncated':
      return {
        ...state,
        serverLatestSeqId: Math.max(state.serverLatestSeqId, frame.latest_seq_id),
        replayTruncated: true,
      };
    case 'pong':
    case 'error':
      return state;
  }
}
