import fs from 'node:fs';
import {
  type DiffScope,
  type DiscardChannelWorktreeResponse,
  DiscardChannelWorktreeResponseSchema,
  EntityIdSchema,
  type WorkspaceApplyMode,
  type WorkspaceApplyRequest,
  WorkspaceApplyRequestSchema,
  type WorkspaceApplyResponse,
  WorkspaceApplyResponseSchema,
} from '@agent-delegate/contracts';
import { DaemonServiceError } from '../../ports/service-errors.js';
import {
  requireDiffWorkspace,
  resolveDiffTargetPlan,
  resolveDirectWorktreeSnapshot,
} from './diff-scope-helpers.js';
import { rethrowWorktreeErr } from './diff-patch-helpers.js';
import type { DiffRevertDeps } from './diff-revert-types.js';

function clearAllDiffMarksForWorkspace(deps: DiffRevertDeps, workspaceId: string): void {
  const scopes = new Set<DiffScope>(['last_turn', 'all_plan', 'working_tree']);
  for (const snap of deps.turnSnapshotsRepo.listByWorkspace(workspaceId)) {
    if (snap.roleCode !== null && snap.roleCode.trim().length > 0) {
      scopes.add(`role:${snap.roleCode.trim()}` as DiffScope);
    }
  }
  if (deps.rosterAgentsRepo !== undefined) {
    for (const agent of deps.rosterAgentsRepo.list()) {
      if (agent.monogram) {
        scopes.add(`role:${agent.monogram}` as DiffScope);
      }
    }
  }
  for (const scope of scopes) {
    deps.diffMarksRepo.clearScope(workspaceId, scope);
  }
}

const GATE_KEYS = [
  'expectedIntegrationHeadSha',
  'expectedTargetHeadSha',
  'bulkAck',
  'bulkAckFingerprint',
  'forceMergeReason',
  'highRiskFuseAck',
  'highRiskFuseFingerprint',
] as const;

function pickDeliveryGateFields(req: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const k of GATE_KEYS) if (req[k] !== undefined) out[k] = req[k];
  return out;
}

export async function executeApplyWorkspaceChanges(
  deps: DiffRevertDeps,
  workspaceId: string,
  rawBody?: unknown,
): Promise<WorkspaceApplyResponse> {
  const ws = requireDiffWorkspace(deps, workspaceId);
  const parsed = WorkspaceApplyRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid workspace apply request.', {
      details: parsed.error.issues,
    });
  }
  const req: WorkspaceApplyRequest = parsed.data;

  if (ws.kind === 'virtual' || ws.repoPath === null) {
    throw new DaemonServiceError(
      400,
      'NOT_GIT_BOUND',
      `Workspace "${ws.id}" has no bound directory on disk.`,
    );
  }

  if (deps.isRunActiveForWorkspace?.(ws.id) === true) {
    throw new DaemonServiceError(
      409,
      'ACTIVE_RUN_IN_PROGRESS',
      `Workspace "${ws.id}" has an active writable run in progress; wait for completion before applying.`,
    );
  }

  if (ws.kind === 'folder') {
    const mode: WorkspaceApplyMode = req.mode ?? 'archive_folder';
    if (mode !== 'archive_folder') {
      throw new DaemonServiceError(
        400,
        'INVALID_APPLY_MODE',
        `Folder workspace only supports "archive_folder" apply mode (got "${mode}").`,
      );
    }
    const snapshot = deps.folderSnapshotService.captureFolderSnapshot({
      workspaceId: ws.id,
      channelId: req.channelId ?? null,
      targetDir: ws.repoPath,
      confirmedBaseline: true,
    });
    clearAllDiffMarksForWorkspace(deps, ws.id);
    const diff = await deps.getScopedDiff(ws.id, {
      scope: 'working_tree',
      ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
    });
    return WorkspaceApplyResponseSchema.parse({
      workspaceId: ws.id,
      mode: 'archive_folder',
      applied: true,
      mergedCommit: null,
      targetBranch: null,
      prUrl: null,
      prNumber: null,
      cleanedWorktreePaths: [],
      snapshotId: snapshot.id,
      diff,
    });
  }

  const targetPlan = resolveDiffTargetPlan(deps, ws.id, {
    ...(req.planId !== undefined ? { planId: req.planId } : {}),
    ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
  });
  const isGitWorktreePlan =
    targetPlan !== null &&
    targetPlan.baseRef !== null &&
    targetPlan.integrationBranch !== null &&
    (targetPlan.status === 'ready_to_merge' || req.planId !== undefined);

  if (isGitWorktreePlan && targetPlan !== null) {
    const mode: WorkspaceApplyMode = req.mode ?? 'merge_commit';
    if (mode === 'create_pr') {
      let prUrl: string | null = null;
      let prNumber: number | null = null;
      let targetBranch: string | null = req.baseBranch ?? targetPlan.targetBranch;
      let cleanedWorktreePaths: string[] = [];

      if (deps.planDelivery !== undefined) {
        const res = await deps.planDelivery.createPlanPr(targetPlan.id, {
          ...(req.prTitle !== undefined ? { title: req.prTitle } : {}),
          ...(req.prBody !== undefined ? { body: req.prBody } : {}),
          ...(req.baseBranch !== undefined ? { baseBranch: req.baseBranch } : {}),
          remote: req.remote,
          draft: req.draft,
          cleanupWorktrees: req.cleanupWorktrees,
          ...pickDeliveryGateFields(req),
        });
        prUrl = res.prUrl;
        prNumber = res.prNumber;
        targetBranch = res.baseBranch;
        if (req.cleanupWorktrees && targetPlan.integrationWorktreePath !== null) {
          cleanedWorktreePaths = [targetPlan.integrationWorktreePath];
        }
      } else {
        try {
          const prRes = await deps.worktreeManager.createPullRequest({
            planId: targetPlan.id,
            repoPath: ws.repoPath,
            integrationBranch: targetPlan.integrationBranch!,
            baseBranch: req.baseBranch ?? targetPlan.targetBranch ?? ws.defaultBranch ?? 'main',
            title: req.prTitle ?? targetPlan.title,
            body: req.prBody ?? targetPlan.summary,
            remote: req.remote,
            draft: req.draft,
            cleanupWorktrees: req.cleanupWorktrees,
          });
          prUrl = prRes.prUrl;
          prNumber = prRes.prNumber;
          targetBranch = prRes.baseBranch;
          cleanedWorktreePaths = [...prRes.cleanedWorktreePaths];
        } catch (err) {
          rethrowWorktreeErr(err);
        }
      }

      if (req.cleanupWorktrees && deps.worktreeSnapshotService !== undefined) {
        deps.worktreeSnapshotService.markPlanWorktreesState(ws.id, targetPlan.id, 'merged');
      }
      clearAllDiffMarksForWorkspace(deps, ws.id);
      const diff = await deps.getScopedDiff(ws.id, {
        scope: 'working_tree',
        ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
      });
      return WorkspaceApplyResponseSchema.parse({
        workspaceId: ws.id,
        mode: 'create_pr',
        applied: true,
        mergedCommit: null,
        targetBranch,
        prUrl,
        prNumber,
        cleanedWorktreePaths,
        snapshotId: null,
        diff,
      });
    }

    if (mode !== 'merge_commit' && mode !== 'squash' && mode !== 'ff_only') {
      throw new DaemonServiceError(
        400,
        'INVALID_APPLY_MODE',
        `Active plan worktree does not support apply mode "${mode}".`,
      );
    }

    let mergedCommit: string;
    let targetBranch: string;
    let cleanedWorktreePaths: string[] = [];

    if (deps.planDelivery !== undefined) {
      const res = await deps.planDelivery.mergePlan(targetPlan.id, {
        strategy: mode,
        ...(req.commitMessage !== undefined ? { commitMessage: req.commitMessage } : {}),
        cleanupWorktrees: req.cleanupWorktrees,
        ...pickDeliveryGateFields(req),
      });
      mergedCommit = res.mergedCommit;
      targetBranch = res.targetBranch;
      cleanedWorktreePaths = [...res.cleanedWorktreePaths];
    } else {
      try {
        const res = await deps.worktreeManager.mergeIntegrationToTarget({
          planId: targetPlan.id,
          repoPath: ws.repoPath,
          targetBranch: targetPlan.targetBranch ?? ws.defaultBranch ?? 'main',
          integrationBranch: targetPlan.integrationBranch!,
          integrationWorktreePath: targetPlan.integrationWorktreePath!,
          dirtySnapshotCommit: targetPlan.dirtySnapshotCommit,
          strategy: mode,
          ...(req.commitMessage !== undefined ? { commitMessage: req.commitMessage } : {}),
          cleanupWorktrees: req.cleanupWorktrees,
        });
        mergedCommit = res.mergedCommit;
        targetBranch = res.targetBranch;
        cleanedWorktreePaths = [...res.cleanedWorktreePaths];
      } catch (err) {
        rethrowWorktreeErr(err);
      }
    }

    if (req.cleanupWorktrees && deps.worktreeSnapshotService !== undefined) {
      deps.worktreeSnapshotService.markPlanWorktreesState(ws.id, targetPlan.id, 'merged');
    }
    clearAllDiffMarksForWorkspace(deps, ws.id);
    const diff = await deps.getScopedDiff(ws.id, { scope: 'working_tree' });
    return WorkspaceApplyResponseSchema.parse({
      workspaceId: ws.id,
      mode,
      applied: true,
      mergedCommit,
      targetBranch,
      prUrl: null,
      prNumber: null,
      cleanedWorktreePaths,
      snapshotId: null,
      diff,
    });
  }

  const directWorktree = resolveDirectWorktreeSnapshot(deps, ws, req.channelId);
  if (
    directWorktree !== null &&
    directWorktree.channelId !== null &&
    fs.existsSync(directWorktree.worktreePath) &&
    req.mode !== 'commit_local'
  ) {
    const mode: WorkspaceApplyMode = req.mode ?? 'merge_commit';
    const targetBranch = req.baseBranch ?? ws.defaultBranch ?? 'main';

    if (mode === 'create_pr') {
      try {
        const prRes = await deps.worktreeManager.createDirectChannelPr({
          workspaceId: ws.id,
          channelId: directWorktree.channelId,
          repoPath: ws.repoPath,
          worktreePath: directWorktree.worktreePath,
          baseBranch: targetBranch,
          title: req.prTitle ?? `chore: apply channel ${directWorktree.channelId}`,
          body: req.prBody ?? '',
          remote: req.remote,
          draft: req.draft,
          cleanupWorktrees: req.cleanupWorktrees,
        });
        if (req.cleanupWorktrees && deps.worktreeSnapshotService !== undefined) {
          deps.worktreeSnapshotService.markWorktreeStateByPath(
            ws.id,
            directWorktree.worktreePath,
            'merged',
          );
        }
        clearAllDiffMarksForWorkspace(deps, ws.id);
        const diff = await deps.getScopedDiff(ws.id, {
          scope: 'working_tree',
          ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
        });
        return WorkspaceApplyResponseSchema.parse({
          workspaceId: ws.id,
          mode: 'create_pr',
          applied: true,
          mergedCommit: null,
          targetBranch: prRes.baseBranch,
          prUrl: prRes.prUrl,
          prNumber: prRes.prNumber,
          cleanedWorktreePaths: [...prRes.cleanedWorktreePaths],
          snapshotId: directWorktree.id,
          diff,
        });
      } catch (err) {
        rethrowWorktreeErr(err);
      }
    }

    if (mode !== 'merge_commit' && mode !== 'squash' && mode !== 'ff_only') {
      throw new DaemonServiceError(
        400,
        'INVALID_APPLY_MODE',
        `Direct channel worktree does not support apply mode "${mode}".`,
      );
    }

    try {
      const mergeRes = await deps.worktreeManager.mergeDirectChannelWorktree({
        workspaceId: ws.id,
        channelId: directWorktree.channelId,
        repoPath: ws.repoPath,
        targetBranch,
        worktreePath: directWorktree.worktreePath,
        baseCommit: directWorktree.baseCommit,
        strategy: mode,
        ...(req.commitMessage !== undefined ? { commitMessage: req.commitMessage } : {}),
        cleanupWorktrees: req.cleanupWorktrees,
      });
      if (req.cleanupWorktrees && deps.worktreeSnapshotService !== undefined) {
        deps.worktreeSnapshotService.markWorktreeStateByPath(
          ws.id,
          directWorktree.worktreePath,
          'merged',
          { headCommit: mergeRes.mergedCommit },
        );
      }
      clearAllDiffMarksForWorkspace(deps, ws.id);
      const diff = await deps.getScopedDiff(ws.id, {
        scope: 'working_tree',
        ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
      });
      return WorkspaceApplyResponseSchema.parse({
        workspaceId: ws.id,
        mode,
        applied: true,
        mergedCommit: mergeRes.mergedCommit,
        targetBranch: mergeRes.targetBranch,
        prUrl: null,
        prNumber: null,
        cleanedWorktreePaths: [...mergeRes.cleanedWorktreePaths],
        snapshotId: directWorktree.id,
        diff,
      });
    } catch (err) {
      rethrowWorktreeErr(err);
    }
  }

  const mode: WorkspaceApplyMode = req.mode ?? 'commit_local';
  if (mode !== 'commit_local') {
    throw new DaemonServiceError(
      400,
      'INVALID_APPLY_MODE',
      `Local Git workspace without active worktree requires "commit_local" apply mode (got "${mode}").`,
    );
  }

  const targetDir =
    directWorktree !== null && fs.existsSync(directWorktree.worktreePath)
      ? directWorktree.worktreePath
      : ws.repoPath;
  let mergedCommit: string | null;

  if (req.commitMessage !== undefined && req.commitMessage.trim().length > 0) {
    await deps.worktreeManager.runGitOrThrow(targetDir, ['add', '-A']);
    const statusOut = await deps.worktreeManager.runGitOrThrow(targetDir, [
      'status',
      '--porcelain=v1',
    ]);
    const headCheck = await deps.worktreeManager.runGit(targetDir, [
      'rev-parse',
      '--verify',
      '--quiet',
      'HEAD',
    ]);
    if (statusOut.trim().length > 0 || !headCheck.ok) {
      await deps.worktreeManager.runGitOrThrow(targetDir, [
        '-c',
        'user.name=agent-delegate',
        '-c',
        'user.email=agent-delegate@local',
        'commit',
        '--no-verify',
        ...(headCheck.ok ? [] : ['--allow-empty']),
        '-m',
        req.commitMessage.trim(),
      ]);
    }
    mergedCommit = (
      await deps.worktreeManager.runGitOrThrow(targetDir, ['rev-parse', '--verify', 'HEAD'])
    ).trim();
  } else {
    const headRes = await deps.worktreeManager.runGit(targetDir, [
      'rev-parse',
      '--verify',
      '--quiet',
      'HEAD',
    ]);
    mergedCommit = headRes.ok ? headRes.stdout.trim() : null;
  }

  const confirmedSnap = await deps.turnSnapshotService.captureGitSnapshot({
    workspaceId: ws.id,
    channelId: req.channelId ?? null,
    targetDir,
    confirmedBaseline: true,
  });
  clearAllDiffMarksForWorkspace(deps, ws.id);
  const diff = await deps.getScopedDiff(ws.id, {
    scope: 'working_tree',
    ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
  });

  return WorkspaceApplyResponseSchema.parse({
    workspaceId: ws.id,
    mode: 'commit_local',
    applied: true,
    mergedCommit,
    targetBranch: ws.defaultBranch ?? null,
    prUrl: null,
    prNumber: null,
    cleanedWorktreePaths: [],
    snapshotId: confirmedSnap.id,
    diff,
  });
}

export async function executeDiscardChannelWorktree(
  deps: DiffRevertDeps,
  channelId: string,
  opts?: {
    readonly onBeforeDiscard?: (workspaceId: string, channelId: string) => Promise<void> | void;
  },
): Promise<DiscardChannelWorktreeResponse> {
  const validChannelId = EntityIdSchema.safeParse(channelId);
  if (!validChannelId.success) {
    throw new DaemonServiceError(400, 'INVALID_ID', `Invalid channel id "${channelId}".`, {
      details: validChannelId.error.issues,
    });
  }
  if (deps.channelsRepo === undefined) {
    throw new DaemonServiceError(
      500,
      'CHANNELS_REPO_MISSING',
      'ChannelsRepository is not configured.',
    );
  }
  const channel = deps.channelsRepo.findById(validChannelId.data);
  if (channel === null) {
    throw new DaemonServiceError(
      404,
      'CHANNEL_NOT_FOUND',
      `Channel "${validChannelId.data}" not found.`,
    );
  }
  if (channel.type !== 'planner' || channel.isolationMode !== 'worktree') {
    throw new DaemonServiceError(
      400,
      'INVALID_CHANNEL_MODE',
      `Channel "${channel.id}" is not a worktree channel.`,
    );
  }
  const ws = requireDiffWorkspace(deps, channel.workspaceId);
  if (ws.kind !== 'git' || ws.repoPath === null) {
    throw new DaemonServiceError(
      400,
      'NOT_GIT_BOUND',
      `Workspace "${ws.id}" is not bound to a Git repository.`,
    );
  }
  if (deps.isRunActiveForWorkspace?.(ws.id) === true) {
    throw new DaemonServiceError(
      409,
      'ACTIVE_RUN_IN_PROGRESS',
      `Workspace "${ws.id}" has an active run in progress; wait for completion before discarding worktree changes.`,
    );
  }
  const directWorktree = resolveDirectWorktreeSnapshot(deps, ws, channel.id);
  if (directWorktree === null || !fs.existsSync(directWorktree.worktreePath)) {
    throw new DaemonServiceError(
      409,
      'WORKTREE_NOT_ON_DISK',
      `Channel "${channel.id}" does not have an active worktree on disk.`,
    );
  }

  if (opts?.onBeforeDiscard !== undefined) {
    await opts.onBeforeDiscard(ws.id, channel.id);
  }

  await deps.worktreeManager.runGitOrThrow(directWorktree.worktreePath, [
    'reset',
    '--hard',
    directWorktree.baseCommit,
  ]);
  await deps.worktreeManager.runGitOrThrow(directWorktree.worktreePath, ['clean', '-fd']);
  await deps.worktreeManager.runGit(ws.repoPath, [
    'update-ref',
    `refs/delegate/channels/${channel.id}`,
    directWorktree.baseCommit,
  ]);

  if (deps.worktreeSnapshotService !== undefined) {
    deps.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
      workspaceId: ws.id,
      channelId: channel.id,
      worktreePath: directWorktree.worktreePath,
      baseCommit: directWorktree.baseCommit,
      headCommit: directWorktree.baseCommit,
      branchName: directWorktree.branchName,
      state: 'active',
    });
  }

  clearAllDiffMarksForWorkspace(deps, ws.id);
  const diff = await deps.getScopedDiff(ws.id, {
    scope: 'working_tree',
    channelId: channel.id,
  });

  return DiscardChannelWorktreeResponseSchema.parse({
    discarded: true,
    diff,
  });
}
