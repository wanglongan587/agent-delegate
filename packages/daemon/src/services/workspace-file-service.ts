import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  EntityIdSchema,
  type FileContentResponse,
  type FileGitStatus,
  type FileSearchEntry,
  type FileSearchResponse,
  type FileTreeEntry,
  type FileTreeResponse,
  type Workspace,
} from '@agent-delegate/shared';
import { getErrnoCode, type StatePaths } from '../config/index.js';
import type { ChannelsRepository, MessagesRepository } from '../db/repositories/channels.js';
import type { ExecutionPlansRepository } from '../db/repositories/plans.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { WorktreeSnapshotsRepository } from '../db/repositories/worktree-snapshots.js';
import { isPlanNonTerminalActiveStatus } from '../planner/dag-orchestrator.js';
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
  readonly worktreeSnapshotsRepo?: WorktreeSnapshotsRepository;
  readonly worktreeManager?: WorktreeManager;
  readonly diffRevert?: Pick<DiffRevertService, 'getScopedDiff'>;
  readonly getActiveReferencedPaths?: (input: {
    readonly workspaceId: string;
    readonly channelId: string;
  }) => ReadonlySet<string>;
  readonly userHomeDir?: string;
}

export interface RawWorkspaceImageResult {
  readonly buffer: Buffer;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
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
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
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
        const realAncestor = fs.realpathSync.native(current);
        return path.join(realAncestor, ...trailing);
      } catch {
        // Keep walking upward.
      }
    }
  }
}

export function normalizeComparablePath(p: string): string {
  const normalized = toPosix(path.resolve(p)).replace(/\/+$/, '');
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
   * Resolves the effective root directory for a workspace + optional channel:
   * 1. Active direct channel worktree (if exists on disk)
   * 2. Active execution plan integration worktree (if exists on disk)
   * 3. `workspace.repoPath` (null for virtual workspaces)
   */
  resolveEffectiveRoot(workspace: Workspace, channelId?: string): string | null {
    if (workspace.kind === 'virtual' || workspace.repoPath === null) {
      return null;
    }

    if (channelId !== undefined && workspace.kind === 'git') {
      if (this.worktreeSnapshotsRepo !== undefined) {
        const activeSnapshots = this.worktreeSnapshotsRepo.listByWorkspace(workspace.id, {
          state: 'active',
        });
        const direct = activeSnapshots.find(
          (s) => s.channelId === channelId && s.planId === null && fs.existsSync(s.worktreePath),
        );
        if (direct !== undefined) {
          return resolveCanonicalPath(direct.worktreePath);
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
            [...channelPlans].reverse().find((p) => isPlanNonTerminalActiveStatus(p.status)) ?? null;
        }
        if (
          plan !== null &&
          plan.integrationWorktreePath !== null &&
          fs.existsSync(plan.integrationWorktreePath)
        ) {
          return resolveCanonicalPath(plan.integrationWorktreePath);
        }
      }
    }

    return resolveCanonicalPath(workspace.repoPath);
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
   * 1. Persisted `senderType === 'agent'` messages' `metadata.inspectedFiles` & `metadata.changedFiles`
   * 2. Active runs' `DriverRunService.getActiveReferencedPaths({ workspaceId, channelId })`
   *
   * NEVER reads `user` messages or free-form message body text!
   */
  private collectExternalProvenanceSet(
    workspaceId: string,
    channelId: string | undefined,
    effectiveRoot: string | null,
  ): ReadonlySet<string> {
    const allowed = new Set<string>();
    if (channelId === undefined) {
      return allowed;
    }

    const addCandidate = (rawPath: string): void => {
      const clean = stripFileScheme(rawPath);
      if (clean.length === 0 || clean.includes('\0')) {
        return;
      }
      const abs = isAbsoluteInput(clean)
        ? path.resolve(clean)
        : effectiveRoot !== null
          ? path.resolve(effectiveRoot, clean)
          : null;
      if (abs === null) {
        return;
      }
      allowed.add(normalizeComparablePath(abs));
      allowed.add(normalizeComparablePath(resolveCanonicalPath(abs)));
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
    channelId: string | undefined,
    rawRequestedPath: string,
  ): {
    readonly effectiveRoot: string | null;
    readonly resolvedPath: string;
    readonly relativePath: string | null;
    readonly displayPath: string;
    readonly isExternal: boolean;
  } {
    const cleaned = stripFileScheme(rawRequestedPath);
    if (cleaned.length === 0 || cleaned.includes('\0')) {
      throw new DaemonServiceError(400, 'INVALID_PATH', 'Requested path is empty or invalid.');
    }

    const effectiveRoot = this.resolveEffectiveRoot(workspace, channelId);

    if (isAbsoluteInput(cleaned)) {
      const canonicalTarget = resolveCanonicalPath(cleaned);

      // 1. Fold absolute path inside effectiveRoot back to relative internal path!
      if (effectiveRoot !== null && isPathInsideRoot(canonicalTarget, effectiveRoot)) {
        const rel = toRelativePosixPath(canonicalTarget, effectiveRoot);
        if (rel === '.git' || rel.startsWith('.git/')) {
          throw new DaemonServiceError(403, 'PATH_FORBIDDEN', 'Access to .git metadata is forbidden.');
        }
        return {
          effectiveRoot,
          resolvedPath: canonicalTarget,
          relativePath: rel,
          displayPath: rel || path.basename(effectiveRoot),
          isExternal: false,
        };
      }

      // 2. Truly external path -> hard denylist first, then pure Agent tool provenance whitelist
      if (
        isSensitiveDeniedPath(canonicalTarget, {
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

      const provenance = this.collectExternalProvenanceSet(workspace.id, channelId, effectiveRoot);
      const normTarget = normalizeComparablePath(canonicalTarget);
      const normRawAbs = normalizeComparablePath(path.resolve(cleaned));
      if (!provenance.has(normTarget) && !provenance.has(normRawAbs)) {
        throw new DaemonServiceError(
          403,
          'PATH_NOT_AUTHORIZED',
          'External path was not accessed by an Agent tool in this channel.',
        );
      }

      return {
        effectiveRoot,
        resolvedPath: canonicalTarget,
        relativePath: null,
        displayPath: toPosix(canonicalTarget),
        isExternal: true,
      };
    }

    // Relative path
    if (effectiveRoot === null) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        'Relative paths require a local git or folder workspace.',
      );
    }

    const normalizedRel = toPosix(cleaned).replace(/^\/+/, '').replace(/^\.\//, '');
    const segments = normalizedRel.split('/').filter((s) => s.length > 0);
    if (segments.some((s) => s === '..')) {
      throw new DaemonServiceError(403, 'PATH_FORBIDDEN', 'Path traversal outside workspace is forbidden.');
    }
    if (segments[0] === '.git') {
      throw new DaemonServiceError(403, 'PATH_FORBIDDEN', 'Access to .git metadata is forbidden.');
    }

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
      resolvedPath: canonicalTarget,
      relativePath: rel,
      displayPath: rel || path.basename(effectiveRoot),
      isExternal: false,
    };
  }

  async getTree(
    workspaceId: string,
    query: { readonly channelId?: string; readonly dirPath?: string } = {},
  ): Promise<FileTreeResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const effectiveRoot = this.resolveEffectiveRoot(workspace, query.channelId);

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
      throw err;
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
    query: { readonly channelId?: string; readonly q?: string; readonly limit?: number } = {},
  ): Promise<FileSearchResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const effectiveRoot = this.resolveEffectiveRoot(workspace, query.channelId);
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
    query: { readonly channelId?: string; readonly path: string },
  ): Promise<FileContentResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const resolved = this.resolveTargetFile(workspace, query.channelId, query.path);
    const statusMap = resolved.isExternal
      ? new Map<string, FileGitStatus>()
      : await this.getStatusMap(workspace, query.channelId);
    const gitStatus =
      resolved.relativePath !== null ? (statusMap.get(resolved.relativePath) ?? null) : null;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.resolvedPath);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        if (!resolved.isExternal && gitStatus === 'deleted') {
          return {
            kind: 'file',
            relativePath: resolved.relativePath,
            displayPath: resolved.displayPath,
            resolvedPath: toPosix(resolved.resolvedPath),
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
          };
        }
        throw new DaemonServiceError(
          404,
          'FILE_NOT_FOUND',
          `File "${resolved.displayPath}" does not exist.`,
        );
      }
      throw err;
    }

    if (stat.isDirectory()) {
      return {
        kind: 'directory',
        relativePath: resolved.relativePath,
        resolvedPath: toPosix(resolved.resolvedPath),
        isExternal: resolved.isExternal,
      };
    }

    const sizeBytes = stat.size;
    const ext = path.extname(resolved.resolvedPath).toLowerCase();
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
          resolvedPath: toPosix(resolved.resolvedPath),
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
        };
      }

      if (sizeBytes > MAX_FULL_READ_BYTES) {
        const readLen = Math.min(sizeBytes, TRUNCATED_TEXT_BYTES);
        const buf = Buffer.allocUnsafe(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
        // Use StringDecoder.write() WITHOUT .end() to safely strip any trailing partial UTF-8 bytes
        const decoder = new StringDecoder('utf8');
        const content = decoder.write(buf.subarray(0, bytesRead));
        return {
          kind: 'file',
          relativePath: resolved.relativePath,
          displayPath: resolved.displayPath,
          resolvedPath: toPosix(resolved.resolvedPath),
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
      return {
        kind: 'file',
        relativePath: resolved.relativePath,
        displayPath: resolved.displayPath,
        resolvedPath: toPosix(resolved.resolvedPath),
        isExternal: resolved.isExternal,
        exists: true,
        isDeleted: false,
        isBinary: false,
        mimeType,
        sizeBytes,
        truncated: false,
        content: fullBuf.subarray(0, offset).toString('utf8'),
        diskSha256,
        gitStatus,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  async getRawImageFile(
    workspaceId: string,
    query: { readonly channelId?: string; readonly path: string },
  ): Promise<RawWorkspaceImageResult> {
    const workspace = this.requireWorkspace(workspaceId);
    const resolved = this.resolveTargetFile(workspace, query.channelId, query.path);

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
      if (getErrnoCode(err) === 'ENOENT') {
        throw new DaemonServiceError(
          404,
          'FILE_NOT_FOUND',
          `Image "${resolved.displayPath}" does not exist.`,
        );
      }
      throw err;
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

    const buffer = fs.readFileSync(resolved.resolvedPath);
    return {
      buffer,
      mimeType,
      sizeBytes: buffer.byteLength,
    };
  }
}
