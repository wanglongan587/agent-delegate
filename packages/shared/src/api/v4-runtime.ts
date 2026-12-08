import { z } from 'zod/v4';
import { AdapterIdSchema, ReasoningEffortSchema } from '../domain/enums.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';

/** `POST /api/channels/:id/steer` request body. */
export const SteerChannelRequestSchema = z.object({
  prompt: NonEmptyStringSchema,
  modelOverride: NonEmptyStringSchema.nullable().optional(),
  effortOverride: ReasoningEffortSchema.nullable().optional(),
});
export type SteerChannelRequest = z.infer<typeof SteerChannelRequestSchema>;

/** `POST /api/channels/:id/steer` response body. */
export const SteerChannelResponseSchema = z.object({
  channelId: EntityIdSchema,
  runId: EntityIdSchema,
  adapterId: AdapterIdSchema,
  mode: z.enum(['native', 'abort_resume']),
  newRunId: EntityIdSchema.nullable().optional(),
});
export type SteerChannelResponse = z.infer<typeof SteerChannelResponseSchema>;

/** `POST /api/channels/:id/queue` request body. */
export const QueueChannelMessageRequestSchema = z.object({
  content: NonEmptyStringSchema,
  mentionedAgentIds: z.array(EntityIdSchema).optional(),
  mentionedSkillIds: z.array(EntityIdSchema).optional(),
  roleId: EntityIdSchema.nullable().optional(),
  modelOverride: NonEmptyStringSchema.nullable().optional(),
  effortOverride: ReasoningEffortSchema.nullable().optional(),
});
export type QueueChannelMessageRequest = z.infer<typeof QueueChannelMessageRequestSchema>;

/** `POST /api/channels/:id/queue` response body. */
export const QueueChannelMessageResponseSchema = z.object({
  channelId: EntityIdSchema,
  queueItemId: EntityIdSchema,
  position: PositiveSafeIntSchema,
  queuedCount: NonNegativeSafeIntSchema,
  queuedRunIds: z.array(EntityIdSchema),
});
export type QueueChannelMessageResponse = z.infer<typeof QueueChannelMessageResponseSchema>;

/** `POST /api/channels/:id/abort` response body. */
export const AbortChannelResponseSchema = z.object({
  channelId: EntityIdSchema,
  abortedRunIds: z.array(EntityIdSchema),
  clearedQueueCount: NonNegativeSafeIntSchema,
  status: z.enum(['aborted', 'idle']),
});
export type AbortChannelResponse = z.infer<typeof AbortChannelResponseSchema>;
