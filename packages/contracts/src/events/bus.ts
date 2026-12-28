import { z } from 'zod/v4';
import {
  IsoTimestampSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';
import { type CanonicalAgentEventType } from './canonical-agent-event.js';

type JsonValidationFrame =
  | { readonly kind: 'visit'; readonly value: unknown }
  | { readonly kind: 'exit'; readonly container: object };

/**
 * Recursively validates that a value is a strictly defined, acyclic, plain JSON-serializable
 * value that `JSON.stringify` can serialize losslessly without throwing, dropping properties,
 * or coercing non-JSON values (`undefined`, `NaN`, `±Infinity`, `BigInt`, `Symbol`, functions,
 * sparse arrays, non-plain objects, own symbol keys, custom `toJSON`, throwing getters, or
 * circular references).
 *
 * Uses an explicit iterative stack with 3-color DFS (`ancestors` + `validated`) so deeply nested
 * payloads cannot stack-overflow and shared non-circular DAG references remain valid.
 */
export function isJsonSerializableValue(value: unknown): boolean {
  const ancestors = new Set<object>();
  const validated = new WeakSet<object>();
  const stack: JsonValidationFrame[] = [{ kind: 'visit', value }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) {
      break;
    }
    if (frame.kind === 'exit') {
      ancestors.delete(frame.container);
      validated.add(frame.container);
      continue;
    }

    const current = frame.value;
    if (current === null || typeof current === 'boolean' || typeof current === 'string') {
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) {
        return false;
      }
      continue;
    }
    if (typeof current !== 'object') {
      return false;
    }

    const container: object = current;
    if (ancestors.has(container)) {
      return false;
    }
    if (validated.has(container)) {
      continue;
    }

    let proto: unknown;
    let symbols: symbol[];
    let hasOwnToJson: boolean;
    try {
      proto = Object.getPrototypeOf(container);
      symbols = Object.getOwnPropertySymbols(container);
      hasOwnToJson = Object.prototype.hasOwnProperty.call(container, 'toJSON');
    } catch {
      return false;
    }

    if (symbols.length > 0 || hasOwnToJson) {
      return false;
    }

    if (Array.isArray(container)) {
      if (proto !== Array.prototype) {
        return false;
      }
      let keys: string[];
      try {
        keys = Object.keys(container);
      } catch {
        return false;
      }
      if (keys.length !== container.length) {
        return false;
      }

      ancestors.add(container);
      stack.push({ kind: 'exit', container });
      for (let i = container.length - 1; i >= 0; i -= 1) {
        let item: unknown;
        try {
          if (!Object.prototype.hasOwnProperty.call(container, i)) {
            return false;
          }
          item = container[i];
        } catch {
          return false;
        }
        stack.push({ kind: 'visit', value: item });
      }
      continue;
    }

    if (proto !== Object.prototype && proto !== null) {
      return false;
    }

    let entries: Array<[string, unknown]>;
    try {
      entries = Object.entries(container);
    } catch {
      return false;
    }

    ancestors.add(container);
    stack.push({ kind: 'exit', container });
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry) {
        return false;
      }
      stack.push({ kind: 'visit', value: entry[1] });
    }
  }

  return true;
}

export function isDefinedJsonPayload(value: unknown): boolean {
  return isJsonSerializableValue(value);
}

export const EventEnvelopeSchema = z.object({
  seq_id: PositiveSafeIntSchema,
  event_type: NonEmptyStringSchema,
  workspace_id: NonEmptyStringSchema.nullable(),
  channel_id: NonEmptyStringSchema.nullable(),
  run_id: NonEmptyStringSchema.nullable(),
  created_at: IsoTimestampSchema,
  payload: z.unknown().refine(isDefinedJsonPayload, {
    message:
      'payload is required and must be a defined JSON-serializable value (use null for empty payload).',
  }),
});
export type EventEnvelope = {
  seq_id: number;
  event_type: string;
  workspace_id: string | null;
  channel_id: string | null;
  run_id: string | null;
  created_at: string;
  payload: unknown;
};

export type AgentBusEventType = `agent.${CanonicalAgentEventType}`;

export function toAgentBusEventType<T extends CanonicalAgentEventType>(type: T): `agent.${T}` {
  return `agent.${type}`;
}

export const WsClientAuthFrameSchema = z.object({
  type: z.literal('auth'),
  token: NonEmptyStringSchema,
  after_seq: NonNegativeSafeIntSchema.optional(),
});

export const WsClientSubscribeFrameSchema = z.object({
  type: z.literal('subscribe'),
  after_seq: NonNegativeSafeIntSchema,
});

export const WsClientPingFrameSchema = z.object({
  type: z.literal('ping'),
});

export const WsClientFrameSchema = z.discriminatedUnion('type', [
  WsClientAuthFrameSchema,
  WsClientSubscribeFrameSchema,
  WsClientPingFrameSchema,
]);

export type WsClientAuthFrame = z.infer<typeof WsClientAuthFrameSchema>;
export type WsClientSubscribeFrame = z.infer<typeof WsClientSubscribeFrameSchema>;
export type WsClientPingFrame = z.infer<typeof WsClientPingFrameSchema>;
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

export const WsServerAuthenticatedFrameSchema = z.object({
  type: z.literal('authenticated'),
  latest_seq_id: NonNegativeSafeIntSchema,
  daemonInstanceId: NonEmptyStringSchema.optional(),
});

export const WsServerEventFrameSchema = z.object({
  type: z.literal('event'),
  event: EventEnvelopeSchema,
});

export const WsServerReplayCompleteFrameSchema = z.object({
  type: z.literal('replay_complete'),
  through_seq_id: NonNegativeSafeIntSchema,
});

export const WsServerReplayTruncatedFrameSchema = z
  .object({
    type: z.literal('replay_truncated'),
    requested_after_seq: NonNegativeSafeIntSchema,
    earliest_seq_id: PositiveSafeIntSchema,
    latest_seq_id: PositiveSafeIntSchema,
  })
  .superRefine((frame, ctx) => {
    if (frame.earliest_seq_id > frame.latest_seq_id) {
      ctx.addIssue({
        code: 'custom',
        path: ['earliest_seq_id'],
        message: 'earliest_seq_id must be less than or equal to latest_seq_id.',
      });
    }
    if (frame.requested_after_seq >= frame.earliest_seq_id) {
      ctx.addIssue({
        code: 'custom',
        path: ['requested_after_seq'],
        message: 'requested_after_seq must be strictly less than earliest_seq_id when truncated.',
      });
    }
  });

export const WsServerPongFrameSchema = z.object({
  type: z.literal('pong'),
});

export const WsServerErrorFrameSchema = z.object({
  type: z.literal('error'),
  code: NonEmptyStringSchema,
  message: NonEmptyStringSchema,
});

export const WsServerFrameSchema = z.discriminatedUnion('type', [
  WsServerAuthenticatedFrameSchema,
  WsServerEventFrameSchema,
  WsServerReplayCompleteFrameSchema,
  WsServerReplayTruncatedFrameSchema,
  WsServerPongFrameSchema,
  WsServerErrorFrameSchema,
]);

export type WsServerAuthenticatedFrame = z.infer<typeof WsServerAuthenticatedFrameSchema>;
export type WsServerEventFrame = {
  type: 'event';
  event: EventEnvelope;
};
export type WsServerReplayCompleteFrame = z.infer<typeof WsServerReplayCompleteFrameSchema>;
export type WsServerReplayTruncatedFrame = z.infer<typeof WsServerReplayTruncatedFrameSchema>;
export type WsServerPongFrame = z.infer<typeof WsServerPongFrameSchema>;
export type WsServerErrorFrame = z.infer<typeof WsServerErrorFrameSchema>;
export type WsServerFrame =
  | WsServerAuthenticatedFrame
  | WsServerEventFrame
  | WsServerReplayCompleteFrame
  | WsServerReplayTruncatedFrame
  | WsServerPongFrame
  | WsServerErrorFrame;
