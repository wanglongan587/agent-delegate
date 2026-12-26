import { z } from 'zod/v4';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  PositiveSafeIntSchema,
} from './primitives.js';

/**
 * RequirementCard — the hand-off sheet produced from a GroupRoom transcript (07 §4 S5).
 *
 * Storage: `requirement_cards` (V1) + `unresolved_json` (V10).
 * Honesty rule (M3 C4-A): every column is either derived from real room data or explicitly empty —
 * `agreedDecisions` / `excludedScope` have no reliable structured source in a transcript, so they
 * stay empty and the UI says so instead of inventing content.
 */
export const REQUIREMENT_CARD_STATUSES = ['draft', 'confirmed', 'handed_off', 'archived'] as const;
export const RequirementCardStatusSchema = z.enum(REQUIREMENT_CARD_STATUSES);
export type RequirementCardStatus = z.infer<typeof RequirementCardStatusSchema>;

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
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type RequirementCard = z.infer<typeof RequirementCardSchema>;
