import fs from 'node:fs';
import { normalizeAllowPath } from '@agent-delegate/contracts';
import path from 'node:path';
import { assertValidPathInput, StateRootSecurityError } from '../../config/index.js';
import {
  scanAncestorGitDiscoveryForBlockingEntries,
  scanGitDirForBlockingEntries,
} from './git-dir-blocking-scanner.js';
import {
  fingerprintGitMetadataInDir,
  fingerprintRootDotGit,
} from './git-dir-security-fingerprints.js';
import {
  captureDirectorySnapshot,
  collectGitIgnoredTopLevelDirs,
  execGitOrThrow,
  execGitRaw,
  fingerprintWorktreePath,
  parseGitStatusPorcelainZ,
  queryGitStagedIndexFingerprints,
} from './git-exec-and-fingerprints.js';
import {
  anchorSuppliedRootRaw,
  formatGitBlockingHitMessage,
  ROOT_DOT_GIT_META_KEY,
  BULK_UNTRACKED_STAT_FINGERPRINT_THRESHOLD,
  DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH,
  DEFAULT_MAX_NESTED_GIT_SCAN_DIRS,
  DEFAULT_MAX_NESTED_GIT_SCAN_ENTRIES,
  DEFAULT_MAX_SNAPSHOT_DEPTH,
  DEFAULT_MAX_SNAPSHOT_FILES,
  readGitHeadRefRaw,
  safeRealpathOrSelf,
} from './git-fs-primitives.js';
import {
  buildGitRefsDigestExcludingSiblingWorktrees,
  collectOtherCheckoutBranchRefs,
} from './git-refs-digest.js';
import {
  assertWorkspaceSafetyScanComplete,
  type NestedGitScanResult,
  scanNestedGitEntries,
} from './nested-git-scanner.js';
import {
  type CaptureBaselineOptions,
  type GitStatusEntryFingerprint,
  SandboxError,
  type WorkspaceBaseline,
} from './types.js';

export async function checkGitClean(cwd: string): Promise<boolean> {
  const anchored = anchorSuppliedRootRaw(assertValidPathInput(cwd, 'cwd'));
  const resolved = anchored ?? path.resolve(assertValidPathInput(cwd, 'cwd'));
  let real: string | null = null;
  try {
    // Native realpath applies kernel component order (symlink expansion before `..`).
    real = fs.realpathSync.native(resolved);
  } catch {
    // Let execGitOrThrow surface invalid/missing cwd errors identically.
  }

  if (real !== null) {
    // 1. Pre-`git` ancestor `.git/**`, config, alternates, symref, and bare-repo FIFO sweep.
    const hit = scanAncestorGitDiscoveryForBlockingEntries(real);
    if (hit !== null) {
      throw new SandboxError(
        'GIT_COMMAND_FAILED',
        formatGitBlockingHitMessage('Protected Git plumbing entry', hit.path, hit.kind),
        { targetPath: real },
      );
    }

    // 2. Resolve true worktree top-level (empirically verified NOT to open workspace
    //    `.gitignore`/`.gitattributes`/`.gitmodules` or sibling/child nested `.git` FIFOs).
    const topLevelOut = await execGitOrThrow(real, ['rev-parse', '--show-toplevel']);
    const gitTopLevel = safeRealpathOrSelf(topLevelOut.trim());

    // 3. Pre-`git status` workspace `.gitignore`/`.gitattributes`/`.gitmodules` & nested `.git` FIFO sweep.
    const ignoredTopDirs = await collectGitIgnoredTopLevelDirs(gitTopLevel);
    const wsScan = scanNestedGitEntries(gitTopLevel, {
      maxDirs: DEFAULT_MAX_NESTED_GIT_SCAN_DIRS,
      maxEntries: DEFAULT_MAX_NESTED_GIT_SCAN_ENTRIES,
      maxDepth: DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH,
      checkBlockingGitEntries: true,
      failFastOnBlocking: true,
      realCwdForAncestorCheck: real,
      skipFingerprinting: true,
      deferredTopLevelDirs: ignoredTopDirs,
    });
    if (wsScan.blockingEntries.length > 0) {
      const first = wsScan.blockingEntries[0]!;
      throw new SandboxError(
        'GIT_COMMAND_FAILED',
        formatGitBlockingHitMessage('Workspace Git entry', first.path, first.kind),
        { targetPath: gitTopLevel },
      );
    }
    await assertWorkspaceSafetyScanComplete(wsScan, gitTopLevel, 'GIT_COMMAND_FAILED');
  }

  const output = await execGitOrThrow(resolved, ['status', '--porcelain=v1', '-z', '-uall']);
  return output.length === 0;
}

/**
 * Captures a baseline workspace snapshot before a driver turn starts.
 * Supports:
 * - L1 repo-less mode (`cwd === undefined || cwd === null`) -> `mode: 'none'`
 * - Git repository or linked `git worktree` -> `mode: 'git'` (HEAD + status + index/worktree SHA-256 + `.git` metadata)
 * - Non-Git directory fallback -> `mode: 'directory_snapshot'` (unless `requireGitRepo: true`)
 */
export async function captureWorkspaceBaseline(
  cwd: string | null | undefined,
  opts?: CaptureBaselineOptions,
): Promise<WorkspaceBaseline> {
  return captureWorkspaceBaselineInternal(cwd, opts, undefined);
}

export async function captureWorkspaceBaselineInternal(
  cwd: string | null | undefined,
  opts: CaptureBaselineOptions | undefined,
  precomputedWorkspaceScan: NestedGitScanResult | undefined,
): Promise<WorkspaceBaseline> {
  const capturedAt = new Date().toISOString();
  const skipNestedGitScan = opts?.skipNestedGitScan === true;

  if (cwd === undefined || cwd === null) {
    if (opts?.requireGitRepo === true) {
      throw new SandboxError(
        'NOT_A_GIT_REPOSITORY',
        'requireGitRepo is true, but no workspace cwd was provided.',
      );
    }
    return {
      mode: 'none',
      cwd: null,
      realCwd: null,
      gitTopLevel: null,
      gitDir: null,
      gitCommonDir: null,
      headCommit: null,
      headRef: null,
      refsDigest: null,
      gitStatusClean: null,
      gitEntries: new Map(),
      gitMetadataHashes: new Map(),
      nestedGitEntries: new Map(),
      nestedGitScanTruncated: false,
      nestedGitNonNodeModulesTruncated: false,
      skipNestedGitScan,
      directoryEntries: new Map(),
      capturedAt,
    };
  }

  const resolvedCwd = anchorSuppliedRootRaw(assertValidPathInput(cwd, 'cwd')) ?? path.resolve(cwd);
  let cwdStat: fs.Stats;
  try {
    cwdStat = fs.statSync(resolvedCwd);
  } catch (err) {
    throw new StateRootSecurityError(
      'INVALID_PATH',
      `Workspace cwd does not exist or is inaccessible: ${resolvedCwd}`,
      { targetPath: resolvedCwd, cause: err },
    );
  }
  if (!cwdStat.isDirectory()) {
    throw new StateRootSecurityError(
      'NOT_A_DIRECTORY',
      `Workspace cwd is not a directory: ${resolvedCwd}`,
      { targetPath: resolvedCwd },
    );
  }

  // Native realpath on the ORIGINAL spelling: kernel component order (symlink expansion before
  // `..`), never a lexical collapse of the supplied root.
  const realCwd = fs.realpathSync.native(resolvedCwd);
  if (!skipNestedGitScan) {
    const ancestorFifoHit = scanAncestorGitDiscoveryForBlockingEntries(realCwd);
    if (ancestorFifoHit !== null) {
      throw new SandboxError(
        'GIT_COMMAND_FAILED',
        formatGitBlockingHitMessage(
          'Protected Git plumbing entry',
          ancestorFifoHit.path,
          ancestorFifoHit.kind,
        ),
        { targetPath: realCwd },
      );
    }
  }

  const insideCheck = await execGitRaw(realCwd, ['rev-parse', '--is-inside-work-tree']);

  if (insideCheck.ok && insideCheck.stdout.trim() === 'true') {
    const [topLevelOut, gitDirOut, gitCommonDirRes] = await Promise.all([
      execGitOrThrow(realCwd, ['rev-parse', '--show-toplevel']),
      execGitOrThrow(realCwd, ['rev-parse', '--git-dir']),
      execGitRaw(realCwd, ['rev-parse', '--git-common-dir']),
    ]);

    const gitTopLevel = fs.realpathSync(topLevelOut.trim());
    const gitDir = fs.realpathSync(path.resolve(realCwd, gitDirOut.trim()));
    const gitCommonDir =
      gitCommonDirRes.ok && gitCommonDirRes.stdout.trim().length > 0
        ? fs.realpathSync(path.resolve(realCwd, gitCommonDirRes.stdout.trim()))
        : gitDir;

    let nestedScan: {
      readonly entries: Map<string, string>;
      readonly truncated: boolean;
      readonly nonNodeModulesTruncated: boolean;
    };
    if (skipNestedGitScan) {
      nestedScan = {
        entries: new Map(),
        truncated: false,
        nonNodeModulesTruncated: false,
      };
    } else {
      // Defense-in-depth post-discovery GitDir check before running git status/for-each-ref.
      const postDiscoveryHit = scanGitDirForBlockingEntries(
        gitDir,
        gitCommonDir !== gitDir ? gitCommonDir : null,
        gitTopLevel,
      );
      if (postDiscoveryHit !== null) {
        throw new SandboxError(
          'GIT_COMMAND_FAILED',
          formatGitBlockingHitMessage(
            'Protected Git plumbing entry',
            postDiscoveryHit.path,
            postDiscoveryHit.kind,
          ),
          { targetPath: gitTopLevel },
        );
      }

      // Single-pass workspace safety + nested `.git` BFS runs BEFORE `git status` (reused when precomputed).
      const computedScan =
        precomputedWorkspaceScan !== undefined && precomputedWorkspaceScan.rootDir === gitTopLevel
          ? precomputedWorkspaceScan
          : scanNestedGitEntries(gitTopLevel, {
              maxDirs: opts?.maxNestedGitScanDirs ?? DEFAULT_MAX_NESTED_GIT_SCAN_DIRS,
              maxEntries: opts?.maxNestedGitScanEntries ?? DEFAULT_MAX_NESTED_GIT_SCAN_ENTRIES,
              maxDepth: opts?.maxNestedGitScanDepth ?? DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH,
              checkBlockingGitEntries: true,
              failFastOnBlocking: true,
              realCwdForAncestorCheck: realCwd,
              deferredTopLevelDirs: await collectGitIgnoredTopLevelDirs(gitTopLevel),
            });
      if (computedScan.blockingEntries.length > 0) {
        const first = computedScan.blockingEntries[0]!;
        throw new SandboxError(
          'GIT_COMMAND_FAILED',
          formatGitBlockingHitMessage('Workspace Git entry', first.path, first.kind),
          { targetPath: gitTopLevel },
        );
      }
      await assertWorkspaceSafetyScanComplete(computedScan, gitTopLevel, 'GIT_COMMAND_FAILED');
      nestedScan = computedScan;
    }

    const preOwnedByOtherCheckouts = collectOtherCheckoutBranchRefs(
      gitTopLevel,
      gitDir,
      gitCommonDir,
    );
    const [headRes, statusStdout, forEachRefStdout] = await Promise.all([
      execGitRaw(gitTopLevel, ['rev-parse', '--verify', 'HEAD']),
      execGitOrThrow(gitTopLevel, ['status', '--porcelain=v1', '-z', '-uall']),
      execGitOrThrow(gitTopLevel, [
        'for-each-ref',
        '--sort=refname',
        '--format=%(refname)%00%(objectname)%00%(symref)%00',
      ]),
    ]);

    const headCommit =
      headRes.ok && headRes.stdout.trim().length > 0 ? headRes.stdout.trim() : null;
    const headRef = readGitHeadRefRaw(gitDir);
    const refsDigest = buildGitRefsDigestExcludingSiblingWorktrees(
      forEachRefStdout,
      gitDir,
      gitCommonDir,
      gitTopLevel,
      preOwnedByOtherCheckouts,
    );

    const parsedRecords = parseGitStatusPorcelainZ(statusStdout);

    const stagedPaths = parsedRecords
      .filter((r) => {
        const x = r.xy[0]!;
        return x !== ' ' && x !== '?' && x !== '!';
      })
      .map((r) => r.path);

    const stagedIndexMap = await queryGitStagedIndexFingerprints(gitTopLevel, stagedPaths);

    let untrackedCount = 0;
    for (const rec of parsedRecords) {
      if (rec.xy === '??') {
        untrackedCount += 1;
      }
    }
    const useStatOnlyForUntracked = untrackedCount > BULK_UNTRACKED_STAT_FINGERPRINT_THRESHOLD;

    const gitEntries = new Map<string, GitStatusEntryFingerprint>();
    for (const rec of parsedRecords) {
      const normalizedRel = normalizeAllowPath(rec.path);
      const absPath = path.join(gitTopLevel, normalizedRel);
      const indexFp = stagedIndexMap.get(rec.path);
      gitEntries.set(rec.path, {
        path: rec.path,
        ...(rec.origPath !== undefined ? { origPath: rec.origPath } : {}),
        xy: rec.xy,
        ...(indexFp !== undefined ? { indexMode: indexFp.mode, indexSha: indexFp.sha } : {}),
        worktree: fingerprintWorktreePath(
          absPath,
          rec.xy === '??' && useStatOnlyForUntracked ? { statOnly: true } : undefined,
        ),
      });
    }

    const gitMetadataHashes = new Map<string, string>();
    const rootDotGitFp = fingerprintRootDotGit(gitTopLevel);
    if (rootDotGitFp !== null) {
      gitMetadataHashes.set(ROOT_DOT_GIT_META_KEY, rootDotGitFp);
    }
    fingerprintGitMetadataInDir(gitDir, '', gitMetadataHashes);
    if (gitCommonDir !== gitDir) {
      fingerprintGitMetadataInDir(gitCommonDir, 'common/', gitMetadataHashes);
    }

    return {
      mode: 'git',
      cwd: resolvedCwd,
      realCwd,
      gitTopLevel,
      gitDir,
      gitCommonDir,
      headCommit,
      headRef,
      refsDigest,
      gitStatusClean: parsedRecords.length === 0,
      gitEntries,
      gitMetadataHashes,
      nestedGitEntries: nestedScan.entries,
      nestedGitScanTruncated: nestedScan.truncated,
      nestedGitNonNodeModulesTruncated: nestedScan.nonNodeModulesTruncated,
      skipNestedGitScan,
      directoryEntries: new Map(),
      capturedAt,
    };
  }

  if (opts?.requireGitRepo === true) {
    throw new SandboxError(
      'NOT_A_GIT_REPOSITORY',
      `Workspace "${resolvedCwd}" is not a Git repository.`,
      { targetPath: resolvedCwd },
    );
  }

  const maxFiles = opts?.maxSnapshotFiles ?? DEFAULT_MAX_SNAPSHOT_FILES;
  const maxDepth = opts?.maxSnapshotDepth ?? DEFAULT_MAX_SNAPSHOT_DEPTH;
  const directoryEntries = captureDirectorySnapshot(realCwd, maxFiles, maxDepth, {
    tolerateLimitExceeded: skipNestedGitScan,
  });

  return {
    mode: 'directory_snapshot',
    cwd: resolvedCwd,
    realCwd,
    gitTopLevel: null,
    gitDir: null,
    gitCommonDir: null,
    headCommit: null,
    headRef: null,
    refsDigest: null,
    gitStatusClean: null,
    gitEntries: new Map(),
    gitMetadataHashes: new Map(),
    nestedGitEntries: new Map(),
    nestedGitScanTruncated: false,
    nestedGitNonNodeModulesTruncated: false,
    skipNestedGitScan,
    directoryEntries,
    capturedAt,
  };
}
