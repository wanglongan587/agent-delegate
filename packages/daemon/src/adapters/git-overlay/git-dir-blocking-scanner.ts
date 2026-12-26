import fs from 'node:fs';
import { getErrnoCode } from '../../config/index.js';
import path from 'node:path';
import { toPosixRelative } from '../../domain/allow-paths/path-policy.js';
import {
  scanAlternatesFileForBlockingEntries,
  scanAlternatesForBlockingEntries,
  scanHeadSymrefChainAndLooseObject,
} from './git-alternates-and-symref-guard.js';
import { scanGitConfigReferencedPaths } from './git-config-guard.js';
import {
  ANCESTOR_SCAN_MAX_HOPS,
  classifyDirentKind,
  detectBlockingSpecialEntry,
  type GitBlockingHit,
  type GitDirScanBudget,
  GIT_DIR_SCAN_MAX_DEPTH,
  GIT_DIR_SCAN_MAX_DIRS,
  GIT_DIR_SCAN_MAX_ENTRIES,
  GIT_DIR_SYMLINK_SCAN_MAX_DEPTH,
  GIT_DIR_SYMLINK_SCAN_MAX_DIRS,
  GIT_DIR_SYMLINK_SCAN_MAX_ENTRIES,
  NESTED_GIT_DIR_SCAN_MAX_DEPTH,
  NESTED_GIT_DIR_SCAN_MAX_DIRS,
  NESTED_GIT_DIR_SCAN_MAX_ENTRIES,
  pathExistsNoFollow,
  resolveDotGitTargetDir,
  resolveOptionalGitCommonDir,
  safeReadlink,
  safeRealpathOrSelf,
  WORKSPACE_GIT_CONTROL_FILES,
  type WorkspaceBlockingHit,
} from './git-fs-primitives.js';

export function scanGitDirForBlockingEntries(
  gitDir: string,
  gitCommonDir: string | null,
  gitTopLevel?: string | null,
  budget?: GitDirScanBudget,
): GitBlockingHit | null {
  const maxDirs = budget?.maxDirs ?? GIT_DIR_SCAN_MAX_DIRS;
  const maxEntries = budget?.maxEntries ?? GIT_DIR_SCAN_MAX_ENTRIES;
  const maxDepth = budget?.maxDepth ?? GIT_DIR_SCAN_MAX_DEPTH;

  // 1. Root `.git` check (catches symlink-to-FIFO AND symlink-to-gitfile redirecting elsewhere).
  if (typeof gitTopLevel === 'string' && gitTopLevel.length > 0) {
    const dotGitRes = resolveDotGitTargetDir(gitTopLevel, path.join(gitTopLevel, '.git'));
    if (dotGitRes.kind === 'blocking') {
      return { path: '.git', kind: dotGitRes.blockingKind };
    }
    if (
      dotGitRes.kind === 'gitdir' &&
      safeRealpathOrSelf(dotGitRes.gitDir) !== safeRealpathOrSelf(gitDir)
    ) {
      const redirectedCommon = resolveOptionalGitCommonDir(dotGitRes.gitDir);
      const redirectedHit = scanGitDirForBlockingEntries(
        dotGitRes.gitDir,
        redirectedCommon,
        null,
        budget,
      );
      if (redirectedHit !== null) {
        return { path: '.git', kind: redirectedHit.kind };
      }
    }
  }

  // 2. Active HEAD symref chain + loose HEAD commit object.
  const headHit = scanHeadSymrefChainAndLooseObject(gitDir, gitCommonDir);
  if (headHit !== null) {
    return headHit;
  }

  // 3. Config `[include]`/`[includeIf]`/`core.{excludesFile,attributesFile,hooksPath}` & `objects/info/alternates`.
  const scanConfigAndAlternates = (dir: string, prefix: string): GitBlockingHit | null => {
    const configHit = scanGitConfigReferencedPaths(
      path.join(dir, 'config'),
      `.git/${prefix}config`,
      gitTopLevel ?? null,
    );
    if (configHit !== null) {
      return configHit;
    }
    const wtConfigHit = scanGitConfigReferencedPaths(
      path.join(dir, 'config.worktree'),
      `.git/${prefix}config.worktree`,
      gitTopLevel ?? null,
    );
    if (wtConfigHit !== null) {
      return wtConfigHit;
    }
    return scanAlternatesForBlockingEntries(dir, prefix);
  };

  const primaryConfigHit = scanConfigAndAlternates(gitDir, '');
  if (primaryConfigHit !== null) {
    return primaryConfigHit;
  }
  const hasDistinctCommon =
    gitCommonDir !== null &&
    safeRealpathOrSelf(gitCommonDir) !== safeRealpathOrSelf(gitDir);
  if (hasDistinctCommon) {
    const commonConfigHit = scanConfigAndAlternates(gitCommonDir, 'common/');
    if (commonConfigHit !== null) {
      return commonConfigHit;
    }
  }

  // 4. Cycle-safe Three-Queue Priority BFS (`primaryQueue` -> `symlinkQueue` -> `deferredQueue`)
  //    of `gitDir` and distinct `gitCommonDir`.
  //    - Follows symlink-to-directory entries inside `.git/` (e.g. `objects/pack`, `commit-graphs`,
  //      `rebase-merge`, `sequencer`, `info`, `objects/info`, `modules/*`) with cycle prevention via
  //      `visitedRealDirs` and dedicated fail-closed symlink-dir budgets so symlink-to-`/` or giant
  //      dirs fail closed in <5ms instead of starving or hanging.
  //    - Strictly skips `worktrees/` at depth 0 and `modules/*/worktrees` (both real dirs and symlinks)
  //      BEFORE `statSync` to preserve 100% ADR 0004 concurrent sibling worktree isolation.
  const walkSingleGitDir = (dir: string, prefix: string): GitBlockingHit | null => {
    const dirKind = detectBlockingSpecialEntry(dir);
    if (dirKind !== null) {
      return {
        path: prefix.length > 0 ? `.git/${prefix.replace(/\/$/, '')}` : '.git',
        kind: dirKind,
      };
    }

    interface GitDirQueueItem {
      readonly abs: string;
      readonly rel: string;
      readonly depth: number;
      readonly viaSymlinkRootRel: string | null;
      readonly symlinkDepth: number;
    }

    const maxSymlinkDirs = Math.min(GIT_DIR_SYMLINK_SCAN_MAX_DIRS, maxDirs);
    const maxSymlinkEntries = Math.min(GIT_DIR_SYMLINK_SCAN_MAX_ENTRIES, maxEntries);
    const maxSymlinkDepth = Math.min(GIT_DIR_SYMLINK_SCAN_MAX_DEPTH, maxDepth);

    const visitedRealDirs = new Set<string>([`s:${safeRealpathOrSelf(dir)}`]);
    const primaryQueue: GitDirQueueItem[] = [
      { abs: dir, rel: '', depth: 0, viaSymlinkRootRel: null, symlinkDepth: 0 },
    ];
    const symlinkQueue: GitDirQueueItem[] = [];
    const deferredQueue: GitDirQueueItem[] = [];
    let primaryHead = 0;
    let symlinkHead = 0;
    let deferredHead = 0;
    let dirsVisited = 0;
    let entriesScanned = 0;
    let symlinkDirsVisited = 0;
    let symlinkEntriesScanned = 0;

    while (
      primaryHead < primaryQueue.length ||
      symlinkHead < symlinkQueue.length ||
      deferredHead < deferredQueue.length
    ) {
      const fromPrimary = primaryHead < primaryQueue.length;
      const fromSymlink = !fromPrimary && symlinkHead < symlinkQueue.length;
      const cur = fromPrimary
        ? primaryQueue[primaryHead++]!
        : fromSymlink
          ? symlinkQueue[symlinkHead++]!
          : deferredQueue[deferredHead++]!;

      if (cur.viaSymlinkRootRel !== null) {
        if (
          cur.symlinkDepth > maxSymlinkDepth ||
          symlinkDirsVisited >= maxSymlinkDirs ||
          symlinkEntriesScanned >= maxSymlinkEntries
        ) {
          return {
            path: `.git/${prefix}${cur.viaSymlinkRootRel}`,
            kind: 'symlink_dir_limit_exceeded',
          };
        }
        symlinkDirsVisited += 1;
      } else {
        if (dirsVisited >= maxDirs || entriesScanned >= maxEntries) {
          if (fromPrimary) {
            // Primary budget exhausted: `cur` and any remaining primary directories are UNEXAMINED,
            // so a clean result would be incomplete. Fail closed with the actual unexamined path
            // (`cur`, never a stale already-visited entry in `primaryQueue`).
            return {
              path: `.git/${prefix}${cur.rel}`,
              kind: 'git_dir_scan_limit_exceeded',
            };
          }
          // Deferred queue (`objects/[0-9a-f]{2}` loose-object fanout buckets & `logs/` reflogs)
          // only runs AFTER `primaryQueue` and `symlinkQueue` completed cleanly and after active
          // HEAD loose objects were verified in step 2. Drain deferred queue gracefully so normal
          // repos with many loose objects / submodules do not falsely fail closed, while still
          // allowing any remaining `symlinkQueue` items to finish.
          deferredHead = deferredQueue.length;
          continue;
        }
        if (cur.depth > maxDepth) {
          if (fromPrimary) {
            // Depth budget exhausted on a primary control subtree: fail closed rather than skip.
            return {
              path: `.git/${prefix}${cur.rel}`,
              kind: 'git_dir_depth_exceeded',
            };
          }
          continue;
        }
        dirsVisited += 1;
      }

      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(cur.abs, { withFileTypes: true });
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          // Concurrently removed / not a directory: nothing left to block on (preserves the
          // historical S.1c / BASELINE_MISMATCH behaviour when `.git` disappears mid-turn).
          continue;
        }
        // Permission denied / I/O error inside the protected `.git` tree: entries are UNEXAMINED.
        return {
          path: `.git/${prefix}${cur.rel}`,
          kind: 'git_dir_unreadable',
        };
      }

      for (const dirent of dirents) {
        if (cur.viaSymlinkRootRel !== null) {
          symlinkEntriesScanned += 1;
          if (symlinkEntriesScanned > maxSymlinkEntries) {
            return {
              path: `.git/${prefix}${cur.viaSymlinkRootRel}`,
              kind: 'symlink_dir_limit_exceeded',
            };
          }
        } else {
          entriesScanned += 1;
          if (entriesScanned > maxEntries) {
            if (fromPrimary) {
              // Entry budget exhausted mid-directory on a primary control subtree: fail closed.
              return {
                path: `.git/${prefix}${cur.rel}`,
                kind: 'git_dir_scan_limit_exceeded',
              };
            }
            // Deferred loose-object/reflog scan capped cleanly; let any queued symlink dirs finish.
            deferredHead = deferredQueue.length;
            break;
          }
        }

        const rel = cur.rel.length === 0 ? dirent.name : `${cur.rel}/${dirent.name}`;
        const abs = path.join(cur.abs, dirent.name);
        const info = classifyDirentKind(dirent, abs);

        if (info.blockingKind !== null) {
          return { path: `.git/${prefix}${rel}`, kind: info.blockingKind };
        }

        // Submodule config include sweep inside `.git/modules/**` (works through symlinked `modules/**` too).
        if (
          cur.rel.startsWith('modules/') &&
          (dirent.name === 'config' || dirent.name === 'config.worktree') &&
          (info.isRegularFile || info.isSymlink)
        ) {
          const modCfgHit = scanGitConfigReferencedPaths(
            abs,
            `.git/${prefix}${rel}`,
            gitTopLevel ?? null,
          );
          if (modCfgHit !== null) {
            return modCfgHit;
          }
        }

        // Submodule `objects/info/alternates` sweep inside `.git/modules/**` (including chained alternates).
        if (
          cur.rel.startsWith('modules/') &&
          cur.rel.endsWith('/objects/info') &&
          dirent.name === 'alternates' &&
          (info.isRegularFile || info.isSymlink)
        ) {
          const modObjectsDir = path.dirname(cur.abs);
          const modAltHit = scanAlternatesFileForBlockingEntries(
            abs,
            modObjectsDir,
            `.git/${prefix}${rel}`,
            0,
            new Set([safeRealpathOrSelf(modObjectsDir)]),
          );
          if (modAltHit !== null) {
            return modAltHit;
          }
        }

        // Strict ADR 0004 isolation: NEVER descend into sibling `worktrees/` (real dir OR symlink!).
        if (
          (cur.depth === 0 && dirent.name === 'worktrees') ||
          (cur.rel.startsWith('modules/') && dirent.name === 'worktrees')
        ) {
          continue;
        }

        let isDirToFollow = false;
        let isSymlinkEdge = false;
        if (info.isNonSymlinkDir) {
          isDirToFollow = true;
        } else if (info.isSymlink) {
          try {
            // `statSync` follows symlink chains without opening FIFOs; throws ELOOP/ENOENT safely.
            isDirToFollow = fs.statSync(abs).isDirectory();
            isSymlinkEdge = isDirToFollow;
          } catch {
            isDirToFollow = false;
          }
        }

        if (isDirToFollow) {
          const nextReal = safeRealpathOrSelf(abs);
          const inModules = rel === 'modules' || rel.startsWith('modules/');
          const visitKey = `${inModules ? 'm:' : 's:'}${nextReal}`;
          if (visitedRealDirs.has(visitKey)) {
            continue;
          }
          visitedRealDirs.add(visitKey);

          if (cur.viaSymlinkRootRel !== null || isSymlinkEdge) {
            const symRoot = cur.viaSymlinkRootRel ?? rel;
            const nextSymDepth = cur.viaSymlinkRootRel !== null ? cur.symlinkDepth + 1 : 1;
            symlinkQueue.push({
              abs,
              rel,
              depth: cur.depth + 1,
              viaSymlinkRootRel: symRoot,
              symlinkDepth: nextSymDepth,
            });
          } else {
            const nextItem: GitDirQueueItem = {
              abs,
              rel,
              depth: cur.depth + 1,
              viaSymlinkRootRel: null,
              symlinkDepth: 0,
            };
            const isLooseObjectFanout =
              (cur.rel === 'objects' || cur.rel.endsWith('/objects')) &&
              /^[0-9a-f]{2}$/i.test(dirent.name);
            const isReflogDir =
              (cur.depth === 0 && dirent.name === 'logs') ||
              (cur.rel.startsWith('modules/') && dirent.name === 'logs');
            if (!fromPrimary || isLooseObjectFanout || isReflogDir) {
              deferredQueue.push(nextItem);
            } else {
              primaryQueue.push(nextItem);
            }
          }
        }
      }
    }

    return null;
  };

  const primaryWalkHit = walkSingleGitDir(gitDir, '');
  if (primaryWalkHit !== null) {
    return primaryWalkHit;
  }
  if (hasDistinctCommon) {
    const commonWalkHit = walkSingleGitDir(gitCommonDir, 'common/');
    if (commonWalkHit !== null) {
      return commonWalkHit;
    }
  }

  return null;
}

export function scanAncestorGitDiscoveryForBlockingEntries(realCwd: string): GitBlockingHit | null {
  let dir = realCwd;
  let reachedRoot = false;
  for (let depth = 0; depth < ANCESTOR_SCAN_MAX_HOPS; depth += 1) {
    const dotGitPath = path.join(dir, '.git');
    const resolved = resolveDotGitTargetDir(dir, dotGitPath);
    if (resolved.kind === 'blocking') {
      return { path: '.git', kind: resolved.blockingKind };
    }
    if (resolved.kind === 'gitdir') {
      return scanGitDirForBlockingEntries(
        resolved.gitDir,
        resolveOptionalGitCommonDir(resolved.gitDir),
        dir,
      );
    }
    if (resolved.kind === 'invalid') {
      // Invalid `.git` stops Git discovery immediately without climbing further.
      return null;
    }

    // Bare-repo lookalike check (`<dir>/{objects, refs, HEAD=fifo}`).
    const bareHeadPath = path.join(dir, 'HEAD');
    const bareHeadKind = detectBlockingSpecialEntry(bareHeadPath);
    if (
      bareHeadKind !== null &&
      pathExistsNoFollow(path.join(dir, 'objects')) &&
      pathExistsNoFollow(path.join(dir, 'refs'))
    ) {
      return {
        path: dir === realCwd ? 'HEAD' : toPosixRelative(realCwd, bareHeadPath),
        kind: bareHeadKind,
      };
    }

    const parent = path.dirname(dir);
    if (parent === dir) {
      reachedRoot = true;
      break;
    }
    dir = parent;
  }

  if (!reachedRoot) {
    // The pre-discovery ancestor chain is longer than the hop budget: the remaining ancestors
    // (which Git's discovery would still climb through) are UNEXAMINED. Fail closed.
    return { path: '.git', kind: 'ancestor_scan_depth_exceeded' };
  }
  return null;
}

export function inspectNestedDotGitForBlocking(
  parentAbsDir: string,
  dotGitAbsPath: string,
  relPath: string,
): WorkspaceBlockingHit | null {
  const resolved = resolveDotGitTargetDir(parentAbsDir, dotGitAbsPath);
  if (resolved.kind === 'blocking') {
    return {
      path: relPath,
      kind: resolved.blockingKind,
      category: 'nested_git_plumbing',
    };
  }
  if (resolved.kind === 'gitdir') {
    const hit = scanGitDirForBlockingEntries(
      resolved.gitDir,
      resolveOptionalGitCommonDir(resolved.gitDir),
      parentAbsDir,
      {
        maxDirs: NESTED_GIT_DIR_SCAN_MAX_DIRS,
        maxEntries: NESTED_GIT_DIR_SCAN_MAX_ENTRIES,
        maxDepth: NESTED_GIT_DIR_SCAN_MAX_DEPTH,
      },
    );
    if (hit !== null) {
      const hitPath =
        safeRealpathOrSelf(resolved.gitDir) === safeRealpathOrSelf(dotGitAbsPath) &&
        hit.path !== '.git'
          ? `${relPath}/${hit.path.replace(/^\.git\//, '')}`
          : relPath;
      return {
        path: hitPath,
        kind: hit.kind,
        category: 'nested_git_plumbing',
      };
    }
  }
  return null;
}
