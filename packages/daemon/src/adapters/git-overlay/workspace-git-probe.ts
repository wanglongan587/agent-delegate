import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getUtf8ByteLength,
  MAX_MEMORY_MARKDOWN_BYTES,
  RepoRelativeAllowPathSchema,
  type Workspace,
} from '@agent-delegate/contracts';
import {
  assertPathContained,
  buildScrubbedEnv,
  ensurePrivateDirectory,
  getErrnoCode,
} from '../../config/index.js';
import { redactSecrets } from '../../domain/security/log-redaction.js';
import { writeStderrLine } from '../../ports/runtime.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { WorkspaceGitProbePort, WorktreeStatePathsPort } from '../../ports/worktree.js';

const REPO_DOC_FILE_MODE = 0o644;
const REPO_DOC_DIR_MODE = 0o755;
const WORKTREE_INCLUDE_MAX_BYTES = 64 * 1024;
const AUTO_DISCOVERED_REPO_DOCS = ['AGENTS.md', 'CLAUDE.md'] as const;
const WORKTREE_INCLUDE_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f-\x9f]/;
const LIVE_GIT_PROBE_TIMEOUT_MS = 1500;

function ensureWorkspaceMemoryDirectoryHierarchy(statePaths: WorktreeStatePathsPort): void {
  const stateParent = path.dirname(statePaths.stateDir);
  if (stateParent !== statePaths.stateDir) {
    fs.mkdirSync(stateParent, { recursive: true });
  }
  ensurePrivateDirectory(statePaths.stateDir);
  ensurePrivateDirectory(statePaths.memoriesDir);
  ensurePrivateDirectory(statePaths.workspaceMemoriesDir);
}

function isSameOrContainedDir(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (resolvedParent === resolvedCandidate) {
    return true;
  }
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return (
    rel !== '' &&
    rel !== '.' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function formatRedactedPathLabel(targetPath: string): string {
  const trimmed = targetPath.trim().replace(/[\\/]+$/, '');
  if (trimmed.length === 0) {
    return '<redacted>';
  }
  const segments = trimmed.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const base = segments.length > 0 ? segments[segments.length - 1]! : '';
  if (base.length === 0 || /^[A-Za-z]:$/.test(base)) {
    return '<redacted>';
  }
  return base;
}

function createRedactedRepoPathError(
  code: 'INVALID_REPO' | 'NOT_A_GIT_REPO',
  reason: string,
  targetPath: string,
  clientMessage: string,
  cause?: unknown,
): DaemonServiceError {
  const correlationId = randomUUID().replace(/-/g, '').slice(0, 12);
  const targetLabel = formatRedactedPathLabel(targetPath);
  writeStderrLine(
    process.stderr,
    redactSecrets(
      `agent-delegate-daemon diagnostic: correlationId=${correlationId} code=${code} reason=${reason} target=${targetLabel}`,
    ),
  );
  return new DaemonServiceError(400, code, clientMessage, {
    details: {
      correlationId,
      reason,
      target: targetLabel,
    },
    ...(cause !== undefined ? { cause } : {}),
  });
}

function validateAndCanonicalizeDirectory(rawDirPath: string): string {
  if (rawDirPath.includes('\0') || rawDirPath.trim().length === 0) {
    throw new DaemonServiceError(
      400,
      'INVALID_REPO',
      'Repository path must not be empty or contain NUL bytes.',
    );
  }

  const resolved = path.resolve(rawDirPath);
  const resolvedLabel = formatRedactedPathLabel(resolved);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    throw createRedactedRepoPathError(
      'INVALID_REPO',
      'NOT_ACCESSIBLE',
      resolved,
      `Repository path "${resolvedLabel}" does not exist or cannot be accessed.`,
      err,
    );
  }

  let realDirPath: string;
  try {
    realDirPath = fs.realpathSync(resolved);
  } catch (err) {
    throw createRedactedRepoPathError(
      'INVALID_REPO',
      'BROKEN_SYMLINK_OR_INACCESSIBLE',
      resolved,
      `Repository path "${resolvedLabel}" cannot be resolved (broken symlink or inaccessible).`,
      err,
    );
  }

  const realLabel = formatRedactedPathLabel(realDirPath);
  let targetStat: fs.Stats;
  try {
    targetStat = lst.isSymbolicLink() ? fs.statSync(realDirPath) : lst;
  } catch (err) {
    throw createRedactedRepoPathError(
      'INVALID_REPO',
      'INSPECT_FAILED',
      realDirPath,
      `Repository path "${realLabel}" cannot be inspected.`,
      err,
    );
  }

  if (!targetStat.isDirectory()) {
    throw createRedactedRepoPathError(
      'INVALID_REPO',
      'NOT_A_DIRECTORY',
      realDirPath,
      `Repository path "${realLabel}" is not a directory.`,
    );
  }

  return realDirPath;
}

function isInsideGitWorkTree(realDirPath: string): boolean {
  try {
    const out = execFileSync('git', ['-C', realDirPath, 'rev-parse', '--is-inside-work-tree'], {
      env: buildScrubbedEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return out === 'true';
  } catch {
    return false;
  }
}

function validateAndCanonicalizeGitRepo(rawRepoPath: string): string {
  const realRepoPath = validateAndCanonicalizeDirectory(rawRepoPath);
  if (!isInsideGitWorkTree(realRepoPath)) {
    const label = formatRedactedPathLabel(realRepoPath);
    throw createRedactedRepoPathError(
      'NOT_A_GIT_REPO',
      'NOT_A_GIT_WORK_TREE',
      realRepoPath,
      `Directory "${label}" is not inside a Git work tree.`,
    );
  }
  return realRepoPath;
}

function validateWorktreeIncludeEntry(entry: string, sourceLabel: string): string {
  const trimmed = entry.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes('\0') ||
    WORKTREE_INCLUDE_CONTROL_CHAR_REGEX.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.split(/[\\/]/).includes('..')
  ) {
    throw new DaemonServiceError(
      400,
      'INVALID_PATH',
      `Invalid ${sourceLabel} entry: ${JSON.stringify(entry)}`,
    );
  }
  return trimmed;
}

function parseWorktreeIncludeFile(realRepoRoot: string): string[] {
  const includePath = path.join(realRepoRoot, '.worktreeinclude');
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(includePath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return [];
    }
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > WORKTREE_INCLUDE_MAX_BYTES) {
    return [];
  }

  const raw = fs.readFileSync(includePath, 'utf8').replace(/\r\n/g, '\n');
  const entries: string[] = [];
  for (const rawLine of raw.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    entries.push(validateWorktreeIncludeEntry(trimmed, '.worktreeinclude'));
  }
  return entries;
}

function scanRootDocs(realDirPath: string): string[] {
  const docs: string[] = [];
  for (const docName of AUTO_DISCOVERED_REPO_DOCS) {
    const docPath = path.join(realDirPath, docName);
    try {
      const lst = fs.lstatSync(docPath);
      if (!lst.isSymbolicLink() && lst.isFile()) {
        docs.push(docName);
      }
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') {
        throw err;
      }
    }
  }
  return docs;
}

function mergeUniqueStrings(...lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

interface LiveGitHeadProbe {
  readonly gitHeadState: 'branch' | 'detached' | 'unborn' | 'not_git' | 'error';
  readonly currentBranch: string | null;
  readonly gitHeadSha: string | null;
}

function probeLiveGitHead(repoPath: string): LiveGitHeadProbe {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(repoPath);
  } catch {
    return { gitHeadState: 'error', currentBranch: null, gitHeadSha: null };
  }
  if (!stat.isDirectory()) {
    return { gitHeadState: 'error', currentBranch: null, gitHeadSha: null };
  }

  try {
    const inside = execFileSync('git', ['-C', repoPath, 'rev-parse', '--is-inside-work-tree'], {
      env: buildScrubbedEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: LIVE_GIT_PROBE_TIMEOUT_MS,
    }).trim();
    if (inside !== 'true') {
      return { gitHeadState: 'not_git', currentBranch: null, gitHeadSha: null };
    }
  } catch (err) {
    const stderr =
      typeof err === 'object' && err !== null && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '')
        : '';
    if (/not a git repository/i.test(stderr)) {
      return { gitHeadState: 'not_git', currentBranch: null, gitHeadSha: null };
    }
    return { gitHeadState: 'error', currentBranch: null, gitHeadSha: null };
  }

  let headSha: string | null = null;
  let hasCommit = false;
  try {
    const sha = execFileSync('git', ['-C', repoPath, 'rev-parse', '--short', 'HEAD'], {
      env: buildScrubbedEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: LIVE_GIT_PROBE_TIMEOUT_MS,
    }).trim();
    if (sha.length > 0) {
      headSha = sha;
      hasCommit = true;
    }
  } catch {
    // May be unborn branch with zero commits.
  }

  try {
    const branch = execFileSync(
      'git',
      ['-C', repoPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
      {
        env: buildScrubbedEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: LIVE_GIT_PROBE_TIMEOUT_MS,
      },
    ).trim();
    if (branch.length > 0) {
      return {
        gitHeadState: 'branch',
        currentBranch: branch,
        gitHeadSha: headSha,
      };
    }
  } catch {
    // Detached HEAD when symbolic-ref exits non-zero.
  }

  if (hasCommit && headSha !== null) {
    return {
      gitHeadState: 'detached',
      currentBranch: null,
      gitHeadSha: headSha,
    };
  }

  try {
    execFileSync('git', ['-C', repoPath, 'rev-parse', '--verify', 'HEAD'], {
      env: buildScrubbedEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: LIVE_GIT_PROBE_TIMEOUT_MS,
    });
    return { gitHeadState: 'error', currentBranch: null, gitHeadSha: null };
  } catch (err) {
    const stderr =
      typeof err === 'object' && err !== null && 'stderr' in err
        ? String((err as { stderr?: unknown }).stderr ?? '')
        : '';
    if (/needed a single revision|unknown revision|ambiguous argument 'HEAD'/i.test(stderr)) {
      return { gitHeadState: 'unborn', currentBranch: null, gitHeadSha: null };
    }
    return { gitHeadState: 'error', currentBranch: null, gitHeadSha: null };
  }
}

function enrichWorkspaceWithLiveHead(ws: Workspace): Workspace {
  if (ws.kind !== 'git' || ws.repoPath === null) {
    return {
      ...ws,
      gitHeadState: 'not_git',
      currentBranch: null,
      gitHeadSha: null,
    };
  }
  const head = probeLiveGitHead(ws.repoPath);
  return {
    ...ws,
    gitHeadState: head.gitHeadState,
    currentBranch: head.currentBranch,
    gitHeadSha: head.gitHeadSha,
  };
}

function detectGitDefaultBranch(realRepoPath: string): string {
  try {
    const branch = execFileSync('git', ['-C', realRepoPath, 'symbolic-ref', '--short', 'HEAD'], {
      env: buildScrubbedEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (branch.length > 0) {
      return branch;
    }
  } catch {
    // Unborn or detached HEAD: fall back to 'main'.
  }
  return 'main';
}

function resolveContainedRepoDocPath(
  realRepoRoot: string,
  repoDocPath: string,
  mode: 'read' | 'write',
): string {
  const validRelPath = RepoRelativeAllowPathSchema.parse(repoDocPath);
  const segments = validRelPath.split('/');
  let current = realRepoRoot;

  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i]!;
    current = path.join(current, segment);
    try {
      assertPathContained(realRepoRoot, current);
    } catch (err) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        `Repository document path escapes repository root: ${validRelPath}`,
        { cause: err },
      );
    }

    let lst: fs.Stats | null = null;
    try {
      lst = fs.lstatSync(current);
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') {
        throw err;
      }
    }

    if (lst === null) {
      if (mode === 'read') {
        throw new DaemonServiceError(
          404,
          'REPO_DOC_NOT_FOUND',
          `Repository document not found: ${validRelPath}`,
        );
      }
      fs.mkdirSync(current, { mode: REPO_DOC_DIR_MODE });
      lst = fs.lstatSync(current);
    }

    if (lst.isSymbolicLink()) {
      throw new DaemonServiceError(
        400,
        'SYMLINK_REJECTED',
        `Refusing symlink directory along repository document path: ${validRelPath}`,
      );
    }
    if (!lst.isDirectory()) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        `Expected directory along repository document path: ${validRelPath}`,
      );
    }
  }

  const targetPath = path.join(current, segments[segments.length - 1]!);
  try {
    assertPathContained(realRepoRoot, targetPath);
  } catch (err) {
    throw new DaemonServiceError(
      400,
      'INVALID_PATH',
      `Repository document path escapes repository root: ${validRelPath}`,
      { cause: err },
    );
  }

  const realParentDir = fs.realpathSync(path.dirname(targetPath));
  if (!isSameOrContainedDir(realRepoRoot, realParentDir)) {
    throw new DaemonServiceError(
      400,
      'INVALID_PATH',
      `Repository document parent escapes repository root: ${validRelPath}`,
    );
  }

  let targetStat: fs.Stats | null = null;
  try {
    targetStat = fs.lstatSync(targetPath);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }

  if (targetStat !== null) {
    if (targetStat.isSymbolicLink()) {
      throw new DaemonServiceError(
        400,
        'SYMLINK_REJECTED',
        `Refusing symlink at repository document path: ${validRelPath}`,
      );
    }
    if (!targetStat.isFile()) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        `Repository document path is not a regular file: ${validRelPath}`,
      );
    }
  }

  return targetPath;
}

function extractOversizedMemoryError(rawInput: unknown): DaemonServiceError | null {
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
    return null;
  }
  const content = (rawInput as Record<string, unknown>)['contentMarkdown'];
  if (typeof content !== 'string') {
    return null;
  }
  const byteLength = getUtf8ByteLength(content);
  if (byteLength > MAX_MEMORY_MARKDOWN_BYTES) {
    return new DaemonServiceError(
      400,
      'MEMORY_TOO_LARGE',
      `Markdown content exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
      { details: { maxBytes: MAX_MEMORY_MARKDOWN_BYTES, actualBytes: byteLength } },
    );
  }
  return null;
}

export const workspaceGitProbeAdapter: WorkspaceGitProbePort = {
  repoDocFileMode: REPO_DOC_FILE_MODE,
  ensureWorkspaceMemoryDirectoryHierarchy,
  isSameOrContainedDir,
  formatRedactedPathLabel,
  createRedactedRepoPathError,
  validateAndCanonicalizeDirectory,
  isInsideGitWorkTree,
  validateAndCanonicalizeGitRepo,
  validateWorktreeIncludeEntry,
  parseWorktreeIncludeFile,
  scanRootDocs,
  mergeUniqueStrings,
  enrichWorkspaceWithLiveHead,
  detectGitDefaultBranch,
  resolveContainedRepoDocPath,
  extractOversizedMemoryError,
};
