import crypto from 'node:crypto';
import { getErrnoCode } from '../../config/index.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  isDaemonManagedDelegateRef,
  MUTATING_PSEUDOREFS,
  readSmallRegularFileTrimmed,
  REFS_DELEGATE_PREFIX,
  REFS_HEADS_PREFIX,
  REFS_LEGACY_DELEGATE_PREFIX,
  REFS_REMOTES_PREFIX,
  SCOPED_MUTATING_PSEUDOREFS,
} from './git-fs-primitives.js';

function collectSupplementalRefEntries(
  dir: string,
  prefix: string,
  extraRefs: string[],
  excludeRemotes = false,
): void {
  const refsAbs = path.join(dir, 'refs');
  let refsStat: fs.Stats;
  try {
    refsStat = fs.lstatSync(refsAbs);
  } catch {
    return;
  }
  if (!refsStat.isDirectory() || refsStat.isSymbolicLink()) {
    return;
  }

  let scanned = 0;
  const walk = (currentDir: string, relBase: string, depth: number): void => {
    if (depth > 16 || scanned >= 5_000) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > 5_000) {
        return;
      }
      const abs = path.join(currentDir, entry.name);
      const rel = `${relBase}/${entry.name}`;
      if (isDaemonManagedDelegateRef(rel)) {
        continue;
      }
      if (excludeRemotes && (rel === 'refs/remotes' || rel.startsWith(REFS_REMOTES_PREFIX))) {
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(abs, rel, depth + 1);
      } else if (entry.isFile() && !entry.isSymbolicLink()) {
        const read = readSmallRegularFileTrimmed(abs, 4096);
        if (read.kind === 'file') {
          // Valid loose OID files are already hashed via `for-each-ref`; hash broken or symref loose files here.
          if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(read.content)) {
            extraRefs.push(`loose:${prefix}${rel}\0${read.content}`);
          }
        } else if (read.kind === 'non_regular' || read.kind === 'too_large') {
          extraRefs.push(`loose_nonreg:${prefix}${rel}`);
        }
      }
    }
  };

  walk(refsAbs, 'refs', 0);
}

export function buildGitRefsDigest(
  forEachRefStdout: string,
  gitDir: string,
  gitCommonDir: string,
): string {
  const extraRefs: string[] = [];

  collectSupplementalRefEntries(gitDir, '', extraRefs);
  if (gitCommonDir !== gitDir) {
    collectSupplementalRefEntries(gitCommonDir, 'common/', extraRefs);
  }

  for (const pseudo of MUTATING_PSEUDOREFS) {
    const read = readSmallRegularFileTrimmed(path.join(gitDir, pseudo), 4096);
    if (read.kind === 'file') {
      extraRefs.push(`pseudo:${pseudo}\0${read.content}`);
    } else if (read.kind === 'non_regular' || read.kind === 'too_large') {
      extraRefs.push(`pseudo_nonreg:${pseudo}`);
    }
  }

  extraRefs.sort();

  const hash = crypto.createHash('sha256');
  hash.update(stripDelegateRefsFromForEachRef(forEachRefStdout), 'utf8');
  hash.update('\0__EXTRA_REFS__\0', 'utf8');
  for (const entry of extraRefs) {
    hash.update(entry, 'utf8');
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Collects the non-`for-each-ref` pieces (loose broken refs, pseudorefs) shared by both the
 * legacy full digest and the sibling-aware digest.
 */
function collectRefsDigestExtraEntries(gitDir: string, gitCommonDir: string): string[] {
  const extraRefs: string[] = [];
  collectSupplementalRefEntries(gitDir, '', extraRefs, true);
  if (gitCommonDir !== gitDir) {
    collectSupplementalRefEntries(gitCommonDir, 'common/', extraRefs, true);
  }
  for (const pseudo of SCOPED_MUTATING_PSEUDOREFS) {
    const read = readSmallRegularFileTrimmed(path.join(gitDir, pseudo), 4096);
    if (read.kind === 'file') {
      extraRefs.push(`pseudo:${pseudo}\0${read.content}`);
    } else if (read.kind === 'non_regular' || read.kind === 'too_large') {
      extraRefs.push(`pseudo_nonreg:${pseudo}`);
    }
  }
  return extraRefs;
}

/**
 * Branch refs (`refs/heads/*`) checked out in ANOTHER checkout of the same repository (ADR 0004
 * two-tier topology: the MAIN checkout plus every linked worktree). Those branches are
 * legitimately advanced by the other checkout's own writer during a concurrent turn, so their
 * drift must not be attributed to this worktree. Scope is deliberately narrow:
 *  - only `refs/heads/*` (tags, `refs/remotes/*`, notes, stash, pseudorefs and HEAD stay protected);
 *  - the current checkout is identified by the physical path of `gitTopLevel`, compared against
 *    the MAIN checkout (the common directory's own `HEAD` + `core.worktree`, or the directory
 *    that owns the common dir) and against each `<commonDir>/worktrees/<id>/gitdir` entry;
 *  - the current checkout's own checked-out branch is NEVER excluded.
 * Returns `null` only when the registry cannot be read at all (fail closed toward protection).
 */
export function collectOtherCheckoutBranchRefs(
  gitTopLevel: string,
  gitDir: string,
  gitCommonDir: string,
): Set<string> | null {
  let realTopLevel: string;
  try {
    realTopLevel = fs.realpathSync.native(gitTopLevel);
  } catch {
    realTopLevel = path.resolve(gitTopLevel);
  }

  const excluded = new Set<string>();
  const headSymrefOf = (headPath: string): string | null => {
    const headRead = readSmallRegularFileTrimmed(headPath, 4096);
    if (headRead.kind !== 'file') {
      return null;
    }
    const symrefMatch = /^ref:\s*(\S+)\s*$/.exec(headRead.content.trim());
    return symrefMatch?.[1] ?? null;
  };
  const physicalOf = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  // `<worktree>/.git` -> strip the trailing `/.git` to obtain the checkout path.
  const checkoutPathOfGitdir = (gitdirRaw: string): string =>
    /\.git$/.test(gitdirRaw) ? path.dirname(gitdirRaw) : gitdirRaw;

  // MAIN checkout: the common directory's own HEAD. Its checkout path comes from
  // `<commonDir>/gitdir` (bare), `core.worktree`, or the directory that owns the common dir.
  let registryUnreadable = false;
  const registryPath = path.join(gitCommonDir, 'worktrees');
  let registryDirents: fs.Dirent[];
  try {
    registryDirents = fs.readdirSync(registryPath, { withFileTypes: true });
  } catch (err) {
    const code = getErrnoCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      registryUnreadable = true;
    }
    registryDirents = [];
  }

  if (registryUnreadable) {
    return null;
  }

  const commonIsPrimary = physicalOf(gitCommonDir) !== physicalOf(gitDir);
  if (commonIsPrimary) {
    const mainHead = headSymrefOf(path.join(gitCommonDir, 'HEAD'));
    if (mainHead !== null && mainHead.startsWith(REFS_HEADS_PREFIX)) {
      // Identify the main checkout path to make sure it is not the current one.
      const commonGitdirRead = readSmallRegularFileTrimmed(path.join(gitCommonDir, 'gitdir'), 4096);
      const coreWorktree = readGitConfigFirstValue(
        path.join(gitCommonDir, 'config'),
        'core',
        'worktree',
      );
      const mainCandidates = [
        coreWorktree !== null ? [coreWorktree] : [],
        commonGitdirRead.kind === 'file'
          ? [checkoutPathOfGitdir(commonGitdirRead.content.trim())]
          : [],
        [path.dirname(gitCommonDir)],
      ];
      const mainIsCurrent = mainCandidates.some((cands) =>
        cands.some((c) => physicalOf(c) === realTopLevel),
      );
      if (!mainIsCurrent) {
        excluded.add(mainHead);
      }
    }
  }

  // Linked worktrees registered under `<commonDir>/worktrees/<id>`.
  for (const dirent of registryDirents) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink()) {
      continue;
    }
    const wtDir = path.join(registryPath, dirent.name);
    const gitdirRead = readSmallRegularFileTrimmed(path.join(wtDir, 'gitdir'), 4096);
    if (gitdirRead.kind !== 'file') {
      continue;
    }
    const realWtPath = physicalOf(checkoutPathOfGitdir(gitdirRead.content.trim()));
    if (realWtPath === realTopLevel) {
      continue;
    }
    const target = headSymrefOf(path.join(wtDir, 'HEAD'));
    if (target !== null && target.startsWith(REFS_HEADS_PREFIX)) {
      excluded.add(target);
    }
  }

  return excluded;
}

/** Reads the first value of `[<section>] <key> = <value>` from a Git config file (no includes). */
function readGitConfigFirstValue(configPath: string, section: string, key: string): string | null {
  let content: string;
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch {
    return null;
  }
  if (content.length > 1_048_576) {
    return null;
  }
  let currentSection = '';
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch?.[1] !== undefined) {
      currentSection = sectionMatch[1].trim().toLowerCase();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9.-]+)\s*=\s*(.*)$/.exec(line);
    if (
      kvMatch?.[1] !== undefined &&
      currentSection === section.toLowerCase() &&
      kvMatch[1].toLowerCase() === key.toLowerCase()
    ) {
      const value = kvMatch[2] ?? '';
      const hashIdx = value.indexOf(' #');
      const trimmed = (hashIdx === -1 ? value : value.slice(0, hashIdx)).trim();
      return trimmed.replace(/^"+|"+$/g, '');
    }
  }
  return null;
}

/**
 * Computes a refs digest from already-collected pieces: every entry in `refEntries` (sorted by
 * name) followed by the sorted `extraRefs` (loose broken refs / pseudorefs). The encoding does
 * not depend on any exclusion scope, so two digests are comparable iff computed over the same
 * ref set.
 */
function computeRefsDigestFromPieces(
  refEntries: ReadonlyMap<string, string>,
  extraRefs: readonly string[],
): string {
  const hash = crypto.createHash('sha256');
  const sortedNames = [...refEntries.keys()].sort();
  for (const name of sortedNames) {
    hash.update(name, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(refEntries.get(name)!, 'utf8');
    hash.update('\0', 'utf8');
  }
  hash.update('\0__EXTRA_REFS__\0', 'utf8');
  const sortedExtra = [...extraRefs].sort();
  for (const entry of sortedExtra) {
    hash.update(entry, 'utf8');
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

const REFS_DIGEST_SCOPE_SEPARATOR = '#';
const REFS_DIGEST_HEAD_TOKEN = 'H';
const REFS_DIGEST_OWNED_TOKEN = 'O';

interface ScopedRefsDigest {
  /** Digest over every NON-`refs/heads/*` ref + extra loose/pseudo refs (topology-independent). */
  readonly hex: string;
  /** `refs/heads/*` values snapshot (`name -> "<objectname>|<symref>"`); `null` for a legacy digest. */
  readonly heads: ReadonlyMap<string, string> | null;
  /** Branch refs checked out in OTHER checkouts at capture time. */
  readonly ownedByOtherCheckouts: ReadonlySet<string>;
  readonly isLegacy: boolean;
}

/**
 * Serialises the scoped refs digest. NUL is the ONLY separator (it cannot occur in a ref name),
 * so the encoding is invertible for branch names containing `,`, `#`, `=` or other legal
 * punctuation. `<hex>` alone (legacy-compatible, 64 chars) is emitted only when the repository
 * has no `refs/heads/*` at all (e.g. unborn); otherwise `<hex>#H\0<name>\0<value>\0...O\0<branch>\0...`.
 */
function serializeScopedRefsDigest(
  hex: string,
  heads: ReadonlyMap<string, string>,
  ownedByOtherCheckouts: ReadonlySet<string>,
): string {
  if (heads.size === 0) {
    return hex;
  }
  const tokens: string[] = [];
  for (const name of [...heads.keys()].sort()) {
    tokens.push(REFS_DIGEST_HEAD_TOKEN, name, heads.get(name)!);
  }
  for (const branch of [...ownedByOtherCheckouts].sort()) {
    tokens.push(REFS_DIGEST_OWNED_TOKEN, branch);
  }
  return `${hex}${REFS_DIGEST_SCOPE_SEPARATOR}${tokens.join('\0')}`;
}

/** Parses a serialised refs digest (legacy single hash -> `isLegacy`, no heads snapshot). */
export function parseScopedRefsDigest(digest: string): ScopedRefsDigest {
  const idx = digest.indexOf(REFS_DIGEST_SCOPE_SEPARATOR);
  if (idx === -1) {
    return { hex: digest, heads: null, ownedByOtherCheckouts: new Set<string>(), isLegacy: true };
  }
  const heads = new Map<string, string>();
  const ownedByOtherCheckouts = new Set<string>();
  const tokens = digest.slice(idx + 1).split('\0');
  let i = 0;
  while (i < tokens.length) {
    const kind = tokens[i];
    if (kind === REFS_DIGEST_HEAD_TOKEN && i + 2 < tokens.length) {
      heads.set(tokens[i + 1]!, tokens[i + 2]!);
      i += 3;
    } else if (kind === REFS_DIGEST_OWNED_TOKEN && i + 1 < tokens.length) {
      ownedByOtherCheckouts.add(tokens[i + 1]!);
      i += 2;
    } else {
      // Malformed token: keep the digest non-matching by poisoning the hex.
      return {
        hex: `${digest.slice(0, idx)}#malformed`,
        heads,
        ownedByOtherCheckouts,
        isLegacy: false,
      };
    }
  }
  return { hex: digest.slice(0, idx), heads, ownedByOtherCheckouts, isLegacy: false };
}

/**
 * Builds the refs digest used by baseline capture. Non-branch refs and pseudorefs are hashed
 * strictly. Branch refs are snapshotted per ref together with the set of branches checked out in
 * OTHER checkouts, so verification can attribute a change per branch: a branch owned by another
 * checkout (at baseline OR at verification) is never attributed to this worktree, every other
 * branch (own branch, unowned branches) is. When the worktree registry is unavailable the owned
 * set is empty (fail closed toward protection).
 */
export function buildGitRefsDigestExcludingSiblingWorktrees(
  forEachRefStdout: string,
  gitDir: string,
  gitCommonDir: string,
  gitTopLevel: string,
  preOwnedByOtherCheckouts?: ReadonlySet<string> | null,
): string {
  const postOwned = collectOtherCheckoutBranchRefs(gitTopLevel, gitDir, gitCommonDir);
  let ownedByOtherCheckouts: Set<string>;
  if (postOwned === null || preOwnedByOtherCheckouts === null) {
    ownedByOtherCheckouts = new Set<string>();
  } else {
    ownedByOtherCheckouts = new Set<string>(postOwned);
    if (preOwnedByOtherCheckouts !== undefined) {
      for (const branch of preOwnedByOtherCheckouts) {
        ownedByOtherCheckouts.add(branch);
      }
    }
  }
  const refEntries = parseForEachRefEntries(forEachRefStdout);
  const extraRefs = collectRefsDigestExtraEntries(gitDir, gitCommonDir);
  const heads = new Map<string, string>();
  const nonHeads = new Map<string, string>();
  for (const [name, value] of refEntries) {
    if (isDaemonManagedDelegateRef(name) || name.startsWith(REFS_REMOTES_PREFIX)) {
      continue;
    }
    if (name.startsWith(REFS_HEADS_PREFIX)) {
      heads.set(name, value);
    } else {
      nonHeads.set(name, value);
    }
  }
  return serializeScopedRefsDigest(
    computeRefsDigestFromPieces(nonHeads, extraRefs),
    heads,
    ownedByOtherCheckouts,
  );
}

export function scopedRefsDigestsMatch(
  baselineScope: ScopedRefsDigest,
  currentScope: ScopedRefsDigest,
): boolean {
  if (baselineScope.isLegacy || baselineScope.heads === null || currentScope.heads === null) {
    return false;
  }
  if (baselineScope.hex !== currentScope.hex) {
    return false;
  }
  const ownedEitherTime = new Set([
    ...baselineScope.ownedByOtherCheckouts,
    ...currentScope.ownedByOtherCheckouts,
  ]);
  const allHeads = new Set([...baselineScope.heads.keys(), ...currentScope.heads.keys()]);
  for (const head of allHeads) {
    if (ownedEitherTime.has(head)) {
      continue;
    }
    if (baselineScope.heads.get(head) !== currentScope.heads.get(head)) {
      return false;
    }
  }
  return true;
}

/**
 * Parses `git for-each-ref --sort=refname --format=%(refname)%00%(objectname)%00%(symref)%00`
 * output into a `refname -> "<objectname>|<symref>"` map. Malformed tokens (missing NUL
 * terminators) are kept verbatim under a synthetic key so they still participate in the
 * comparison instead of being silently dropped.
 */
function parseForEachRefEntries(forEachRefStdout: string): Map<string, string> {
  const map = new Map<string, string>();
  if (forEachRefStdout.length === 0) {
    return map;
  }
  // Each record is `refname\0objectname\0symref\0\n` (trailing `%00` then newline).
  const lines = forEachRefStdout.split('\n');
  for (const line of lines) {
    if (line.length === 0) {
      continue;
    }
    const parts = line.split('\0');
    const refname = parts[0] ?? '';
    if (refname.length === 0) {
      continue;
    }
    const objectname = parts[1] ?? '';
    const symref = parts[2] ?? '';
    // Keep a trailing marker so an unexpected extra field still changes the digest.
    const extra = parts.length > 4 ? `|${parts.slice(3).join(',')}` : '';
    map.set(refname, `${objectname}|${symref}${extra}`);
  }
  return map;
}

function stripDelegateRefsFromForEachRef(forEachRefStdout: string): string {
  if (
    !forEachRefStdout.includes(REFS_DELEGATE_PREFIX) &&
    !forEachRefStdout.includes(REFS_LEGACY_DELEGATE_PREFIX)
  ) {
    return forEachRefStdout;
  }
  return forEachRefStdout
    .split('\n')
    .filter((line) => {
      if (line.length === 0) {
        return true;
      }
      const nulIdx = line.indexOf('\0');
      const refname = nulIdx === -1 ? line : line.slice(0, nulIdx);
      return !isDaemonManagedDelegateRef(refname);
    })
    .join('\n');
}
