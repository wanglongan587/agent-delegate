import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  PermissionDecisionSchema,
  ToolCategorySchema,
  TurnFailureReasonSchema,
} from '../domain/enums.js';
import {
  IsoTimestampSchema,
  NonEmptyStringSchema,
  NonNegativeFiniteNumberSchema,
  NonNegativeSafeIntSchema,
  SafeIntSchema,
  SafeNativeSessionIdSchema,
  SafeSessionIdSchema,
} from '../domain/primitives.js';
import { RawLogPointerSchema } from '../drivers/capabilities.js';

export const CANONICAL_AGENT_EVENT_TYPES = [
  'turn_started',
  'text_delta',
  'thinking_delta',
  'tool_call_started',
  'tool_call_updated',
  'tool_call_finished',
  'permission_requested',
  'permission_resolved',
  'usage_updated',
  'turn_completed',
  'turn_failed',
] as const;
export const CanonicalAgentEventTypeSchema = z.enum(CANONICAL_AGENT_EVENT_TYPES);
export type CanonicalAgentEventType = z.infer<typeof CanonicalAgentEventTypeSchema>;

const CanonicalEventBaseFields = {
  runId: NonEmptyStringSchema,
  sessionId: SafeSessionIdSchema,
  timestamp: IsoTimestampSchema,
};

export const TurnStartedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('turn_started'),
  adapterId: AdapterIdSchema,
  nativeSessionId: SafeNativeSessionIdSchema.optional(),
});

export const TextDeltaEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('text_delta'),
  delta: z.string(),
});

export const ThinkingDeltaEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('thinking_delta'),
  delta: z.string(),
});

export const ToolCallStartedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('tool_call_started'),
  toolCallId: NonEmptyStringSchema,
  toolName: NonEmptyStringSchema,
  category: ToolCategorySchema,
  input: z.unknown().optional(),
  inputTruncated: z.boolean().optional(),
  rawPointer: RawLogPointerSchema,
});

export const ToolCallUpdatedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('tool_call_updated'),
  toolCallId: NonEmptyStringSchema,
  toolName: NonEmptyStringSchema.optional(),
  category: ToolCategorySchema,
  input: z.unknown().optional(),
  inputTruncated: z.boolean().optional(),
  outputDelta: z.string().optional(),
  rawPointer: RawLogPointerSchema.optional(),
});

export const ToolCallFinishedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('tool_call_finished'),
  toolCallId: NonEmptyStringSchema,
  toolName: NonEmptyStringSchema.optional(),
  category: ToolCategorySchema,
  output: z.unknown().optional(),
  isError: z.boolean(),
  rawPointer: RawLogPointerSchema,
});

export const PermissionRequestedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('permission_requested'),
  requestId: NonEmptyStringSchema,
  toolName: NonEmptyStringSchema,
  category: ToolCategorySchema,
  description: NonEmptyStringSchema,
  targetPaths: z.array(NonEmptyStringSchema).optional(),
  command: z.string().optional(),
});

export const PermissionResolvedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('permission_resolved'),
  requestId: NonEmptyStringSchema,
  decision: PermissionDecisionSchema,
  reason: z.string().optional(),
});

export const UsageUpdatedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('usage_updated'),
  inputTokens: NonNegativeSafeIntSchema,
  outputTokens: NonNegativeSafeIntSchema,
  cachedInputTokens: NonNegativeSafeIntSchema.optional(),
  reasoningTokens: NonNegativeSafeIntSchema.optional(),
  costUsd: NonNegativeFiniteNumberSchema.optional(),
});

export const TurnCompletedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('turn_completed'),
  nativeSessionId: SafeNativeSessionIdSchema,
  stopReason: z.string().optional(),
  durationMs: NonNegativeFiniteNumberSchema.optional(),
});

export const TurnFailedEventSchema = z.object({
  ...CanonicalEventBaseFields,
  type: z.literal('turn_failed'),
  nativeSessionId: SafeNativeSessionIdSchema.optional(),
  reason: TurnFailureReasonSchema,
  message: NonEmptyStringSchema,
  exitCode: SafeIntSchema.nullable().optional(),
});

export const CanonicalAgentEventSchema = z.discriminatedUnion('type', [
  TurnStartedEventSchema,
  TextDeltaEventSchema,
  ThinkingDeltaEventSchema,
  ToolCallStartedEventSchema,
  ToolCallUpdatedEventSchema,
  ToolCallFinishedEventSchema,
  PermissionRequestedEventSchema,
  PermissionResolvedEventSchema,
  UsageUpdatedEventSchema,
  TurnCompletedEventSchema,
  TurnFailedEventSchema,
]);

export type TurnStartedEvent = z.infer<typeof TurnStartedEventSchema>;
export type TextDeltaEvent = z.infer<typeof TextDeltaEventSchema>;
export type ThinkingDeltaEvent = z.infer<typeof ThinkingDeltaEventSchema>;
export type ToolCallStartedEvent = z.infer<typeof ToolCallStartedEventSchema>;
export type ToolCallUpdatedEvent = z.infer<typeof ToolCallUpdatedEventSchema>;
export type ToolCallFinishedEvent = z.infer<typeof ToolCallFinishedEventSchema>;
export type PermissionRequestedEvent = z.infer<typeof PermissionRequestedEventSchema>;
export type PermissionResolvedEvent = z.infer<typeof PermissionResolvedEventSchema>;
export type UsageUpdatedEvent = z.infer<typeof UsageUpdatedEventSchema>;
export type TurnCompletedEvent = z.infer<typeof TurnCompletedEventSchema>;
export type TurnFailedEvent = z.infer<typeof TurnFailedEventSchema>;
export type CanonicalAgentEvent = z.infer<typeof CanonicalAgentEventSchema>;
