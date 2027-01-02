import fs from 'node:fs';
import path from 'node:path';
import { getErrnoCode } from '../../config/index.js';

export const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
export const GIT_EXEC_TIMEOUT_MS = 45_000;
export const DEFAULT_MAX_SNAPSHOT_FILES = 20_000;
export const DEFAULT_MAX_SNAPSHOT_DEPTH = 32;
export const DEFAULT_MAX_NESTED_GIT_SCAN_DIRS = 100_000;
export const DEFAULT_MAX_NESTED_GIT_SCAN_ENTRIES = 1_000_000;
export const DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH = 64;
export const DEFAULT_MAX_DEFERRED_GIT_SCAN_DIRS = 500;
export const DEFAULT_MAX_DEFERRED_GIT_SCAN_ENTRIES = 5_000;
export const BULK_UNTRACKED_STAT_FINGERPRINT_THRESHOLD = 2_000;
export const LARGE_FILE_STAT_FINGERPRINT_BYTES = 4 * 1024 * 1024;
export const FILE_HASH_CHUNK_BYTES = 64 * 1024;

export const GIT_DIR_SCAN_MAX_DIRS = 2_000;
export const GIT_DIR_SCAN_MAX_ENTRIES = 50_000;
export const GIT_DIR_SCAN_MAX_DEPTH = 16;
export const ANCESTOR_SCAN_MAX_HOPS = 128;
export const GIT_DIR_SYMLINK_SCAN_MAX_DIRS = 256;
export const GIT_DIR_SYMLINK_SCAN_MAX_ENTRIES = 4_096;
export const GIT_DIR_SYMLINK_SCAN_MAX_DEPTH = 8;
export const NESTED_GIT_DIR_SCAN_MAX_DIRS = 2_000;
export const NESTED_GIT_DIR_SCAN_MAX_ENTRIES = 50_000;
export const NESTED_GIT_DIR_SCAN_MAX_DEPTH = 16;
export const GIT_CONFIG_MAX_BYTES = 1024 * 1024;
export const GIT_CONFIG_MAX_INCLUDE_DEPTH = 10;
export const GIT_CONFIG_MAX_INCLUDE_VISITS = 256;
export const HEAD_SYMREF_MAX_HOPS = 8;
export const GIT_ALTERNATES_MAX_LINES = 64;
export const GIT_ALTERNATES_MAX_DEPTH = 5;
export const GIT_ALTERNATES_DIR_SCAN_MAX_ENTRIES = 512;

export function safeReadlink(absPath: string): string {
  try {
    return fs.readlinkSync(absPath);
  } catch {
    return '__UNREADABLE__';
  }
}

type SmallRegularFileReadResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'non_regular' }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid_utf8' }
  | { readonly kind: 'file'; readonly content: string }
  | { readonly kind: 'error' };

export function readSmallRegularFileTrimmed(
  filePath: string,
  maxBytes = 4096,
  trimContent = true,
): SmallRegularFileReadResult {
  try {
    const lst = fs.lstatSync(filePath);
    if (!lst.isFile()) {
      return { kind: 'non_regular' };
    }
  } catch (err) {
    return getErrnoCode(err) === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
  }

  const flags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      return { kind: 'missing' };
    }
    if (code === 'ELOOP' || code === 'ENXIO' || code === 'EISDIR') {
      return { kind: 'non_regular' };
    }
    return { kind: 'error' };
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { kind: 'non_regular' };
    }
    if (st.size > maxBytes) {
      return { kind: 'too_large' };
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n === 0) {
        break;
      }
      offset += n;
    }
    const rawBuf = buf.subarray(0, offset);
    if (!trimContent) {
      // Byte-exact mode (alternates): a lossy `toString('utf8')` would replace malformed byte
      // sequences with U+FFFD and make the verifier inspect a different pathname than Git.
      // Reject only genuinely malformed input; a legitimate U+FFFD (EF BF BD) round-trips fine.
      if (!isStrictUtf8(rawBuf)) {
        return { kind: 'invalid_utf8' };
      }
    }
    const rawContent = rawBuf.toString('utf8');
    return { kind: 'file', content: trimContent ? rawContent.trim() : rawContent };
  } finally {
    fs.closeSync(fd);
  }
}

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export function isStrictUtf8(buf: Uint8Array): boolean {
  try {
    STRICT_UTF8_DECODER.decode(buf);
    return true;
  } catch {
    return false;
  }
}

function classifyBlockingSpecialStat(st: fs.Stats): string | null {
  if (st.isFIFO()) return 'fifo';
  if (st.isSocket()) return 'socket';
  if (st.isBlockDevice()) return 'block_device';
  if (st.isCharacterDevice()) return 'char_device';
  return null;
}

export function detectBlockingSpecialEntry(absPath: string): string | null {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(absPath);
  } catch {
    return null;
  }
  const directKind = classifyBlockingSpecialStat(lst);
  if (directKind !== null) {
    return directKind;
  }
  if (lst.isSymbolicLink()) {
    try {
      // `stat()` reads target inode metadata without opening/blocking on FIFOs.
      const targetStat = fs.statSync(absPath);
      const targetKind = classifyBlockingSpecialStat(targetStat);
      if (targetKind !== null) {
        return `symlink_to_${targetKind}`;
      }
    } catch {
      // Dangling symlink or ELOOP: does not block open on FIFO; standard guards handle it.
    }
  }
  return null;
}

interface ClassifiedDirent {
  readonly blockingKind: string | null;
  readonly isNonSymlinkDir: boolean;
  readonly isSymlink: boolean;
  readonly isRegularFile: boolean;
}

export function classifyDirentKind(dirent: fs.Dirent, absPath: string): ClassifiedDirent {
  if (dirent.isFIFO()) {
    return { blockingKind: 'fifo', isNonSymlinkDir: false, isSymlink: false, isRegularFile: false };
  }
  if (dirent.isSocket()) {
    return {
      blockingKind: 'socket',
      isNonSymlinkDir: false,
      isSymlink: false,
      isRegularFile: false,
    };
  }
  if (dirent.isBlockDevice()) {
    return {
      blockingKind: 'block_device',
      isNonSymlinkDir: false,
      isSymlink: false,
      isRegularFile: false,
    };
  }
  if (dirent.isCharacterDevice()) {
    return {
      blockingKind: 'char_device',
      isNonSymlinkDir: false,
      isSymlink: false,
      isRegularFile: false,
    };
  }
  if (dirent.isFile()) {
    return { blockingKind: null, isNonSymlinkDir: false, isSymlink: false, isRegularFile: true };
  }
  if (dirent.isDirectory()) {
    return { blockingKind: null, isNonSymlinkDir: true, isSymlink: false, isRegularFile: false };
  }
  if (dirent.isSymbolicLink()) {
    return {
      blockingKind: detectBlockingSpecialEntry(absPath),
      isNonSymlinkDir: false,
      isSymlink: true,
      isRegularFile: false,
    };
  }
  // DT_UNKNOWN fallback (overlayfs / FUSE / XFS without d_type): single non-opening lstatSync.
  try {
    const lst = fs.lstatSync(absPath);
    const direct = classifyBlockingSpecialStat(lst);
    if (direct !== null) {
      return {
        blockingKind: direct,
        isNonSymlinkDir: false,
        isSymlink: false,
        isRegularFile: false,
      };
    }
    if (lst.isSymbolicLink()) {
      return {
        blockingKind: detectBlockingSpecialEntry(absPath),
        isNonSymlinkDir: false,
        isSymlink: true,
        isRegularFile: false,
      };
    }
    return {
      blockingKind: null,
      isNonSymlinkDir: lst.isDirectory(),
      isSymlink: false,
      isRegularFile: lst.isFile(),
    };
  } catch {
    return { blockingKind: null, isNonSymlinkDir: false, isSymlink: false, isRegularFile: false };
  }
}

export function pathExistsNoFollow(absPath: string): boolean {
  try {
    fs.lstatSync(absPath);
    return true;
  } catch {
    return false;
  }
}

export function safeRealpathOrSelf(absPath: string): string {
  try {
    return fs.realpathSync(absPath);
  } catch {
    return absPath;
  }
}

export function readRegularFileSafeFollow(
  filePath: string,
  maxBytes: number,
  trimContent = true,
):
  | { readonly kind: 'blocking'; readonly blockingKind: string }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid_utf8' }
  | { readonly kind: 'file'; readonly realPath: string; readonly content: string }
  | { readonly kind: 'skip' } {
  const preKind = detectBlockingSpecialEntry(filePath);
  if (preKind !== null) {
    return { kind: 'blocking', blockingKind: preKind };
  }
  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch {
    return { kind: 'skip' };
  }
  const realKind = detectBlockingSpecialEntry(realPath);
  if (realKind !== null) {
    return { kind: 'blocking', blockingKind: realKind };
  }
  const res = readSmallRegularFileTrimmed(realPath, maxBytes, trimContent);
  if (res.kind === 'file') {
    return { kind: 'file', realPath, content: res.content };
  }
  if (res.kind === 'too_large') {
    return { kind: 'too_large' };
  }
  if (res.kind === 'invalid_utf8') {
    return { kind: 'invalid_utf8' };
  }
  return { kind: 'skip' };
}

type DotGitResolution =
  | { readonly kind: 'missing' }
  | { readonly kind: 'blocking'; readonly blockingKind: string }
  | { readonly kind: 'gitdir'; readonly gitDir: string }
  | { readonly kind: 'invalid' };

function parseGitfileDir(worktreeDir: string, content: string): string | null {
  const firstLine = (content.split(/\r?\n/, 1)[0] ?? '').trim();
  const match = /^gitdir:\s*(.+)$/i.exec(firstLine);
  if (match === null || match[1] === undefined) {
    return null;
  }
  const rawTarget = match[1].trim();
  if (rawTarget.length === 0 || rawTarget.includes('\0')) {
    return null;
  }
  return path.resolve(worktreeDir, rawTarget);
}

export function resolveDotGitTargetDir(worktreeDir: string, dotGitPath: string): DotGitResolution {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(dotGitPath);
  } catch (err) {
    return getErrnoCode(err) === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' };
  }

  const directBlocking = detectBlockingSpecialEntry(dotGitPath);
  if (directBlocking !== null) {
    return { kind: 'blocking', blockingKind: directBlocking };
  }

  if (lst.isDirectory()) {
    return { kind: 'gitdir', gitDir: dotGitPath };
  }

  if (lst.isFile()) {
    const res = readSmallRegularFileTrimmed(dotGitPath, 4096);
    if (res.kind !== 'file') {
      return { kind: 'invalid' };
    }
    const targetDir = parseGitfileDir(worktreeDir, res.content);
    return targetDir !== null ? { kind: 'gitdir', gitDir: targetDir } : { kind: 'invalid' };
  }

  if (lst.isSymbolicLink()) {
    let targetStat: fs.Stats;
    try {
      targetStat = fs.statSync(dotGitPath);
    } catch {
      return { kind: 'invalid' };
    }
    if (targetStat.isDirectory()) {
      return { kind: 'gitdir', gitDir: safeRealpathOrSelf(dotGitPath) };
    }
    if (targetStat.isFile()) {
      const readRes = readRegularFileSafeFollow(dotGitPath, 4096);
      if (readRes.kind === 'blocking') {
        return { kind: 'blocking', blockingKind: readRes.blockingKind };
      }
      if (readRes.kind !== 'file') {
        return { kind: 'invalid' };
      }
      const targetDir = parseGitfileDir(worktreeDir, readRes.content);
      return targetDir !== null ? { kind: 'gitdir', gitDir: targetDir } : { kind: 'invalid' };
    }
  }

  return { kind: 'invalid' };
}

export function resolveOptionalGitCommonDir(gitDir: string): string | null {
  const commondirPath = path.join(gitDir, 'commondir');
  const readRes = readRegularFileSafeFollow(commondirPath, 4096);
  if (readRes.kind === 'file' && readRes.content.length > 0) {
    const line = (readRes.content.split(/\r?\n/, 1)[0] ?? '').trim();
    if (line.length > 0 && !line.includes('\0')) {
      return path.resolve(safeRealpathOrSelf(gitDir), line);
    }
  }
  return null;
}

export interface GitBlockingHit {
  readonly path: string;
  readonly kind: string;
}

export interface GitDirScanBudget {
  readonly maxDirs?: number;
  readonly maxEntries?: number;
  readonly maxDepth?: number;
}

export interface WorkspaceBlockingHit {
  readonly path: string;
  readonly kind: string;
  readonly category: 'workspace_git_control' | 'nested_git_plumbing';
  readonly symlinkTarget?: string;
}

export function readGitHeadRefRaw(gitDir: string): string | null {
  const res = readSmallRegularFileTrimmed(path.join(gitDir, 'HEAD'), 4096);
  if (res.kind === 'non_regular' || res.kind === 'too_large') {
    return NON_REGULAR_HEAD_SENTINEL;
  }
  if (res.kind === 'file') {
    return res.content;
  }
  return null;
}

export function anchorSuppliedRootRaw(cwd: string): string | null {
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0')) {
    return null;
  }
  if (path.isAbsolute(cwd)) {
    return cwd;
  }
  const base = process.cwd();
  return base.endsWith(path.sep) || base.endsWith('/')
    ? `${base}${cwd}`
    : `${base}${path.sep}${cwd}`;
}

export const NON_REGULAR_HEAD_SENTINEL = '__NON_REGULAR_HEAD__';
export const ROOT_DOT_GIT_META_KEY = '__ROOT_DOT_GIT__';
export const REFS_HEADS_PREFIX = 'refs/heads/';
export const REFS_REMOTES_PREFIX = 'refs/remotes/';
export const REFS_DELEGATE_PREFIX = 'refs/delegate/';
export const REFS_LEGACY_DELEGATE_PREFIX = 'refs/heads/delegate/';

export const WORKSPACE_GIT_CONTROL_FILES: ReadonlySet<string> = new Set<string>([
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
]);

export const WORKSPACE_DEFERRED_BULKY_DIRS: ReadonlySet<string> = new Set<string>([
  'node_modules',
  '.venv',
  'venv',
  'target',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.pnpm-store',
  '.gradle',
  '__pycache__',
]);

export const DIRECTORY_SNAPSHOT_IGNORED_DIRS: ReadonlySet<string> = new Set<string>([
  ...WORKSPACE_DEFERRED_BULKY_DIRS,
  'dist',
  'build',
  'out',
  'coverage',
  '.vite',
  '.parcel-cache',
  '.svelte-kit',
]);

const GIT_SCAN_LIMIT_OR_IO_KINDS: ReadonlySet<string> = new Set<string>([
  'git_dir_scan_limit_exceeded',
  'git_dir_depth_exceeded',
  'git_dir_unreadable',
  'symlink_dir_limit_exceeded',
  'ancestor_scan_depth_exceeded',
]);

export function formatGitBlockingHitMessage(
  subject: string,
  entryPath: string,
  kind: string,
): string {
  if (GIT_SCAN_LIMIT_OR_IO_KINDS.has(kind)) {
    return `${subject} "${entryPath}" failed Git safety scan (${kind}).`;
  }
  return `${subject} "${entryPath}" is a non-regular special file (${kind}).`;
}

export const FAST_GIT_META_KEY_REGEX =
  /^(?:common\/)?(?:config|config\.worktree|commondir|gitdir|info(?:\/(?:exclude|attributes|grafts|sparse-checkout))?|objects\/info(?:\/alternates)?)$/;

export const MUTATING_PSEUDOREFS = [
  'ORIG_HEAD',
  'FETCH_HEAD',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_HEAD',
] as const;

export const SCOPED_MUTATING_PSEUDOREFS = [
  'ORIG_HEAD',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_HEAD',
] as const;

export const GIT_MODULES_SKIP_SUBDIRS: ReadonlySet<string> = new Set<string>([
  'objects',
  'refs',
  'logs',
  'pack',
  'rr-cache',
  'worktrees',
  'reftable',
  'hooks',
  'info',
]);

export const CORE_NON_REGULAR_META_KEY_REGEX =
  /^(?:common\/)?(?:modules\/.+\/)?(?:HEAD|packed-refs|index|objects|refs(?:\/.*)?)$/;

export function isDaemonManagedDelegateRef(refname: string): boolean {
  return (
    refname === 'refs/delegate' ||
    refname.startsWith(REFS_DELEGATE_PREFIX) ||
    refname === 'refs/heads/delegate' ||
    refname.startsWith(REFS_LEGACY_DELEGATE_PREFIX)
  );
}
