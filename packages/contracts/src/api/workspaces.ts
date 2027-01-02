import { z } from 'zod/v4';
import { DEFAULT_TRUST_MODE, TrustModeSchema, WorkspaceKindSchema } from '../domain/enums.js';
import {
  EntityIdSchema,
  MemoryMarkdownSchema,
  NonEmptyStringSchema,
  RepoRelativeAllowPathSchema,
} from '../domain/primitives.js';
import { WorkspaceMemorySchema, WorkspaceSchema } from '../domain/workspace.js';

export const CreateWorkspaceRequestSchema = z
  .object({
    name: NonEmptyStringSchema.optional(),
    path: NonEmptyStringSchema.optional(),
    kind: WorkspaceKindSchema.optional(),
    repoPath: NonEmptyStringSchema.nullable().optional(),
    defaultBranch: NonEmptyStringSchema.nullable().optional(),
    defaultTrustMode: TrustModeSchema.default(DEFAULT_TRUST_MODE),
    worktreeInitHook: NonEmptyStringSchema.nullable().optional(),
    worktreeInclude: z.array(NonEmptyStringSchema).optional(),
    linkedRepoDocPaths: z.array(RepoRelativeAllowPathSchema).default([]),
  })
  .superRefine((ws, ctx) => {
    if (ws.path === undefined && ws.name === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: 'Either name or path must be provided to create a Workspace.',
      });
    }
    if (
      ws.path !== undefined &&
      ws.repoPath !== undefined &&
      ws.repoPath !== null &&
      ws.path !== ws.repoPath
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['path'],
        message: 'path and repoPath conflict; supply path only for zero-config import.',
      });
    }
    if (
      ws.kind === 'virtual' &&
      (ws.path !== undefined || (ws.repoPath !== undefined && ws.repoPath !== null))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['kind'],
        message: 'Virtual workspace cannot specify path or repoPath.',
      });
    }
    if (ws.kind === 'folder' && ws.defaultBranch !== undefined && ws.defaultBranch !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultBranch'],
        message: 'defaultBranch must be null/omitted for a non-Git folder Workspace.',
      });
    }
    const isRepoLess =
      ws.path === undefined &&
      (ws.repoPath === undefined || ws.repoPath === null) &&
      ws.kind !== 'folder';
    if (isRepoLess) {
      if (ws.defaultBranch !== undefined && ws.defaultBranch !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultBranch'],
          message: 'defaultBranch must be null/omitted for a repo-less Workspace.',
        });
      }
      if (ws.worktreeInitHook !== undefined && ws.worktreeInitHook !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['worktreeInitHook'],
          message: 'worktreeInitHook must be null/omitted for a repo-less Workspace.',
        });
      }
      if (ws.linkedRepoDocPaths.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['linkedRepoDocPaths'],
          message: 'linkedRepoDocPaths must be empty for a repo-less Workspace.',
        });
      }
    }
  });
export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequestSchema>;

export const UpdateWorkspaceRequestSchema = z
  .object({
    name: NonEmptyStringSchema.optional(),
    kind: WorkspaceKindSchema.optional(),
    repoPath: NonEmptyStringSchema.nullable().optional(),
    defaultBranch: NonEmptyStringSchema.nullable().optional(),
    defaultTrustMode: TrustModeSchema.optional(),
    worktreeInitHook: NonEmptyStringSchema.nullable().optional(),
    worktreeInclude: z.array(NonEmptyStringSchema).optional(),
    linkedRepoDocPaths: z.array(RepoRelativeAllowPathSchema).optional(),
  })
  .superRefine((patch, ctx) => {
    if (!Object.values(patch).some((v) => v !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one field must be provided to update a Workspace.',
      });
      return;
    }
    if (patch.repoPath === null) {
      if (patch.defaultBranch !== undefined && patch.defaultBranch !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultBranch'],
          message: 'defaultBranch must be null/omitted when clearing repoPath.',
        });
      }
      if (patch.worktreeInitHook !== undefined && patch.worktreeInitHook !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['worktreeInitHook'],
          message: 'worktreeInitHook must be null/omitted when clearing repoPath.',
        });
      }
      if (patch.linkedRepoDocPaths !== undefined && patch.linkedRepoDocPaths.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['linkedRepoDocPaths'],
          message: 'linkedRepoDocPaths must be empty when clearing repoPath.',
        });
      }
    }
  });
export type UpdateWorkspaceRequest = z.infer<typeof UpdateWorkspaceRequestSchema>;

export const WorkspaceResponseSchema = z.object({
  workspace: WorkspaceSchema,
});
export type WorkspaceResponse = z.infer<typeof WorkspaceResponseSchema>;

export const ListWorkspacesResponseSchema = z.object({
  memoryConflicts: z
    .array(z.object({ workspaceId: EntityIdSchema, entryId: EntityIdSchema }))
    .optional(),
  workspaces: z.array(WorkspaceSchema),
});
export type ListWorkspacesResponse = z.infer<typeof ListWorkspacesResponseSchema>;

export const DeleteWorkspaceResponseSchema = z.object({
  id: EntityIdSchema,
  deleted: z.literal(true),
});
export type DeleteWorkspaceResponse = z.infer<typeof DeleteWorkspaceResponseSchema>;

export const WorkspaceMemoryResponseSchema = z.object({
  memory: WorkspaceMemorySchema,
});
export type WorkspaceMemoryResponse = z.infer<typeof WorkspaceMemoryResponseSchema>;

export const UpdateWorkspaceMemoryRequestSchema = z.object({
  contentMarkdown: MemoryMarkdownSchema,
  syncedRepoDocPath: RepoRelativeAllowPathSchema.nullable().optional(),
});
export type UpdateWorkspaceMemoryRequest = z.infer<typeof UpdateWorkspaceMemoryRequestSchema>;

export const WORKSPACE_MEMORY_SYNC_DIRECTIONS = ['from_repo', 'to_repo'] as const;
export const WorkspaceMemorySyncDirectionSchema = z.enum(WORKSPACE_MEMORY_SYNC_DIRECTIONS);
export type WorkspaceMemorySyncDirection = z.infer<typeof WorkspaceMemorySyncDirectionSchema>;

export const SyncWorkspaceMemoryRequestSchema = z.object({
  direction: WorkspaceMemorySyncDirectionSchema,
  repoDocPath: RepoRelativeAllowPathSchema.optional(),
  linkPath: z.boolean().default(true),
});
export type SyncWorkspaceMemoryRequest = z.infer<typeof SyncWorkspaceMemoryRequestSchema>;

export const SyncWorkspaceMemoryResponseSchema = z.object({
  memory: WorkspaceMemorySchema,
  workspace: WorkspaceSchema,
  direction: WorkspaceMemorySyncDirectionSchema,
  repoDocPath: RepoRelativeAllowPathSchema,
});
export type SyncWorkspaceMemoryResponse = z.infer<typeof SyncWorkspaceMemoryResponseSchema>;
