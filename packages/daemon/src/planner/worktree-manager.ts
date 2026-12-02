import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  type DiffFileStat,
  type DiffFileStatus,
  EntityIdSchema,
  type MergeStrategy,
  normalizeAllowPath,
  type WorktreeBaselineMode,
} from '@agent-delegate/shared';
import {
  assertPathContained,
  getErrnoCode,
  resolveIntegrationWorktreeDir,
  resolveSubtaskWorktreeDir,
  type StatePaths,
} from '../config/index.js';
import {
  isGitMetadataPath,
  isPathAllowedByAllowPaths,
  normalizeAndValidateAllowPaths,
} from '../sandbox/allow-paths-verifier.js';

const execFileAsync = promisify(execFile);

const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const DEFAULT_HOOK_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_DIFF_BYTES = 512 * 1024;
const MAX_CAPTURE_OUTPUT_BYTES = 64 * 1024;
const OUTPUT_TAIL_CHARS = 8192;

const GIT_OVERRIDE_ENV_KEYS = new Set<string>([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
]);

const SENSITIVE_TOKEN_ENV_KEYS = new Set<string>([
  'DAEMON_TOKEN',
  'SESSION_MCP_TOKEN',
]);

const FALLBACK_GIT_IDENTITY_ARGS = [
  '-c',
  'user.name=agent-delegate',
  '-c',
  'user.email=agent-delegate@local',
] as const;

export type WorktreeManagerErrorCode =
  | 'NOT_GIT_BOUND'
  | 'INVALID_TARGET_BRANCH'
  | 'DIRTY_WORKING_TREE'
  | 'MERGE_CONFLICT'
  | 'WORKTREE_INIT_HOOK_FAILED'
  | 'VERIFY_COMMAND_FAILED'
  | 'PR_CREATION_FAILED'
  | 'INVALID_PATH'
  | 'GIT_COMMAND_FAILED';

export class WorktreeManagerError extends Error {
  readonly statusCode: number;
  readonly code: WorktreeManagerErrorCode;
  readonly details?: unknown;

  constructor(
    statusCode: number,
    code: WorktreeManagerErrorCode,
    message: string,
    details?: unknown,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'WorktreeManagerError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface RepoStateInspection {
  readonly gitTopLevel: string;
  readonly gitDir: string;
  readonly targetBranch: string;
  readonly baseCommit: string;
  readonly changedFiles: readonly string[];
}

export interface CreateIntegrationWorktreeInput {
  readonly planId: string;
  readonly repoPath: string;
  readonly targetBranch?: string;
  readonly baselineMode?: WorktreeBaselineMode;
  readonly worktreeInitHook?: string | null;
}

export interface CreateIntegrationWorktreeResult {
  readonly planId: string;
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly baseCommit: string;
  readonly baselineMode: WorktreeBaselineMode;
  readonly dirtySnapshotCommit: string | null;
  readonly integrationBranch: string;
  readonly integrationWorktreePath: string;
  readonly createdAt: string;
}

export interface CreateSubtaskWorktreeInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath: string;
  readonly integrationBranch: string;
  readonly worktreeInitHook?: string | null;
}

export interface CreateSubtaskWorktreeResult {
  readonly planId: string;
  readonly subtaskId: string;
  readonly integrationBranch: string;
  readonly baseCommit: string;
  readonly subtaskBranch: string;
  readonly subtaskWorktreePath: string;
  readonly createdAt: string;
}

export interface ResetSubtaskWorktreeInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath: string;
  readonly integrationBranch: string;
  readonly worktreeInitHook?: string | null;
}

export interface VerifySubtaskAllowPathsInput {
  readonly subtaskWorktreePath: string;
  readonly baseCommit: string;
  readonly allowPaths: readonly string[];
  readonly integrationBranch?: string;
  readonly planId?: string;
  readonly subtaskId?: string;
}

export interface VerifySubtaskAllowPathsResult {
  readonly ok: boolean;
  readonly outOfScopePaths: readonly string[];
  readonly changedPaths: readonly string[];
  readonly effectiveBaseCommit: string;
}

export interface AcceptAndMergeSubtaskInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath: string;
  readonly integrationBranch: string;
  readonly subtaskWorktreePath: string;
  readonly subtaskBranch: string;
  readonly baseCommit: string;
  readonly allowPaths: readonly string[];
  readonly commitMessage?: string;
  readonly verifyFirstCommand?: string | null;
  readonly cleanupSubtaskWorktree?: boolean;
}

export type AcceptAndMergeSubtaskResult =
  | {
      readonly outcome: 'merged';
      readonly mergedCommit: string;
      readonly worktreeCleaned: boolean;
    }
  | {
      readonly outcome: 'allow_paths_violation';
      readonly outOfScopePaths: readonly string[];
    }
  | {
      readonly outcome: 'merge_conflict';
      readonly conflictFiles: readonly string[];
      readonly conflictDetails: string;
    };

export interface GetPlanDiffInput {
  readonly repoPath: string;
  readonly integrationWorktreePath?: string | null;
  readonly baseRef: string;
  readonly dirtySnapshotCommit?: string | null;
  readonly integrationBranch: string;
  readonly statOnly?: boolean;
}

export interface PlanDiffResult {
  readonly baseRef: string;
  readonly headRef: string;
  readonly dirtySnapshotCommit: string | null;
  readonly files: readonly DiffFileStat[];
  readonly unifiedDiff: string | null;
  readonly truncated: boolean;
}

export interface SyncSubtaskWorktreeWithIntegrationInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath: string;
  readonly integrationBranch: string;
  readonly subtaskWorktreePath: string;
  readonly subtaskBranch: string;
  readonly allowPaths: readonly string[];
}

export interface SyncSubtaskWorktreeWithIntegrationResult {
  readonly outcome: 'merged_clean' | 'conflict_marked' | 'out_of_scope_conflict';
  readonly newBaseCommit: string;
  readonly conflictFiles: readonly string[];
  readonly conflictDetails: string;
}

export interface GetSubtaskDiffInput {
  readonly repoPath?: string;
  readonly subtaskId?: string;
  readonly integrationWorktreePath?: string | null;
  readonly subtaskWorktreePath: string;
  readonly subtaskBranch: string;
  readonly baseCommit: string;
  readonly mergedCommit?: string | null;
  readonly integrationBranch?: string;
  readonly statOnly?: boolean;
}

export interface SubtaskDiffResult {
  readonly baseRef: string;
  readonly headRef: string;
  readonly files: readonly DiffFileStat[];
  readonly unifiedDiff: string | null;
  readonly truncated: boolean;
}

export interface MergeIntegrationToTargetInput {
  readonly planId: string;
  readonly repoPath: string;
  readonly targetBranch: string;
  readonly integrationBranch: string;
  readonly integrationWorktreePath: string;
  readonly dirtySnapshotCommit?: string | null;
  readonly strategy?: MergeStrategy;
  readonly commitMessage?: string;
  readonly cleanupWorktrees?: boolean;
}

export interface MergeIntegrationToTargetResult {
  readonly mergedCommit: string;
  readonly targetBranch: string;
  readonly cleanedWorktreePaths: readonly string[];
}

export interface PrCommandInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface PrCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type PrCommandRunner = (invocation: PrCommandInvocation) => Promise<PrCommandResult>;

export interface CreatePullRequestInput {
  readonly planId: string;
  readonly repoPath: string;
  readonly integrationBranch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly remote?: string;
  readonly draft?: boolean;
  readonly cleanupWorktrees?: boolean;
  readonly commandRunner?: PrCommandRunner;
}

export interface CreatePullRequestResult {
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly remote: string;
  readonly prUrl: string | null;
  readonly prNumber: number | null;
  readonly commandRan: string;
  readonly cleanedWorktreePaths: readonly string[];
}

export interface CleanupSubtaskWorktreeInput {
  readonly planId: string;
  readonly subtaskId: string;
  readonly repoPath: string;
  readonly subtaskWorktreePath: string;
  readonly subtaskBranch: string;
}

export interface CleanupPlanWorktreesInput {
  readonly planId: string;
  readonly repoPath: string;
  readonly integrationWorktreePath?: string | null;
  readonly integrationBranch?: string | null;
  readonly subtaskWorktrees?: ReadonlyArray<{
    readonly subtaskWorktreePath: string;
    readonly subtaskBranch: string;
  }>;
}

export interface CleanupWorktreesResult {
  readonly cleanedWorktreePaths: readonly string[];
}

export interface WorktreeManagerOptions {
  readonly statePaths: StatePaths;
  readonly now?: () => string;
  readonly hookTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly maxDiffBytes?: number;
  readonly prCommandRunner?: PrCommandRunner;
}

interface ExecResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errnoCode?: string;
}

interface ParsedStatusRecord {
  readonly path: string;
  readonly origPath?: string;
  readonly xy: string;
  readonly rawPath: string;
}

interface GitWorktreeEntry {
  readonly worktreePath: string;
  readonly branchRef: string | null;
}

function buildScrubbedEnv(
  explicitOverrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') {
      continue;
    }
    if (key.length === 0 || key.includes('=') || key.includes('\0') || value.includes('\0')) {
      continue;
    }
    const upperKey = key.toUpperCase();
    if (upperKey.startsWith('AGENT_DELEGATE_')) {
      continue;
    }
    if (SENSITIVE_TOKEN_ENV_KEYS.has(upperKey)) {
      continue;
    }
    if (GIT_OVERRIDE_ENV_KEYS.has(upperKey)) {
      continue;
    }
    cleanEnv[key] = value;
  }

  cleanEnv['GIT_TERMINAL_PROMPT'] = '0';

  if (explicitOverrides !== undefined) {
    for (const [key, value] of Object.entries(explicitOverrides)) {
      if (value === undefined) {
        delete cleanEnv[key];
      } else if (!key.includes('=') && !key.includes('\0') && !value.includes('\0')) {
        cleanEnv[key] = value;
      }
    }
  }

  return cleanEnv;
}

function validateSafeEntityId(rawId: string, label: string): string {
  const parsed = EntityIdSchema.safeParse(rawId);
  if (!parsed.success) {
    throw new WorktreeManagerError(
      400,
      'INVALID_PATH',
      `Invalid ${label}: ${parsed.error.issues[0]?.message ?? 'validation failed.'}`,
      { label, value: rawId },
    );
  }
  return parsed.data;
}

function validateGitRefComponent(value: string, label: string, code: WorktreeManagerErrorCode): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim().length === 0 ||
    value.includes('\0') ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('@{') ||
    value.includes('//') ||
    /[\x00-\x20\x7f~^:?*[\\]/.test(value)
  ) {
    throw new WorktreeManagerError(
      400,
      code,
      `Invalid Git ${label}: "${String(value)}".`,
      { label, value },
    );
  }
  return value;
}

function validateGitBranchName(branchName: string, label: string, code: WorktreeManagerErrorCode): string {
  validateGitRefComponent(branchName, label, code);
  const segments = branchName.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg.startsWith('.') || seg.endsWith('.lock')) {
      throw new WorktreeManagerError(
        400,
        code,
        `Invalid Git ${label}: "${branchName}".`,
        { label, value: branchName },
      );
    }
  }
  return branchName;
}

function assertExistingDirectory(rawPath: string, code: WorktreeManagerErrorCode, label: string): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    throw new WorktreeManagerError(400, code, `${label} must be a non-empty valid path.`);
  }
  const resolved = path.resolve(rawPath);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch (err) {
    throw new WorktreeManagerError(
      400,
      code,
      `${label} does not exist or cannot be accessed: ${resolved}`,
      { path: resolved },
      { cause: err },
    );
  }
  if (!st.isDirectory()) {
    throw new WorktreeManagerError(400, code, `${label} is not a directory: ${resolved}`, {
      path: resolved,
    });
  }
  return resolved;
}

function parsePorcelainStatusZ(stdout: string): ParsedStatusRecord[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const records: ParsedStatusRecord[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) {
      if (i === tokens.length - 1) {
        break;
      }
      throw new WorktreeManagerError(
        500,
        'GIT_COMMAND_FAILED',
        'Unexpected empty NUL token in git status --porcelain=v1 -z output.',
      );
    }
    if (token.length < 4 || token[2] !== ' ') {
      throw new WorktreeManagerError(
        500,
        'GIT_COMMAND_FAILED',
        `Malformed git status --porcelain=v1 -z token: ${JSON.stringify(token.slice(0, 32))}`,
      );
    }

    const x = token[0] ?? ' ';
    const y = token[1] ?? ' ';
    const xy = `${x}${y}`;
    const rawPath = token.slice(3);
    const normalizedPath = normalizeAllowPath(rawPath);

    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origRaw = tokens[i + 1];
      if (origRaw === undefined || origRaw.length === 0) {
        throw new WorktreeManagerError(
          500,
          'GIT_COMMAND_FAILED',
          `Missing original path token after rename/copy entry "${rawPath}".`,
        );
      }
      i += 1;
      records.push({
        path: normalizedPath,
        origPath: normalizeAllowPath(origRaw),
        xy,
        rawPath,
      });
    } else {
      records.push({ path: normalizedPath, xy, rawPath });
    }
  }

  return records;
}

function parseNullDelimitedStrings(stdout: string): string[] {
  if (stdout.length === 0) {
    return [];
  }
  return stdout.split('\0').filter((s) => s.length > 0);
}

function mapGitDiffStatusCode(code: string): DiffFileStatus {
  const letter = code[0];
  switch (letter) {
    case 'A':
      return 'added';
    case 'M':
    case 'T':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    default:
      return 'unknown';
  }
}

interface ParsedNameStatusEntry {
  readonly path: string;
  readonly previousPath: string | null;
  readonly status: DiffFileStatus;
}

function parseDiffNameStatusZ(stdout: string): ParsedNameStatusEntry[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const entries: ParsedNameStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const codeToken = tokens[i];
    if (codeToken === undefined || codeToken.length === 0) {
      continue;
    }
    const status = mapGitDiffStatusCode(codeToken);
    if (codeToken.startsWith('R') || codeToken.startsWith('C')) {
      const oldPath = tokens[i + 1] ?? '';
      const newPath = tokens[i + 2] ?? '';
      i += 2;
      if (newPath.length > 0) {
        entries.push({
          path: normalizeAllowPath(newPath),
          previousPath: oldPath.length > 0 ? normalizeAllowPath(oldPath) : null,
          status,
        });
      }
    } else {
      const filePath = tokens[i + 1] ?? '';
      i += 1;
      if (filePath.length > 0) {
        entries.push({
          path: normalizeAllowPath(filePath),
          previousPath: null,
          status,
        });
      }
    }
  }
  return entries;
}

function parseDiffNumstatZ(stdout: string): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  if (stdout.length === 0) {
    return stats;
  }
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) {
      continue;
    }
    const firstTab = token.indexOf('\t');
    const secondTab = firstTab >= 0 ? token.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) {
      continue;
    }
    const addRaw = token.slice(0, firstTab);
    const delRaw = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    const additions = addRaw === '-' ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = delRaw === '-' ? 0 : Number.parseInt(delRaw, 10) || 0;

    if (rest.length === 0) {
      // Rename/copy format in `--numstat -z`: `<add>\t<del>\t\0<oldPath>\0<newPath>\0`
      const newPath = tokens[i + 2] ?? '';
      i += 2;
      if (newPath.length > 0) {
        stats.set(normalizeAllowPath(newPath), { additions, deletions });
      }
    } else {
      stats.set(normalizeAllowPath(rest), { additions, deletions });
    }
  }
  return stats;
}

function parseWorktreeListPorcelain(stdout: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  const blocks = stdout.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length === 0) {
      continue;
    }
    let worktreePath: string | null = null;
    let branchRef: string | null = null;
    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('branch ')) {
        branchRef = line.slice('branch '.length).trim();
      }
    }
    if (worktreePath !== null && worktreePath.length > 0) {
      entries.push({ worktreePath, branchRef });
    }
  }
  return entries;
}

function truncateUtf8ToMaxBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  // Walk back past any UTF-8 continuation bytes (10xxxxxx) so we never split a codepoint.
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  // If `end` now points to a multi-byte lead byte whose sequence extends past `maxBytes`, step back before it.
  if (end > 0 && (buf[end]! & 0b1100_0000) === 0b1100_0000) {
    const lead = buf[end]!;
    const seqLen =
      (lead & 0b1110_0000) === 0b1100_0000
        ? 2
        : (lead & 0b1111_0000) === 0b1110_0000
          ? 3
          : 4;
    if (end + seqLen > maxBytes) {
      // keep `end` excluded
    } else {
      end += seqLen;
    }
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function isSameOrInsideDir(parentDir: string, candidatePath: string): boolean {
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

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function appendBoundedOutput(chunks: Buffer[], totalRef: { bytes: number }, chunk: Buffer): void {
  if (totalRef.bytes >= MAX_CAPTURE_OUTPUT_BYTES) {
    chunks.push(chunk);
    totalRef.bytes += chunk.byteLength;
    while (chunks.length > 1 && totalRef.bytes - chunks[0]!.byteLength >= MAX_CAPTURE_OUTPUT_BYTES) {
      const removed = chunks.shift()!;
      totalRef.bytes -= removed.byteLength;
    }
    return;
  }
  chunks.push(chunk);
  totalRef.bytes += chunk.byteLength;
}

const FILE_HASH_CHUNK_BYTES = 64 * 1024;
const GIT_ADD_PATHSPEC_CHUNK_SIZE = 200;

type WorktreeEntryFingerprint =
  | { readonly kind: 'missing' }
  | { readonly kind: 'special' }
  | { readonly kind: 'symlink'; readonly target: string }
  | { readonly kind: 'dir'; readonly nestedGitHead?: string | null }
  | {
      readonly kind: 'file';
      readonly size: number;
      readonly execMode: number;
      readonly sha256: string;
    };

interface SubtaskUntrackedBaselineFile {
  readonly version: 1;
  readonly planId: string;
  readonly subtaskId: string;
  readonly entries: Record<string, WorktreeEntryFingerprint>;
}

function hashRegularFileNoFollow(
  absPath: string,
): { readonly size: number; readonly execMode: number; readonly sha256: string } | null {
  const noFollowFlag =
    typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | noFollowFlag);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR') {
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

function fingerprintWorktreePath(absPath: string): WorktreeEntryFingerprint {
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

function isValidWorktreeEntryFingerprint(value: unknown): value is WorktreeEntryFingerprint {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  switch (obj['kind']) {
    case 'missing':
    case 'special':
      return true;
    case 'symlink':
      return typeof obj['target'] === 'string';
    case 'dir':
      return (
        obj['nestedGitHead'] === undefined ||
        obj['nestedGitHead'] === null ||
        typeof obj['nestedGitHead'] === 'string'
      );
    case 'file':
      return (
        typeof obj['size'] === 'number' &&
        typeof obj['execMode'] === 'number' &&
        typeof obj['sha256'] === 'string'
      );
    default:
      return false;
  }
}

function formatTailOutput(chunks: readonly Buffer[]): string {
  const full = Buffer.concat(chunks).toString('utf8').trim();
  if (full.length <= OUTPUT_TAIL_CHARS) {
    return full;
  }
  return full.slice(-OUTPUT_TAIL_CHARS);
}

export class WorktreeManager {
  private readonly statePaths: StatePaths;
  private readonly now: () => string;
  private readonly hookTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly maxDiffBytes: number;
  private readonly defaultPrRunner?: PrCommandRunner;
  private readonly planLocks = new Map<string, Promise<void>>();

  constructor(options: WorktreeManagerOptions) {
    this.statePaths = options.statePaths;
    this.now = options.now ?? (() => new Date().toISOString());
    this.hookTimeoutMs = options.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
    if (options.prCommandRunner !== undefined) {
      this.defaultPrRunner = options.prCommandRunner;
    }
  }

  /**
   * Per-`planId` async promise-chain mutex serializing operations touching `integration/<planId>`
   * and its associated subtask worktrees.
   */
  async withPlanLock<T>(planId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.planLocks.get(planId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.planLocks.set(planId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.planLocks.get(planId) === chained) {
        this.planLocks.delete(planId);
      }
    }
  }

  private async execGit(
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<ExecResult> {
    try {
      const { stdout, stderr } = await execFileAsync(
        'git',
        ['--no-optional-locks', '-c', 'core.quotepath=false', ...args],
        {
          cwd,
          env: buildScrubbedEnv(envOverrides),
          encoding: 'utf8',
          maxBuffer: GIT_MAX_BUFFER_BYTES,
          timeout: this.commandTimeoutMs,
          killSignal: 'SIGKILL',
        },
      );
      return { ok: true, exitCode: 0, stdout, stderr };
    } catch (err) {
      const execErr = err as {
        code?: unknown;
        stdout?: unknown;
        stderr?: unknown;
      };
      const exitCode = typeof execErr.code === 'number' ? execErr.code : null;
      const errnoCode = typeof execErr.code === 'string' ? execErr.code : undefined;
      const stdout = typeof execErr.stdout === 'string' ? execErr.stdout : '';
      const stderr = typeof execErr.stderr === 'string' ? execErr.stderr : '';
      return {
        ok: false,
        exitCode,
        stdout,
        stderr,
        ...(errnoCode !== undefined ? { errnoCode } : {}),
      };
    }
  }

  private async execGitOrThrow(
    cwd: string,
    args: readonly string[],
    code: WorktreeManagerErrorCode = 'GIT_COMMAND_FAILED',
    statusCode = 500,
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<string> {
    const res = await this.execGit(cwd, args, envOverrides);
    if (!res.ok) {
      throw new WorktreeManagerError(
        statusCode,
        code,
        `git ${args.join(' ')} failed (exit ${String(res.exitCode)}): ${res.stderr.trim()}`,
        { cwd, args, exitCode: res.exitCode, stderr: res.stderr.trim() },
      );
    }
    return res.stdout;
  }

  private async runShellHookOrCommand(input: {
    readonly command: string;
    readonly cwd: string;
    readonly errorCode: 'WORKTREE_INIT_HOOK_FAILED' | 'VERIFY_COMMAND_FAILED';
    readonly statusCode: number;
    readonly label: string;
  }): Promise<void> {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBytes = { bytes: 0 };
    const stderrBytes = { bytes: 0 };

    await new Promise<void>((resolve, reject) => {
      const child = spawn(input.command, {
        cwd: input.cwd,
        env: buildScrubbedEnv(),
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });

      let timedOut = false;
      let settled = false;
      const killChild = (): void => {
        if (child.pid === undefined) {
          return;
        }
        if (process.platform !== 'win32') {
          try {
            process.kill(-child.pid, 'SIGKILL');
            return;
          } catch {
            // Fall back to direct child kill when process group already exited.
          }
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, this.hookTimeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => appendBoundedOutput(stdoutChunks, stdoutBytes, chunk));
      child.stderr?.on('data', (chunk: Buffer) => appendBoundedOutput(stderrChunks, stderrBytes, chunk));

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new WorktreeManagerError(
            input.statusCode,
            input.errorCode,
            `${input.label} failed to spawn: ${err.message}`,
            { command: input.command, cwd: input.cwd },
            { cause: err },
          ),
        );
      });

      child.on('close', (exitCode, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!timedOut && exitCode === 0 && signal === null) {
          resolve();
          return;
        }
        const outputTail = formatTailOutput([...stdoutChunks, ...stderrChunks]);
        const detailMsg = timedOut
          ? `timed out after ${this.hookTimeoutMs}ms`
          : `exited with code ${String(exitCode)}${signal !== null ? ` (signal ${signal})` : ''}`;
        reject(
          new WorktreeManagerError(
            input.statusCode,
            input.errorCode,
            `${input.label} ${detailMsg}${outputTail.length > 0 ? `: ${outputTail}` : ''}`,
            {
              command: input.command,
              cwd: input.cwd,
              exitCode,
              signal,
              timedOut,
              outputTail,
            },
          ),
        );
      });
    });
  }

  async inspectRepoState(repoPath: string, targetBranch?: string): Promise<RepoStateInspection> {
    const validRepoDir = assertExistingDirectory(repoPath, 'NOT_GIT_BOUND', 'Repository path');

    const insideRes = await this.execGit(validRepoDir, ['rev-parse', '--is-inside-work-tree']);
    if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
      throw new WorktreeManagerError(
        400,
        'NOT_GIT_BOUND',
        `Directory is not inside a Git working tree: ${validRepoDir}`,
        { repoPath: validRepoDir },
      );
    }

    const [topLevelRes, gitDirRes] = await Promise.all([
      this.execGit(validRepoDir, ['rev-parse', '--show-toplevel']),
      this.execGit(validRepoDir, ['rev-parse', '--absolute-git-dir']),
    ]);

    if (!topLevelRes.ok || !gitDirRes.ok) {
      throw new WorktreeManagerError(
        400,
        'NOT_GIT_BOUND',
        `Unable to resolve Git repository metadata for: ${validRepoDir}`,
        { repoPath: validRepoDir },
      );
    }

    const gitTopLevel = path.resolve(topLevelRes.stdout.trim());
    const gitDir = path.resolve(gitDirRes.stdout.trim());

    let resolvedBranch: string;
    if (targetBranch !== undefined) {
      resolvedBranch = validateGitBranchName(targetBranch, 'targetBranch', 'INVALID_TARGET_BRANCH');
    } else {
      const symRes = await this.execGit(gitTopLevel, ['symbolic-ref', '--short', 'HEAD']);
      if (!symRes.ok || symRes.stdout.trim().length === 0) {
        throw new WorktreeManagerError(
          400,
          'INVALID_TARGET_BRANCH',
          'Repository HEAD is detached or unborn; explicit targetBranch is required.',
          { repoPath: gitTopLevel },
        );
      }
      resolvedBranch = symRes.stdout.trim();
    }

    const baseCommitRes = await this.execGit(gitTopLevel, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `refs/heads/${resolvedBranch}^{commit}`,
    ]);
    if (!baseCommitRes.ok || baseCommitRes.stdout.trim().length === 0) {
      throw new WorktreeManagerError(
        400,
        'INVALID_TARGET_BRANCH',
        `Target branch "${resolvedBranch}" does not exist or has no commits.`,
        { repoPath: gitTopLevel, targetBranch: resolvedBranch },
      );
    }
    const baseCommit = baseCommitRes.stdout.trim();

    const statusStdout = await this.execGitOrThrow(gitTopLevel, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    const records = parsePorcelainStatusZ(statusStdout);
    const changedSet = new Set<string>();
    for (const rec of records) {
      if (rec.path.length > 0) {
        changedSet.add(rec.path);
      }
      if (rec.origPath !== undefined && rec.origPath.length > 0) {
        changedSet.add(rec.origPath);
      }
    }

    return {
      gitTopLevel,
      gitDir,
      targetBranch: resolvedBranch,
      baseCommit,
      changedFiles: [...changedSet].sort(),
    };
  }

  private async createDirtySnapshotCommit(input: {
    readonly planId: string;
    readonly gitTopLevel: string;
    readonly gitDir: string;
    readonly baseCommit: string;
  }): Promise<string> {
    fs.mkdirSync(this.statePaths.worktreesDir, { recursive: true });
    const tmpDir = path.join(
      this.statePaths.worktreesDir,
      `.tmp-snapshot-${input.planId}-${crypto.randomUUID()}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });
    const tempIndexPath = path.join(tmpDir, 'index');
    const snapshotEnv = { GIT_INDEX_FILE: tempIndexPath };

    try {
      await this.execGitOrThrow(
        input.gitTopLevel,
        ['--git-dir', input.gitDir, '--work-tree', input.gitTopLevel, 'read-tree', input.baseCommit],
        'GIT_COMMAND_FAILED',
        500,
        snapshotEnv,
      );
      await this.execGitOrThrow(
        input.gitTopLevel,
        ['--git-dir', input.gitDir, '--work-tree', input.gitTopLevel, 'add', '-A'],
        'GIT_COMMAND_FAILED',
        500,
        snapshotEnv,
      );
      const treeSha = (
        await this.execGitOrThrow(
          input.gitTopLevel,
          ['--git-dir', input.gitDir, '--work-tree', input.gitTopLevel, 'write-tree'],
          'GIT_COMMAND_FAILED',
          500,
          snapshotEnv,
        )
      ).trim();
      const commitSha = (
        await this.execGitOrThrow(
          input.gitTopLevel,
          [
            '--git-dir',
            input.gitDir,
            ...FALLBACK_GIT_IDENTITY_ARGS,
            'commit-tree',
            treeSha,
            '-p',
            input.baseCommit,
            '-m',
            `chore(agent-delegate): dirty snapshot for plan ${input.planId}`,
          ],
          'GIT_COMMAND_FAILED',
          500,
          snapshotEnv,
        )
      ).trim();
      return commitSha;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  async createIntegrationWorktree(
    input: CreateIntegrationWorktreeInput,
  ): Promise<CreateIntegrationWorktreeResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const integrationBranch = validateGitBranchName(
      `integration/${validPlanId}`,
      'integrationBranch',
      'INVALID_PATH',
    );
    const integrationWorktreePath = resolveIntegrationWorktreeDir(this.statePaths, validPlanId);

    return this.withPlanLock(validPlanId, async () => {
      const repoState = await this.inspectRepoState(input.repoPath, input.targetBranch);

      if (repoState.changedFiles.length > 0 && input.baselineMode === undefined) {
        throw new WorktreeManagerError(
          409,
          'DIRTY_WORKING_TREE',
          `Repository "${repoState.gitTopLevel}" has uncommitted changes (${repoState.changedFiles.length} file(s)); choose "clean_head" or "dirty_snapshot".`,
          { changedFiles: repoState.changedFiles },
        );
      }

      const effectiveBaselineMode: WorktreeBaselineMode =
        input.baselineMode === 'dirty_snapshot' ? 'dirty_snapshot' : 'clean_head';

      let dirtySnapshotCommit: string | null = null;
      if (effectiveBaselineMode === 'dirty_snapshot') {
        dirtySnapshotCommit = await this.createDirtySnapshotCommit({
          planId: validPlanId,
          gitTopLevel: repoState.gitTopLevel,
          gitDir: repoState.gitDir,
          baseCommit: repoState.baseCommit,
        });
      }

      const startPoint = dirtySnapshotCommit ?? repoState.baseCommit;
      fs.mkdirSync(path.dirname(integrationWorktreePath), { recursive: true });

      await this.execGitOrThrow(repoState.gitTopLevel, [
        'worktree',
        'add',
        '-b',
        integrationBranch,
        integrationWorktreePath,
        startPoint,
      ]);

      if (input.worktreeInitHook !== undefined && input.worktreeInitHook !== null && input.worktreeInitHook.trim().length > 0) {
        try {
          await this.runShellHookOrCommand({
            command: input.worktreeInitHook,
            cwd: integrationWorktreePath,
            errorCode: 'WORKTREE_INIT_HOOK_FAILED',
            statusCode: 500,
            label: 'worktreeInitHook',
          });
        } catch (err) {
          await this.removeWorktreeAndBranchBestEffort(
            repoState.gitTopLevel,
            integrationWorktreePath,
            integrationBranch,
          );
          throw err;
        }
      }

      return {
        planId: validPlanId,
        repoPath: repoState.gitTopLevel,
        targetBranch: repoState.targetBranch,
        baseCommit: repoState.baseCommit,
        baselineMode: effectiveBaselineMode,
        dirtySnapshotCommit,
        integrationBranch,
        integrationWorktreePath,
        createdAt: this.now(),
      };
    });
  }

  private getBaselinesRootDir(): string {
    const dir = path.join(this.statePaths.worktreesDir, '.baselines');
    assertPathContained(this.statePaths.worktreesDir, dir);
    return dir;
  }

  private getSubtaskBaselineFilePath(planId: string, subtaskId: string): string {
    const validPlanId = validateSafeEntityId(planId, 'planId');
    const validSubtaskId = validateSafeEntityId(subtaskId, 'subtaskId');
    const root = this.getBaselinesRootDir();
    const filePath = path.join(root, validPlanId, `${validSubtaskId}.json`);
    assertPathContained(root, filePath);
    return filePath;
  }

  private resolveBaselineIdentity(
    subtaskWorktreePath: string,
    explicitPlanId?: string,
    explicitSubtaskId?: string,
  ): { readonly planId: string; readonly subtaskId: string } | null {
    if (explicitPlanId !== undefined && explicitSubtaskId !== undefined) {
      return {
        planId: validateSafeEntityId(explicitPlanId, 'planId'),
        subtaskId: validateSafeEntityId(explicitSubtaskId, 'subtaskId'),
      };
    }
    const baseCandidates = [
      path.resolve(this.statePaths.subtaskWorktreesDir),
      safeRealpath(this.statePaths.subtaskWorktreesDir),
    ];
    const targetCandidates = [
      path.resolve(subtaskWorktreePath),
      safeRealpath(subtaskWorktreePath),
    ];
    for (const baseDir of baseCandidates) {
      for (const targetDir of targetCandidates) {
        if (!isSameOrInsideDir(baseDir, targetDir)) {
          continue;
        }
        const rel = path.relative(baseDir, targetDir);
        const parts = rel.split(path.sep).filter((p) => p.length > 0);
        if (parts.length !== 2) {
          continue;
        }
        const planParsed = EntityIdSchema.safeParse(parts[0]);
        const subtaskParsed = EntityIdSchema.safeParse(parts[1]);
        if (planParsed.success && subtaskParsed.success) {
          return { planId: planParsed.data, subtaskId: subtaskParsed.data };
        }
      }
    }
    return null;
  }

  private deleteSubtaskUntrackedBaseline(planId: string, subtaskId: string): void {
    const baselinesRoot = this.getBaselinesRootDir();
    const filePath = this.getSubtaskBaselineFilePath(planId, subtaskId);
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Ignore best-effort cleanup errors.
    }
    const planDir = path.dirname(filePath);
    for (const dir of [planDir, baselinesRoot]) {
      try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
        }
      } catch {
        // Ignore non-empty or concurrently modified directory.
      }
    }
  }

  private deletePlanUntrackedBaselines(planId: string): void {
    const validPlanId = validateSafeEntityId(planId, 'planId');
    const baselinesRoot = this.getBaselinesRootDir();
    const planDir = path.join(baselinesRoot, validPlanId);
    assertPathContained(baselinesRoot, planDir);
    try {
      fs.rmSync(planDir, { recursive: true, force: true });
    } catch {
      // Ignore best-effort cleanup errors.
    }
    try {
      if (fs.existsSync(baselinesRoot) && fs.readdirSync(baselinesRoot).length === 0) {
        fs.rmdirSync(baselinesRoot);
      }
    } catch {
      // Ignore non-empty or concurrently modified directory.
    }
  }

  private loadSubtaskUntrackedBaseline(
    subtaskWorktreePath: string,
    explicitPlanId?: string,
    explicitSubtaskId?: string,
  ): Map<string, WorktreeEntryFingerprint> {
    const identity = this.resolveBaselineIdentity(
      subtaskWorktreePath,
      explicitPlanId,
      explicitSubtaskId,
    );
    if (identity === null) {
      return new Map();
    }
    const filePath = this.getSubtaskBaselineFilePath(identity.planId, identity.subtaskId);
    if (!fs.existsSync(filePath)) {
      return new Map();
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SubtaskUntrackedBaselineFile>;
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        parsed.version !== 1 ||
        parsed.entries === null ||
        typeof parsed.entries !== 'object'
      ) {
        return new Map();
      }
      const map = new Map<string, WorktreeEntryFingerprint>();
      for (const [key, fp] of Object.entries(parsed.entries)) {
        if (typeof key === 'string' && key.length > 0 && isValidWorktreeEntryFingerprint(fp)) {
          map.set(normalizeAllowPath(key), fp);
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  private async captureSubtaskUntrackedBaseline(
    planId: string,
    subtaskId: string,
    subtaskWorktreePath: string,
  ): Promise<void> {
    this.deleteSubtaskUntrackedBaseline(planId, subtaskId);
    const statusStdout = await this.execGitOrThrow(subtaskWorktreePath, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    const statusRecords = parsePorcelainStatusZ(statusStdout);
    const realWorktreeRoot = safeRealpath(subtaskWorktreePath);
    const entries: Record<string, WorktreeEntryFingerprint> = {};
    let count = 0;

    for (const rec of statusRecords) {
      if (rec.xy !== '??' || rec.path.length === 0) {
        continue;
      }
      const absPath = path.join(realWorktreeRoot, rec.path);
      entries[rec.path] = fingerprintWorktreePath(absPath);
      count += 1;
    }

    if (count === 0) {
      return;
    }

    const filePath = this.getSubtaskBaselineFilePath(planId, subtaskId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const payload: SubtaskUntrackedBaselineFile = {
      version: 1,
      planId,
      subtaskId,
      entries,
    };
    const tmpPath = `${filePath}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  private partitionUntrackedBaselineStatus(
    realWorktreeRoot: string,
    statusRecords: readonly ParsedStatusRecord[],
    baselineEntries: ReadonlyMap<string, WorktreeEntryFingerprint>,
  ): {
    readonly unchangedBaselinePaths: Set<string>;
    readonly nonBaselineUntrackedPaths: string[];
    readonly hasNonBaselineChanges: boolean;
  } {
    const unchangedBaselinePaths = new Set<string>();
    const nonBaselineUntrackedPaths: string[] = [];
    let hasNonBaselineChanges = false;

    for (const rec of statusRecords) {
      if (rec.xy === '??' && rec.path.length > 0) {
        const baselineFp = baselineEntries.get(rec.path);
        if (baselineFp !== undefined) {
          const currentFp = fingerprintWorktreePath(path.join(realWorktreeRoot, rec.path));
          if (worktreeFingerprintsEqual(currentFp, baselineFp)) {
            unchangedBaselinePaths.add(rec.path);
            continue;
          }
        }
        hasNonBaselineChanges = true;
        nonBaselineUntrackedPaths.push(rec.path);
      } else {
        hasNonBaselineChanges = true;
      }
    }

    return {
      unchangedBaselinePaths,
      nonBaselineUntrackedPaths,
      hasNonBaselineChanges,
    };
  }

  private async resolveEffectiveSubtaskBaseCommit(
    worktreeDir: string,
    baseCommit: string,
    integrationBranch?: string,
  ): Promise<string> {
    if (integrationBranch === undefined || integrationBranch.trim().length === 0) {
      return baseCommit;
    }
    const validIntBranch = validateGitBranchName(
      integrationBranch,
      'integrationBranch',
      'INVALID_PATH',
    );
    const intTipRes = await this.execGit(worktreeDir, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${validIntBranch}^{commit}`,
    ]);
    if (!intTipRes.ok) {
      return baseCommit;
    }
    const intTip = intTipRes.stdout.trim();
    if (intTip.length === 0) {
      return baseCommit;
    }
    const headRes = await this.execGit(worktreeDir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (!headRes.ok) {
      return baseCommit;
    }
    const headSha = headRes.stdout.trim();
    const mergeBaseRes = await this.execGit(worktreeDir, ['merge-base', intTip, headSha]);
    if (!mergeBaseRes.ok) {
      return baseCommit;
    }
    const mergeBase = mergeBaseRes.stdout.trim();
    if (mergeBase.length === 0 || mergeBase === baseCommit || mergeBase === headSha) {
      return baseCommit;
    }
    const ancestorRes = await this.execGit(worktreeDir, [
      'merge-base',
      '--is-ancestor',
      baseCommit,
      mergeBase,
    ]);
    return ancestorRes.ok ? mergeBase : baseCommit;
  }

  private async stageNonBaselineChanges(input: {
    readonly worktreeDir: string;
    readonly gitArgsPrefix?: readonly string[];
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
    readonly unchangedBaselinePaths: ReadonlySet<string>;
    readonly nonBaselineUntrackedPaths: readonly string[];
  }): Promise<void> {
    const prefix = input.gitArgsPrefix ?? [];
    if (input.unchangedBaselinePaths.size === 0) {
      await this.execGitOrThrow(
        input.worktreeDir,
        [...prefix, 'add', '-A'],
        'GIT_COMMAND_FAILED',
        400,
        input.envOverrides,
      );
      return;
    }

    await this.execGitOrThrow(
      input.worktreeDir,
      [...prefix, 'add', '-u'],
      'GIT_COMMAND_FAILED',
      400,
      input.envOverrides,
    );

    for (let i = 0; i < input.nonBaselineUntrackedPaths.length; i += GIT_ADD_PATHSPEC_CHUNK_SIZE) {
      const chunk = input.nonBaselineUntrackedPaths.slice(i, i + GIT_ADD_PATHSPEC_CHUNK_SIZE);
      if (chunk.length === 0) {
        continue;
      }
      await this.execGitOrThrow(
        input.worktreeDir,
        [...prefix, '--literal-pathspecs', 'add', '--', ...chunk],
        'GIT_COMMAND_FAILED',
        400,
        input.envOverrides,
      );
    }
  }

  private async createSubtaskWorktreeUnlocked(
    input: CreateSubtaskWorktreeInput,
  ): Promise<CreateSubtaskWorktreeResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
    const subtaskBranch = validateGitBranchName(
      `subtask/${validPlanId}/${validSubtaskId}`,
      'subtaskBranch',
      'INVALID_PATH',
    );
    const integrationBranch = validateGitBranchName(
      input.integrationBranch,
      'integrationBranch',
      'INVALID_PATH',
    );
    const subtaskWorktreePath = resolveSubtaskWorktreeDir(
      this.statePaths,
      validPlanId,
      validSubtaskId,
    );
    const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
    const validIntegrationDir = assertExistingDirectory(
      input.integrationWorktreePath,
      'NOT_GIT_BOUND',
      'Integration worktree path',
    );

    this.deleteSubtaskUntrackedBaseline(validPlanId, validSubtaskId);
    fs.mkdirSync(path.dirname(subtaskWorktreePath), { recursive: true });
    const baseCommit = (
      await this.execGitOrThrow(validIntegrationDir, ['rev-parse', '--verify', 'HEAD'])
    ).trim();

    await this.execGitOrThrow(validRepoDir, [
      'worktree',
      'add',
      '-b',
      subtaskBranch,
      subtaskWorktreePath,
      baseCommit,
    ]);

    if (input.worktreeInitHook !== undefined && input.worktreeInitHook !== null && input.worktreeInitHook.trim().length > 0) {
      try {
        await this.runShellHookOrCommand({
          command: input.worktreeInitHook,
          cwd: subtaskWorktreePath,
          errorCode: 'WORKTREE_INIT_HOOK_FAILED',
          statusCode: 500,
          label: 'worktreeInitHook',
        });
        await this.captureSubtaskUntrackedBaseline(
          validPlanId,
          validSubtaskId,
          subtaskWorktreePath,
        );
      } catch (err) {
        this.deleteSubtaskUntrackedBaseline(validPlanId, validSubtaskId);
        await this.removeWorktreeAndBranchBestEffort(
          validRepoDir,
          subtaskWorktreePath,
          subtaskBranch,
        );
        this.pruneEmptyPlanSubtaskDir(validPlanId);
        throw err;
      }
    }

    return {
      planId: validPlanId,
      subtaskId: validSubtaskId,
      integrationBranch,
      baseCommit,
      subtaskBranch,
      subtaskWorktreePath,
      createdAt: this.now(),
    };
  }

  async createSubtaskWorktree(
    input: CreateSubtaskWorktreeInput,
  ): Promise<CreateSubtaskWorktreeResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    return this.withPlanLock(validPlanId, () => this.createSubtaskWorktreeUnlocked(input));
  }

  async resetSubtaskWorktree(
    input: ResetSubtaskWorktreeInput,
  ): Promise<CreateSubtaskWorktreeResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
    const subtaskBranch = validateGitBranchName(
      `subtask/${validPlanId}/${validSubtaskId}`,
      'subtaskBranch',
      'INVALID_PATH',
    );
    const subtaskWorktreePath = resolveSubtaskWorktreeDir(
      this.statePaths,
      validPlanId,
      validSubtaskId,
    );
    const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');

    return this.withPlanLock(validPlanId, async () => {
      this.deleteSubtaskUntrackedBaseline(validPlanId, validSubtaskId);
      await this.removeWorktreeAndBranchBestEffort(
        validRepoDir,
        subtaskWorktreePath,
        subtaskBranch,
      );
      return this.createSubtaskWorktreeUnlocked(input);
    });
  }

  async verifySubtaskAllowPaths(
    input: VerifySubtaskAllowPathsInput,
  ): Promise<VerifySubtaskAllowPathsResult> {
    const validWorktreeDir = assertExistingDirectory(
      input.subtaskWorktreePath,
      'NOT_GIT_BOUND',
      'Subtask worktree path',
    );
    const realWorktreeRoot = safeRealpath(validWorktreeDir);
    const normalizedAllowPaths = normalizeAndValidateAllowPaths(input.allowPaths);
    const allowWholeWorkspace = normalizedAllowPaths.length === 0;
    const effectiveBaseCommit = await this.resolveEffectiveSubtaskBaseCommit(
      validWorktreeDir,
      input.baseCommit,
      input.integrationBranch,
    );
    const baselineEntries = this.loadSubtaskUntrackedBaseline(
      validWorktreeDir,
      input.planId,
      input.subtaskId,
    );

    const committedStdout = await this.execGitOrThrow(
      validWorktreeDir,
      ['diff', '--name-only', '-z', '--no-renames', effectiveBaseCommit, 'HEAD'],
      'GIT_COMMAND_FAILED',
      400,
    );
    const statusStdout = await this.execGitOrThrow(validWorktreeDir, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);

    const changedSet = new Set<string>();
    const outOfScopeSet = new Set<string>();

    for (const rawCommitted of parseNullDelimitedStrings(committedStdout)) {
      changedSet.add(normalizeAllowPath(rawCommitted));
    }

    const statusRecords = parsePorcelainStatusZ(statusStdout);
    const { unchangedBaselinePaths } = this.partitionUntrackedBaselineStatus(
      realWorktreeRoot,
      statusRecords,
      baselineEntries,
    );

    for (const rec of statusRecords) {
      if (rec.xy === '??' && unchangedBaselinePaths.has(rec.path)) {
        continue;
      }
      if (rec.path.length > 0) {
        changedSet.add(rec.path);
        // Untracked nested git repos appear in `git status -uall` as `<dir>/`.
        if (rec.rawPath.endsWith('/') && fs.existsSync(path.join(realWorktreeRoot, rec.path, '.git'))) {
          outOfScopeSet.add(`${rec.path}/.git`);
        }
      }
      if (rec.origPath !== undefined && rec.origPath.length > 0) {
        changedSet.add(rec.origPath);
      }
    }

    const sortedChangedPaths = [...changedSet].sort();

    for (const normalizedPath of sortedChangedPaths) {
      if (isGitMetadataPath(normalizedPath)) {
        outOfScopeSet.add(normalizedPath);
        continue;
      }

      if (!allowWholeWorkspace && !isPathAllowedByAllowPaths(normalizedPath, normalizedAllowPaths)) {
        outOfScopeSet.add(normalizedPath);
        continue;
      }

      // Check on-disk symlink containment (blocks escaping, dangling, or .git-targeting symlinks).
      const absPath = path.join(realWorktreeRoot, normalizedPath);
      let lst: fs.Stats | null = null;
      try {
        lst = fs.lstatSync(absPath);
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          outOfScopeSet.add(normalizedPath);
        }
      }
      if (lst !== null && lst.isSymbolicLink()) {
        let resolvedTarget: string;
        try {
          resolvedTarget = fs.realpathSync(absPath);
        } catch {
          // Dangling symlink is unsafe.
          outOfScopeSet.add(normalizedPath);
          continue;
        }
        if (!isSameOrInsideDir(realWorktreeRoot, resolvedTarget)) {
          outOfScopeSet.add(normalizedPath);
          continue;
        }
        const relTarget = normalizeAllowPath(
          path.relative(realWorktreeRoot, resolvedTarget).replace(/\\/g, '/'),
        );
        if (relTarget.length === 0 || relTarget === '.' || isGitMetadataPath(relTarget)) {
          outOfScopeSet.add(normalizedPath);
          continue;
        }
        if (!allowWholeWorkspace && !isPathAllowedByAllowPaths(relTarget, normalizedAllowPaths)) {
          outOfScopeSet.add(normalizedPath);
        }
      }
    }

    return {
      ok: outOfScopeSet.size === 0,
      outOfScopePaths: [...outOfScopeSet].sort(),
      changedPaths: sortedChangedPaths,
      effectiveBaseCommit,
    };
  }

  private async collectConflictFiles(worktreeDir: string): Promise<string[]> {
    const conflictSet = new Set<string>();
    const diffRes = await this.execGit(worktreeDir, ['diff', '--name-only', '--diff-filter=U', '-z']);
    if (diffRes.ok) {
      for (const p of parseNullDelimitedStrings(diffRes.stdout)) {
        conflictSet.add(normalizeAllowPath(p));
      }
    }
    const statusRes = await this.execGit(worktreeDir, ['status', '--porcelain=v1', '-z']);
    if (statusRes.ok) {
      for (const rec of parsePorcelainStatusZ(statusRes.stdout)) {
        if (
          rec.xy.includes('U') ||
          rec.xy === 'AA' ||
          rec.xy === 'DD'
        ) {
          conflictSet.add(rec.path);
        }
      }
    }
    return [...conflictSet].sort();
  }

  async acceptAndMergeSubtask(
    input: AcceptAndMergeSubtaskInput,
  ): Promise<AcceptAndMergeSubtaskResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
    const subtaskBranch = validateGitBranchName(input.subtaskBranch, 'subtaskBranch', 'INVALID_PATH');
    validateGitBranchName(input.integrationBranch, 'integrationBranch', 'INVALID_PATH');

    return this.withPlanLock(validPlanId, async () => {
      const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
      const validIntegrationDir = assertExistingDirectory(
        input.integrationWorktreePath,
        'NOT_GIT_BOUND',
        'Integration worktree path',
      );
      const validSubtaskDir = assertExistingDirectory(
        input.subtaskWorktreePath,
        'NOT_GIT_BOUND',
        'Subtask worktree path',
      );

      if (
        input.verifyFirstCommand !== undefined &&
        input.verifyFirstCommand !== null &&
        input.verifyFirstCommand.trim().length > 0
      ) {
        await this.runShellHookOrCommand({
          command: input.verifyFirstCommand,
          cwd: validSubtaskDir,
          errorCode: 'VERIFY_COMMAND_FAILED',
          statusCode: 422,
          label: 'verifyFirstCommand',
        });
      }

      const allowCheck = await this.verifySubtaskAllowPaths({
        subtaskWorktreePath: validSubtaskDir,
        baseCommit: input.baseCommit,
        allowPaths: input.allowPaths,
        integrationBranch: input.integrationBranch,
        planId: validPlanId,
        subtaskId: validSubtaskId,
      });
      if (!allowCheck.ok) {
        return {
          outcome: 'allow_paths_violation',
          outOfScopePaths: allowCheck.outOfScopePaths,
        };
      }

      const dirtyStatus = await this.execGitOrThrow(validSubtaskDir, [
        'status',
        '--porcelain=v1',
        '-z',
        '-uall',
      ]);
      if (dirtyStatus.length > 0) {
        const baselineEntries = this.loadSubtaskUntrackedBaseline(
          validSubtaskDir,
          validPlanId,
          validSubtaskId,
        );
        const statusRecords = parsePorcelainStatusZ(dirtyStatus);
        const { unchangedBaselinePaths, nonBaselineUntrackedPaths, hasNonBaselineChanges } =
          this.partitionUntrackedBaselineStatus(
            safeRealpath(validSubtaskDir),
            statusRecords,
            baselineEntries,
          );
        if (hasNonBaselineChanges) {
          await this.stageNonBaselineChanges({
            worktreeDir: validSubtaskDir,
            unchangedBaselinePaths,
            nonBaselineUntrackedPaths,
          });
          const diffCachedCheck = await this.execGit(validSubtaskDir, [
            'diff',
            '--cached',
            '--quiet',
          ]);
          if (!diffCachedCheck.ok) {
            const commitMsg =
              input.commitMessage ??
              `chore(subtask): finalize ${validSubtaskId} for plan ${validPlanId}`;
            await this.execGitOrThrow(validSubtaskDir, [
              ...FALLBACK_GIT_IDENTITY_ARGS,
              'commit',
              '-m',
              commitMsg,
            ]);
          }
        }
      }

      const integrationHead = (
        await this.execGitOrThrow(validIntegrationDir, ['rev-parse', '--verify', 'HEAD'])
      ).trim();

      const aheadCountRaw = (
        await this.execGitOrThrow(validIntegrationDir, [
          'rev-list',
          '--count',
          `HEAD..${subtaskBranch}`,
        ])
      ).trim();
      const aheadCount = Number.parseInt(aheadCountRaw, 10) || 0;

      let mergedCommit: string;
      if (aheadCount === 0) {
        mergedCommit = integrationHead;
      } else {
        const mergeMsg =
          input.commitMessage ?? `merge(subtask): integrate ${validSubtaskId} into ${input.integrationBranch}`;
        const mergeRes = await this.execGit(validIntegrationDir, [
          ...FALLBACK_GIT_IDENTITY_ARGS,
          'merge',
          '--no-ff',
          subtaskBranch,
          '-m',
          mergeMsg,
        ]);

        if (!mergeRes.ok) {
          const conflictFiles = await this.collectConflictFiles(validIntegrationDir);
          const shortStatus = (
            await this.execGit(validIntegrationDir, ['status', '--short'])
          ).stdout.trim();
          const detailParts = [
            mergeRes.stderr.trim(),
            mergeRes.stdout.trim(),
            shortStatus,
          ].filter((s) => s.length > 0);
          const conflictDetails =
            detailParts.length > 0
              ? detailParts.join('\n')
              : `Git merge failed with exit code ${String(mergeRes.exitCode)}.`;

          await this.execGit(validIntegrationDir, ['merge', '--abort']);

          return {
            outcome: 'merge_conflict',
            conflictFiles,
            conflictDetails,
          };
        }

        mergedCommit = (
          await this.execGitOrThrow(validIntegrationDir, ['rev-parse', '--verify', 'HEAD'])
        ).trim();
      }

      let worktreeCleaned = false;
      if (input.cleanupSubtaskWorktree !== false) {
        await this.cleanupSubtaskWorktreeUnlocked({
          planId: validPlanId,
          subtaskId: validSubtaskId,
          repoPath: validRepoDir,
          subtaskWorktreePath: validSubtaskDir,
          subtaskBranch,
        });
        worktreeCleaned = true;
      }

      return {
        outcome: 'merged',
        mergedCommit,
        worktreeCleaned,
      };
    });
  }

  /**
   * Synchronizes an existing subtask worktree with the latest `integrationBranch` commit so a
   * rework attempt after `merge_conflict` can resolve conflicts directly inside `allowPaths`.
   * Commits any dirty subtask edits first, then merges `integrationBranch`. When conflicts occur
   * exclusively within `allowPaths`, commits the 2-parent conflict-marked merge commit so
   * `merge-base(HEAD, integrationBranch) == integrationHead` and unrelated sibling files from
   * `integrationBranch` never trigger false `allow_paths` violations.
   */
  async syncSubtaskWorktreeWithIntegration(
    input: SyncSubtaskWorktreeWithIntegrationInput,
  ): Promise<SyncSubtaskWorktreeWithIntegrationResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
    const subtaskBranch = validateGitBranchName(input.subtaskBranch, 'subtaskBranch', 'INVALID_PATH');
    const integrationBranch = validateGitBranchName(
      input.integrationBranch,
      'integrationBranch',
      'INVALID_PATH',
    );
    const normalizedAllowPaths = normalizeAndValidateAllowPaths(input.allowPaths);
    const allowWholeWorkspace = normalizedAllowPaths.length === 0;

    return this.withPlanLock(validPlanId, async () => {
      assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
      const validIntegrationDir = assertExistingDirectory(
        input.integrationWorktreePath,
        'NOT_GIT_BOUND',
        'Integration worktree path',
      );
      const validSubtaskDir = assertExistingDirectory(
        input.subtaskWorktreePath,
        'NOT_GIT_BOUND',
        'Subtask worktree path',
      );

      const integrationHead = (
        await this.execGitOrThrow(validIntegrationDir, [
          'rev-parse',
          '--verify',
          `${integrationBranch}^{commit}`,
        ])
      ).trim();

      // Already synced with integrationHead -> no-op.
      const alreadyMerged = await this.execGit(validSubtaskDir, [
        'merge-base',
        '--is-ancestor',
        integrationHead,
        'HEAD',
      ]);
      if (alreadyMerged.ok) {
        return {
          outcome: 'merged_clean',
          newBaseCommit: integrationHead,
          conflictFiles: [],
          conflictDetails: '',
        };
      }

      // Commit any dirty non-baseline edits in the subtask worktree before merging integrationBranch.
      const dirtyStatus = await this.execGitOrThrow(validSubtaskDir, [
        'status',
        '--porcelain=v1',
        '-z',
        '-uall',
      ]);
      if (dirtyStatus.length > 0) {
        const baselineEntries = this.loadSubtaskUntrackedBaseline(
          validSubtaskDir,
          validPlanId,
          validSubtaskId,
        );
        const statusRecords = parsePorcelainStatusZ(dirtyStatus);
        const { unchangedBaselinePaths, nonBaselineUntrackedPaths, hasNonBaselineChanges } =
          this.partitionUntrackedBaselineStatus(
            safeRealpath(validSubtaskDir),
            statusRecords,
            baselineEntries,
          );
        if (hasNonBaselineChanges) {
          await this.stageNonBaselineChanges({
            worktreeDir: validSubtaskDir,
            unchangedBaselinePaths,
            nonBaselineUntrackedPaths,
          });
          const diffCachedCheck = await this.execGit(validSubtaskDir, [
            'diff',
            '--cached',
            '--quiet',
          ]);
          if (!diffCachedCheck.ok) {
            await this.execGitOrThrow(validSubtaskDir, [
              ...FALLBACK_GIT_IDENTITY_ARGS,
              'commit',
              '-m',
              `wip(subtask): checkpoint ${validSubtaskId} before syncing ${integrationBranch}`,
            ]);
          }
        }
      }

      const mergeRes = await this.execGit(validSubtaskDir, [
        ...FALLBACK_GIT_IDENTITY_ARGS,
        'merge',
        '--no-edit',
        integrationBranch,
      ]);
      if (mergeRes.ok) {
        return {
          outcome: 'merged_clean',
          newBaseCommit: integrationHead,
          conflictFiles: [],
          conflictDetails: '',
        };
      }

      const conflictFiles = await this.collectConflictFiles(validSubtaskDir);
      const conflictDetails = [mergeRes.stderr.trim(), mergeRes.stdout.trim()]
        .filter((s) => s.length > 0)
        .join('\n');

      const outOfScopeConflicts = conflictFiles.filter(
        (cf) =>
          isGitMetadataPath(cf) ||
          (!allowWholeWorkspace && !isPathAllowedByAllowPaths(cf, normalizedAllowPaths)),
      );
      if (outOfScopeConflicts.length > 0 || conflictFiles.length === 0) {
        await this.execGit(validSubtaskDir, ['merge', '--abort']);
        return {
          outcome: 'out_of_scope_conflict',
          newBaseCommit: integrationHead,
          conflictFiles: outOfScopeConflicts.length > 0 ? outOfScopeConflicts : conflictFiles,
          conflictDetails,
        };
      }

      // Stage conflict-marked files inside allowPaths and commit the 2-parent WIP merge commit
      // so `merge-base(HEAD, integrationBranch) === integrationHead` and sibling changes from
      // `integrationBranch` are cleanly absorbed without tripping `verifySubtaskAllowPaths`.
      for (const cf of conflictFiles) {
        const absFile = path.join(validSubtaskDir, cf);
        if (fs.existsSync(absFile)) {
          await this.execGitOrThrow(validSubtaskDir, ['add', '--', cf]);
        } else {
          await this.execGitOrThrow(validSubtaskDir, ['rm', '--ignore-unmatch', '--', cf]);
        }
      }
      await this.execGitOrThrow(validSubtaskDir, [
        ...FALLBACK_GIT_IDENTITY_ARGS,
        'commit',
        '--no-edit',
        '-m',
        `wip(conflict): sync ${integrationBranch} into ${subtaskBranch} for ${validSubtaskId} resolution`,
      ]);

      return {
        outcome: 'conflict_marked',
        newBaseCommit: integrationHead,
        conflictFiles,
        conflictDetails,
      };
    });
  }

  private async computeDiffBetweenRefs(input: {
    readonly gitCwd: string;
    readonly fromRef: string;
    readonly toRef: string;
    readonly statOnly: boolean;
  }): Promise<{
    readonly files: readonly DiffFileStat[];
    readonly unifiedDiff: string | null;
    readonly truncated: boolean;
  }> {
    const [nameStatusStdout, numstatStdout] = await Promise.all([
      this.execGitOrThrow(
        input.gitCwd,
        ['diff', '--name-status', '-z', input.fromRef, input.toRef],
        'GIT_COMMAND_FAILED',
        400,
      ),
      this.execGitOrThrow(
        input.gitCwd,
        ['diff', '--numstat', '-z', input.fromRef, input.toRef],
        'GIT_COMMAND_FAILED',
        400,
      ),
    ]);

    const nameEntries = parseDiffNameStatusZ(nameStatusStdout);
    const numstatMap = parseDiffNumstatZ(numstatStdout);
    const files: DiffFileStat[] = nameEntries.map((entry) => {
      const counts = numstatMap.get(entry.path);
      return {
        path: entry.path,
        status: entry.status,
        additions: counts?.additions ?? 0,
        deletions: counts?.deletions ?? 0,
        previousPath: entry.previousPath,
      };
    });

    if (input.statOnly) {
      return {
        files,
        unifiedDiff: null,
        truncated: false,
      };
    }

    const rawUnified = await this.execGitOrThrow(
      input.gitCwd,
      ['diff', '--no-color', input.fromRef, input.toRef],
      'GIT_COMMAND_FAILED',
      400,
    );
    const truncatedResult = truncateUtf8ToMaxBytes(rawUnified, this.maxDiffBytes);
    return {
      files,
      unifiedDiff: truncatedResult.text,
      truncated: truncatedResult.truncated,
    };
  }

  async getPlanDiff(input: GetPlanDiffInput): Promise<PlanDiffResult> {
    const gitCwd =
      input.integrationWorktreePath !== undefined &&
      input.integrationWorktreePath !== null &&
      fs.existsSync(input.integrationWorktreePath)
        ? assertExistingDirectory(input.integrationWorktreePath, 'NOT_GIT_BOUND', 'Integration worktree')
        : assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');

    const dirtySnapshotCommit = input.dirtySnapshotCommit ?? null;
    const effectiveBase = dirtySnapshotCommit ?? input.baseRef;
    const diff = await this.computeDiffBetweenRefs({
      gitCwd,
      fromRef: effectiveBase,
      toRef: input.integrationBranch,
      statOnly: input.statOnly ?? false,
    });

    return {
      baseRef: effectiveBase,
      headRef: input.integrationBranch,
      dirtySnapshotCommit,
      files: diff.files,
      unifiedDiff: diff.unifiedDiff,
      truncated: diff.truncated,
    };
  }

  async getSubtaskDiff(input: GetSubtaskDiffInput): Promise<SubtaskDiffResult> {
    const statOnly = input.statOnly ?? false;

    if (fs.existsSync(input.subtaskWorktreePath)) {
      const worktreeDir = assertExistingDirectory(
        input.subtaskWorktreePath,
        'NOT_GIT_BOUND',
        'Subtask worktree path',
      );
      const effectiveBaseCommit = await this.resolveEffectiveSubtaskBaseCommit(
        worktreeDir,
        input.baseCommit,
        input.integrationBranch,
      );
      const baselineEntries = this.loadSubtaskUntrackedBaseline(worktreeDir);
      const statusStdout = await this.execGitOrThrow(worktreeDir, [
        'status',
        '--porcelain=v1',
        '-z',
        '-uall',
      ]);
      const { unchangedBaselinePaths, nonBaselineUntrackedPaths } =
        this.partitionUntrackedBaselineStatus(
          safeRealpath(worktreeDir),
          parsePorcelainStatusZ(statusStdout),
          baselineEntries,
        );
      const subtaskGitDir = path.resolve(
        (await this.execGitOrThrow(worktreeDir, ['rev-parse', '--absolute-git-dir'])).trim(),
      );

      fs.mkdirSync(this.statePaths.worktreesDir, { recursive: true });
      const tmpDir = path.join(
        this.statePaths.worktreesDir,
        `.tmp-diff-${crypto.randomUUID()}`,
      );
      fs.mkdirSync(tmpDir, { recursive: true });
      const tempIndexPath = path.join(tmpDir, 'index');
      const diffEnv = { GIT_INDEX_FILE: tempIndexPath };

      try {
        await this.execGitOrThrow(
          worktreeDir,
          ['--git-dir', subtaskGitDir, '--work-tree', worktreeDir, 'read-tree', effectiveBaseCommit],
          'GIT_COMMAND_FAILED',
          400,
          diffEnv,
        );
        await this.stageNonBaselineChanges({
          worktreeDir,
          gitArgsPrefix: ['--git-dir', subtaskGitDir, '--work-tree', worktreeDir],
          envOverrides: diffEnv,
          unchangedBaselinePaths,
          nonBaselineUntrackedPaths,
        });
        const liveTreeSha = (
          await this.execGitOrThrow(
            worktreeDir,
            ['--git-dir', subtaskGitDir, '--work-tree', worktreeDir, 'write-tree'],
            'GIT_COMMAND_FAILED',
            400,
            diffEnv,
          )
        ).trim();

        const diff = await this.computeDiffBetweenRefs({
          gitCwd: worktreeDir,
          fromRef: effectiveBaseCommit,
          toRef: liveTreeSha,
          statOnly,
        });
        return {
          baseRef: effectiveBaseCommit,
          headRef: input.subtaskBranch,
          files: diff.files,
          unifiedDiff: diff.unifiedDiff,
          truncated: diff.truncated,
        };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // Post-GC diff against mergedCommit ?? subtaskBranch.
    let gitCwd: string | null = null;
    if (input.repoPath !== undefined && fs.existsSync(input.repoPath)) {
      gitCwd = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
    } else if (
      input.integrationWorktreePath !== undefined &&
      input.integrationWorktreePath !== null &&
      fs.existsSync(input.integrationWorktreePath)
    ) {
      gitCwd = assertExistingDirectory(
        input.integrationWorktreePath,
        'NOT_GIT_BOUND',
        'Integration worktree path',
      );
    }

    if (gitCwd === null) {
      throw new WorktreeManagerError(
        400,
        'NOT_GIT_BOUND',
        'Cannot inspect post-GC subtask diff without an existing repoPath or integrationWorktreePath.',
        { subtaskWorktreePath: input.subtaskWorktreePath },
      );
    }

    const headRef = input.mergedCommit ?? input.subtaskBranch;
    let fromRef = input.baseCommit;
    if (input.mergedCommit !== undefined && input.mergedCommit !== null) {
      if (input.mergedCommit === input.baseCommit) {
        fromRef = input.mergedCommit;
      } else {
        const parent2Check = await this.execGit(gitCwd, [
          'rev-parse',
          '--verify',
          '--quiet',
          `${input.mergedCommit}^2`,
        ]);
        if (parent2Check.ok) {
          let isDifferentSubtaskMerge = false;
          if (input.subtaskId !== undefined) {
            const subjectRes = await this.execGit(gitCwd, [
              'show',
              '-s',
              '--format=%s',
              input.mergedCommit,
            ]);
            const subject = subjectRes.ok ? subjectRes.stdout.trim() : '';
            const subjectMatch = /^merge\(subtask\): integrate (\S+) into /.exec(subject);
            if (subjectMatch?.[1] && subjectMatch[1] !== input.subtaskId) {
              isDifferentSubtaskMerge = true;
            }
          }
          if (isDifferentSubtaskMerge) {
            fromRef = input.mergedCommit;
          } else {
            const parent1Res = await this.execGit(gitCwd, [
              'rev-parse',
              '--verify',
              '--quiet',
              `${input.mergedCommit}^1`,
            ]);
            if (parent1Res.ok && parent1Res.stdout.trim().length > 0) {
              fromRef = parent1Res.stdout.trim();
            }
          }
        }
      }
    }

    const diff = await this.computeDiffBetweenRefs({
      gitCwd,
      fromRef,
      toRef: headRef,
      statOnly,
    });
    return {
      baseRef: fromRef,
      headRef,
      files: diff.files,
      unifiedDiff: diff.unifiedDiff,
      truncated: diff.truncated,
    };
  }

  private pathsOverlap(a: string, b: string): boolean {
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }

  private async mergeDirtySnapshotNetDelta(input: {
    readonly validPlanId: string;
    readonly gitTopLevel: string;
    readonly targetBranch: string;
    readonly integrationBranch: string;
    readonly dirtySnapshotCommit: string;
    readonly dirtyFiles: readonly string[];
    readonly mergeMsg: string;
  }): Promise<string> {
    const currentSym = await this.execGit(input.gitTopLevel, [
      'symbolic-ref',
      '--short',
      'HEAD',
    ]);
    const currentBranch = currentSym.ok ? currentSym.stdout.trim() : '';
    if (currentBranch !== input.targetBranch) {
      if (input.dirtyFiles.length > 0) {
        throw new WorktreeManagerError(
          409,
          'DIRTY_WORKING_TREE',
          `Main repository "${input.gitTopLevel}" is on branch "${currentBranch || 'HEAD'}" with uncommitted changes; switch to "${input.targetBranch}" or stash them before final merge.`,
          { changedFiles: input.dirtyFiles },
        );
      }
      await this.execGitOrThrow(input.gitTopLevel, ['checkout', input.targetBranch]);
    }

    const verifiedSnapshot = (
      await this.execGitOrThrow(
        input.gitTopLevel,
        ['rev-parse', '--verify', `${input.dirtySnapshotCommit}^{commit}`],
        'GIT_COMMAND_FAILED',
        400,
      )
    ).trim();

    const netChangedStdout = await this.execGitOrThrow(
      input.gitTopLevel,
      ['diff', '--name-only', '-z', verifiedSnapshot, input.integrationBranch],
      'GIT_COMMAND_FAILED',
      400,
    );
    const netChangedFiles = parseNullDelimitedStrings(netChangedStdout).map(normalizeAllowPath);

    const preHead = (
      await this.execGitOrThrow(input.gitTopLevel, ['rev-parse', '--verify', 'HEAD'])
    ).trim();

    if (netChangedFiles.length === 0) {
      return preHead;
    }

    fs.mkdirSync(this.statePaths.worktreesDir, { recursive: true });
    const tmpDir = path.join(
      this.statePaths.worktreesDir,
      `.tmp-merge-${crypto.randomUUID()}`,
    );
    fs.mkdirSync(tmpDir, { recursive: true });
    const patchPath = path.join(tmpDir, 'plan-net.patch');

    try {
      await this.execGitOrThrow(
        input.gitTopLevel,
        ['diff', '--binary', `--output=${patchPath}`, verifiedSnapshot, input.integrationBranch],
        'GIT_COMMAND_FAILED',
        400,
      );

      const normalizedDirty = input.dirtyFiles.map(normalizeAllowPath);

      // Case 1: Target repo is clean -> apply ONLY net delta S0..integrationBranch and commit.
      if (normalizedDirty.length === 0) {
        const applyRes = await this.execGit(input.gitTopLevel, [
          'apply',
          '--index',
          '--3way',
          patchPath,
        ]);
        if (!applyRes.ok) {
          const conflictFiles = await this.collectConflictFiles(input.gitTopLevel);
          const conflictDetails = [applyRes.stderr.trim(), applyRes.stdout.trim()]
            .filter((s) => s.length > 0)
            .join('\n');
          await this.execGit(input.gitTopLevel, ['reset', '--hard', preHead]);
          throw new WorktreeManagerError(
            409,
            'MERGE_CONFLICT',
            `Merge conflict while applying net plan changes from "${input.integrationBranch}" onto "${input.targetBranch}".`,
            { conflictFiles, conflictDetails },
          );
        }
        const diffCachedCheck = await this.execGit(input.gitTopLevel, [
          'diff',
          '--cached',
          '--quiet',
        ]);
        if (!diffCachedCheck.ok) {
          await this.execGitOrThrow(input.gitTopLevel, [
            ...FALLBACK_GIT_IDENTITY_ARGS,
            'commit',
            '-m',
            input.mergeMsg,
          ]);
        }
        return (
          await this.execGitOrThrow(input.gitTopLevel, ['rev-parse', '--verify', 'HEAD'])
        ).trim();
      }

      const overlapFiles = netChangedFiles.filter((planFile) =>
        normalizedDirty.some((dirtyFile) => this.pathsOverlap(planFile, dirtyFile)),
      );

      // Case 2: Disjoint dirty WIP -> safely stash WIP, apply & commit ONLY net plan delta, pop WIP untouched.
      if (overlapFiles.length === 0) {
        const preStashRes = await this.execGit(input.gitTopLevel, [
          'rev-parse',
          '--verify',
          '--quiet',
          'refs/stash',
        ]);
        const preStashRef = preStashRes.ok ? preStashRes.stdout.trim() : '';

        const stashRes = await this.execGit(input.gitTopLevel, [
          ...FALLBACK_GIT_IDENTITY_ARGS,
          'stash',
          'push',
          '--include-untracked',
          '-m',
          `agent-delegate: preserve WIP during plan ${input.validPlanId} merge`,
        ]);
        if (!stashRes.ok) {
          throw new WorktreeManagerError(
            409,
            'DIRTY_WORKING_TREE',
            `Failed to preserve uncommitted WIP while merging plan "${input.validPlanId}": ${stashRes.stderr.trim() || stashRes.stdout.trim()}`,
            { changedFiles: normalizedDirty },
          );
        }

        const postStashRes = await this.execGit(input.gitTopLevel, [
          'rev-parse',
          '--verify',
          '--quiet',
          'refs/stash',
        ]);
        const postStashRef = postStashRes.ok ? postStashRes.stdout.trim() : '';
        const didStash = postStashRef.length > 0 && postStashRef !== preStashRef;

        const restoreWip = async (): Promise<boolean> => {
          if (!didStash) {
            return true;
          }
          const popIdx = await this.execGit(input.gitTopLevel, ['stash', 'pop', '--index']);
          if (popIdx.ok) {
            return true;
          }
          const popPlain = await this.execGit(input.gitTopLevel, ['stash', 'pop']);
          return popPlain.ok;
        };

        const applyRes = await this.execGit(input.gitTopLevel, [
          'apply',
          '--index',
          '--3way',
          patchPath,
        ]);
        if (!applyRes.ok) {
          const conflictFiles = await this.collectConflictFiles(input.gitTopLevel);
          const conflictDetails = [applyRes.stderr.trim(), applyRes.stdout.trim()]
            .filter((s) => s.length > 0)
            .join('\n');
          await this.execGit(input.gitTopLevel, ['reset', '--hard', preHead]);
          await restoreWip();
          throw new WorktreeManagerError(
            409,
            'MERGE_CONFLICT',
            `Merge conflict while applying net plan changes from "${input.integrationBranch}" onto "${input.targetBranch}". Your uncommitted WIP has been preserved.`,
            { conflictFiles, conflictDetails },
          );
        }

        const diffCachedCheck = await this.execGit(input.gitTopLevel, [
          'diff',
          '--cached',
          '--quiet',
        ]);
        if (!diffCachedCheck.ok) {
          await this.execGitOrThrow(input.gitTopLevel, [
            ...FALLBACK_GIT_IDENTITY_ARGS,
            'commit',
            '-m',
            input.mergeMsg,
          ]);
        }

        const mergedHead = (
          await this.execGitOrThrow(input.gitTopLevel, ['rev-parse', '--verify', 'HEAD'])
        ).trim();

        const restored = await restoreWip();
        if (!restored) {
          await this.execGit(input.gitTopLevel, ['reset', '--hard', preHead]);
          await restoreWip();
          throw new WorktreeManagerError(
            409,
            'MERGE_CONFLICT',
            `Restoring uncommitted WIP after applying plan "${input.validPlanId}" conflicted; commit or \`git stash push -u\` your WIP before retrying final merge.`,
            { conflictFiles: normalizedDirty },
          );
        }

        return mergedHead;
      }

      // Case 3: Overlapping dirty WIP -> apply net delta onto working tree only if cleanly applicable
      // without committing user WIP; otherwise leave working tree untouched with actionable guidance.
      const checkRes = await this.execGit(input.gitTopLevel, ['apply', '--check', patchPath]);
      if (!checkRes.ok) {
        const conflictDetails = [checkRes.stderr.trim(), checkRes.stdout.trim()]
          .filter((s) => s.length > 0)
          .join('\n');
        throw new WorktreeManagerError(
          409,
          'MERGE_CONFLICT',
          `Uncommitted edits in ${overlapFiles.join(', ')} conflict with net plan changes from "${input.integrationBranch}". Commit or run \`git stash push -u\` on your local edits before retrying final merge.`,
          { conflictFiles: overlapFiles, conflictDetails },
        );
      }

      await this.execGitOrThrow(
        input.gitTopLevel,
        ['apply', patchPath],
        'MERGE_CONFLICT',
        409,
      );
      return preHead;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  async mergeIntegrationToTarget(
    input: MergeIntegrationToTargetInput,
  ): Promise<MergeIntegrationToTargetResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const targetBranch = validateGitBranchName(
      input.targetBranch,
      'targetBranch',
      'INVALID_TARGET_BRANCH',
    );
    const integrationBranch = validateGitBranchName(
      input.integrationBranch,
      'integrationBranch',
      'INVALID_PATH',
    );
    const strategy: MergeStrategy = input.strategy ?? 'merge_commit';

    return this.withPlanLock(validPlanId, async () => {
      const repoState = await this.inspectRepoState(input.repoPath, targetBranch);
      const mergeMsg =
        input.commitMessage ?? `merge(plan): integrate ${integrationBranch} into ${targetBranch}`;

      let mergedCommit: string;
      if (
        input.dirtySnapshotCommit !== undefined &&
        input.dirtySnapshotCommit !== null &&
        input.dirtySnapshotCommit.trim().length > 0
      ) {
        mergedCommit = await this.mergeDirtySnapshotNetDelta({
          validPlanId,
          gitTopLevel: repoState.gitTopLevel,
          targetBranch,
          integrationBranch,
          dirtySnapshotCommit: input.dirtySnapshotCommit.trim(),
          dirtyFiles: repoState.changedFiles,
          mergeMsg,
        });
      } else {
        if (repoState.changedFiles.length > 0) {
          throw new WorktreeManagerError(
            409,
            'DIRTY_WORKING_TREE',
            `Main repository "${repoState.gitTopLevel}" has uncommitted changes (${repoState.changedFiles.length} file(s)); commit or stash them before final merge.`,
            { changedFiles: repoState.changedFiles },
          );
        }

        const currentSym = await this.execGit(repoState.gitTopLevel, [
          'symbolic-ref',
          '--short',
          'HEAD',
        ]);
        if (!currentSym.ok || currentSym.stdout.trim() !== targetBranch) {
          await this.execGitOrThrow(repoState.gitTopLevel, ['checkout', targetBranch]);
        }

        if (strategy === 'merge_commit') {
          const mergeRes = await this.execGit(repoState.gitTopLevel, [
            ...FALLBACK_GIT_IDENTITY_ARGS,
            'merge',
            '--no-ff',
            integrationBranch,
            '-m',
            mergeMsg,
          ]);
          if (!mergeRes.ok) {
            const conflictFiles = await this.collectConflictFiles(repoState.gitTopLevel);
            const conflictDetails = [mergeRes.stderr.trim(), mergeRes.stdout.trim()]
              .filter((s) => s.length > 0)
              .join('\n');
            await this.execGit(repoState.gitTopLevel, ['merge', '--abort']);
            throw new WorktreeManagerError(
              409,
              'MERGE_CONFLICT',
              `Merge conflict while merging "${integrationBranch}" into "${targetBranch}".`,
              { conflictFiles, conflictDetails },
            );
          }
        } else if (strategy === 'squash') {
          const squashRes = await this.execGit(repoState.gitTopLevel, [
            'merge',
            '--squash',
            integrationBranch,
          ]);
          if (!squashRes.ok) {
            const conflictFiles = await this.collectConflictFiles(repoState.gitTopLevel);
            const conflictDetails = [squashRes.stderr.trim(), squashRes.stdout.trim()]
              .filter((s) => s.length > 0)
              .join('\n');
            await this.execGit(repoState.gitTopLevel, ['reset', '--hard', 'HEAD']);
            throw new WorktreeManagerError(
              409,
              'MERGE_CONFLICT',
              `Squash merge conflict while merging "${integrationBranch}" into "${targetBranch}".`,
              { conflictFiles, conflictDetails },
            );
          }
          const diffCachedCheck = await this.execGit(repoState.gitTopLevel, [
            'diff',
            '--cached',
            '--quiet',
          ]);
          if (!diffCachedCheck.ok) {
            await this.execGitOrThrow(repoState.gitTopLevel, [
              ...FALLBACK_GIT_IDENTITY_ARGS,
              'commit',
              '-m',
              mergeMsg,
            ]);
          }
        } else {
          const ffRes = await this.execGit(repoState.gitTopLevel, [
            'merge',
            '--ff-only',
            integrationBranch,
          ]);
          if (!ffRes.ok) {
            const conflictDetails = [ffRes.stderr.trim(), ffRes.stdout.trim()]
              .filter((s) => s.length > 0)
              .join('\n');
            throw new WorktreeManagerError(
              409,
              'MERGE_CONFLICT',
              `Fast-forward merge failed for "${integrationBranch}" into "${targetBranch}": ${conflictDetails}`,
              { conflictFiles: [], conflictDetails },
            );
          }
        }

        mergedCommit = (
          await this.execGitOrThrow(repoState.gitTopLevel, ['rev-parse', '--verify', 'HEAD'])
        ).trim();
      }

      let cleanedWorktreePaths: readonly string[] = [];
      if (input.cleanupWorktrees !== false) {
        const cleanup = await this.cleanupPlanWorktreesUnlocked({
          planId: validPlanId,
          repoPath: repoState.gitTopLevel,
          integrationWorktreePath: input.integrationWorktreePath,
          integrationBranch,
        });
        cleanedWorktreePaths = cleanup.cleanedWorktreePaths;
      }

      return {
        mergedCommit,
        targetBranch,
        cleanedWorktreePaths,
      };
    });
  }

  private async runPrCommandDefault(invocation: PrCommandInvocation): Promise<PrCommandResult> {
    try {
      const { stdout, stderr } = await execFileAsync(
        invocation.command,
        [...invocation.args],
        {
          cwd: invocation.cwd,
          env: invocation.env,
          encoding: 'utf8',
          maxBuffer: GIT_MAX_BUFFER_BYTES,
          timeout: this.commandTimeoutMs,
          killSignal: 'SIGKILL',
        },
      );
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      const execErr = err as {
        code?: unknown;
        stdout?: unknown;
        stderr?: unknown;
      };
      if (execErr.code === 'ENOENT') {
        throw err;
      }
      const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
      return {
        exitCode,
        stdout: typeof execErr.stdout === 'string' ? execErr.stdout : '',
        stderr: typeof execErr.stderr === 'string' ? execErr.stderr : '',
      };
    }
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<CreatePullRequestResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const integrationBranch = validateGitBranchName(
      input.integrationBranch,
      'integrationBranch',
      'INVALID_PATH',
    );
    const baseBranch = validateGitBranchName(
      input.baseBranch,
      'baseBranch',
      'INVALID_TARGET_BRANCH',
    );
    const remote = validateGitRefComponent(input.remote ?? 'origin', 'remote', 'PR_CREATION_FAILED');
    const draft = input.draft ?? false;
    const runner = input.commandRunner ?? this.defaultPrRunner ?? ((inv) => this.runPrCommandDefault(inv));

    return this.withPlanLock(validPlanId, async () => {
      const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
      const topLevelRes = await this.execGit(validRepoDir, ['rev-parse', '--show-toplevel']);
      if (!topLevelRes.ok || topLevelRes.stdout.trim().length === 0) {
        throw new WorktreeManagerError(
          400,
          'NOT_GIT_BOUND',
          `Directory is not inside a Git repository: ${validRepoDir}`,
        );
      }
      const gitTopLevel = path.resolve(topLevelRes.stdout.trim());

      const branchCheck = await this.execGit(gitTopLevel, [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/heads/${integrationBranch}`,
      ]);
      if (!branchCheck.ok) {
        throw new WorktreeManagerError(
          400,
          'PR_CREATION_FAILED',
          `Integration branch "${integrationBranch}" does not exist.`,
          { integrationBranch },
        );
      }

      if (input.commandRunner === undefined && this.defaultPrRunner === undefined) {
        const remoteCheck = await this.execGit(gitTopLevel, ['remote', 'get-url', remote]);
        if (!remoteCheck.ok) {
          throw new WorktreeManagerError(
            400,
            'PR_CREATION_FAILED',
            `Git remote "${remote}" is not configured for "${gitTopLevel}".`,
            { remote, stderr: remoteCheck.stderr.trim() },
          );
        }
      }

      const scrubbedEnv = buildScrubbedEnv();
      const pushArgs = [
        '--no-optional-locks',
        '-c',
        'core.quotepath=false',
        '-C',
        gitTopLevel,
        'push',
        '-u',
        remote,
        integrationBranch,
      ];
      let pushRes: PrCommandResult;
      try {
        pushRes = await runner({
          command: 'git',
          args: pushArgs,
          cwd: gitTopLevel,
          env: scrubbedEnv,
        });
      } catch (err) {
        const errno = getErrnoCode(err);
        throw new WorktreeManagerError(
          errno === 'ENOENT' ? 400 : 502,
          'PR_CREATION_FAILED',
          `Failed to invoke git push: ${err instanceof Error ? err.message : String(err)}`,
          { remote, integrationBranch },
          { cause: err },
        );
      }

      if (pushRes.exitCode !== 0) {
        const combined = `${pushRes.stderr}\n${pushRes.stdout}`.trim();
        const isMissingRemote =
          /does not appear to be a git repository|No configured push destination/i.test(combined);
        throw new WorktreeManagerError(
          isMissingRemote ? 400 : 502,
          'PR_CREATION_FAILED',
          `git push to "${remote}" failed (exit ${pushRes.exitCode})${combined.length > 0 ? `: ${combined}` : ''}`,
          { remote, integrationBranch, exitCode: pushRes.exitCode, stderr: pushRes.stderr.trim() },
        );
      }

      const ghArgs = [
        'pr',
        'create',
        '--base',
        baseBranch,
        '--head',
        integrationBranch,
        '--title',
        input.title,
        '--body',
        input.body,
        ...(draft ? ['--draft'] : []),
      ];
      const commandRan = `gh ${ghArgs.join(' ')}`;

      let ghRes: PrCommandResult;
      try {
        ghRes = await runner({
          command: 'gh',
          args: ghArgs,
          cwd: gitTopLevel,
          env: scrubbedEnv,
        });
      } catch (err) {
        const errno = getErrnoCode(err);
        const statusCode = errno === 'ENOENT' ? 400 : 502;
        throw new WorktreeManagerError(
          statusCode,
          'PR_CREATION_FAILED',
          errno === 'ENOENT'
            ? 'GitHub CLI ("gh") is not installed or not found on PATH.'
            : `Failed to execute gh CLI: ${err instanceof Error ? err.message : String(err)}`,
          { commandRan, errno },
          { cause: err },
        );
      }

      if (ghRes.exitCode !== 0) {
        const combined = `${ghRes.stderr}\n${ghRes.stdout}`.trim();
        throw new WorktreeManagerError(
          502,
          'PR_CREATION_FAILED',
          `gh pr create failed (exit ${ghRes.exitCode})${combined.length > 0 ? `: ${combined}` : ''}`,
          { commandRan, exitCode: ghRes.exitCode, stderr: ghRes.stderr.trim() },
        );
      }

      const urlMatch = /https?:\/\/\S+/.exec(ghRes.stdout);
      const prUrl = urlMatch ? urlMatch[0] : null;
      const numMatch = prUrl !== null ? /\/(?:pull|merge_requests)\/(\d+)/.exec(prUrl) : null;
      const parsedNumber = numMatch?.[1] !== undefined ? Number.parseInt(numMatch[1], 10) : null;
      const prNumber =
        parsedNumber !== null && Number.isSafeInteger(parsedNumber) && parsedNumber > 0
          ? parsedNumber
          : null;

      let cleanedWorktreePaths: readonly string[] = [];
      if (input.cleanupWorktrees === true) {
        const cleanup = await this.cleanupPlanWorktreesUnlocked({
          planId: validPlanId,
          repoPath: gitTopLevel,
          integrationBranch,
        });
        cleanedWorktreePaths = cleanup.cleanedWorktreePaths;
      }

      return {
        headBranch: integrationBranch,
        baseBranch,
        remote,
        prUrl,
        prNumber,
        commandRan,
        cleanedWorktreePaths,
      };
    });
  }

  private async removeWorktreeAndBranchBestEffort(
    repoPath: string,
    worktreePath: string,
    branchName: string | null,
  ): Promise<boolean> {
    const resolvedWorktree = path.resolve(worktreePath);
    const realWorktree = safeRealpath(resolvedWorktree);
    let removed = fs.existsSync(resolvedWorktree);

    const worktreeListRes = await this.execGit(repoPath, ['worktree', 'list', '--porcelain']);
    const isRegistered =
      worktreeListRes.ok &&
      parseWorktreeListPorcelain(worktreeListRes.stdout).some(
        (entry) => safeRealpath(entry.worktreePath) === realWorktree,
      );

    if (isRegistered) {
      removed = true;
      await this.execGit(repoPath, ['worktree', 'remove', '--force', resolvedWorktree]);
    }

    if (fs.existsSync(resolvedWorktree)) {
      removed = true;
      fs.rmSync(resolvedWorktree, { recursive: true, force: true });
    }

    // Delete the branch immediately after removing the worktree (before `worktree prune`)
    // so concurrent read-only `verifyAllowPaths` checks see the smallest possible window
    // where the branch exists without a registered worktree checkout.
    if (branchName !== null && branchName.length > 0) {
      await this.execGit(repoPath, ['branch', '-D', branchName]);
    }

    await this.execGit(repoPath, ['worktree', 'prune']);

    return removed;
  }

  private pruneEmptyPlanSubtaskDir(planId: string): void {
    const planSubtaskDir = path.join(this.statePaths.subtaskWorktreesDir, planId);
    assertPathContained(this.statePaths.subtaskWorktreesDir, planSubtaskDir);
    if (!fs.existsSync(planSubtaskDir)) {
      return;
    }
    try {
      const entries = fs.readdirSync(planSubtaskDir);
      if (entries.length === 0) {
        fs.rmdirSync(planSubtaskDir);
      }
    } catch {
      // Directory already removed or non-empty due to concurrent sibling; ignore safely.
    }
  }

  private async cleanupSubtaskWorktreeUnlocked(
    input: CleanupSubtaskWorktreeInput,
  ): Promise<CleanupWorktreesResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const validSubtaskId = validateSafeEntityId(input.subtaskId, 'subtaskId');
    const subtaskBranch = validateGitBranchName(input.subtaskBranch, 'subtaskBranch', 'INVALID_PATH');
    const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
    const resolvedPath = path.resolve(input.subtaskWorktreePath);

    this.deleteSubtaskUntrackedBaseline(validPlanId, validSubtaskId);
    const removed = await this.removeWorktreeAndBranchBestEffort(
      validRepoDir,
      resolvedPath,
      subtaskBranch,
    );
    this.pruneEmptyPlanSubtaskDir(validPlanId);

    return {
      cleanedWorktreePaths: removed ? [resolvedPath] : [],
    };
  }

  async cleanupSubtaskWorktree(
    input: CleanupSubtaskWorktreeInput,
  ): Promise<CleanupWorktreesResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    return this.withPlanLock(validPlanId, () => this.cleanupSubtaskWorktreeUnlocked(input));
  }

  private async cleanupPlanWorktreesUnlocked(
    input: CleanupPlanWorktreesInput,
  ): Promise<CleanupWorktreesResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
    const integrationBranch = validateGitBranchName(
      input.integrationBranch ?? `integration/${validPlanId}`,
      'integrationBranch',
      'INVALID_PATH',
    );
    const integrationWorktreePath = path.resolve(
      input.integrationWorktreePath ?? resolveIntegrationWorktreeDir(this.statePaths, validPlanId),
    );
    const planSubtasksRoot = path.join(this.statePaths.subtaskWorktreesDir, validPlanId);
    assertPathContained(this.statePaths.subtaskWorktreesDir, planSubtasksRoot);
    const realPlanSubtasksRoot = safeRealpath(planSubtasksRoot);

    const subtaskTargets = new Map<string, string | null>();
    for (const item of input.subtaskWorktrees ?? []) {
      subtaskTargets.set(path.resolve(item.subtaskWorktreePath), item.subtaskBranch);
    }

    const worktreeListRes = await this.execGit(validRepoDir, ['worktree', 'list', '--porcelain']);
    if (worktreeListRes.ok) {
      for (const entry of parseWorktreeListPorcelain(worktreeListRes.stdout)) {
        const resolvedEntry = path.resolve(entry.worktreePath);
        const realEntry = safeRealpath(resolvedEntry);
        const branchName = entry.branchRef?.startsWith('refs/heads/')
          ? entry.branchRef.slice('refs/heads/'.length)
          : null;
        if (
          isSameOrInsideDir(realPlanSubtasksRoot, realEntry) &&
          realEntry !== realPlanSubtasksRoot
        ) {
          subtaskTargets.set(resolvedEntry, branchName);
        } else if (branchName !== null && branchName.startsWith(`subtask/${validPlanId}/`)) {
          subtaskTargets.set(resolvedEntry, branchName);
        }
      }
    }

    if (fs.existsSync(planSubtasksRoot)) {
      for (const dirent of fs.readdirSync(planSubtasksRoot, { withFileTypes: true })) {
        if (dirent.isDirectory()) {
          const dirPath = path.resolve(planSubtasksRoot, dirent.name);
          if (!subtaskTargets.has(dirPath)) {
            subtaskTargets.set(dirPath, `subtask/${validPlanId}/${dirent.name}`);
          }
        }
      }
    }

    const cleanedSet = new Set<string>();

    for (const [subPath, subBranch] of subtaskTargets.entries()) {
      const removed = await this.removeWorktreeAndBranchBestEffort(validRepoDir, subPath, subBranch);
      if (removed) {
        cleanedSet.add(subPath);
      }
    }

    // Delete any remaining subtask branches for this plan even if their worktree was already gone.
    const subtaskBranchesRes = await this.execGit(validRepoDir, [
      'for-each-ref',
      '--format=%(refname:short)',
      `refs/heads/subtask/${validPlanId}/`,
    ]);
    if (subtaskBranchesRes.ok) {
      for (const branchLine of subtaskBranchesRes.stdout.split(/\r?\n/)) {
        const trimmed = branchLine.trim();
        if (trimmed.length > 0) {
          await this.execGit(validRepoDir, ['branch', '-D', trimmed]);
        }
      }
    }

    this.deletePlanUntrackedBaselines(validPlanId);
    this.pruneEmptyPlanSubtaskDir(validPlanId);

    const removedIntegration = await this.removeWorktreeAndBranchBestEffort(
      validRepoDir,
      integrationWorktreePath,
      integrationBranch,
    );
    if (removedIntegration) {
      cleanedSet.add(integrationWorktreePath);
    }

    await this.execGit(validRepoDir, ['worktree', 'prune']);

    return {
      cleanedWorktreePaths: [...cleanedSet],
    };
  }

  async cleanupPlanWorktrees(input: CleanupPlanWorktreesInput): Promise<CleanupWorktreesResult> {
    const validPlanId = validateSafeEntityId(input.planId, 'planId');
    return this.withPlanLock(validPlanId, () => this.cleanupPlanWorktreesUnlocked(input));
  }
}
