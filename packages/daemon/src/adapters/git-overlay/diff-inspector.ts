import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DiffFileStat,
  type EvaluateHighRiskDiffInput,
  type HighRiskDiffFileInput,
  normalizeAllowPath,
} from '@agent-delegate/contracts';
import { getErrnoCode } from '../../config/index.js';
import {
  isGitMetadataPath,
  isPathAllowedByAllowPaths,
  normalizeAndValidateAllowPaths,
} from '../../domain/allow-paths/path-policy.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  assertExistingDirectory,
  extractPlanIdFromIntegrationBranch,
  extractSubtaskIdentityFromBranch,
  isSameOrInsideDir,
  parseDiffNameStatusZ,
  parseDiffNumstatZ,
  parseNullDelimitedStrings,
  parsePorcelainStatusZ,
  safeRealpath,
  truncateUtf8ToMaxBytes,
} from './worktree-git-parsers.js';
import type {
  GetPlanDiffInput,
  GetSubtaskDiffInput,
  PlanDiffResult,
  SubtaskDiffResult,
  VerifySubtaskAllowPathsInput,
  VerifySubtaskAllowPathsResult,
} from '../../ports/worktree.js';
import type { WorktreeRuntimeContext } from './worktree-types.js';
import {
  loadSubtaskUntrackedBaseline,
  partitionUntrackedBaselineStatus,
  resolveEffectiveSubtaskBaseCommit,
  stageNonBaselineChanges,
} from './worktree-untracked-baselines.js';

export async function verifySubtaskAllowPathsImpl(
  ctx: WorktreeRuntimeContext,
  input: VerifySubtaskAllowPathsInput,
): Promise<VerifySubtaskAllowPathsResult> {
  const validWorktreeDir = assertExistingDirectory(
    input.subtaskWorktreePath,
    'NOT_GIT_BOUND',
    'Subtask worktree path',
  );
  const realWorktreeRoot = safeRealpath(validWorktreeDir);
  const normalizedAllowPaths = normalizeAndValidateAllowPaths(input.allowPaths);
  const normalizedReadonlyPaths = normalizeAndValidateAllowPaths(input.readonlyPaths ?? []);
  const allowWholeWorkspace = normalizedAllowPaths.length === 0;
  const effectiveBaseCommit = await resolveEffectiveSubtaskBaseCommit(
    ctx,
    validWorktreeDir,
    input.baseCommit,
    input.integrationBranch,
    input.planId,
  );
  const baselineEntries = loadSubtaskUntrackedBaseline(
    ctx.statePaths,
    validWorktreeDir,
    input.planId,
    input.subtaskId,
  );

  const committedStdout = await ctx.execGitOrThrow(
    validWorktreeDir,
    ['diff', '--name-only', '-z', '--no-renames', effectiveBaseCommit, 'HEAD'],
    'GIT_COMMAND_FAILED',
    400,
  );
  const statusStdout = await ctx.execGitOrThrow(validWorktreeDir, [
    'status',
    '--porcelain=v1',
    '-z',
    '-uall',
  ]);

  const changedSet = new Set<string>();
  const outOfScopeSet = new Set<string>();

  for (const rawCommitted of parseNullDelimitedStrings(committedStdout)) {
    changedSet.add(normalizeAllowPath(rawCommitted));
  }

  const statusRecords = parsePorcelainStatusZ(statusStdout);
  const { unchangedBaselinePaths } = partitionUntrackedBaselineStatus(
    realWorktreeRoot,
    statusRecords,
    baselineEntries,
  );

  for (const rec of statusRecords) {
    if (rec.xy === '??' && unchangedBaselinePaths.has(rec.path)) {
      continue;
    }
    if (rec.path.length > 0) {
      changedSet.add(rec.path);
      if (
        rec.rawPath.endsWith('/') &&
        fs.existsSync(path.join(realWorktreeRoot, rec.path, '.git'))
      ) {
        outOfScopeSet.add(`${rec.path}/.git`);
      }
    }
    if (rec.origPath !== undefined && rec.origPath.length > 0) {
      changedSet.add(rec.origPath);
    }
  }

  const sortedChangedPaths = [...changedSet].sort();

  for (const normalizedPath of sortedChangedPaths) {
    if (isGitMetadataPath(normalizedPath)) {
      outOfScopeSet.add(normalizedPath);
      continue;
    }

    if (
      normalizedReadonlyPaths.length > 0 &&
      isPathAllowedByAllowPaths(normalizedPath, normalizedReadonlyPaths)
    ) {
      outOfScopeSet.add(normalizedPath);
      continue;
    }

    if (!allowWholeWorkspace && !isPathAllowedByAllowPaths(normalizedPath, normalizedAllowPaths)) {
      outOfScopeSet.add(normalizedPath);
      continue;
    }

    const segments = normalizedPath.split('/').filter((s) => s.length > 0);
    let curAbs = realWorktreeRoot;
    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      curAbs = path.join(curAbs, segments[segIdx]!);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(curAbs);
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') {
          break;
        }
        outOfScopeSet.add(normalizedPath);
        break;
      }
      if (lst.isSymbolicLink()) {
        let resolvedTarget: string;
        try {
          resolvedTarget = fs.realpathSync.native(curAbs);
        } catch {
          outOfScopeSet.add(normalizedPath);
          break;
        }
        if (!isSameOrInsideDir(realWorktreeRoot, resolvedTarget)) {
          outOfScopeSet.add(normalizedPath);
          break;
        }
        const relTarget = normalizeAllowPath(
          path.relative(realWorktreeRoot, resolvedTarget).replace(/\\/g, '/'),
        );
        if (relTarget.length === 0 || relTarget === '.' || isGitMetadataPath(relTarget)) {
          outOfScopeSet.add(normalizedPath);
          break;
        }
        if (
          normalizedReadonlyPaths.length > 0 &&
          isPathAllowedByAllowPaths(relTarget, normalizedReadonlyPaths)
        ) {
          outOfScopeSet.add(normalizedPath);
          break;
        }
        if (!allowWholeWorkspace && !isPathAllowedByAllowPaths(relTarget, normalizedAllowPaths)) {
          outOfScopeSet.add(normalizedPath);
          break;
        }
      }
    }
  }

  return {
    ok: outOfScopeSet.size === 0,
    outOfScopePaths: [...outOfScopeSet].sort(),
    changedPaths: sortedChangedPaths,
    effectiveBaseCommit,
  };
}

async function computeDiffBetweenRefs(
  ctx: WorktreeRuntimeContext,
  input: {
    readonly gitCwd: string;
    readonly fromRef: string;
    readonly toRef: string;
    readonly statOnly: boolean;
  },
): Promise<{
  readonly files: readonly DiffFileStat[];
  readonly unifiedDiff: string | null;
  readonly truncated: boolean;
}> {
  const [nameStatusStdout, numstatStdout] = await Promise.all([
    ctx.execGitOrThrow(
      input.gitCwd,
      ['diff', '--name-status', '-z', input.fromRef, input.toRef],
      'GIT_COMMAND_FAILED',
      400,
    ),
    ctx.execGitOrThrow(
      input.gitCwd,
      ['diff', '--numstat', '-z', input.fromRef, input.toRef],
      'GIT_COMMAND_FAILED',
      400,
    ),
  ]);

  const nameEntries = parseDiffNameStatusZ(nameStatusStdout);
  const numstatMap = parseDiffNumstatZ(numstatStdout);
  const files: DiffFileStat[] = nameEntries.map((entry) => {
    const counts = numstatMap.get(entry.path);
    return {
      path: entry.path,
      status: entry.status,
      additions: counts?.additions ?? 0,
      deletions: counts?.deletions ?? 0,
      previousPath: entry.previousPath,
    };
  });

  if (input.statOnly) {
    return {
      files,
      unifiedDiff: null,
      truncated: false,
    };
  }

  const rawUnified = await ctx.execGitOrThrow(
    input.gitCwd,
    ['diff', '--no-color', input.fromRef, input.toRef],
    'GIT_COMMAND_FAILED',
    400,
  );
  const truncatedResult = truncateUtf8ToMaxBytes(rawUnified, ctx.maxDiffBytes);
  return {
    files,
    unifiedDiff: truncatedResult.text,
    truncated: truncatedResult.truncated,
  };
}

export async function getPlanDiffImpl(
  ctx: WorktreeRuntimeContext,
  input: GetPlanDiffInput,
): Promise<PlanDiffResult> {
  const gitCwd =
    input.integrationWorktreePath !== undefined &&
    input.integrationWorktreePath !== null &&
    fs.existsSync(input.integrationWorktreePath)
      ? assertExistingDirectory(
          input.integrationWorktreePath,
          'NOT_GIT_BOUND',
          'Integration worktree',
        )
      : assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');

  const dirtySnapshotCommit = input.dirtySnapshotCommit ?? null;
  const effectiveBase = dirtySnapshotCommit ?? input.baseRef;
  const planIdFromBranch = extractPlanIdFromIntegrationBranch(input.integrationBranch);
  const candidateRefs = [
    ...(planIdFromBranch !== null ? [`refs/delegate/plans/${planIdFromBranch}/integration`] : []),
    `refs/heads/${input.integrationBranch}`,
    input.integrationBranch,
  ];
  const resolvedToRef = await ctx.resolvePlanRefOrHead(
    gitCwd,
    input.integrationWorktreePath ?? null,
    candidateRefs,
  );
  if (resolvedToRef === null) {
    throw new WorktreeManagerError(
      400,
      'GIT_COMMAND_FAILED',
      `Cannot resolve integration ref "${input.integrationBranch}" for plan diff.`,
      { integrationBranch: input.integrationBranch },
    );
  }
  const diff = await computeDiffBetweenRefs(ctx, {
    gitCwd,
    fromRef: effectiveBase,
    toRef: resolvedToRef,
    statOnly: input.statOnly ?? false,
  });

  return {
    baseRef: effectiveBase,
    headRef: input.integrationBranch,
    dirtySnapshotCommit,
    files: diff.files,
    unifiedDiff: diff.unifiedDiff,
    truncated: diff.truncated,
  };
}

export async function getSubtaskDiffImpl(
  ctx: WorktreeRuntimeContext,
  input: GetSubtaskDiffInput,
): Promise<SubtaskDiffResult> {
  const statOnly = input.statOnly ?? false;

  if (fs.existsSync(input.subtaskWorktreePath)) {
    const worktreeDir = assertExistingDirectory(
      input.subtaskWorktreePath,
      'NOT_GIT_BOUND',
      'Subtask worktree path',
    );
    const effectiveBaseCommit = await resolveEffectiveSubtaskBaseCommit(
      ctx,
      worktreeDir,
      input.baseCommit,
      input.integrationBranch,
    );
    const baselineEntries = loadSubtaskUntrackedBaseline(ctx.statePaths, worktreeDir);
    const statusStdout = await ctx.execGitOrThrow(worktreeDir, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    const { unchangedBaselinePaths, nonBaselineUntrackedPaths } = partitionUntrackedBaselineStatus(
      safeRealpath(worktreeDir),
      parsePorcelainStatusZ(statusStdout),
      baselineEntries,
    );
    const subtaskGitDir = path.resolve(
      (await ctx.execGitOrThrow(worktreeDir, ['rev-parse', '--absolute-git-dir'])).trim(),
    );

    fs.mkdirSync(ctx.statePaths.worktreesDir, { recursive: true });
    const tmpDir = path.join(ctx.statePaths.worktreesDir, `.tmp-diff-${crypto.randomUUID()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const tempIndexPath = path.join(tmpDir, 'index');
    const diffEnv = { GIT_INDEX_FILE: tempIndexPath };

    try {
      await ctx.execGitOrThrow(
        worktreeDir,
        ['--git-dir', subtaskGitDir, '--work-tree', worktreeDir, 'read-tree', effectiveBaseCommit],
        'GIT_COMMAND_FAILED',
        400,
        diffEnv,
      );
      await stageNonBaselineChanges(ctx, {
        worktreeDir,
        gitArgsPrefix: ['--git-dir', subtaskGitDir, '--work-tree', worktreeDir],
        envOverrides: diffEnv,
        unchangedBaselinePaths,
        nonBaselineUntrackedPaths,
      });
      const liveTreeSha = (
        await ctx.execGitOrThrow(
          worktreeDir,
          ['--git-dir', subtaskGitDir, '--work-tree', worktreeDir, 'write-tree'],
          'GIT_COMMAND_FAILED',
          400,
          diffEnv,
        )
      ).trim();

      const diff = await computeDiffBetweenRefs(ctx, {
        gitCwd: worktreeDir,
        fromRef: effectiveBaseCommit,
        toRef: liveTreeSha,
        statOnly,
      });
      return {
        baseRef: effectiveBaseCommit,
        headRef: input.subtaskBranch,
        files: diff.files,
        unifiedDiff: diff.unifiedDiff,
        truncated: diff.truncated,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  let gitCwd: string | null = null;
  if (input.repoPath !== undefined && fs.existsSync(input.repoPath)) {
    gitCwd = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  } else if (
    input.integrationWorktreePath !== undefined &&
    input.integrationWorktreePath !== null &&
    fs.existsSync(input.integrationWorktreePath)
  ) {
    gitCwd = assertExistingDirectory(
      input.integrationWorktreePath,
      'NOT_GIT_BOUND',
      'Integration worktree path',
    );
  }

  if (gitCwd === null) {
    throw new WorktreeManagerError(
      400,
      'NOT_GIT_BOUND',
      'Cannot inspect post-GC subtask diff without an existing repoPath or integrationWorktreePath.',
      { subtaskWorktreePath: input.subtaskWorktreePath },
    );
  }

  let headRef = input.mergedCommit ?? null;
  if (headRef === null) {
    const identity = extractSubtaskIdentityFromBranch(input.subtaskBranch);
    const candidateRefs = [
      ...(identity !== null
        ? [`refs/delegate/plans/${identity.planId}/subtasks/${identity.subtaskId}`]
        : []),
      `refs/heads/${input.subtaskBranch}`,
      input.subtaskBranch,
    ];
    headRef = await ctx.resolvePlanRefOrHead(gitCwd, null, candidateRefs);
    if (headRef === null) {
      throw new WorktreeManagerError(
        400,
        'GIT_COMMAND_FAILED',
        `Cannot resolve post-GC subtask ref "${input.subtaskBranch}".`,
        { subtaskBranch: input.subtaskBranch },
      );
    }
  }
  let fromRef = input.baseCommit;
  if (input.mergedCommit !== undefined && input.mergedCommit !== null) {
    if (input.mergedCommit === input.baseCommit) {
      fromRef = input.mergedCommit;
    } else {
      const parent2Check = await ctx.execGit(gitCwd, [
        'rev-parse',
        '--verify',
        '--quiet',
        `${input.mergedCommit}^2`,
      ]);
      if (parent2Check.ok) {
        let isDifferentSubtaskMerge = false;
        if (input.subtaskId !== undefined) {
          const subjectRes = await ctx.execGit(gitCwd, [
            'show',
            '-s',
            '--format=%s',
            input.mergedCommit,
          ]);
          const subject = subjectRes.ok ? subjectRes.stdout.trim() : '';
          const subjectMatch = /^merge\(subtask\): integrate (\S+) into /.exec(subject);
          if (subjectMatch?.[1] && subjectMatch[1] !== input.subtaskId) {
            isDifferentSubtaskMerge = true;
          }
        }
        if (isDifferentSubtaskMerge) {
          fromRef = input.mergedCommit;
        } else {
          const parent1Res = await ctx.execGit(gitCwd, [
            'rev-parse',
            '--verify',
            '--quiet',
            `${input.mergedCommit}^1`,
          ]);
          if (parent1Res.ok && parent1Res.stdout.trim().length > 0) {
            fromRef = parent1Res.stdout.trim();
          }
        }
      }
    }
  }

  const diff = await computeDiffBetweenRefs(ctx, {
    gitCwd,
    fromRef,
    toRef: headRef,
    statOnly,
  });
  return {
    baseRef: fromRef,
    headRef,
    files: diff.files,
    unifiedDiff: diff.unifiedDiff,
    truncated: diff.truncated,
  };
}

function parseRawModesZ(stdout: string): Map<string, { oldMode: string; newMode: string }> {
  const modes = new Map<string, { oldMode: string; newMode: string }>();
  const tokens = stdout.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i] ?? '';
    const fp = tokens[i + 1] ?? '';
    const parts = meta.startsWith(':') && fp ? meta.slice(1).split(' ') : [];
    if (parts.length >= 2) {
      modes.set(normalizeAllowPath(fp), { oldMode: parts[0]!, newMode: parts[1]! });
    }
  }
  return modes;
}

function splitDiffByFile(rawDiff: string): Map<string, string> {
  const byFile = new Map<string, string>();
  for (const sec of rawDiff.split(/^(?=diff --git )/m)) {
    if (!sec.startsWith('diff --git ')) continue;
    const hdr = sec.slice(0, sec.includes('\n') ? sec.indexOf('\n') : sec.length).trim();
    const rawPath =
      /^\+\+\+ b\/(.+)$/m.exec(sec)?.[1] ?? /^diff --git a\/(.+?) b\/(.+)$/.exec(hdr)?.[2] ?? '';
    const fp = normalizeAllowPath(rawPath.trim());
    if (fp) byFile.set(fp, sec);
  }
  return byFile;
}

async function readBaseCodeowners(ctx: WorktreeRuntimeContext, cwd: string, ref: string) {
  for (const p of ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']) {
    const res = await ctx.execGit(cwd, ['show', `${ref}:${p}`]);
    if (res.ok && res.stdout.trim()) return res.stdout;
  }
  return null;
}

export async function inspectPlanRefHighRiskInputImpl(
  ctx: WorktreeRuntimeContext,
  input: { readonly gitCwd: string; readonly fromRef: string; readonly toRef: string },
): Promise<EvaluateHighRiskDiffInput> {
  const { gitCwd: cwd, fromRef, toRef } = input;
  const g = (flags: string[]) =>
    ctx.execGitOrThrow(
      cwd,
      ['diff', ...flags, '--no-renames', fromRef, toRef],
      'GIT_COMMAND_FAILED',
      400,
    );
  const [rawRes, numRes, uniRes, codeownersText] = await Promise.all([
    g(['--raw', '-z']),
    g(['--numstat', '-z']),
    g(['--no-color']),
    readBaseCodeowners(ctx, cwd, fromRef),
  ]);
  const modes = parseRawModesZ(rawRes);
  const byFile = splitDiffByFile(uniRes);
  const bins = new Set(
    numRes
      .split('\0')
      .filter((t) => t.startsWith('-\t-\t'))
      .map((t) => normalizeAllowPath(t.slice(4))),
  );
  const paths = new Set([...modes.keys(), ...bins, ...byFile.keys()]);
  const files: HighRiskDiffFileInput[] = [...paths].sort().map((fp) => ({
    path: fp,
    ...modes.get(fp),
    isBinary: bins.has(fp),
    ...(byFile.has(fp) ? { unifiedDiff: byFile.get(fp)! } : {}),
  }));
  return { diffRevisionKey: `${fromRef}..${toRef}`, files, codeownersText };
}

export async function inspectWorkingTreeHighRiskInputImpl(
  ctx: WorktreeRuntimeContext,
  input: {
    readonly cwd: string;
    readonly baseCommit: string;
    readonly planId?: string;
    readonly subtaskId?: string;
  },
): Promise<EvaluateHighRiskDiffInput> {
  const wt = assertExistingDirectory(input.cwd, 'NOT_GIT_BOUND', 'Worktree path');
  const baseline = loadSubtaskUntrackedBaseline(ctx.statePaths, wt, input.planId, input.subtaskId);
  const stOut = await ctx.execGitOrThrow(wt, ['status', '--porcelain=v1', '-z', '-uall']);
  const part = partitionUntrackedBaselineStatus(
    safeRealpath(wt),
    parsePorcelainStatusZ(stOut),
    baseline,
  );
  const gitDir = path.resolve(
    (await ctx.execGitOrThrow(wt, ['rev-parse', '--absolute-git-dir'])).trim(),
  );
  fs.mkdirSync(ctx.statePaths.worktreesDir, { recursive: true });
  const tmpDir = path.join(ctx.statePaths.worktreesDir, `.tmp-fuse-${crypto.randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const env = { GIT_INDEX_FILE: path.join(tmpDir, 'index') };
  const pfx = ['--git-dir', gitDir, '--work-tree', wt];
  try {
    await ctx.execGitOrThrow(
      wt,
      [...pfx, 'read-tree', input.baseCommit],
      'GIT_COMMAND_FAILED',
      400,
      env,
    );
    await stageNonBaselineChanges(ctx, {
      worktreeDir: wt,
      gitArgsPrefix: pfx,
      envOverrides: env,
      ...part,
    });
    const liveTree = (
      await ctx.execGitOrThrow(wt, [...pfx, 'write-tree'], 'GIT_COMMAND_FAILED', 400, env)
    ).trim();
    const report = await inspectPlanRefHighRiskInputImpl(ctx, {
      gitCwd: wt,
      fromRef: input.baseCommit,
      toRef: liveTree,
    });
    const cached = await ctx.execGit(wt, [
      'diff',
      '--raw',
      '-z',
      '--no-renames',
      '--cached',
      input.baseCommit,
    ]);
    if (!cached.ok || !cached.stdout) return report;
    const byPath = new Map(report.files.map((f) => [f.path, f]));
    for (const [fp, mode] of parseRawModesZ(cached.stdout)) {
      const ex = byPath.get(fp);
      if (ex) byPath.set(fp, { ...ex, ...mode });
      else if (mode.newMode === '100755' && mode.oldMode !== '100755')
        byPath.set(fp, { path: fp, ...mode, isBinary: false });
    }
    return { ...report, files: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
}
