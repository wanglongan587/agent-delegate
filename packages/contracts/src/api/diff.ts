import { z } from 'zod/v4';
import {
  DiffReviewMarkSchema,
  DiffScopeSchema,
  ScopedDiffResponseSchema,
  WorktreeSnapshotSchema,
} from '../domain/diff.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';
import { WorkspaceSchema } from '../domain/workspace.js';

/** `GET /api/workspaces/:id/diff` query parameters. */
export const GetWorkspaceDiffQuerySchema = z.object({
  scope: DiffScopeSchema.optional().default('last_turn'),
  channelId: EntityIdSchema.optional(),
  planId: EntityIdSchema.optional(),
  snapshotId: EntityIdSchema.optional(),
  runId: EntityIdSchema.optional(),
  statOnly: z
    .union([
      z.boolean(),
      z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1'),
    ])
    .optional()
    .default(false),
});
export type GetWorkspaceDiffQuery = z.infer<typeof GetWorkspaceDiffQuerySchema>;
export type GetWorkspaceDiffQueryInput = z.input<typeof GetWorkspaceDiffQuerySchema>;

/** `POST /api/workspaces/:id/diff/decision` request body. */
export const DiffDecisionRequestSchema = z.object({
  diffScope: DiffScopeSchema,
  filePath: NonEmptyStringSchema,
  hunkKey: NonEmptyStringSchema.optional().default('__file__'),
  decision: z.literal('kept').nullable(),
  channelId: EntityIdSchema.optional(),
  planId: EntityIdSchema.optional(),
  snapshotId: EntityIdSchema.optional(),
});
export type DiffDecisionRequest = z.infer<typeof DiffDecisionRequestSchema>;
export type DiffDecisionRequestInput = z.input<typeof DiffDecisionRequestSchema>;

/** `POST /api/workspaces/:id/diff/decision` response body. */
export const DiffDecisionResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  mark: DiffReviewMarkSchema.nullable(),
  cleared: z.boolean(),
  diff: ScopedDiffResponseSchema,
});
export type DiffDecisionResponse = z.infer<typeof DiffDecisionResponseSchema>;

/** `POST /api/workspaces/:id/diff/revert` request body. */
export const DiffRevertRequestSchema = z.object({
  diffScope: DiffScopeSchema,
  filePath: NonEmptyStringSchema,
  hunkKey: NonEmptyStringSchema.optional().default('__file__'),
  expectedSha: z.string().min(1).optional(),
  channelId: EntityIdSchema.optional(),
  planId: EntityIdSchema.optional(),
  snapshotId: EntityIdSchema.optional(),
});
export type DiffRevertRequest = z.infer<typeof DiffRevertRequestSchema>;
export type DiffRevertRequestInput = z.input<typeof DiffRevertRequestSchema>;

/** `POST /api/workspaces/:id/diff/revert` response body. */
export const DiffRevertResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  mark: DiffReviewMarkSchema,
  revertedPaths: z.array(NonEmptyStringSchema),
  diff: ScopedDiffResponseSchema,
});
export type DiffRevertResponse = z.infer<typeof DiffRevertResponseSchema>;

/** `POST /api/workspaces/:id/diff/undo` request body. */
export const DiffUndoRequestSchema = z.object({
  diffScope: DiffScopeSchema,
  filePath: NonEmptyStringSchema,
  hunkKey: NonEmptyStringSchema.optional().default('__file__'),
  channelId: EntityIdSchema.optional(),
  planId: EntityIdSchema.optional(),
  snapshotId: EntityIdSchema.optional(),
});
export type DiffUndoRequest = z.infer<typeof DiffUndoRequestSchema>;
export type DiffUndoRequestInput = z.input<typeof DiffUndoRequestSchema>;

/** `POST /api/workspaces/:id/diff/undo` response body. */
export const DiffUndoResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  clearedMarkId: EntityIdSchema.nullable(),
  restoredPaths: z.array(NonEmptyStringSchema),
  diff: ScopedDiffResponseSchema,
});
export type DiffUndoResponse = z.infer<typeof DiffUndoResponseSchema>;

export const WORKSPACE_APPLY_MODES = [
  'merge_commit',
  'squash',
  'ff_only',
  'create_pr',
  'commit_local',
  'archive_folder',
] as const;
export const WorkspaceApplyModeSchema = z.enum(WORKSPACE_APPLY_MODES);
export type WorkspaceApplyMode = z.infer<typeof WorkspaceApplyModeSchema>;

/** `POST /api/workspaces/:id/apply` request body. */
export const WorkspaceApplyRequestSchema = z.object({
  mode: WorkspaceApplyModeSchema.optional(),
  planId: EntityIdSchema.optional(),
  channelId: EntityIdSchema.optional(),
  commitMessage: NonEmptyStringSchema.optional(),
  prTitle: NonEmptyStringSchema.optional(),
  prBody: z.string().optional(),
  baseBranch: NonEmptyStringSchema.optional(),
  remote: NonEmptyStringSchema.optional().default('origin'),
  draft: z.boolean().optional().default(false),
  cleanupWorktrees: z.boolean().optional().default(true),
  expectedIntegrationHeadSha: NonEmptyStringSchema.optional(),
  expectedTargetHeadSha: NonEmptyStringSchema.optional(),
  bulkAck: z.boolean().optional(),
  bulkAckFingerprint: NonEmptyStringSchema.optional(),
  forceMergeReason: NonEmptyStringSchema.optional(),
  highRiskFuseAck: z.boolean().optional(),
  highRiskFuseFingerprint: NonEmptyStringSchema.optional(),
});
export type WorkspaceApplyRequest = z.infer<typeof WorkspaceApplyRequestSchema>;
export type WorkspaceApplyRequestInput = z.input<typeof WorkspaceApplyRequestSchema>;

/** `POST /api/workspaces/:id/apply` response body. */
export const WorkspaceApplyResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  mode: WorkspaceApplyModeSchema,
  applied: z.boolean(),
  mergedCommit: NonEmptyStringSchema.nullable().optional(),
  targetBranch: NonEmptyStringSchema.nullable().optional(),
  prUrl: NonEmptyStringSchema.nullable().optional(),
  prNumber: PositiveSafeIntSchema.nullable().optional(),
  cleanedWorktreePaths: z.array(NonEmptyStringSchema).default([]),
  snapshotId: EntityIdSchema.nullable().optional(),
  diff: ScopedDiffResponseSchema,
});
export type WorkspaceApplyResponse = z.infer<typeof WorkspaceApplyResponseSchema>;

/** `POST /api/workspaces/:id/git-init` request body. */
export const SilentGitInitRequestSchema = z
  .object({
    defaultBranch: NonEmptyStringSchema.optional().default('main'),
    initialCommitMessage: NonEmptyStringSchema.optional().default(
      'chore: initialize git repository for isolated worktrees',
    ),
  })
  .optional();
export type SilentGitInitRequest = z.infer<typeof SilentGitInitRequestSchema>;
export type SilentGitInitRequestInput = z.input<typeof SilentGitInitRequestSchema>;

/** `POST /api/workspaces/:id/git-init` response body. */
export const SilentGitInitResponseSchema = z.object({
  workspace: WorkspaceSchema,
  initialCommit: NonEmptyStringSchema,
  defaultBranch: NonEmptyStringSchema,
});
export type SilentGitInitResponse = z.infer<typeof SilentGitInitResponseSchema>;

/** Enriched WorktreeSnapshot item returned by `GET /api/workspaces/:id/worktrees`. */
export const WorktreeSnapshotItemSchema = WorktreeSnapshotSchema.extend({
  protected: z.boolean(),
  protectedReason: z.enum(['running', 'pinned']).nullable(),
  roleTag: NonEmptyStringSchema.nullable().optional(),
  changedFilesCount: NonNegativeSafeIntSchema.default(0),
});
export type WorktreeSnapshotItem = z.infer<typeof WorktreeSnapshotItemSchema>;

/** `GET /api/workspaces/:id/worktrees` response body. */
export const WorkspaceWorktreesResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  maxSlots: PositiveSafeIntSchema,
  activeCount: NonNegativeSafeIntSchema,
  protectedCount: NonNegativeSafeIntSchema.optional(),
  reclaimableCount: NonNegativeSafeIntSchema.optional(),
  worktreeInclude: z.array(NonEmptyStringSchema),
  snapshots: z.array(WorktreeSnapshotItemSchema),
});
export type WorkspaceWorktreesResponse = z.infer<typeof WorkspaceWorktreesResponseSchema>;

/** `POST /api/workspaces/:id/worktrees/:snapId/restore` response body. */
export const RestoreWorktreeSnapshotResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  snapshot: WorktreeSnapshotSchema,
  worktreePath: NonEmptyStringSchema,
  activeCount: NonNegativeSafeIntSchema,
});
export type RestoreWorktreeSnapshotResponse = z.infer<typeof RestoreWorktreeSnapshotResponseSchema>;

/** `POST /api/channels/:id/worktree/discard` response body. */
export const DiscardChannelWorktreeResponseSchema = z.object({
  discarded: z.literal(true),
  diff: ScopedDiffResponseSchema,
});
export type DiscardChannelWorktreeResponse = z.infer<typeof DiscardChannelWorktreeResponseSchema>;
