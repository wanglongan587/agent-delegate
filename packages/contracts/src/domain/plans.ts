import { z } from 'zod/v4';
import { EphemeralAgentSpecSchema } from './agents.js';
import {
  AdapterIdSchema,
  ExecutionPlanStatusSchema,
  SubtaskRunStatusSchema,
  SubtaskStatusSchema,
  TurnFailureReasonSchema,
  WorktreeBaselineModeSchema,
  WorktreeStatusSchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  RepoRelativeAllowPathSchema,
  SafeCliSessionIdSchema,
  SafeIntSchema,
} from './primitives.js';
import { ClauseTraceMatrixSchema } from './requirement-card.js';

export const VerificationGateStatusSchema = z.enum(['passed', 'failed', 'skipped', 'not_run']);
export type VerificationGateStatus = z.infer<typeof VerificationGateStatusSchema>;
export const VerificationTaskKindSchema = z.enum([
  'bugfix',
  'feature',
  'refactor_untested',
  'docs_or_config',
]);
export type VerificationTaskKind = z.infer<typeof VerificationTaskKindSchema>;

const StrArr = () => z.array(RepoRelativeAllowPathSchema).default([]);
export const RedCheckReceiptSchema = z.object({
  status: VerificationGateStatusSchema,
  taskKind: VerificationTaskKindSchema,
  baseRef: NonEmptyStringSchema.nullable().default(null),
  testFiles: StrArr(),
  inlineSkippedFiles: StrArr(),
  exitCode: SafeIntSchema.nullable().default(null),
  reason: z.string(),
  outputTail: z.string().default(''),
});
export type RedCheckReceipt = z.infer<typeof RedCheckReceiptSchema>;

export const HoldoutSuiteReceiptSchema = z.object({
  status: VerificationGateStatusSchema,
  suiteDir: z.string().nullable().default(null),
  exitCode: SafeIntSchema.nullable().default(null),
  reason: z.string(),
  outputTail: z.string().default(''),
});
export type HoldoutSuiteReceipt = z.infer<typeof HoldoutSuiteReceiptSchema>;

export const CharacterizationReceiptSchema = z.object({
  status: VerificationGateStatusSchema,
  baselineDir: z.string().nullable().default(null),
  totalSnapshots: NonNegativeSafeIntSchema.default(0),
  mismatches: z.array(z.string()).default([]),
  reason: z.string(),
});
export type CharacterizationReceipt = z.infer<typeof CharacterizationReceiptSchema>;

export const AdversarialReviewReceiptSchema = z.object({
  reviewedHead: NonEmptyStringSchema.optional(),
  status: VerificationGateStatusSchema,
  round: NonNegativeSafeIntSchema.default(0),
  earlyStopped: z.boolean().default(false),
  reviewerFamilies: z.array(NonEmptyStringSchema).default([]),
  summary: z.string().default(''),
});
export type AdversarialReviewReceipt = z.infer<typeof AdversarialReviewReceiptSchema>;

export const BrowserReceiptScreenshotSchema = z.object({
  baselinePath: z.string().nullable().default(null),
  actualPath: z.string().nullable().default(null),
  diffPath: z.string().nullable().default(null),
  mismatchRatio: z.number().min(0).max(1).nullable().default(null),
  diffPixels: NonNegativeSafeIntSchema.nullable().default(null),
  totalPixels: NonNegativeSafeIntSchema.nullable().default(null),
  threshold: z.number().min(0).max(1).nullable().default(null),
  sha256: z.string().nullable().default(null),
  width: PositiveSafeIntSchema.nullable().default(null),
  height: PositiveSafeIntSchema.nullable().default(null),
  bytes: NonNegativeSafeIntSchema.nullable().default(null),
});
export type BrowserReceiptScreenshot = z.infer<typeof BrowserReceiptScreenshotSchema>;

export const BrowserReceiptSchema = z.object({
  status: VerificationGateStatusSchema,
  targetUrl: z.string().nullable().default(null),
  route: z.string().nullable().default(null),
  consoleErrorCount: NonNegativeSafeIntSchema.default(0),
  pageErrorCount: NonNegativeSafeIntSchema.default(0),
  httpErrorCount: NonNegativeSafeIntSchema.default(0),
  screenshot: BrowserReceiptScreenshotSchema.nullable().default(null),
  reason: z.string(),
  durationMs: NonNegativeSafeIntSchema.nullable().default(null),
});
export type BrowserReceipt = z.infer<typeof BrowserReceiptSchema>;

export const VerificationEvidenceBundleSchema = z.object({
  taskKind: VerificationTaskKindSchema,
  redCheck: RedCheckReceiptSchema,
  holdoutSuite: HoldoutSuiteReceiptSchema,
  characterization: CharacterizationReceiptSchema,
  adversarialReview: AdversarialReviewReceiptSchema.optional(),
  browserReceipt: BrowserReceiptSchema.optional(),
  recordedAt: IsoDateTimeSchema,
});
export type VerificationEvidenceBundle = z.infer<typeof VerificationEvidenceBundleSchema>;

/**
 * IntegrationWorktree — isolated convergence worktree (`integration/<plan-id>`) belonging to an ExecutionPlan.
 */
export const IntegrationWorktreeSchema = z
  .object({
    planId: EntityIdSchema,
    workspaceId: EntityIdSchema,
    repoPath: NonEmptyStringSchema,
    targetBranch: NonEmptyStringSchema,
    baseRef: NonEmptyStringSchema,
    baselineMode: WorktreeBaselineModeSchema,
    dirtySnapshotCommit: NonEmptyStringSchema.nullable(),
    branchName: NonEmptyStringSchema,
    worktreePath: NonEmptyStringSchema,
    status: WorktreeStatusSchema,
    createdAt: IsoDateTimeSchema,
    cleanedAt: IsoDateTimeSchema.nullable(),
  })
  .superRefine((wt, ctx) => {
    if (wt.baselineMode === 'dirty_snapshot' && wt.dirtySnapshotCommit === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['dirtySnapshotCommit'],
        message: 'dirtySnapshotCommit is required when baselineMode is "dirty_snapshot".',
      });
    }
    if (wt.baselineMode === 'clean_head' && wt.dirtySnapshotCommit !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['dirtySnapshotCommit'],
        message: 'dirtySnapshotCommit must be null when baselineMode is "clean_head".',
      });
    }
  });
export type IntegrationWorktree = z.infer<typeof IntegrationWorktreeSchema>;

/**
 * ExecutionPlan — directed acyclic task graph proposed by a Planner and confirmed by the user.
 */
export const ExecutionPlanSchema = z
  .object({
    id: EntityIdSchema,
    workspaceId: EntityIdSchema,
    plannerChannelId: EntityIdSchema,
    requirementCardId: EntityIdSchema.nullable(),
    plannerAgentId: EntityIdSchema,
    title: NonEmptyStringSchema,
    summary: NonEmptyStringSchema,
    status: ExecutionPlanStatusSchema,
    targetBranch: NonEmptyStringSchema.nullable(),
    baseRef: NonEmptyStringSchema.nullable(),
    baselineMode: WorktreeBaselineModeSchema.nullable(),
    dirtySnapshotCommit: NonEmptyStringSchema.nullable(),
    integrationBranch: NonEmptyStringSchema.nullable(),
    integrationWorktreePath: NonEmptyStringSchema.nullable(),
    deliverySummary: z.string().nullable(),
    verificationNotes: z.string().nullable(),
    verificationEvidence: VerificationEvidenceBundleSchema.nullable().optional(),
    clauseTraceMatrix: ClauseTraceMatrixSchema.nullable().optional(),
    prUrl: NonEmptyStringSchema.nullable().optional(),
    prNumber: PositiveSafeIntSchema.nullable().optional(),
    previousPlanId: EntityIdSchema.nullable().optional(),
    approvedAt: IsoDateTimeSchema.nullable(),
    mergedAt: IsoDateTimeSchema.nullable(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .superRefine((plan, ctx) => {
    if (plan.baselineMode === 'dirty_snapshot' && plan.dirtySnapshotCommit === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['dirtySnapshotCommit'],
        message: 'dirtySnapshotCommit is required when baselineMode is "dirty_snapshot".',
      });
    }
    if (plan.baselineMode !== 'dirty_snapshot' && plan.dirtySnapshotCommit !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['dirtySnapshotCommit'],
        message: 'dirtySnapshotCommit must be null unless baselineMode is "dirty_snapshot".',
      });
    }
  });
export type ExecutionPlan = z.infer<typeof ExecutionPlanSchema>;

/**
 * SubtaskWorktree — isolated Git worktree (`subtask/<plan-id>/<subtask-id>`) cut from the IntegrationWorktree.
 */
export const SubtaskWorktreeSchema = z.object({
  subtaskId: EntityIdSchema,
  planId: EntityIdSchema,
  integrationBranch: NonEmptyStringSchema,
  baseCommit: NonEmptyStringSchema,
  branchName: NonEmptyStringSchema,
  worktreePath: NonEmptyStringSchema,
  allowPaths: z.array(RepoRelativeAllowPathSchema),
  status: WorktreeStatusSchema,
  createdAt: IsoDateTimeSchema,
  cleanedAt: IsoDateTimeSchema.nullable(),
});
export type SubtaskWorktree = z.infer<typeof SubtaskWorktreeSchema>;

/**
 * Subtask — minimal dispatch and verification unit within an ExecutionPlan DAG.
 */
export const SubtaskSchema = z
  .object({
    id: EntityIdSchema,
    planId: EntityIdSchema,
    title: NonEmptyStringSchema,
    prompt: NonEmptyStringSchema,
    dependsOn: z.array(EntityIdSchema).default([]),
    assigneeRosterId: EntityIdSchema.nullable(),
    ephemeralSpec: EphemeralAgentSpecSchema.nullable(),
    allowPaths: z.array(RepoRelativeAllowPathSchema).default([]),
    readonlyPaths: z.array(RepoRelativeAllowPathSchema).default([]).optional(),
    clauseIds: z.array(EntityIdSchema).default([]).optional(),
    verifyCommand: NonEmptyStringSchema.nullable(),
    optional: z.boolean().default(false),
    status: SubtaskStatusSchema,
    baseCommit: NonEmptyStringSchema.nullable(),
    subtaskBranch: NonEmptyStringSchema.nullable(),
    subtaskWorktreePath: NonEmptyStringSchema.nullable(),
    cliSessionId: SafeCliSessionIdSchema.nullable(),
    sandboxPath: NonEmptyStringSchema.nullable(),
    latestSummary: z.string().nullable(),
    latestReviewFeedback: z.string().nullable(),
    mergedCommit: NonEmptyStringSchema.nullable(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .superRefine((st, ctx) => {
    const hasRoster = st.assigneeRosterId !== null;
    const hasEphemeral = st.ephemeralSpec !== null;
    if (hasRoster === hasEphemeral) {
      ctx.addIssue({
        code: 'custom',
        path: ['assigneeRosterId'],
        message: 'Exactly one of assigneeRosterId or ephemeralSpec must be non-null.',
      });
    }
    if (st.dependsOn.includes(st.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['dependsOn'],
        message: `Subtask "${st.id}" cannot depend on itself.`,
      });
    }
    if (new Set(st.dependsOn).size !== st.dependsOn.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['dependsOn'],
        message: `Subtask "${st.id}" contains duplicate dependency IDs in dependsOn.`,
      });
    }
  });
export type Subtask = z.infer<typeof SubtaskSchema>;

/**
 * SubtaskRun — single execution attempt of a Subtask in `subtask_runs`.
 */
export const SubtaskRunSchema = z.object({
  id: EntityIdSchema,
  subtaskId: EntityIdSchema,
  processRunId: EntityIdSchema.nullable(),
  attemptNumber: PositiveSafeIntSchema,
  adapterId: AdapterIdSchema,
  cliSessionId: SafeCliSessionIdSchema.nullable(),
  status: SubtaskRunStatusSchema,
  summary: z.string().nullable(),
  verifyExitCode: SafeIntSchema.nullable(),
  verifyOutputTail: z.string().nullable(),
  outOfScopePaths: z.array(NonEmptyStringSchema).default([]),
  reviewerFeedback: z.string().nullable(),
  failureReason: TurnFailureReasonSchema.nullable(),
  errorMessage: z.string().nullable(),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema.nullable(),
});
export type SubtaskRun = z.infer<typeof SubtaskRunSchema>;

export const DELIBERATE_DECISION_STATUSES = ['active', 'superseded'] as const;
export const DeliberateDecisionStatusSchema = z.enum(DELIBERATE_DECISION_STATUSES);
export type DeliberateDecisionStatus = z.infer<typeof DeliberateDecisionStatusSchema>;

export const DeliberateDecisionSchema = z.object({
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  planId: EntityIdSchema.nullable().default(null),
  requirementCardId: EntityIdSchema.nullable().default(null),
  decisionKey: NonEmptyStringSchema,
  title: NonEmptyStringSchema,
  rationale: z.string().default(''),
  rejectedAlternatives: z.array(NonEmptyStringSchema).default([]),
  sourceMessageIds: z.array(PositiveSafeIntSchema).default([]),
  status: DeliberateDecisionStatusSchema.default('active'),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type DeliberateDecision = z.infer<typeof DeliberateDecisionSchema>;

export const TournamentStatusSchema = z.enum(['running', 'ready', 'promoted', 'discarded']);
export const TournamentCandidateStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'aborted',
]);
const OptStr = z.string().nullable().default(null);
const OptId = EntityIdSchema.nullable().default(null);
const OptNe = NonEmptyStringSchema.nullable().default(null);
const ZeroInt = NonNegativeSafeIntSchema.default(0);

export const TournamentCandidateSchema = z.object({
  candidateId: EntityIdSchema,
  rosterAgentId: EntityIdSchema,
  displayName: NonEmptyStringSchema,
  adapterId: AdapterIdSchema,
  model: OptNe,
  modelFamily: NonEmptyStringSchema,
  worktreePath: OptNe,
  branchName: OptNe,
  baseCommit: OptNe,
  headCommit: OptNe,
  runId: OptId,
  status: TournamentCandidateStatusSchema.default('pending'),
  durationMs: NonNegativeSafeIntSchema.nullable().default(null),
  additions: ZeroInt,
  deletions: ZeroInt,
  netLines: SafeIntSchema.default(0),
  filesChanged: ZeroInt,
  verifyExitCode: SafeIntSchema.nullable().default(null),
  verifyOutputTail: OptStr,
  diffSummary: z.string().default(''),
  unifiedDiff: OptStr,
  summary: OptStr,
  errorMessage: OptStr,
  highRiskFuseTriggered: z.boolean().default(false),
});
export type TournamentCandidate = z.infer<typeof TournamentCandidateSchema>;

export const PrototypeTournamentSchema = z.object({
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  channelId: EntityIdSchema,
  planId: OptId,
  title: NonEmptyStringSchema,
  prompt: NonEmptyStringSchema,
  baseRef: NonEmptyStringSchema,
  status: TournamentStatusSchema,
  candidates: z.array(TournamentCandidateSchema).default([]),
  winnerCandidateId: OptId,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type PrototypeTournament = z.infer<typeof PrototypeTournamentSchema>;
