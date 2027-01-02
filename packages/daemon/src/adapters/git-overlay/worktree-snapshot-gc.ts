import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathContained,
  getErrnoCode,
  resolveIntegrationWorktreeDir,
  type StatePaths,
} from '../../config/index.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  assertExistingDirectory,
  compileIncludePatternMatcher,
  isSameOrInsideDir,
  parseRepoWorktreeIncludeFile,
  parseWorktreeListPorcelain,
  safeRealpath,
  validateGitBranchName,
  validateGitRefComponent,
  validateSafeEntityId,
} from './worktree-git-parsers.js';
import {
  type ArchiveWorktreeToSnapshotRefInput,
  type ArchiveWorktreeToSnapshotRefResult,
  type CleanupPlanWorktreesInput,
  type CleanupSubtaskWorktreeInput,
  type CleanupWorktreesResult,
  type RestoreWorktreeFromSnapshotRefInput,
  type RestoreWorktreeFromSnapshotRefResult,
} from '../../ports/worktree.js';
import {
  EMPTY_GIT_TREE_OID,
  FALLBACK_GIT_IDENTITY_ARGS,
  WORKTREE_INCLUDE_MAX_FILE_BYTES,
  WORKTREE_INCLUDE_MAX_FILES,
  WORKTREE_INCLUDE_MAX_TOTAL_BYTES,
  type WorktreeRuntimeContext,
} from './worktree-types.js';
import {
  deletePlanUntrackedBaselines,
  deleteSubtaskUntrackedBaseline,
} from './worktree-untracked-baselines.js';

export function syncWorktreeIncludesSync(
  repoRoot: string,
  targetDir: string,
  extraPatterns?: readonly string[],
): readonly string[] {
  const realRepoRoot = safeRealpath(
    assertExistingDirectory(repoRoot, 'NOT_GIT_BOUND', 'Repository root'),
  );
  const realTargetDir = safeRealpath(
    assertExistingDirectory(targetDir, 'INVALID_PATH', 'Target worktree'),
  );

  const rawPatterns = [...parseRepoWorktreeIncludeFile(realRepoRoot), ...(extraPatterns ?? [])];
  if (rawPatterns.length === 0) {
    return [];
  }

  const matchers: ReturnType<typeof compileIncludePatternMatcher>[] = [];
  const seenNormalized = new Set<string>();
  for (const raw of rawPatterns) {
    const compiled = compileIncludePatternMatcher(raw);
    if (!seenNormalized.has(compiled.normalized)) {
      seenNormalized.add(compiled.normalized);
      matchers.push(compiled);
    }
  }
  if (matchers.length === 0) {
    return [];
  }

  const copiedPaths: string[] = [];
  let totalBytes = 0;

  const walk = (absDir: string, relPosixPrefix: string): void => {
    if (copiedPaths.length >= WORKTREE_INCLUDE_MAX_FILES) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (copiedPaths.length >= WORKTREE_INCLUDE_MAX_FILES) {
        break;
      }
      const relPosix = relPosixPrefix.length > 0 ? `${relPosixPrefix}/${entry.name}` : entry.name;
      const absEntry = path.join(absDir, entry.name);

      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(absEntry);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        continue;
      }

      if (lst.isDirectory()) {
        if (entry.name === '.git') {
          continue;
        }
        if (entry.name === 'node_modules') {
          const explicitlyAllowed = matchers.some(
            (m) =>
              m.isExplicitNodeModules &&
              (relPosix === 'node_modules' || m.normalized.startsWith(`${relPosix}/`)),
          );
          if (!explicitlyAllowed) {
            continue;
          }
        }
        walk(absEntry, relPosix);
        continue;
      }

      if (!lst.isFile()) {
        continue;
      }
      if (lst.size > WORKTREE_INCLUDE_MAX_FILE_BYTES) {
        continue;
      }
      if (!matchers.some((m) => m.match(relPosix))) {
        continue;
      }
      if (totalBytes + lst.size > WORKTREE_INCLUDE_MAX_TOTAL_BYTES) {
        continue;
      }

      assertPathContained(realRepoRoot, absEntry);
      const dstPath = path.join(realTargetDir, ...relPosix.split('/'));
      assertPathContained(realTargetDir, dstPath);

      const dstParent = path.dirname(dstPath);
      fs.mkdirSync(dstParent, { recursive: true });
      try {
        const dstLst = fs.lstatSync(dstPath);
        if (dstLst.isSymbolicLink()) {
          continue;
        }
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          continue;
        }
      }

      fs.copyFileSync(absEntry, dstPath);
      totalBytes += lst.size;
      copiedPaths.push(relPosix);
    }
  };

  walk(realRepoRoot, '');
  return copiedPaths;
}

const TRANSIENT_RM_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);

interface TransientRmOptions {
  readonly maxAttempts?: number;
  readonly rmFn?: (targetDir: string) => Promise<void>;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

export async function removeDirWithTransientRetry(
  targetDir: string,
  options?: TransientRmOptions,
): Promise<void> {
  const maxAttempts = options?.maxAttempts ?? 8;
  const rmFn =
    options?.rmFn ??
    ((dir: string) =>
      fs.promises.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 80,
      }));
  const sleepFn =
    options?.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await rmFn(targetDir);
      return;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT') {
        return;
      }
      if (attempt < maxAttempts && code !== undefined && TRANSIENT_RM_ERROR_CODES.has(code)) {
        await sleepFn(attempt * 150);
        continue;
      }
      throw err;
    }
  }
}

export async function removeWorktreeAndBranchBestEffort(
  ctx: WorktreeRuntimeContext,
  repoPath: string,
  worktreePath: string,
  branchName: string | null,
): Promise<boolean> {
  const resolvedWorktree = path.resolve(worktreePath);
  const realWorktree = safeRealpath(resolvedWorktree);
  let removed = fs.existsSync(resolvedWorktree);

  const worktreeListRes = await ctx.execGit(repoPath, ['worktree', 'list', '--porcelain']);
  const matchedEntry = worktreeListRes.ok
    ? parseWorktreeListPorcelain(worktreeListRes.stdout).find(
        (entry) => safeRealpath(entry.worktreePath) === realWorktree,
      )
    : undefined;

  if (matchedEntry !== undefined) {
    removed = true;
    await ctx.execGit(repoPath, ['worktree', 'remove', '--force', matchedEntry.worktreePath]);
  }

  if (fs.existsSync(resolvedWorktree)) {
    try {
      await removeDirWithTransientRetry(resolvedWorktree);
      removed = true;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === undefined || !TRANSIENT_RM_ERROR_CODES.has(code)) {
        throw err;
      }
      removed = !fs.existsSync(resolvedWorktree);
    }
    await ctx.execGit(repoPath, ['worktree', 'prune']);
  } else if (matchedEntry !== undefined) {
    await ctx.execGit(repoPath, ['worktree', 'prune']);
  }

  if (branchName !== null && branchName.length > 0) {
    await ctx.execGit(repoPath, ['branch', '-D', branchName]);
  }

  await ctx.execGit(repoPath, ['worktree', 'prune']);

  return removed;
}

export function pruneEmptyPlanSubtaskDir(statePaths: StatePaths, planId: string): void {
  const planSubtaskDir = path.join(statePaths.subtaskWorktreesDir, planId);
  assertPathContained(statePaths.subtaskWorktreesDir, planSubtaskDir);
  if (!fs.existsSync(planSubtaskDir)) {
    return;
  }
  try {
    const entries = fs.readdirSync(planSubtaskDir);
    if (entries.length === 0) {
      fs.rmdirSync(planSubtaskDir);
    }
  } catch {
    // Directory already removed or non-empty due to concurrent sibling; ignore safely.
  }
}

export async function cleanupSubtaskWorktreeUnlocked(
  ctx: WorktreeRuntimeContext,
  input: CleanupSubtaskWorktreeInput,
): Promise<CleanupWorktreesResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
  const subtaskBranch = validateGitBranchName(input.subtaskBranch, 'subtaskBranch', 'INVALID_PATH');
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  const resolvedPath = path.resolve(input.subtaskWorktreePath);

  deleteSubtaskUntrackedBaseline(ctx.statePaths, validPlanId, validSubtaskId);
  const removed = await removeWorktreeAndBranchBestEffort(
    ctx,
    validRepoDir,
    resolvedPath,
    subtaskBranch,
  );
  await ctx.deleteRefBestEffort(
    validRepoDir,
    `refs/delegate/plans/${validPlanId}/subtasks/${validSubtaskId}`,
  );
  pruneEmptyPlanSubtaskDir(ctx.statePaths, validPlanId);

  return {
    cleanedWorktreePaths: removed ? [resolvedPath] : [],
  };
}

export async function cleanupPlanWorktreesUnlocked(
  ctx: WorktreeRuntimeContext,
  input: CleanupPlanWorktreesInput,
): Promise<CleanupWorktreesResult> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  const integrationBranch = validateGitBranchName(
    input.integrationBranch ?? `integration/${validPlanId}`,
    'integrationBranch',
    'INVALID_PATH',
  );
  const integrationWorktreePath = path.resolve(
    input.integrationWorktreePath ?? resolveIntegrationWorktreeDir(ctx.statePaths, validPlanId),
  );
  const planSubtasksRoot = path.join(ctx.statePaths.subtaskWorktreesDir, validPlanId);
  assertPathContained(ctx.statePaths.subtaskWorktreesDir, planSubtasksRoot);
  const realPlanSubtasksRoot = safeRealpath(planSubtasksRoot);

  const subtaskTargets = new Map<string, string | null>();
  for (const item of input.subtaskWorktrees ?? []) {
    subtaskTargets.set(path.resolve(item.subtaskWorktreePath), item.subtaskBranch);
  }

  const worktreeListRes = await ctx.execGit(validRepoDir, ['worktree', 'list', '--porcelain']);
  if (worktreeListRes.ok) {
    for (const entry of parseWorktreeListPorcelain(worktreeListRes.stdout)) {
      const resolvedEntry = path.resolve(entry.worktreePath);
      const realEntry = safeRealpath(resolvedEntry);
      const branchName = entry.branchRef?.startsWith('refs/heads/')
        ? entry.branchRef.slice('refs/heads/'.length)
        : null;
      if (
        isSameOrInsideDir(realPlanSubtasksRoot, realEntry) &&
        realEntry !== realPlanSubtasksRoot
      ) {
        subtaskTargets.set(resolvedEntry, branchName);
      } else if (branchName !== null && branchName.startsWith(`subtask/${validPlanId}/`)) {
        subtaskTargets.set(resolvedEntry, branchName);
      }
    }
  }

  if (fs.existsSync(planSubtasksRoot)) {
    for (const dirent of fs.readdirSync(planSubtasksRoot, { withFileTypes: true })) {
      if (dirent.isDirectory()) {
        const dirPath = path.resolve(planSubtasksRoot, dirent.name);
        if (!subtaskTargets.has(dirPath)) {
          subtaskTargets.set(dirPath, `subtask/${validPlanId}/${dirent.name}`);
        }
      }
    }
  }

  const cleanedSet = new Set<string>();

  for (const [subPath, subBranch] of subtaskTargets.entries()) {
    const removed = await removeWorktreeAndBranchBestEffort(ctx, validRepoDir, subPath, subBranch);
    if (removed) {
      cleanedSet.add(subPath);
    }
  }

  const subtaskBranchesRes = await ctx.execGit(validRepoDir, [
    'for-each-ref',
    '--format=%(refname:short)',
    `refs/heads/subtask/${validPlanId}/`,
  ]);
  if (subtaskBranchesRes.ok) {
    for (const branchLine of subtaskBranchesRes.stdout.split(/\r?\n/)) {
      const trimmed = branchLine.trim();
      if (trimmed.length > 0) {
        await ctx.execGit(validRepoDir, ['branch', '-D', trimmed]);
      }
    }
  }

  deletePlanUntrackedBaselines(ctx.statePaths, validPlanId);
  pruneEmptyPlanSubtaskDir(ctx.statePaths, validPlanId);

  const removedIntegration =
    input.retainIntegrationWorktree === true
      ? false
      : await removeWorktreeAndBranchBestEffort(
          ctx,
          validRepoDir,
          integrationWorktreePath,
          integrationBranch,
        );
  if (removedIntegration) {
    cleanedSet.add(integrationWorktreePath);
  }

  if (input.retainIntegrationWorktree !== true) {
    const delegateRefsRes = await ctx.execGit(validRepoDir, [
      'for-each-ref',
      '--format=%(refname)',
      `refs/delegate/plans/${validPlanId}/`,
    ]);
    if (delegateRefsRes.ok) {
      for (const refLine of delegateRefsRes.stdout.split(/\r?\n/)) {
        const trimmed = refLine.trim();
        if (trimmed.length > 0) {
          await ctx.execGit(validRepoDir, ['update-ref', '-d', trimmed]);
        }
      }
    }
    await ctx.execGit(validRepoDir, ['branch', '-D', `delegate/${validPlanId}`]);
  }

  await ctx.execGit(validRepoDir, ['worktree', 'prune']);

  return {
    cleanedWorktreePaths: [...cleanedSet],
  };
}

export async function archiveWorktreeToSnapshotRefImpl(
  ctx: WorktreeRuntimeContext,
  input: ArchiveWorktreeToSnapshotRefInput,
): Promise<ArchiveWorktreeToSnapshotRefResult> {
  const validSnapshotId = validateSafeEntityId(input.snapshotId, 'snapshotId');
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  const validWorktreeDir = assertExistingDirectory(
    input.worktreePath,
    'INVALID_PATH',
    'Worktree path',
  );
  const snapshotRef = `refs/delegate/snapshots/${validSnapshotId}`;

  const rawGitDir = (await ctx.execGitOrThrow(validWorktreeDir, ['rev-parse', '--git-dir'])).trim();
  const worktreeGitDir = path.resolve(validWorktreeDir, rawGitDir);

  fs.mkdirSync(ctx.statePaths.worktreesDir, { recursive: true });
  const tmpDir = path.join(ctx.statePaths.worktreesDir, `.tmp-arch-${crypto.randomUUID()}`);
  assertPathContained(ctx.statePaths.worktreesDir, tmpDir);
  fs.mkdirSync(tmpDir, { recursive: true });
  const tempIndexFile = path.join(tmpDir, 'index');
  const archEnv = { GIT_INDEX_FILE: tempIndexFile };

  try {
    await ctx.execGitOrThrow(
      validWorktreeDir,
      ['--git-dir', worktreeGitDir, '--work-tree', validWorktreeDir, 'add', '-A'],
      'GIT_COMMAND_FAILED',
      500,
      archEnv,
    );
    let treeOid = (
      await ctx.execGitOrThrow(
        validWorktreeDir,
        ['--git-dir', worktreeGitDir, '--work-tree', validWorktreeDir, 'write-tree'],
        'GIT_COMMAND_FAILED',
        500,
        archEnv,
      )
    ).trim();
    if (treeOid.length === 0) {
      treeOid = EMPTY_GIT_TREE_OID;
    }

    let parentCommit: string | null = null;
    const headRes = await ctx.execGit(validWorktreeDir, [
      'rev-parse',
      '--verify',
      '--quiet',
      'HEAD^{commit}',
    ]);
    if (headRes.ok && headRes.stdout.trim().length > 0) {
      parentCommit = headRes.stdout.trim();
    } else if (
      input.baseCommit !== undefined &&
      input.baseCommit !== null &&
      input.baseCommit.trim().length > 0
    ) {
      const baseRes = await ctx.execGit(validRepoDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        `${input.baseCommit.trim()}^{commit}`,
      ]);
      if (baseRes.ok && baseRes.stdout.trim().length > 0) {
        parentCommit = baseRes.stdout.trim();
      }
    }

    const commitTreeArgs = [
      '--git-dir',
      worktreeGitDir,
      ...FALLBACK_GIT_IDENTITY_ARGS,
      'commit-tree',
      treeOid,
      ...(parentCommit !== null ? ['-p', parentCommit] : []),
      '-m',
      `delegate snapshot ${validSnapshotId}`,
    ];
    const snapshotCommitSha = (
      await ctx.execGitOrThrow(validWorktreeDir, commitTreeArgs, 'GIT_COMMAND_FAILED', 500, archEnv)
    ).trim();

    await ctx.execGitOrThrow(validRepoDir, ['update-ref', snapshotRef, snapshotCommitSha]);

    await removeWorktreeAndBranchBestEffort(ctx, validRepoDir, validWorktreeDir, null);

    return {
      headCommit: snapshotCommitSha,
      snapshotRef,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function restoreWorktreeFromSnapshotRefImpl(
  ctx: WorktreeRuntimeContext,
  input: RestoreWorktreeFromSnapshotRefInput,
): Promise<RestoreWorktreeFromSnapshotRefResult> {
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  const snapshotRef = validateGitRefComponent(
    input.snapshotRef,
    'snapshotRef',
    'SNAPSHOT_NOT_FOUND',
  );
  const resolvedTarget = path.resolve(input.targetWorktreePath);
  assertPathContained(ctx.statePaths.worktreesDir, resolvedTarget);

  const verifyRes = await ctx.execGit(validRepoDir, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    `${snapshotRef}^{commit}`,
  ]);
  if (!verifyRes.ok || verifyRes.stdout.trim().length === 0) {
    throw new WorktreeManagerError(
      404,
      'SNAPSHOT_NOT_FOUND',
      `Snapshot ref "${snapshotRef}" does not exist or is not a valid commit.`,
      { snapshotRef },
    );
  }
  const headCommit = verifyRes.stdout.trim();

  if (fs.existsSync(resolvedTarget)) {
    await removeWorktreeAndBranchBestEffort(ctx, validRepoDir, resolvedTarget, null);
  }
  await ctx.execGit(validRepoDir, ['worktree', 'prune']);
  fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });

  await ctx.execGitOrThrow(validRepoDir, [
    'worktree',
    'add',
    '--detach',
    resolvedTarget,
    headCommit,
  ]);

  syncWorktreeIncludesSync(validRepoDir, resolvedTarget, input.worktreeInclude);

  return {
    worktreePath: resolvedTarget,
    headCommit,
  };
}
