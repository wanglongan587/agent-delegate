import {
  SyncWorkspaceMemoryRequestSchema,
  type SyncWorkspaceMemoryResponse,
  SyncWorkspaceMemoryResponseSchema,
  UpdateWorkspaceMemoryRequestSchema,
  type Workspace,
  type WorkspaceMemory,
  WorkspaceMemorySchema,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import {
  resolveWorkspaceMemoryPath,
  type StatePaths,
  StateRootSecurityError,
  writePrivateFileAtomic,
} from '../../config/index.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { MemoryFilesPort } from '../../ports/local-fs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { WorkspaceGitProbePort } from '../../ports/worktree.js';

export interface WorkspaceMemorySyncDeps {
  readonly statePaths: StatePaths;
  readonly workspacesRepo: WorkspacesRepository;
  readonly eventBus: EventBus;
  readonly gitProbe: WorkspaceGitProbePort;
  readonly memoryFiles: MemoryFilesPort;
  readonly now: () => string;
}

export function readWorkspaceMemoryRecord(
  deps: WorkspaceMemorySyncDeps,
  ws: Workspace,
): WorkspaceMemory {
  const filePath = ws.memoryPath ?? resolveWorkspaceMemoryPath(deps.statePaths, ws.id);
  const { contentMarkdown, updatedAt } = deps.memoryFiles.readMarkdownMemory(filePath);

  return WorkspaceMemorySchema.parse({
    workspaceId: ws.id,
    filePath,
    contentMarkdown,
    syncedRepoDocPath: ws.linkedRepoDocPaths[0] ?? null,
    updatedAt: updatedAt ?? ws.updatedAt,
  });
}

export function updateWorkspaceMemoryRecord(
  deps: WorkspaceMemorySyncDeps,
  ws: Workspace,
  rawInput: unknown,
): WorkspaceMemory {
  const oversizedErr = deps.gitProbe.extractOversizedMemoryError(rawInput);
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
  if (
    input.syncedRepoDocPath !== undefined &&
    input.syncedRepoDocPath !== null &&
    ws.repoPath === null
  ) {
    throw new DaemonServiceError(
      400,
      'NOT_GIT_BOUND',
      'Cannot link syncedRepoDocPath on a repo-less Workspace.',
    );
  }

  deps.gitProbe.ensureWorkspaceMemoryDirectoryHierarchy(deps.statePaths);
  const filePath = ws.memoryPath ?? resolveWorkspaceMemoryPath(deps.statePaths, ws.id);
  const writtenAt = deps.memoryFiles.writeMarkdownMemory(filePath, input.contentMarkdown);

  let syncedRepoDocPath: string | null = ws.linkedRepoDocPaths[0] ?? null;
  if (input.syncedRepoDocPath !== undefined) {
    syncedRepoDocPath = input.syncedRepoDocPath;
    if (input.syncedRepoDocPath !== null && ws.linkedRepoDocPaths[0] !== input.syncedRepoDocPath) {
      const nextLinked = [
        input.syncedRepoDocPath,
        ...ws.linkedRepoDocPaths.filter((p) => p !== input.syncedRepoDocPath),
      ];
      deps.workspacesRepo.update(ws.id, {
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

  deps.eventBus.publish({
    event_type: 'workspace.memory_updated',
    workspace_id: ws.id,
    created_at: writtenAt,
    payload: { memory, action: 'updated' },
  });

  return memory;
}

export function syncWorkspaceMemoryWithRepoDoc(
  deps: WorkspaceMemorySyncDeps,
  initialWorkspace: Workspace,
  rawInput: unknown,
): SyncWorkspaceMemoryResponse {
  let ws = initialWorkspace;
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
  const realRepoRoot = deps.gitProbe.validateAndCanonicalizeGitRepo(ws.repoPath);
  const memoryFilePath = ws.memoryPath ?? resolveWorkspaceMemoryPath(deps.statePaths, ws.id);

  deps.gitProbe.ensureWorkspaceMemoryDirectoryHierarchy(deps.statePaths);

  let contentMarkdown: string;
  let updatedAt: string;

  if (input.direction === 'from_repo') {
    const targetRepoDoc = deps.gitProbe.resolveContainedRepoDocPath(
      realRepoRoot,
      repoDocPath,
      'read',
    );
    let readResult;
    try {
      readResult = deps.memoryFiles.readMarkdownMemory(targetRepoDoc);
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
    updatedAt = deps.memoryFiles.writeMarkdownMemory(memoryFilePath, contentMarkdown);
  } else {
    const currentMem = deps.memoryFiles.readMarkdownMemory(memoryFilePath);
    contentMarkdown = currentMem.contentMarkdown;
    const targetRepoDoc = deps.gitProbe.resolveContainedRepoDocPath(
      realRepoRoot,
      repoDocPath,
      'write',
    );
    try {
      writePrivateFileAtomic(targetRepoDoc, contentMarkdown, {
        mode: deps.gitProbe.repoDocFileMode,
      });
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
    updatedAt = deps.now();
  }

  if (input.linkPath && !ws.linkedRepoDocPaths.includes(repoDocPath)) {
    const updatedWs = deps.workspacesRepo.update(ws.id, {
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
  deps.eventBus.publish({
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
