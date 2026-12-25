import { z } from 'zod/v4';
import { DiffFileEntrySchema } from '../domain/diff.js';
import { WorkspaceKindSchema } from '../domain/enums.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';

export const FileGitStatusSchema = DiffFileEntrySchema.shape.status;
export type FileGitStatus = z.infer<typeof FileGitStatusSchema>;

export const FileEntryKindSchema = z.enum(['file', 'directory']);
export type FileEntryKind = z.infer<typeof FileEntryKindSchema>;

/** `GET /api/workspaces/:id/files/tree` query parameters. */
export const GetWorkspaceFileTreeQuerySchema = z.object({
  channelId: EntityIdSchema.optional(),
  dirPath: z.string().optional().default(''),
});
export type GetWorkspaceFileTreeQuery = z.infer<typeof GetWorkspaceFileTreeQuerySchema>;
export type GetWorkspaceFileTreeQueryInput = z.input<typeof GetWorkspaceFileTreeQuerySchema>;

export const FileTreeEntrySchema = z.object({
  name: NonEmptyStringSchema,
  relativePath: NonEmptyStringSchema,
  kind: FileEntryKindSchema,
  sizeBytes: NonNegativeSafeIntSchema.optional(),
  gitStatus: FileGitStatusSchema.nullable(),
  hasModifiedDescendant: z.boolean().optional(),
  isIgnored: z.boolean(),
});
export type FileTreeEntry = z.infer<typeof FileTreeEntrySchema>;

/** `GET /api/workspaces/:id/files/tree` response body. */
export const FileTreeResponseSchema = z.object({
  effectiveRoot: NonEmptyStringSchema.nullable(),
  workspaceKind: WorkspaceKindSchema,
  dirPath: z.string(),
  entries: z.array(FileTreeEntrySchema),
});
export type FileTreeResponse = z.infer<typeof FileTreeResponseSchema>;

/** `GET /api/workspaces/:id/files/search` query parameters. */
export const SearchWorkspaceFilesQuerySchema = z.object({
  channelId: EntityIdSchema.optional(),
  q: z.string().optional().default(''),
  limit: z
    .union([
      PositiveSafeIntSchema,
      z
        .string()
        .regex(/^\d+$/)
        .transform((v) => Number(v)),
    ])
    .pipe(PositiveSafeIntSchema.max(500))
    .optional()
    .default(100),
});
export type SearchWorkspaceFilesQuery = z.infer<typeof SearchWorkspaceFilesQuerySchema>;
export type SearchWorkspaceFilesQueryInput = z.input<typeof SearchWorkspaceFilesQuerySchema>;

export const FileSearchEntrySchema = z.object({
  name: NonEmptyStringSchema,
  relativePath: NonEmptyStringSchema,
  kind: FileEntryKindSchema,
  gitStatus: FileGitStatusSchema.nullable(),
});
export type FileSearchEntry = z.infer<typeof FileSearchEntrySchema>;

/** `GET /api/workspaces/:id/files/search` response body. */
export const FileSearchResponseSchema = z.object({
  effectiveRoot: NonEmptyStringSchema.nullable(),
  workspaceKind: WorkspaceKindSchema,
  query: z.string(),
  truncated: z.boolean(),
  entries: z.array(FileSearchEntrySchema),
});
export type FileSearchResponse = z.infer<typeof FileSearchResponseSchema>;

export const FilePreviewSourceRootSchema = z.enum([
  'subtask_worktree',
  'channel_worktree',
  'plan_integration_worktree',
  'workspace_repo',
  'inspected_external',
]);
export type FilePreviewSourceRoot = z.infer<typeof FilePreviewSourceRootSchema>;

/** `GET /api/workspaces/:id/files/content` and `/raw` query parameters. */
export const GetWorkspaceFileContentQuerySchema = z.object({
  channelId: EntityIdSchema.optional(),
  subtaskId: EntityIdSchema.optional(),
  runId: EntityIdSchema.optional(),
  path: NonEmptyStringSchema,
});
export type GetWorkspaceFileContentQuery = z.infer<typeof GetWorkspaceFileContentQuerySchema>;
export type GetWorkspaceFileContentQueryInput = z.input<typeof GetWorkspaceFileContentQuerySchema>;

export const FileContentDirectoryResponseSchema = z.object({
  kind: z.literal('directory'),
  relativePath: z.string().nullable(),
  resolvedPath: NonEmptyStringSchema,
  isExternal: z.boolean(),
  sourceRoot: FilePreviewSourceRootSchema.optional(),
  degraded: z.boolean().optional(),
});
export type FileContentDirectoryResponse = z.infer<typeof FileContentDirectoryResponseSchema>;

export const FileContentFileResponseSchema = z.object({
  kind: z.literal('file'),
  relativePath: z.string().nullable(),
  displayPath: NonEmptyStringSchema,
  resolvedPath: NonEmptyStringSchema,
  isExternal: z.boolean(),
  exists: z.boolean(),
  isDeleted: z.boolean(),
  isBinary: z.boolean(),
  mimeType: NonEmptyStringSchema,
  sizeBytes: NonNegativeSafeIntSchema,
  truncated: z.boolean(),
  content: z.string().nullable(),
  diskSha256: z.string().nullable(),
  gitStatus: FileGitStatusSchema.nullable(),
  sourceRoot: FilePreviewSourceRootSchema.optional(),
  degraded: z.boolean().optional(),
  totalLines: NonNegativeSafeIntSchema.optional(),
});
export type FileContentFileResponse = z.infer<typeof FileContentFileResponseSchema>;

/** `GET /api/workspaces/:id/files/content` response body. */
export const FileContentResponseSchema = z.discriminatedUnion('kind', [
  FileContentDirectoryResponseSchema,
  FileContentFileResponseSchema,
]);
export type FileContentResponse = z.infer<typeof FileContentResponseSchema>;
