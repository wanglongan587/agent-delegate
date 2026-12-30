import fs from 'node:fs';
import path from 'node:path';
import { normalizeAllowPath } from '@agent-delegate/contracts';
import {
  isGitMetadataPath,
  isGitMetadataSegmentFast,
  isPathAllowedByAllowPaths,
  isStrictlyInside,
  normalizeAndValidateAllowPaths,
  toPosixRelative,
} from '../../domain/allow-paths/path-policy.js';
import { captureWorkspaceBaselineInternal } from './baseline-scanner.js';
import { fingerprintNestedGitEntry } from './git-dir-security-fingerprints.js';
import {
  execGitOrThrow,
  gitEntryFingerprintsEqual,
  parseGitDiffNameStatusZ,
  worktreeFingerprintsEqual,
} from './git-exec-and-fingerprints.js';
import {
  CORE_NON_REGULAR_META_KEY_REGEX,
  DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH,
  NON_REGULAR_HEAD_SENTINEL,
  ROOT_DOT_GIT_META_KEY,
  DEFAULT_MAX_NESTED_GIT_SCAN_DIRS,
  DEFAULT_MAX_NESTED_GIT_SCAN_ENTRIES,
} from './git-fs-primitives.js';
import {
  buildGitRefsDigest,
  buildGitRefsDigestExcludingSiblingWorktrees,
  collectOtherCheckoutBranchRefs,
  parseScopedRefsDigest,
  scopedRefsDigestsMatch,
} from './git-refs-digest.js';
import type { NestedGitScanResult } from './nested-git-scanner.js';
import {
  checkSymlinkEscapeForChangedPath,
  queryGitIndexSymlinks,
  queryGitTreeSymlinks,
  readGitBlobTarget,
  validateSymlinkTarget,
} from './symlink-reparse-guard.js';
import {
  type AllowPathsVerificationResult,
  type AllowPathViolation,
  type GitStatusEntryFingerprint,
  SandboxError,
  type VerifyAllowPathsOptions,
  type WorkspaceBaseline,
  type WorktreeEntryFingerprint,
} from './types.js';
import {
  runPreGitSafetySweep,
  verifyNestedGitLayersPostTurn,
} from './verify-workspace-precheck.js';

export async function verifyAllowPaths(
  cwd: string | null | undefined,
  baseline: WorkspaceBaseline,
  allowPaths: readonly string[],
  opts?: VerifyAllowPathsOptions,
): Promise<AllowPathsVerificationResult> {
  // Always validate allowPaths and readonlyPaths upfront regardless of workspace mode.
  const normalizedAllowPaths = normalizeAndValidateAllowPaths(allowPaths);
  const normalizedReadonlyPaths = normalizeAndValidateAllowPaths(opts?.readonlyPaths ?? []);

  if (cwd === undefined || cwd === null) {
    if (baseline.mode !== 'none') {
      throw new SandboxError(
        'BASELINE_MISMATCH',
        `Baseline mode is "${baseline.mode}", but verifyAllowPaths received null/undefined cwd.`,
      );
    }
    return {
      ok: true,
      mode: 'none',
      gitStatusClean: null,
      headChanged: false,
      changedPaths: [],
      outOfScopePaths: [],
      violations: [],
    };
  }

  if (baseline.mode === 'none') {
    throw new SandboxError(
      'BASELINE_MISMATCH',
      `Baseline mode is "none", but verifyAllowPaths received cwd "${cwd}".`,
      { targetPath: cwd },
    );
  }

  // Defensive normalization for legacy stripped `WorkspaceBaseline` objects (e.g., callers omitting
  // additive Iter 2/3 fields: gitCommonDir, headRef, refsDigest, nestedGitEntries,
  // nestedGitScanTruncated, nestedGitNonNodeModulesTruncated).
  const baselineRealCwd =
    typeof baseline.realCwd === 'string' && baseline.realCwd.length > 0 ? baseline.realCwd : null;
  const baselineGitTopLevel =
    typeof baseline.gitTopLevel === 'string' && baseline.gitTopLevel.length > 0
      ? baseline.gitTopLevel
      : null;
  const baselineGitDir =
    typeof baseline.gitDir === 'string' && baseline.gitDir.length > 0 ? baseline.gitDir : null;
  const baselineGitCommonDir =
    typeof baseline.gitCommonDir === 'string' && baseline.gitCommonDir.length > 0
      ? baseline.gitCommonDir
      : null;
  const baselineHeadCommit =
    typeof baseline.headCommit === 'string' && baseline.headCommit.length > 0
      ? baseline.headCommit
      : null;
  const baselineHeadRef =
    typeof baseline.headRef === 'string' && baseline.headRef.length > 0 ? baseline.headRef : null;
  const baselineRefsDigest =
    typeof baseline.refsDigest === 'string' && baseline.refsDigest.length > 0
      ? baseline.refsDigest
      : null;
  const baselineGitEntries: ReadonlyMap<string, GitStatusEntryFingerprint> =
    baseline.gitEntries instanceof Map ? baseline.gitEntries : new Map();
  const baselineGitMetadataHashes: ReadonlyMap<string, string> =
    baseline.gitMetadataHashes instanceof Map ? baseline.gitMetadataHashes : new Map();
  const baselineNestedGitEntries: ReadonlyMap<string, string> =
    baseline.nestedGitEntries instanceof Map ? baseline.nestedGitEntries : new Map();
  const baselineNestedGitNonNodeModulesTruncated =
    baseline.nestedGitNonNodeModulesTruncated === true;
  const baselineDirectoryEntries: ReadonlyMap<string, WorktreeEntryFingerprint> =
    baseline.directoryEntries instanceof Map ? baseline.directoryEntries : new Map();

  const maxNestedDirs = opts?.maxNestedGitScanDirs ?? DEFAULT_MAX_NESTED_GIT_SCAN_DIRS;
  const maxNestedEntries = opts?.maxNestedGitScanEntries ?? DEFAULT_MAX_NESTED_GIT_SCAN_ENTRIES;
  const maxNestedDepth = opts?.maxNestedGitScanDepth ?? DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH;
  const skipNestedGitScan = opts?.skipNestedGitScan === true || baseline.skipNestedGitScan === true;

  // Structural pre-`git` safety sweep (Steps 2a-2d): guarantees zero 15s FIFO hangs across
  // `.git/**`, config `[include]`/`[includeIf]`/`core.*`, `HEAD` symref chains, loose objects,
  // nested `.git` dir/gitfiles, bare-repo lookalikes, and workspace `.gitignore`/`.gitattributes`/`.gitmodules`
  // while strictly preserving ADR 0004 sibling worktree isolation, `S.1c` `BASELINE_MISMATCH`, and zero double-scan.

  let precomputedWorkspaceScan: NestedGitScanResult | undefined;
  if (baseline.mode === 'git') {
    const preflight = await runPreGitSafetySweep({
      cwd,
      baselineGitTopLevel,
      baselineGitDir,
      baselineGitCommonDir,
      baselineGitMetadataHashes,
      skipNestedGitScan,
      maxNestedDirs,
      maxNestedEntries,
      maxNestedDepth,
      opts,
    });
    if (preflight.earlyResult !== null) {
      return preflight.earlyResult;
    }
    precomputedWorkspaceScan = preflight.precomputedWorkspaceScan;
  }

  const current = await captureWorkspaceBaselineInternal(
    cwd,
    {
      ...(skipNestedGitScan ? { skipNestedGitScan: true } : {}),
      ...(opts?.requireGitRepo !== undefined ? { requireGitRepo: opts.requireGitRepo } : {}),
      ...(opts?.maxSnapshotFiles !== undefined ? { maxSnapshotFiles: opts.maxSnapshotFiles } : {}),
      ...(opts?.maxSnapshotDepth !== undefined ? { maxSnapshotDepth: opts.maxSnapshotDepth } : {}),
      ...(opts?.maxNestedGitScanDirs !== undefined
        ? { maxNestedGitScanDirs: opts.maxNestedGitScanDirs }
        : {}),
      ...(opts?.maxNestedGitScanEntries !== undefined
        ? { maxNestedGitScanEntries: opts.maxNestedGitScanEntries }
        : {}),
      ...(opts?.maxNestedGitScanDepth !== undefined
        ? { maxNestedGitScanDepth: opts.maxNestedGitScanDepth }
        : {}),
    },
    precomputedWorkspaceScan,
  );

  if (current.mode !== baseline.mode) {
    // Special case: baseline was a Git subdirectory and the turn injected a broken `.git`
    // inside that subdirectory (breaking `git rev-parse --is-inside-work-tree` while root `.git` is intact).
    if (
      baseline.mode === 'git' &&
      current.mode !== 'git' &&
      baselineGitTopLevel !== null &&
      baselineRealCwd !== null &&
      baselineRealCwd !== baselineGitTopLevel &&
      isStrictlyInside(baselineGitTopLevel, baselineRealCwd)
    ) {
      const subdirGitViolations: AllowPathViolation[] = [];
      let probe = baselineRealCwd;
      while (probe !== baselineGitTopLevel && isStrictlyInside(baselineGitTopLevel, probe)) {
        try {
          const dirents = fs.readdirSync(probe, { withFileTypes: true });
          for (const d of dirents) {
            if (!isGitMetadataSegmentFast(d.name)) {
              continue;
            }
            const absEntry = path.join(probe, d.name);
            const relEntry = toPosixRelative(baselineGitTopLevel, absEntry);
            const nextFp = fingerprintNestedGitEntry(absEntry);
            if (baselineNestedGitEntries.get(relEntry) !== nextFp) {
              subdirGitViolations.push({
                path: relEntry,
                reason: 'git_metadata_protected',
                message: `Protected nested .git entry "${relEntry}" was created or modified during the turn.`,
              });
            }
          }
        } catch {
          // Ignore unreadable ancestor.
        }
        const parent = path.dirname(probe);
        if (parent === probe) {
          break;
        }
        probe = parent;
      }
      if (subdirGitViolations.length > 0) {
        return {
          ok: false,
          mode: 'git',
          gitStatusClean: null,
          headChanged: false,
          changedPaths: [],
          outOfScopePaths: [...new Set(subdirGitViolations.map((v) => v.path))].sort(),
          violations: subdirGitViolations,
        };
      }
    }

    throw new SandboxError(
      'BASELINE_MISMATCH',
      `Workspace mode changed between baseline ("${baseline.mode}") and verification ("${current.mode}").`,
      { targetPath: cwd },
    );
  }

  // Same-mode Git repository hijack detection (e.g., `git init` inside subdir or worktree gitfile redirect).
  if (
    baseline.mode === 'git' &&
    (baselineGitTopLevel !== current.gitTopLevel || baselineGitDir !== current.gitDir)
  ) {
    const relNewGit =
      baselineGitTopLevel !== null &&
      current.gitTopLevel !== null &&
      isStrictlyInside(baselineGitTopLevel, current.gitTopLevel)
        ? `${toPosixRelative(baselineGitTopLevel, current.gitTopLevel)}/.git`
        : '.git';
    return {
      ok: false,
      mode: 'git',
      gitStatusClean: current.gitStatusClean,
      headChanged: baselineHeadCommit !== current.headCommit,
      changedPaths: [],
      outOfScopePaths: [relNewGit],
      violations: [
        {
          path: relNewGit,
          reason: 'git_metadata_protected',
          message: `Git repository root or gitDir changed during the turn (detected at "${relNewGit}").`,
        },
      ],
    };
  }

  const violations: AllowPathViolation[] = [];
  const seenViolationKeys = new Set<string>();
  const outOfScopeSet = new Set<string>();
  const addViolation = (violation: AllowPathViolation): void => {
    const key = `${violation.reason}\0${violation.path}`;
    if (!seenViolationKeys.has(key)) {
      seenViolationKeys.add(key);
      violations.push(violation);
    }
    outOfScopeSet.add(violation.path);
  };

  const changedSet = new Set<string>();
  let headChanged = false;

  if (baseline.mode === 'git') {
    const gitTopLevel = current.gitTopLevel!;
    headChanged = baselineHeadCommit !== current.headCommit;

    // A. Stealth commit diff (baseline HEAD -> current HEAD).
    if (headChanged) {
      if (baselineHeadCommit !== null && current.headCommit !== null) {
        const diffOut = await execGitOrThrow(gitTopLevel, [
          'diff',
          '--name-status',
          '-z',
          '--no-renames',
          baselineHeadCommit,
          current.headCommit,
        ]);
        for (const p of parseGitDiffNameStatusZ(diffOut)) {
          changedSet.add(p);
        }
      } else if (baselineHeadCommit === null && current.headCommit !== null) {
        const diffTreeOut = await execGitOrThrow(gitTopLevel, [
          'diff-tree',
          '--no-commit-id',
          '--name-status',
          '-r',
          '-z',
          '--root',
          current.headCommit,
        ]);
        for (const p of parseGitDiffNameStatusZ(diffTreeOut)) {
          changedSet.add(p);
        }
      } else if (baselineHeadCommit !== null && current.headCommit === null) {
        addViolation({
          path: '.git/HEAD',
          reason: 'git_metadata_protected',
          message: 'Git HEAD became invalid or unborn during the turn.',
        });
      }
    }

    // B. Working-tree & index status diff vs baseline (handles pre-existing dirty repos accurately).
    const allStatusKeys = new Set<string>([
      ...baselineGitEntries.keys(),
      ...current.gitEntries.keys(),
    ]);
    for (const key of allStatusKeys) {
      const prev = baselineGitEntries.get(key);
      const next = current.gitEntries.get(key);

      if (prev === undefined && next !== undefined) {
        changedSet.add(next.path);
        if (next.origPath !== undefined) {
          changedSet.add(next.origPath);
        }
      } else if (prev !== undefined && next === undefined) {
        changedSet.add(prev.path);
        if (prev.origPath !== undefined) {
          changedSet.add(prev.origPath);
        }
      } else if (
        prev !== undefined &&
        next !== undefined &&
        !gitEntryFingerprintsEqual(prev, next)
      ) {
        changedSet.add(next.path);
        if (next.origPath !== undefined) {
          changedSet.add(next.origPath);
        }
        if (prev.origPath !== undefined) {
          changedSet.add(prev.origPath);
        }
      }
    }

    // C. `.git` metadata tampering checks (config, config.worktree, commondir, gitdir, info/*, hooks/*, modules/*, root .git).
    const allMetaKeys = new Set<string>([
      ...baselineGitMetadataHashes.keys(),
      ...current.gitMetadataHashes.keys(),
    ]);
    for (const metaKey of [...allMetaKeys].sort()) {
      const prevHash = baselineGitMetadataHashes.get(metaKey);
      const nextHash = current.gitMetadataHashes.get(metaKey);
      const displayPath = metaKey === ROOT_DOT_GIT_META_KEY ? '.git' : `.git/${metaKey}`;
      if (prevHash !== nextHash) {
        addViolation({
          path: displayPath,
          reason: 'git_metadata_protected',
          message: `Protected Git metadata "${displayPath}" was modified during the turn.`,
        });
      } else if (nextHash !== undefined && CORE_NON_REGULAR_META_KEY_REGEX.test(metaKey)) {
        addViolation({
          path: displayPath,
          reason: 'git_metadata_protected',
          message: `Protected Git plumbing entry "${displayPath}" is a symlink or non-regular file.`,
        });
      }
    }

    // C2. Unconditional non-regular `.git/HEAD` violation regardless of `readOnly` (catches legacy symref symlinks!).
    if (current.headRef === NON_REGULAR_HEAD_SENTINEL) {
      addViolation({
        path: '.git/HEAD',
        reason: 'git_metadata_protected',
        message: 'Git HEAD is not a regular file (e.g. replaced with a symlink or special file).',
      });
    }

    // D. Read-only empty commit, symbolic HEAD branch mutation, and full `refsDigest` mutation protection.
    const headRefChanged = baselineHeadRef !== (current.headRef ?? null);
    if (opts?.readOnly === true && (headRefChanged || (headChanged && changedSet.size === 0))) {
      addViolation({
        path: '.git/HEAD',
        reason: 'read_only_violation',
        message:
          headRefChanged && !headChanged
            ? 'Git HEAD symbolic ref changed (e.g. branch switch/creation) while readOnly mode is enforced.'
            : 'Git HEAD changed (e.g. empty commit) while readOnly mode is enforced.',
      });
    }

    const currentRefsDigest = current.refsDigest ?? null;
    if (
      opts?.readOnly === true &&
      baselineRefsDigest !== null &&
      currentRefsDigest !== null &&
      baselineRefsDigest !== currentRefsDigest
    ) {
      // Scope-stable, per-branch comparison (ADR 0004). Non-branch refs / pseudorefs are hashed
      // strictly. A branch ref is attributed to this worktree unless it is checked out in
      // ANOTHER checkout at baseline OR at verification, so a worktree created / retired /
      // switched by a sibling during the turn (topology change, possibly with a new or newly
      // advanced branch) is never attributed, while the current worktree's OWN branch and every
      // unowned branch stay protected. A legacy baseline (single hash from an older release,
      // no per-branch snapshot) is accepted only when the legacy full hash of the current state
      // matches, so a legacy baseline cannot separate sibling advance from own drift
      // (documented limitation).
      const baselineScope = parseScopedRefsDigest(baselineRefsDigest);
      const currentScope = parseScopedRefsDigest(currentRefsDigest);
      let refsMatched = false;
      if (!baselineScope.isLegacy && currentScope.heads !== null && baselineScope.heads !== null) {
        refsMatched = scopedRefsDigestsMatch(baselineScope, currentScope);
        // Transient sibling worktree operations (`git worktree add -b` creates `refs/heads/<branch>`
        // and a brief `.lock` file right before registering `.git/worktrees/<id>/HEAD`, and
        // `git worktree remove` unregisters the worktree right before `git branch -D`). Because
        // the agent turn has already finished before `verifyAllowPaths`, briefly re-sampling on
        // mismatch lets concurrent sibling worktree operations settle without weakening detection
        // of static unauthorized mutations (branches, tags, loose/pseudo refs).
        if (!refsMatched) {
          const gitDirNow = current.gitDir ?? baselineGitDir;
          if (gitDirNow !== null) {
            const commonDirNow = current.gitCommonDir ?? baselineGitCommonDir ?? gitDirNow;
            for (const delayMs of [40, 120]) {
              await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
              const preOwned = collectOtherCheckoutBranchRefs(gitTopLevel, gitDirNow, commonDirNow);
              const forEachRefRetry = await execGitOrThrow(gitTopLevel, [
                'for-each-ref',
                '--sort=refname',
                '--format=%(refname)%00%(objectname)%00%(symref)%00',
              ]);
              const retryDigest = buildGitRefsDigestExcludingSiblingWorktrees(
                forEachRefRetry,
                gitDirNow,
                commonDirNow,
                gitTopLevel,
                preOwned,
              );
              const retryScope = parseScopedRefsDigest(retryDigest);
              if (scopedRefsDigestsMatch(baselineScope, retryScope)) {
                refsMatched = true;
                break;
              }
            }
          }
        }
      } else {
        const forEachRefNow = await execGitOrThrow(gitTopLevel, [
          'for-each-ref',
          '--sort=refname',
          '--format=%(refname)%00%(objectname)%00%(symref)%00',
        ]);
        const gitDirNow = current.gitDir ?? baselineGitDir;
        if (gitDirNow !== null) {
          const commonDirNow = current.gitCommonDir ?? baselineGitCommonDir ?? gitDirNow;
          const legacyFull = buildGitRefsDigest(forEachRefNow, gitDirNow, commonDirNow);
          refsMatched = legacyFull === baselineScope.hex;
        }
      }
      if (!refsMatched) {
        addViolation({
          path: '.git/refs',
          reason: 'read_only_violation',
          message:
            'Git refs changed (e.g. branch, tag, or update-ref mutation) while readOnly mode is enforced.',
        });
      }
    }
  } else {
    // Non-Git directory snapshot diff.
    const allDirKeys = new Set<string>([
      ...baselineDirectoryEntries.keys(),
      ...current.directoryEntries.keys(),
    ]);
    for (const key of allDirKeys) {
      const prev = baselineDirectoryEntries.get(key);
      const next = current.directoryEntries.get(key);
      if (prev === undefined || next === undefined || !worktreeFingerprintsEqual(prev, next)) {
        changedSet.add(key);
      }
    }
  }

  const realRoot = baseline.mode === 'git' ? current.gitTopLevel! : current.realCwd!;
  const normalizedChangedSet = new Set<string>();
  for (const rawPath of changedSet) {
    normalizedChangedSet.add(normalizeAllowPath(rawPath));
  }
  const sortedChangedPaths = [...normalizedChangedSet].sort();
  const allowWholeWorkspace =
    opts?.allowWholeWorkspace === true &&
    opts?.readOnly !== true &&
    normalizedAllowPaths.length === 0;

  // In Git mode, also inspect staged index & committed HEAD mode-120000 symlink objects
  // so escaping/dangling symlinks staged or committed and then unlinked from disk are caught.
  let stagedGitSymlinks = new Map<string, Set<string>>();
  let headGitSymlinks = new Map<string, string>();
  let baselineHeadGitSymlinks = new Map<string, string>();
  const baselineIndexSymlinkShas = new Map<string, Set<string>>();
  if (baseline.mode === 'git' && sortedChangedPaths.length > 0) {
    const gitTopLevel = current.gitTopLevel!;
    stagedGitSymlinks = await queryGitIndexSymlinks(gitTopLevel, sortedChangedPaths);
    if (current.headCommit !== null) {
      headGitSymlinks = await queryGitTreeSymlinks(
        gitTopLevel,
        current.headCommit,
        sortedChangedPaths,
      );
    }
    const pathsWithGitSymlinks = [
      ...new Set([...stagedGitSymlinks.keys(), ...headGitSymlinks.keys()]),
    ];
    if (pathsWithGitSymlinks.length > 0 && baselineHeadCommit !== null) {
      baselineHeadGitSymlinks = await queryGitTreeSymlinks(
        gitTopLevel,
        baselineHeadCommit,
        pathsWithGitSymlinks,
      );
    }
    for (const entry of baselineGitEntries.values()) {
      if (entry.indexMode !== undefined && entry.indexSha !== undefined) {
        const modes = entry.indexMode.split(',');
        const shas = entry.indexSha.split(',');
        const normPath = normalizeAllowPath(entry.path);
        for (let idx = 0; idx < modes.length; idx += 1) {
          if (modes[idx] === '120000' && shas[idx]) {
            let set = baselineIndexSymlinkShas.get(normPath);
            if (set === undefined) {
              set = new Set<string>();
              baselineIndexSymlinkShas.set(normPath, set);
            }
            set.add(shas[idx]!);
          }
        }
      }
    }
  }

  for (const normalizedPath of sortedChangedPaths) {
    // Check 1: `.git` metadata protection.
    if (isGitMetadataPath(normalizedPath)) {
      addViolation({
        path: normalizedPath,
        reason: 'git_metadata_protected',
        message: `Path "${normalizedPath}" targets protected .git metadata.`,
      });
      continue;
    }

    // Check 1b: readonlyPaths lock (overrides allowPaths and allowWholeWorkspace).
    if (
      normalizedReadonlyPaths.length > 0 &&
      isPathAllowedByAllowPaths(normalizedPath, normalizedReadonlyPaths)
    ) {
      addViolation({
        path: normalizedPath,
        reason: 'readonly_path_locked',
        message: `Path "${normalizedPath}" is locked by readonlyPaths and cannot be modified.`,
      });
      continue;
    }

    // Check 2: readOnly zero-modification enforcement.
    if (opts?.readOnly === true) {
      addViolation({
        path: normalizedPath,
        reason: 'read_only_violation',
        message: `Path "${normalizedPath}" was modified while readOnly mode is enforced.`,
      });
      continue;
    }

    // Check 3: allowPaths segment-boundary matching (skipped only in explicit allowWholeWorkspace mode).
    const outsideAllowPathsRecorded =
      !allowWholeWorkspace && !isPathAllowedByAllowPaths(normalizedPath, normalizedAllowPaths);
    if (outsideAllowPathsRecorded) {
      addViolation({
        path: normalizedPath,
        reason: 'outside_allow_paths',
        message: `Path "${normalizedPath}" is outside allowed paths [${normalizedAllowPaths.join(', ')}].`,
      });
    }

    // Even when Check 3 recorded `outside_allow_paths` (e.g. a legacy 3-arg wrapper that omitted
    // `{ allowWholeWorkspace: true }`), still run Check 4a & 4b against workspace-root containment
    // so escaping/dangling/.git/root-targeting symlinks ALWAYS emit `symlink_escape`.
    const symlinkCheckAllowWholeWorkspace = allowWholeWorkspace || outsideAllowPathsRecorded;

    // Check 4a: On-disk symlink escape & dangling symlink check.
    const symlinkViolation = checkSymlinkEscapeForChangedPath({
      realRoot,
      gitDir: current.gitDir,
      normalizedRelPath: normalizedPath,
      normalizedAllowPaths,
      normalizedReadonlyPaths,
      allowWholeWorkspace: symlinkCheckAllowWholeWorkspace,
    });
    if (symlinkViolation !== null) {
      addViolation(symlinkViolation);
      continue;
    }

    // Check 4b: Staged index / committed HEAD mode-120000 symlink check (catches unlinked symlinks).
    if (baseline.mode === 'git') {
      const candidateShas = new Map<string, string>();
      const stagedShas = stagedGitSymlinks.get(normalizedPath);
      if (stagedShas !== undefined) {
        for (const sha of stagedShas) {
          candidateShas.set(sha, 'Staged Git');
        }
      }
      const headSha = headGitSymlinks.get(normalizedPath);
      if (headSha !== undefined && !candidateShas.has(headSha)) {
        candidateShas.set(headSha, 'Committed Git');
      }

      const baselineHeadSha = baselineHeadGitSymlinks.get(normalizedPath);
      const baselineIdxShas = baselineIndexSymlinkShas.get(normalizedPath);

      let gitSymlinkViolation: AllowPathViolation | null = null;
      for (const [sha, sourcePrefix] of candidateShas.entries()) {
        if (sha === baselineHeadSha || baselineIdxShas?.has(sha)) {
          continue;
        }
        const rawTarget = await readGitBlobTarget(current.gitTopLevel!, sha);
        if (rawTarget === null) {
          gitSymlinkViolation = {
            path: normalizedPath,
            reason: 'symlink_escape',
            message: `${sourcePrefix} symlink "${normalizedPath}" object (${sha}) could not be inspected.`,
          };
          break;
        }
        const linkAbsPath = path.join(realRoot, normalizedPath);
        const lexicalTarget = path.isAbsolute(rawTarget)
          ? path.resolve(rawTarget)
          : path.resolve(path.dirname(linkAbsPath), rawTarget);
        gitSymlinkViolation = validateSymlinkTarget({
          realRoot,
          gitDir: current.gitDir,
          normalizedRelPath: normalizedPath,
          linkAbsPath,
          probeAbsPath: lexicalTarget,
          rawTarget,
          normalizedAllowPaths,
          normalizedReadonlyPaths,
          allowWholeWorkspace: symlinkCheckAllowWholeWorkspace,
          sourcePrefix,
        });
        if (gitSymlinkViolation !== null) {
          break;
        }
      }
      if (gitSymlinkViolation !== null) {
        addViolation(gitSymlinkViolation);
        continue;
      }
    }
  }

  if (baseline.mode === 'git' && !skipNestedGitScan) {
    verifyNestedGitLayersPostTurn({
      realRoot,
      current,
      baselineNestedGitEntries,
      baselineNestedGitNonNodeModulesTruncated,
      sortedChangedPaths,
      normalizedAllowPaths,
      maxNestedDirs,
      maxNestedEntries,
      maxNestedDepth,
      addViolation,
    });
  }

  return {
    ok: violations.length === 0,
    mode: baseline.mode,
    gitStatusClean: current.gitStatusClean,
    headChanged,
    changedPaths: sortedChangedPaths,
    outOfScopePaths: [...outOfScopeSet].sort(),
    violations,
  };
}
