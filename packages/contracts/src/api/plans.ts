import { z } from 'zod/v4';
import { EphemeralAgentSpecSchema } from '../domain/agents.js';
import { ExecutionPlanStatusSchema, WorktreeBaselineModeSchema } from '../domain/enums.js';
import { HighRiskDiffFuseReportSchema } from '../domain/high-risk-diff.js';
import {
  DeliberateDecisionSchema,
  DeliberateDecisionStatusSchema,
  ExecutionPlanSchema,
  IntegrationWorktreeSchema,
  PrototypeTournamentSchema,
  SubtaskRunSchema,
  SubtaskSchema,
  SubtaskWorktreeSchema,
} from '../domain/plans.js';
import { ClauseTraceMatrixSchema, RequirementCardSchema } from '../domain/requirement-card.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  IsoTimestampSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';
import { CanonicalAgentEventSchema } from '../events/canonical-agent-event.js';

export const BooleanQueryParamSchema = z.union([
  z.boolean(),
  z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1'),
]);

const PositiveIntQueryParamSchema = z
  .union([
    PositiveSafeIntSchema,
    z
      .string()
      .regex(/^[1-9]\d*$/, 'Must be a positive integer.')
      .transform((val) => Number(val)),
  ])
  .refine((n) => Number.isSafeInteger(n), { message: 'Must be a safe integer.' });

export const ListPlansQuerySchema = z.object({
  workspaceId: EntityIdSchema.optional(),
  plannerChannelId: EntityIdSchema.optional(),
  status: ExecutionPlanStatusSchema.optional(),
});
export type ListPlansQuery = z.infer<typeof ListPlansQuerySchema>;

export const ListPlansResponseSchema = z.object({
  plans: z.array(ExecutionPlanSchema),
});
export type ListPlansResponse = z.infer<typeof ListPlansResponseSchema>;

export const PlanDetailResponseSchema = z.object({
  plan: ExecutionPlanSchema,
  subtasks: z.array(SubtaskSchema),
  runs: z.array(SubtaskRunSchema),
  integrationWorktree: IntegrationWorktreeSchema.nullable(),
  subtaskWorktrees: z.array(SubtaskWorktreeSchema),
});
export type PlanDetailResponse = z.infer<typeof PlanDetailResponseSchema>;

/**
 * `POST /api/plans/:id/approve` request body.
 * `baselineMode` is intentionally optional with NO Zod default so callers omitting it on a
 * dirty repository receive `409 DIRTY_WORKING_TREE` instead of silently applying `'clean_head'`.
 */
export const ApprovePlanRequestSchema = z.object({
  baselineMode: WorktreeBaselineModeSchema.optional(),
  targetBranch: NonEmptyStringSchema.optional(),
});
export type ApprovePlanRequest = z.infer<typeof ApprovePlanRequestSchema>;

export const ApprovePlanResponseSchema = z.object({
  plan: ExecutionPlanSchema,
  integrationWorktree: IntegrationWorktreeSchema,
  dispatchedSubtaskIds: z.array(EntityIdSchema),
});
export type ApprovePlanResponse = z.infer<typeof ApprovePlanResponseSchema>;

export const PausePlanRequestSchema = z.object({
  reason: NonEmptyStringSchema.optional(),
  abortRunningSubtasks: z.boolean().default(false),
});
export type PausePlanRequest = z.infer<typeof PausePlanRequestSchema>;
export type PausePlanRequestInput = z.input<typeof PausePlanRequestSchema>;

export const ResumePlanRequestSchema = z.object({
  note: NonEmptyStringSchema.optional(),
});
export type ResumePlanRequest = z.infer<typeof ResumePlanRequestSchema>;

export const PlanStateMutationResponseSchema = z.object({
  plan: ExecutionPlanSchema,
  subtasks: z.array(SubtaskSchema),
});
export type PlanStateMutationResponse = z.infer<typeof PlanStateMutationResponseSchema>;

export const CancelPlanRequestSchema = z.object({
  reason: NonEmptyStringSchema.optional(),
  cleanupWorktrees: z.boolean().default(true),
});
export type CancelPlanRequest = z.infer<typeof CancelPlanRequestSchema>;
export type CancelPlanRequestInput = z.input<typeof CancelPlanRequestSchema>;

export const CancelPlanResponseSchema = z.object({
  plan: ExecutionPlanSchema,
  subtasks: z.array(SubtaskSchema),
  cleanedWorktreePaths: z.array(NonEmptyStringSchema),
});
export type CancelPlanResponse = z.infer<typeof CancelPlanResponseSchema>;

export const GetPlanDiffQuerySchema = z.object({
  subtaskId: EntityIdSchema.optional(),
  statOnly: BooleanQueryParamSchema.default(false),
});
export type GetPlanDiffQuery = z.infer<typeof GetPlanDiffQuerySchema>;
export type GetPlanDiffQueryInput = z.input<typeof GetPlanDiffQuerySchema>;

export const GetSubtaskDiffQuerySchema = GetPlanDiffQuerySchema.omit({ subtaskId: true });
export type GetSubtaskDiffQuery = z.infer<typeof GetSubtaskDiffQuerySchema>;
export type GetSubtaskDiffQueryInput = z.input<typeof GetSubtaskDiffQuerySchema>;

export const DIFF_FILE_STATUSES = [
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'unknown',
] as const;
export const DiffFileStatusSchema = z.enum(DIFF_FILE_STATUSES);
export type DiffFileStatus = z.infer<typeof DiffFileStatusSchema>;

export const DiffFileStatSchema = z.object({
  path: NonEmptyStringSchema,
  status: DiffFileStatusSchema,
  additions: NonNegativeSafeIntSchema,
  deletions: NonNegativeSafeIntSchema,
  previousPath: NonEmptyStringSchema.nullable().default(null),
});
export type DiffFileStat = z.infer<typeof DiffFileStatSchema>;
export type DiffFileStatInput = z.input<typeof DiffFileStatSchema>;

export const PlanDiffResponseSchema = z.object({
  planId: EntityIdSchema,
  subtaskId: EntityIdSchema.nullable(),
  baseRef: NonEmptyStringSchema,
  headRef: NonEmptyStringSchema,
  dirtySnapshotCommit: NonEmptyStringSchema.nullable().default(null),
  files: z.array(DiffFileStatSchema),
  unifiedDiff: z.string().nullable(),
  truncated: z.boolean(),
});
export type PlanDiffResponse = z.infer<typeof PlanDiffResponseSchema>;

export const MERGE_STRATEGIES = ['squash', 'merge_commit', 'ff_only'] as const;
export const MergeStrategySchema = z.enum(MERGE_STRATEGIES);
export type MergeStrategy = z.infer<typeof MergeStrategySchema>;

// ── M1 验收台契约（07-FINAL-DESIGN §7 hunk 决定 / 合入语义 / 冲突前置检测） ─────────────
// hunk 级接受/拒绝：语义 = 合入时跳过（被拒 hunk 仍留在集成工作树，不丢弃）。
export const HUNK_DECISIONS = ['accepted', 'rejected'] as const;
export const HunkDecisionSchema = z.enum(HUNK_DECISIONS);
export type HunkDecision = z.infer<typeof HunkDecisionSchema>;

export const SetHunkDecisionRequestSchema = z.object({
  // null = 撤销决定，回到「未看」
  decision: HunkDecisionSchema.nullable(),
  // M1：是否经「未看的全部接受」批量写入（服务端持久化，防退出/刷新绕过批量确认道）。
  viaBulk: z.boolean().default(false),
});
export type SetHunkDecisionRequest = z.infer<typeof SetHunkDecisionRequestSchema>;

export const HunkDecisionEntrySchema = z.object({
  hunkKey: NonEmptyStringSchema,
  decision: HunkDecisionSchema,
  updatedAt: IsoDateTimeSchema,
});
export type HunkDecisionEntry = z.infer<typeof HunkDecisionEntrySchema>;

export const SetHunkDecisionResponseSchema = z.object({
  planId: EntityIdSchema,
  hunkKey: NonEmptyStringSchema,
  decision: HunkDecisionSchema.nullable(),
  decisions: z.array(HunkDecisionEntrySchema),
});
export type SetHunkDecisionResponse = z.infer<typeof SetHunkDecisionResponseSchema>;

// 合入前置检测：main 是否前进 / 与 main 的冲突文件（git merge-tree，不触碰工作树）。
// conflictCheckSupported=false 时前端不得声称「无冲突」。
export const PlanMergeReadinessSchema = z.object({
  mainAhead: NonNegativeSafeIntSchema,
  conflictFiles: z.array(NonEmptyStringSchema),
  conflictCheckSupported: z.boolean(),
  checkedAt: IsoDateTimeSchema,
  integrationHeadSha: NonEmptyStringSchema.nullable().optional(),
  targetHeadSha: NonEmptyStringSchema.nullable().optional(),
});
export type PlanMergeReadiness = z.infer<typeof PlanMergeReadinessSchema>;

export const PlanReviewStateResponseSchema = z.object({
  planId: EntityIdSchema,
  decisions: z.array(HunkDecisionEntrySchema),
  // 是否存在经批量接受写入的已接受 hunk（服务端推导，刷新/重进不丢失）。
  bulkAccepted: z.boolean().default(false),
  // folder/virtual 计划或工作树已回收 → null（不假装检测过）
  mergeReadiness: PlanMergeReadinessSchema.nullable(),
  highRiskFuse: HighRiskDiffFuseReportSchema.nullable().optional(),
});
export type PlanReviewStateResponse = z.infer<typeof PlanReviewStateResponseSchema>;

export const MergePlanRequestSchema = z.object({
  strategy: MergeStrategySchema.default('merge_commit'),
  commitMessage: NonEmptyStringSchema.optional(),
  cleanupWorktrees: z.boolean().default(true),
  expectedIntegrationHeadSha: NonEmptyStringSchema.optional(),
  expectedTargetHeadSha: NonEmptyStringSchema.optional(),
  bulkAck: z.boolean().optional(),
  bulkAckFingerprint: NonEmptyStringSchema.optional(),
  forceMergeReason: NonEmptyStringSchema.optional(),
  highRiskFuseAck: z.boolean().optional(),
  highRiskFuseFingerprint: NonEmptyStringSchema.optional(),
});
export type MergePlanRequest = z.infer<typeof MergePlanRequestSchema>;
export type MergePlanRequestInput = z.input<typeof MergePlanRequestSchema>;

export const MergePlanResponseSchema = z.object({
  plan: ExecutionPlanSchema,
  mergedCommit: NonEmptyStringSchema,
  targetBranch: NonEmptyStringSchema,
  cleanedWorktreePaths: z.array(NonEmptyStringSchema),
  // M1 增量（可选默认，向后兼容）：合入时跳过的被拒 hunk 数；
  // 存在被拒 hunk 时集成工作树保留（被拒改动仍在工作树，下一轮可再处理）。
  skippedHunkCount: NonNegativeSafeIntSchema.default(0),
  retainedIntegrationWorktreePath: NonEmptyStringSchema.nullable().default(null),
});
export type MergePlanResponse = z.infer<typeof MergePlanResponseSchema>;

export const CreatePlanPrRequestSchema = z.object({
  title: NonEmptyStringSchema.optional(),
  body: z.string().optional(),
  baseBranch: NonEmptyStringSchema.optional(),
  remote: NonEmptyStringSchema.default('origin'),
  draft: z.boolean().default(false),
  cleanupWorktrees: z.boolean().default(false),
  expectedIntegrationHeadSha: NonEmptyStringSchema.optional(),
  expectedTargetHeadSha: NonEmptyStringSchema.optional(),
  bulkAck: z.boolean().optional(),
  bulkAckFingerprint: NonEmptyStringSchema.optional(),
  forceMergeReason: NonEmptyStringSchema.optional(),
  highRiskFuseAck: z.boolean().optional(),
  highRiskFuseFingerprint: NonEmptyStringSchema.optional(),
});
export type CreatePlanPrRequest = z.infer<typeof CreatePlanPrRequestSchema>;
export type CreatePlanPrRequestInput = z.input<typeof CreatePlanPrRequestSchema>;

export const CreatePlanPrResponseSchema = z.object({
  plan: ExecutionPlanSchema,
  headBranch: NonEmptyStringSchema,
  baseBranch: NonEmptyStringSchema,
  remote: NonEmptyStringSchema,
  prUrl: NonEmptyStringSchema.nullable(),
  prNumber: PositiveSafeIntSchema.nullable(),
  commandRan: NonEmptyStringSchema,
});
export type CreatePlanPrResponse = z.infer<typeof CreatePlanPrResponseSchema>;

export const PauseSubtaskRequestSchema = z.object({
  reason: NonEmptyStringSchema.optional(),
});
export type PauseSubtaskRequest = z.infer<typeof PauseSubtaskRequestSchema>;

export const ContinueSubtaskRequestSchema = z.object({
  feedback: NonEmptyStringSchema.optional(),
  prompt: NonEmptyStringSchema.optional(),
  resetSession: z.boolean().optional(),
});
export type ContinueSubtaskRequest = z.infer<typeof ContinueSubtaskRequestSchema>;

export const ReassignSubtaskRequestSchema = z
  .object({
    assigneeRosterId: EntityIdSchema.nullable().optional(),
    ephemeralSpec: EphemeralAgentSpecSchema.nullable().optional(),
    prompt: NonEmptyStringSchema.optional(),
    verifyCommand: NonEmptyStringSchema.nullable().optional(),
    keepChanges: z.boolean().default(false),
    feedback: NonEmptyStringSchema.optional(),
  })
  .superRefine((val, ctx) => {
    const hasRoster = val.assigneeRosterId !== undefined && val.assigneeRosterId !== null;
    const hasEph = val.ephemeralSpec !== undefined && val.ephemeralSpec !== null;
    if (hasRoster === hasEph) {
      ctx.addIssue({
        code: 'custom',
        path: ['assigneeRosterId'],
        message: 'Provide exactly one of assigneeRosterId or ephemeralSpec.',
      });
    }
  });
export type ReassignSubtaskRequest = z.infer<typeof ReassignSubtaskRequestSchema>;
export type ReassignSubtaskRequestInput = z.input<typeof ReassignSubtaskRequestSchema>;

export const SubtaskMutationResponseSchema = z.object({
  subtask: SubtaskSchema,
  run: SubtaskRunSchema.nullable(),
});
export type SubtaskMutationResponse = z.infer<typeof SubtaskMutationResponseSchema>;

export const MAX_SUBTASK_LOGS_TAIL_LINES = 5000;

export const GetSubtaskLogsQuerySchema = z.object({
  runId: EntityIdSchema.optional(),
  attemptNumber: PositiveIntQueryParamSchema.optional(),
  tailLines: PositiveIntQueryParamSchema.pipe(
    z.number().int().safe().min(1).max(MAX_SUBTASK_LOGS_TAIL_LINES),
  ).default(200),
});
export type GetSubtaskLogsQuery = z.infer<typeof GetSubtaskLogsQuerySchema>;
export type GetSubtaskLogsQueryInput = z.input<typeof GetSubtaskLogsQuerySchema>;

export const SUBTASK_LOG_STREAMS = ['stdout', 'stderr', 'canonical', 'verify'] as const;
export const SubtaskLogStreamSchema = z.enum(SUBTASK_LOG_STREAMS);
export type SubtaskLogStream = z.infer<typeof SubtaskLogStreamSchema>;

export const SubtaskLogEntrySchema = z.object({
  seq: PositiveSafeIntSchema,
  ts: IsoTimestampSchema,
  stream: SubtaskLogStreamSchema,
  text: z.string(),
  event: CanonicalAgentEventSchema.optional(),
});
export type SubtaskLogEntry = z.infer<typeof SubtaskLogEntrySchema>;

export const SubtaskLogsResponseSchema = z.object({
  subtaskId: EntityIdSchema,
  run: SubtaskRunSchema.nullable(),
  entries: z.array(SubtaskLogEntrySchema),
  verifyOutputTail: z.string().nullable(),
});
export type SubtaskLogsResponse = z.infer<typeof SubtaskLogsResponseSchema>;

export const PlanTraceResponseSchema = z.object({
  planId: EntityIdSchema,
  requirementCard: RequirementCardSchema.nullable(),
  clauseTraceMatrix: ClauseTraceMatrixSchema.nullable(),
  deliberateDecisions: z.array(DeliberateDecisionSchema).default([]),
});
export type PlanTraceResponse = z.infer<typeof PlanTraceResponseSchema>;

export const ListDeliberateDecisionsQuerySchema = z.object({
  status: DeliberateDecisionStatusSchema.optional(),
});
export type ListDeliberateDecisionsQuery = z.infer<typeof ListDeliberateDecisionsQuerySchema>;

export const ListDeliberateDecisionsResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  decisions: z.array(DeliberateDecisionSchema),
});
export type ListDeliberateDecisionsResponse = z.infer<typeof ListDeliberateDecisionsResponseSchema>;

export const UpsertDeliberateDecisionRequestSchema = z.object({
  decisionKey: NonEmptyStringSchema,
  title: NonEmptyStringSchema,
  rationale: z.string().default(''),
  rejectedAlternatives: z.array(NonEmptyStringSchema).default([]),
  sourceMessageIds: z.array(PositiveSafeIntSchema).default([]),
  planId: EntityIdSchema.nullable().optional(),
  requirementCardId: EntityIdSchema.nullable().optional(),
  status: DeliberateDecisionStatusSchema.default('active'),
});
export type UpsertDeliberateDecisionRequestInput = z.input<
  typeof UpsertDeliberateDecisionRequestSchema
>;

export const UpsertDeliberateDecisionResponseSchema = z.object({
  decision: DeliberateDecisionSchema,
});
export type UpsertDeliberateDecisionResponse = z.infer<
  typeof UpsertDeliberateDecisionResponseSchema
>;

export const CreateTournamentRequestSchema = z.object({
  channelId: EntityIdSchema,
  planId: EntityIdSchema.nullable().optional(),
  title: NonEmptyStringSchema,
  prompt: NonEmptyStringSchema,
  candidateAgentIds: z.array(EntityIdSchema).min(2).max(3),
  verifyCommand: NonEmptyStringSchema.nullable().optional(),
  targetBranch: NonEmptyStringSchema.optional(),
  timeoutMs: PositiveSafeIntSchema.optional(),
});
export type CreateTournamentRequestInput = z.input<typeof CreateTournamentRequestSchema>;
export const ListTournamentsResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  tournaments: z.array(PrototypeTournamentSchema),
});
export type ListTournamentsResponse = z.infer<typeof ListTournamentsResponseSchema>;
export const CreateTournamentResponseSchema = z.object({ tournament: PrototypeTournamentSchema });
export type CreateTournamentResponse = z.infer<typeof CreateTournamentResponseSchema>;
export const PromoteTournamentRequestSchema = z.object({
  candidateId: EntityIdSchema,
  commitMessage: NonEmptyStringSchema.optional(),
  highRiskFuseAck: z.boolean().optional(),
  highRiskFuseFingerprint: NonEmptyStringSchema.optional(),
});
export type PromoteTournamentRequest = z.infer<typeof PromoteTournamentRequestSchema>;
export const PromoteTournamentResponseSchema = z.object({
  tournament: PrototypeTournamentSchema,
  promotedCandidateId: EntityIdSchema,
  mergedCommit: NonEmptyStringSchema,
  targetBranch: NonEmptyStringSchema,
  recordedDecisionCount: NonNegativeSafeIntSchema,
});
export type PromoteTournamentResponse = z.infer<typeof PromoteTournamentResponseSchema>;
export const DiscardTournamentRequestSchema = z.object({ reason: NonEmptyStringSchema.optional() });
export type DiscardTournamentRequest = z.infer<typeof DiscardTournamentRequestSchema>;
export const DiscardTournamentResponseSchema = z.object({
  tournament: PrototypeTournamentSchema,
  cleanedWorktreePaths: z.array(NonEmptyStringSchema),
});
export type DiscardTournamentResponse = z.infer<typeof DiscardTournamentResponseSchema>;
