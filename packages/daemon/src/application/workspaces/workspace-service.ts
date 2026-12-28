import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CreateWorkspaceRequestSchema,
  EntityIdSchema,
  SilentGitInitRequestSchema,
  type SilentGitInitResponse,
  SilentGitInitResponseSchema,
  type SyncWorkspaceMemoryResponse,
  UpdateWorkspaceRequestSchema,
  type Workspace,
  type WorkspaceKind,
  type WorkspaceMemory,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import {
  resolveIntegrationWorktreeDir,
  resolveWorkspaceMemoryPath,
  type StatePaths,
} from '../../config/index.js';
import type {
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import {
  type SilentGitInitInput,
  type SilentGitInitResult,
  WorktreeManagerError,
  type WorkspaceWorktreePort,
} from '../../ports/workspace-vcs.js';
import { initializeEmptyMarkdownMemory, removeMemoryFileIfPresent } from './memory-files.js';
import { DaemonServiceError } from './service-errors.js';
import {
  createRedactedRepoPathError,
  detectGitDefaultBranch,
  enrichWorkspaceWithLiveHead,
  ensureWorkspaceMemoryDirectoryHierarchy,
  formatRedactedPathLabel,
  isInsideGitWorkTree,
  isSameOrContainedDir,
  mergeUniqueStrings,
  parseWorktreeIncludeFile,
  scanRootDocs,
  validateAndCanonicalizeDirectory,
  validateAndCanonicalizeGitRepo,
  validateWorktreeIncludeEntry,
} from './workspace-git-probe.js';
import {
  readWorkspaceMemoryRecord,
  syncWorkspaceMemoryWithRepoDoc,
  updateWorkspaceMemoryRecord,
  type WorkspaceMemorySyncDeps,
} from './workspace-memory-sync.js';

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

export class WorkspaceService {
  private readonly statePaths: StatePaths;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly eventBus: EventBus;
  private readonly executionPlansRepo: ExecutionPlansRepository | undefined;
  private readonly subtasksRepo: SubtasksRepository | undefined;
  private readonly worktreeManager: WorkspaceWorktreePort | undefined;
  private readonly onBeforeDeleteWorkspace:
    ((workspace: Workspace) => Promise<void> | void) | undefined;
  private readonly onFolderWorkspaceCreated:
    ((workspace: Workspace) => Promise<void> | void) | undefined;
  private readonly onBeforeSilentGitInit:
    ((workspace: Workspace) => Promise<void> | void) | undefined;
  private readonly onAfterSilentGitInit:
    ((workspace: Workspace) => Promise<void> | void) | undefined;
  private readonly silentGitInitRunner:
    ((input: SilentGitInitInput) => Promise<SilentGitInitResult>) | undefined;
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

  private memorySyncDeps(): WorkspaceMemorySyncDeps {
    return {
      statePaths: this.statePaths,
      workspacesRepo: this.workspacesRepo,
      eventBus: this.eventBus,
      now: this.now,
    };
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
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${parsedId.data}" not found.`,
      );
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

    const runner =
      this.silentGitInitRunner ??
      (this.worktreeManager?.silentGitInit
        ? (i: SilentGitInitInput) => this.worktreeManager!.silentGitInit!(i)
        : undefined);
    if (runner === undefined) {
      throw new DaemonServiceError(
        503,
        'GIT_NOT_INSTALLED',
        'Silent git initialization runner is not configured.',
      );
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
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${existing.id}" not found.`,
      );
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
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${existing.id}" not found.`,
      );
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
      if (isSameOrContainedDir(parentDir, resolved) && resolved !== path.resolve(parentDir)) {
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
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${existing.id}" not found.`,
      );
    }

    const memoryPath =
      existing.memoryPath ?? resolveWorkspaceMemoryPath(this.statePaths, existing.id);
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
    return readWorkspaceMemoryRecord(this.memorySyncDeps(), ws);
  }

  updateWorkspaceMemory(id: string, rawInput: unknown): WorkspaceMemory {
    const ws = this.getWorkspace(id);
    return updateWorkspaceMemoryRecord(this.memorySyncDeps(), ws, rawInput);
  }

  syncWorkspaceMemory(id: string, rawInput: unknown): SyncWorkspaceMemoryResponse {
    const ws = this.getWorkspace(id);
    return syncWorkspaceMemoryWithRepoDoc(this.memorySyncDeps(), ws, rawInput);
  }
}
