import { randomUUID } from 'node:crypto';
import {
  type DiffDecisionResponse,
  DiffDecisionRequestSchema,
  DiffDecisionResponseSchema,
  type DiffRevertResponse,
  type DiffReviewMark,
  type DiffUndoResponse,
  type DiscardChannelWorktreeResponse,
  EntityIdSchema,
  GetWorkspaceDiffQuerySchema,
  normalizeAllowPath,
  type ScopedDiffResponse,
  ScopedDiffResponseSchema,
  type WorkspaceApplyResponse,
} from '@agent-delegate/contracts';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import { computeRawScopedDiff } from './diff-context-resolver.js';
import {
  collectAvailableRoleCodes,
  requireDiffWorkspace,
} from './diff-scope-helpers.js';
import { mergeMarksAndReconstructReverted } from './diff-patch-helpers.js';
import {
  assertFileNotRevertedAtFileLevel,
  clearChildHunkMarks,
  executeRevertDiff,
  executeUndoRevert,
} from './diff-revert-mutator.js';
import {
  type DiffRevertDeps,
  type DiffRevertServiceOptions,
  FILE_LEVEL_HUNK_KEY,
} from './diff-revert-types.js';
import {
  executeApplyWorkspaceChanges,
  executeDiscardChannelWorktree,
} from './diff-workspace-applier.js';
import { computeLiveDiskSha256 } from './snapshot-diff-helpers.js';

export class DiffRevertService {
  private readonly deps: DiffRevertDeps;

  constructor(options: DiffRevertServiceOptions) {
    this.deps = {
      statePaths: options.statePaths,
      workspacesRepo: options.workspacesRepo,
      channelsRepo: options.channelsRepo,
      executionPlansRepo: options.executionPlansRepo,
      subtasksRepo: options.subtasksRepo,
      rosterAgentsRepo: options.rosterAgentsRepo,
      turnSnapshotsRepo: options.turnSnapshotsRepo,
      worktreeSnapshotsRepo: options.worktreeSnapshotsRepo,
      diffMarksRepo: options.diffMarksRepo,
      worktreeManager: options.worktreeManager,
      turnSnapshotService: options.turnSnapshotService,
      folderSnapshotService: options.folderSnapshotService,
      worktreeSnapshotService: options.worktreeSnapshotService,
      planDelivery: options.planDelivery,
      isRunActiveForWorkspace: options.isRunActiveForWorkspace,
      eventBus: options.eventBus,
      isStoreOpen: options.isStoreOpen ?? (() => true),
      now: options.now ?? (() => new Date().toISOString()),
      idGenerator: options.idGenerator ?? (() => `drm_${randomUUID()}`),
      getScopedDiff: (workspaceId, rawQuery) => this.getScopedDiff(workspaceId, rawQuery),
    };
  }

  async getScopedDiff(workspaceId: string, rawQuery?: unknown): Promise<ScopedDiffResponse> {
    const ws = requireDiffWorkspace(this.deps, workspaceId);
    const parsedQuery = GetWorkspaceDiffQuerySchema.safeParse(rawQuery ?? {});
    if (!parsedQuery.success) {
      throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid diff query.', {
        details: parsedQuery.error.issues,
      });
    }
    const query = parsedQuery.data;

    const {
      context,
      files: liveFiles,
      truncated,
    } = await computeRawScopedDiff(this.deps, ws, query);
    const mergedFiles = (
      query.runId !== undefined
        ? liveFiles
        : mergeMarksAndReconstructReverted(this.deps.diffMarksRepo, ws.id, query.scope, liveFiles)
    ).map((f) => ({
      ...f,
      diskSha256: computeLiveDiskSha256(context.targetPath, f.filePath),
    }));

    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const f of mergedFiles) {
      if (f.fileDecision === 'reverted') {
        continue;
      }
      totalAdditions += f.additions;
      totalDeletions += f.deletions;
    }

    const availableRoleCodes = collectAvailableRoleCodes(this.deps, ws.id, context.activePlan);
    const activeWritableRun = this.deps.isRunActiveForWorkspace?.(ws.id) ?? false;

    let canApply = false;
    if (query.runId === undefined) {
      const isGitWorktreePlan =
        ws.kind === 'git' &&
        context.activePlan !== null &&
        context.activePlan.baseRef !== null &&
        (isPlanNonTerminalActiveStatus(context.activePlan.status) || query.planId !== undefined);
      if (isGitWorktreePlan && context.activePlan !== null) {
        canApply = context.activePlan.status === 'ready_to_merge';
      } else if (ws.kind !== 'virtual') {
        canApply = mergedFiles.length > 0 && !activeWritableRun;
      }
    }

    return ScopedDiffResponseSchema.parse({
      workspaceId: ws.id,
      workspaceKind: ws.kind,
      scope: query.scope,
      scopeLabel: context.scopeLabel,
      totalAdditions,
      totalDeletions,
      files: mergedFiles,
      generatedAt: this.deps.now(),
      targetPath: context.targetPath,
      availableRoleCodes,
      activePlanId: context.activePlan?.id ?? null,
      planStatus: context.activePlan?.status ?? null,
      targetBranch: context.activePlan?.targetBranch ?? ws.defaultBranch ?? null,
      canApply,
      snapshotId: context.snapshotId,
      truncated,
    });
  }

  async markDecision(workspaceId: string, rawBody: unknown): Promise<DiffDecisionResponse> {
    const ws = requireDiffWorkspace(this.deps, workspaceId);
    const parsed = DiffDecisionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid diff decision request.', {
        details: parsed.error.issues,
      });
    }
    const req = parsed.data;
    const normalizedPath = normalizeAllowPath(req.filePath);

    assertFileNotRevertedAtFileLevel(this.deps, ws.id, req.diffScope, normalizedPath, req.hunkKey);

    let mark: DiffReviewMark | null = null;
    let cleared = false;

    if (req.hunkKey === FILE_LEVEL_HUNK_KEY) {
      clearChildHunkMarks(this.deps, ws.id, req.diffScope, normalizedPath);
    }

    if (req.decision === null) {
      const existing = this.deps.diffMarksRepo.findByKey(
        ws.id,
        req.diffScope,
        normalizedPath,
        req.hunkKey,
      );
      if (existing !== null) {
        if (existing.decision === 'reverted') {
          throw new DaemonServiceError(
            409,
            'MARK_IS_REVERTED',
            `Cannot clear a 'reverted' mark via decision endpoint; use /diff/undo instead.`,
          );
        }
        cleared = this.deps.diffMarksRepo.delete(existing.id);
      }
    } else {
      mark = this.deps.diffMarksRepo.upsert({
        id: EntityIdSchema.parse(this.deps.idGenerator()),
        workspaceId: ws.id,
        diffScope: req.diffScope,
        filePath: normalizedPath,
        hunkKey: req.hunkKey,
        decision: 'kept',
        undoPayloadJson: null,
        updatedAt: this.deps.now(),
      });
    }

    const diff = await this.getScopedDiff(ws.id, {
      scope: req.diffScope,
      ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
      ...(req.planId !== undefined ? { planId: req.planId } : {}),
      ...(req.snapshotId !== undefined ? { snapshotId: req.snapshotId } : {}),
    });

    return DiffDecisionResponseSchema.parse({
      workspaceId: ws.id,
      mark,
      cleared,
      diff,
    });
  }

  async revertDiff(workspaceId: string, rawBody: unknown): Promise<DiffRevertResponse> {
    return executeRevertDiff(this.deps, workspaceId, rawBody);
  }

  async undoRevert(workspaceId: string, rawBody: unknown): Promise<DiffUndoResponse> {
    return executeUndoRevert(this.deps, workspaceId, rawBody);
  }

  async applyWorkspaceChanges(
    workspaceId: string,
    rawBody?: unknown,
  ): Promise<WorkspaceApplyResponse> {
    return executeApplyWorkspaceChanges(this.deps, workspaceId, rawBody);
  }

  async discardChannelWorktree(
    channelId: string,
    opts?: {
      readonly onBeforeDiscard?: (workspaceId: string, channelId: string) => Promise<void> | void;
    },
  ): Promise<DiscardChannelWorktreeResponse> {
    return executeDiscardChannelWorktree(this.deps, channelId, opts);
  }
}
