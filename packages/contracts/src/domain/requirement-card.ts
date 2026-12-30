import { z } from 'zod/v4';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  PositiveSafeIntSchema,
} from './primitives.js';

export const REQUIREMENT_CARD_STATUSES = ['draft', 'confirmed', 'handed_off', 'archived'] as const;
export const RequirementCardStatusSchema = z.enum(REQUIREMENT_CARD_STATUSES);
export type RequirementCardStatus = z.infer<typeof RequirementCardStatusSchema>;

export const REQUIREMENT_CLAUSE_KINDS = ['acceptance', 'invariant', 'excluded'] as const;
export const RequirementClauseKindSchema = z.enum(REQUIREMENT_CLAUSE_KINDS);
export type RequirementClauseKind = z.infer<typeof RequirementClauseKindSchema>;

export const RequirementClauseSchema = z.object({
  id: EntityIdSchema,
  kind: RequirementClauseKindSchema,
  text: NonEmptyStringSchema,
  sourceMessageIds: z.array(PositiveSafeIntSchema).default([]),
});
export type RequirementClause = z.infer<typeof RequirementClauseSchema>;

export const ClauseTraceRowSchema = z.object({
  clauseId: EntityIdSchema,
  kind: RequirementClauseKindSchema,
  text: NonEmptyStringSchema,
  sourceMessageIds: z.array(PositiveSafeIntSchema).default([]),
  subtaskIds: z.array(EntityIdSchema).default([]),
  verifiedBySubtaskIds: z.array(EntityIdSchema).default([]),
  covered: z.boolean(),
});
export type ClauseTraceRow = z.infer<typeof ClauseTraceRowSchema>;

export const PlainLanguageRestatementSchema = z.object({
  coreInvariants: z.array(NonEmptyStringSchema).default([]),
  acceptanceCriteria: z.array(NonEmptyStringSchema).default([]),
  excludedScope: z.array(NonEmptyStringSchema).default([]),
  mechanicalOracle: NonEmptyStringSchema,
});
export type PlainLanguageRestatement = z.infer<typeof PlainLanguageRestatementSchema>;

export const ClauseTraceMatrixSchema = z.object({
  requirementCardId: EntityIdSchema.nullable(),
  rows: z.array(ClauseTraceRowSchema).default([]),
  unmappedClauseIds: z.array(EntityIdSchema).default([]),
  coverageRatio: z.number().min(0).max(1),
  restatement: PlainLanguageRestatementSchema.nullable().default(null),
  evaluatedAt: IsoDateTimeSchema,
});
export type ClauseTraceMatrix = z.infer<typeof ClauseTraceMatrixSchema>;

export const RequirementCardSchema = z.object({
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  sourceGroupRoomId: EntityIdSchema,
  targetPlannerChannelId: EntityIdSchema.nullable(),
  sourceMessageIds: z.array(PositiveSafeIntSchema),
  title: NonEmptyStringSchema,
  backgroundGoal: NonEmptyStringSchema,
  agreedDecisions: z.array(NonEmptyStringSchema),
  acceptanceCriteria: z.array(NonEmptyStringSchema).default([]).optional(),
  excludedScope: z.array(NonEmptyStringSchema),
  unresolved: z.array(NonEmptyStringSchema),
  relatedCodePaths: z.array(NonEmptyStringSchema),
  clauses: z.array(RequirementClauseSchema).default([]).optional(),
  status: RequirementCardStatusSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type RequirementCard = z.infer<typeof RequirementCardSchema>;
