import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  EntityIdSchema,
  type FileContentResponse,
  type FileGitStatus,
  type FilePreviewSourceRoot,
  type FileSearchEntry,
  type FileSearchResponse,
  type FileTreeEntry,
  type FileTreeResponse,
  type Workspace,
} from '@agent-delegate/contracts';
import { getErrnoCode, type StatePaths } from '../config/index.js';
import type { ChannelsRepository, MessagesRepository } from '../db/repositories/channels.js';
import type {
  ExecutionPlansRepository,
  SubtaskRunsRepository,
  SubtasksRepository,
} from '../db/repositories/plans.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { WorktreeSnapshotsRepository } from '../db/repositories/worktree-snapshots.js';
import { isPlanNonTerminalActiveStatus } from '../domain/plan/plan-readiness.js';
import type { DiffRevertService } from '../planner/diff-revert-service.js';
import type { WorktreeManager } from '../planner/worktree-manager.js';
import { DaemonServiceError } from './service-errors.js';

const MAX_FULL_READ_BYTES = 1024 * 1024; // 1 MiB
const TRUNCATED_TEXT_BYTES = 256 * 1024; // 256 KiB
const BINARY_SNIFF_BYTES = 8 * 1024; // 8 KiB
const MAX_HASH_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_RAW_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
const FOLDER_SEARCH_MAX_ENTRIES = 20_000;
const FOLDER_SEARCH_BUDGET_MS = 1_500;
const DRIVER_PROCESS_RUN_ID_SUFFIXES = ['', '_appsrv', '_serve'] as const;

export const BUILTIN_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.turbo',
  'coverage',
  '.venv',
  '__pycache__',
  '.cache',
]);

const SAFE_IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const KNOWN_TEXT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.md': 'text/markdown; charset=utf-8',
  '.mdx': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.mts': 'text/typescript; charset=utf-8',
  '.cts': 'text/typescript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonc': 'application/json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.scss': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.bash': 'text/x-shellscript; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

const KNOWN_BINARY_EXTS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.rar',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.sqlite',
  '.db',
  '.mp4',
  '.mp3',
  '.mov',
  '.avi',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
]);

const SENSITIVE_EXTERNAL_FILENAMES: ReadonlySet<string> = new Set([
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  'credentials',
  'credentials.json',
  'service-account.json',
]);

const SENSITIVE_EXTERNAL_EXTS: ReadonlySet<string> = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.kdbx',
]);

export interface WorkspaceFileServiceOptions {
  readonly statePaths: StatePaths;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo?: ChannelsRepository;
  readonly messagesRepo?: MessagesRepository;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly subtasksRepo?: Pick<SubtasksRepository, 'findById'>;
  readonly subtaskRunsRepo?: Pick<SubtaskRunsRepository, 'listByProcessRunIds'>;
  readonly worktreeSnapshotsRepo?: WorktreeSnapshotsRepository;
  readonly worktreeManager?: WorktreeManager;
  readonly diffRevert?: Pick<DiffRevertService, 'getScopedDiff'>;
  readonly getActiveReferencedPaths?: (input: {
    readonly workspaceId: string;
    readonly channelId: string;
  }) => ReadonlySet<string>;
  readonly userHomeDir?: string;
}

export interface EffectiveRootContext {
  readonly effectiveRoot: string | null;
  readonly sourceRoot?: FilePreviewSourceRoot;
  readonly degraded?: boolean;
}

export interface RawWorkspaceImageResult {
  readonly buffer: Buffer;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

export function stripWindowsVerbatimPrefix(rawPath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(rawPath)) {
    return `\\\\${rawPath.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (rawPath.startsWith('\\\\?\\')) {
    return rawPath.slice('\\\\?\\'.length);
  }
  return rawPath;
}

function stripFileScheme(raw: string): string {
  const trimmed = raw.trim();
  if (!/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed);
    let pathname = decodeURIComponent(url.pathname);
    // On Windows `file:///D:/foo` yields `/D:/foo`
    if (/^\/[A-Za-z]:\//.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname;
  } catch {
    return trimmed.replace(/^file:\/\/\/?/i, '');
  }
}

function isWindowsLikeAbsolute(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

function isAbsoluteInput(p: string): boolean {
  return path.isAbsolute(p) || isWindowsLikeAbsolute(p);
}

/**
 * Resolves the canonical path for an existing or non-existing path by walking up to the
 * nearest existing ancestor and running `realpathSync.native` on it.
 */
export function resolveCanonicalPath(targetPath: string): string {
  const resolved = stripWindowsVerbatimPrefix(path.resolve(targetPath));
  try {
    return stripWindowsVerbatimPrefix(fs.realpathSync.native(resolved));
  } catch {
    // Walk up to nearest existing ancestor to canonicalize symlinks / drive casing on Windows.
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = stripWindowsVerbatimPrefix(fs.realpathSync.native(current));
        return stripWindowsVerbatimPrefix(path.join(realAncestor, ...trailing));
      } catch {
        // Keep walking upward.
      }
    }
  }
}

export function normalizeComparablePath(p: string): string {
  const normalized = toPosix(stripWindowsVerbatimPrefix(path.resolve(p))).replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizeComparablePath(candidatePath);
  const normRoot = normalizeComparablePath(rootPath);
  if (normCandidate === normRoot) {
    return true;
  }
  return normCandidate.startsWith(`${normRoot}/`);
}

function toRelativePosixPath(candidatePath: string, rootPath: string): string {
  const rel = path.relative(rootPath, candidatePath);
  return toPosix(rel).replace(/^\.\//, '');
}

export function isSensitiveDeniedPath(
  canonicalPath: string,
  options: { readonly statePaths: StatePaths; readonly userHomeDir?: string },
): boolean {
  const norm = normalizeComparablePath(canonicalPath);
  const stateDirNorm = normalizeComparablePath(resolveCanonicalPath(options.statePaths.stateDir));
  const worktreesDirNorm = normalizeComparablePath(
    resolveCanonicalPath(options.statePaths.worktreesDir),
  );

  // 1. Block daemon stateDir EXCEPT worktreesDir
  if (
    (norm === stateDirNorm || norm.startsWith(`${stateDirNorm}/`)) &&
    norm !== worktreesDirNorm &&
    !norm.startsWith(`${worktreesDirNorm}/`)
  ) {
    return true;
  }

  // 2. Block sensitive home credential directories & files
  const homeDir = options.userHomeDir ?? os.homedir();
  if (homeDir) {
    const homeNorm = normalizeComparablePath(resolveCanonicalPath(homeDir));
    const deniedHomeSubdirs = [
      `${homeNorm}/.ssh`,
      `${homeNorm}/.aws`,
      `${homeNorm}/.gnupg`,
      `${homeNorm}/.kube`,
      `${homeNorm}/.docker`,
      `${homeNorm}/appdata/roaming/microsoft/credentials`,
      `${homeNorm}/appdata/roaming/microsoft/protect`,
      `${homeNorm}/appdata/local/google/chrome/user data`,
      `${homeNorm}/appdata/local/microsoft/edge/user data`,
      `${homeNorm}/library/keychains`,
    ];
    for (const sub of deniedHomeSubdirs) {
      if (norm === sub || norm.startsWith(`${sub}/`)) {
        return true;
      }
    }
  }

  // 3. System credential stores
  const systemDeniedPrefixes = [
    '/etc/shadow',
    '/etc/sudoers',
    '/etc/gshadow',
    '/etc/ssl/private',
    'c:/windows/system32/config/sam',
    'c:/windows/system32/config/security',
    'c:/windows/system32/config/system',
  ];
  for (const prefix of systemDeniedPrefixes) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  // 4. Sensitive basenames & extensions (.env*, private keys)
  const segments = norm.split('/').filter((s) => s.length > 0);
  const basename = segments[segments.length - 1]?.toLowerCase() ?? '';
  if (/^\.env(\..+)?$/i.test(basename)) {
    return true;
  }
  if (SENSITIVE_EXTERNAL_FILENAMES.has(basename)) {
    return true;
  }
  const ext = path.extname(basename).toLowerCase();
  if (SENSITIVE_EXTERNAL_EXTS.has(ext)) {
    return true;
  }

  return false;
}

function detectMimeType(filePath: string, isBinary: boolean): string {
  const ext = path.extname(filePath).toLowerCase();
  if (SAFE_IMAGE_MIME_BY_EXT[ext] !== undefined) {
    return SAFE_IMAGE_MIME_BY_EXT[ext];
  }
  if (!isBinary && KNOWN_TEXT_MIME_BY_EXT[ext] !== undefined) {
    return KNOWN_TEXT_MIME_BY_EXT[ext];
  }
  return isBinary ? 'application/octet-stream' : 'text/plain; charset=utf-8';
}

function hasNullByte(buf: Buffer): boolean {
  return buf.includes(0);
}

function countLinesInBuffer(buf: Buffer): number {
  if (buf.length === 0) {
    return 0;
  }
  let newlines = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      newlines += 1;
    }
  }
  return buf[buf.length - 1] === 0x0a ? newlines : newlines + 1;
}

function countLinesFromFd(fd: number, sizeBytes: number): number {
  if (sizeBytes <= 0) {
    return 0;
  }
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let newlines = 0;
  let lastByte = -1;
  let position = 0;
  while (position < sizeBytes) {
    const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, sizeBytes - position), position);
    if (n <= 0) {
      break;
    }
    for (let i = 0; i < n; i += 1) {
      if (chunk[i] === 0x0a) {
        newlines += 1;
      }
    }
    lastByte = chunk[n - 1]!;
    position += n;
  }
  if (position === 0) {
    return 0;
  }
  return lastByte === 0x0a ? newlines : newlines + 1;
}

function mapFsErrorToDaemonError(err: unknown, contextLabel: string): DaemonServiceError {
  if (err instanceof DaemonServiceError) {
    return err;
  }
  const code = getErrnoCode(err);
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new DaemonServiceError(404, 'FILE_NOT_FOUND', `${contextLabel} does not exist.`);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new DaemonServiceError(
      403,
      'FILE_PERMISSION_DENIED',
      `Permission denied accessing ${contextLabel}.`,
    );
  }
  if (code === 'ELOOP') {
    return new DaemonServiceError(
      400,
      'SYMLINK_REJECTED',
      `Symlink loop encountered for ${contextLabel}.`,
    );
  }
  return new DaemonServiceError(400, 'INVALID_PATH', `Failed to access ${contextLabel}.`);
}

function assertNoSymlinksAlongSegments(
  rootDir: string,
  segments: readonly string[],
  displayLabel: string,
): void {
  let cur = rootDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new DaemonServiceError(
          400,
          'SYMLINK_REJECTED',
          `Symlink or junction segment is not allowed: "${displayLabel}".`,
        );
      }
    } catch (err) {
      if (err instanceof DaemonServiceError) {
        throw err;
      }
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw mapFsErrorToDaemonError(err, `"${displayLabel}"`);
    }
  }
}

function assertNoSymlinksAlongAbsolutePath(rawAbs: string, displayLabel: string): void {
  const resolvedAbs = stripWindowsVerbatimPrefix(path.resolve(rawAbs));
  const tempRoot = stripWindowsVerbatimPrefix(path.resolve(os.tmpdir()));
  const canonicalTempRoot = resolveCanonicalPath(tempRoot);
  if (isPathInsideRoot(resolvedAbs, tempRoot)) {
    const rel = toRelativePosixPath(resolvedAbs, tempRoot);
    const segs = rel.split('/').filter((s) => s.length > 0);
    assertNoSymlinksAlongSegments(tempRoot, segs, displayLabel);
    return;
  }
  if (isPathInsideRoot(resolvedAbs, canonicalTempRoot)) {
    const rel = toRelativePosixPath(resolvedAbs, canonicalTempRoot);
    const segs = rel.split('/').filter((s) => s.length > 0);
    assertNoSymlinksAlongSegments(canonicalTempRoot, segs, displayLabel);
    return;
  }

  const parsed = path.parse(resolvedAbs);
  const rest = resolvedAbs.slice(parsed.root.length);
  const segs = rest.split(/[\\/]+/).filter((s) => s.length > 0);
  let cur = parsed.root;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    if (process.platform === 'darwin' && (cur === '/tmp' || cur === '/var' || cur === '/etc')) {
      continue;
    }
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new DaemonServiceError(
          400,
          'SYMLINK_REJECTED',
          `Symlink or junction segment is not allowed: "${displayLabel}".`,
        );
      }
    } catch (err) {
      if (err instanceof DaemonServiceError) {
        throw err;
      }
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw mapFsErrorToDaemonError(err, `"${displayLabel}"`);
    }
  }
}

function findMatchingRootPrefix(
  rawAbs: string,
  effectiveRoot: string,
): { readonly prefix: string; readonly tailSegments: readonly string[] } | null {
  if (isPathInsideRoot(rawAbs, effectiveRoot)) {
    const rawRel = toRelativePosixPath(rawAbs, effectiveRoot);
    const tailSegments = rawRel.split('/').filter((s) => s.length > 0);
    return { prefix: effectiveRoot, tailSegments };
  }

  const normRoot = normalizeComparablePath(effectiveRoot);
  const parsed = path.parse(rawAbs);
  const rest = rawAbs.slice(parsed.root.length);
  const segs = rest.split(/[\\/]+/).filter((s) => s.length > 0);
  let cur = parsed.root;
  for (let i = 0; i <= segs.length; i += 1) {
    if (i > 0) {
      cur = path.join(cur, segs[i - 1]!);
    }
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return null;
      }
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return null;
      }
      throw mapFsErrorToDaemonError(err, `"${rawAbs}"`);
    }
    if (normalizeComparablePath(resolveCanonicalPath(cur)) === normRoot) {
      return { prefix: cur, tailSegments: segs.slice(i) };
    }
  }
  return null;
}

function computeFileSha256(filePath: string, stat: fs.Stats): string {
  const hash = createHash('sha256');
  if (stat.size <= MAX_HASH_BYTES) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
        hash.update(chunk.subarray(0, bytesRead));
      }
    } finally {
      fs.closeSync(fd);
    }
    return hash.digest('hex');
  }
  // For very large files (>10 MiB), hash the first 256 KiB + size + mtimeMs for fast change detection.
  const fd = fs.openSync(filePath, 'r');
  try {
    const head = Buffer.allocUnsafe(TRUNCATED_TEXT_BYTES);
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    hash.update(head.subarray(0, bytesRead));
    hash.update(`:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function scoreSearchMatch(relativePath: string, queryLower: string): number {
  if (queryLower.length === 0) {
    return 1;
  }
  const lower = relativePath.toLowerCase();
  const base = path.posix.basename(lower);
  if (base === queryLower) {
    return 1000;
  }
  if (base.startsWith(queryLower)) {
    return 800 - base.length;
  }
  if (base.includes(queryLower)) {
    return 600 - base.indexOf(queryLower);
  }
  const pathIdx = lower.indexOf(queryLower);
  if (pathIdx >= 0) {
    return 400 - pathIdx;
  }
  // Subsequence fuzzy match
  let qi = 0;
  let score = 200;
  for (let i = 0; i < lower.length && qi < queryLower.length; i += 1) {
    if (lower[i] === queryLower[qi]) {
      qi += 1;
    } else {
      score -= 1;
    }
  }
  return qi === queryLower.length ? Math.max(1, score) : 0;
}

export class WorkspaceFileService {
  private readonly statePaths: StatePaths;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly channelsRepo: ChannelsRepository | undefined;
  private readonly messagesRepo: MessagesRepository | undefined;
  private readonly executionPlansRepo: ExecutionPlansRepository | undefined;
  private readonly subtasksRepo: Pick<SubtasksRepository, 'findById'> | undefined;
  private readonly subtaskRunsRepo: Pick<SubtaskRunsRepository, 'listByProcessRunIds'> | undefined;
  private readonly worktreeSnapshotsRepo: WorktreeSnapshotsRepository | undefined;
  private readonly worktreeManager: WorktreeManager | undefined;
  private readonly diffRevert: Pick<DiffRevertService, 'getScopedDiff'> | undefined;
  private readonly getActiveReferencedPaths:
    | ((input: { readonly workspaceId: string; readonly channelId: string }) => ReadonlySet<string>)
    | undefined;
  private readonly userHomeDir: string | undefined;

  constructor(options: WorkspaceFileServiceOptions) {
    this.statePaths = options.statePaths;
    this.workspacesRepo = options.workspacesRepo;
    this.channelsRepo = options.channelsRepo;
    this.messagesRepo = options.messagesRepo;
    this.executionPlansRepo = options.executionPlansRepo;
    this.subtasksRepo = options.subtasksRepo;
    this.subtaskRunsRepo = options.subtaskRunsRepo;
    this.worktreeSnapshotsRepo = options.worktreeSnapshotsRepo;
    this.worktreeManager = options.worktreeManager;
    this.diffRevert = options.diffRevert;
    this.getActiveReferencedPaths = options.getActiveReferencedPaths;
    this.userHomeDir = options.userHomeDir;
  }

  private requireWorkspace(workspaceId: string): Workspace {
    const parsed = EntityIdSchema.safeParse(workspaceId);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid workspace id "${String(workspaceId)}".`);
    }
    const ws = this.workspacesRepo.findById(parsed.data);
    if (ws === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${parsed.data}" not found.`);
    }
    return ws;
  }

  /**
   * Resolves the effective root directory and provenance metadata for a workspace + optional
   * subtask/run/channel context:
   * 1. Subtask worktree (via `subtaskId` or `runId` verbatim suffix whitelist)
   * 2. Active direct channel worktree (if exists on disk)
   * 3. Active execution plan integration worktree (if exists on disk)
   * 4. `workspace.repoPath` (`degraded: true` if any recorded worktree path was missing on disk)
   */
  resolveEffectiveRootContext(
    workspace: Workspace,
    options?: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
    },
  ): EffectiveRootContext {
    if (workspace.kind === 'virtual' || workspace.repoPath === null) {
      return { effectiveRoot: null };
    }

    const channelId = options?.channelId;
    const subtaskId = options?.subtaskId;
    const runId = options?.runId;

    if (subtaskId !== undefined) {
      const parsedSubtask = EntityIdSchema.safeParse(subtaskId);
      if (!parsedSubtask.success) {
        throw new DaemonServiceError(400, 'INVALID_ID', `Invalid subtask id "${String(subtaskId)}".`);
      }
    }
    if (runId !== undefined) {
      const parsedRun = EntityIdSchema.safeParse(runId);
      if (!parsedRun.success) {
        throw new DaemonServiceError(400, 'INVALID_ID', `Invalid run id "${String(runId)}".`);
      }
    }

    let degradedAttempt = false;

    if (workspace.kind === 'git') {
      if (subtaskId !== undefined) {
        if (this.subtasksRepo !== undefined && this.executionPlansRepo !== undefined) {
          const subtask = this.subtasksRepo.findById(subtaskId);
          if (subtask !== null) {
            const plan = this.executionPlansRepo.findById(subtask.planId);
            if (plan !== null && plan.workspaceId === workspace.id) {
              const wtPath = subtask.subtaskWorktreePath;
              if (wtPath !== null && wtPath.trim().length > 0) {
                if (fs.existsSync(wtPath)) {
                  return {
                    effectiveRoot: resolveCanonicalPath(wtPath),
                    sourceRoot: 'subtask_worktree',
                  };
                }
                degradedAttempt = true;
              }
            }
          }
        }
      } else if (runId !== undefined) {
        if (
          this.subtaskRunsRepo !== undefined &&
          this.subtasksRepo !== undefined &&
          this.executionPlansRepo !== undefined
        ) {
          const candidates = DRIVER_PROCESS_RUN_ID_SUFFIXES.map((suffix) => `${runId}${suffix}`);
          const runs = this.subtaskRunsRepo.listByProcessRunIds(candidates);
          for (const run of runs) {
            const subtask = this.subtasksRepo.findById(run.subtaskId);
            if (subtask === null) {
              continue;
            }
            const plan = this.executionPlansRepo.findById(subtask.planId);
            if (plan === null || plan.workspaceId !== workspace.id) {
              continue;
            }
            const wtPath = subtask.subtaskWorktreePath;
            if (wtPath !== null && wtPath.trim().length > 0) {
              if (fs.existsSync(wtPath)) {
                return {
                  effectiveRoot: resolveCanonicalPath(wtPath),
                  sourceRoot: 'subtask_worktree',
                };
              }
              degradedAttempt = true;
            }
            break;
          }
        }
      }

      if (channelId !== undefined) {
        if (this.worktreeSnapshotsRepo !== undefined) {
          const activeSnapshots = this.worktreeSnapshotsRepo.listByWorkspace(workspace.id, {
            state: 'active',
          });
          const directSnapshots = activeSnapshots.filter(
            (s) => s.channelId === channelId && s.planId === null,
          );
          const existingDirect = directSnapshots.find(
            (s) => s.worktreePath.trim().length > 0 && fs.existsSync(s.worktreePath),
          );
          if (existingDirect !== undefined) {
            return {
              effectiveRoot: resolveCanonicalPath(existingDirect.worktreePath),
              sourceRoot: 'channel_worktree',
              ...(degradedAttempt ? { degraded: true } : {}),
            };
          }
          if (directSnapshots.some((s) => s.worktreePath.trim().length > 0)) {
            degradedAttempt = true;
          }
        }

        if (this.executionPlansRepo !== undefined) {
          let plan = null;
          if (this.channelsRepo !== undefined) {
            const ch = this.channelsRepo.findById(channelId);
            if (ch !== null && ch.type === 'planner' && ch.activePlanId !== null) {
              const candidate = this.executionPlansRepo.findById(ch.activePlanId);
              if (
                candidate !== null &&
                candidate.workspaceId === workspace.id &&
                isPlanNonTerminalActiveStatus(candidate.status)
              ) {
                plan = candidate;
              }
            }
          }
          if (plan === null) {
            const channelPlans = this.executionPlansRepo
              .listByChannel(channelId)
              .filter((p) => p.workspaceId === workspace.id);
            plan =
              [...channelPlans].reverse().find((p) => isPlanNonTerminalActiveStatus(p.status)) ??
              null;
          }
          if (
            plan !== null &&
            plan.integrationWorktreePath !== null &&
            plan.integrationWorktreePath.trim().length > 0
          ) {
            if (fs.existsSync(plan.integrationWorktreePath)) {
              return {
                effectiveRoot: resolveCanonicalPath(plan.integrationWorktreePath),
                sourceRoot: 'plan_integration_worktree',
                ...(degradedAttempt ? { degraded: true } : {}),
              };
            }
            degradedAttempt = true;
          }
        }
      }
    }

    return {
      effectiveRoot: resolveCanonicalPath(workspace.repoPath),
      sourceRoot: 'workspace_repo',
      ...(degradedAttempt ? { degraded: true } : {}),
    };
  }

  /**
   * Resolves the effective root directory for a workspace + optional channel:
   * 1. Active direct channel worktree (if exists on disk)
   * 2. Active execution plan integration worktree (if exists on disk)
   * 3. `workspace.repoPath` (null for virtual workspaces)
   */
  resolveEffectiveRoot(workspace: Workspace, channelId?: string): string | null {
    return this.resolveEffectiveRootContext(
      workspace,
      channelId !== undefined ? { channelId } : undefined,
    ).effectiveRoot;
  }

  private async getStatusMap(
    workspace: Workspace,
    channelId?: string,
  ): Promise<ReadonlyMap<string, FileGitStatus>> {
    if (workspace.kind === 'virtual' || this.diffRevert === undefined) {
      return new Map();
    }
    try {
      const diff = await this.diffRevert.getScopedDiff(workspace.id, {
        scope: 'working_tree',
        ...(channelId !== undefined ? { channelId } : {}),
        statOnly: true,
      });
      const map = new Map<string, FileGitStatus>();
      for (const f of diff.files) {
        const norm = toPosix(f.filePath).replace(/^\.\//, '');
        map.set(norm, f.status);
      }
      return map;
    } catch {
      return new Map();
    }
  }

  private buildModifiedDirSet(statusMap: ReadonlyMap<string, FileGitStatus>): ReadonlySet<string> {
    const dirs = new Set<string>();
    for (const relPath of statusMap.keys()) {
      const parts = relPath.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        dirs.add(parts.slice(0, i).join('/'));
      }
    }
    return dirs;
  }

  private async detectGitIgnoredEntries(
    effectiveRoot: string,
    workspaceKind: Workspace['kind'],
    relativePaths: readonly string[],
  ): Promise<ReadonlySet<string>> {
    const ignored = new Set<string>();
    if (workspaceKind !== 'git' || this.worktreeManager === undefined || relativePaths.length === 0) {
      return ignored;
    }
    try {
      // Batch check with git check-ignore --stdin (bounded to one directory's entries)
      const res = await this.worktreeManager.runGit(effectiveRoot, [
        'check-ignore',
        '--',
        ...relativePaths,
      ]);
      if (res.stdout.trim().length > 0) {
        for (const line of res.stdout.replace(/\r\n/g, '\n').split('\n')) {
          const clean = toPosix(line.trim()).replace(/\/+$/, '');
          if (clean.length > 0) {
            ignored.add(clean);
          }
        }
      }
    } catch {
      // Fallback to built-in ignored dirs only
    }
    return ignored;
  }

  /**
   * Collects the pure Agent tool-execution provenance whitelist for external read-only file access:
   * 1. Persisted `senderType === 'agent'` messages' `metadata.inspectedFiles`,
   *    `metadata.changedFiles`, and `metadata.timeline[].targetPaths`
   * 2. Active runs' `DriverRunService.getActiveReferencedPaths({ workspaceId, channelId })`
   *
   * NEVER reads `user` messages or free-form message body text!
   */
  private collectExternalProvenanceSet(
    workspaceId: string,
    channelId: string | undefined,
    realRoot: string | null,
  ): ReadonlySet<string> {
    const allowed = new Set<string>();
    if (channelId === undefined) {
      return allowed;
    }

    const addCandidate = (rawPath: string): void => {
      const clean = stripFileScheme(rawPath);
      if (clean.length === 0 || /[\x00-\x1F\x7F]/.test(clean)) {
        return;
      }
      const abs = isAbsoluteInput(clean)
        ? stripWindowsVerbatimPrefix(path.resolve(clean))
        : realRoot !== null
          ? stripWindowsVerbatimPrefix(path.resolve(realRoot, clean))
          : null;
      if (abs === null) {
        return;
      }
      if (realRoot === null || !isPathInsideRoot(abs, realRoot)) {
        allowed.add(normalizeComparablePath(abs));
      }
      let real: string;
      try {
        real = stripWindowsVerbatimPrefix(fs.realpathSync.native(abs));
      } catch {
        return;
      }
      if (realRoot !== null && isPathInsideRoot(real, realRoot)) {
        return;
      }
      allowed.add(normalizeComparablePath(real));
    };

    if (this.messagesRepo !== undefined) {
      const ch = this.channelsRepo?.findById(channelId);
      if (ch === undefined || ch === null || ch.workspaceId === workspaceId) {
        const msgs = this.messagesRepo.listByChannel(channelId);
        for (const msg of msgs) {
          if (msg.senderType !== 'agent') {
            continue;
          }
          for (const p of msg.metadata.inspectedFiles ?? []) {
            addCandidate(p);
          }
          for (const changed of msg.metadata.changedFiles ?? []) {
            addCandidate(changed.path);
          }
          for (const item of msg.metadata.timeline ?? []) {
            if (item.kind === 'tool_call' && item.targetPaths !== undefined) {
              for (const p of item.targetPaths) {
                addCandidate(p);
              }
            }
          }
        }
      }
    }

    if (this.getActiveReferencedPaths !== undefined) {
      const livePaths = this.getActiveReferencedPaths({ workspaceId, channelId });
      for (const p of livePaths) {
        addCandidate(p);
      }
    }

    return allowed;
  }

  private resolveTargetFile(
    workspace: Workspace,
    options: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
    },
    rawRequestedPath: string,
  ): {
    readonly effectiveRoot: string | null;
    readonly resolvedPath: string;
    readonly relativePath: string | null;
    readonly displayPath: string;
    readonly isExternal: boolean;
    readonly sourceRoot?: FilePreviewSourceRoot;
    readonly degraded?: boolean;
  } {
    const cleaned = stripFileScheme(rawRequestedPath);
    if (cleaned.length === 0 || /[\x00-\x1F\x7F]/.test(cleaned)) {
      throw new DaemonServiceError(400, 'INVALID_PATH', 'Requested path is empty or invalid.');
    }

    // Pre-folding NTFS ADS & colon validation: exempt ONLY a single leading Windows drive prefix.
    const afterDrivePrefix = /^[A-Za-z]:(?=[\\/])/.test(cleaned) ? cleaned.slice(2) : cleaned;
    if (afterDrivePrefix.includes(':')) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        'Requested path contains a forbidden colon or NTFS alternate data stream.',
      );
    }

    const rootCtx = this.resolveEffectiveRootContext(workspace, options);
    const effectiveRoot = rootCtx.effectiveRoot;

    if (isAbsoluteInput(cleaned)) {
      const rawAbs = stripWindowsVerbatimPrefix(path.resolve(cleaned));
      const canonicalTarget = resolveCanonicalPath(rawAbs);

      // 1. Fold absolute path inside effectiveRoot back to relative internal path!
      if (effectiveRoot !== null && isPathInsideRoot(canonicalTarget, effectiveRoot)) {
        const rootMatch = findMatchingRootPrefix(rawAbs, effectiveRoot);
        if (rootMatch !== null) {
          assertNoSymlinksAlongSegments(
            effectiveRoot,
            rootMatch.tailSegments,
            rootMatch.tailSegments.join('/') || rawAbs,
          );
        } else {
          assertNoSymlinksAlongAbsolutePath(rawAbs, cleaned);
        }
        const rel = toRelativePosixPath(canonicalTarget, effectiveRoot);
        if (rel === '.git' || rel.startsWith('.git/')) {
          throw new DaemonServiceError(403, 'PATH_FORBIDDEN', 'Access to .git metadata is forbidden.');
        }
        const relSegs = rel.split('/').filter((s) => s.length > 0);
        assertNoSymlinksAlongSegments(effectiveRoot, relSegs, rel || canonicalTarget);
        return {
          effectiveRoot,
          resolvedPath: stripWindowsVerbatimPrefix(canonicalTarget),
          relativePath: rel,
          displayPath: rel || path.basename(effectiveRoot),
          isExternal: false,
          ...(rootCtx.sourceRoot !== undefined ? { sourceRoot: rootCtx.sourceRoot } : {}),
          ...(rootCtx.degraded === true ? { degraded: true } : {}),
        };
      }

      if (effectiveRoot !== null) {
        const rootMatch = findMatchingRootPrefix(rawAbs, effectiveRoot);
        if (rootMatch !== null) {
          assertNoSymlinksAlongSegments(
            effectiveRoot,
            rootMatch.tailSegments,
            rootMatch.tailSegments.join('/') || rawAbs,
          );
        }
      }

      // 2. Truly external path -> hard denylist first, then pure Agent tool provenance whitelist
      if (
        isSensitiveDeniedPath(canonicalTarget, {
          statePaths: this.statePaths,
          userHomeDir: this.userHomeDir,
        }) ||
        isSensitiveDeniedPath(rawAbs, {
          statePaths: this.statePaths,
          userHomeDir: this.userHomeDir,
        })
      ) {
        throw new DaemonServiceError(
          403,
          'PATH_FORBIDDEN',
          'Access to sensitive or protected path is forbidden.',
        );
      }

      const provenance = this.collectExternalProvenanceSet(
        workspace.id,
        options.channelId,
        effectiveRoot,
      );
      const normTarget = normalizeComparablePath(canonicalTarget);
      const normRawAbs = normalizeComparablePath(rawAbs);
      if (!provenance.has(normTarget) && !provenance.has(normRawAbs)) {
        throw new DaemonServiceError(
          403,
          'PATH_NOT_AUTHORIZED',
          'External path was not accessed by an Agent tool in this channel.',
        );
      }

      assertNoSymlinksAlongAbsolutePath(rawAbs, cleaned);

      return {
        effectiveRoot,
        resolvedPath: stripWindowsVerbatimPrefix(canonicalTarget),
        relativePath: null,
        displayPath: toPosix(stripWindowsVerbatimPrefix(canonicalTarget)),
        isExternal: true,
        sourceRoot: 'inspected_external',
      };
    }

    // Relative path
    if (/^[A-Za-z]:/.test(cleaned) || cleaned.startsWith('\\\\') || cleaned.startsWith('//')) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        'Relative paths cannot contain drive or UNC prefixes.',
      );
    }

    if (effectiveRoot === null) {
      throw new DaemonServiceError(
        409,
        'WORKSPACE_HAS_NO_FILES',
        'Virtual workspaces do not have a local directory for relative paths.',
      );
    }

    const normalizedRel = toPosix(cleaned).replace(/^\/+/, '').replace(/^\.\//, '');
    const segments = normalizedRel.split('/').filter((s) => s.length > 0);
    if (segments.length === 0 || segments.some((s) => s === '.')) {
      throw new DaemonServiceError(400, 'INVALID_PATH', `Invalid relative path "${cleaned}".`);
    }
    if (segments.some((s) => s === '..')) {
      throw new DaemonServiceError(403, 'PATH_FORBIDDEN', 'Path traversal outside workspace is forbidden.');
    }
    if (segments[0] === '.git') {
      throw new DaemonServiceError(403, 'PATH_FORBIDDEN', 'Access to .git metadata is forbidden.');
    }

    assertNoSymlinksAlongSegments(effectiveRoot, segments, normalizedRel);

    const candidateAbs = path.resolve(effectiveRoot, ...segments);
    const canonicalTarget = resolveCanonicalPath(candidateAbs);
    if (!isPathInsideRoot(canonicalTarget, effectiveRoot)) {
      throw new DaemonServiceError(
        403,
        'PATH_FORBIDDEN',
        'Symlink or path resolves outside workspace root.',
      );
    }

    const rel = toRelativePosixPath(canonicalTarget, effectiveRoot);
    return {
      effectiveRoot,
      resolvedPath: stripWindowsVerbatimPrefix(canonicalTarget),
      relativePath: rel,
      displayPath: rel || path.basename(effectiveRoot),
      isExternal: false,
      ...(rootCtx.sourceRoot !== undefined ? { sourceRoot: rootCtx.sourceRoot } : {}),
      ...(rootCtx.degraded === true ? { degraded: true } : {}),
    };
  }

  async getTree(
    workspaceId: string,
    query: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
      readonly dirPath?: string;
    } = {},
  ): Promise<FileTreeResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const { effectiveRoot } = this.resolveEffectiveRootContext(workspace, query);

    if (effectiveRoot === null) {
      return {
        effectiveRoot: null,
        workspaceKind: workspace.kind,
        dirPath: '',
        entries: [],
      };
    }

    const cleanDirPath = toPosix((query.dirPath ?? '').trim())
      .replace(/^\/+/, '')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '');

    let targetDir = effectiveRoot;
    if (cleanDirPath.length > 0) {
      const segments = cleanDirPath.split('/').filter((s) => s.length > 0);
      if (segments.some((s) => s === '..' || s === '.') || segments[0] === '.git') {
        throw new DaemonServiceError(400, 'INVALID_PATH', `Invalid directory path "${cleanDirPath}".`);
      }
      assertNoSymlinksAlongSegments(effectiveRoot, segments, cleanDirPath);
      const candidate = path.resolve(effectiveRoot, ...segments);
      const canonical = resolveCanonicalPath(candidate);
      if (!isPathInsideRoot(canonical, effectiveRoot)) {
        throw new DaemonServiceError(403, 'PATH_FORBIDDEN', 'Directory resolves outside workspace root.');
      }
      targetDir = canonical;
    }

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(targetDir, { withFileTypes: true });
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT') {
        throw new DaemonServiceError(404, 'FILE_NOT_FOUND', `Directory "${cleanDirPath}" not found.`);
      }
      if (code === 'ENOTDIR') {
        throw new DaemonServiceError(400, 'NOT_A_DIRECTORY', `"${cleanDirPath}" is not a directory.`);
      }
      throw mapFsErrorToDaemonError(err, `"${cleanDirPath}"`);
    }

    const statusMap = await this.getStatusMap(workspace, query.channelId);
    const modifiedDirs = this.buildModifiedDirSet(statusMap);

    const visibleDirents = dirents.filter((d) => d.name !== '.git');
    const relPaths = visibleDirents.map((d) =>
      cleanDirPath.length > 0 ? `${cleanDirPath}/${d.name}` : d.name,
    );
    const gitIgnored = await this.detectGitIgnoredEntries(effectiveRoot, workspace.kind, relPaths);

    const entries: FileTreeEntry[] = [];
    for (let i = 0; i < visibleDirents.length; i += 1) {
      const d = visibleDirents[i]!;
      const relPath = relPaths[i]!;
      const fullPath = path.join(targetDir, d.name);

      let kind: 'file' | 'directory' = d.isDirectory() ? 'directory' : 'file';
      let sizeBytes: number | undefined;
      if (d.isSymbolicLink()) {
        try {
          const st = fs.statSync(fullPath);
          kind = st.isDirectory() ? 'directory' : 'file';
          if (kind === 'file') {
            sizeBytes = st.size;
          }
        } catch {
          // Broken symlink -> treat as file without size
          kind = 'file';
        }
      } else if (kind === 'file') {
        try {
          sizeBytes = fs.statSync(fullPath).size;
        } catch {
          // Ignore transient stat failure
        }
      }

      const isIgnored =
        BUILTIN_IGNORED_DIRS.has(d.name) ||
        gitIgnored.has(relPath) ||
        gitIgnored.has(`${relPath}/`);

      if (kind === 'directory') {
        entries.push({
          name: d.name,
          relativePath: relPath,
          kind: 'directory',
          gitStatus: null,
          hasModifiedDescendant: modifiedDirs.has(relPath),
          isIgnored,
        });
      } else {
        entries.push({
          name: d.name,
          relativePath: relPath,
          kind: 'file',
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          gitStatus: statusMap.get(relPath) ?? null,
          isIgnored,
        });
      }
    }

    entries.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    });

    return {
      effectiveRoot: toPosix(effectiveRoot),
      workspaceKind: workspace.kind,
      dirPath: cleanDirPath,
      entries,
    };
  }

  async searchFiles(
    workspaceId: string,
    query: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
      readonly q?: string;
      readonly limit?: number;
    } = {},
  ): Promise<FileSearchResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const { effectiveRoot } = this.resolveEffectiveRootContext(workspace, query);
    const q = (query.q ?? '').trim();
    const limit = Math.max(1, Math.min(500, query.limit ?? 100));

    if (effectiveRoot === null) {
      return {
        effectiveRoot: null,
        workspaceKind: workspace.kind,
        query: q,
        truncated: false,
        entries: [],
      };
    }

    const statusMap = await this.getStatusMap(workspace, query.channelId);
    let allPaths: string[] | null = null;
    let truncated = false;

    if (workspace.kind === 'git' && this.worktreeManager !== undefined) {
      try {
        const res = await this.worktreeManager.runGit(effectiveRoot, [
          'ls-files',
          '--cached',
          '--others',
          '--exclude-standard',
          '-z',
        ]);
        if (res.ok) {
          const seen = new Set<string>();
          allPaths = [];
          for (const raw of res.stdout.split('\0')) {
            const clean = toPosix(raw.trim()).replace(/^\.\//, '');
            if (clean.length > 0 && !clean.startsWith('.git/') && !seen.has(clean)) {
              seen.add(clean);
              allPaths.push(clean);
            }
          }
        }
      } catch {
        allPaths = null;
      }
    }

    if (allPaths === null) {
      // Folder workspace (or git fallback): controlled BFS walk with entry + time budget
      allPaths = [];
      const queue: string[] = [''];
      const startedAt = Date.now();
      let scanned = 0;

      while (queue.length > 0) {
        if (scanned >= FOLDER_SEARCH_MAX_ENTRIES || Date.now() - startedAt >= FOLDER_SEARCH_BUDGET_MS) {
          truncated = true;
          break;
        }
        const relDir = queue.shift()!;
        const absDir = relDir.length > 0 ? path.join(effectiveRoot, relDir) : effectiveRoot;
        let dirents: fs.Dirent[];
        try {
          dirents = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const d of dirents) {
          scanned += 1;
          if (scanned > FOLDER_SEARCH_MAX_ENTRIES) {
            truncated = true;
            break;
          }
          if (d.name === '.git') {
            continue;
          }
          const relPath = relDir.length > 0 ? `${relDir}/${d.name}` : d.name;
          if (d.isDirectory()) {
            if (BUILTIN_IGNORED_DIRS.has(d.name)) {
              continue;
            }
            queue.push(relPath);
          } else if (d.isFile()) {
            allPaths.push(relPath);
          }
        }
      }
    }

    const qLower = q.toLowerCase();
    const scored: Array<{ readonly relPath: string; readonly score: number }> = [];
    for (const relPath of allPaths) {
      const score = scoreSearchMatch(relPath, qLower);
      if (score > 0) {
        scored.push({ relPath, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.relPath.localeCompare(b.relPath);
    });

    if (scored.length > limit) {
      truncated = true;
    }

    const entries: FileSearchEntry[] = scored.slice(0, limit).map(({ relPath }) => ({
      name: path.posix.basename(relPath),
      relativePath: relPath,
      kind: 'file',
      gitStatus: statusMap.get(relPath) ?? null,
    }));

    return {
      effectiveRoot: toPosix(effectiveRoot),
      workspaceKind: workspace.kind,
      query: q,
      truncated,
      entries,
    };
  }

  async getFileContent(
    workspaceId: string,
    query: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
      readonly path: string;
    },
  ): Promise<FileContentResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const resolved = this.resolveTargetFile(workspace, query, query.path);
    const statusMap = resolved.isExternal
      ? new Map<string, FileGitStatus>()
      : await this.getStatusMap(workspace, query.channelId);
    const gitStatus =
      resolved.relativePath !== null ? (statusMap.get(resolved.relativePath) ?? null) : null;
    const cleanResolvedPath = toPosix(stripWindowsVerbatimPrefix(resolved.resolvedPath));

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.resolvedPath);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (!resolved.isExternal && gitStatus === 'deleted') {
          return {
            kind: 'file',
            relativePath: resolved.relativePath,
            displayPath: resolved.displayPath,
            resolvedPath: cleanResolvedPath,
            isExternal: false,
            exists: false,
            isDeleted: true,
            isBinary: false,
            mimeType: detectMimeType(resolved.resolvedPath, false),
            sizeBytes: 0,
            truncated: false,
            content: null,
            diskSha256: null,
            gitStatus: 'deleted',
            ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
            ...(resolved.degraded === true ? { degraded: true } : {}),
          };
        }
        throw new DaemonServiceError(
          404,
          'FILE_NOT_FOUND',
          `File "${resolved.displayPath}" does not exist.`,
        );
      }
      throw mapFsErrorToDaemonError(err, `"${resolved.displayPath}"`);
    }

    if (stat.isDirectory()) {
      return {
        kind: 'directory',
        relativePath: resolved.relativePath,
        resolvedPath: cleanResolvedPath,
        isExternal: resolved.isExternal,
        ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
        ...(resolved.degraded === true ? { degraded: true } : {}),
      };
    }

    // Pre-openSync regular file guard: prevents FIFO/socket/device openSync from blocking the event loop
    if (!stat.isFile()) {
      throw new DaemonServiceError(
        400,
        'NOT_A_REGULAR_FILE',
        `Target "${resolved.displayPath}" is not a regular file.`,
      );
    }

    const sizeBytes = stat.size;
    const ext = path.extname(resolved.resolvedPath).toLowerCase();

    try {
      const diskSha256 = computeFileSha256(resolved.resolvedPath, stat);
      const fd = fs.openSync(resolved.resolvedPath, 'r');
      try {
        const sniffLen = Math.min(sizeBytes, BINARY_SNIFF_BYTES);
        const sniffBuf = Buffer.allocUnsafe(sniffLen);
        const sniffRead = sniffLen > 0 ? fs.readSync(fd, sniffBuf, 0, sniffLen, 0) : 0;
        const sniffSlice = sniffBuf.subarray(0, sniffRead);
        const isBinary = KNOWN_BINARY_EXTS.has(ext) || hasNullByte(sniffSlice);
        const mimeType = detectMimeType(resolved.resolvedPath, isBinary);

        if (isBinary) {
          return {
            kind: 'file',
            relativePath: resolved.relativePath,
            displayPath: resolved.displayPath,
            resolvedPath: cleanResolvedPath,
            isExternal: resolved.isExternal,
            exists: true,
            isDeleted: false,
            isBinary: true,
            mimeType,
            sizeBytes,
            truncated: false,
            content: null,
            diskSha256,
            gitStatus,
            ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
            ...(resolved.degraded === true ? { degraded: true } : {}),
          };
        }

        if (sizeBytes > MAX_FULL_READ_BYTES) {
          const readLen = Math.min(sizeBytes, TRUNCATED_TEXT_BYTES);
          const buf = Buffer.allocUnsafe(readLen);
          const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
          // Use StringDecoder.write() WITHOUT .end() to safely strip any trailing partial UTF-8 bytes
          const decoder = new StringDecoder('utf8');
          const content = decoder.write(buf.subarray(0, bytesRead));
          const totalLines =
            sizeBytes <= MAX_HASH_BYTES ? countLinesFromFd(fd, sizeBytes) : undefined;
          return {
            kind: 'file',
            relativePath: resolved.relativePath,
            displayPath: resolved.displayPath,
            resolvedPath: cleanResolvedPath,
            isExternal: resolved.isExternal,
            exists: true,
            isDeleted: false,
            isBinary: false,
            mimeType,
            sizeBytes,
            truncated: true,
            content,
            diskSha256,
            gitStatus,
            ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
            ...(resolved.degraded === true ? { degraded: true } : {}),
            ...(totalLines !== undefined ? { totalLines } : {}),
          };
        }

        const fullBuf = Buffer.allocUnsafe(sizeBytes);
        let offset = 0;
        while (offset < sizeBytes) {
          const n = fs.readSync(fd, fullBuf, offset, sizeBytes - offset, offset);
          if (n <= 0) {
            break;
          }
          offset += n;
        }
        const slice = fullBuf.subarray(0, offset);
        const totalLines = countLinesInBuffer(slice);
        return {
          kind: 'file',
          relativePath: resolved.relativePath,
          displayPath: resolved.displayPath,
          resolvedPath: cleanResolvedPath,
          isExternal: resolved.isExternal,
          exists: true,
          isDeleted: false,
          isBinary: false,
          mimeType,
          sizeBytes,
          truncated: false,
          content: slice.toString('utf8'),
          diskSha256,
          gitStatus,
          ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
          ...(resolved.degraded === true ? { degraded: true } : {}),
          totalLines,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      throw mapFsErrorToDaemonError(err, `"${resolved.displayPath}"`);
    }
  }

  async getRawImageFile(
    workspaceId: string,
    query: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
      readonly path: string;
    },
  ): Promise<RawWorkspaceImageResult> {
    const workspace = this.requireWorkspace(workspaceId);
    const resolved = this.resolveTargetFile(workspace, query, query.path);

    const ext = path.extname(resolved.resolvedPath).toLowerCase();
    const mimeType = SAFE_IMAGE_MIME_BY_EXT[ext];
    if (mimeType === undefined) {
      throw new DaemonServiceError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        `Only safe image extensions are supported by /files/raw (got "${ext || 'none'}").`,
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.resolvedPath);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new DaemonServiceError(
          404,
          'FILE_NOT_FOUND',
          `Image "${resolved.displayPath}" does not exist.`,
        );
      }
      throw mapFsErrorToDaemonError(err, `"${resolved.displayPath}"`);
    }

    if (!stat.isFile()) {
      throw new DaemonServiceError(400, 'NOT_A_REGULAR_FILE', 'Requested raw target is not a file.');
    }
    if (stat.size > MAX_RAW_IMAGE_BYTES) {
      throw new DaemonServiceError(
        413,
        'FILE_TOO_LARGE',
        `Image exceeds maximum raw preview size of ${MAX_RAW_IMAGE_BYTES} bytes.`,
      );
    }

    try {
      const buffer = fs.readFileSync(resolved.resolvedPath);
      return {
        buffer,
        mimeType,
        sizeBytes: buffer.byteLength,
      };
    } catch (err) {
      throw mapFsErrorToDaemonError(err, `"${resolved.displayPath}"`);
    }
  }
}
