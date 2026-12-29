import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WorktreeBaselineMode } from '@agent-delegate/contracts';
import { resolveIntegrationWorktreeDir, resolveSubtaskWorktreeDir } from '../../config/index.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  assertExistingDirectory,
  validateGitBranchName,
  validateSafeEntityId,
} from './worktree-git-parsers.js';
import {
  pruneEmptyPlanSubtaskDir,
  removeWorktreeAndBranchBestEffort,
  syncWorktreeIncludesSync,
} from './worktree-snapshot-gc.js';
import {
  type CreateIntegrationWorktreeInput,
  type CreateIntegrationWorktreeResult,
  type CreateSubtaskWorktreeInput,
  type CreateSubtaskWorktreeResult,
  type ResetSubtaskWorktreeInput,
} from '../../ports/worktree.js';
import { FALLBACK_GIT_IDENTITY_ARGS, type WorktreeRuntimeContext } from './worktree-types.js';
import {
  captureSubtaskUntrackedBaseline,
  deleteSubtaskUntrackedBaseline,
} from './worktree-untracked-baselines.js';

async function createDirtySnapshotCommit(
  ctx: WorktreeRuntimeContext,
  input: {
    readonly planId: string;
    readonly gitTopLevel: string;
    readonly gitDir: string;
    readonly baseCommit: string;
  },
): Promise<string> {
  fs.mkdirSync(ctx.statePaths.worktreesDir, { recursive: true });
  const tmpDir = path.join(
    ctx.statePaths.worktreesDir,
    `.tmp-snapshot-${input.planId}-${crypto.randomUUID()}`,
  );
  fs.mkdirSync(tmpDir, { recursive: true });
  const tempIndexPath = path.join(tmpDir, 'index');
  const snapshotEnv = { GIT_INDEX_FILE: tempIndexPath };

  try {
    await ctx.execGitOrThrow(
      input.gitTopLevel,
      ['--git-dir', input.gitDir, '--work-tree', input.gitTopLevel, 'read-tree', input.baseCommit],
      'GIT_COMMAND_FAILED',
      500,
      snapshotEnv,
    );
    await ctx.execGitOrThrow(
      input.gitTopLevel,
      ['--git-dir', input.gitDir, '--work-tree', input.gitTopLevel, 'add', '-A'],
      'GIT_COMMAND_FAILED',
      500,
      snapshotEnv,
    );
    const treeSha = (
      await ctx.execGitOrThrow(
        input.gitTopLevel,
        ['--git-dir', input.gitDir, '--work-tree', input.gitTopLevel, 'write-tree'],
        'GIT_COMMAND_FAILED',
        500,
        snapshotEnv,
      )
    ).trim();
    const commitSha = (
      await ctx.execGitOrThrow(
        input.gitTopLevel,
        [
          '--git-dir',
          input.gitDir,
          ...FALLBACK_GIT_IDENTITY_ARGS,
          'commit-tree',
          treeSha,
          '-p',
          input.baseCommit,
          '-m',
          `chore(agent-delegate): dirty snapshot for plan ${input.planId}`,
        ],
        'GIT_COMMAND_FAILED',
        500,
        snapshotEnv,
      )
    ).trim();
    return commitSha;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function createIntegrationWorktreeImpl(
  ctx: WorktreeRuntimeContext,
  input: CreateIntegrationWorktreeInput,
): Promise<CreateIntegrationWorktreeResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const integrationBranch = validateGitBranchName(
    `integration/${validPlanId}`,
    'integrationBranch',
    'INVALID_PATH',
  );
  const integrationRef = `refs/delegate/plans/${validPlanId}/integration`;
  const integrationWorktreePath = resolveIntegrationWorktreeDir(ctx.statePaths, validPlanId);

  return ctx.withPlanLock(validPlanId, async () => {
    const repoState = await ctx.inspectRepoState(input.repoPath, input.targetBranch);

    if (repoState.changedFiles.length > 0 && input.baselineMode === undefined) {
      throw new WorktreeManagerError(
        409,
        'DIRTY_WORKING_TREE',
        `Repository "${repoState.gitTopLevel}" has uncommitted changes (${repoState.changedFiles.length} file(s)); choose "clean_head" or "dirty_snapshot".`,
        { changedFiles: repoState.changedFiles },
      );
    }

    const effectiveBaselineMode: WorktreeBaselineMode =
      input.baselineMode === 'dirty_snapshot' ? 'dirty_snapshot' : 'clean_head';

    let dirtySnapshotCommit: string | null = null;
    if (effectiveBaselineMode === 'dirty_snapshot') {
      dirtySnapshotCommit = await createDirtySnapshotCommit(ctx, {
        planId: validPlanId,
        gitTopLevel: repoState.gitTopLevel,
        gitDir: repoState.gitDir,
        baseCommit: repoState.baseCommit,
      });
    }

    const startPoint = dirtySnapshotCommit ?? repoState.baseCommit;
    fs.mkdirSync(path.dirname(integrationWorktreePath), { recursive: true });

    await ctx.execGitOrThrow(repoState.gitTopLevel, [
      'worktree',
      'add',
      '--detach',
      integrationWorktreePath,
      startPoint,
    ]);
    const integrationHeadSha = (
      await ctx.execGitOrThrow(integrationWorktreePath, ['rev-parse', '--verify', 'HEAD'])
    ).trim();
    await ctx.execGitOrThrow(repoState.gitTopLevel, [
      'update-ref',
      integrationRef,
      integrationHeadSha,
    ]);

    try {
      syncWorktreeIncludesSync(
        repoState.gitTopLevel,
        integrationWorktreePath,
        input.worktreeInclude,
      );

      if (
        input.worktreeInitHook !== undefined &&
        input.worktreeInitHook !== null &&
        input.worktreeInitHook.trim().length > 0
      ) {
        const slotEnv = ctx.getWorktreeSlotEnv(integrationWorktreePath);
        await ctx.runShellHookOrCommand({
          command: input.worktreeInitHook,
          cwd: integrationWorktreePath,
          errorCode: 'WORKTREE_INIT_HOOK_FAILED',
          statusCode: 500,
          label: 'worktreeInitHook',
          envOverrides: slotEnv.env,
        });
      }
    } catch (err) {
      await ctx.deleteRefBestEffort(repoState.gitTopLevel, integrationRef);
      await removeWorktreeAndBranchBestEffort(
        ctx,
        repoState.gitTopLevel,
        integrationWorktreePath,
        integrationBranch,
      );
      throw err;
    }

    return {
      planId: validPlanId,
      repoPath: repoState.gitTopLevel,
      targetBranch: repoState.targetBranch,
      baseCommit: repoState.baseCommit,
      baselineMode: effectiveBaselineMode,
      dirtySnapshotCommit,
      integrationBranch,
      integrationWorktreePath,
      createdAt: ctx.now(),
    };
  });
}

async function createSubtaskWorktreeUnlocked(
  ctx: WorktreeRuntimeContext,
  input: CreateSubtaskWorktreeInput,
): Promise<CreateSubtaskWorktreeResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
  const subtaskBranch = validateGitBranchName(
    `subtask/${validPlanId}/${validSubtaskId}`,
    'subtaskBranch',
    'INVALID_PATH',
  );
  const subtaskRef = `refs/delegate/plans/${validPlanId}/subtasks/${validSubtaskId}`;
  const integrationBranch = validateGitBranchName(
    input.integrationBranch,
    'integrationBranch',
    'INVALID_PATH',
  );
  const subtaskWorktreePath = resolveSubtaskWorktreeDir(
    ctx.statePaths,
    validPlanId,
    validSubtaskId,
  );
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  const validIntegrationDir = assertExistingDirectory(
    input.integrationWorktreePath,
    'NOT_GIT_BOUND',
    'Integration worktree path',
  );

  deleteSubtaskUntrackedBaseline(ctx.statePaths, validPlanId, validSubtaskId);
  fs.mkdirSync(path.dirname(subtaskWorktreePath), { recursive: true });
  const baseCommit = (
    await ctx.execGitOrThrow(validIntegrationDir, ['rev-parse', '--verify', 'HEAD'])
  ).trim();

  await ctx.execGitOrThrow(validRepoDir, [
    'worktree',
    'add',
    '--detach',
    subtaskWorktreePath,
    baseCommit,
  ]);
  await ctx.execGitOrThrow(validRepoDir, ['update-ref', subtaskRef, baseCommit]);

  try {
    syncWorktreeIncludesSync(validRepoDir, subtaskWorktreePath, input.worktreeInclude);

    if (
      input.worktreeInitHook !== undefined &&
      input.worktreeInitHook !== null &&
      input.worktreeInitHook.trim().length > 0
    ) {
      const slotEnv = ctx.getWorktreeSlotEnv(subtaskWorktreePath);
      await ctx.runShellHookOrCommand({
        command: input.worktreeInitHook,
        cwd: subtaskWorktreePath,
        errorCode: 'WORKTREE_INIT_HOOK_FAILED',
        statusCode: 500,
        label: 'worktreeInitHook',
        envOverrides: slotEnv.env,
      });
    }

    await captureSubtaskUntrackedBaseline(ctx, validPlanId, validSubtaskId, subtaskWorktreePath);
  } catch (err) {
    deleteSubtaskUntrackedBaseline(ctx.statePaths, validPlanId, validSubtaskId);
    await ctx.deleteRefBestEffort(validRepoDir, subtaskRef);
    await removeWorktreeAndBranchBestEffort(ctx, validRepoDir, subtaskWorktreePath, subtaskBranch);
    pruneEmptyPlanSubtaskDir(ctx.statePaths, validPlanId);
    throw err;
  }

  return {
    planId: validPlanId,
    subtaskId: validSubtaskId,
    integrationBranch,
    baseCommit,
    subtaskBranch,
    subtaskWorktreePath,
    createdAt: ctx.now(),
  };
}

export async function createSubtaskWorktreeImpl(
  ctx: WorktreeRuntimeContext,
  input: CreateSubtaskWorktreeInput,
): Promise<CreateSubtaskWorktreeResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  return ctx.withPlanLock(validPlanId, () => createSubtaskWorktreeUnlocked(ctx, input));
}

export async function resetSubtaskWorktreeImpl(
  ctx: WorktreeRuntimeContext,
  input: ResetSubtaskWorktreeInput,
): Promise<CreateSubtaskWorktreeResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
  const subtaskBranch = validateGitBranchName(
    `subtask/${validPlanId}/${validSubtaskId}`,
    'subtaskBranch',
    'INVALID_PATH',
  );
  const subtaskRef = `refs/delegate/plans/${validPlanId}/subtasks/${validSubtaskId}`;
  const subtaskWorktreePath = resolveSubtaskWorktreeDir(
    ctx.statePaths,
    validPlanId,
    validSubtaskId,
  );
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');

  return ctx.withPlanLock(validPlanId, async () => {
    deleteSubtaskUntrackedBaseline(ctx.statePaths, validPlanId, validSubtaskId);
    await ctx.deleteRefBestEffort(validRepoDir, subtaskRef);
    await removeWorktreeAndBranchBestEffort(ctx, validRepoDir, subtaskWorktreePath, subtaskBranch);
    return createSubtaskWorktreeUnlocked(ctx, input);
  });
}
