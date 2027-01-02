import fs from 'node:fs';
import path from 'node:path';
import { EntityIdSchema, type MergeStrategy, type Workspace } from '@agent-delegate/contracts';
import {
  assertPathContained,
  buildScrubbedEnv,
  getErrnoCode,
  type StatePaths,
} from '../../config/index.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  assertExistingDirectory,
  formatPrExitCode,
  ntStatusHex,
  parseWorktreeListPorcelain,
  safeRealpath,
  sanitizePrCommandOutput,
  validateGitBranchName,
  validateGitRefComponent,
  validateSafeEntityId,
} from './worktree-git-parsers.js';
import {
  removeWorktreeAndBranchBestEffort,
  syncWorktreeIncludesSync,
} from './worktree-snapshot-gc.js';
import {
  type CleanupWorktreesResult,
  type CreateDirectChannelPrInput,
  type CreatePullRequestResult,
  type EnsureDirectChannelWorktreeInput,
  type EnsureDirectChannelWorktreeResult,
  type MergeDirectChannelWorktreeInput,
  type MergeDirectChannelWorktreeResult,
  type PrCommandResult,
  type RemoveDirectChannelWorktreeInput,
} from '../../ports/worktree.js';
import { FALLBACK_GIT_IDENTITY_ARGS, type WorktreeRuntimeContext } from './worktree-types.js';

function resolveDirectChannelWorktreePath(
  statePaths: StatePaths,
  input: {
    readonly channelId: string;
    readonly workspaceId?: string;
    readonly workspace?: Pick<Workspace, 'id' | 'repoPath'> | null;
  },
): {
  readonly validWorkspaceId: string;
  readonly validChannelId: string;
  readonly workspaceRoot: string;
  readonly worktreePath: string;
} {
  const validChannelId = validateSafeEntityId(input.channelId, 'channelId');
  const rawWorkspaceId = input.workspaceId ?? input.workspace?.id ?? '_default';
  const validWorkspaceId = validateSafeEntityId(rawWorkspaceId, 'workspaceId');
  const workspaceRoot = path.join(statePaths.worktreesDir, validWorkspaceId);
  assertPathContained(statePaths.worktreesDir, workspaceRoot);
  const worktreePath = path.join(workspaceRoot, `direct_${validChannelId}`);
  assertPathContained(workspaceRoot, worktreePath);
  return {
    validWorkspaceId,
    validChannelId,
    workspaceRoot: path.resolve(workspaceRoot),
    worktreePath: path.resolve(worktreePath),
  };
}

export async function ensureDirectChannelWorktreeImpl(
  ctx: WorktreeRuntimeContext,
  input: EnsureDirectChannelWorktreeInput,
): Promise<EnsureDirectChannelWorktreeResult> {
  const { validWorkspaceId, validChannelId, workspaceRoot, worktreePath } =
    resolveDirectChannelWorktreePath(ctx.statePaths, input);
  const rawRepoPath = input.workspace?.repoPath ?? input.repoPath ?? null;
  if (rawRepoPath === null) {
    throw new WorktreeManagerError(
      400,
      'NOT_GIT_BOUND',
      `Channel "${validChannelId}" workspace has no Git repository path.`,
    );
  }

  return ctx.withPlanLock(`direct:${validWorkspaceId}:${validChannelId}`, async () => {
    const validRepoDir = assertExistingDirectory(rawRepoPath, 'NOT_GIT_BOUND', 'Repository path');
    const insideRes = await ctx.execGit(validRepoDir, ['rev-parse', '--is-inside-work-tree']);
    if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
      throw new WorktreeManagerError(
        400,
        'NOT_GIT_BOUND',
        `Directory is not inside a Git working tree: ${validRepoDir}`,
        { repoPath: validRepoDir },
      );
    }
    const gitTopLevel = path.resolve(
      (
        await ctx.execGitOrThrow(
          validRepoDir,
          ['rev-parse', '--show-toplevel'],
          'NOT_GIT_BOUND',
          400,
        )
      ).trim(),
    );

    let targetRef = 'HEAD^{commit}';
    if (input.baseCommit !== undefined) {
      const safeRef = validateGitRefComponent(
        input.baseCommit,
        'baseCommit',
        'INVALID_TARGET_BRANCH',
      );
      targetRef = `${safeRef}^{commit}`;
    }
    const commitRes = await ctx.execGit(gitTopLevel, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      targetRef,
    ]);
    if (!commitRes.ok || commitRes.stdout.trim().length === 0) {
      throw new WorktreeManagerError(
        400,
        'INVALID_TARGET_BRANCH',
        `Cannot resolve base commit "${input.baseCommit ?? 'HEAD'}" in repository "${gitTopLevel}".`,
        { repoPath: gitTopLevel, baseCommit: input.baseCommit ?? 'HEAD' },
      );
    }
    const resolvedBaseCommit = commitRes.stdout.trim();

    if (fs.existsSync(worktreePath)) {
      const realTarget = safeRealpath(worktreePath);
      const listRes = await ctx.execGit(gitTopLevel, ['worktree', 'list', '--porcelain']);
      const registered =
        listRes.ok &&
        parseWorktreeListPorcelain(listRes.stdout).some(
          (entry) => safeRealpath(entry.worktreePath) === realTarget,
        );
      const headCheck = registered
        ? await ctx.execGit(worktreePath, ['rev-parse', '--verify', 'HEAD'])
        : null;
      if (registered && headCheck?.ok && headCheck.stdout.trim().length > 0) {
        return {
          channelId: validChannelId,
          repoPath: gitTopLevel,
          worktreePath,
          baseCommit: headCheck.stdout.trim(),
          created: false,
        };
      }
      fs.rmSync(worktreePath, { recursive: true, force: true });
      await ctx.execGit(gitTopLevel, ['worktree', 'prune']);
    }

    fs.mkdirSync(workspaceRoot, { recursive: true });
    await ctx.execGitOrThrow(gitTopLevel, [
      'worktree',
      'add',
      '--detach',
      worktreePath,
      resolvedBaseCommit,
    ]);

    const channelRef = `refs/delegate/channels/${validChannelId}`;
    await ctx.execGitOrThrow(gitTopLevel, ['update-ref', channelRef, resolvedBaseCommit]);

    try {
      syncWorktreeIncludesSync(gitTopLevel, worktreePath, input.worktreeInclude);
    } catch (err) {
      await ctx.deleteRefBestEffort(gitTopLevel, channelRef);
      await removeWorktreeAndBranchBestEffort(ctx, gitTopLevel, worktreePath, null);
      throw err;
    }

    return {
      channelId: validChannelId,
      repoPath: gitTopLevel,
      worktreePath,
      baseCommit: resolvedBaseCommit,
      created: true,
    };
  });
}

export async function removeDirectChannelWorktreeImpl(
  ctx: WorktreeRuntimeContext,
  input: RemoveDirectChannelWorktreeInput,
): Promise<CleanupWorktreesResult> {
  const validChannelId = validateSafeEntityId(input.channelId, 'channelId');
  const explicitWorkspaceId = input.workspaceId ?? input.workspace?.id;
  const rawRepoPath = input.workspace?.repoPath ?? input.repoPath ?? null;
  const channelRef = `refs/delegate/channels/${validChannelId}`;
  const prBranch = `delegate/ch-${validChannelId}`;

  if (explicitWorkspaceId !== undefined) {
    const { validWorkspaceId, workspaceRoot, worktreePath } = resolveDirectChannelWorktreePath(
      ctx.statePaths,
      {
        channelId: validChannelId,
        workspaceId: explicitWorkspaceId,
      },
    );

    return ctx.withPlanLock(`direct:${validWorkspaceId}:${validChannelId}`, async () => {
      let removed = false;
      if (rawRepoPath !== null && fs.existsSync(rawRepoPath)) {
        removed = await removeWorktreeAndBranchBestEffort(ctx, rawRepoPath, worktreePath, null);
        await ctx.deleteRefBestEffort(rawRepoPath, channelRef);
        await ctx.execGit(rawRepoPath, ['branch', '-D', prBranch]);
      } else if (fs.existsSync(worktreePath)) {
        fs.rmSync(worktreePath, { recursive: true, force: true });
        removed = true;
      }

      try {
        if (fs.existsSync(workspaceRoot) && fs.readdirSync(workspaceRoot).length === 0) {
          fs.rmdirSync(workspaceRoot);
        }
      } catch {
        // Ignore non-empty or concurrent workspace worktree dir cleanup errors.
      }

      return {
        cleanedWorktreePaths: removed ? [worktreePath] : [],
      };
    });
  }

  const cleanedPaths: string[] = [];
  if (!fs.existsSync(ctx.statePaths.worktreesDir)) {
    return { cleanedWorktreePaths: cleanedPaths };
  }
  const entries = fs.readdirSync(ctx.statePaths.worktreesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      entry.name === 'integration' ||
      entry.name === 'subtasks' ||
      entry.name === 'restored'
    ) {
      continue;
    }
    if (!EntityIdSchema.safeParse(entry.name).success) {
      continue;
    }
    const { validWorkspaceId, workspaceRoot, worktreePath } = resolveDirectChannelWorktreePath(
      ctx.statePaths,
      {
        channelId: validChannelId,
        workspaceId: entry.name,
      },
    );
    if (!fs.existsSync(worktreePath)) {
      continue;
    }
    await ctx.withPlanLock(`direct:${validWorkspaceId}:${validChannelId}`, async () => {
      let removed = false;
      if (rawRepoPath !== null && fs.existsSync(rawRepoPath)) {
        removed = await removeWorktreeAndBranchBestEffort(ctx, rawRepoPath, worktreePath, null);
        await ctx.deleteRefBestEffort(rawRepoPath, channelRef);
        await ctx.execGit(rawRepoPath, ['branch', '-D', prBranch]);
      } else if (fs.existsSync(worktreePath)) {
        fs.rmSync(worktreePath, { recursive: true, force: true });
        removed = true;
      }
      if (removed) {
        cleanedPaths.push(worktreePath);
      }
      try {
        if (fs.existsSync(workspaceRoot) && fs.readdirSync(workspaceRoot).length === 0) {
          fs.rmdirSync(workspaceRoot);
        }
      } catch {
        // Ignore concurrent directory cleanup errors.
      }
    });
  }
  return { cleanedWorktreePaths: cleanedPaths };
}

export async function mergeDirectChannelWorktreeImpl(
  ctx: WorktreeRuntimeContext,
  input: MergeDirectChannelWorktreeInput,
): Promise<MergeDirectChannelWorktreeResult> {
  const validWorkspaceId = validateSafeEntityId(input.workspaceId, 'workspaceId');
  const validChannelId = validateSafeEntityId(input.channelId, 'channelId');
  const targetBranch = validateGitBranchName(
    input.targetBranch,
    'targetBranch',
    'INVALID_TARGET_BRANCH',
  );
  const strategy: MergeStrategy = input.strategy ?? 'merge_commit';

  return ctx.withPlanLock(`direct:${validWorkspaceId}:${validChannelId}`, async () => {
    const repoState = await ctx.inspectRepoState(input.repoPath, targetBranch);
    if (repoState.changedFiles.length > 0) {
      throw new WorktreeManagerError(
        409,
        'DIRTY_WORKING_TREE',
        `Main repository "${repoState.gitTopLevel}" has uncommitted changes (${repoState.changedFiles.length} file(s)); commit or stash them before applying.`,
        { changedFiles: repoState.changedFiles },
      );
    }

    const validWorktreeDir = assertExistingDirectory(
      input.worktreePath,
      'NOT_GIT_BOUND',
      'Direct channel worktree path',
    );
    const mergeMsg =
      input.commitMessage ??
      `chore(channel): apply direct channel ${validChannelId} into ${targetBranch}`;

    const dirtyStatus = await ctx.execGitOrThrow(validWorktreeDir, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    if (dirtyStatus.length > 0) {
      await ctx.execGitOrThrow(validWorktreeDir, ['add', '-A']);
      const diffCached = await ctx.execGit(validWorktreeDir, ['diff', '--cached', '--quiet']);
      if (!diffCached.ok) {
        await ctx.execGitOrThrow(validWorktreeDir, [
          ...FALLBACK_GIT_IDENTITY_ARGS,
          'commit',
          '--no-verify',
          '-m',
          mergeMsg,
        ]);
      }
    }

    const headSha = (
      await ctx.execGitOrThrow(validWorktreeDir, ['rev-parse', '--verify', 'HEAD'])
    ).trim();
    const channelRef = `refs/delegate/channels/${validChannelId}`;
    await ctx.execGitOrThrow(repoState.gitTopLevel, ['update-ref', channelRef, headSha]);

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
        '--no-verify',
        headSha,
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
          `Merge conflict while applying direct channel worktree "${validChannelId}" onto "${targetBranch}".`,
          { conflictFiles, conflictDetails },
        );
      }
    } else if (strategy === 'squash') {
      const squashRes = await ctx.execGit(repoState.gitTopLevel, ['merge', '--squash', headSha]);
      if (!squashRes.ok) {
        const conflictFiles = await ctx.collectConflictFiles(repoState.gitTopLevel);
        const conflictDetails = [squashRes.stderr.trim(), squashRes.stdout.trim()]
          .filter((s) => s.length > 0)
          .join('\n');
        await ctx.execGit(repoState.gitTopLevel, ['reset', '--hard', 'HEAD']);
        throw new WorktreeManagerError(
          409,
          'MERGE_CONFLICT',
          `Squash merge conflict while applying direct channel worktree "${validChannelId}" onto "${targetBranch}".`,
          { conflictFiles, conflictDetails },
        );
      }
      const diffCached = await ctx.execGit(repoState.gitTopLevel, ['diff', '--cached', '--quiet']);
      if (!diffCached.ok) {
        await ctx.execGitOrThrow(repoState.gitTopLevel, [
          ...FALLBACK_GIT_IDENTITY_ARGS,
          'commit',
          '--no-verify',
          '-m',
          mergeMsg,
        ]);
      }
    } else {
      const ffRes = await ctx.execGit(repoState.gitTopLevel, ['merge', '--ff-only', headSha]);
      if (!ffRes.ok) {
        const conflictDetails = [ffRes.stderr.trim(), ffRes.stdout.trim()]
          .filter((s) => s.length > 0)
          .join('\n');
        throw new WorktreeManagerError(
          409,
          'MERGE_CONFLICT',
          `Fast-forward merge failed for direct channel "${validChannelId}" into "${targetBranch}": ${conflictDetails}`,
          { conflictFiles: [], conflictDetails },
        );
      }
    }

    const mergedCommit = (
      await ctx.execGitOrThrow(repoState.gitTopLevel, ['rev-parse', '--verify', 'HEAD'])
    ).trim();

    const cleanedWorktreePaths: string[] = [];
    if (input.cleanupWorktrees !== false) {
      const removed = await removeWorktreeAndBranchBestEffort(
        ctx,
        repoState.gitTopLevel,
        validWorktreeDir,
        null,
      );
      await ctx.deleteRefBestEffort(repoState.gitTopLevel, channelRef);
      if (removed) {
        cleanedWorktreePaths.push(path.resolve(validWorktreeDir));
      }
    }

    return {
      mergedCommit,
      targetBranch,
      cleanedWorktreePaths,
    };
  });
}

export async function createDirectChannelPrImpl(
  ctx: WorktreeRuntimeContext,
  input: CreateDirectChannelPrInput,
): Promise<CreatePullRequestResult> {
  const validWorkspaceId = validateSafeEntityId(input.workspaceId, 'workspaceId');
  const validChannelId = validateSafeEntityId(input.channelId, 'channelId');
  const baseBranch = validateGitBranchName(input.baseBranch, 'baseBranch', 'INVALID_TARGET_BRANCH');
  const remote = validateGitRefComponent(input.remote ?? 'origin', 'remote', 'PR_CREATION_FAILED');
  const draft = input.draft ?? false;
  const runner =
    input.commandRunner ?? ctx.defaultPrRunner ?? ((inv) => ctx.runPrCommandDefault(inv));

  return ctx.withPlanLock(`direct:${validWorkspaceId}:${validChannelId}`, async () => {
    const validRepoDir = assertExistingDirectory(
      input.repoPath,
      'NOT_GIT_BOUND',
      'Repository path',
    );
    const gitTopLevel = path.resolve(
      (await ctx.execGitOrThrow(validRepoDir, ['rev-parse', '--show-toplevel'])).trim(),
    );

    if (fs.existsSync(input.worktreePath)) {
      const dirtyStatus = await ctx.execGitOrThrow(input.worktreePath, [
        'status',
        '--porcelain=v1',
        '-z',
        '-uall',
      ]);
      if (dirtyStatus.length > 0) {
        await ctx.execGitOrThrow(input.worktreePath, ['add', '-A']);
        const diffCached = await ctx.execGit(input.worktreePath, ['diff', '--cached', '--quiet']);
        if (!diffCached.ok) {
          await ctx.execGitOrThrow(input.worktreePath, [
            ...FALLBACK_GIT_IDENTITY_ARGS,
            'commit',
            '--no-verify',
            '-m',
            input.title,
          ]);
        }
      }
    }

    const channelRef = `refs/delegate/channels/${validChannelId}`;
    const prHeadBranch = `delegate/ch-${validChannelId}`;
    const headSha = await ctx.resolvePlanRefOrHead(gitTopLevel, input.worktreePath, [
      channelRef,
      `refs/heads/${prHeadBranch}`,
    ]);
    if (headSha === null) {
      throw new WorktreeManagerError(
        400,
        'PR_CREATION_FAILED',
        `Direct channel worktree or ref "${validChannelId}" does not exist.`,
        { channelId: validChannelId },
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
      ['branch', '-f', prHeadBranch, headSha],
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
      ghRes = await runner({ command: 'gh', args: ghArgs, cwd: gitTopLevel, env: scrubbedEnv });
    } catch (err) {
      const errno = getErrnoCode(err);
      throw new WorktreeManagerError(
        errno === 'ENOENT' ? 400 : 502,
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

    const cleanedWorktreePaths: string[] = [];
    if (input.cleanupWorktrees === true) {
      const removed = await removeWorktreeAndBranchBestEffort(
        ctx,
        gitTopLevel,
        input.worktreePath,
        prHeadBranch,
      );
      await ctx.deleteRefBestEffort(gitTopLevel, channelRef);
      if (removed) {
        cleanedWorktreePaths.push(path.resolve(input.worktreePath));
      }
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
