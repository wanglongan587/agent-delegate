import fs from 'node:fs';
import path from 'node:path';
import {
  isGitMetadataPath,
  isPathAllowedByAllowPaths,
  normalizeAndValidateAllowPaths,
} from '../../domain/allow-paths/path-policy.js';
import { evaluateHighRiskDiffFuse } from '../../domain/plans/high-risk-diff-fuse.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { inspectPlanRefHighRiskInputImpl, verifySubtaskAllowPathsImpl } from './diff-inspector.js';
import {
  assertExistingDirectory,
  parsePorcelainStatusZ,
  safeRealpath,
  validateGitBranchName,
  validateSafeEntityId,
} from './worktree-git-parsers.js';
import { cleanupSubtaskWorktreeUnlocked } from './worktree-snapshot-gc.js';
import {
  type AcceptAndMergeSubtaskInput,
  type AcceptAndMergeSubtaskResult,
  type SyncSubtaskWorktreeWithIntegrationInput,
  type SyncSubtaskWorktreeWithIntegrationResult,
} from '../../ports/worktree.js';
import type {
  RunIntegrationVerifyGateInput,
  RunIntegrationVerifyGateResult,
} from '../../ports/worktree-isolation.js';
import { FALLBACK_GIT_IDENTITY_ARGS, type WorktreeRuntimeContext } from './worktree-types.js';
import {
  loadSubtaskUntrackedBaseline,
  partitionUntrackedBaselineStatus,
  stageNonBaselineChanges,
} from './worktree-untracked-baselines.js';

export async function acceptAndMergeSubtaskImpl(
  ctx: WorktreeRuntimeContext,
  input: AcceptAndMergeSubtaskInput,
): Promise<AcceptAndMergeSubtaskResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
  const subtaskBranch = validateGitBranchName(input.subtaskBranch, 'subtaskBranch', 'INVALID_PATH');
  validateGitBranchName(input.integrationBranch, 'integrationBranch', 'INVALID_PATH');

  return ctx.withPlanLock(validPlanId, async () => {
    const validRepoDir = assertExistingDirectory(
      input.repoPath,
      'NOT_GIT_BOUND',
      'Repository path',
    );
    const validIntegrationDir = assertExistingDirectory(
      input.integrationWorktreePath,
      'NOT_GIT_BOUND',
      'Integration worktree path',
    );
    const validSubtaskDir = assertExistingDirectory(
      input.subtaskWorktreePath,
      'NOT_GIT_BOUND',
      'Subtask worktree path',
    );

    if (
      input.verifyFirstCommand !== undefined &&
      input.verifyFirstCommand !== null &&
      input.verifyFirstCommand.trim().length > 0
    ) {
      await ctx.runShellHookOrCommand({
        command: input.verifyFirstCommand,
        cwd: validSubtaskDir,
        errorCode: 'VERIFY_COMMAND_FAILED',
        statusCode: 422,
        label: 'verifyFirstCommand',
      });
    }

    const allowCheck = await verifySubtaskAllowPathsImpl(ctx, {
      subtaskWorktreePath: validSubtaskDir,
      baseCommit: input.baseCommit,
      allowPaths: input.allowPaths,
      ...(input.readonlyPaths !== undefined ? { readonlyPaths: input.readonlyPaths } : {}),
      integrationBranch: input.integrationBranch,
      planId: validPlanId,
      subtaskId: validSubtaskId,
    });
    if (!allowCheck.ok) {
      return {
        outcome: 'allow_paths_violation',
        outOfScopePaths: allowCheck.outOfScopePaths,
      };
    }

    const dirtyStatus = await ctx.execGitOrThrow(validSubtaskDir, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    if (dirtyStatus.length > 0) {
      const baselineEntries = loadSubtaskUntrackedBaseline(
        ctx.statePaths,
        validSubtaskDir,
        validPlanId,
        validSubtaskId,
      );
      const statusRecords = parsePorcelainStatusZ(dirtyStatus);
      const { unchangedBaselinePaths, nonBaselineUntrackedPaths, hasNonBaselineChanges } =
        partitionUntrackedBaselineStatus(
          safeRealpath(validSubtaskDir),
          statusRecords,
          baselineEntries,
        );
      if (hasNonBaselineChanges) {
        await stageNonBaselineChanges(ctx, {
          worktreeDir: validSubtaskDir,
          unchangedBaselinePaths,
          nonBaselineUntrackedPaths,
        });
        const diffCachedCheck = await ctx.execGit(validSubtaskDir, ['diff', '--cached', '--quiet']);
        if (!diffCachedCheck.ok) {
          const commitMsg =
            input.commitMessage ??
            `chore(subtask): finalize ${validSubtaskId} for plan ${validPlanId}`;
          await ctx.execGitOrThrow(validSubtaskDir, [
            ...FALLBACK_GIT_IDENTITY_ARGS,
            'commit',
            '--no-verify',
            '-m',
            commitMsg,
          ]);
        }
      }
    }

    const subtaskRef = `refs/delegate/plans/${validPlanId}/subtasks/${validSubtaskId}`;
    const integrationRef = `refs/delegate/plans/${validPlanId}/integration`;

    const subtaskHeadSha = (
      await ctx.execGitOrThrow(validSubtaskDir, ['rev-parse', '--verify', 'HEAD'])
    ).trim();
    await ctx.execGitOrThrow(validRepoDir, ['update-ref', subtaskRef, subtaskHeadSha]);

    const integrationHead = (
      await ctx.execGitOrThrow(validIntegrationDir, ['rev-parse', '--verify', 'HEAD'])
    ).trim();
    await ctx.execGitOrThrow(validRepoDir, ['update-ref', integrationRef, integrationHead]);

    const aheadCountRaw = (
      await ctx.execGitOrThrow(validIntegrationDir, [
        'rev-list',
        '--count',
        `HEAD..${subtaskHeadSha}`,
      ])
    ).trim();
    const aheadCount = Number.parseInt(aheadCountRaw, 10) || 0;

    let mergedCommit: string;
    if (aheadCount === 0) {
      mergedCommit = integrationHead;
    } else {
      const mergeMsg =
        input.commitMessage ??
        `merge(subtask): integrate ${validSubtaskId} into ${input.integrationBranch}`;
      const mergeRes = await ctx.execGit(validIntegrationDir, [
        ...FALLBACK_GIT_IDENTITY_ARGS,
        'merge',
        '--no-ff',
        '--no-verify',
        subtaskHeadSha,
        '-m',
        mergeMsg,
      ]);

      if (!mergeRes.ok) {
        const conflictFiles = await ctx.collectConflictFiles(validIntegrationDir);
        const shortStatus = (
          await ctx.execGit(validIntegrationDir, ['status', '--short'])
        ).stdout.trim();
        const detailParts = [mergeRes.stderr.trim(), mergeRes.stdout.trim(), shortStatus].filter(
          (s) => s.length > 0,
        );
        const conflictDetails =
          detailParts.length > 0
            ? detailParts.join('\n')
            : `Git merge failed with exit code ${String(mergeRes.exitCode)}.`;

        await ctx.execGit(validIntegrationDir, ['merge', '--abort']);

        return {
          outcome: 'merge_conflict',
          conflictFiles,
          conflictDetails,
        };
      }

      mergedCommit = (
        await ctx.execGitOrThrow(validIntegrationDir, ['rev-parse', '--verify', 'HEAD'])
      ).trim();
      await ctx.execGitOrThrow(validRepoDir, ['update-ref', integrationRef, mergedCommit]);
    }

    let worktreeCleaned = false;
    if (input.cleanupSubtaskWorktree !== false) {
      await cleanupSubtaskWorktreeUnlocked(ctx, {
        planId: validPlanId,
        subtaskId: validSubtaskId,
        repoPath: validRepoDir,
        subtaskWorktreePath: validSubtaskDir,
        subtaskBranch,
      });
      worktreeCleaned = true;
    }

    return {
      outcome: 'merged',
      mergedCommit,
      worktreeCleaned,
    };
  });
}

export async function syncSubtaskWorktreeWithIntegrationImpl(
  ctx: WorktreeRuntimeContext,
  input: SyncSubtaskWorktreeWithIntegrationInput,
): Promise<SyncSubtaskWorktreeWithIntegrationResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
  const subtaskBranch = validateGitBranchName(input.subtaskBranch, 'subtaskBranch', 'INVALID_PATH');
  const integrationBranch = validateGitBranchName(
    input.integrationBranch,
    'integrationBranch',
    'INVALID_PATH',
  );
  const normalizedAllowPaths = normalizeAndValidateAllowPaths(input.allowPaths);
  const allowWholeWorkspace = normalizedAllowPaths.length === 0;

  return ctx.withPlanLock(validPlanId, async () => {
    const validRepoDir = assertExistingDirectory(
      input.repoPath,
      'NOT_GIT_BOUND',
      'Repository path',
    );
    const validIntegrationDir = assertExistingDirectory(
      input.integrationWorktreePath,
      'NOT_GIT_BOUND',
      'Integration worktree path',
    );
    const validSubtaskDir = assertExistingDirectory(
      input.subtaskWorktreePath,
      'NOT_GIT_BOUND',
      'Subtask worktree path',
    );
    const subtaskRef = `refs/delegate/plans/${validPlanId}/subtasks/${validSubtaskId}`;
    const integrationRef = `refs/delegate/plans/${validPlanId}/integration`;

    const resolvedIntegrationHead = await ctx.resolvePlanRefOrHead(
      validRepoDir,
      validIntegrationDir,
      [integrationRef, `refs/heads/${integrationBranch}`],
    );
    if (resolvedIntegrationHead === null) {
      throw new WorktreeManagerError(
        400,
        'GIT_COMMAND_FAILED',
        `Cannot resolve integration HEAD for plan "${validPlanId}".`,
        { planId: validPlanId, integrationBranch },
      );
    }
    const integrationHead = resolvedIntegrationHead;

    const alreadyMerged = await ctx.execGit(validSubtaskDir, [
      'merge-base',
      '--is-ancestor',
      integrationHead,
      'HEAD',
    ]);
    if (alreadyMerged.ok) {
      return {
        outcome: 'merged_clean',
        newBaseCommit: integrationHead,
        conflictFiles: [],
        conflictDetails: '',
      };
    }

    const dirtyStatus = await ctx.execGitOrThrow(validSubtaskDir, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    if (dirtyStatus.length > 0) {
      const baselineEntries = loadSubtaskUntrackedBaseline(
        ctx.statePaths,
        validSubtaskDir,
        validPlanId,
        validSubtaskId,
      );
      const statusRecords = parsePorcelainStatusZ(dirtyStatus);
      const { unchangedBaselinePaths, nonBaselineUntrackedPaths, hasNonBaselineChanges } =
        partitionUntrackedBaselineStatus(
          safeRealpath(validSubtaskDir),
          statusRecords,
          baselineEntries,
        );
      if (hasNonBaselineChanges) {
        await stageNonBaselineChanges(ctx, {
          worktreeDir: validSubtaskDir,
          unchangedBaselinePaths,
          nonBaselineUntrackedPaths,
        });
        const diffCachedCheck = await ctx.execGit(validSubtaskDir, ['diff', '--cached', '--quiet']);
        if (!diffCachedCheck.ok) {
          await ctx.execGitOrThrow(validSubtaskDir, [
            ...FALLBACK_GIT_IDENTITY_ARGS,
            'commit',
            '--no-verify',
            '-m',
            `wip(subtask): checkpoint ${validSubtaskId} before syncing ${integrationBranch}`,
          ]);
        }
      }
    }

    const mergeRes = await ctx.execGit(validSubtaskDir, [
      ...FALLBACK_GIT_IDENTITY_ARGS,
      'merge',
      '--no-edit',
      '--no-verify',
      integrationHead,
    ]);
    if (mergeRes.ok) {
      const newHeadSha = (
        await ctx.execGitOrThrow(validSubtaskDir, ['rev-parse', '--verify', 'HEAD'])
      ).trim();
      await ctx.execGitOrThrow(validRepoDir, ['update-ref', subtaskRef, newHeadSha]);
      return {
        outcome: 'merged_clean',
        newBaseCommit: integrationHead,
        conflictFiles: [],
        conflictDetails: '',
      };
    }

    const conflictFiles = await ctx.collectConflictFiles(validSubtaskDir);
    const conflictDetails = [mergeRes.stderr.trim(), mergeRes.stdout.trim()]
      .filter((s) => s.length > 0)
      .join('\n');

    const outOfScopeConflicts = conflictFiles.filter(
      (cf) =>
        isGitMetadataPath(cf) ||
        (!allowWholeWorkspace && !isPathAllowedByAllowPaths(cf, normalizedAllowPaths)),
    );
    if (outOfScopeConflicts.length > 0 || conflictFiles.length === 0) {
      await ctx.execGit(validSubtaskDir, ['merge', '--abort']);
      return {
        outcome: 'out_of_scope_conflict',
        newBaseCommit: integrationHead,
        conflictFiles: outOfScopeConflicts.length > 0 ? outOfScopeConflicts : conflictFiles,
        conflictDetails,
      };
    }

    for (const cf of conflictFiles) {
      const absFile = path.join(validSubtaskDir, cf);
      if (fs.existsSync(absFile)) {
        await ctx.execGitOrThrow(validSubtaskDir, ['add', '--', cf]);
      } else {
        await ctx.execGitOrThrow(validSubtaskDir, ['rm', '--ignore-unmatch', '--', cf]);
      }
    }
    await ctx.execGitOrThrow(validSubtaskDir, [
      ...FALLBACK_GIT_IDENTITY_ARGS,
      'commit',
      '--no-edit',
      '--no-verify',
      '-m',
      `wip(conflict): sync ${integrationBranch} into ${subtaskBranch} for ${validSubtaskId} resolution`,
    ]);
    const conflictCommitSha = (
      await ctx.execGitOrThrow(validSubtaskDir, ['rev-parse', '--verify', 'HEAD'])
    ).trim();
    await ctx.execGitOrThrow(validRepoDir, ['update-ref', subtaskRef, conflictCommitSha]);

    return {
      outcome: 'conflict_marked',
      newBaseCommit: integrationHead,
      conflictFiles,
      conflictDetails,
    };
  });
}

export async function runIntegrationVerifyGateImpl(
  ctx: WorktreeRuntimeContext,
  input: RunIntegrationVerifyGateInput,
): Promise<RunIntegrationVerifyGateResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const targetBranch = validateGitBranchName(
    input.targetBranch,
    'targetBranch',
    'INVALID_TARGET_BRANCH',
  );
  const integrationBranch = validateGitBranchName(
    input.integrationBranch,
    'integrationBranch',
    'INVALID_PATH',
  );

  return ctx.withPlanLock(validPlanId, async () => {
    const validRepoDir = assertExistingDirectory(
      input.repoPath,
      'NOT_GIT_BOUND',
      'Repository path',
    );
    const validIntegrationDir = assertExistingDirectory(
      input.integrationWorktreePath,
      'NOT_GIT_BOUND',
      'Integration worktree path',
    );
    const gitTopLevel = path.resolve(
      (await ctx.execGitOrThrow(validRepoDir, ['rev-parse', '--show-toplevel'])).trim(),
    );
    const targetHeadSha = (
      await ctx.execGitOrThrow(
        gitTopLevel,
        ['rev-parse', '--verify', '--end-of-options', `refs/heads/${targetBranch}^{commit}`],
        'INVALID_TARGET_BRANCH',
        400,
      )
    ).trim();

    let integrationHeadSha = (
      await ctx.execGitOrThrow(validIntegrationDir, ['rev-parse', '--verify', 'HEAD'])
    ).trim();
    const integrationRef = `refs/delegate/plans/${validPlanId}/integration`;

    const aheadRes = await ctx.execGit(gitTopLevel, [
      'rev-list',
      '--count',
      `${integrationHeadSha}..${targetHeadSha}`,
    ]);
    const mainAhead = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0 : 0;

    let mainMerged = false;
    if (mainAhead > 0) {
      const mergeRes = await ctx.execGit(validIntegrationDir, [
        ...FALLBACK_GIT_IDENTITY_ARGS,
        'merge',
        '--no-ff',
        '--no-verify',
        targetHeadSha,
        '-m',
        `merge(integration): sync ${targetBranch} (${targetHeadSha.slice(0, 12)}) into ${integrationBranch}`,
      ]);
      if (!mergeRes.ok) {
        const conflictFiles = await ctx.collectConflictFiles(validIntegrationDir);
        const conflictDetails = [mergeRes.stderr.trim(), mergeRes.stdout.trim()]
          .filter((s) => s.length > 0)
          .join('\n');
        await ctx.execGit(validIntegrationDir, ['merge', '--abort']);
        return {
          outcome: 'merge_conflict',
          conflictFiles,
          conflictDetails:
            conflictDetails.length > 0
              ? conflictDetails
              : `Git merge failed with exit code ${String(mergeRes.exitCode)}.`,
        };
      }
      integrationHeadSha = (
        await ctx.execGitOrThrow(validIntegrationDir, ['rev-parse', '--verify', 'HEAD'])
      ).trim();
      mainMerged = true;
    }

    const newBaseCommit = targetHeadSha;
    await ctx.execGitOrThrow(gitTopLevel, ['update-ref', integrationRef, integrationHeadSha]);

    const verifyCmd = input.integrationVerifyCommand?.trim() ?? '';
    if (verifyCmd.length === 0) {
      return {
        outcome: 'passed',
        newBaseCommit,
        integrationHeadSha,
        mainMerged,
        verifyExitCode: null,
        verifyOutputTail: '',
      };
    }

    const highRiskInput = await inspectPlanRefHighRiskInputImpl(ctx, {
      gitCwd: validIntegrationDir,
      fromRef: newBaseCommit,
      toRef: integrationHeadSha,
    });
    const fuseReport = evaluateHighRiskDiffFuse(highRiskInput);
    if (fuseReport.triggered) {
      return {
        outcome: 'high_risk_blocked',
        newBaseCommit,
        integrationHeadSha,
        fuseReport,
      };
    }

    const releaseCompileLock = await ctx.acquireWorkspaceCompileLock(
      input.workspaceId ?? gitTopLevel,
    );
    try {
      const slotEnv = ctx.getWorktreeSlotEnv(validIntegrationDir);
      const verifyRes = await ctx.runShellCommandCapture({
        command: verifyCmd,
        cwd: validIntegrationDir,
        timeoutMs: input.commandTimeoutMs ?? ctx.hookTimeoutMs,
        envOverrides: slotEnv.env,
      });
      if (verifyRes.exitCode !== 0) {
        return {
          outcome: 'verify_failed',
          newBaseCommit,
          integrationHeadSha,
          exitCode: verifyRes.exitCode,
          outputTail: verifyRes.outputTail,
        };
      }
      return {
        outcome: 'passed',
        newBaseCommit,
        integrationHeadSha,
        mainMerged,
        verifyExitCode: 0,
        verifyOutputTail: verifyRes.outputTail,
      };
    } finally {
      releaseCompileLock();
    }
  });
}
