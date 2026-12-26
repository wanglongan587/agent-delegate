import fs from 'node:fs';
import { getErrnoCode } from '../../config/index.js';
import path from 'node:path';
import {
  isGitMetadataSegmentFast,
  isStrictlyInside,
  toPosixRelative,
} from '../../domain/allow-paths/path-policy.js';
import { inspectNestedDotGitForBlocking, scanGitDirForBlockingEntries } from './git-dir-blocking-scanner.js';
import { fingerprintNestedGitEntry } from './git-dir-security-fingerprints.js';
import { execGitRawWithStdin } from './git-exec-and-fingerprints.js';
import {
  ANCESTOR_SCAN_MAX_HOPS,
  classifyDirentKind,
  NESTED_GIT_DIR_SCAN_MAX_DEPTH,
  NESTED_GIT_DIR_SCAN_MAX_DIRS,
  NESTED_GIT_DIR_SCAN_MAX_ENTRIES,
  resolveOptionalGitCommonDir,
  DEFAULT_MAX_DEFERRED_GIT_SCAN_DIRS,
  DEFAULT_MAX_DEFERRED_GIT_SCAN_ENTRIES,
  DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH,
  DEFAULT_MAX_NESTED_GIT_SCAN_DIRS,
  DEFAULT_MAX_NESTED_GIT_SCAN_ENTRIES,
  detectBlockingSpecialEntry,
  pathExistsNoFollow,
  safeReadlink,
  WORKSPACE_DEFERRED_BULKY_DIRS,
  WORKSPACE_GIT_CONTROL_FILES,
  type WorkspaceBlockingHit,
} from './git-fs-primitives.js';
import { SandboxError, type SandboxErrorCode } from './types.js';

export interface NestedGitScanResult {
  readonly rootDir: string;
  readonly entries: Map<string, string>;
  readonly blockingEntries: readonly WorkspaceBlockingHit[];
  /** Fingerprint/change-attribution completeness (includes the DEFERRED `node_modules` queue). */
  readonly truncated: boolean;
  readonly nonNodeModulesTruncated: boolean;
  /**
   * SAFETY completeness of the pre-Git sweep: `false` only when part of the primary workspace
   * (everything outside deferred `node_modules`) or the cwd ancestor chain could not be examined
   * because of a budget limit or an unreadable directory. Deliberate deferral of bulky
   * `node_modules` subtrees keeps `safetyComplete === true` while `truncated === true`.
   */
  readonly safetyComplete: boolean;
  /** Attributable reason when `safetyComplete === false` (budget kind + first unexamined path). */
  readonly safetyIncompleteReason: string | null;
  /**
   * Deferred (bulky `node_modules`) subtrees that were left UNEXAMINED by the fingerprint walk.
   * Safety-wise these are only acceptable when they are NOT Git-visible (ignored): the public
   * entry points classify that separately (`node_modules` ignored -> deliberate truncation;
   * unignored -> incomplete safety result).
   */
  readonly deferredTruncatedPaths: readonly string[];
}

interface BfsQueueItem {
  readonly absDir: string;
  readonly relPrefix: string;
  readonly depth: number;
  readonly deferredRootRel: string | null;
}

export function scanNestedGitEntries(
  rootDir: string,
  opts: {
    readonly startRelPrefix?: string;
    readonly skipExactRootDotGit?: boolean;
    readonly maxDirs: number;
    readonly maxEntries: number;
    readonly maxDepth: number;
    readonly checkBlockingGitEntries?: boolean;
    readonly failFastOnBlocking?: boolean;
    readonly realCwdForAncestorCheck?: string | null;
    readonly skipFingerprinting?: boolean;
    readonly deferredTopLevelDirs?: ReadonlySet<string>;
  },
): NestedGitScanResult {
  const startRelPrefix = opts.startRelPrefix ?? '';
  const skipExactRootDotGit = opts.skipExactRootDotGit ?? startRelPrefix === '';
  const checkBlocking = opts.checkBlockingGitEntries === true;
  const failFastOnBlocking = opts.failFastOnBlocking ?? checkBlocking;
  const maxDeferredDirs = Math.min(DEFAULT_MAX_DEFERRED_GIT_SCAN_DIRS, opts.maxDirs);
  const maxDeferredEntries = Math.min(DEFAULT_MAX_DEFERRED_GIT_SCAN_ENTRIES, opts.maxEntries);
  const entries = new Map<string, string>();
  const blockingEntries: WorkspaceBlockingHit[] = [];
  const seenBlockingKeys = new Set<string>();
  const recordBlocking = (hit: WorkspaceBlockingHit): void => {
    const key = `${hit.category}\0${hit.path}`;
    if (!seenBlockingKeys.has(key)) {
      seenBlockingKeys.add(key);
      blockingEntries.push(hit);
    }
  };
  const deferredTruncatedPaths: string[] = [];
  const recordDeferredTruncation = (currentRootRel: string, deferredFrom = deferredHead): void => {
    const seen = new Set(deferredTruncatedPaths);
    for (const rel of [
      currentRootRel,
      ...deferredQueue.slice(deferredFrom).map((d) => d.deferredRootRel ?? d.relPrefix),
    ]) {
      if (rel.length > 0 && !seen.has(rel)) {
        seen.add(rel);
        deferredTruncatedPaths.push(rel);
      }
    }
  };
  // Safety completeness is tracked SEPARATELY from fingerprint truncation: only an unexamined
  // PRIMARY (non-`node_modules`) subtree or an exhausted cwd-ancestor chain makes the
  // pre-Git sweep incomplete; deferred `node_modules` truncation is classified by the caller.
  let safetyComplete = true;
  let safetyIncompleteReason: string | null = null;
  const markSafetyIncomplete = (reason: string): void => {
    if (safetyComplete) {
      safetyComplete = false;
      safetyIncompleteReason = reason;
    }
  };

  // Pre-scan ancestor chain from `realCwd` up to `rootDir` (inclusive) so even >maxDepth cwd
  // ancestors cannot hide blocking `.gitignore`/`.gitattributes`/`.gitmodules` or nested `.git`.
  if (
    checkBlocking &&
    typeof opts.realCwdForAncestorCheck === 'string' &&
    opts.realCwdForAncestorCheck.length > 0 &&
    isStrictlyInside(rootDir, opts.realCwdForAncestorCheck)
  ) {
    let probe = opts.realCwdForAncestorCheck;
    let ancestorChainComplete = false;
    for (let hop = 0; hop < ANCESTOR_SCAN_MAX_HOPS; hop += 1) {
      for (const ctrlName of WORKSPACE_GIT_CONTROL_FILES) {
        const ctrlAbs = path.join(probe, ctrlName);
        const ctrlKind = detectBlockingSpecialEntry(ctrlAbs);
        if (ctrlKind !== null) {
          let isSym: boolean;
          try {
            isSym = fs.lstatSync(ctrlAbs).isSymbolicLink();
          } catch {
            isSym = false;
          }
          recordBlocking({
            path: toPosixRelative(rootDir, ctrlAbs),
            kind: ctrlKind,
            category: 'workspace_git_control',
            ...(isSym ? { symlinkTarget: safeReadlink(ctrlAbs) } : {}),
          });
        }
      }
      if (probe !== rootDir || !skipExactRootDotGit) {
        const dotGitAbs = path.join(probe, '.git');
        const dotGitRel = toPosixRelative(rootDir, dotGitAbs);
        const nestedHit = inspectNestedDotGitForBlocking(probe, dotGitAbs, dotGitRel);
        if (nestedHit !== null) {
          recordBlocking(nestedHit);
        }
      }
      if (failFastOnBlocking && blockingEntries.length > 0) {
        return {
          rootDir,
          entries,
          blockingEntries,
          truncated: false,
          nonNodeModulesTruncated: false,
          safetyComplete: true,
          safetyIncompleteReason: null,
          deferredTruncatedPaths,
        };
      }
      if (probe === rootDir) {
        ancestorChainComplete = true;
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        ancestorChainComplete = true;
        break;
      }
      probe = parent;
    }
    if (!ancestorChainComplete) {
      // cwd is deeper than the ancestor hop budget: the remaining cwd ancestors up to the
      // workspace root are UNEXAMINED before `git status` would read them.
      markSafetyIncomplete(
        `workspace_scan_ancestor_depth_exceeded: cwd ancestor chain exceeds ${ANCESTOR_SCAN_MAX_HOPS} hops before reaching "${toPosixRelative(rootDir, probe) || '.'}"`,
      );
    }
  }

  const primaryQueue: BfsQueueItem[] = [
    { absDir: rootDir, relPrefix: startRelPrefix, depth: 0, deferredRootRel: null },
  ];
  const deferredQueue: BfsQueueItem[] = [];
  let primaryHead = 0;
  let deferredHead = 0;
  let dirsVisited = 0;
  let entriesScanned = 0;
  let deferredDirsVisited = 0;
  let deferredEntriesScanned = 0;
  let truncated = false;
  let nonNodeModulesTruncated = false;

  while (primaryHead < primaryQueue.length || deferredHead < deferredQueue.length) {
    const fromPrimary = primaryHead < primaryQueue.length;
    const item = fromPrimary ? primaryQueue[primaryHead++]! : deferredQueue[deferredHead++]!;

    if (
      dirsVisited >= opts.maxDirs ||
      (!fromPrimary && deferredDirsVisited >= maxDeferredDirs)
    ) {
      truncated = true;
      if (fromPrimary) {
        nonNodeModulesTruncated = true;
        markSafetyIncomplete(
          `workspace_scan_dir_limit_exceeded: directory budget (${opts.maxDirs}) exhausted before examining "${item.relPrefix || '.'}"`,
        );
      } else {
        recordDeferredTruncation(item.deferredRootRel ?? item.relPrefix, deferredHead - 1);
      }
      break;
    }

    if (item.depth > opts.maxDepth) {
      truncated = true;
      if (fromPrimary) {
        nonNodeModulesTruncated = true;
        markSafetyIncomplete(
          `workspace_scan_depth_exceeded: depth budget (${opts.maxDepth}) exceeded at "${item.relPrefix}"`,
        );
      } else {
        recordDeferredTruncation(item.deferredRootRel ?? item.relPrefix, deferredHead - 1);
      }
      continue;
    }

    dirsVisited += 1;
    if (!fromPrimary) {
      deferredDirsVisited += 1;
    }

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(item.absDir, { withFileTypes: true });
    } catch (err) {
      const code = getErrnoCode(err);
      if (fromPrimary && code !== 'ENOENT' && code !== 'ENOTDIR') {
        // Permission / I/O error: the entries of this primary directory are UNEXAMINED.
        markSafetyIncomplete(`workspace_scan_unreadable: cannot read "${item.relPrefix || '.'}" (${code ?? 'error'})`);
      } else if (!fromPrimary && code !== 'ENOENT' && code !== 'ENOTDIR') {
        recordDeferredTruncation(item.deferredRootRel ?? item.relPrefix, deferredHead - 1);
      }
      continue;
    }

    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of dirents) {
      entriesScanned += 1;
      if (!fromPrimary) {
        deferredEntriesScanned += 1;
      }
      if (
        entriesScanned > opts.maxEntries ||
        (!fromPrimary && deferredEntriesScanned > maxDeferredEntries)
      ) {
        truncated = true;
        if (fromPrimary) {
          nonNodeModulesTruncated = true;
          markSafetyIncomplete(
            `workspace_scan_entry_limit_exceeded: entry budget (${opts.maxEntries}) exhausted before examining "${item.relPrefix || '.'}/${dirent.name}"`,
          );
        } else {
          recordDeferredTruncation(item.deferredRootRel ?? item.relPrefix, deferredHead - 1);
        }
        break;
      }

      // Skip ONLY exact root `.git` (obfuscated root `.GIT`, `.git.`, `GIT~1` ARE checked!).
      if (item.depth === 0 && skipExactRootDotGit && dirent.name === '.git') {
        continue;
      }

      const rel = item.relPrefix.length === 0 ? dirent.name : `${item.relPrefix}/${dirent.name}`;
      const abs = path.join(item.absDir, dirent.name);

      // (a) Workspace Git-control files (`.gitignore`, `.gitattributes`, `.gitmodules`):
      // zero syscalls for regular files (`dirent.isFile()`), immediate detection for FIFOs/symlinks-to-FIFOs.
      if (
        checkBlocking &&
        dirent.name.charCodeAt(0) === 46 &&
        WORKSPACE_GIT_CONTROL_FILES.has(dirent.name.toLowerCase())
      ) {
        const info = classifyDirentKind(dirent, abs);
        if (info.blockingKind !== null) {
          recordBlocking({
            path: rel,
            kind: info.blockingKind,
            category: 'workspace_git_control',
            ...(info.isSymlink ? { symlinkTarget: safeReadlink(abs) } : {}),
          });
        }
        if (info.isNonSymlinkDir) {
          const nextItem: BfsQueueItem = {
            absDir: abs,
            relPrefix: rel,
            depth: item.depth + 1,
            deferredRootRel: fromPrimary ? null : (item.deferredRootRel ?? rel),
          };
          if (!fromPrimary) {
            deferredQueue.push(nextItem);
          } else {
            primaryQueue.push(nextItem);
          }
        }
        continue;
      }

      // (b) Nested `.git` entries (including obfuscated variants): check for blocking FIFOs before fingerprinting.
      if (isGitMetadataSegmentFast(dirent.name)) {
        if (checkBlocking) {
          const info = classifyDirentKind(dirent, abs);
          if (info.blockingKind !== null) {
            recordBlocking({
              path: rel,
              kind: info.blockingKind,
              category: 'nested_git_plumbing',
            });
          } else if (info.isNonSymlinkDir) {
            const nestedHit = scanGitDirForBlockingEntries(
              abs,
              resolveOptionalGitCommonDir(abs),
              item.absDir,
              {
                maxDirs: NESTED_GIT_DIR_SCAN_MAX_DIRS,
                maxEntries: NESTED_GIT_DIR_SCAN_MAX_ENTRIES,
                maxDepth: NESTED_GIT_DIR_SCAN_MAX_DEPTH,
              },
            );
            if (nestedHit !== null) {
              recordBlocking({
                path:
                  nestedHit.path === '.git'
                    ? rel
                    : `${rel}/${nestedHit.path.replace(/^\.git\//, '')}`,
                kind: nestedHit.kind,
                category: 'nested_git_plumbing',
              });
            }
          } else if (info.isRegularFile || info.isSymlink) {
            const nestedHit = inspectNestedDotGitForBlocking(item.absDir, abs, rel);
            if (nestedHit !== null) {
              recordBlocking(nestedHit);
            }
          }
        }
        if (blockingEntries.length === 0 && opts.skipFingerprinting !== true) {
          entries.set(rel, fingerprintNestedGitEntry(abs));
        }
        continue;
      }

      // (c) Non-following directory enqueue (zero extra syscalls on Linux `d_type`; `DT_UNKNOWN`-safe).
      let isNonSymlinkDir = false;
      if (dirent.isDirectory()) {
        isNonSymlinkDir = true;
      } else if (
        !dirent.isFile() &&
        !dirent.isSymbolicLink() &&
        !dirent.isFIFO() &&
        !dirent.isSocket() &&
        !dirent.isBlockDevice() &&
        !dirent.isCharacterDevice()
      ) {
        isNonSymlinkDir = classifyDirentKind(dirent, abs).isNonSymlinkDir;
      }

      if (isNonSymlinkDir) {
        const shouldDefer =
          !fromPrimary ||
          WORKSPACE_DEFERRED_BULKY_DIRS.has(dirent.name) ||
          (item.depth === 0 && opts.deferredTopLevelDirs?.has(dirent.name) === true);
        const nextItem: BfsQueueItem = {
          absDir: abs,
          relPrefix: rel,
          depth: item.depth + 1,
          deferredRootRel: shouldDefer ? (item.deferredRootRel ?? rel) : null,
        };
        if (shouldDefer) {
          deferredQueue.push(nextItem);
        } else {
          primaryQueue.push(nextItem);
        }
      }
    }

    if (failFastOnBlocking && blockingEntries.length > 0) {
      break;
    }

    if (
      entriesScanned > opts.maxEntries ||
      (!fromPrimary && deferredEntriesScanned > maxDeferredEntries)
    ) {
      break;
    }
  }

  return {
    rootDir,
    entries,
    blockingEntries,
    truncated,
    nonNodeModulesTruncated,
    safetyComplete,
    safetyIncompleteReason,
    deferredTruncatedPaths,
  };
}

export async function assertWorkspaceSafetyScanComplete(
  scan: NestedGitScanResult,
  gitTopLevel: string,
  errorKind: 'GIT_COMMAND_FAILED' | 'SNAPSHOT_LIMIT_EXCEEDED',
): Promise<void> {
  if (!scan.safetyComplete) {
    throw new SandboxError(
      errorKind,
      `Workspace safety scan incomplete; refusing to run Git (${scan.safetyIncompleteReason ?? 'unknown limit'}).`,
      { targetPath: gitTopLevel },
    );
  }
  if (scan.deferredTruncatedPaths.length > 0) {
    const res = await execGitRawWithStdin(
      gitTopLevel,
      ['check-ignore', '-z', '--stdin'],
      `${scan.deferredTruncatedPaths.join('\0')}\0`,
    );
    const ignoredSet = new Set<string>();
    if (res.exitCode === 0 || res.exitCode === 1) {
      for (const token of res.stdout.split('\0')) {
        const cleaned = token.replace(/\\/g, '/').replace(/\/+$/, '');
        if (cleaned.length > 0) {
          ignoredSet.add(cleaned);
        }
      }
    }
    for (const deferredRel of scan.deferredTruncatedPaths) {
      const normalized = deferredRel.replace(/\\/g, '/').replace(/\/+$/, '');
      if (!ignoredSet.has(normalized)) {
        throw new SandboxError(
          errorKind,
          `Workspace safety scan incomplete; refusing to run Git (workspace_scan_deferred_unignored: unexamined deferred subtree "${deferredRel}" is not ignored by Git).`,
          { targetPath: gitTopLevel },
        );
      }
    }
  }
}
