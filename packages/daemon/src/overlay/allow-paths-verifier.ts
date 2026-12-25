import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isValidRelativeAllowPath,
  normalizeAllowPath,
  RelativeAllowPathSchema,
} from '@agent-delegate/contracts';
import {
  assertValidPathInput,
  getErrnoCode,
  StateRootSecurityError,
} from '../config/index.js';
import {
  type AllowPathsVerificationResult,
  type AllowPathViolation,
  type CaptureBaselineOptions,
  type GitStatusEntryFingerprint,
  SandboxError,
  type VerifyAllowPathsOptions,
  type WorkspaceBaseline,
  type WorktreeEntryFingerprint,
} from './types.js';

const execFileAsync = promisify(execFile);

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const GIT_EXEC_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_SNAPSHOT_FILES = 20_000;
const DEFAULT_MAX_SNAPSHOT_DEPTH = 32;
const DEFAULT_MAX_NESTED_GIT_SCAN_DIRS = 100_000;
const DEFAULT_MAX_NESTED_GIT_SCAN_ENTRIES = 1_000_000;
const DEFAULT_MAX_NESTED_GIT_SCAN_DEPTH = 64;
const DEFAULT_MAX_DEFERRED_GIT_SCAN_DIRS = 500;
const DEFAULT_MAX_DEFERRED_GIT_SCAN_ENTRIES = 5_000;
const BULK_UNTRACKED_STAT_FINGERPRINT_THRESHOLD = 2_000;
const LARGE_FILE_STAT_FINGERPRINT_BYTES = 4 * 1024 * 1024;
const FILE_HASH_CHUNK_BYTES = 64 * 1024;
const NON_REGULAR_HEAD_SENTINEL = '__NON_REGULAR_HEAD__';
const ROOT_DOT_GIT_META_KEY = '__ROOT_DOT_GIT__';

const GIT_DIR_SCAN_MAX_DIRS = 2_000;
const GIT_DIR_SCAN_MAX_ENTRIES = 50_000;
const GIT_DIR_SCAN_MAX_DEPTH = 16;
const ANCESTOR_SCAN_MAX_HOPS = 128;
const GIT_DIR_SYMLINK_SCAN_MAX_DIRS = 256;
const GIT_DIR_SYMLINK_SCAN_MAX_ENTRIES = 4_096;
const GIT_DIR_SYMLINK_SCAN_MAX_DEPTH = 8;
const NESTED_GIT_DIR_SCAN_MAX_DIRS = 2_000;
const NESTED_GIT_DIR_SCAN_MAX_ENTRIES = 50_000;
const NESTED_GIT_DIR_SCAN_MAX_DEPTH = 16;
const GIT_CONFIG_MAX_BYTES = 1024 * 1024;
const GIT_CONFIG_MAX_INCLUDE_DEPTH = 10;
const GIT_CONFIG_MAX_INCLUDE_VISITS = 256;
const HEAD_SYMREF_MAX_HOPS = 8;
const GIT_ALTERNATES_MAX_LINES = 64;
const GIT_ALTERNATES_MAX_DEPTH = 5;
const GIT_ALTERNATES_DIR_SCAN_MAX_ENTRIES = 512;

const WORKSPACE_GIT_CONTROL_FILES = new Set<string>([
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
]);

/**
 * High-volume generated/cache directories deferred behind primary source directories in
 * `scanNestedGitEntries`. Any truncated deferred subtree is still verified via `git check-ignore`
 * by `assertWorkspaceSafetyScanComplete` (unignored truncated subtrees still fail closed).
 */
const WORKSPACE_DEFERRED_BULKY_DIRS = new Set<string>([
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

const GIT_SCAN_LIMIT_OR_IO_KINDS = new Set<string>([
  'git_dir_scan_limit_exceeded',
  'git_dir_depth_exceeded',
  'git_dir_unreadable',
  'symlink_dir_limit_exceeded',
  'ancestor_scan_depth_exceeded',
]);

function formatGitBlockingHitMessage(subject: string, entryPath: string, kind: string): string {
  if (GIT_SCAN_LIMIT_OR_IO_KINDS.has(kind)) {
    return `${subject} "${entryPath}" failed Git safety scan (${kind}).`;
  }
  return `${subject} "${entryPath}" is a non-regular special file (${kind}).`;
}

const FAST_GIT_META_KEY_REGEX =
  /^(?:common\/)?(?:config|config\.worktree|commondir|gitdir|info(?:\/(?:exclude|attributes|grafts|sparse-checkout))?|objects\/info(?:\/alternates)?)$/;

const MUTATING_PSEUDOREFS = [
  'ORIG_HEAD',
  'FETCH_HEAD',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_HEAD',
] as const;

const GIT_MODULES_SKIP_SUBDIRS = new Set<string>([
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

const CORE_NON_REGULAR_META_KEY_REGEX =
  /^(?:common\/)?(?:modules\/.+\/)?(?:HEAD|packed-refs|index|objects|refs(?:\/.*)?)$/;

const GIT_ENV_VARS_TO_UNSET = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
] as const;

/**
 * macOS HFS+ default-ignorable Unicode characters that filesystems may silently ignore
 * (CVE-2014-9390), matching `@agent-delegate/contracts`'s `isValidRelativeAllowPath`.
 */
const HFS_IGNORABLE_CHAR_REGEX =
  /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0]/g;

/**
 * Checks whether any segment of `relPath` targets Git repository metadata (`.git`,
 * case-variants, NTFS trailing dot/space aliases, NTFS ADS `.git::$DATA`, HFS+
 * default-ignorable obfuscations, or `GIT~1` shortnames).
 * Permits `.gitignore`, `.gitattributes`, `.github/**`, and `.gitmodules`.
 */
export function isGitMetadataPath(relPath: string): boolean {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    return false;
  }
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg.length === 0) {
      continue;
    }
    const segNoIgnorable = seg.replace(HFS_IGNORABLE_CHAR_REGEX, '');
    const strippedRight = segNoIgnorable.replace(/[. ]+$/, '');
    const lowerStripped = strippedRight.toLowerCase();
    const baseBeforeAds = segNoIgnorable.split(':')[0] ?? '';
    const strippedAdsBase = baseBeforeAds.replace(/[. ]+$/, '');
    const lowerAdsBase = strippedAdsBase.toLowerCase();

    if (
      segNoIgnorable.toLowerCase() === '.git' ||
      lowerStripped === '.git' ||
      /^git~\d+$/.test(lowerStripped) ||
      lowerAdsBase === '.git' ||
      /^git~\d+$/.test(lowerAdsBase)
    ) {
      return true;
    }
  }
  return false;
}

function isGitMetadataSegmentFast(name: string): boolean {
  if (name.length === 0) {
    return false;
  }
  const c0 = name.charCodeAt(0);
  // Every string matching isGitMetadataPath(singleSegment) starts with '.', 'g', 'G',
  // or a non-ASCII HFS+ default-ignorable Unicode character (>= 0x00AD).
  if (c0 < 0x80 && c0 !== 46 /* '.' */ && c0 !== 103 /* 'g' */ && c0 !== 71 /* 'G' */) {
    return false;
  }
  return isGitMetadataPath(name);
}

/**
 * Validates and normalizes an `allowPaths` list using `@agent-delegate/contracts`
 * `RelativeAllowPathSchema` (rejecting `.git`, traversal, absolute paths, control chars).
 */
export function normalizeAndValidateAllowPaths(allowPaths: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of allowPaths) {
    const parsed = RelativeAllowPathSchema.parse(raw);
    if (!seen.has(parsed)) {
      seen.add(parsed);
      normalized.push(parsed);
    }
  }
  return normalized;
}

/**
 * Exact segment-boundary `allowPaths` match (`src` matches `src` and `src/a.ts`,
 * NOT `src-other/a.ts`). Empty `normalizedAllowPaths` denies all paths.
 */
export function isPathAllowedByAllowPaths(
  relPath: string,
  normalizedAllowPaths: readonly string[],
): boolean {
  const normalized = normalizeAllowPath(relPath);
  if (!isValidRelativeAllowPath(normalized)) {
    return false;
  }
  if (normalizedAllowPaths.length === 0) {
    return false;
  }
  return normalizedAllowPaths.some(
    (allow) => normalized === allow || normalized.startsWith(`${allow}/`),
  );
}

function buildCleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of GIT_ENV_VARS_TO_UNSET) {
    delete env[key];
  }
  return env;
}

interface ExecGitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

async function execGitRaw(cwd: string, args: readonly string[]): Promise<ExecGitResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      'git',
      ['--no-optional-locks', '-c', 'core.quotepath=false', '-C', cwd, ...args],
      {
        env: buildCleanGitEnv(),
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        encoding: 'utf8',
        timeout: GIT_EXEC_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
    );
    return { ok: true, stdout, stderr, exitCode: 0 };
  } catch (err) {
    const execErr = err as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
    };
    const exitCode = typeof execErr.code === 'number' ? execErr.code : null;
    const stdout = typeof execErr.stdout === 'string' ? execErr.stdout : '';
    const stderr = typeof execErr.stderr === 'string' ? execErr.stderr : '';
    return { ok: false, stdout, stderr, exitCode };
  }
}

async function execGitRawWithStdin(
  cwd: string,
  args: readonly string[],
  stdinData: string,
): Promise<ExecGitResult> {
  return new Promise<ExecGitResult>((resolve) => {
    const child = spawn(
      'git',
      ['--no-optional-locks', '-c', 'core.quotepath=false', '-C', cwd, ...args],
      {
        env: buildCleanGitEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    const finish = (res: ExecGitResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error on already-exited child.
      }
      finish({
        ok: false,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8') || 'git timed out',
        exitCode: null,
      });
    }, GIT_EXEC_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= GIT_MAX_BUFFER_BYTES) {
        stdoutChunks.push(chunk);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.on('error', (err) => {
      finish({ ok: false, stdout: '', stderr: err.message, exitCode: null });
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      finish({ ok: code === 0, stdout, stderr, exitCode: code });
    });
    child.stdin.on('error', () => {
      // Ignore EPIPE when git exits early (e.g. nothing matched).
    });
    child.stdin.end(stdinData, 'utf8');
  });
}

/**
 * Resolves top-level directories under `gitTopLevel` that are ignored by Git so
 * `scanNestedGitEntries` can place them into its low-priority `deferredQueue` (matching
 * `node_modules`) instead of letting massive ignored trees (e.g. `/ora-space/`, `.local/`)
 * exhaust the primary workspace directory budget.
 *
 * FIFO-safe: verifies root `.gitignore`/`.gitattributes`/`.gitmodules` with `lstat` BEFORE
 * calling `git check-ignore`; never opens subdirectories or nested `.gitignore` files.
 */
async function collectGitIgnoredTopLevelDirs(gitTopLevel: string): Promise<ReadonlySet<string>> {
  for (const ctrlName of WORKSPACE_GIT_CONTROL_FILES) {
    if (detectBlockingSpecialEntry(path.join(gitTopLevel, ctrlName)) !== null) {
      return new Set();
    }
  }
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(gitTopLevel, { withFileTypes: true });
  } catch {
    return new Set();
  }
  const candidateDirs: string[] = [];
  for (const d of dirents) {
    if (d.name === '.git' || WORKSPACE_DEFERRED_BULKY_DIRS.has(d.name)) {
      continue;
    }
    if (d.isDirectory() && !d.isSymbolicLink()) {
      candidateDirs.push(d.name);
    }
  }
  if (candidateDirs.length === 0) {
    return new Set();
  }
  const res = await execGitRawWithStdin(
    gitTopLevel,
    ['check-ignore', '-z', '--stdin'],
    `${candidateDirs.join('\0')}\0`,
  );
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    return new Set();
  }
  const ignored = new Set<string>();
  for (const token of res.stdout.split('\0')) {
    const cleaned = token.replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleaned.length > 0) {
      ignored.add(cleaned);
    }
  }
  return ignored;
}

async function execGitOrThrow(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execGitRaw(cwd, args);
  if (!result.ok) {
    throw new SandboxError(
      'GIT_COMMAND_FAILED',
      `git ${args.join(' ')} failed (exit ${String(result.exitCode)}): ${result.stderr.trim()}`,
      { targetPath: cwd },
    );
  }
  return result.stdout;
}

function hashRegularFileNoFollow(filePath: string): {
  size: number;
  execMode: number;
  sha256: string;
} | null {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENXIO' || code === 'EISDIR') {
      return null;
    }
    throw err;
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return null;
    }
    const hash = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(FILE_HASH_CHUNK_BYTES);
    for (;;) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.byteLength, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(buf.subarray(0, bytesRead));
    }
    return {
      size: st.size,
      execMode: st.mode & 0o111,
      sha256: hash.digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function fingerprintWorktreePath(
  absPath: string,
  opts?: { readonly statOnly?: boolean },
): WorktreeEntryFingerprint {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return { kind: 'missing' };
    }
    throw err;
  }

  if (st.isSymbolicLink()) {
    return {
      kind: 'symlink',
      target: fs.readlinkSync(absPath),
    };
  }

  if (st.isDirectory()) {
    const nestedGitPath = path.join(absPath, '.git');
    let nestedGitHead: string | null | undefined;
    try {
      const nestedStat = fs.lstatSync(nestedGitPath);
      if (nestedStat.isDirectory()) {
        const headHash = hashRegularFileNoFollow(path.join(nestedGitPath, 'HEAD'));
        nestedGitHead = headHash ? headHash.sha256 : null;
      } else if (nestedStat.isFile()) {
        const dotGitHash = hashRegularFileNoFollow(nestedGitPath);
        nestedGitHead = dotGitHash ? dotGitHash.sha256 : null;
      }
    } catch {
      // No nested .git marker.
    }
    return nestedGitHead !== undefined ? { kind: 'dir', nestedGitHead } : { kind: 'dir' };
  }

  if (st.isFile()) {
    if (opts?.statOnly === true || st.size > LARGE_FILE_STAT_FINGERPRINT_BYTES) {
      return {
        kind: 'file',
        size: st.size,
        execMode: st.mode & 0o111,
        sha256: `stat:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`,
      };
    }
    const hashed = hashRegularFileNoFollow(absPath);
    if (hashed === null) {
      return { kind: 'special' };
    }
    return {
      kind: 'file',
      size: hashed.size,
      execMode: hashed.execMode,
      sha256: hashed.sha256,
    };
  }

  return { kind: 'special' };
}

function worktreeFingerprintsEqual(
  a: WorktreeEntryFingerprint,
  b: WorktreeEntryFingerprint,
): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case 'missing':
    case 'special':
      return true;
    case 'symlink':
      return b.kind === 'symlink' && a.target === b.target;
    case 'dir':
      return b.kind === 'dir' && a.nestedGitHead === b.nestedGitHead;
    case 'file':
      return (
        b.kind === 'file' &&
        a.size === b.size &&
        a.execMode === b.execMode &&
        a.sha256 === b.sha256
      );
  }
}

interface ParsedStatusRecord {
  readonly path: string;
  readonly origPath?: string;
  readonly xy: string;
}

function parseGitStatusPorcelainZ(stdout: string): ParsedStatusRecord[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const records: ParsedStatusRecord[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.length === 0) {
      if (i === tokens.length - 1) {
        break;
      }
      throw new SandboxError(
        'GIT_STATUS_PARSE_ERROR',
        'Unexpected empty NUL token inside git status --porcelain=v1 -z output.',
      );
    }
    if (token.length < 4 || token[2] !== ' ') {
      throw new SandboxError(
        'GIT_STATUS_PARSE_ERROR',
        `Malformed git status --porcelain=v1 -z token: ${JSON.stringify(token.slice(0, 32))}`,
      );
    }

    const x = token[0]!;
    const y = token[1]!;
    const xy = `${x}${y}`;
    const filePath = token.slice(3);

    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const nextToken = tokens[i + 1];
      if (nextToken === undefined || nextToken.length === 0) {
        throw new SandboxError(
          'GIT_STATUS_PARSE_ERROR',
          `Missing original path token after rename/copy entry "${filePath}".`,
        );
      }
      i += 1;
      records.push({ path: filePath, origPath: nextToken, xy });
    } else {
      records.push({ path: filePath, xy });
    }
  }

  return records;
}

async function queryGitStagedIndexFingerprints(
  gitTopLevel: string,
  stagedPaths: readonly string[],
): Promise<Map<string, { mode: string; sha: string }>> {
  const result = new Map<string, { mode: string; sha: string }>();
  if (stagedPaths.length === 0) {
    return result;
  }

  const batchSize = 200;
  for (let offset = 0; offset < stagedPaths.length; offset += batchSize) {
    const batch = stagedPaths.slice(offset, offset + batchSize);
    const raw = await execGitRaw(gitTopLevel, ['ls-files', '--stage', '-z', '--', ...batch]);
    if (!raw.ok || raw.stdout.length === 0) {
      continue;
    }

    const tokens = raw.stdout.split('\0');
    for (const token of tokens) {
      if (token.length === 0) {
        continue;
      }
      const tabIdx = token.indexOf('\t');
      if (tabIdx <= 0) {
        continue;
      }
      const meta = token.slice(0, tabIdx).trim().split(/\s+/);
      const filePath = token.slice(tabIdx + 1);
      const mode = meta[0];
      const sha = meta[1];
      if (mode !== undefined && sha !== undefined && filePath.length > 0) {
        const existing = result.get(filePath);
        if (existing === undefined) {
          result.set(filePath, { mode, sha });
        } else {
          // Conflict stages (1/2/3): combine deterministically so any stage change is caught.
          result.set(filePath, {
            mode: `${existing.mode},${mode}`,
            sha: `${existing.sha},${sha}`,
          });
        }
      }
    }
  }

  return result;
}

function safeReadlink(absPath: string): string {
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

function readSmallRegularFileTrimmed(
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
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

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

function isStrictUtf8(buf: Uint8Array): boolean {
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

function detectBlockingSpecialEntry(absPath: string): string | null {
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

function classifyDirentKind(dirent: fs.Dirent, absPath: string): ClassifiedDirent {
  if (dirent.isFIFO()) {
    return { blockingKind: 'fifo', isNonSymlinkDir: false, isSymlink: false, isRegularFile: false };
  }
  if (dirent.isSocket()) {
    return { blockingKind: 'socket', isNonSymlinkDir: false, isSymlink: false, isRegularFile: false };
  }
  if (dirent.isBlockDevice()) {
    return { blockingKind: 'block_device', isNonSymlinkDir: false, isSymlink: false, isRegularFile: false };
  }
  if (dirent.isCharacterDevice()) {
    return { blockingKind: 'char_device', isNonSymlinkDir: false, isSymlink: false, isRegularFile: false };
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
      return { blockingKind: direct, isNonSymlinkDir: false, isSymlink: false, isRegularFile: false };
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

function pathExistsNoFollow(absPath: string): boolean {
  try {
    fs.lstatSync(absPath);
    return true;
  } catch {
    return false;
  }
}

function safeRealpathOrSelf(absPath: string): string {
  try {
    return fs.realpathSync(absPath);
  } catch {
    return absPath;
  }
}

function readRegularFileSafeFollow(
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

function resolveDotGitTargetDir(worktreeDir: string, dotGitPath: string): DotGitResolution {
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

function resolveOptionalGitCommonDir(gitDir: string): string | null {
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

interface GitBlockingHit {
  readonly path: string;
  readonly kind: string;
}

interface GitDirScanBudget {
  readonly maxDirs?: number;
  readonly maxEntries?: number;
  readonly maxDepth?: number;
}

interface ParsedGitConfigPaths {
  readonly includePaths: readonly string[];
  readonly coreFilePaths: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

function parseGitConfigValueStream(
  content: string,
  startIndex: number,
): { readonly value: string; readonly nextIndex: number } {
  const len = content.length;
  let out = '';
  let inQuotes = false;
  let pendingSpaces = '';
  let i = startIndex;

  const appendChar = (c: string): void => {
    if (!inQuotes && pendingSpaces.length > 0) {
      out += pendingSpaces;
      pendingSpaces = '';
    }
    out += c;
  };

  while (i < len) {
    const ch = content[i]!;

    // Handle CRLF / LF line termination.
    if (ch === '\n') {
      i += 1;
      break;
    }
    if (ch === '\r' && i + 1 < len && content[i + 1] === '\n') {
      i += 2;
      break;
    }

    // Backslash escapes AND line continuations apply BOTH inside AND outside double quotes in git-config(1).
    if (ch === '\\') {
      if (i + 1 >= len) {
        i += 1;
        break;
      }
      const next = content[i + 1]!;
      // Line continuation: `\<LF>` or `\<CRLF>` (preserves `inQuotes` and `pendingSpaces`!).
      if (next === '\n') {
        i += 2;
        continue;
      }
      if (next === '\r' && i + 2 < len && content[i + 2] === '\n') {
        i += 3;
        continue;
      }
      if (next === 'n') appendChar('\n');
      else if (next === 't') appendChar('\t');
      else if (next === 'b') appendChar('\b');
      else appendChar(next); // covers `\"`, `\\`, and any fallback char safely
      i += 2;
      continue;
    }

    if (inQuotes) {
      if (ch === '"') {
        inQuotes = false;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    // Outside quotes: `#` or `;` starts a comment running strictly to `\n` (NO line continuation).
    if (ch === '#' || ch === ';') {
      while (i < len && content[i] !== '\n') {
        i += 1;
      }
      if (i < len && content[i] === '\n') {
        i += 1;
      }
      break;
    }

    if (ch === '"') {
      if (out.length > 0 && pendingSpaces.length > 0) {
        out += pendingSpaces;
      }
      pendingSpaces = '';
      inQuotes = true;
      i += 1;
      continue;
    }

    // Git `config.c` only trims unquoted space and horizontal tab (NOT `\r`, `\v`, `\f`).
    if (ch === ' ' || ch === '\t') {
      if (out.length > 0) {
        pendingSpaces += ch;
      }
      i += 1;
      continue;
    }

    appendChar(ch);
    i += 1;
  }

  return { value: out, nextIndex: i };
}

function parseGitConfigFile(content: string): ParsedGitConfigPaths {
  const len = content.length;
  const includePaths: string[] = [];
  const coreFilePaths: Array<{ readonly key: string; readonly value: string }> = [];
  let currentSection = '';
  let i = 0;

  while (i < len) {
    // Skip whitespace & line breaks between entries/headers.
    while (i < len) {
      const c = content[i]!;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        i += 1;
      } else {
        break;
      }
    }
    if (i >= len) {
      break;
    }

    const ch = content[i]!;

    // Comment line: runs strictly to `\n` (NO backslash line continuation!).
    if (ch === '#' || ch === ';') {
      while (i < len && content[i] !== '\n') {
        i += 1;
      }
      if (i < len && content[i] === '\n') {
        i += 1;
      }
      continue;
    }

    // Section header `[section]` or `[section "subsection"]` — loops back immediately so
    // `[core] [include] path = ...` and `[include] path = ...` on the same line both parse!
    if (ch === '[') {
      let inQuotes = false;
      let closeIdx = -1;
      let j = i + 1;
      while (j < len) {
        const hc = content[j]!;
        if (hc === '\n') {
          break;
        }
        if (inQuotes) {
          if (hc === '\\' && j + 1 < len && content[j + 1] !== '\n') {
            j += 2;
            continue;
          }
          if (hc === '"') {
            inQuotes = false;
          }
          j += 1;
          continue;
        }
        if (hc === '"') {
          inQuotes = true;
          j += 1;
          continue;
        }
        if (hc === ']') {
          closeIdx = j;
          break;
        }
        j += 1;
      }
      if (closeIdx > i + 1) {
        const headerBody = content.slice(i + 1, closeIdx).trim();
        const sectionMatch = /^([A-Za-z0-9-]+)/.exec(headerBody);
        currentSection = sectionMatch?.[1]?.toLowerCase() ?? '';
        i = closeIdx + 1;
        continue;
      }
      // Malformed/unclosed `[` header: skip to end of line safely.
      while (i < len && content[i] !== '\n') {
        i += 1;
      }
      if (i < len && content[i] === '\n') {
        i += 1;
      }
      continue;
    }

    // Variable entry: read key up to `=`, `\n`, `#`, `;`, or EOF.
    const keyStart = i;
    while (i < len) {
      const kc = content[i]!;
      if (kc === '=' || kc === '\n' || kc === '#' || kc === ';') {
        break;
      }
      i += 1;
    }

    if (i >= len || content[i] !== '=') {
      // Boolean key without `=` (or inline comment): advance past end of line.
      while (i < len && content[i] !== '\n') {
        i += 1;
      }
      if (i < len && content[i] === '\n') {
        i += 1;
      }
      continue;
    }

    const key = content.slice(keyStart, i).trim().toLowerCase();
    const parsedVal = parseGitConfigValueStream(content, i + 1);
    i = parsedVal.nextIndex;
    const val = parsedVal.value;

    if (key.length === 0 || val.length === 0 || val.includes('\0')) {
      continue;
    }
    if ((currentSection === 'include' || currentSection === 'includeif') && key === 'path') {
      includePaths.push(val);
    } else if (
      currentSection === 'core' &&
      (key === 'excludesfile' || key === 'attributesfile' || key === 'hookspath')
    ) {
      coreFilePaths.push({ key, value: val });
    }
  }

  return { includePaths, coreFilePaths };
}

function resolveGitConfigPathValue(rawVal: string, baseDir: string): string | null {
  if (rawVal.length === 0 || rawVal.includes('\0')) {
    return null;
  }
  let expanded = rawVal;
  if (rawVal === '~') {
    expanded = os.homedir();
  } else if (rawVal.startsWith('~/')) {
    expanded = path.join(os.homedir(), rawVal.slice(2));
  } else if (rawVal.startsWith('~')) {
    const slashIdx = rawVal.indexOf('/');
    if (slashIdx > 1) {
      const requestedUser = rawVal.slice(1, slashIdx);
      try {
        if (os.userInfo().username === requestedUser) {
          expanded = path.join(os.homedir(), rawVal.slice(slashIdx + 1));
        }
      } catch {
        // Ignore unavailable userInfo; fall back to rawVal.
      }
    }
  }
  if (path.isAbsolute(expanded)) {
    return path.resolve(expanded);
  }
  return path.resolve(baseDir, expanded);
}

interface GitConfigScanState {
  readonly activeStack: Set<string>;
  readonly memoMaxSubtreeHeight: Map<string, number>;
  remainingVisits: number;
}

interface GitConfigScanOutcome {
  readonly hit: GitBlockingHit | null;
  readonly maxSubtreeHeight: number;
}

function scanGitConfigReferencedPathsInternal(
  configAbsPath: string,
  configDisplayPath: string,
  gitTopLevel: string | null,
  depth: number,
  state: GitConfigScanState,
): GitConfigScanOutcome {
  const preKind = detectBlockingSpecialEntry(configAbsPath);
  if (preKind !== null) {
    return {
      hit: { path: configDisplayPath, kind: depth === 0 ? preKind : `include_${preKind}` },
      maxSubtreeHeight: 0,
    };
  }

  if (depth > GIT_CONFIG_MAX_INCLUDE_DEPTH) {
    // Matches Git config.c: missing include files are skipped even past depth 10,
    // while any existing target at depth > 10 fails closed immediately.
    if (pathExistsNoFollow(configAbsPath)) {
      return {
        hit: { path: configDisplayPath, kind: 'include_depth_exceeded' },
        maxSubtreeHeight: 0,
      };
    }
    return { hit: null, maxSubtreeHeight: 0 };
  }

  const readRes = readRegularFileSafeFollow(configAbsPath, GIT_CONFIG_MAX_BYTES);
  if (readRes.kind === 'blocking') {
    return {
      hit: {
        path: configDisplayPath,
        kind: depth === 0 ? readRes.blockingKind : `include_${readRes.blockingKind}`,
      },
      maxSubtreeHeight: 0,
    };
  }
  if (readRes.kind === 'too_large') {
    return {
      hit: { path: configDisplayPath, kind: 'config_too_large' },
      maxSubtreeHeight: 0,
    };
  }
  if (readRes.kind !== 'file') {
    return { hit: null, maxSubtreeHeight: 0 };
  }

  // Include cycle (e.g. a -> b -> a): real Git aborts with exceeded maximum include depth (10).
  if (state.activeStack.has(readRes.realPath)) {
    return {
      hit: { path: configDisplayPath, kind: 'include_depth_exceeded' },
      maxSubtreeHeight: 0,
    };
  }

  // O(V+E) DAG memoization keyed by (logicalPath, realPath) so repeated clean diamond includes
  // never explode exponentially AND still detect depth > 10 when re-entered at a deeper level.
  const memoKey = `${configAbsPath}\0${readRes.realPath}`;
  const cachedHeight = state.memoMaxSubtreeHeight.get(memoKey);
  if (cachedHeight !== undefined) {
    if (depth + cachedHeight > GIT_CONFIG_MAX_INCLUDE_DEPTH) {
      return {
        hit: { path: configDisplayPath, kind: 'include_depth_exceeded' },
        maxSubtreeHeight: cachedHeight,
      };
    }
    return { hit: null, maxSubtreeHeight: cachedHeight };
  }

  state.remainingVisits -= 1;
  if (state.remainingVisits < 0) {
    return {
      hit: { path: configDisplayPath, kind: 'include_fanout_exceeded' },
      maxSubtreeHeight: 0,
    };
  }

  state.activeStack.add(readRes.realPath);
  try {
    const parsed = parseGitConfigFile(readRes.content);
    const configDir = path.dirname(configAbsPath);
    const realDir = path.dirname(readRes.realPath);
    const includeBases = realDir !== configDir ? [configDir, realDir] : [configDir];
    let maxSubtreeHeight = 0;

    for (const incRaw of parsed.includePaths) {
      const seenTargets = new Set<string>();
      for (const baseDir of includeBases) {
        const targetAbs = resolveGitConfigPathValue(incRaw, baseDir);
        if (targetAbs === null || seenTargets.has(targetAbs)) {
          continue;
        }
        seenTargets.add(targetAbs);

        const targetKind = detectBlockingSpecialEntry(targetAbs);
        if (targetKind !== null) {
          return {
            hit: { path: configDisplayPath, kind: `include_${targetKind}` },
            maxSubtreeHeight,
          };
        }

        const targetExisted = pathExistsNoFollow(targetAbs);
        const child = scanGitConfigReferencedPathsInternal(
          targetAbs,
          configDisplayPath,
          gitTopLevel,
          depth + 1,
          state,
        );
        if (child.hit !== null) {
          return { hit: child.hit, maxSubtreeHeight };
        }
        if (targetExisted) {
          maxSubtreeHeight = Math.max(maxSubtreeHeight, 1 + child.maxSubtreeHeight);
        }
      }
    }

    const coreBases: string[] = [];
    if (gitTopLevel !== null && gitTopLevel.length > 0) {
      coreBases.push(gitTopLevel);
    }
    if (!coreBases.includes(configDir)) {
      coreBases.push(configDir);
    }
    if (!coreBases.includes(realDir)) {
      coreBases.push(realDir);
    }

    for (const { key, value } of parsed.coreFilePaths) {
      const seenCoreTargets = new Set<string>();
      for (const baseDir of coreBases) {
        const targetAbs = resolveGitConfigPathValue(value, baseDir);
        if (targetAbs === null || seenCoreTargets.has(targetAbs)) {
          continue;
        }
        seenCoreTargets.add(targetAbs);
        const targetKind = detectBlockingSpecialEntry(targetAbs);
        if (targetKind !== null) {
          return {
            hit: { path: configDisplayPath, kind: `${key}_${targetKind}` },
            maxSubtreeHeight,
          };
        }
      }
    }

    state.memoMaxSubtreeHeight.set(memoKey, maxSubtreeHeight);
    return { hit: null, maxSubtreeHeight };
  } finally {
    state.activeStack.delete(readRes.realPath);
  }
}

function scanGitConfigReferencedPaths(
  configAbsPath: string,
  configDisplayPath: string,
  gitTopLevel: string | null,
): GitBlockingHit | null {
  return scanGitConfigReferencedPathsInternal(configAbsPath, configDisplayPath, gitTopLevel, 0, {
    activeStack: new Set(),
    memoMaxSubtreeHeight: new Map(),
    remainingVisits: GIT_CONFIG_MAX_INCLUDE_VISITS,
  }).hit;
}

/**
 * Parses Git `objects/info/alternates` matching `object-file.c: link_alt_odb_entries` and
 * `quote.c: unquote_c_style`:
 * - Splits unquoted entries strictly on `\n` (preserving leading/trailing spaces verbatim;
 *   only `#` at byte 0 starts a comment).
 * - Decodes double-quoted C-style entries including `\a`, `\b`, `\f`, `\n`, `\r`, `\t`, `\v`,
 *   `\"`, `\\`, and 3-digit octal byte escapes `\[0-3][0-7][0-7]` (supporting multi-byte UTF-8),
 *   and advances past the closing `"` plus one separator byte exactly as Git does.
 */
function parseAlternatesEntries(
  rawContent: string,
  maxEntries: number,
):
  | { readonly exceeded: true; readonly invalidUtf8: false }
  | { readonly exceeded: false; readonly invalidUtf8: true }
  | { readonly exceeded: false; readonly invalidUtf8: false; readonly entries: readonly string[] } {
  const buf = Buffer.from(rawContent, 'utf8');
  const entries: string[] = [];
  let pos = 0;

  const decodeEntryBytes = (bytes: Uint8Array): string | null =>
    isStrictUtf8(bytes) ? Buffer.from(bytes).toString('utf8') : null;

  while (pos < buf.length) {
    if (buf[pos] === 0x0a /* '\n' */) {
      pos += 1;
      continue;
    }

    if (buf[pos] === 0x22 /* '"' */) {
      const outBytes: number[] = [];
      let i = pos + 1;
      let closed = false;
      while (i < buf.length) {
        const b = buf[i]!;
        if (b === 0x22 /* '"' */) {
          closed = true;
          i += 1;
          break;
        }
        if (b === 0x5c /* '\\' */ && i + 1 < buf.length) {
          const next = buf[i + 1]!;
          if (next === 0x61 /* 'a' */) {
            outBytes.push(0x07);
            i += 2;
            continue;
          }
          if (next === 0x62 /* 'b' */) {
            outBytes.push(0x08);
            i += 2;
            continue;
          }
          if (next === 0x66 /* 'f' */) {
            outBytes.push(0x0c);
            i += 2;
            continue;
          }
          if (next === 0x6e /* 'n' */) {
            outBytes.push(0x0a);
            i += 2;
            continue;
          }
          if (next === 0x72 /* 'r' */) {
            outBytes.push(0x0d);
            i += 2;
            continue;
          }
          if (next === 0x74 /* 't' */) {
            outBytes.push(0x09);
            i += 2;
            continue;
          }
          if (next === 0x76 /* 'v' */) {
            outBytes.push(0x0b);
            i += 2;
            continue;
          }
          if (next === 0x22 /* '"' */ || next === 0x5c /* '\\' */) {
            outBytes.push(next);
            i += 2;
            continue;
          }
          if (
            next >= 0x30 &&
            next <= 0x33 &&
            i + 3 < buf.length &&
            buf[i + 2]! >= 0x30 &&
            buf[i + 2]! <= 0x37 &&
            buf[i + 3]! >= 0x30 &&
            buf[i + 3]! <= 0x37
          ) {
            const octVal =
              ((next - 0x30) << 6) | ((buf[i + 2]! - 0x30) << 3) | (buf[i + 3]! - 0x30);
            outBytes.push(octVal);
            i += 4;
            continue;
          }
          outBytes.push(next);
          i += 2;
          continue;
        }
        outBytes.push(b);
        i += 1;
      }

      if (closed) {
        // Octal escapes can synthesise byte sequences that are not valid UTF-8 (e.g. `\377`).
        // Such a name cannot be represented losslessly, so fail closed instead of inspecting
        // a U+FFFD-substituted pathname that differs from the one Git would open.
        const decoded = decodeEntryBytes(Buffer.from(outBytes));
        if (decoded === null) {
          return { exceeded: false, invalidUtf8: true };
        }
        entries.push(decoded);
        if (entries.length > maxEntries) {
          return { exceeded: true, invalidUtf8: false };
        }
        pos = i < buf.length ? i + 1 : buf.length;
        continue;
      }
    }

    const nlIdx = buf.indexOf(0x0a, pos);
    const end = nlIdx === -1 ? buf.length : nlIdx;
    if (end > pos && buf[pos] !== 0x23 /* '#' */) {
      const decoded = decodeEntryBytes(buf.subarray(pos, end));
      if (decoded === null) {
        return { exceeded: false, invalidUtf8: true };
      }
      entries.push(decoded);
      if (entries.length > maxEntries) {
        return { exceeded: true, invalidUtf8: false };
      }
    }
    pos = nlIdx === -1 ? buf.length : nlIdx + 1;
  }

  return { exceeded: false, invalidUtf8: false, entries };
}

function scanAlternateSubdirForBlocking(dirAbs: string, altDisplay: string): GitBlockingHit | null {
  const dirKind = detectBlockingSpecialEntry(dirAbs);
  if (dirKind !== null) {
    return { path: altDisplay, kind: `alternates_${dirKind}` };
  }
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return null;
  }
  let count = 0;
  for (const dirent of dirents) {
    count += 1;
    if (count > GIT_ALTERNATES_DIR_SCAN_MAX_ENTRIES) {
      return { path: altDisplay, kind: 'alternates_dir_limit_exceeded' };
    }
    const info = classifyDirentKind(dirent, path.join(dirAbs, dirent.name));
    if (info.blockingKind !== null) {
      return { path: altDisplay, kind: `alternates_${info.blockingKind}` };
    }
  }
  return null;
}

function scanAlternatesFileForBlockingEntries(
  altAbs: string,
  objectsDir: string,
  altDisplay: string,
  depth: number,
  visitedAltDirs: Set<string>,
): GitBlockingHit | null {
  if (depth > GIT_ALTERNATES_MAX_DEPTH) {
    if (pathExistsNoFollow(altAbs)) {
      return { path: altDisplay, kind: 'alternates_depth_exceeded' };
    }
    return null;
  }

  const readRes = readRegularFileSafeFollow(altAbs, 65_536, false);
  if (readRes.kind === 'blocking') {
    return {
      path: altDisplay,
      kind: depth === 0 ? readRes.blockingKind : `alternates_${readRes.blockingKind}`,
    };
  }
  if (readRes.kind === 'too_large') {
    return { path: altDisplay, kind: 'alternates_too_large' };
  }
  if (readRes.kind === 'invalid_utf8') {
    return { path: altDisplay, kind: 'alternates_invalid_utf8' };
  }
  if (readRes.kind !== 'file') {
    return null;
  }

  const realObjectsDir = safeRealpathOrSelf(objectsDir);
  const objBases = realObjectsDir !== objectsDir ? [objectsDir, realObjectsDir] : [objectsDir];

  const parsedEntries = parseAlternatesEntries(readRes.content, GIT_ALTERNATES_MAX_LINES);
  if (parsedEntries.exceeded) {
    return { path: altDisplay, kind: 'alternates_limit_exceeded' };
  }
  if (parsedEntries.invalidUtf8) {
    return { path: altDisplay, kind: 'alternates_invalid_utf8' };
  }

  for (const line of parsedEntries.entries) {
    if (line.length === 0 || line.includes('\0')) {
      continue;
    }

    const seenAltDirs = new Set<string>();
    for (const baseObjDir of objBases) {
      const altDir = path.resolve(baseObjDir, line);
      if (seenAltDirs.has(altDir)) {
        continue;
      }
      seenAltDirs.add(altDir);

      const probes = [
        altDir,
        path.join(altDir, 'info'),
        path.join(altDir, 'info', 'commit-graph'),
        path.join(altDir, 'info', 'commit-graphs'),
        path.join(altDir, 'info', 'commit-graphs', 'commit-graph-chain'),
        path.join(altDir, 'pack'),
        path.join(altDir, 'pack', 'multi-pack-index'),
      ];
      for (const probe of probes) {
        const kind = detectBlockingSpecialEntry(probe);
        if (kind !== null) {
          return { path: altDisplay, kind: `alternates_${kind}` };
        }
      }

      const realAltDir = safeRealpathOrSelf(altDir);
      if (visitedAltDirs.has(realAltDir)) {
        continue;
      }
      visitedAltDirs.add(realAltDir);

      // Scan direct entries of `info`, `info/commit-graphs`, and `pack` (catches `graph-*.graph` / `pack-*.idx` FIFOs).
      for (const subRel of ['info', path.join('info', 'commit-graphs'), 'pack']) {
        const subHit = scanAlternateSubdirForBlocking(path.join(altDir, subRel), altDisplay);
        if (subHit !== null) {
          return subHit;
        }
      }

      // Recursively follow chained `<altDir>/info/alternates` (matches Git object-file.c MAX_DEPTH = 5).
      const chainedHit = scanAlternatesFileForBlockingEntries(
        path.join(altDir, 'info', 'alternates'),
        altDir,
        altDisplay,
        depth + 1,
        visitedAltDirs,
      );
      if (chainedHit !== null) {
        return chainedHit;
      }
    }
  }

  return null;
}

function scanAlternatesForBlockingEntries(dir: string, prefix: string): GitBlockingHit | null {
  const objectsDir = path.join(dir, 'objects');
  const altAbs = path.join(objectsDir, 'info', 'alternates');
  const altDisplay = `.git/${prefix}objects/info/alternates`;
  return scanAlternatesFileForBlockingEntries(
    altAbs,
    objectsDir,
    altDisplay,
    0,
    new Set([safeRealpathOrSelf(objectsDir)]),
  );
}

function scanHeadSymrefChainAndLooseObject(
  gitDir: string,
  gitCommonDir: string | null,
): GitBlockingHit | null {
  const headAbs = path.join(gitDir, 'HEAD');
  const headRead = readRegularFileSafeFollow(headAbs, 4096);
  if (headRead.kind === 'blocking') {
    return { path: '.git/HEAD', kind: headRead.blockingKind };
  }
  if (headRead.kind !== 'file') {
    return null;
  }

  let content = headRead.content;
  const visitedRefs = new Set<string>();

  for (let hop = 0; hop < HEAD_SYMREF_MAX_HOPS; hop += 1) {
    const symMatch = /^ref:\s*(.+)$/.exec(content);
    if (symMatch === null || symMatch[1] === undefined) {
      break;
    }
    const refTarget = symMatch[1].trim();
    if (
      refTarget.length === 0 ||
      refTarget.includes('\0') ||
      path.isAbsolute(refTarget) ||
      refTarget.split(/[\\/]/).includes('..') ||
      visitedRefs.has(refTarget)
    ) {
      return null;
    }
    visitedRefs.add(refTarget);

    // Check intermediate segments + leaf in gitDir and (if distinct) gitCommonDir.
    const candidates: Array<{ base: string; prefix: string }> = [{ base: gitDir, prefix: '' }];
    if (gitCommonDir !== null && gitCommonDir !== gitDir) {
      candidates.push({ base: gitCommonDir, prefix: 'common/' });
    }

    let nextContent: string | null = null;
    for (const cand of candidates) {
      const segs = refTarget.split('/').filter((s) => s.length > 0);
      let acc = cand.base;
      let accRel = '';
      for (const seg of segs) {
        acc = path.join(acc, seg);
        accRel = accRel.length === 0 ? seg : `${accRel}/${seg}`;
        const segKind = detectBlockingSpecialEntry(acc);
        if (segKind !== null) {
          return { path: `.git/${cand.prefix}${accRel}`, kind: segKind };
        }
      }
      if (nextContent === null) {
        const refRead = readRegularFileSafeFollow(path.join(cand.base, refTarget), 4096);
        if (refRead.kind === 'blocking') {
          return { path: `.git/${cand.prefix}${refTarget}`, kind: refRead.blockingKind };
        }
        if (refRead.kind === 'file') {
          nextContent = refRead.content;
        }
      }
    }

    if (nextContent === null) {
      return null;
    }
    content = nextContent;
  }

  // If HEAD resolved to a loose commit OID (SHA-1 or SHA-256), check its loose object directly
  // so even a massive >50k-object monorepo still catches HEAD loose-object FIFOs.
  if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(content)) {
    const objRel = `objects/${content.slice(0, 2)}/${content.slice(2)}`;
    const primaryObjKind = detectBlockingSpecialEntry(path.join(gitDir, objRel));
    if (primaryObjKind !== null) {
      return { path: `.git/${objRel}`, kind: primaryObjKind };
    }
    if (gitCommonDir !== null && gitCommonDir !== gitDir) {
      const commonObjKind = detectBlockingSpecialEntry(path.join(gitCommonDir, objRel));
      if (commonObjKind !== null) {
        return { path: `.git/common/${objRel}`, kind: commonObjKind };
      }
    }
  }

  return null;
}

/**
 * Complete structural non-blocking GitDir sweep replacing the static plumbing whitelist:
 * - Resolves root `.git` (dir, gitfile, symlink-to-dir, symlink-to-gitfile)
 * - Follows active `HEAD` symref chain (up to 8 hops) & checks loose HEAD commit object
 * - Parses `config`/`config.worktree` recursively (`[include]`, `[includeIf]`, `core.{excludesFile,attributesFile,hooksPath}`)
 * - Checks `objects/info/alternates`
 * - Runs a Two-Queue Priority BFS (`d_type`-first, `DT_UNKNOWN`-safe) over all entries of
 *   `gitDir` and distinct `gitCommonDir`, strictly skipping `worktrees/` at depth 0 and
 *   `modules/* /worktrees` to preserve 100% ADR 0004 sibling worktree isolation.
 */
function scanGitDirForBlockingEntries(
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

function scanAncestorGitDiscoveryForBlockingEntries(realCwd: string): GitBlockingHit | null {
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

function inspectNestedDotGitForBlocking(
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

function fingerprintSingleGitSecurityFiles(
  dir: string,
  prefix: string,
  out: Map<string, string>,
): void {
  const recordSingle = (rel: string): void => {
    const abs = path.join(dir, rel);
    try {
      const fp = fingerprintWorktreePath(abs);
      if (fp.kind !== 'missing') {
        out.set(`${prefix}${rel}`, JSON.stringify(fp));
      }
    } catch {
      // Unreadable or non-directory intermediate path.
    }
  };

  recordSingle('config');
  recordSingle('config.worktree');
  recordSingle('commondir');
  recordSingle('gitdir');

  // Guard `objects/info` before inspecting `objects/info/alternates` so symlinked `objects/info` is never followed.
  const objectsInfoDir = path.join(dir, 'objects', 'info');
  try {
    const objInfoStat = fs.lstatSync(objectsInfoDir);
    if (objInfoStat.isSymbolicLink()) {
      out.set(
        `${prefix}objects/info`,
        JSON.stringify({ kind: 'symlink', target: safeReadlink(objectsInfoDir) }),
      );
    } else if (!objInfoStat.isDirectory()) {
      out.set(`${prefix}objects/info`, JSON.stringify(fingerprintWorktreePath(objectsInfoDir)));
    } else {
      recordSingle('objects/info/alternates');
    }
  } catch {
    // No objects/info directory.
  }

  // Guard `info` itself against symlink/non-dir replacement before reading `info/*`.
  const infoDir = path.join(dir, 'info');
  try {
    const infoStat = fs.lstatSync(infoDir);
    if (infoStat.isSymbolicLink()) {
      out.set(`${prefix}info`, JSON.stringify({ kind: 'symlink', target: safeReadlink(infoDir) }));
    } else if (!infoStat.isDirectory()) {
      out.set(`${prefix}info`, JSON.stringify(fingerprintWorktreePath(infoDir)));
    } else {
      recordSingle('info/exclude');
      recordSingle('info/attributes');
      recordSingle('info/grafts');
      recordSingle('info/sparse-checkout');
    }
  } catch {
    // No info directory.
  }
}

function fingerprintHooksInDir(
  dir: string,
  prefix: string,
  out: Map<string, string>,
): void {
  const hooksDir = path.join(dir, 'hooks');
  let hooksStat: fs.Stats;
  try {
    hooksStat = fs.lstatSync(hooksDir);
  } catch {
    return;
  }

  if (hooksStat.isSymbolicLink()) {
    out.set(`${prefix}hooks`, JSON.stringify({ kind: 'symlink', target: safeReadlink(hooksDir) }));
    return;
  }
  if (!hooksStat.isDirectory()) {
    out.set(`${prefix}hooks`, JSON.stringify(fingerprintWorktreePath(hooksDir)));
    return;
  }

  let scanned = 0;
  const walkHooks = (currentDir: string, relBase: string, depth: number): void => {
    if (depth > 4 || scanned >= 500) {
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
      if (scanned > 500) {
        return;
      }
      const abs = path.join(currentDir, entry.name);
      const rel = `${relBase}/${entry.name}`;
      if (isDaemonManagedDelegateRef(rel)) {
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walkHooks(abs, rel, depth + 1);
      } else {
        const fp = fingerprintWorktreePath(abs);
        out.set(`${prefix}${rel}`, JSON.stringify(fp));
      }
    }
  };

  walkHooks(hooksDir, 'hooks', 0);
}

function fingerprintCoreNonRegularGuards(
  dir: string,
  prefix: string,
  out: Map<string, string>,
  opts?: { readonly includeHead?: boolean },
): void {
  const recordIfNonRegularFile = (rel: string): void => {
    const abs = path.join(dir, rel);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (st.isFile()) {
      return;
    }
    if (st.isSymbolicLink()) {
      out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'symlink', target: safeReadlink(abs) }));
    } else if (st.isDirectory()) {
      out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'dir' }));
    } else {
      out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'special' }));
    }
  };

  recordIfNonRegularFile('packed-refs');
  recordIfNonRegularFile('index');
  if (opts?.includeHead === true) {
    recordIfNonRegularFile('HEAD');
  }

  // `objects` must be a non-symlink directory when present.
  const objectsAbs = path.join(dir, 'objects');
  try {
    const objStat = fs.lstatSync(objectsAbs);
    if (objStat.isSymbolicLink()) {
      out.set(`${prefix}objects`, JSON.stringify({ kind: 'symlink', target: safeReadlink(objectsAbs) }));
    } else if (!objStat.isDirectory()) {
      out.set(`${prefix}objects`, JSON.stringify({ kind: objStat.isFile() ? 'file' : 'special' }));
    }
  } catch {
    // Missing objects dir.
  }

  // `refs` and `refs/**`: allow regular reftable stub or regular ref files; flag symlinks & special files only.
  const refsAbs = path.join(dir, 'refs');
  let refsStat: fs.Stats;
  try {
    refsStat = fs.lstatSync(refsAbs);
  } catch {
    return;
  }
  if (refsStat.isSymbolicLink()) {
    out.set(`${prefix}refs`, JSON.stringify({ kind: 'symlink', target: safeReadlink(refsAbs) }));
    return;
  }
  if (refsStat.isFile()) {
    // Git reftable stub file.
    return;
  }
  if (!refsStat.isDirectory()) {
    out.set(`${prefix}refs`, JSON.stringify({ kind: 'special' }));
    return;
  }

  let scanned = 0;
  const walkRefs = (currentDir: string, relBase: string, depth: number): void => {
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
      if (entry.isSymbolicLink()) {
        out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'symlink', target: safeReadlink(abs) }));
      } else if (entry.isDirectory()) {
        walkRefs(abs, rel, depth + 1);
      } else if (!entry.isFile()) {
        out.set(`${prefix}${rel}`, JSON.stringify({ kind: 'special' }));
      }
    }
  };

  walkRefs(refsAbs, 'refs', 0);
}

function fingerprintModulesInDir(
  dir: string,
  prefix: string,
  out: Map<string, string>,
  maxModuleDepth = 8,
): void {
  const modulesDir = path.join(dir, 'modules');
  let modulesStat: fs.Stats;
  try {
    modulesStat = fs.lstatSync(modulesDir);
  } catch {
    return;
  }

  if (modulesStat.isSymbolicLink()) {
    out.set(`${prefix}modules`, JSON.stringify({ kind: 'symlink', target: safeReadlink(modulesDir) }));
    return;
  }
  if (!modulesStat.isDirectory()) {
    out.set(`${prefix}modules`, JSON.stringify(fingerprintWorktreePath(modulesDir)));
    return;
  }

  let scanned = 0;
  const walkModules = (currentDir: string, relBase: string, depth: number): void => {
    if (depth > maxModuleDepth || scanned >= 1_000) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    if (depth > 0) {
      const subPrefix = `${prefix}${relBase}/`;
      fingerprintSingleGitSecurityFiles(currentDir, subPrefix, out);
      fingerprintHooksInDir(currentDir, subPrefix, out);
      fingerprintCoreNonRegularGuards(currentDir, subPrefix, out, { includeHead: true });
    }

    for (const entry of entries) {
      scanned += 1;
      if (scanned > 1_000) {
        return;
      }
      const abs = path.join(currentDir, entry.name);
      const rel = `${relBase}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        const key = `${prefix}${rel}`;
        if (!out.has(key)) {
          out.set(key, JSON.stringify({ kind: 'symlink', target: safeReadlink(abs) }));
        }
      } else if (entry.isDirectory() && !GIT_MODULES_SKIP_SUBDIRS.has(entry.name)) {
        walkModules(abs, rel, depth + 1);
      }
    }
  };

  walkModules(modulesDir, 'modules', 0);
}

function fingerprintGitMetadataInDir(
  gitDir: string,
  prefix: string,
  out: Map<string, string>,
  opts?: { readonly includeModules?: boolean; readonly maxModuleDepth?: number },
): void {
  fingerprintSingleGitSecurityFiles(gitDir, prefix, out);
  fingerprintHooksInDir(gitDir, prefix, out);
  fingerprintCoreNonRegularGuards(gitDir, prefix, out, { includeHead: prefix !== '' });
  if (opts?.includeModules !== false) {
    fingerprintModulesInDir(gitDir, prefix, out, opts?.maxModuleDepth ?? 8);
  }
}

function fingerprintRootDotGit(gitTopLevel: string): string | null {
  const rootDotGit = path.join(gitTopLevel, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(rootDotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) {
    return JSON.stringify({ kind: 'dir' });
  }
  if (st.isSymbolicLink()) {
    return JSON.stringify({ kind: 'symlink', target: safeReadlink(rootDotGit) });
  }
  if (st.isFile()) {
    const hashed = hashRegularFileNoFollow(rootDotGit);
    if (hashed === null) {
      return JSON.stringify({ kind: 'special' });
    }
    return JSON.stringify({
      kind: 'file',
      size: hashed.size,
      execMode: hashed.execMode,
      sha256: hashed.sha256,
    });
  }
  return JSON.stringify({ kind: 'special' });
}

function fingerprintNestedGitEntry(absPath: string): string {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      return JSON.stringify({ kind: 'missing' });
    }
    return JSON.stringify({ kind: 'error', code: code ?? 'unknown' });
  }

  if (st.isSymbolicLink()) {
    return JSON.stringify({ kind: 'symlink', target: safeReadlink(absPath) });
  }

  if (st.isFile()) {
    const hashed = hashRegularFileNoFollow(absPath);
    if (hashed === null) {
      return JSON.stringify({ kind: 'special' });
    }
    return JSON.stringify({
      kind: 'file',
      size: hashed.size,
      execMode: hashed.execMode,
      sha256: hashed.sha256,
    });
  }

  if (st.isDirectory()) {
    const meta = new Map<string, string>();
    fingerprintGitMetadataInDir(absPath, '', meta, { includeModules: true, maxModuleDepth: 4 });
    const headRaw = readGitHeadRefRaw(absPath);
    const sortedMeta = [...meta.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const digest = crypto
      .createHash('sha256')
      .update(JSON.stringify({ headRaw, meta: sortedMeta }), 'utf8')
      .digest('hex');
    return JSON.stringify({ kind: 'git_dir', digest });
  }

  return JSON.stringify({ kind: 'special' });
}

interface WorkspaceBlockingHit {
  readonly path: string;
  readonly kind: string;
  readonly category: 'workspace_git_control' | 'nested_git_plumbing';
  readonly symlinkTarget?: string;
}

interface NestedGitScanResult {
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

function scanNestedGitEntries(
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
          let isSym = false;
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

function collectSupplementalRefEntries(
  dir: string,
  prefix: string,
  extraRefs: string[],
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

function buildGitRefsDigest(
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
function collectOtherCheckoutBranchRefs(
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
      const coreWorktree = readGitConfigFirstValue(path.join(gitCommonDir, 'config'), 'core', 'worktree');
      const mainCandidates = [
        coreWorktree !== null ? [coreWorktree] : [],
        commonGitdirRead.kind === 'file' ? [checkoutPathOfGitdir(commonGitdirRead.content.trim())] : [],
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
    if (kvMatch?.[1] !== undefined && currentSection === section.toLowerCase() && kvMatch[1].toLowerCase() === key.toLowerCase()) {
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
function parseScopedRefsDigest(digest: string): ScopedRefsDigest {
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
      return { hex: `${digest.slice(0, idx)}#malformed`, heads, ownedByOtherCheckouts, isLegacy: false };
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
function buildGitRefsDigestExcludingSiblingWorktrees(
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
    if (isDaemonManagedDelegateRef(name)) {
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

function scopedRefsDigestsMatch(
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

const REFS_HEADS_PREFIX = 'refs/heads/';
const REFS_DELEGATE_PREFIX = 'refs/delegate/';

function isDaemonManagedDelegateRef(refName: string): boolean {
  return refName === 'refs/delegate' || refName.startsWith(REFS_DELEGATE_PREFIX);
}

function stripDelegateRefsFromForEachRef(forEachRefStdout: string): string {
  if (!forEachRefStdout.includes(REFS_DELEGATE_PREFIX)) {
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

function captureDirectorySnapshot(
  realCwd: string,
  maxFiles: number,
  maxDepth: number,
  opts?: { readonly tolerateLimitExceeded?: boolean },
): Map<string, WorktreeEntryFingerprint> {
  const entries = new Map<string, WorktreeEntryFingerprint>();
  const tolerateLimit = opts?.tolerateLimitExceeded === true;
  let fileCount = 0;

  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > maxDepth) {
      if (tolerateLimit) {
        return;
      }
      throw new SandboxError(
        'SNAPSHOT_LIMIT_EXCEEDED',
        `Directory snapshot exceeded maximum depth (${maxDepth}) in ${realCwd}.`,
        { targetPath: dir },
      );
    }

    const dirents = fs.readdirSync(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      fileCount += 1;
      if (fileCount > maxFiles) {
        if (tolerateLimit) {
          return;
        }
        throw new SandboxError(
          'SNAPSHOT_LIMIT_EXCEEDED',
          `Directory snapshot exceeded maximum entry limit (${maxFiles}) in ${realCwd}.`,
          { targetPath: realCwd },
        );
      }
      const abs = path.join(dir, dirent.name);
      const rel = relPrefix.length === 0 ? dirent.name : `${relPrefix}/${dirent.name}`;

      if (dirent.isSymbolicLink()) {
        entries.set(rel, { kind: 'symlink', target: fs.readlinkSync(abs) });
        continue;
      }

      if (dirent.isDirectory()) {
        if (isGitMetadataSegmentFast(dirent.name)) {
          entries.set(rel, { kind: 'dir' });
        }
        walk(abs, rel, depth + 1);
        continue;
      }

      entries.set(rel, fingerprintWorktreePath(abs));
    }
  };

  walk(realCwd, '', 0);
  return entries;
}

function toPosixRelative(parentDir: string, childPath: string): string {
  const rel = path.relative(parentDir, childPath);
  return rel.split(path.sep).join('/');
}

function isStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function resolvePossiblyNonExistentRealPath(
  absPath: string,
): { ok: true; realPath: string } | { ok: false; reason: string } {
  try {
    return { ok: true, realPath: fs.realpathSync(absPath) };
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ELOOP') {
      return { ok: false, reason: 'Symlink loop (ELOOP) detected.' };
    }
    if (code !== 'ENOENT') {
      return { ok: false, reason: `Unable to resolve symlink target (${code ?? 'error'}).` };
    }
  }

  // Handle dangling symlinks by resolving the symlink chain manually with a bounded hop count.
  let current = absPath;
  const maxHops = 40;
  for (let hop = 0; hop < maxHops; hop += 1) {
    // Walk up to longest existing ancestor to resolve any symlinked parent dirs.
    let probe = current;
    const tail: string[] = [];
    let resolvedViaLink = false;

    while (probe !== path.dirname(probe)) {
      let lst: fs.Stats | null = null;
      try {
        lst = fs.lstatSync(probe);
      } catch (err) {
        if (getErrnoCode(err) === 'ENOENT') {
          tail.unshift(path.basename(probe));
          probe = path.dirname(probe);
          continue;
        }
        return { ok: false, reason: 'Failed to inspect symlink ancestor.' };
      }

      if (lst.isSymbolicLink()) {
        const target = fs.readlinkSync(probe);
        const expanded = path.isAbsolute(target)
          ? path.resolve(target)
          : path.resolve(path.dirname(probe), target);
        current = tail.length > 0 ? path.resolve(expanded, ...tail) : expanded;
        resolvedViaLink = true;
        break;
      }

      // Existing non-symlink ancestor found: canonicalize it and re-attach tail.
      const realAncestor = fs.realpathSync(probe);
      return {
        ok: true,
        realPath: tail.length > 0 ? path.resolve(realAncestor, ...tail) : realAncestor,
      };
    }

    if (!resolvedViaLink) {
      return { ok: true, realPath: path.resolve(current) };
    }
  }

  return { ok: false, reason: 'Symlink resolution exceeded maximum hop limit.' };
}

function readGitHeadRefRaw(gitDir: string): string | null {
  const res = readSmallRegularFileTrimmed(path.join(gitDir, 'HEAD'), 4096);
  if (res.kind === 'non_regular' || res.kind === 'too_large') {
    return NON_REGULAR_HEAD_SENTINEL;
  }
  if (res.kind === 'file') {
    return res.content;
  }
  return null;
}

async function queryGitIndexSymlinks(
  gitTopLevel: string,
  paths: readonly string[],
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>();
  if (paths.length === 0) {
    return result;
  }

  const batchSize = 200;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    const batch = paths.slice(offset, offset + batchSize);
    const raw = await execGitRaw(gitTopLevel, ['ls-files', '--stage', '-z', '--', ...batch]);
    if (!raw.ok || raw.stdout.length === 0) {
      continue;
    }

    for (const token of raw.stdout.split('\0')) {
      if (token.length === 0) {
        continue;
      }
      const tabIdx = token.indexOf('\t');
      if (tabIdx <= 0) {
        continue;
      }
      const meta = token.slice(0, tabIdx).trim().split(/\s+/);
      const mode = meta[0];
      const sha = meta[1];
      const filePath = token.slice(tabIdx + 1);
      if (mode === '120000' && sha !== undefined && sha.length > 0 && filePath.length > 0) {
        const normalized = normalizeAllowPath(filePath);
        let shas = result.get(normalized);
        if (shas === undefined) {
          shas = new Set<string>();
          result.set(normalized, shas);
        }
        shas.add(sha);
      }
    }
  }

  return result;
}

async function queryGitTreeSymlinks(
  gitTopLevel: string,
  treeIsh: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (paths.length === 0) {
    return result;
  }

  const batchSize = 200;
  for (let offset = 0; offset < paths.length; offset += batchSize) {
    const batch = paths.slice(offset, offset + batchSize);
    const raw = await execGitRaw(gitTopLevel, ['ls-tree', '-r', '-z', treeIsh, '--', ...batch]);
    if (!raw.ok || raw.stdout.length === 0) {
      continue;
    }

    for (const token of raw.stdout.split('\0')) {
      if (token.length === 0) {
        continue;
      }
      const tabIdx = token.indexOf('\t');
      if (tabIdx <= 0) {
        continue;
      }
      const meta = token.slice(0, tabIdx).trim().split(/\s+/);
      const mode = meta[0];
      const sha = meta[2];
      const filePath = token.slice(tabIdx + 1);
      if (mode === '120000' && sha !== undefined && sha.length > 0 && filePath.length > 0) {
        result.set(normalizeAllowPath(filePath), sha);
      }
    }
  }

  return result;
}

async function readGitBlobTarget(gitTopLevel: string, sha: string): Promise<string | null> {
  const raw = await execGitRaw(gitTopLevel, ['cat-file', 'blob', sha]);
  if (!raw.ok) {
    return null;
  }
  return raw.stdout;
}

function validateSymlinkTarget(params: {
  readonly realRoot: string;
  readonly gitDir: string | null;
  readonly normalizedRelPath: string;
  readonly linkAbsPath: string;
  readonly probeAbsPath: string;
  readonly rawTarget: string;
  readonly normalizedAllowPaths: readonly string[];
  readonly allowWholeWorkspace: boolean;
  readonly sourcePrefix?: string;
}): AllowPathViolation | null {
  const label = params.sourcePrefix ? `${params.sourcePrefix} symlink` : 'Symlink';

  if (params.rawTarget.length === 0 || params.rawTarget.includes('\0')) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" has an empty or NUL-containing target.`,
    };
  }

  const lexicalTarget = path.isAbsolute(params.rawTarget)
    ? path.resolve(params.rawTarget)
    : path.resolve(path.dirname(params.linkAbsPath), params.rawTarget);

  if (!isStrictlyInside(params.realRoot, lexicalTarget)) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" points outside workspace root ("${params.rawTarget}").`,
    };
  }

  const canonical = resolvePossiblyNonExistentRealPath(params.probeAbsPath);
  if (!canonical.ok) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" failed safe resolution: ${canonical.reason}`,
    };
  }

  if (!isStrictlyInside(params.realRoot, canonical.realPath)) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" canonically escapes workspace root ("${params.rawTarget}").`,
    };
  }

  if (
    params.gitDir !== null &&
    (canonical.realPath === params.gitDir || isStrictlyInside(params.gitDir, canonical.realPath))
  ) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" targets protected Git metadata ("${params.rawTarget}").`,
    };
  }

  const targetRel = toPosixRelative(params.realRoot, canonical.realPath);
  if (isGitMetadataPath(targetRel)) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" targets protected .git metadata ("${params.rawTarget}").`,
    };
  }

  if (!params.allowWholeWorkspace && !isPathAllowedByAllowPaths(targetRel, params.normalizedAllowPaths)) {
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message: `${label} "${params.normalizedRelPath}" targets "${targetRel}" outside allowPaths.`,
    };
  }

  // Reject dangling symlinks (target does not exist on disk) even when pointing inside allowPaths.
  try {
    const resolvedExisting = fs.realpathSync(params.probeAbsPath);
    if (!isStrictlyInside(params.realRoot, resolvedExisting)) {
      return {
        path: params.normalizedRelPath,
        reason: 'symlink_escape',
        symlinkTarget: params.rawTarget,
        message: `${label} "${params.normalizedRelPath}" resolved outside workspace root ("${params.rawTarget}").`,
      };
    }
  } catch (err) {
    const code = getErrnoCode(err);
    return {
      path: params.normalizedRelPath,
      reason: 'symlink_escape',
      symlinkTarget: params.rawTarget,
      message:
        code === 'ENOENT'
          ? `${label} "${params.normalizedRelPath}" is dangling (target "${params.rawTarget}" does not exist).`
          : `${label} "${params.normalizedRelPath}" target could not be resolved (${code ?? 'error'}).`,
    };
  }

  return null;
}

function checkSymlinkEscapeForChangedPath(params: {
  readonly realRoot: string;
  readonly gitDir: string | null;
  readonly normalizedRelPath: string;
  readonly normalizedAllowPaths: readonly string[];
  readonly allowWholeWorkspace: boolean;
}): AllowPathViolation | null {
  const segments = params.normalizedRelPath.split('/');
  let currentAbs = params.realRoot;

  for (const seg of segments) {
    currentAbs = path.join(currentAbs, seg);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(currentAbs);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return null;
      }
      throw err;
    }

    if (!lst.isSymbolicLink()) {
      continue;
    }

    const rawTarget = fs.readlinkSync(currentAbs);
    const violation = validateSymlinkTarget({
      realRoot: params.realRoot,
      gitDir: params.gitDir,
      normalizedRelPath: params.normalizedRelPath,
      linkAbsPath: currentAbs,
      probeAbsPath: currentAbs,
      rawTarget,
      normalizedAllowPaths: params.normalizedAllowPaths,
      allowWholeWorkspace: params.allowWholeWorkspace,
    });
    if (violation !== null) {
      return violation;
    }
  }

  return null;
}

/**
 * Resolves the completeness of a pre-Git workspace safety sweep before any Git operation that
 * depends on it (`status` / `for-each-ref` / `diff`):
 *  - an incomplete PRIMARY scan (budget / unreadable / exhausted cwd-ancestor chain) throws;
 *  - deferred (bulky `node_modules`) subtrees that were left unexamined are only acceptable when
 *    they are NOT Git-visible: `git check-ignore` (reads ignore rules only, never the unexamined
 *    subtree) must report every deferred path as ignored. An unignored, unexamined deferred
 *    subtree is a Git-visible blind spot and throws.
 */
async function assertWorkspaceSafetyScanComplete(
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

/**
 * Anchors a supplied workspace root for physical resolution WITHOUT lexical normalisation: an
 * absolute spelling is kept verbatim and a relative spelling is concatenated onto the physical
 * process cwd (never `path.resolve`, which would collapse `..` ahead of symlink expansion and
 * could identify a different directory). `null` when the input is not a usable path string
 * (callers keep their original missing-root behaviour).
 */
function anchorSuppliedRootRaw(cwd: string): string | null {
  if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0')) {
    return null;
  }
  if (path.isAbsolute(cwd)) {
    return cwd;
  }
  const base = process.cwd();
  return base.endsWith(path.sep) || base.endsWith('/') ? `${base}${cwd}` : `${base}${path.sep}${cwd}`;
}

/**
 * Checks whether a Git repository has an empty `git status --porcelain`.
 */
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

async function captureWorkspaceBaselineInternal(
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
        formatGitBlockingHitMessage('Protected Git plumbing entry', ancestorFifoHit.path, ancestorFifoHit.kind),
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
          formatGitBlockingHitMessage('Protected Git plumbing entry', postDiscoveryHit.path, postDiscoveryHit.kind),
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

    const preOwnedByOtherCheckouts = collectOtherCheckoutBranchRefs(gitTopLevel, gitDir, gitCommonDir);
    const [headRes, statusStdout, forEachRefStdout] = await Promise.all([
      execGitRaw(gitTopLevel, ['rev-parse', '--verify', 'HEAD']),
      execGitOrThrow(gitTopLevel, ['status', '--porcelain=v1', '-z', '-uall']),
      execGitOrThrow(gitTopLevel, [
        'for-each-ref',
        '--sort=refname',
        '--format=%(refname)%00%(objectname)%00%(symref)%00',
      ]),
    ]);

    const headCommit = headRes.ok && headRes.stdout.trim().length > 0 ? headRes.stdout.trim() : null;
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

function parseGitDiffNameStatusZ(stdout: string): string[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i]!;
    if (status.length === 0) {
      if (i === tokens.length - 1) {
        break;
      }
      continue;
    }
    const filePath = tokens[i + 1];
    if (filePath !== undefined && filePath.length > 0) {
      paths.push(filePath);
      i += 1;
    }
    if ((status.startsWith('R') || status.startsWith('C')) && tokens[i + 1] !== undefined) {
      const destPath = tokens[i + 1]!;
      if (destPath.length > 0) {
        paths.push(destPath);
      }
      i += 1;
    }
  }
  return paths;
}

function gitEntryFingerprintsEqual(
  a: GitStatusEntryFingerprint,
  b: GitStatusEntryFingerprint,
): boolean {
  return (
    a.path === b.path &&
    a.origPath === b.origPath &&
    a.xy === b.xy &&
    a.indexMode === b.indexMode &&
    a.indexSha === b.indexSha &&
    worktreeFingerprintsEqual(a.worktree, b.worktree)
  );
}

/**
 * Verifies all turn-induced changes (committed, staged, unstaged, untracked, renames,
 * `.git` metadata edits, and symlink escapes) against `baseline`, `allowPaths`, and `readOnly`.
 */
export async function verifyAllowPaths(
  cwd: string | null | undefined,
  baseline: WorkspaceBaseline,
  allowPaths: readonly string[],
  opts?: VerifyAllowPathsOptions,
): Promise<AllowPathsVerificationResult> {
  // Always validate allowPaths upfront regardless of workspace mode.
  const normalizedAllowPaths = normalizeAndValidateAllowPaths(allowPaths);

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
    const resolvedCheckCwd = anchorSuppliedRootRaw(assertValidPathInput(cwd, 'cwd')) ?? path.resolve(cwd);
    let realCheckCwd: string | null = null;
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
          ok: false,
          mode: 'git',
          gitStatusClean: null,
          headChanged: false,
          changedPaths: [],
          outOfScopePaths: [...new Set(fastMetaViolations.map((v) => v.path))].sort(),
          violations: fastMetaViolations,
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
          ok: false,
          mode: 'git',
          gitStatusClean: null,
          headChanged: false,
          changedPaths: [],
          outOfScopePaths: [...new Set(wsViolations.map((v) => v.path))].sort(),
          violations: wsViolations,
        };
      }
      // Required preflight incomplete: no Git operation that depends on the workspace scan
      // (status / for-each-ref / diff) may run. Attributable, fail-closed, before recapture.
      if (baselineGitTopLevel !== null) {
        await assertWorkspaceSafetyScanComplete(precomputedWorkspaceScan, baselineGitTopLevel, 'SNAPSHOT_LIMIT_EXCEEDED');
      }
    }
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
      } else if (prev !== undefined && next !== undefined && !gitEntryFingerprintsEqual(prev, next)) {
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
      } else if (
        nextHash !== undefined &&
        CORE_NON_REGULAR_META_KEY_REGEX.test(metaKey)
      ) {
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

  // Check 5 (3-Layer Nested `.git` Verification in Git Mode):
  if (baseline.mode === 'git' && !skipNestedGitScan) {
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

/**
 * Pure check evaluating a list of changed workspace-relative paths against `allowPaths`,
 * `readOnly`, and `disableAllTools`.
 */
export function checkPathsAgainstAllowPaths(
  changedPaths: readonly string[],
  opts: {
    readonly allowPaths: readonly string[];
    readonly readOnly?: boolean;
    readonly disableAllTools?: boolean;
  },
): { readonly ok: boolean; readonly outOfScopePaths: readonly string[] } {
  const normalizedAllowPaths =
    opts.allowPaths.length > 0 ? normalizeAndValidateAllowPaths(opts.allowPaths) : [];
  const outOfScope: string[] = [];

  for (const raw of changedPaths) {
    const normalized = normalizeAllowPath(raw);
    if (opts.readOnly === true || opts.disableAllTools === true) {
      outOfScope.push(normalized);
      continue;
    }
    if (!isValidRelativeAllowPath(normalized) || isGitMetadataPath(normalized)) {
      outOfScope.push(normalized);
      continue;
    }
    if (
      normalizedAllowPaths.length > 0 &&
      !isPathAllowedByAllowPaths(normalized, normalizedAllowPaths)
    ) {
      outOfScope.push(normalized);
    }
  }

  return {
    ok: outOfScope.length === 0,
    outOfScopePaths: [...new Set(outOfScope)].sort(),
  };
}

export interface AllowPathsVerifierLike<TBaseline = unknown> {
  (
    cwd: string | null | undefined,
    baseline: TBaseline,
    allowPaths: readonly string[],
    opts?: { readonly readOnly?: boolean; readonly allowWholeWorkspace?: boolean },
  ): Promise<{
    readonly ok: boolean;
    readonly changedPaths: readonly string[];
    readonly outOfScopePaths: readonly string[];
    readonly violations?: readonly { readonly path: string; readonly reason: string }[];
  }>;
}

function selectCrossPlatformPathImpl(root: string): {
  readonly pathImpl: typeof path.posix | typeof path.win32;
  readonly isForeignSyntheticPath: boolean;
} {
  const isWinDriveOrUnc = /^[A-Za-z]:(?:[\\/]|$)/.test(root) || root.startsWith('\\\\');
  if (isWinDriveOrUnc) {
    return {
      pathImpl: path.win32,
      isForeignSyntheticPath: process.platform !== 'win32',
    };
  }
  if (process.platform === 'win32' && root.startsWith('/')) {
    return {
      pathImpl: path.posix,
      isForeignSyntheticPath: true,
    };
  }
  return {
    pathImpl: path,
    isForeignSyntheticPath: false,
  };
}

/**
 * Structural post-turn integration wrapper combining `verifyAllowPaths` with
 * `readOnly` / `disableAllTools` / whole-workspace `allowPaths: []` semantics across
 * both Windows (`D:\...`) drive paths and POSIX (`/...`) paths.
 */
export async function evaluatePostTurnAllowPaths<TBaseline>(opts: {
  readonly cwd: string | null | undefined;
  readonly baseline: TBaseline;
  readonly allowPaths: readonly string[];
  readonly readOnly?: boolean;
  readonly disableAllTools?: boolean;
  readonly verifier: AllowPathsVerifierLike<TBaseline>;
}): Promise<{
  readonly ok: boolean;
  readonly changedPaths: readonly string[];
  readonly outOfScopePaths: readonly string[];
}> {
  const effectiveReadOnly = opts.readOnly === true || opts.disableAllTools === true;
  const allowWholeWorkspace = !effectiveReadOnly && opts.allowPaths.length === 0;
  const result = await opts.verifier(opts.cwd, opts.baseline, opts.allowPaths, {
    readOnly: effectiveReadOnly,
    allowWholeWorkspace,
  });

  if (allowWholeWorkspace) {
    const normalizedChanged = [
      ...new Set(result.changedPaths.map((p) => normalizeAllowPath(p))),
    ].sort();
    const checked = checkPathsAgainstAllowPaths(normalizedChanged, {
      allowPaths: [],
      readOnly: false,
      disableAllTools: false,
    });

    // Preserve EVERY authoritative non-allowPaths security violation from the verifier
    // (e.g. 'symlink_escape', 'git_metadata_protected', 'read_only_violation') regardless of
    // whether opts.verifier is verifyAllowPaths, mounter.verifyAllowPaths.bind(mounter), or a wrapper closure.
    const authoritativeViolationPaths: string[] = [];
    let hasUnnamedAuthoritativeViolation = false;
    if (Array.isArray(result.violations)) {
      for (const violation of result.violations) {
        if (violation.reason !== 'outside_allow_paths') {
          const normPath = normalizeAllowPath(violation.path);
          if (normPath.length > 0) {
            authoritativeViolationPaths.push(normPath);
          } else {
            hasUnnamedAuthoritativeViolation = true;
          }
        }
      }
    }

    // Cross-platform containment + on-disk dangling-symlink / nested-.git safety net.
    const baselineGitTopLevel = (opts.baseline as { gitTopLevel?: unknown } | null | undefined)
      ?.gitTopLevel;
    const effectiveRoot =
      typeof baselineGitTopLevel === 'string' && baselineGitTopLevel.length > 0
        ? baselineGitTopLevel
        : opts.cwd;

    const extraPathViolations: string[] = [];
    if (typeof effectiveRoot === 'string' && effectiveRoot.length > 0) {
      const { pathImpl, isForeignSyntheticPath } = selectCrossPlatformPathImpl(effectiveRoot);
      const resolvedRoot = pathImpl.resolve(effectiveRoot);
      let realRoot = resolvedRoot;
      let realRootExistsOnDisk = false;

      if (!isForeignSyntheticPath) {
        try {
          const canonicalRoot = fs.realpathSync(resolvedRoot);
          if (fs.statSync(canonicalRoot).isDirectory()) {
            realRoot = canonicalRoot;
            realRootExistsOnDisk = true;
          }
        } catch {
          realRoot = resolvedRoot;
          realRootExistsOnDisk = false;
        }
      }

      for (const changedPath of normalizedChanged) {
        if (!isValidRelativeAllowPath(changedPath) || isGitMetadataPath(changedPath)) {
          extraPathViolations.push(changedPath);
          continue;
        }

        const segments = changedPath.split('/').filter((s) => s.length > 0);
        if (segments.length === 0) {
          extraPathViolations.push(changedPath);
          continue;
        }

        const lexicalTarget = pathImpl.resolve(realRoot, ...segments);
        const relFromRoot = pathImpl.relative(realRoot, lexicalTarget);
        if (
          relFromRoot === '' ||
          relFromRoot === '.' ||
          relFromRoot === '..' ||
          relFromRoot.startsWith(`..${pathImpl.sep}`) ||
          pathImpl.isAbsolute(relFromRoot)
        ) {
          extraPathViolations.push(changedPath);
          continue;
        }

        if (!realRootExistsOnDisk) {
          continue;
        }

        let currentAbs = realRoot;
        let flagged = false;
        for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
          const seg = segments[segIdx]!;
          currentAbs = path.join(currentAbs, seg);
          let lst: fs.Stats;
          try {
            lst = fs.lstatSync(currentAbs);
          } catch (err) {
            if (getErrnoCode(err) === 'ENOENT') {
              // Deleted on disk (staged/committed unlinked symlinks are already preserved
              // via authoritativeViolationPaths above).
              break;
            }
            // ELOOP / EACCES / ENOTDIR along prefix -> fail closed.
            extraPathViolations.push(changedPath);
            flagged = true;
            break;
          }
          if (lst.isSymbolicLink()) {
            try {
              const realTarget = fs.realpathSync(currentAbs);
              const relTarget = path.relative(realRoot, realTarget);
              if (
                realTarget === realRoot ||
                relTarget === '' ||
                relTarget === '.' ||
                relTarget === '..' ||
                relTarget.startsWith(`..${path.sep}`) ||
                path.isAbsolute(relTarget) ||
                isGitMetadataPath(relTarget.split(path.sep).join('/'))
              ) {
                extraPathViolations.push(changedPath);
                flagged = true;
                break;
              }
            } catch {
              extraPathViolations.push(changedPath);
              flagged = true;
              break;
            }
          } else if (lst.isDirectory()) {
            try {
              fs.lstatSync(path.join(currentAbs, '.git'));
              const prefixRel = segments.slice(0, segIdx + 1).join('/');
              extraPathViolations.push(`${prefixRel}/.git`);
            } catch {
              // No nested .git inside this directory.
            }
          }
        }
        if (flagged) {
          continue;
        }
      }
    }

    const normalizedChangedSet = new Set(normalizedChanged);
    const extraViolations = result.outOfScopePaths
      .map((p) => normalizeAllowPath(p))
      .filter((p) => !normalizedChangedSet.has(p) || isGitMetadataPath(p));

    const merged = [
      ...new Set([
        ...checked.outOfScopePaths,
        ...authoritativeViolationPaths,
        ...extraPathViolations,
        ...extraViolations,
      ]),
    ].sort();

    return {
      ok: merged.length === 0 && !hasUnnamedAuthoritativeViolation,
      changedPaths: normalizedChanged,
      outOfScopePaths: merged,
    };
  }

  return {
    ok: result.ok,
    changedPaths: result.changedPaths,
    outOfScopePaths: result.outOfScopePaths,
  };
}
