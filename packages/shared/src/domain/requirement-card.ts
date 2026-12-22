import { z } from 'zod/v4';
import { AdapterIdSchema } from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  PositiveSafeIntSchema,
} from './primitives.js';

/**
 * RequirementCard — the hand-off sheet produced from a GroupRoom transcript (07 §4 S5).
 *
 * Storage: `requirement_cards` (V1) + `unresolved_json` (V10) + `extraction_meta_json` (V12).
 * Honesty rule: `agreedDecisions` / `excludedScope` come solely from validated read-only CLI
 * extraction against the room transcript; when no engine is available or extraction fails, they
 * stay empty and `extraction` records `mode: 'fallback'` with the exact failure reason instead of
 * inventing content.
 */
export const REQUIREMENT_CARD_STATUSES = ['draft', 'confirmed', 'handed_off', 'archived'] as const;
export const RequirementCardStatusSchema = z.enum(REQUIREMENT_CARD_STATUSES);
export type RequirementCardStatus = z.infer<typeof RequirementCardStatusSchema>;

export const REQUIREMENT_CARD_EXTRACTION_MODES = ['llm', 'fallback'] as const;
export const RequirementCardExtractionModeSchema = z.enum(REQUIREMENT_CARD_EXTRACTION_MODES);
export type RequirementCardExtractionMode = z.infer<typeof RequirementCardExtractionModeSchema>;

export const REQUIREMENT_CARD_EXTRACTION_FAILURE_REASONS = [
  'no_engine',
  'timeout',
  'cli_error',
  'invalid_output',
  'aborted',
] as const;
export const RequirementCardExtractionFailureReasonSchema = z.enum(
  REQUIREMENT_CARD_EXTRACTION_FAILURE_REASONS,
);
export type RequirementCardExtractionFailureReason = z.infer<
  typeof RequirementCardExtractionFailureReasonSchema
>;

export const RequirementCardExtractionMetaSchema = z.object({
  mode: RequirementCardExtractionModeSchema,
  adapterId: AdapterIdSchema.nullable().optional(),
  model: NonEmptyStringSchema.optional(),
  reasonCode: RequirementCardExtractionFailureReasonSchema.optional(),
  error: NonEmptyStringSchema.optional(),
  extractedAt: IsoDateTimeSchema,
});
export type RequirementCardExtractionMeta = z.infer<typeof RequirementCardExtractionMetaSchema>;

export const RequirementCardSchema = z.object({
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  sourceGroupRoomId: EntityIdSchema,
  targetPlannerChannelId: EntityIdSchema.nullable(),
  sourceMessageIds: z.array(PositiveSafeIntSchema),
  title: NonEmptyStringSchema,
  backgroundGoal: NonEmptyStringSchema,
  agreedDecisions: z.array(NonEmptyStringSchema),
  excludedScope: z.array(NonEmptyStringSchema),
  unresolved: z.array(NonEmptyStringSchema),
  relatedCodePaths: z.array(NonEmptyStringSchema),
  status: RequirementCardStatusSchema,
  extraction: RequirementCardExtractionMetaSchema.optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type RequirementCard = z.infer<typeof RequirementCardSchema>;
