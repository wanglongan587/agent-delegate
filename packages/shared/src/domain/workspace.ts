import { z } from 'zod/v4';
import { DEFAULT_TRUST_MODE, TrustModeSchema, WorkspaceKindSchema } from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  RepoRelativeAllowPathSchema,
} from './primitives.js';

/**
 * Workspace — top-level collaboration container (Git repo-bound, local folder, or repo-less discussion space).
 */
export const WorkspaceSchema = z
  .object({
    id: EntityIdSchema,
    name: NonEmptyStringSchema,
    kind: WorkspaceKindSchema.default('git'),
    repoPath: NonEmptyStringSchema.nullable(),
    defaultBranch: NonEmptyStringSchema.nullable(),
    gitHeadState: z.enum(['branch', 'detached', 'unborn', 'not_git', 'error']).optional(),
    currentBranch: NonEmptyStringSchema.nullable().optional(),
    gitHeadSha: NonEmptyStringSchema.nullable().optional(),
    defaultTrustMode: TrustModeSchema.default(DEFAULT_TRUST_MODE),
    worktreeInitHook: NonEmptyStringSchema.nullable(),
    worktreeInclude: z.array(NonEmptyStringSchema).default([]),
    memoryPath: NonEmptyStringSchema.nullable(),
    linkedRepoDocPaths: z.array(RepoRelativeAllowPathSchema).default([]),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .superRefine((ws, ctx) => {
    if (ws.repoPath === null) {
      if (ws.defaultBranch !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultBranch'],
          message: 'defaultBranch must be null for a repo-less Workspace (repoPath === null).',
        });
      }
      if (ws.worktreeInitHook !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['worktreeInitHook'],
          message: 'worktreeInitHook must be null for a repo-less Workspace (repoPath === null).',
        });
      }
      if (ws.linkedRepoDocPaths.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['linkedRepoDocPaths'],
          message:
            'linkedRepoDocPaths must be empty for a repo-less Workspace (repoPath === null).',
        });
      }
    }
  });
export type Workspace = z.infer<typeof WorkspaceSchema>;

/**
 * WorkspaceMemory — plain-text Markdown domain conventions and architectural decisions for a Workspace.
 */
export const WorkspaceMemorySchema = z.object({
  workspaceId: EntityIdSchema,
  filePath: NonEmptyStringSchema,
  contentMarkdown: z.string(),
  syncedRepoDocPath: RepoRelativeAllowPathSchema.nullable(),
  updatedAt: IsoDateTimeSchema,
});
export type WorkspaceMemory = z.infer<typeof WorkspaceMemorySchema>;
