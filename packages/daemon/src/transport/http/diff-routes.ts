import {
  DiffDecisionRequestSchema,
  DiffDecisionResponseSchema,
  DiffRevertRequestSchema,
  DiffRevertResponseSchema,
  DiffUndoRequestSchema,
  DiffUndoResponseSchema,
  DiscardChannelWorktreeResponseSchema,
  EntityIdSchema,
  GetWorkspaceDiffQuerySchema,
  RestoreWorktreeSnapshotResponseSchema,
  ScopedDiffResponseSchema,
  SilentGitInitRequestSchema,
  SilentGitInitResponseSchema,
  type WorkspaceApplyRequest,
  WorkspaceApplyRequestSchema,
  WorkspaceApplyResponseSchema,
  WorkspaceWorktreesResponseSchema,
} from '@agent-delegate/contracts';
import type { z } from 'zod/v4';
import { StateRootSecurityError } from '../../config/index.js';
import type {
  DiffRevertServicePort as DiffRevertService,
  WorktreeSnapshotServicePort as WorktreeSnapshotService,
} from '../../ports/worktree.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { WorkspaceService } from '../../application/workspaces/index.js';
import { HttpRequestError } from './http-utils.js';
import type { DaemonRequestContext, DaemonRouteDefinition, DaemonRouteHandler } from './types.js';

export interface V4DiffRouteDeps {
  readonly diffRevert: Pick<
    DiffRevertService,
    'getScopedDiff' | 'markDecision' | 'revertDiff' | 'undoRevert' | 'applyWorkspaceChanges'
  > &
    Partial<Pick<DiffRevertService, 'discardChannelWorktree'>>;
  readonly workspaces: Pick<WorkspaceService, 'silentGitInit'>;
  readonly worktreeSnapshots: Pick<
    WorktreeSnapshotService,
    'listWorkspaceWorktrees' | 'restoreWorktreeSnapshot'
  >;
  /** Optional pre-cleanup hook to release persistent CLI session CWD locks before worktree removal on Windows. */
  readonly onBeforeApplyCleanup?: (
    workspaceId: string,
    request: WorkspaceApplyRequest,
  ) => Promise<void> | void;
  readonly defaultBodyMaxBytes?: number;
  readonly smallBodyMaxBytes?: number;
}

const DEFAULT_V4_DIFF_BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_SMALL_BODY_MAX_BYTES = 64 * 1024; // 64 KiB

const CLIENT_SECURITY_CODES = new Set([
  'INVALID_PATH',
  'SYMLINK_REJECTED',
  'NOT_A_DIRECTORY',
  'NOT_A_REGULAR_FILE',
  'WRONG_OWNER',
]);

const STATUS_503_CODES = new Set(['GIT_NOT_INSTALLED']);

const STATUS_409_CODES = new Set([
  'ALREADY_GIT_REPO',
  'ACTIVE_RUN_IN_PROGRESS',
  'FILE_ALREADY_REVERTED',
  'REVERT_CONFLICT',
  'UNDO_CONFLICT',
  'DIRTY_WORKING_TREE',
  'MERGE_CONFLICT',
  'WORKTREE_CLEANED',
  'WORKTREE_NOT_ON_DISK',
  'MARK_IS_REVERTED',
  'SNAPSHOT_NOT_RESTORABLE',
  'INVALID_UNDO_PAYLOAD',
  'INVALID_PLAN_STATUS',
]);

const STATUS_404_CODES = new Set([
  'NOT_FOUND',
  'HUNK_NOT_FOUND',
  'WORKSPACE_NOT_FOUND',
  'SNAPSHOT_NOT_FOUND',
  'DIFF_FILE_NOT_FOUND',
  'REVERT_MARK_NOT_FOUND',
  'PLAN_NOT_FOUND',
  'SUBTASK_NOT_FOUND',
]);

const STATUS_400_CODES = new Set([
  'BINARY_FILE_UNSUPPORTED',
  'TOO_LARGE_UNSUPPORTED',
  'INVALID_QUERY',
  'INVALID_BODY',
  'INVALID_ID',
  'INVALID_PATH',
  'INVALID_APPLY_MODE',
  'INVALID_CHANNEL_MODE',
  'INVALID_CHANNEL_TYPE',
  'NOT_GIT_BOUND',
  'SYMLINK_REJECTED',
]);

function resolveServiceErrorStatus(code: string, fallbackStatusCode: number): number {
  if (STATUS_503_CODES.has(code)) {
    return 503;
  }
  if (STATUS_409_CODES.has(code)) {
    return 409;
  }
  if (STATUS_404_CODES.has(code) || code.endsWith('_NOT_FOUND')) {
    return 404;
  }
  if (STATUS_400_CODES.has(code)) {
    return 400;
  }
  return fallbackStatusCode;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapV4DiffError(err: unknown): never {
  if (err instanceof HttpRequestError) {
    throw err;
  }
  if (err instanceof DaemonServiceError) {
    throw new HttpRequestError(
      resolveServiceErrorStatus(err.code, err.statusCode),
      err.code,
      err.message,
      {
        ...(err.details !== undefined ? { details: err.details } : {}),
        cause: err,
      },
    );
  }
  if (err instanceof WorktreeManagerError) {
    throw new HttpRequestError(
      resolveServiceErrorStatus(err.code, err.statusCode),
      err.code,
      err.message,
      {
        ...(err.details !== undefined ? { details: err.details } : {}),
        cause: err,
      },
    );
  }
  if (err instanceof StateRootSecurityError && CLIENT_SECURITY_CODES.has(err.code)) {
    throw new HttpRequestError(400, err.code, err.message, {
      ...(err.targetPath !== undefined ? { details: { targetPath: err.targetPath } } : {}),
      cause: err,
    });
  }
  throw err;
}

function wrapHandler(fn: (ctx: DaemonRequestContext) => Promise<void> | void): DaemonRouteHandler {
  return async (ctx) => {
    try {
      await fn(ctx);
    } catch (err) {
      mapV4DiffError(err);
    }
  };
}

function parseWithSchema<T>(
  schema: z.ZodType<T>,
  rawInput: unknown,
  code: string,
  label: string,
): T {
  const parsed = schema.safeParse(rawInput);
  if (!parsed.success) {
    throw new HttpRequestError(400, code, `Invalid ${label}.`, {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

function requireParamId(ctx: DaemonRequestContext, name: string, label: string): string {
  return parseWithSchema(EntityIdSchema, ctx.params[name] ?? '', 'INVALID_ID', `${label} id`);
}

function ensureUniqueQueryParams(searchParams: URLSearchParams, keys: readonly string[]): void {
  for (const key of keys) {
    if (searchParams.getAll(key).length > 1) {
      throw new HttpRequestError(400, 'INVALID_QUERY', `Duplicate "${key}" query parameter.`);
    }
  }
}

/**
 * Registers the 8 M3 Diff / Revert / Undo / Apply / Silent Git Init / Worktree GC REST routes
 * (`auth: 'daemon_bearer'`).
 */
export function createV4DiffRoutes(deps: V4DiffRouteDeps): readonly DaemonRouteDefinition[] {
  const defaultMaxBytes = deps.defaultBodyMaxBytes ?? DEFAULT_V4_DIFF_BODY_MAX_BYTES;
  const smallMaxBytes = deps.smallBodyMaxBytes ?? DEFAULT_SMALL_BODY_MAX_BYTES;

  return [
    // 1. Scoped Diff
    {
      method: 'GET',
      path: '/api/workspaces/:id/diff',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        ensureUniqueQueryParams(ctx.searchParams, [
          'scope',
          'channelId',
          'planId',
          'snapshotId',
          'runId',
          'statOnly',
        ]);
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawQuery: Record<string, string> = {};
        for (const key of [
          'scope',
          'channelId',
          'planId',
          'snapshotId',
          'runId',
          'statOnly',
        ] as const) {
          const val = ctx.searchParams.get(key);
          if (val !== null) {
            rawQuery[key] = val;
          }
        }
        const query = parseWithSchema(
          GetWorkspaceDiffQuerySchema,
          rawQuery,
          'INVALID_QUERY',
          'workspace diff query',
        );
        const result = await deps.diffRevert.getScopedDiff(workspaceId, query);
        ctx.sendJson(200, ScopedDiffResponseSchema.parse(result));
      }),
    },

    // 2. Keep / Clear Decision
    {
      method: 'POST',
      path: '/api/workspaces/:id/diff/decision',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const body = parseWithSchema(
          DiffDecisionRequestSchema,
          rawBody,
          'INVALID_BODY',
          'diff decision request',
        );
        const result = await deps.diffRevert.markDecision(workspaceId, body);
        ctx.sendJson(200, DiffDecisionResponseSchema.parse(result));
      }),
    },

    // 3. Revert (File or Hunk)
    {
      method: 'POST',
      path: '/api/workspaces/:id/diff/revert',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const body = parseWithSchema(
          DiffRevertRequestSchema,
          rawBody,
          'INVALID_BODY',
          'diff revert request',
        );
        const result = await deps.diffRevert.revertDiff(workspaceId, body);
        ctx.sendJson(200, DiffRevertResponseSchema.parse(result));
      }),
    },

    // 4. Undo Revert (File or Hunk)
    {
      method: 'POST',
      path: '/api/workspaces/:id/diff/undo',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawBody = await ctx.readJsonBody<unknown>({ maxBytes: defaultMaxBytes });
        const body = parseWithSchema(
          DiffUndoRequestSchema,
          rawBody,
          'INVALID_BODY',
          'diff undo request',
        );
        const result = await deps.diffRevert.undoRevert(workspaceId, body);
        ctx.sendJson(200, DiffUndoResponseSchema.parse(result));
      }),
    },

    // 5. Apply Workspace Changes (Merge / PR / Local Commit / Folder Baseline Archive)
    {
      method: 'POST',
      path: '/api/workspaces/:id/apply',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawBody = await ctx.readJsonBody<unknown>({
          allowEmpty: true,
          maxBytes: defaultMaxBytes,
        });
        const body = parseWithSchema(
          WorkspaceApplyRequestSchema,
          rawBody ?? {},
          'INVALID_BODY',
          'workspace apply request',
        );
        if (body.cleanupWorktrees !== false && deps.onBeforeApplyCleanup !== undefined) {
          await deps.onBeforeApplyCleanup(workspaceId, body);
        }
        const result = await deps.diffRevert.applyWorkspaceChanges(workspaceId, body);
        ctx.sendJson(200, WorkspaceApplyResponseSchema.parse(result));
      }),
    },

    // 6. Silent Git Init (Upgrade folder workspace to git)
    {
      method: 'POST',
      path: '/api/workspaces/:id/git-init',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const rawBody = await ctx.readJsonBody<unknown>({
          allowEmpty: true,
          maxBytes: smallMaxBytes,
        });
        if (rawBody !== undefined && !isPlainObject(rawBody)) {
          throw new HttpRequestError(
            400,
            'INVALID_BODY',
            'Silent git init request body must be a JSON object if provided.',
          );
        }
        const body = parseWithSchema(
          SilentGitInitRequestSchema,
          rawBody,
          'INVALID_BODY',
          'silent git init request',
        );
        const result = await deps.workspaces.silentGitInit(workspaceId, body);
        ctx.sendJson(200, SilentGitInitResponseSchema.parse(result));
      }),
    },

    // 7. List Workspace Worktrees & 15-Slot LRU Snapshots
    {
      method: 'GET',
      path: '/api/workspaces/:id/worktrees',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const result = await deps.worktreeSnapshots.listWorkspaceWorktrees(workspaceId);
        ctx.sendJson(200, WorkspaceWorktreesResponseSchema.parse(result));
      }),
    },

    // 8. Restore Archived Worktree Snapshot
    {
      method: 'POST',
      path: '/api/workspaces/:id/worktrees/:snapId/restore',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const workspaceId = requireParamId(ctx, 'id', 'workspace');
        const snapId = requireParamId(ctx, 'snapId', 'snapshot');
        const result = await deps.worktreeSnapshots.restoreWorktreeSnapshot(workspaceId, snapId);
        ctx.sendJson(200, RestoreWorktreeSnapshotResponseSchema.parse(result));
      }),
    },

    // 9. Discard Channel Worktree Changes
    {
      method: 'POST',
      path: '/api/channels/:id/worktree/discard',
      auth: 'daemon_bearer',
      handler: wrapHandler(async (ctx) => {
        const channelId = requireParamId(ctx, 'id', 'channel');
        if (deps.diffRevert.discardChannelWorktree === undefined) {
          throw new HttpRequestError(
            501,
            'NOT_IMPLEMENTED',
            'Channel worktree discard is not configured.',
          );
        }
        const result = await deps.diffRevert.discardChannelWorktree(channelId, {
          onBeforeDiscard: async (workspaceId, chId) => {
            if (deps.onBeforeApplyCleanup !== undefined) {
              await deps.onBeforeApplyCleanup(workspaceId, {
                channelId: chId,
                remote: 'origin',
                draft: false,
                cleanupWorktrees: true,
              });
            }
          },
        });
        ctx.sendJson(200, DiscardChannelWorktreeResponseSchema.parse(result));
      }),
    },
  ];
}
