import { z } from 'zod/v4';
import {
  DiffReviewDecisionSchema,
  ExecutionPlanStatusSchema,
  WorkspaceKindSchema,
  WorktreeSnapshotStateSchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
} from './primitives.js';

export const DiffScopeSchema = z.union([
  z.literal('last_turn'),
  z.literal('all_plan'),
  z.literal('working_tree'),
  z.string().regex(/^role:[A-Za-z0-9_-]{1,16}$/),
]);
export type DiffScope = z.infer<typeof DiffScopeSchema>;

export const TurnFsSnapshotSchema = z.object({
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  channelId: EntityIdSchema.nullable(),
  runId: EntityIdSchema.nullable(),
  roleCode: NonEmptyStringSchema.nullable(),
  kind: z.enum(['git_tree', 'folder_snapshot']),
  treeOid: NonEmptyStringSchema.nullable(),
  backupDir: NonEmptyStringSchema.nullable(),
  baselineManifestJson: z.string().default('[]'),
  changedFilesJson: z.string().default('[]'),
  rolledBackAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
});
export type TurnFsSnapshot = z.infer<typeof TurnFsSnapshotSchema>;

export const WorktreeSnapshotSchema = z.object({
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  planId: EntityIdSchema.nullable(),
  channelId: EntityIdSchema.nullable(),
  worktreePath: NonEmptyStringSchema,
  baseCommit: NonEmptyStringSchema,
  headCommit: NonEmptyStringSchema.nullable(),
  snapshotRef: NonEmptyStringSchema.nullable(),
  branchName: NonEmptyStringSchema.nullable(),
  state: WorktreeSnapshotStateSchema,
  lastUsedAt: IsoDateTimeSchema,
  createdAt: IsoDateTimeSchema,
});
export type WorktreeSnapshot = z.infer<typeof WorktreeSnapshotSchema>;

export const DiffReviewMarkSchema = z.object({
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  diffScope: DiffScopeSchema,
  filePath: NonEmptyStringSchema,
  hunkKey: NonEmptyStringSchema,
  decision: DiffReviewDecisionSchema,
  undoPayloadJson: z.string().nullable(),
  updatedAt: IsoDateTimeSchema,
});
export type DiffReviewMark = z.infer<typeof DiffReviewMarkSchema>;

export const DiffHunkLineSchema = z.object({
  kind: z.enum(['context', 'add', 'remove']),
  oldLineNo: z.number().int().nullable(),
  newLineNo: z.number().int().nullable(),
  content: z.string(),
});
export type DiffHunkLine = z.infer<typeof DiffHunkLineSchema>;

export const DiffHunkSchema = z.object({
  hunkKey: NonEmptyStringSchema,
  oldStart: NonNegativeSafeIntSchema,
  oldLines: NonNegativeSafeIntSchema,
  newStart: NonNegativeSafeIntSchema,
  newLines: NonNegativeSafeIntSchema,
  header: z.string(),
  lines: z.array(DiffHunkLineSchema),
  decision: DiffReviewDecisionSchema.nullable().optional().default(null),
});
export type DiffHunk = z.infer<typeof DiffHunkSchema>;

export const DiffFileEntrySchema = z.object({
  filePath: NonEmptyStringSchema,
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']),
  oldPath: NonEmptyStringSchema.nullable(),
  additions: NonNegativeSafeIntSchema,
  deletions: NonNegativeSafeIntSchema,
  isBinary: z.boolean().default(false),
  tooLarge: z.boolean().optional().default(false),
  skippedReason: NonEmptyStringSchema.nullable().optional(),
  diskSha256: z.string().nullable().optional(),
  eolChanged: z.boolean().optional(),
  trailingNewlineChanged: z.boolean().optional(),
  hunks: z.array(DiffHunkSchema),
  fileDecision: DiffReviewDecisionSchema.nullable().default(null),
});
export type DiffFileEntry = z.infer<typeof DiffFileEntrySchema>;

export const ScopedDiffResponseSchema = z.object({
  workspaceId: EntityIdSchema,
  workspaceKind: WorkspaceKindSchema,
  scope: DiffScopeSchema,
  scopeLabel: NonEmptyStringSchema,
  totalAdditions: NonNegativeSafeIntSchema,
  totalDeletions: NonNegativeSafeIntSchema,
  files: z.array(DiffFileEntrySchema),
  generatedAt: IsoDateTimeSchema,
  targetPath: NonEmptyStringSchema.nullable().optional(),
  availableRoleCodes: z.array(NonEmptyStringSchema).default([]),
  activePlanId: EntityIdSchema.nullable().optional(),
  planStatus: ExecutionPlanStatusSchema.nullable().optional(),
  targetBranch: NonEmptyStringSchema.nullable().optional(),
  canApply: z.boolean().optional(),
  snapshotId: EntityIdSchema.nullable().optional(),
  truncated: z.boolean().optional().default(false),
});
export type ScopedDiffResponse = z.infer<typeof ScopedDiffResponseSchema>;
