import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  ReasoningEffortSchema,
  RoutingExecutionModeSchema,
  TaskCategorySchema,
  TaskDifficultySchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from './primitives.js';

export const RoutingConditionChipSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('difficulty'), values: z.array(TaskDifficultySchema).min(1) }),
  z.object({ kind: z.literal('category'), values: z.array(TaskCategorySchema).min(1) }),
  z.object({ kind: z.literal('intent'), description: NonEmptyStringSchema }),
  z.object({ kind: z.literal('path_glob'), globs: z.array(NonEmptyStringSchema).min(1) }),
  z.object({ kind: z.literal('token_min'), minTokens: PositiveSafeIntSchema }),
  z.object({ kind: z.literal('has_image'), value: z.literal(true) }),
  z.object({ kind: z.literal('subtask_origin'), value: z.literal(true) }),
  z.object({ kind: z.literal('keyword_or_slash'), patterns: z.array(NonEmptyStringSchema).min(1) }),
  z.object({ kind: z.literal('cross_domain'), value: z.literal(true) }),
]);
export type RoutingConditionChip = z.infer<typeof RoutingConditionChipSchema>;

export const TaskRoutingRuleSchema = z.object({
  id: EntityIdSchema,
  enabled: z.boolean().default(true),
  priority: NonNegativeSafeIntSchema,
  name: NonEmptyStringSchema,
  /** Multiple condition chips in one rule are evaluated with AND semantics. */
  conditions: z.array(RoutingConditionChipSchema).min(1),
  /** Ordered primary + fallback target role IDs (first available / non-rate-limited role wins). */
  targetRoleIds: z.array(EntityIdSchema).min(1),
  effortOverride: ReasoningEffortSchema.nullable().default(null),
  executionMode: RoutingExecutionModeSchema.default('auto_by_scope'),
  /** Optional independent read-only verification reviewer role awakened in a clean session after R/W completion. */
  verifyReviewerRoleId: EntityIdSchema.nullable().default(null),
});
export type TaskRoutingRule = z.infer<typeof TaskRoutingRuleSchema>;

export const TaskRoutingClassifierConfigSchema = z.object({
  // Bind the confirmed sources to this revision, including the model behind each role.
  sources: z
    .array(
      z.object({
        roleId: EntityIdSchema,
        connectionId: EntityIdSchema.optional(),
        billing: z.enum(['unknown', 'subscription', 'metered']).optional(),
        purposes: z.array(z.enum(['foreground', 'classification', 'memory'])).optional(),
        adapterId: AdapterIdSchema,
        model: NonEmptyStringSchema.nullable(),
      }),
    )
    .min(1)
    .optional(),
  mode: z.enum(['auto_fast', 'http_openai', 'cli_rpc']).default('auto_fast'),
  model: NonEmptyStringSchema.nullable().default(null),
  confidenceThreshold: z.number().min(0.1).max(0.95).default(0.45),
});
export type TaskRoutingClassifierConfig = z.infer<typeof TaskRoutingClassifierConfigSchema>;

export const TaskRoutingGroupSchema = z.object({
  id: EntityIdSchema,
  workspaceId: EntityIdSchema.nullable(),
  name: NonEmptyStringSchema,
  note: z.string().default(''),
  mainPlannerRoleId: EntityIdSchema,
  fallbackPlannerRoleIds: z.array(EntityIdSchema).default([]),
  classifierConfig: TaskRoutingClassifierConfigSchema.default({
    mode: 'auto_fast',
    model: null,
    confidenceThreshold: 0.45,
  }),
  candidateRolePoolIds: z.array(EntityIdSchema).default([]),
  rules: z.array(TaskRoutingRuleSchema).default([]),
  revision: PositiveSafeIntSchema,
  updatedAt: IsoDateTimeSchema,
});
export type TaskRoutingGroup = z.infer<typeof TaskRoutingGroupSchema>;

export const ROUTING_REVISION_SOURCES = [
  'seed',
  'manual',
  'nl_compile',
  'rollback',
  'recommended_team',
] as const;
export const RoutingRevisionSourceSchema = z.enum(ROUTING_REVISION_SOURCES);
export type RoutingRevisionSource = z.infer<typeof RoutingRevisionSourceSchema>;

export const TaskRoutingGroupRevisionSchema = z.object({
  id: EntityIdSchema,
  routingGroupId: EntityIdSchema,
  revision: PositiveSafeIntSchema,
  source: RoutingRevisionSourceSchema,
  summary: z.string().default(''),
  snapshot: TaskRoutingGroupSchema,
  createdAt: IsoDateTimeSchema,
});
export type TaskRoutingGroupRevision = z.infer<typeof TaskRoutingGroupRevisionSchema>;

export const TaskRoutingReceiptSchema = z.object({
  routingGroupId: EntityIdSchema.nullable().default(null),
  requiresTests: z.boolean().optional(),
  bindingVersion: PositiveSafeIntSchema.optional(),
  routingRevision: PositiveSafeIntSchema.optional(),
  taskMessageId: PositiveSafeIntSchema.optional(),
  reviewState: z.enum(['pending', 'running', 'approved', 'changes_requested', 'exempt']).optional(),
  reviewedRunId: EntityIdSchema.optional(),
  handoffRunId: EntityIdSchema.optional(),
  diagnosisOf: EntityIdSchema.optional(),
  attemptedRoleIds: z.array(EntityIdSchema).optional(),
  testOf: EntityIdSchema.optional(),
  changeDigest: z.string().optional(),
  repairAttempt: z.number().int().nonnegative().optional(),
  repairOf: EntityIdSchema.optional(),
  evidenceIds: z.array(z.number().int().positive()).optional(),
  verification: z.enum(['passed', 'failed', 'unknown', 'pending']).optional(),
  waitingReason: z.string().optional(),
  tier: z.enum(['L0', 'L1', 'L2', 'fallback']),
  matchedRuleId: EntityIdSchema.nullable().default(null),
  matchedRuleIndex: PositiveSafeIntSchema.nullable().default(null),
  matchedRuleName: z.string().nullable().default(null),
  executionMode: z.enum(['direct_specialist', 'planner_dag']),
  selectedRoleId: EntityIdSchema,
  selectedRoleName: NonEmptyStringSchema,
  selectedRoleMonogram: z.string().max(4).nullable().default(null),
  selectedAdapterId: AdapterIdSchema,
  selectedModel: NonEmptyStringSchema.nullable().default(null),
  selectedEffort: ReasoningEffortSchema.nullable().default(null),
  manualOverride: z.boolean().optional(),
  readOnly: z.boolean().default(false),
  usedFallbackFromRoleId: EntityIdSchema.nullable().default(null),
  usedFallbackReason: z.string().nullable().default(null),
  verifyReviewerRoleId: EntityIdSchema.nullable().default(null),
  verifyReviewerRoleName: z.string().nullable().default(null),
  isVerificationTurn: z.boolean().default(false),
  difficulty: TaskDifficultySchema.nullable().default(null),
  category: TaskCategorySchema.nullable().default(null),
  isCrossDomainMultiStep: z.boolean().default(false),
  reason: z.string().default(''),
  latencyMs: NonNegativeSafeIntSchema.default(0),
});
export type TaskRoutingReceipt = z.infer<typeof TaskRoutingReceiptSchema>;
