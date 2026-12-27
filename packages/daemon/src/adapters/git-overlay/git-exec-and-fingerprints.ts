import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getErrnoCode } from '../../config/index.js';
import { isGitMetadataSegmentFast } from '../../domain/allow-paths/path-policy.js';
import {
  BULK_UNTRACKED_STAT_FINGERPRINT_THRESHOLD,
  DEFAULT_MAX_SNAPSHOT_DEPTH,
  DEFAULT_MAX_SNAPSHOT_FILES,
  detectBlockingSpecialEntry,
  DIRECTORY_SNAPSHOT_IGNORED_DIRS,
  FILE_HASH_CHUNK_BYTES,
  GIT_ENV_VARS_TO_UNSET,
  GIT_EXEC_TIMEOUT_MS,
  GIT_MAX_BUFFER_BYTES,
  LARGE_FILE_STAT_FINGERPRINT_BYTES,
  safeReadlink,
  WORKSPACE_DEFERRED_BULKY_DIRS,
  WORKSPACE_GIT_CONTROL_FILES,
} from './git-fs-primitives.js';
import {
  type GitStatusEntryFingerprint,
  SandboxError,
  type WorktreeEntryFingerprint,
} from './types.js';

const execFileAsync = promisify(execFile);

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

export async function execGitRaw(cwd: string, args: readonly string[]): Promise<ExecGitResult> {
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

export async function execGitRawWithStdin(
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
export async function collectGitIgnoredTopLevelDirs(gitTopLevel: string): Promise<ReadonlySet<string>> {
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

export async function execGitOrThrow(cwd: string, args: readonly string[]): Promise<string> {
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

export function hashRegularFileNoFollow(filePath: string): {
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

export function fingerprintWorktreePath(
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

export function worktreeFingerprintsEqual(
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

export function parseGitStatusPorcelainZ(stdout: string): ParsedStatusRecord[] {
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

export async function queryGitStagedIndexFingerprints(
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

function recordDotGitSecurityEntriesInSnapshot(
  dotGitAbs: string,
  dotGitRel: string,
  entries: Map<string, WorktreeEntryFingerprint>,
): void {
  const recordSingle = (subRel: string): void => {
    try {
      const fp = fingerprintWorktreePath(path.join(dotGitAbs, subRel));
      if (fp.kind !== 'missing') {
        entries.set(`${dotGitRel}/${subRel}`, fp);
      }
    } catch {
      // Unreadable or non-directory intermediate path.
    }
  };

  for (const controlFile of ['config', 'config.worktree', 'commondir', 'gitdir']) {
    recordSingle(controlFile);
  }

  const guardDirAndFiles = (subDir: string, files: readonly string[]): void => {
    const dirAbs = path.join(dotGitAbs, subDir);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dirAbs);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) {
      entries.set(`${dotGitRel}/${subDir}`, { kind: 'symlink', target: safeReadlink(dirAbs) });
      return;
    }
    if (!stat.isDirectory()) {
      recordSingle(subDir);
      return;
    }
    for (const file of files) {
      recordSingle(`${subDir}/${file}`);
    }
  };

  guardDirAndFiles('objects/info', ['alternates']);
  guardDirAndFiles('info', ['exclude', 'attributes', 'grafts', 'sparse-checkout']);

  const hooksDir = path.join(dotGitAbs, 'hooks');
  let hooksStat: fs.Stats;
  try {
    hooksStat = fs.lstatSync(hooksDir);
  } catch {
    return;
  }
  if (hooksStat.isSymbolicLink()) {
    entries.set(`${dotGitRel}/hooks`, { kind: 'symlink', target: safeReadlink(hooksDir) });
    return;
  }
  if (!hooksStat.isDirectory()) {
    recordSingle('hooks');
    return;
  }

  let scanned = 0;
  const walkHooks = (currentDir: string, relBase: string, depth: number): void => {
    if (depth > 4 || scanned >= 500) {
      return;
    }
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirents) {
      scanned += 1;
      if (scanned > 500) {
        return;
      }
      const abs = path.join(currentDir, entry.name);
      const rel = `${relBase}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        entries.set(`${dotGitRel}/${rel}`, { kind: 'symlink', target: safeReadlink(abs) });
      } else if (entry.isDirectory()) {
        walkHooks(abs, rel, depth + 1);
      } else {
        recordSingle(rel);
      }
    }
  };
  walkHooks(hooksDir, 'hooks', 0);
}

export function captureDirectorySnapshot(
  realCwd: string,
  maxFiles: number,
  maxDepth: number,
  opts?: { readonly tolerateLimitExceeded?: boolean },
): Map<string, WorktreeEntryFingerprint> {
  const entries = new Map<string, WorktreeEntryFingerprint>();
  const tolerateLimit = opts?.tolerateLimitExceeded === true;
  let fileCount = 0;

  const queue: Array<{ readonly dir: string; readonly relPrefix: string; readonly depth: number }> = [
    { dir: realCwd, relPrefix: '', depth: 0 },
  ];

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    if (current.depth > maxDepth) {
      if (tolerateLimit) {
        continue;
      }
      throw new SandboxError(
        'SNAPSHOT_LIMIT_EXCEEDED',
        `Directory snapshot exceeded maximum depth (${maxDepth}) in ${realCwd}.`,
        { targetPath: current.dir },
      );
    }

    const dirents = fs.readdirSync(current.dir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (
        !dirent.isSymbolicLink() &&
        dirent.isDirectory() &&
        DIRECTORY_SNAPSHOT_IGNORED_DIRS.has(dirent.name)
      ) {
        continue;
      }

      fileCount += 1;
      if (fileCount > maxFiles) {
        if (tolerateLimit) {
          return entries;
        }
        throw new SandboxError(
          'SNAPSHOT_LIMIT_EXCEEDED',
          `Directory snapshot exceeded maximum entry limit (${maxFiles}) in ${realCwd}.`,
          { targetPath: realCwd },
        );
      }

      const abs = path.join(current.dir, dirent.name);
      const rel = current.relPrefix.length === 0 ? dirent.name : `${current.relPrefix}/${dirent.name}`;

      if (dirent.isSymbolicLink()) {
        entries.set(rel, { kind: 'symlink', target: fs.readlinkSync(abs) });
        continue;
      }

      if (dirent.isDirectory()) {
        if (isGitMetadataSegmentFast(dirent.name)) {
          // Record `.git` presence, HEAD hash, and high-risk control/hook/alternates entries
          // without recursing into objects/, worktrees/, logs/, refs/remotes/, or FETCH_HEAD.
          const headHash = hashRegularFileNoFollow(path.join(abs, 'HEAD'));
          entries.set(rel, { kind: 'dir', nestedGitHead: headHash ? headHash.sha256 : null });
          recordDotGitSecurityEntriesInSnapshot(abs, rel, entries);
          continue;
        }
        queue.push({ dir: abs, relPrefix: rel, depth: current.depth + 1 });
        continue;
      }

      entries.set(
        rel,
        fingerprintWorktreePath(
          abs,
          fileCount > BULK_UNTRACKED_STAT_FINGERPRINT_THRESHOLD ? { statOnly: true } : undefined,
        ),
      );
    }
  }

  return entries;
}

export function parseGitDiffNameStatusZ(stdout: string): string[] {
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

export function gitEntryFingerprintsEqual(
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
