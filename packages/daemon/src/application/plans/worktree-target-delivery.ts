import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type MergeStrategy, normalizeAllowPath } from '@agent-delegate/contracts';
import { getErrnoCode, resolveIntegrationWorktreeDir } from '../../config/index.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  assertExistingDirectory,
  buildScrubbedEnv,
  formatPrExitCode,
  ntStatusHex,
  parseNullDelimitedStrings,
  sanitizePrCommandOutput,
  validateGitBranchName,
  validateGitRefComponent,
  validateSafeEntityId,
} from './worktree-git-parsers.js';
import { cleanupPlanWorktreesUnlocked } from './worktree-snapshot-gc.js';
import {
  type CreatePullRequestInput,
  type CreatePullRequestResult,
  FALLBACK_GIT_IDENTITY_ARGS,
  type MergeIntegrationToTargetInput,
  type MergeIntegrationToTargetResult,
  type PrCommandResult,
  type WorktreeRuntimeContext,
} from './worktree-types.js';

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

async function mergeDirtySnapshotNetDelta(
  ctx: WorktreeRuntimeContext,
  input: {
    readonly validPlanId: string;
    readonly gitTopLevel: string;
    readonly targetBranch: string;
    readonly integrationBranch: string;
    readonly integrationHeadRef: string;
    readonly dirtySnapshotCommit: string;
    readonly dirtyFiles: readonly string[];
    readonly mergeMsg: string;
    readonly strategy: MergeStrategy;
  },
): Promise<string> {
  if (input.strategy === 'ff_only') {
    throw new WorktreeManagerError(
      409,
      'MERGE_CONFLICT',
      `Fast-forward merge is not supported for dirty_snapshot plan "${input.validPlanId}" because "${input.integrationBranch}" includes a temporary dirty-snapshot baseline; use "merge_commit" or "squash".`,
      { conflictFiles: [] },
    );
  }

  const currentSym = await ctx.execGit(input.gitTopLevel, ['symbolic-ref', '--short', 'HEAD']);
  const currentBranch = currentSym.ok ? currentSym.stdout.trim() : '';
  if (currentBranch !== input.targetBranch) {
    if (input.dirtyFiles.length > 0) {
      throw new WorktreeManagerError(
        409,
        'DIRTY_WORKING_TREE',
        `Main repository "${input.gitTopLevel}" is on branch "${currentBranch || 'HEAD'}" with uncommitted changes; switch to "${input.targetBranch}" or stash them before final merge.`,
        { changedFiles: input.dirtyFiles },
      );
    }
    await ctx.execGitOrThrow(input.gitTopLevel, ['checkout', input.targetBranch]);
  }

  const verifiedSnapshot = (
    await ctx.execGitOrThrow(
      input.gitTopLevel,
      ['rev-parse', '--verify', `${input.dirtySnapshotCommit}^{commit}`],
      'GIT_COMMAND_FAILED',
      400,
    )
  ).trim();

  const netChangedStdout = await ctx.execGitOrThrow(
    input.gitTopLevel,
    ['diff', '--name-only', '-z', verifiedSnapshot, input.integrationHeadRef],
    'GIT_COMMAND_FAILED',
    400,
  );
  const netChangedFiles = parseNullDelimitedStrings(netChangedStdout).map(normalizeAllowPath);

  const preHead = (
    await ctx.execGitOrThrow(input.gitTopLevel, ['rev-parse', '--verify', 'HEAD'])
  ).trim();

  if (netChangedFiles.length === 0) {
    return preHead;
  }

  const commitStagedNetDelta = async (): Promise<string> => {
    const diffCachedCheck = await ctx.execGit(input.gitTopLevel, ['diff', '--cached', '--quiet']);
    if (diffCachedCheck.ok) {
      return preHead;
    }
    if (input.strategy === 'squash') {
      await ctx.execGitOrThrow(input.gitTopLevel, [
        ...FALLBACK_GIT_IDENTITY_ARGS,
        'commit',
        '-m',
        input.mergeMsg,
      ]);
      return (
        await ctx.execGitOrThrow(input.gitTopLevel, ['rev-parse', '--verify', 'HEAD'])
      ).trim();
    }
    const treeSha = (await ctx.execGitOrThrow(input.gitTopLevel, ['write-tree'])).trim();
    const mergeCommitSha = (
      await ctx.execGitOrThrow(input.gitTopLevel, [
        ...FALLBACK_GIT_IDENTITY_ARGS,
        'commit-tree',
        treeSha,
        '-p',
        preHead,
        '-p',
        input.integrationHeadRef,
        '-m',
        input.mergeMsg,
      ])
    ).trim();
    await ctx.execGitOrThrow(input.gitTopLevel, [
      'update-ref',
      `refs/heads/${input.targetBranch}`,
      mergeCommitSha,
      preHead,
    ]);
    await ctx.execGitOrThrow(input.gitTopLevel, ['reset', '--hard', mergeCommitSha]);
    return mergeCommitSha;
  };

  fs.mkdirSync(ctx.statePaths.worktreesDir, { recursive: true });
  const tmpDir = path.join(ctx.statePaths.worktreesDir, `.tmp-merge-${crypto.randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const patchPath = path.join(tmpDir, 'plan-net.patch');

  try {
    await ctx.execGitOrThrow(
      input.gitTopLevel,
      ['diff', '--binary', `--output=${patchPath}`, verifiedSnapshot, input.integrationHeadRef],
      'GIT_COMMAND_FAILED',
      400,
    );

    const normalizedDirty = input.dirtyFiles.map(normalizeAllowPath);

    if (normalizedDirty.length === 0) {
      const applyRes = await ctx.execGit(input.gitTopLevel, [
        'apply',
        '--index',
        '--3way',
        patchPath,
      ]);
      if (!applyRes.ok) {
        const conflictFiles = await ctx.collectConflictFiles(input.gitTopLevel);
        const conflictDetails = [applyRes.stderr.trim(), applyRes.stdout.trim()]
          .filter((s) => s.length > 0)
          .join('\n');
        await ctx.execGit(input.gitTopLevel, ['reset', '--hard', preHead]);
        throw new WorktreeManagerError(
          409,
          'MERGE_CONFLICT',
          `Merge conflict while applying net plan changes from "${input.integrationBranch}" onto "${input.targetBranch}".`,
          { conflictFiles, conflictDetails },
        );
      }
      return await commitStagedNetDelta();
    }

    const overlapFiles = netChangedFiles.filter((planFile) =>
      normalizedDirty.some((dirtyFile) => pathsOverlap(planFile, dirtyFile)),
    );

    if (overlapFiles.length === 0) {
      const preStashRes = await ctx.execGit(input.gitTopLevel, [
        'rev-parse',
        '--verify',
        '--quiet',
        'refs/stash',
      ]);
      const preStashRef = preStashRes.ok ? preStashRes.stdout.trim() : '';

      const stashRes = await ctx.execGit(input.gitTopLevel, [
        ...FALLBACK_GIT_IDENTITY_ARGS,
        'stash',
        'push',
        '--include-untracked',
        '-m',
        `agent-delegate: preserve WIP during plan ${input.validPlanId} merge`,
      ]);
      if (!stashRes.ok) {
        throw new WorktreeManagerError(
          409,
          'DIRTY_WORKING_TREE',
          `Failed to preserve uncommitted WIP while merging plan "${input.validPlanId}": ${stashRes.stderr.trim() || stashRes.stdout.trim()}`,
          { changedFiles: normalizedDirty },
        );
      }

      const postStashRes = await ctx.execGit(input.gitTopLevel, [
        'rev-parse',
        '--verify',
        '--quiet',
        'refs/stash',
      ]);
      const postStashRef = postStashRes.ok ? postStashRes.stdout.trim() : '';
      const didStash = postStashRef.length > 0 && postStashRef !== preStashRef;

      const restoreWip = async (): Promise<boolean> => {
        if (!didStash) {
          return true;
        }
        const popIdx = await ctx.execGit(input.gitTopLevel, ['stash', 'pop', '--index']);
        if (popIdx.ok) {
          return true;
        }
        const popPlain = await ctx.execGit(input.gitTopLevel, ['stash', 'pop']);
        return popPlain.ok;
      };

      const applyRes = await ctx.execGit(input.gitTopLevel, [
        'apply',
        '--index',
        '--3way',
        patchPath,
      ]);
      if (!applyRes.ok) {
        const conflictFiles = await ctx.collectConflictFiles(input.gitTopLevel);
        const conflictDetails = [applyRes.stderr.trim(), applyRes.stdout.trim()]
          .filter((s) => s.length > 0)
          .join('\n');
        await ctx.execGit(input.gitTopLevel, ['reset', '--hard', preHead]);
        await restoreWip();
        throw new WorktreeManagerError(
          409,
          'MERGE_CONFLICT',
          `Merge conflict while applying net plan changes from "${input.integrationBranch}" onto "${input.targetBranch}". Your uncommitted WIP has been preserved.`,
          { conflictFiles, conflictDetails },
        );
      }

      const mergedHead = await commitStagedNetDelta();

      const restored = await restoreWip();
      if (!restored) {
        await ctx.execGit(input.gitTopLevel, ['reset', '--hard', preHead]);
        await restoreWip();
        throw new WorktreeManagerError(
          409,
          'MERGE_CONFLICT',
          `Restoring uncommitted WIP after applying plan "${input.validPlanId}" conflicted; commit or \`git stash push -u\` your WIP before retrying final merge.`,
          { conflictFiles: normalizedDirty },
        );
      }

      return mergedHead;
    }

    const checkRes = await ctx.execGit(input.gitTopLevel, ['apply', '--check', patchPath]);
    if (!checkRes.ok) {
      const conflictDetails = [checkRes.stderr.trim(), checkRes.stdout.trim()]
        .filter((s) => s.length > 0)
        .join('\n');
      throw new WorktreeManagerError(
        409,
        'MERGE_CONFLICT',
        `Uncommitted edits in ${overlapFiles.join(', ')} conflict with net plan changes from "${input.integrationBranch}". Commit or run \`git stash push -u\` on your local edits before retrying final merge.`,
        { conflictFiles: overlapFiles, conflictDetails },
      );
    }

    await ctx.execGitOrThrow(input.gitTopLevel, ['apply', patchPath], 'MERGE_CONFLICT', 409);
    return preHead;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function mergeIntegrationToTargetImpl(
  ctx: WorktreeRuntimeContext,
  input: MergeIntegrationToTargetInput,
): Promise<MergeIntegrationToTargetResult> {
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
  const strategy: MergeStrategy = input.strategy ?? 'merge_commit';

  return ctx.withPlanLock(validPlanId, async () => {
    const repoState = await ctx.inspectRepoState(input.repoPath, targetBranch);
    const mergeMsg =
      input.commitMessage ?? `merge(plan): integrate ${integrationBranch} into ${targetBranch}`;

    const integrationRef = `refs/delegate/plans/${validPlanId}/integration`;
    const integrationHeadSha = await ctx.resolvePlanRefOrHead(
      repoState.gitTopLevel,
      input.integrationWorktreePath,
      [integrationRef, `refs/heads/${integrationBranch}`],
    );
    if (integrationHeadSha === null) {
      throw new WorktreeManagerError(
        400,
        'GIT_COMMAND_FAILED',
        `Integration ref "${integrationBranch}" does not exist for plan "${validPlanId}".`,
        { planId: validPlanId, integrationBranch },
      );
    }

    let mergedCommit: string;
    const mergeSourceSha = input.deliveryHeadSha ?? integrationHeadSha;
    if (
      input.dirtySnapshotCommit !== undefined &&
      input.dirtySnapshotCommit !== null &&
      input.dirtySnapshotCommit.trim().length > 0
    ) {
      mergedCommit = await mergeDirtySnapshotNetDelta(ctx, {
        validPlanId,
        gitTopLevel: repoState.gitTopLevel,
        targetBranch,
        integrationBranch,
        integrationHeadRef: integrationHeadSha,
        dirtySnapshotCommit: input.dirtySnapshotCommit.trim(),
        dirtyFiles: repoState.changedFiles,
        mergeMsg,
        strategy,
      });
    } else {
      if (repoState.changedFiles.length > 0) {
        throw new WorktreeManagerError(
          409,
          'DIRTY_WORKING_TREE',
          `Main repository "${repoState.gitTopLevel}" has uncommitted changes (${repoState.changedFiles.length} file(s)); commit or stash them before final merge.`,
          { changedFiles: repoState.changedFiles },
        );
      }

      const currentSym = await ctx.execGit(repoState.gitTopLevel, [
        'symbolic-ref',
        '--short',
        'HEAD',
      ]);
      if (!currentSym.ok || currentSym.stdout.trim() !== targetBranch) {
        await ctx.execGitOrThrow(repoState.gitTopLevel, ['checkout', targetBranch]);
      }

      if (strategy === 'merge_commit') {
        const mergeRes = await ctx.execGit(repoState.gitTopLevel, [
          ...FALLBACK_GIT_IDENTITY_ARGS,
          'merge',
          '--no-ff',
          mergeSourceSha,
          '-m',
          mergeMsg,
        ]);
        if (!mergeRes.ok) {
          const conflictFiles = await ctx.collectConflictFiles(repoState.gitTopLevel);
          const conflictDetails = [mergeRes.stderr.trim(), mergeRes.stdout.trim()]
            .filter((s) => s.length > 0)
            .join('\n');
          await ctx.execGit(repoState.gitTopLevel, ['merge', '--abort']);
          throw new WorktreeManagerError(
            409,
            'MERGE_CONFLICT',
            `Merge conflict while merging "${integrationBranch}" into "${targetBranch}".`,
            { conflictFiles, conflictDetails },
          );
        }
      } else if (strategy === 'squash') {
        const squashRes = await ctx.execGit(repoState.gitTopLevel, [
          'merge',
          '--squash',
          mergeSourceSha,
        ]);
        if (!squashRes.ok) {
          const conflictFiles = await ctx.collectConflictFiles(repoState.gitTopLevel);
          const conflictDetails = [squashRes.stderr.trim(), squashRes.stdout.trim()]
            .filter((s) => s.length > 0)
            .join('\n');
          await ctx.execGit(repoState.gitTopLevel, ['reset', '--hard', 'HEAD']);
          throw new WorktreeManagerError(
            409,
            'MERGE_CONFLICT',
            `Squash merge conflict while merging "${integrationBranch}" into "${targetBranch}".`,
            { conflictFiles, conflictDetails },
          );
        }
        const diffCachedCheck = await ctx.execGit(repoState.gitTopLevel, [
          'diff',
          '--cached',
          '--quiet',
        ]);
        if (!diffCachedCheck.ok) {
          await ctx.execGitOrThrow(repoState.gitTopLevel, [
            ...FALLBACK_GIT_IDENTITY_ARGS,
            'commit',
            '-m',
            mergeMsg,
          ]);
        }
      } else {
        const ffRes = await ctx.execGit(repoState.gitTopLevel, [
          'merge',
          '--ff-only',
          mergeSourceSha,
        ]);
        if (!ffRes.ok) {
          const conflictDetails = [ffRes.stderr.trim(), ffRes.stdout.trim()]
            .filter((s) => s.length > 0)
            .join('\n');
          throw new WorktreeManagerError(
            409,
            'MERGE_CONFLICT',
            `Fast-forward merge failed for "${integrationBranch}" into "${targetBranch}": ${conflictDetails}`,
            { conflictFiles: [], conflictDetails },
          );
        }
      }

      mergedCommit = (
        await ctx.execGitOrThrow(repoState.gitTopLevel, ['rev-parse', '--verify', 'HEAD'])
      ).trim();
    }

    let cleanedWorktreePaths: readonly string[] = [];
    if (input.cleanupWorktrees !== false) {
      const cleanup = await cleanupPlanWorktreesUnlocked(ctx, {
        planId: validPlanId,
        repoPath: repoState.gitTopLevel,
        integrationWorktreePath: input.integrationWorktreePath,
        integrationBranch,
        ...(input.retainIntegrationWorktree === true ? { retainIntegrationWorktree: true } : {}),
      });
      cleanedWorktreePaths = cleanup.cleanedWorktreePaths;
    }

    return {
      mergedCommit,
      targetBranch,
      cleanedWorktreePaths,
    };
  });
}

export async function getMergeReadinessImpl(
  ctx: WorktreeRuntimeContext,
  input: {
    readonly planId: string;
    readonly repoPath: string;
    readonly targetBranch: string;
    readonly integrationBranch: string;
    readonly integrationWorktreePath?: string | null;
  },
): Promise<{ mainAhead: number; conflictFiles: string[]; conflictCheckSupported: boolean }> {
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
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  const topLevel = path.resolve(
    (await ctx.execGitOrThrow(validRepoDir, ['rev-parse', '--show-toplevel'])).trim(),
  );
  const integrationRef = `refs/delegate/plans/${validPlanId}/integration`;
  const integrationHeadSha = await ctx.resolvePlanRefOrHead(
    topLevel,
    input.integrationWorktreePath,
    [integrationRef, `refs/heads/${integrationBranch}`],
  );
  if (integrationHeadSha === null) {
    throw new WorktreeManagerError(
      400,
      'GIT_COMMAND_FAILED',
      `Integration ref "${integrationBranch}" does not exist for plan "${validPlanId}".`,
      { planId: validPlanId, integrationBranch },
    );
  }

  const aheadRes = await ctx.execGit(topLevel, [
    'rev-list',
    '--count',
    `${integrationHeadSha}..${targetBranch}`,
  ]);
  const mainAhead = aheadRes.ok ? Number.parseInt(aheadRes.stdout.trim(), 10) || 0 : 0;

  const mtRes = await ctx.execGit(topLevel, [
    'merge-tree',
    '--write-tree',
    '--name-only',
    targetBranch,
    integrationHeadSha,
  ]);
  let conflictCheckSupported = true;
  let conflictFiles: string[] = [];
  if (mtRes.ok) {
    conflictFiles = [];
  } else if (mtRes.exitCode === 1) {
    const rawLines = mtRes.stdout.split(/\r?\n/);
    const names: string[] = [];
    for (let i = 1; i < rawLines.length; i += 1) {
      const t = rawLines[i]!.trim();
      if (t.length === 0) break;
      names.push(t);
    }
    conflictFiles = names;
  } else {
    conflictCheckSupported = false;
  }
  return { mainAhead, conflictFiles, conflictCheckSupported };
}

export async function buildDeliveryCommitWithSkippedHunksImpl(
  ctx: WorktreeRuntimeContext,
  input: {
    readonly planId: string;
    readonly repoPath: string;
    readonly integrationHeadSha: string;
    readonly patchText: string;
    readonly commitMessage?: string;
  },
): Promise<{ deliveryHeadSha: string }> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  const topLevel = path.resolve(
    (await ctx.execGitOrThrow(validRepoDir, ['rev-parse', '--show-toplevel'])).trim(),
  );
  fs.mkdirSync(ctx.statePaths.worktreesDir, { recursive: true });
  const tmpDir = path.join(
    ctx.statePaths.worktreesDir,
    `.tmp-delivery-${validPlanId}-${crypto.randomUUID()}`,
  );
  const patchFile = path.join(
    ctx.statePaths.worktreesDir,
    `.tmp-delivery-patch-${crypto.randomUUID()}.patch`,
  );
  await ctx.execGitOrThrow(topLevel, [
    'worktree',
    'add',
    '--detach',
    tmpDir,
    input.integrationHeadSha,
  ]);
  try {
    fs.writeFileSync(patchFile, input.patchText, 'utf8');
    const applyRes = await ctx.execGit(tmpDir, [
      'apply',
      '--reverse',
      '--whitespace=nowarn',
      patchFile,
    ]);
    if (!applyRes.ok) {
      throw new WorktreeManagerError(
        409,
        'HUNK_SKIP_APPLY_FAILED',
        `Failed to reverse-apply rejected hunks: ${applyRes.stderr.trim() || applyRes.stdout.trim()}`,
        { planId: validPlanId, stderr: applyRes.stderr.trim() },
      );
    }
    await ctx.execGitOrThrow(tmpDir, [...FALLBACK_GIT_IDENTITY_ARGS, 'add', '-A']);
    const msg = input.commitMessage ?? `delivery(plan): skip rejected hunks for ${validPlanId}`;
    await ctx.execGitOrThrow(tmpDir, [...FALLBACK_GIT_IDENTITY_ARGS, 'commit', '-m', msg]);
    const sha = (await ctx.execGitOrThrow(tmpDir, ['rev-parse', '--verify', 'HEAD'])).trim();
    return { deliveryHeadSha: sha };
  } finally {
    await ctx.execGit(topLevel, ['worktree', 'remove', '--force', tmpDir]);
    try {
      fs.rmSync(patchFile, { force: true });
    } catch {
      // best-effort
    }
  }
}

export async function createPullRequestImpl(
  ctx: WorktreeRuntimeContext,
  input: CreatePullRequestInput,
): Promise<CreatePullRequestResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const integrationBranch = validateGitBranchName(
    input.integrationBranch,
    'integrationBranch',
    'INVALID_PATH',
  );
  const baseBranch = validateGitBranchName(input.baseBranch, 'baseBranch', 'INVALID_TARGET_BRANCH');
  const remote = validateGitRefComponent(input.remote ?? 'origin', 'remote', 'PR_CREATION_FAILED');
  const draft = input.draft ?? false;
  const runner =
    input.commandRunner ?? ctx.defaultPrRunner ?? ((inv) => ctx.runPrCommandDefault(inv));

  return ctx.withPlanLock(validPlanId, async () => {
    const validRepoDir = assertExistingDirectory(
      input.repoPath,
      'NOT_GIT_BOUND',
      'Repository path',
    );
    const topLevelRes = await ctx.execGit(validRepoDir, ['rev-parse', '--show-toplevel']);
    if (!topLevelRes.ok || topLevelRes.stdout.trim().length === 0) {
      throw new WorktreeManagerError(
        400,
        'NOT_GIT_BOUND',
        `Directory is not inside a Git repository: ${validRepoDir}`,
      );
    }
    const gitTopLevel = path.resolve(topLevelRes.stdout.trim());

    const integrationRef = `refs/delegate/plans/${validPlanId}/integration`;
    const integrationDir = resolveIntegrationWorktreeDir(ctx.statePaths, validPlanId);
    const prHeadBranch = `delegate/${validPlanId}`;
    const integrationHeadSha = await ctx.resolvePlanRefOrHead(gitTopLevel, integrationDir, [
      integrationRef,
      `refs/heads/${integrationBranch}`,
      `refs/heads/${prHeadBranch}`,
    ]);
    if (integrationHeadSha === null) {
      throw new WorktreeManagerError(
        400,
        'PR_CREATION_FAILED',
        `Integration branch or ref "${integrationBranch}" does not exist.`,
        { integrationBranch },
      );
    }

    if (input.commandRunner === undefined && ctx.defaultPrRunner === undefined) {
      const remoteCheck = await ctx.execGit(gitTopLevel, ['remote', 'get-url', remote]);
      if (!remoteCheck.ok) {
        throw new WorktreeManagerError(
          400,
          'PR_CREATION_FAILED',
          `Git remote "${remote}" is not configured for "${gitTopLevel}".`,
          { remote, stderr: remoteCheck.stderr.trim() },
        );
      }
    }

    await ctx.execGitOrThrow(
      gitTopLevel,
      ['branch', '-f', prHeadBranch, integrationHeadSha],
      'PR_CREATION_FAILED',
      500,
    );

    const scrubbedEnv = buildScrubbedEnv();
    const pushArgs = [
      '--no-optional-locks',
      '-c',
      'core.quotepath=false',
      '-C',
      gitTopLevel,
      'push',
      '-u',
      remote,
      prHeadBranch,
    ];
    const pushCommand = `git ${pushArgs.join(' ')}`;
    let pushRes: PrCommandResult;
    try {
      pushRes = await runner({
        command: 'git',
        args: pushArgs,
        cwd: gitTopLevel,
        env: scrubbedEnv,
      });
    } catch (err) {
      const errno = getErrnoCode(err);
      throw new WorktreeManagerError(
        errno === 'ENOENT' ? 400 : 502,
        'PR_CREATION_FAILED',
        `Failed to invoke git push: ${err instanceof Error ? err.message : String(err)}`,
        { stage: 'git_push', command: pushCommand, remote, headBranch: prHeadBranch, errno },
        { cause: err },
      );
    }

    if (pushRes.exitCode !== 0) {
      const stdoutText = sanitizePrCommandOutput(pushRes.stdout);
      const stderrText = sanitizePrCommandOutput(pushRes.stderr);
      const combined = [stderrText, stdoutText].filter((part) => part.length > 0).join('\n');
      const isMissingRemote =
        /does not appear to be a git repository|No configured push destination/i.test(combined);
      const exitCodeHex = ntStatusHex(pushRes.exitCode);
      throw new WorktreeManagerError(
        isMissingRemote ? 400 : 502,
        'PR_CREATION_FAILED',
        `git push to "${remote}" failed (exit ${formatPrExitCode(pushRes.exitCode)})${combined.length > 0 ? `: ${combined}` : ''}`,
        {
          stage: 'git_push',
          command: pushCommand,
          remote,
          headBranch: prHeadBranch,
          exitCode: pushRes.exitCode,
          ...(exitCodeHex !== null ? { exitCodeHex } : {}),
          stdout: stdoutText,
          stderr: stderrText,
        },
      );
    }

    const ghArgs = [
      'pr',
      'create',
      '--base',
      baseBranch,
      '--head',
      prHeadBranch,
      '--title',
      input.title,
      '--body',
      input.body,
      ...(draft ? ['--draft'] : []),
    ];
    const commandRan = `gh ${ghArgs.join(' ')}`;

    let ghRes: PrCommandResult;
    try {
      ghRes = await runner({
        command: 'gh',
        args: ghArgs,
        cwd: gitTopLevel,
        env: scrubbedEnv,
      });
    } catch (err) {
      const errno = getErrnoCode(err);
      const statusCode = errno === 'ENOENT' ? 400 : 502;
      throw new WorktreeManagerError(
        statusCode,
        'PR_CREATION_FAILED',
        errno === 'ENOENT'
          ? 'GitHub CLI ("gh") is not installed or not found on PATH.'
          : `Failed to execute gh CLI: ${err instanceof Error ? err.message : String(err)}`,
        { stage: 'gh_pr_create', commandRan, errno },
        { cause: err },
      );
    }

    if (ghRes.exitCode !== 0) {
      const stdoutText = sanitizePrCommandOutput(ghRes.stdout);
      const stderrText = sanitizePrCommandOutput(ghRes.stderr);
      const combined = [stderrText, stdoutText].filter((part) => part.length > 0).join('\n');
      const exitCodeHex = ntStatusHex(ghRes.exitCode);
      throw new WorktreeManagerError(
        502,
        'PR_CREATION_FAILED',
        `gh pr create failed (exit ${formatPrExitCode(ghRes.exitCode)})${combined.length > 0 ? `: ${combined}` : ''}`,
        {
          stage: 'gh_pr_create',
          command: commandRan,
          exitCode: ghRes.exitCode,
          ...(exitCodeHex !== null ? { exitCodeHex } : {}),
          stdout: stdoutText,
          stderr: stderrText,
        },
      );
    }

    const urlMatch = /https?:\/\/\S+/.exec(ghRes.stdout);
    const prUrl = urlMatch ? urlMatch[0] : null;
    const numMatch = prUrl !== null ? /\/(?:pull|merge_requests)\/(\d+)/.exec(prUrl) : null;
    const parsedNumber = numMatch?.[1] !== undefined ? Number.parseInt(numMatch[1], 10) : null;
    const prNumber =
      parsedNumber !== null && Number.isSafeInteger(parsedNumber) && parsedNumber > 0
        ? parsedNumber
        : null;

    let cleanedWorktreePaths: readonly string[] = [];
    if (input.cleanupWorktrees === true) {
      const cleanup = await cleanupPlanWorktreesUnlocked(ctx, {
        planId: validPlanId,
        repoPath: gitTopLevel,
        integrationBranch,
      });
      cleanedWorktreePaths = cleanup.cleanedWorktreePaths;
    }

    return {
      headBranch: prHeadBranch,
      baseBranch,
      remote,
      prUrl,
      prNumber,
      commandRan,
      cleanedWorktreePaths,
    };
  });
}
