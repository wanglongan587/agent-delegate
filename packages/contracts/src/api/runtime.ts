import { z } from 'zod/v4';
import { MAX_MESSAGE_ATTACHMENTS } from '../domain/channels.js';
import { AdapterIdSchema, ReasoningEffortSchema } from '../domain/enums.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';

/** `POST /api/channels/:id/steer` request body. */
export const SteerChannelRequestSchema = z.object({
  requestId: EntityIdSchema.optional(),
  targetTaskId: z.number().int().positive().safe().nullable().optional(),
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
  mode: z.enum(['native', 'abort_resume', 'queued']),
  newRunId: EntityIdSchema.nullable().optional(),
});
export type SteerChannelResponse = z.infer<typeof SteerChannelResponseSchema>;

/** `POST /api/channels/:id/queue` request body. */
export const QueueChannelMessageRequestSchema = z
  .object({
    requestId: EntityIdSchema.optional(),
    targetTaskId: z.number().int().positive().safe().nullable().optional(),
    content: z.string().default(''),
    mentionedAgentIds: z.array(EntityIdSchema).optional(),
    mentionedSkillIds: z.array(EntityIdSchema).optional(),
    attachmentIds: z.array(EntityIdSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
    roleId: EntityIdSchema.nullable().optional(),
    adapterOverride: AdapterIdSchema.nullable().optional(),
    modelOverride: NonEmptyStringSchema.nullable().optional(),
    effortOverride: ReasoningEffortSchema.nullable().optional(),
  })
  .superRefine((val, ctx) => {
    const hasText = val.content.trim().length > 0;
    const hasAttachments = (val.attachmentIds?.length ?? 0) > 0;
    if (!hasText && !hasAttachments) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Queued message content or at least one image attachment is required.',
      });
    }
  });
export type QueueChannelMessageRequest = z.infer<typeof QueueChannelMessageRequestSchema>;
export type QueueChannelMessageRequestInput = z.input<typeof QueueChannelMessageRequestSchema>;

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
