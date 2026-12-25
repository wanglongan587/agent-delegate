import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CreateWorkspaceRequestSchema,
  EntityIdSchema,
  getUtf8ByteLength,
  MAX_MEMORY_MARKDOWN_BYTES,
  RepoRelativeAllowPathSchema,
  SilentGitInitRequestSchema,
  type SilentGitInitResponse,
  SilentGitInitResponseSchema,
  type SyncWorkspaceMemoryResponse,
  SyncWorkspaceMemoryRequestSchema,
  SyncWorkspaceMemoryResponseSchema,
  UpdateWorkspaceMemoryRequestSchema,
  UpdateWorkspaceRequestSchema,
  type Workspace,
  type WorkspaceKind,
  type WorkspaceMemory,
  WorkspaceMemorySchema,
} from '@agent-delegate/contracts';
import type { EventBus } from '../bus/event-bus.js';
import {
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  resolveIntegrationWorktreeDir,
  resolveWorkspaceMemoryPath,
  type StatePaths,
  StateRootSecurityError,
  writePrivateFileAtomic,
} from '../config/index.js';
import type { ExecutionPlansRepository, SubtasksRepository } from '../db/repositories/plans.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import { isPlanNonTerminalActiveStatus } from '../domain/plan/plan-readiness.js';
import { redactSecrets } from '../domain/security/log-redaction.js';
import { writeStderrLine } from '../ports/runtime.js';
import { type SilentGitInitInput, type SilentGitInitResult, WorktreeManagerError, type WorkspaceWorktreePort } from '../ports/workspace-vcs.js';
import { initializeEmptyMarkdownMemory, readMarkdownMemory, removeMemoryFileIfPresent, writeMarkdownMemory } from './memory-files.js';
import { DaemonServiceError } from './service-errors.js';

export interface WorkspaceServiceOptions {
  readonly statePaths: StatePaths;
  readonly workspacesRepo: WorkspacesRepository;
  readonly eventBus: EventBus;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly subtasksRepo?: SubtasksRepository;
  readonly worktreeManager?: WorkspaceWorktreePort;
  readonly onBeforeDeleteWorkspace?: (workspace: Workspace) => Promise<void> | void;
  readonly onFolderWorkspaceCreated?: (workspace: Workspace) => Promise<void> | void;
  readonly onBeforeSilentGitInit?: (workspace: Workspace) => Promise<void> | void;
  readonly onAfterSilentGitInit?: (workspace: Workspace) => Promise<void> | void;
  readonly silentGitInitRunner?: (input: SilentGitInitInput) => Promise<SilentGitInitResult>;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

const REPO_DOC_FILE_MODE = 0o644;
const REPO_DOC_DIR_MODE = 0o755;
const WORKTREE_INCLUDE_MAX_BYTES = 64 * 1024;
const AUTO_DISCOVERED_REPO_DOCS = ['AGENTS.md', 'CLAUDE.md'] as const;
const WORKTREE_INCLUDE_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f-\x9f]/;

function ensureWorkspaceMemoryDirectoryHierarchy(statePaths: StatePaths): void {
  const stateParent = path.dirname(statePaths.stateDir);
  if (stateParent !== statePaths.stateDir) {
    fs.mkdirSync(stateParent, { recursive: true });
  }
  ensurePrivateDirectory(statePaths.stateDir);
  ensurePrivateDirectory(statePaths.memoriesDir);
  ensurePrivateDirectory(statePaths.workspaceMemoriesDir);
}

function isSameOrContained(parentDir: string, candidatePath: string): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (resolvedParent === resolvedCandidate) {
    return true;
  }
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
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
    throw new DaemonServiceError(400, 'INVALID_REPO', 'Repository path must not be empty or contain NUL bytes.');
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
    const out = execFileSync(
      'git',
      ['-C', realDirPath, 'rev-parse', '--is-inside-work-tree'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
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

export interface LiveGitHeadProbe {
  readonly gitHeadState: 'branch' | 'detached' | 'unborn' | 'not_git' | 'error';
  readonly currentBranch: string | null;
  readonly gitHeadSha: string | null;
}

const LIVE_GIT_PROBE_TIMEOUT_MS = 1500;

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
    const inside = execFileSync(
      'git',
      ['-C', repoPath, 'rev-parse', '--is-inside-work-tree'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: LIVE_GIT_PROBE_TIMEOUT_MS,
      },
    ).trim();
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
    const sha = execFileSync(
      'git',
      ['-C', repoPath, 'rev-parse', '--short', 'HEAD'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: LIVE_GIT_PROBE_TIMEOUT_MS,
      },
    ).trim();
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
    const branch = execFileSync(
      'git',
      ['-C', realRepoPath, 'symbolic-ref', '--short', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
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
  if (!isSameOrContained(realRepoRoot, realParentDir)) {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractOversizedMemoryError(rawInput: unknown): DaemonServiceError | null {
  if (!isPlainObject(rawInput)) {
    return null;
  }
  const content = rawInput['contentMarkdown'];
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

export class WorkspaceService {
  private readonly statePaths: StatePaths;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly eventBus: EventBus;
  private readonly executionPlansRepo: ExecutionPlansRepository | undefined;
  private readonly subtasksRepo: SubtasksRepository | undefined;
  private readonly worktreeManager: WorkspaceWorktreePort | undefined;
  private readonly onBeforeDeleteWorkspace:
    | ((workspace: Workspace) => Promise<void> | void)
    | undefined;
  private readonly onFolderWorkspaceCreated:
    | ((workspace: Workspace) => Promise<void> | void)
    | undefined;
  private readonly onBeforeSilentGitInit:
    | ((workspace: Workspace) => Promise<void> | void)
    | undefined;
  private readonly onAfterSilentGitInit:
    | ((workspace: Workspace) => Promise<void> | void)
    | undefined;
  private readonly silentGitInitRunner:
    | ((input: SilentGitInitInput) => Promise<SilentGitInitResult>)
    | undefined;
  private readonly idGenerator: () => string;
  private readonly now: () => string;

  constructor(options: WorkspaceServiceOptions) {
    this.statePaths = options.statePaths;
    this.workspacesRepo = options.workspacesRepo;
    this.eventBus = options.eventBus;
    this.executionPlansRepo = options.executionPlansRepo;
    this.subtasksRepo = options.subtasksRepo;
    this.worktreeManager = options.worktreeManager;
    this.onBeforeDeleteWorkspace = options.onBeforeDeleteWorkspace;
    this.onFolderWorkspaceCreated = options.onFolderWorkspaceCreated;
    this.onBeforeSilentGitInit = options.onBeforeSilentGitInit;
    this.onAfterSilentGitInit = options.onAfterSilentGitInit;
    this.silentGitInitRunner = options.silentGitInitRunner;
    this.idGenerator = options.idGenerator ?? (() => `ws_${randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  listWorkspaces(): Workspace[] {
    return this.workspacesRepo.list().map((ws) => enrichWorkspaceWithLiveHead(ws));
  }

  getWorkspace(id: string): Workspace {
    const parsedId = EntityIdSchema.safeParse(id);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid workspace id "${String(id)}".`, {
        details: parsedId.error.issues,
      });
    }
    const ws = this.workspacesRepo.findById(parsedId.data);
    if (ws === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${parsedId.data}" not found.`);
    }
    return enrichWorkspaceWithLiveHead(ws);
  }

  createWorkspace(rawInput: unknown): Workspace {
    const parsed = CreateWorkspaceRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create workspace request.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    let name: string;
    let kind: WorkspaceKind = 'virtual';
    let repoPath: string | null = null;
    let defaultBranch: string | null = null;
    let worktreeInitHook: string | null = null;
    let worktreeInclude: string[] = [];
    let linkedRepoDocPaths: string[] = [];

    if (input.path !== undefined || input.kind === 'folder') {
      // Branch A: Zero-Config Directory Import (`path`) or Explicit Folder (`kind === 'folder'`)
      const targetRawDir = input.path ?? input.repoPath;
      if (targetRawDir === undefined || targetRawDir === null) {
        throw new DaemonServiceError(
          400,
          'INVALID_REPO',
          'Directory path is required for folder or zero-config workspace import.',
        );
      }
      const realDirPath = validateAndCanonicalizeDirectory(targetRawDir);
      name = input.name ?? (path.basename(realDirPath) || realDirPath);

      const isGit = input.kind !== 'folder' && isInsideGitWorkTree(realDirPath);
      if (isGit) {
        kind = 'git';
        repoPath = realDirPath;
        defaultBranch =
          input.defaultBranch !== undefined && input.defaultBranch !== null
            ? input.defaultBranch
            : detectGitDefaultBranch(realDirPath);
        worktreeInitHook = input.worktreeInitHook ?? null;
        const parsedInclude = parseWorktreeIncludeFile(realDirPath);
        const inputInclude = (input.worktreeInclude ?? []).map((entry) =>
          validateWorktreeIncludeEntry(entry, 'worktreeInclude'),
        );
        worktreeInclude = mergeUniqueStrings(parsedInclude, inputInclude);
        linkedRepoDocPaths = mergeUniqueStrings(
          input.linkedRepoDocPaths,
          scanRootDocs(realDirPath),
        );
      } else {
        if (input.kind === 'git') {
          const label = formatRedactedPathLabel(realDirPath);
          throw createRedactedRepoPathError(
            'NOT_A_GIT_REPO',
            'NOT_A_GIT_WORK_TREE',
            realDirPath,
            `Directory "${label}" is not inside a Git work tree.`,
          );
        }
        kind = 'folder';
        repoPath = realDirPath;
        defaultBranch = null;
        worktreeInitHook = null;
        worktreeInclude = [];
        linkedRepoDocPaths = mergeUniqueStrings(
          input.linkedRepoDocPaths,
          scanRootDocs(realDirPath),
        );
      }
    } else {
      // Branch B: Legacy `{ name, repoPath }`
      name = input.name!;
      if (input.repoPath !== undefined && input.repoPath !== null) {
        kind = 'git';
        repoPath = validateAndCanonicalizeGitRepo(input.repoPath);
        defaultBranch =
          input.defaultBranch !== undefined && input.defaultBranch !== null
            ? input.defaultBranch
            : detectGitDefaultBranch(repoPath);
        worktreeInitHook = input.worktreeInitHook ?? null;
        const parsedInclude = parseWorktreeIncludeFile(repoPath);
        const inputInclude = (input.worktreeInclude ?? []).map((entry) =>
          validateWorktreeIncludeEntry(entry, 'worktreeInclude'),
        );
        worktreeInclude = mergeUniqueStrings(parsedInclude, inputInclude);
        linkedRepoDocPaths = [...input.linkedRepoDocPaths];
      }
    }

    const id = EntityIdSchema.parse(this.idGenerator());
    const createdAt = this.now();
    ensureWorkspaceMemoryDirectoryHierarchy(this.statePaths);
    const memoryPath = resolveWorkspaceMemoryPath(this.statePaths, id);
    initializeEmptyMarkdownMemory(memoryPath);

    let workspace: Workspace;
    try {
      workspace = this.workspacesRepo.create({
        id,
        name,
        kind,
        repoPath,
        defaultBranch,
        defaultTrustMode: input.defaultTrustMode,
        worktreeInitHook,
        worktreeInclude,
        memoryPath,
        linkedRepoDocPaths,
        createdAt,
        updatedAt: createdAt,
      });
    } catch (err) {
      try {
        removeMemoryFileIfPresent(memoryPath, this.statePaths.workspaceMemoriesDir);
      } catch {
        // Best-effort cleanup if DB insert fails; rethrow primary DB error.
      }
      throw err;
    }

    if (workspace.kind === 'folder' && this.onFolderWorkspaceCreated !== undefined) {
      void this.onFolderWorkspaceCreated(workspace);
    }

    this.eventBus.publish({
      event_type: 'workspace.created',
      workspace_id: workspace.id,
      created_at: createdAt,
      payload: { workspace },
    });

    return enrichWorkspaceWithLiveHead(workspace);
  }

  async silentGitInit(id: string, rawInput?: unknown): Promise<SilentGitInitResponse> {
    const existing = this.getWorkspace(id);
    const parsed = SilentGitInitRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid silent git init request.', {
        details: parsed.error.issues,
      });
    }
    const body = parsed.data ?? {
      defaultBranch: 'main',
      initialCommitMessage: 'chore: initialize git repository for isolated worktrees',
    };

    if (existing.repoPath === null || existing.kind === 'virtual') {
      throw new DaemonServiceError(
        400,
        'INVALID_REPO',
        `Workspace "${existing.id}" is virtual and has no directory on disk.`,
      );
    }
    if (existing.kind === 'git') {
      throw new DaemonServiceError(
        409,
        'ALREADY_GIT_REPO',
        `Workspace "${existing.id}" is already a Git repository.`,
      );
    }

    if (this.executionPlansRepo !== undefined) {
      const plans = this.executionPlansRepo.listByWorkspace(existing.id);
      const activePlan = plans.find((p) => isPlanNonTerminalActiveStatus(p.status));
      if (activePlan !== undefined) {
        throw new DaemonServiceError(
          409,
          'ACTIVE_RUN_IN_PROGRESS',
          `Workspace "${existing.id}" has active plan "${activePlan.id}" in status "${activePlan.status}".`,
        );
      }
    }

    if (this.onBeforeSilentGitInit !== undefined) {
      await this.onBeforeSilentGitInit(existing);
    }

    const runner = this.silentGitInitRunner ?? (this.worktreeManager?.silentGitInit ? (i: SilentGitInitInput) => this.worktreeManager!.silentGitInit!(i) : undefined);
    if (runner === undefined) {
      throw new DaemonServiceError(503, 'GIT_NOT_INSTALLED', 'Silent git initialization runner is not configured.');
    }
    let initRes: SilentGitInitResult;
    try {
      initRes = await runner({
        dirPath: existing.repoPath,
        defaultBranch: body.defaultBranch,
        initialCommitMessage: body.initialCommitMessage,
      });
    } catch (err) {
      if (err instanceof WorktreeManagerError) {
        throw new DaemonServiceError(err.statusCode, err.code, err.message, {
          ...(err.details !== undefined ? { details: err.details } : {}),
          cause: err,
        });
      }
      throw err;
    }

    if (this.onAfterSilentGitInit !== undefined) {
      await this.onAfterSilentGitInit(existing);
    }

    const parsedInclude = parseWorktreeIncludeFile(initRes.gitTopLevel);
    const updatedAt = this.now();
    const updated = this.workspacesRepo.update(existing.id, {
      kind: 'git',
      repoPath: initRes.gitTopLevel,
      defaultBranch: initRes.defaultBranch,
      worktreeInclude: parsedInclude,
      updatedAt,
    });
    if (updated === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${existing.id}" not found.`);
    }

    const enriched = enrichWorkspaceWithLiveHead(updated);

    this.eventBus.publish({
      event_type: 'workspace.updated',
      workspace_id: enriched.id,
      created_at: enriched.updatedAt,
      payload: { workspace: enriched },
    });

    return SilentGitInitResponseSchema.parse({
      workspace: enriched,
      initialCommit: initRes.initialCommit,
      defaultBranch: initRes.defaultBranch,
    });
  }

  updateWorkspace(id: string, rawPatch: unknown): Workspace {
    const existing = this.getWorkspace(id);
    const parsed = UpdateWorkspaceRequestSchema.safeParse(rawPatch);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update workspace request.', {
        details: parsed.error.issues,
      });
    }

    const patch = parsed.data;
    let nextKind: WorkspaceKind = patch.kind ?? existing.kind;
    let nextRepoPath = existing.repoPath;
    let nextDefaultBranch = existing.defaultBranch;

    if (patch.repoPath !== undefined) {
      if (patch.repoPath === null) {
        if (patch.kind !== undefined && patch.kind !== 'virtual') {
          throw new DaemonServiceError(
            400,
            'INVALID_BODY',
            `Cannot clear repoPath to null when workspace kind is "${patch.kind}".`,
          );
        }
        nextRepoPath = null;
        nextKind = 'virtual';
      } else {
        if (patch.kind === 'virtual') {
          throw new DaemonServiceError(
            400,
            'INVALID_BODY',
            'Virtual workspace cannot specify a non-null repoPath.',
          );
        }
        if (nextKind === 'folder') {
          nextRepoPath = validateAndCanonicalizeDirectory(patch.repoPath);
          nextDefaultBranch = null;
        } else {
          nextRepoPath = validateAndCanonicalizeGitRepo(patch.repoPath);
          nextKind = 'git';
          if (
            existing.repoPath === null &&
            patch.defaultBranch === undefined &&
            existing.defaultBranch === null
          ) {
            nextDefaultBranch = detectGitDefaultBranch(nextRepoPath);
          }
        }
      }
    } else if (patch.kind !== undefined) {
      if (patch.kind === 'virtual' && nextRepoPath !== null) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          'Cannot set workspace kind to "virtual" without clearing repoPath to null.',
        );
      }
      if (patch.kind !== 'virtual' && nextRepoPath === null) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          `Cannot set workspace kind to "${patch.kind}" when repoPath is null.`,
        );
      }
      if (patch.kind === 'git' && nextRepoPath !== null) {
        nextRepoPath = validateAndCanonicalizeGitRepo(nextRepoPath);
        if (patch.defaultBranch === undefined && existing.defaultBranch === null) {
          nextDefaultBranch = detectGitDefaultBranch(nextRepoPath);
        }
      } else if (patch.kind === 'folder' && patch.defaultBranch === undefined) {
        nextDefaultBranch = null;
      }
    }

    if (patch.defaultBranch !== undefined) {
      nextDefaultBranch = patch.defaultBranch;
    }

    if (nextKind === 'virtual' && nextRepoPath !== null) {
      throw new DaemonServiceError(
        400,
        'INVALID_BODY',
        'Virtual workspace must have repoPath === null.',
      );
    }
    if (nextKind !== 'virtual' && nextRepoPath === null) {
      throw new DaemonServiceError(
        400,
        'INVALID_BODY',
        `Workspace kind "${nextKind}" requires a non-null repoPath.`,
      );
    }

    const nextWorktreeInitHook =
      patch.worktreeInitHook !== undefined ? patch.worktreeInitHook : existing.worktreeInitHook;
    const nextWorktreeInclude =
      patch.worktreeInclude !== undefined
        ? mergeUniqueStrings(
            patch.worktreeInclude.map((entry) =>
              validateWorktreeIncludeEntry(entry, 'worktreeInclude'),
            ),
          )
        : patch.repoPath === null || nextKind === 'folder'
          ? []
          : existing.worktreeInclude;
    const nextLinkedRepoDocPaths =
      patch.linkedRepoDocPaths !== undefined
        ? [...patch.linkedRepoDocPaths]
        : existing.linkedRepoDocPaths;

    if (nextKind === 'folder' && nextDefaultBranch !== null) {
      throw new DaemonServiceError(
        400,
        'INVALID_BODY',
        'defaultBranch must be null when workspace kind is "folder".',
      );
    }

    if (nextRepoPath === null) {
      if (nextDefaultBranch !== null) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          'defaultBranch must be null when workspace is repo-less.',
        );
      }
      if (nextWorktreeInitHook !== null) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          'worktreeInitHook must be null when workspace is repo-less.',
        );
      }
      if (nextLinkedRepoDocPaths.length > 0) {
        throw new DaemonServiceError(
          400,
          'INVALID_BODY',
          'linkedRepoDocPaths must be empty when workspace is repo-less.',
        );
      }
    }

    const updatedAt = this.now();
    const updated = this.workspacesRepo.update(existing.id, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(nextKind !== existing.kind ? { kind: nextKind } : {}),
      ...(patch.repoPath !== undefined ? { repoPath: nextRepoPath } : {}),
      ...(patch.defaultBranch !== undefined || nextDefaultBranch !== existing.defaultBranch
        ? { defaultBranch: nextDefaultBranch }
        : {}),
      ...(patch.defaultTrustMode !== undefined ? { defaultTrustMode: patch.defaultTrustMode } : {}),
      ...(patch.worktreeInitHook !== undefined ? { worktreeInitHook: patch.worktreeInitHook } : {}),
      ...(patch.worktreeInclude !== undefined || nextKind !== existing.kind
        ? { worktreeInclude: nextWorktreeInclude }
        : {}),
      ...(patch.linkedRepoDocPaths !== undefined
        ? { linkedRepoDocPaths: nextLinkedRepoDocPaths }
        : {}),
      updatedAt,
    });

    if (updated === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${existing.id}" not found.`);
    }

    this.eventBus.publish({
      event_type: 'workspace.updated',
      workspace_id: updated.id,
      created_at: updated.updatedAt,
      payload: { workspace: updated },
    });

    return enrichWorkspaceWithLiveHead(updated);
  }

  private removeContainedWorktreeDirBestEffort(parentDir: string, candidatePath: string): void {
    try {
      const resolved = path.resolve(candidatePath);
      if (isSameOrContained(parentDir, resolved) && resolved !== path.resolve(parentDir)) {
        fs.rmSync(resolved, { recursive: true, force: true });
      }
    } catch {
      // Best-effort disk-only cleanup when source repository is missing.
    }
  }

  async deleteWorkspace(id: string): Promise<{ id: string; deleted: true }> {
    const existing = this.getWorkspace(id);

    if (this.executionPlansRepo !== undefined) {
      const plans = this.executionPlansRepo.listByWorkspace(existing.id);
      const activePlan = plans.find((p) => isPlanNonTerminalActiveStatus(p.status));
      if (activePlan !== undefined) {
        throw new DaemonServiceError(
          409,
          'WORKSPACE_IN_USE',
          `Workspace "${existing.id}" has active plan "${activePlan.id}" in status "${activePlan.status}".`,
          { details: { planId: activePlan.id, status: activePlan.status } },
        );
      }
    }

    if (this.onBeforeDeleteWorkspace !== undefined) {
      await this.onBeforeDeleteWorkspace(existing);
    }

    if (this.executionPlansRepo !== undefined) {
      const plans = this.executionPlansRepo.listByWorkspace(existing.id);
      const repoExistsOnDisk = existing.repoPath !== null && fs.existsSync(existing.repoPath);
      for (const plan of plans) {
        const subtasks = this.subtasksRepo?.listByPlan(plan.id) ?? [];
        if (repoExistsOnDisk && this.worktreeManager !== undefined) {
          await this.worktreeManager.cleanupPlanWorktrees({
            planId: plan.id,
            repoPath: existing.repoPath!,
            integrationWorktreePath: plan.integrationWorktreePath,
            integrationBranch: plan.integrationBranch,
            subtaskWorktrees: subtasks
              .filter((s) => s.subtaskWorktreePath !== null && s.subtaskBranch !== null)
              .map((s) => ({
                subtaskWorktreePath: s.subtaskWorktreePath!,
                subtaskBranch: s.subtaskBranch!,
              })),
          });
        } else {
          if (plan.integrationWorktreePath !== null) {
            this.removeContainedWorktreeDirBestEffort(
              this.statePaths.integrationWorktreesDir,
              plan.integrationWorktreePath,
            );
          }
          this.removeContainedWorktreeDirBestEffort(
            this.statePaths.integrationWorktreesDir,
            resolveIntegrationWorktreeDir(this.statePaths, plan.id),
          );
          for (const st of subtasks) {
            if (st.subtaskWorktreePath !== null) {
              this.removeContainedWorktreeDirBestEffort(
                this.statePaths.subtaskWorktreesDir,
                st.subtaskWorktreePath,
              );
            }
          }
          this.removeContainedWorktreeDirBestEffort(
            this.statePaths.subtaskWorktreesDir,
            path.join(this.statePaths.subtaskWorktreesDir, plan.id),
          );
          const baselinesRoot = path.join(this.statePaths.worktreesDir, '.baselines');
          this.removeContainedWorktreeDirBestEffort(
            baselinesRoot,
            path.join(baselinesRoot, plan.id),
          );
        }
      }
    }

    const deleted = this.workspacesRepo.delete(existing.id);
    if (!deleted) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${existing.id}" not found.`);
    }

    const memoryPath = existing.memoryPath ?? resolveWorkspaceMemoryPath(this.statePaths, existing.id);
    removeMemoryFileIfPresent(memoryPath, this.statePaths.workspaceMemoriesDir);

    const deletedAt = this.now();
    this.eventBus.publish({
      event_type: 'workspace.deleted',
      workspace_id: existing.id,
      created_at: deletedAt,
      payload: { workspaceId: existing.id },
    });

    return { id: existing.id, deleted: true };
  }

  getWorkspaceMemory(id: string): WorkspaceMemory {
    const ws = this.getWorkspace(id);
    const filePath = ws.memoryPath ?? resolveWorkspaceMemoryPath(this.statePaths, ws.id);
    const { contentMarkdown, updatedAt } = readMarkdownMemory(filePath);

    return WorkspaceMemorySchema.parse({
      workspaceId: ws.id,
      filePath,
      contentMarkdown,
      syncedRepoDocPath: ws.linkedRepoDocPaths[0] ?? null,
      updatedAt: updatedAt ?? ws.updatedAt,
    });
  }

  updateWorkspaceMemory(id: string, rawInput: unknown): WorkspaceMemory {
    const ws = this.getWorkspace(id);
    const oversizedErr = extractOversizedMemoryError(rawInput);
    if (oversizedErr !== null) {
      throw oversizedErr;
    }

    const parsed = UpdateWorkspaceMemoryRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid update workspace memory request.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    if (input.syncedRepoDocPath !== undefined && input.syncedRepoDocPath !== null && ws.repoPath === null) {
      throw new DaemonServiceError(
        400,
        'NOT_GIT_BOUND',
        'Cannot link syncedRepoDocPath on a repo-less Workspace.',
      );
    }

    ensureWorkspaceMemoryDirectoryHierarchy(this.statePaths);
    const filePath = ws.memoryPath ?? resolveWorkspaceMemoryPath(this.statePaths, ws.id);
    const writtenAt = writeMarkdownMemory(filePath, input.contentMarkdown);

    let syncedRepoDocPath: string | null = ws.linkedRepoDocPaths[0] ?? null;
    if (input.syncedRepoDocPath !== undefined) {
      syncedRepoDocPath = input.syncedRepoDocPath;
      if (input.syncedRepoDocPath !== null && ws.linkedRepoDocPaths[0] !== input.syncedRepoDocPath) {
        const nextLinked = [
          input.syncedRepoDocPath,
          ...ws.linkedRepoDocPaths.filter((p) => p !== input.syncedRepoDocPath),
        ];
        this.workspacesRepo.update(ws.id, {
          linkedRepoDocPaths: nextLinked,
          updatedAt: writtenAt,
        });
      }
    }

    const memory = WorkspaceMemorySchema.parse({
      workspaceId: ws.id,
      filePath,
      contentMarkdown: input.contentMarkdown,
      syncedRepoDocPath,
      updatedAt: writtenAt,
    });

    this.eventBus.publish({
      event_type: 'workspace.memory_updated',
      workspace_id: ws.id,
      created_at: writtenAt,
      payload: { memory, action: 'updated' },
    });

    return memory;
  }

  syncWorkspaceMemory(id: string, rawInput: unknown): SyncWorkspaceMemoryResponse {
    let ws = this.getWorkspace(id);
    if (ws.repoPath === null) {
      throw new DaemonServiceError(
        400,
        'NOT_GIT_BOUND',
        'Cannot sync repository documentation on a repo-less Workspace.',
      );
    }

    const parsed = SyncWorkspaceMemoryRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid sync workspace memory request.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const repoDocPath = input.repoDocPath ?? ws.linkedRepoDocPaths[0] ?? 'AGENTS.md';
    const realRepoRoot = validateAndCanonicalizeGitRepo(ws.repoPath);
    const memoryFilePath = ws.memoryPath ?? resolveWorkspaceMemoryPath(this.statePaths, ws.id);

    ensureWorkspaceMemoryDirectoryHierarchy(this.statePaths);

    let contentMarkdown: string;
    let updatedAt: string;

    if (input.direction === 'from_repo') {
      const targetRepoDoc = resolveContainedRepoDocPath(realRepoRoot, repoDocPath, 'read');
      let readResult;
      try {
        readResult = readMarkdownMemory(targetRepoDoc);
      } catch (err) {
        if (err instanceof StateRootSecurityError && err.code === 'SYMLINK_REJECTED') {
          throw new DaemonServiceError(400, 'SYMLINK_REJECTED', err.message, { cause: err });
        }
        throw err;
      }
      if (readResult.updatedAt === null) {
        throw new DaemonServiceError(
          404,
          'REPO_DOC_NOT_FOUND',
          `Repository document not found: ${repoDocPath}`,
        );
      }
      contentMarkdown = readResult.contentMarkdown;
      updatedAt = writeMarkdownMemory(memoryFilePath, contentMarkdown);
    } else {
      const currentMem = readMarkdownMemory(memoryFilePath);
      contentMarkdown = currentMem.contentMarkdown;
      const targetRepoDoc = resolveContainedRepoDocPath(realRepoRoot, repoDocPath, 'write');
      try {
        writePrivateFileAtomic(targetRepoDoc, contentMarkdown, { mode: REPO_DOC_FILE_MODE });
      } catch (err) {
        if (err instanceof StateRootSecurityError) {
          throw new DaemonServiceError(
            400,
            err.code === 'SYMLINK_REJECTED' ? 'SYMLINK_REJECTED' : 'INVALID_PATH',
            err.message,
            { cause: err },
          );
        }
        throw err;
      }
      updatedAt = this.now();
    }

    if (input.linkPath && !ws.linkedRepoDocPaths.includes(repoDocPath)) {
      const updatedWs = this.workspacesRepo.update(ws.id, {
        linkedRepoDocPaths: [...ws.linkedRepoDocPaths, repoDocPath],
        updatedAt,
      });
      if (updatedWs !== null) {
        ws = updatedWs;
      }
    }

    const memory = WorkspaceMemorySchema.parse({
      workspaceId: ws.id,
      filePath: memoryFilePath,
      contentMarkdown,
      syncedRepoDocPath: repoDocPath,
      updatedAt,
    });

    const action = input.direction === 'from_repo' ? 'synced_from_repo' : 'synced_to_repo';
    this.eventBus.publish({
      event_type: 'workspace.memory_updated',
      workspace_id: ws.id,
      created_at: updatedAt,
      payload: { memory, action },
    });

    return SyncWorkspaceMemoryResponseSchema.parse({
      memory,
      workspace: ws,
      direction: input.direction,
      repoDocPath,
    });
  }
}
