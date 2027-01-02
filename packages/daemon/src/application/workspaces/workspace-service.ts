import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  type Channel,
  CreateWorkspaceRequestSchema,
  type DriverRunStatus,
  EntityIdSchema,
  type ExecutionPlan,
  SilentGitInitRequestSchema,
  type SilentGitInitResponse,
  SilentGitInitResponseSchema,
  type Subtask,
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
import {
  type LocalFsPort,
  type MemoryFilesPort,
  requireLocalFs,
  requireMemoryFiles,
} from '../../ports/local-fs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { WorkspaceGitProbePort } from '../../ports/worktree.js';
import {
  readWorkspaceMemoryRecord,
  syncWorkspaceMemoryWithRepoDoc,
  updateWorkspaceMemoryRecord,
  type WorkspaceMemorySyncDeps,
} from './workspace-memory-sync.js';

interface DeleteWorkspaceCleanupSnapshot {
  readonly workspace: Workspace;
  readonly channels: readonly Channel[];
  readonly plans: readonly ExecutionPlan[];
  readonly subtasksByPlan: ReadonlyMap<string, readonly Subtask[]>;
}

export interface WorkspaceServiceOptions {
  readonly statePaths: StatePaths;
  readonly localFs?: LocalFsPort;
  readonly memoryFiles?: MemoryFilesPort;
  readonly workspacesRepo: WorkspacesRepository;
  readonly eventBus: EventBus;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly subtasksRepo?: SubtasksRepository;
  readonly worktreeManager?: WorkspaceWorktreePort;
  readonly gitProbe?: WorkspaceGitProbePort;
  readonly getActiveRunForWorkspace?: (workspaceId: string) => {
    readonly runId: string;
    readonly status: DriverRunStatus;
  } | null;
  readonly getActiveTournamentForWorkspace?: (workspaceId: string) => {
    readonly tournamentId: string;
    readonly status: string;
  } | null;
  readonly listChannelsForWorkspace?: (workspaceId: string) => readonly Channel[];
  readonly onBeforeDeleteWorkspace?: (workspace: Workspace) => Promise<void> | void;
  readonly prepareDeleteWorkspaceCleanup?: (workspace: Workspace) => () => Promise<void> | void;
  readonly onDeleteWorkspaceCleanup?: (
    snapshot: DeleteWorkspaceCleanupSnapshot,
  ) => Promise<void> | void;
  readonly onFolderWorkspaceCreated?: (workspace: Workspace) => Promise<void> | void;
  readonly onBeforeSilentGitInit?: (workspace: Workspace) => Promise<void> | void;
  readonly onAfterSilentGitInit?: (workspace: Workspace) => Promise<void> | void;
  readonly silentGitInitRunner?: (input: SilentGitInitInput) => Promise<SilentGitInitResult>;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
}

export class WorkspaceService {
  private readonly statePaths: StatePaths;
  private readonly localFs: LocalFsPort;
  private readonly memoryFiles: MemoryFilesPort;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly eventBus: EventBus;
  private readonly executionPlansRepo: ExecutionPlansRepository | undefined;
  private readonly subtasksRepo: SubtasksRepository | undefined;
  private readonly worktreeManager: WorkspaceWorktreePort | undefined;
  private readonly gitProbe: WorkspaceGitProbePort;
  private readonly getActiveRunForWorkspace:
    | ((workspaceId: string) => { readonly runId: string; readonly status: DriverRunStatus } | null)
    | undefined;
  private readonly getActiveTournamentForWorkspace:
    | ((workspaceId: string) => { readonly tournamentId: string; readonly status: string } | null)
    | undefined;
  private readonly listChannelsForWorkspace:
    ((workspaceId: string) => readonly Channel[]) | undefined;
  private readonly onBeforeDeleteWorkspace:
    ((workspace: Workspace) => Promise<void> | void) | undefined;
  private readonly prepareDeleteWorkspaceCleanup:
    ((workspace: Workspace) => () => Promise<void> | void) | undefined;
  private readonly onDeleteWorkspaceCleanup:
    ((snapshot: DeleteWorkspaceCleanupSnapshot) => Promise<void> | void) | undefined;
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
    this.localFs = requireLocalFs(options.localFs, 'WorkspaceService');
    this.memoryFiles = requireMemoryFiles(options.memoryFiles, 'WorkspaceService');
    this.workspacesRepo = options.workspacesRepo;
    this.eventBus = options.eventBus;
    this.executionPlansRepo = options.executionPlansRepo;
    this.subtasksRepo = options.subtasksRepo;
    this.worktreeManager = options.worktreeManager;
    if (options.gitProbe === undefined) {
      throw new DaemonServiceError(
        500,
        'GIT_PROBE_MISSING',
        'WorkspaceService gitProbe port is not configured.',
      );
    }
    this.gitProbe = options.gitProbe;
    this.getActiveRunForWorkspace = options.getActiveRunForWorkspace;
    this.getActiveTournamentForWorkspace = options.getActiveTournamentForWorkspace;
    this.listChannelsForWorkspace = options.listChannelsForWorkspace;
    this.onBeforeDeleteWorkspace = options.onBeforeDeleteWorkspace;
    this.prepareDeleteWorkspaceCleanup = options.prepareDeleteWorkspaceCleanup;
    this.onDeleteWorkspaceCleanup = options.onDeleteWorkspaceCleanup;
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
      gitProbe: this.gitProbe,
      memoryFiles: this.memoryFiles,
      now: this.now,
    };
  }

  listWorkspaces(): Workspace[] {
    return this.workspacesRepo.list().map((ws) => this.gitProbe.enrichWorkspaceWithLiveHead(ws));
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
    return this.gitProbe.enrichWorkspaceWithLiveHead(ws);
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
      const realDirPath = this.gitProbe.validateAndCanonicalizeDirectory(targetRawDir);
      name = input.name ?? (path.basename(realDirPath) || realDirPath);

      const isGit = input.kind !== 'folder' && this.gitProbe.isInsideGitWorkTree(realDirPath);
      if (isGit) {
        kind = 'git';
        repoPath = realDirPath;
        defaultBranch =
          input.defaultBranch !== undefined && input.defaultBranch !== null
            ? input.defaultBranch
            : this.gitProbe.detectGitDefaultBranch(realDirPath);
        worktreeInitHook = input.worktreeInitHook ?? null;
        const parsedInclude = this.gitProbe.parseWorktreeIncludeFile(realDirPath);
        const inputInclude = (input.worktreeInclude ?? []).map((entry) =>
          this.gitProbe.validateWorktreeIncludeEntry(entry, 'worktreeInclude'),
        );
        worktreeInclude = this.gitProbe.mergeUniqueStrings(parsedInclude, inputInclude);
        linkedRepoDocPaths = this.gitProbe.mergeUniqueStrings(
          input.linkedRepoDocPaths,
          this.gitProbe.scanRootDocs(realDirPath),
        );
      } else {
        if (input.kind === 'git') {
          const label = this.gitProbe.formatRedactedPathLabel(realDirPath);
          throw this.gitProbe.createRedactedRepoPathError(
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
        linkedRepoDocPaths = this.gitProbe.mergeUniqueStrings(
          input.linkedRepoDocPaths,
          this.gitProbe.scanRootDocs(realDirPath),
        );
      }
    } else {
      name = input.name!;
      if (input.repoPath !== undefined && input.repoPath !== null) {
        kind = 'git';
        repoPath = this.gitProbe.validateAndCanonicalizeGitRepo(input.repoPath);
        defaultBranch =
          input.defaultBranch !== undefined && input.defaultBranch !== null
            ? input.defaultBranch
            : this.gitProbe.detectGitDefaultBranch(repoPath);
        worktreeInitHook = input.worktreeInitHook ?? null;
        const parsedInclude = this.gitProbe.parseWorktreeIncludeFile(repoPath);
        const inputInclude = (input.worktreeInclude ?? []).map((entry) =>
          this.gitProbe.validateWorktreeIncludeEntry(entry, 'worktreeInclude'),
        );
        worktreeInclude = this.gitProbe.mergeUniqueStrings(parsedInclude, inputInclude);
        linkedRepoDocPaths = [...input.linkedRepoDocPaths];
      }
    }

    const id = EntityIdSchema.parse(this.idGenerator());
    const createdAt = this.now();
    this.gitProbe.ensureWorkspaceMemoryDirectoryHierarchy(this.statePaths);
    const memoryPath = resolveWorkspaceMemoryPath(this.statePaths, id);
    this.memoryFiles.initializeEmptyMarkdownMemory(memoryPath);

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
        this.memoryFiles.removeMemoryFileIfPresent(
          memoryPath,
          this.statePaths.workspaceMemoriesDir,
        );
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

    return this.gitProbe.enrichWorkspaceWithLiveHead(workspace);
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

    const parsedInclude = this.gitProbe.parseWorktreeIncludeFile(initRes.gitTopLevel);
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

    const enriched = this.gitProbe.enrichWorkspaceWithLiveHead(updated);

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
          nextRepoPath = this.gitProbe.validateAndCanonicalizeDirectory(patch.repoPath);
          nextDefaultBranch = null;
        } else {
          nextRepoPath = this.gitProbe.validateAndCanonicalizeGitRepo(patch.repoPath);
          nextKind = 'git';
          if (
            existing.repoPath === null &&
            patch.defaultBranch === undefined &&
            existing.defaultBranch === null
          ) {
            nextDefaultBranch = this.gitProbe.detectGitDefaultBranch(nextRepoPath);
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
        nextRepoPath = this.gitProbe.validateAndCanonicalizeGitRepo(nextRepoPath);
        if (patch.defaultBranch === undefined && existing.defaultBranch === null) {
          nextDefaultBranch = this.gitProbe.detectGitDefaultBranch(nextRepoPath);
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
        ? this.gitProbe.mergeUniqueStrings(
            patch.worktreeInclude.map((entry) =>
              this.gitProbe.validateWorktreeIncludeEntry(entry, 'worktreeInclude'),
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

    return this.gitProbe.enrichWorkspaceWithLiveHead(updated);
  }

  private removeContainedWorktreeDirBestEffort(parentDir: string, candidatePath: string): void {
    try {
      const resolved = path.resolve(candidatePath);
      if (
        this.gitProbe.isSameOrContainedDir(parentDir, resolved) &&
        resolved !== path.resolve(parentDir)
      ) {
        this.localFs.rmRecursiveForce(resolved);
      }
    } catch {
      // Best-effort disk-only cleanup when source repository is missing.
    }
  }

  private assertWorkspaceDeletable(workspaceId: string): void {
    if (this.executionPlansRepo !== undefined) {
      const plans = this.executionPlansRepo.listByWorkspace(workspaceId);
      const activePlan = plans.find((p) => isPlanNonTerminalActiveStatus(p.status));
      if (activePlan !== undefined) {
        throw new DaemonServiceError(
          409,
          'WORKSPACE_IN_USE',
          `Workspace "${workspaceId}" has active plan "${activePlan.id}" in status "${activePlan.status}".`,
          { details: { planId: activePlan.id, status: activePlan.status } },
        );
      }
    }
    const activeRun = this.getActiveRunForWorkspace?.(workspaceId) ?? null;
    if (activeRun !== null) {
      throw new DaemonServiceError(
        409,
        'WORKSPACE_IN_USE',
        `Workspace "${workspaceId}" has active run "${activeRun.runId}" in status "${activeRun.status}".`,
        { details: { runId: activeRun.runId, status: activeRun.status } },
      );
    }
    const activeTournament = this.getActiveTournamentForWorkspace?.(workspaceId) ?? null;
    if (activeTournament !== null) {
      throw new DaemonServiceError(
        409,
        'WORKSPACE_IN_USE',
        `Workspace "${workspaceId}" has active tournament "${activeTournament.tournamentId}" in status "${activeTournament.status}".`,
        {
          details: { tournamentId: activeTournament.tournamentId, status: activeTournament.status },
        },
      );
    }
  }

  private async cleanupDeletedWorkspacePlanWorktrees(
    existing: Workspace,
    plans: readonly ExecutionPlan[],
    subtasksByPlan: ReadonlyMap<string, readonly Subtask[]>,
  ): Promise<void> {
    const repoExistsOnDisk = existing.repoPath !== null && this.localFs.exists(existing.repoPath);
    for (const plan of plans) {
      const subtasks = subtasksByPlan.get(plan.id) ?? [];
      try {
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
      } catch {
        // Best-effort cleanup after the workspace row is already deleted; never fail the request.
      }
    }
  }

  async deleteWorkspace(id: string): Promise<{ id: string; deleted: true }> {
    const existing = this.getWorkspace(id);
    this.assertWorkspaceDeletable(existing.id);

    if (this.onBeforeDeleteWorkspace !== undefined) {
      await this.onBeforeDeleteWorkspace(existing);
      this.assertWorkspaceDeletable(existing.id);
    }

    const channels = this.listChannelsForWorkspace?.(existing.id) ?? [];
    const plans = this.executionPlansRepo?.listByWorkspace(existing.id) ?? [];
    const subtasksByPlan = new Map<string, readonly Subtask[]>();
    for (const plan of plans) {
      subtasksByPlan.set(plan.id, this.subtasksRepo?.listByPlan(plan.id) ?? []);
    }
    const runExtraCleanup = this.prepareDeleteWorkspaceCleanup?.(existing);

    // Final activity check and DB deletion are synchronous with no await in between:
    // once the row is deleted, no concurrent plan/run can turn this delete into a 409.
    this.assertWorkspaceDeletable(existing.id);
    const deleted = this.workspacesRepo.delete(existing.id);
    if (!deleted) {
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${existing.id}" not found.`,
      );
    }

    try {
      await this.onDeleteWorkspaceCleanup?.({
        workspace: existing,
        channels,
        plans,
        subtasksByPlan,
      });
    } catch {
      // Post-delete cleanup is best-effort and must never fail a completed deletion.
    }
    await this.cleanupDeletedWorkspacePlanWorktrees(existing, plans, subtasksByPlan);
    try {
      await runExtraCleanup?.();
    } catch {
      // Post-delete extra cleanup (folder snapshots / tournaments / archived snapshots) is best-effort.
    }

    try {
      const memoryPath =
        existing.memoryPath ?? resolveWorkspaceMemoryPath(this.statePaths, existing.id);
      this.memoryFiles.removeMemoryFileIfPresent(memoryPath, this.statePaths.workspaceMemoriesDir);
    } catch {
      // Best-effort memory cleanup after delete; still emit the single workspace.deleted event.
    }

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
