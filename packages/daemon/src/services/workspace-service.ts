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
  type SyncWorkspaceMemoryResponse,
  SyncWorkspaceMemoryRequestSchema,
  SyncWorkspaceMemoryResponseSchema,
  UpdateWorkspaceMemoryRequestSchema,
  UpdateWorkspaceRequestSchema,
  type Workspace,
  type WorkspaceMemory,
  WorkspaceMemorySchema,
} from '@agent-delegate/shared';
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
import type {
  ExecutionPlansRepository,
  SubtasksRepository,
} from '../db/repositories/plans.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import { isPlanNonTerminalActiveStatus } from '../planner/dag-orchestrator.js';
import type { WorktreeManager } from '../planner/worktree-manager.js';
import {
  initializeEmptyMarkdownMemory,
  readMarkdownMemory,
  removeMemoryFileIfPresent,
  writeMarkdownMemory,
} from './memory-files.js';
import { DaemonServiceError } from './service-errors.js';

export interface WorkspaceServiceOptions {
  readonly statePaths: StatePaths;
  readonly workspacesRepo: WorkspacesRepository;
  readonly eventBus: EventBus;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly subtasksRepo?: SubtasksRepository;
  readonly worktreeManager?: Pick<WorktreeManager, 'cleanupPlanWorktrees'>;
  readonly onBeforeDeleteWorkspace?: (workspace: Workspace) => Promise<void> | void;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

const REPO_DOC_FILE_MODE = 0o644;
const REPO_DOC_DIR_MODE = 0o755;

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

function validateAndCanonicalizeGitRepo(rawRepoPath: string): string {
  if (rawRepoPath.includes('\0') || rawRepoPath.trim().length === 0) {
    throw new DaemonServiceError(400, 'INVALID_REPO', 'Repository path must not be empty or contain NUL bytes.');
  }

  const resolved = path.resolve(rawRepoPath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    throw new DaemonServiceError(
      400,
      'INVALID_REPO',
      `Repository path does not exist or cannot be accessed: ${resolved}`,
      { cause: err },
    );
  }

  let realRepoPath: string;
  try {
    realRepoPath = fs.realpathSync(resolved);
  } catch (err) {
    throw new DaemonServiceError(
      400,
      'INVALID_REPO',
      `Repository path cannot be resolved (broken symlink or inaccessible): ${resolved}`,
      { cause: err },
    );
  }

  let targetStat: fs.Stats;
  try {
    targetStat = lst.isSymbolicLink() ? fs.statSync(realRepoPath) : lst;
  } catch (err) {
    throw new DaemonServiceError(
      400,
      'INVALID_REPO',
      `Repository path cannot be inspected: ${realRepoPath}`,
      { cause: err },
    );
  }

  if (!targetStat.isDirectory()) {
    throw new DaemonServiceError(
      400,
      'INVALID_REPO',
      `Repository path is not a directory: ${realRepoPath}`,
    );
  }

  let isInsideWorkTree = '';
  try {
    isInsideWorkTree = execFileSync(
      'git',
      ['-C', realRepoPath, 'rev-parse', '--is-inside-work-tree'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  } catch (err) {
    throw new DaemonServiceError(
      400,
      'NOT_A_GIT_REPO',
      `Directory is not inside a Git work tree: ${realRepoPath}`,
      { cause: err },
    );
  }

  if (isInsideWorkTree !== 'true') {
    throw new DaemonServiceError(
      400,
      'NOT_A_GIT_REPO',
      `Directory is not a Git working tree: ${realRepoPath}`,
    );
  }

  return realRepoPath;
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
        `Refusing symlink directory along repository document path: ${current}`,
      );
    }
    if (!lst.isDirectory()) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        `Expected directory along repository document path: ${current}`,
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
        `Refusing symlink at repository document path: ${targetPath}`,
      );
    }
    if (!targetStat.isFile()) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        `Repository document path is not a regular file: ${targetPath}`,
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
  private readonly worktreeManager: Pick<WorktreeManager, 'cleanupPlanWorktrees'> | undefined;
  private readonly onBeforeDeleteWorkspace:
    | ((workspace: Workspace) => Promise<void> | void)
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
    this.idGenerator = options.idGenerator ?? (() => `ws_${randomUUID()}`);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  listWorkspaces(): Workspace[] {
    return this.workspacesRepo.list();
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
    return ws;
  }

  createWorkspace(rawInput: unknown): Workspace {
    const parsed = CreateWorkspaceRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create workspace request.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    let repoPath: string | null = null;
    let defaultBranch: string | null = null;
    let worktreeInitHook: string | null = null;
    let linkedRepoDocPaths: string[] = [];

    if (input.repoPath !== undefined && input.repoPath !== null) {
      repoPath = validateAndCanonicalizeGitRepo(input.repoPath);
      defaultBranch =
        input.defaultBranch !== undefined && input.defaultBranch !== null
          ? input.defaultBranch
          : detectGitDefaultBranch(repoPath);
      worktreeInitHook = input.worktreeInitHook ?? null;
      linkedRepoDocPaths = [...input.linkedRepoDocPaths];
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
        name: input.name,
        repoPath,
        defaultBranch,
        defaultTrustMode: input.defaultTrustMode,
        worktreeInitHook,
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

    this.eventBus.publish({
      event_type: 'workspace.created',
      workspace_id: workspace.id,
      created_at: createdAt,
      payload: { workspace },
    });

    return workspace;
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
    let nextRepoPath = existing.repoPath;
    let nextDefaultBranch = existing.defaultBranch;

    if (patch.repoPath !== undefined) {
      if (patch.repoPath === null) {
        nextRepoPath = null;
      } else {
        nextRepoPath = validateAndCanonicalizeGitRepo(patch.repoPath);
        if (existing.repoPath === null && patch.defaultBranch === undefined && existing.defaultBranch === null) {
          nextDefaultBranch = detectGitDefaultBranch(nextRepoPath);
        }
      }
    }

    if (patch.defaultBranch !== undefined) {
      nextDefaultBranch = patch.defaultBranch;
    }

    const nextWorktreeInitHook =
      patch.worktreeInitHook !== undefined ? patch.worktreeInitHook : existing.worktreeInitHook;
    const nextLinkedRepoDocPaths =
      patch.linkedRepoDocPaths !== undefined
        ? [...patch.linkedRepoDocPaths]
        : existing.linkedRepoDocPaths;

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
      ...(patch.repoPath !== undefined ? { repoPath: nextRepoPath } : {}),
      ...(patch.defaultBranch !== undefined || nextDefaultBranch !== existing.defaultBranch
        ? { defaultBranch: nextDefaultBranch }
        : {}),
      ...(patch.defaultTrustMode !== undefined ? { defaultTrustMode: patch.defaultTrustMode } : {}),
      ...(patch.worktreeInitHook !== undefined ? { worktreeInitHook: patch.worktreeInitHook } : {}),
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

    return updated;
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
