import fs from 'node:fs';
import path from 'node:path';
import { assertValidPathInput } from '../../config/index.js';
import {
  isGitMetadataSegmentFast,
  isStrictlyInside,
  toPosixRelative,
} from '../../domain/allow-paths/path-policy.js';
import {
  inspectNestedDotGitForBlocking,
  scanGitDirForBlockingEntries,
} from './git-dir-blocking-scanner.js';
import {
  fingerprintNestedGitEntry,
  fingerprintRootDotGit,
  fingerprintSingleGitSecurityFiles,
} from './git-dir-security-fingerprints.js';
import { collectGitIgnoredTopLevelDirs } from './git-exec-and-fingerprints.js';
import {
  anchorSuppliedRootRaw,
  FAST_GIT_META_KEY_REGEX,
  formatGitBlockingHitMessage,
  ROOT_DOT_GIT_META_KEY,
  detectBlockingSpecialEntry,
  pathExistsNoFollow,
  resolveOptionalGitCommonDir,
} from './git-fs-primitives.js';
import {
  assertWorkspaceSafetyScanComplete,
  type NestedGitScanResult,
  scanNestedGitEntries,
} from './nested-git-scanner.js';
import {
  type AllowPathsVerificationResult,
  type AllowPathViolation,
  SandboxError,
  type VerifyAllowPathsOptions,
  type WorkspaceBaseline,
} from './types.js';

export async function runPreGitSafetySweep(params: {
  readonly cwd: string;
  readonly baselineGitTopLevel: string | null;
  readonly baselineGitDir: string | null;
  readonly baselineGitCommonDir: string | null;
  readonly baselineGitMetadataHashes: ReadonlyMap<string, string>;
  readonly skipNestedGitScan: boolean;
  readonly maxNestedDirs: number;
  readonly maxNestedEntries: number;
  readonly maxNestedDepth: number;
  readonly opts: VerifyAllowPathsOptions | undefined;
}): Promise<{
  readonly earlyResult: AllowPathsVerificationResult | null;
  readonly precomputedWorkspaceScan: NestedGitScanResult | undefined;
}> {
  const {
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
  } = params;
  let precomputedWorkspaceScan: NestedGitScanResult | undefined;
    const resolvedCheckCwd = anchorSuppliedRootRaw(assertValidPathInput(cwd, 'cwd')) ?? path.resolve(cwd);
    let realCheckCwd: string | null;
    try {
      realCheckCwd = fs.realpathSync.native(resolvedCheckCwd);
    } catch {
      realCheckCwd = null;
    }

    const withinBaselineTopLevel =
      realCheckCwd !== null &&
      baselineGitTopLevel !== null &&
      (realCheckCwd === baselineGitTopLevel || isStrictlyInside(baselineGitTopLevel, realCheckCwd));

    // Step (2a): Subdir ancestor nested `.git` & bare-repo lookalike check.
    if (
      !skipNestedGitScan &&
      realCheckCwd !== null &&
      baselineGitTopLevel !== null &&
      isStrictlyInside(baselineGitTopLevel, realCheckCwd)
    ) {
      let probe = realCheckCwd;
      while (probe !== baselineGitTopLevel && isStrictlyInside(baselineGitTopLevel, probe)) {
        const subDotGit = path.join(probe, '.git');
        const relSubGit = toPosixRelative(baselineGitTopLevel, subDotGit);
        const subHit = inspectNestedDotGitForBlocking(probe, subDotGit, relSubGit);
        if (subHit !== null) {
          return {
            earlyResult: {
            ok: false,
            mode: 'git',
            gitStatusClean: null,
            headChanged: false,
            changedPaths: [],
            outOfScopePaths: [subHit.path],
            violations: [
              {
                path: subHit.path,
                reason: 'git_metadata_protected',
                message: `Protected nested Git entry "${subHit.path}" is a non-regular special file (${subHit.kind}).`,
              },
            ],
            },
            precomputedWorkspaceScan: undefined,
          };
        }

        const bareHeadPath = path.join(probe, 'HEAD');
        const bareHeadKind = detectBlockingSpecialEntry(bareHeadPath);
        if (
          bareHeadKind !== null &&
          pathExistsNoFollow(path.join(probe, 'objects')) &&
          pathExistsNoFollow(path.join(probe, 'refs'))
        ) {
          const relBareHead = toPosixRelative(baselineGitTopLevel, bareHeadPath);
          return {
            earlyResult: {
            ok: false,
            mode: 'git',
            gitStatusClean: null,
            headChanged: false,
            changedPaths: [],
            outOfScopePaths: [relBareHead],
            violations: [
              {
                path: relBareHead,
                reason: 'git_metadata_protected',
                message: `Protected bare-repo lookalike entry "${relBareHead}" is a non-regular special file (${bareHeadKind}).`,
              },
            ],
            },
            precomputedWorkspaceScan: undefined,
          };
        }

        const parent = path.dirname(probe);
        if (parent === probe) {
          break;
        }
        probe = parent;
      }
    }

    const rootDotGitNow =
      baselineGitTopLevel !== null ? fingerprintRootDotGit(baselineGitTopLevel) : null;

    // Step (2b): Pre-`git` core Git metadata tamper fast-fail (NEVER checks HEAD/packed-refs/index/refs
    // and skips when `.git` was completely deleted so S.1c / Test 3a / Test 3c / BASELINE_MISMATCH stay intact).
    if (
      withinBaselineTopLevel &&
      baselineGitDir !== null &&
      baselineGitMetadataHashes.size > 0 &&
      rootDotGitNow !== null
    ) {
      const fastMetaViolations: AllowPathViolation[] = [];
      if (
        baselineGitMetadataHashes.has(ROOT_DOT_GIT_META_KEY) &&
        rootDotGitNow !== baselineGitMetadataHashes.get(ROOT_DOT_GIT_META_KEY)
      ) {
        fastMetaViolations.push({
          path: '.git',
          reason: 'git_metadata_protected',
          message: 'Protected Git metadata ".git" was modified during the turn.',
        });
      }

      const currentFastMeta = new Map<string, string>();
      fingerprintSingleGitSecurityFiles(baselineGitDir, '', currentFastMeta);
      let fingerprintedCommon = false;
      if (baselineGitCommonDir !== null && baselineGitCommonDir !== baselineGitDir) {
        fingerprintSingleGitSecurityFiles(baselineGitCommonDir, 'common/', currentFastMeta);
        fingerprintedCommon = true;
      }

      const fastMetaKeys = new Set<string>(currentFastMeta.keys());
      for (const baseKey of baselineGitMetadataHashes.keys()) {
        if (!fingerprintedCommon && baseKey.startsWith('common/')) {
          continue;
        }
        if (FAST_GIT_META_KEY_REGEX.test(baseKey)) {
          fastMetaKeys.add(baseKey);
        }
      }

      for (const k of [...fastMetaKeys].sort()) {
        if (baselineGitMetadataHashes.get(k) !== currentFastMeta.get(k)) {
          const displayPath = `.git/${k}`;
          fastMetaViolations.push({
            path: displayPath,
            reason: 'git_metadata_protected',
            message: `Protected Git metadata "${displayPath}" was modified during the turn.`,
          });
        }
      }

      if (fastMetaViolations.length > 0) {
        return {
          earlyResult: {
          ok: false,
          mode: 'git',
          gitStatusClean: null,
          headChanged: false,
          changedPaths: [],
          outOfScopePaths: [...new Set(fastMetaViolations.map((v) => v.path))].sort(),
          violations: fastMetaViolations,
          },
          precomputedWorkspaceScan: undefined,
        };
      }
    }

    // Step (2c): Complete structural non-blocking Git plumbing sweep.
    if (!skipNestedGitScan && baselineGitDir !== null) {
      const fifoHit = scanGitDirForBlockingEntries(
        baselineGitDir,
        baselineGitCommonDir ?? resolveOptionalGitCommonDir(baselineGitDir),
        baselineGitTopLevel,
      );
      if (fifoHit !== null) {
        return {
          earlyResult: {
          ok: false,
          mode: 'git',
          gitStatusClean: null,
          headChanged: false,
          changedPaths: [],
          outOfScopePaths: [fifoHit.path],
          violations: [
            {
              path: fifoHit.path,
              reason: 'git_metadata_protected',
              message: formatGitBlockingHitMessage('Protected Git plumbing entry', fifoHit.path, fifoHit.kind),
            },
          ],
          },
          precomputedWorkspaceScan: undefined,
        };
      }
    }

    // Step (2d): Single-pass pre-`git` working-tree safety & nested-`.git` BFS sweep
    // (reused directly inside `captureWorkspaceBaselineInternal` on clean runs -> zero double-scan).
    if (!skipNestedGitScan && withinBaselineTopLevel && baselineGitTopLevel !== null && rootDotGitNow !== null) {
      const ignoredTopDirs = await collectGitIgnoredTopLevelDirs(baselineGitTopLevel);
      precomputedWorkspaceScan = scanNestedGitEntries(baselineGitTopLevel, {
        maxDirs: maxNestedDirs,
        maxEntries: maxNestedEntries,
        maxDepth: maxNestedDepth,
        checkBlockingGitEntries: true,
        failFastOnBlocking: true,
        realCwdForAncestorCheck: realCheckCwd,
        deferredTopLevelDirs: ignoredTopDirs,
      });
      if (precomputedWorkspaceScan.blockingEntries.length > 0) {
        const wsViolations: AllowPathViolation[] = [];
        for (const hit of precomputedWorkspaceScan.blockingEntries) {
          if (hit.category === 'workspace_git_control') {
            if (hit.symlinkTarget !== undefined) {
              wsViolations.push({
                path: hit.path,
                reason: 'symlink_escape',
                symlinkTarget: hit.symlinkTarget,
                message: `Workspace Git control file "${hit.path}" is a symlink to a non-regular special file (${hit.kind}).`,
              });
            } else {
              wsViolations.push({
                path: hit.path,
                reason: 'git_metadata_protected',
                message: `Workspace Git control file "${hit.path}" is a non-regular special file (${hit.kind}).`,
              });
            }
            if (opts?.readOnly === true) {
              wsViolations.push({
                path: hit.path,
                reason: 'read_only_violation',
                message: `Workspace Git control file "${hit.path}" is a non-regular special file (${hit.kind}) while readOnly mode is enforced.`,
              });
            }
          } else {
            wsViolations.push({
              path: hit.path,
              reason: 'git_metadata_protected',
              message: formatGitBlockingHitMessage('Protected nested Git entry', hit.path, hit.kind),
            });
          }
        }
        return {
          earlyResult: {
          ok: false,
          mode: 'git',
          gitStatusClean: null,
          headChanged: false,
          changedPaths: [],
          outOfScopePaths: [...new Set(wsViolations.map((v) => v.path))].sort(),
          violations: wsViolations,
          },
          precomputedWorkspaceScan: undefined,
        };
      }
      // Required preflight incomplete: no Git operation that depends on the workspace scan
      // (status / for-each-ref / diff) may run. Attributable, fail-closed, before recapture.
      if (baselineGitTopLevel !== null) {
        await assertWorkspaceSafetyScanComplete(precomputedWorkspaceScan, baselineGitTopLevel, 'SNAPSHOT_LIMIT_EXCEEDED');
      }
    }
  return { earlyResult: null, precomputedWorkspaceScan };
}

export function verifyNestedGitLayersPostTurn(params: {
  readonly realRoot: string;
  readonly current: WorkspaceBaseline;
  readonly baselineNestedGitEntries: ReadonlyMap<string, string>;
  readonly baselineNestedGitNonNodeModulesTruncated: boolean;
  readonly sortedChangedPaths: readonly string[];
  readonly normalizedAllowPaths: readonly string[];
  readonly maxNestedDirs: number;
  readonly maxNestedEntries: number;
  readonly maxNestedDepth: number;
  readonly addViolation: (v: AllowPathViolation) => void;
}): void {
  const {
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
  } = params;
    const baselineNestedGit = baselineNestedGitEntries;
    const currentNestedGit = current.nestedGitEntries;

    // Layer 1: Diff Two-Queue Priority BFS nested `.git` snapshots across the entire workspace.
    const allNestedKeys = new Set<string>([
      ...baselineNestedGit.keys(),
      ...currentNestedGit.keys(),
    ]);
    for (const nestedRel of [...allNestedKeys].sort()) {
      if (baselineNestedGit.get(nestedRel) !== currentNestedGit.get(nestedRel)) {
        addViolation({
          path: nestedRel,
          reason: 'git_metadata_protected',
          message: `Nested .git entry "${nestedRel}" was created, modified, or deleted during the turn.`,
        });
      }
    }

    // Layer 2: Unbounded ancestor-directory `.git` scan for every changed path (even beyond BFS maxDepth).
    const checkedAncestorDirs = new Set<string>();
    const inspectAncestorDir = (dirRel: string): void => {
      if (checkedAncestorDirs.has(dirRel)) {
        return;
      }
      checkedAncestorDirs.add(dirRel);
      const absDir = dirRel.length === 0 ? realRoot : path.join(realRoot, dirRel);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (dirRel.length === 0 && entry.name === '.git') {
          continue;
        }
        if (!isGitMetadataSegmentFast(entry.name)) {
          continue;
        }
        const nestedRel = dirRel.length === 0 ? entry.name : `${dirRel}/${entry.name}`;
        const nextFp = fingerprintNestedGitEntry(path.join(absDir, entry.name));
        if (baselineNestedGit.get(nestedRel) !== nextFp) {
          addViolation({
            path: nestedRel,
            reason: 'git_metadata_protected',
            message: `Nested .git entry "${nestedRel}" was created or modified during the turn.`,
          });
        }
      }
    };

    for (const normalizedPath of sortedChangedPaths) {
      const segments = normalizedPath.split('/');
      let prefix = '';
      for (let idx = 0; idx < segments.length - 1; idx += 1) {
        prefix = prefix.length === 0 ? segments[idx]! : `${prefix}/${segments[idx]!}`;
        inspectAncestorDir(prefix);
      }
      const absChanged = path.join(realRoot, normalizedPath);
      try {
        const st = fs.lstatSync(absChanged);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          inspectAncestorDir(normalizedPath);
        }
      } catch {
        // Path was deleted; nothing further to inspect.
      }
    }

    // Layer 3: Targeted `allowPaths` scan when BFS truncated + fail-closed guard on non-node_modules truncation.
    if (current.nestedGitScanTruncated) {
      if (normalizedAllowPaths.length > 0) {
        for (const allowRel of normalizedAllowPaths) {
          const absAllow = path.join(realRoot, allowRel);
          let st: fs.Stats;
          try {
            st = fs.lstatSync(absAllow);
          } catch {
            continue;
          }
          if (!st.isDirectory() || st.isSymbolicLink()) {
            continue;
          }
          const targeted = scanNestedGitEntries(absAllow, {
            startRelPrefix: allowRel,
            skipExactRootDotGit: false,
            maxDirs: Math.min(5_000, maxNestedDirs),
            maxEntries: Math.min(50_000, maxNestedEntries),
            maxDepth: maxNestedDepth,
          });
          for (const [nestedRel, nextFp] of targeted.entries.entries()) {
            if (baselineNestedGit.get(nestedRel) !== nextFp) {
              addViolation({
                path: nestedRel,
                reason: 'git_metadata_protected',
                message: `Nested .git entry "${nestedRel}" was created or modified during the turn.`,
              });
            }
          }
          if (targeted.nonNodeModulesTruncated) {
            throw new SandboxError(
              'SNAPSHOT_LIMIT_EXCEEDED',
              `Targeted nested .git scan under "${allowRel}" exceeded safe directory/depth limits.`,
              { targetPath: absAllow },
            );
          }
        }
      }

      if (
        current.nestedGitNonNodeModulesTruncated &&
        !baselineNestedGitNonNodeModulesTruncated
      ) {
        throw new SandboxError(
          'SNAPSHOT_LIMIT_EXCEEDED',
          'Nested .git workspace scan exceeded safe directory/depth limits during the turn.',
          { targetPath: current.gitTopLevel! },
        );
      }
    }
}
