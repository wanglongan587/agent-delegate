import { memoryFilesAdapter } from '../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../adapters/local-fs/node-local-fs.js';
import { workspaceGitProbeAdapter } from '../adapters/git-overlay/workspace-git-probe.js';
import fs from 'node:fs';
import path from 'node:path';
import type { DiffScope } from '@agent-delegate/contracts';
import type { DriverRunService } from '../application/runs/index.js';
import { assertPathContained } from '../config/index.js';
import type { DriverProcessSpawnInfo } from '../adapters/drivers/_shared/driver-process-info.js';
import { AntigravityDriver } from '../adapters/drivers/antigravity/index.js';
import { ClaudeCodeDriver } from '../adapters/drivers/claude-code/index.js';
import { CodexDriver } from '../adapters/drivers/codex/index.js';
import { DriverRegistry } from '../adapters/drivers/core/driver-registry.js';
import type { McpPermissionServer } from '../adapters/drivers/core/mcp-permission-server.js';
import type { PermissionBroker } from '../adapters/drivers/core/permission-broker.js';
import { OpenCodeDriver } from '../adapters/drivers/opencode/index.js';
import { PiDriver } from '../adapters/drivers/pi/index.js';
import type { GroupService } from '../application/rooms/index.js';
import type { SessionOverlay } from '../adapters/git-overlay/session-overlay.js';
import type { FolderSnapshotService } from '../adapters/git-overlay/folder-snapshot-service.js';
import type { WorktreeManager } from '../adapters/git-overlay/worktree-manager.js';
import type { DagOrchestrator } from '../application/plans/index.js';
import type { ColdStartReviewInvocation } from '../application/plans/adversarial-review-gate.js';
import { DaemonServiceError } from '../ports/service-errors.js';
import { type ChannelQueueService, WorkspaceService } from '../application/workspaces/index.js';
import type { ConfigureM5ServerContext } from './runtime-types.js';

export function createRegisteredDriverRegistry(params: {
  readonly ctx: ConfigureM5ServerContext;
  readonly mounter: SessionOverlay;
  readonly mcpServer: McpPermissionServer;
  readonly permissionBroker: PermissionBroker;
  readonly driverEnv: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly onProcessSpawned: (info: DriverProcessSpawnInfo) => void;
}): DriverRegistry {
  const { ctx, mounter, mcpServer, permissionBroker, driverEnv, userHomeDir, onProcessSpawned } =
    params;
  const homeOpt = userHomeDir !== undefined ? { userHomeDir } : {};
  const registry = new DriverRegistry();

  registry.register(
    new ClaudeCodeDriver({
      supervisor: ctx.supervisor,
      mounter,
      mcpServer,
      broker: permissionBroker,
      env: driverEnv,
      keepMcpSessionAcrossTurns: true,
      persistentSessionPool: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );
  registry.register(
    new CodexDriver({
      supervisor: ctx.supervisor,
      mounter,
      broker: permissionBroker,
      env: driverEnv,
      persistentSessionPool: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );
  registry.register(
    new OpenCodeDriver({
      supervisor: ctx.supervisor,
      mounter,
      broker: permissionBroker,
      env: driverEnv,
      persistentSessionPool: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );
  registry.register(
    new PiDriver({
      supervisor: ctx.supervisor,
      mounter,
      broker: permissionBroker,
      env: driverEnv,
      persistentSessionPool: true,
      onProcessSpawned,
      assetDir: path.join(ctx.paths.stateDir, 'driver-assets', 'pi'),
      ...homeOpt,
    }),
  );
  registry.register(
    new AntigravityDriver({
      supervisor: ctx.supervisor,
      mounter,
      broker: permissionBroker,
      env: driverEnv,
      persistentSessionPool: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );

  return registry;
}

export function createWorkspaceServiceWithHooks(params: {
  readonly ctx: ConfigureM5ServerContext;
  readonly runs: DriverRunService;
  readonly folderSnapshots: FolderSnapshotService;
  readonly worktreeManager: WorktreeManager;
  readonly channelQueue: ChannelQueueService;
  readonly groups: GroupService;
  readonly orchestrator: DagOrchestrator;
}): WorkspaceService {
  const { ctx, runs, folderSnapshots, worktreeManager, channelQueue, groups, orchestrator } =
    params;

  return new WorkspaceService({
    gitProbe: workspaceGitProbeAdapter,
    localFs: nodeLocalFs,
    memoryFiles: memoryFilesAdapter,
    statePaths: ctx.paths,
    workspacesRepo: ctx.store.repos.workspaces,
    eventBus: ctx.eventBus,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    worktreeManager,
    ...(ctx.silentGitInitRunner !== undefined
      ? { silentGitInitRunner: ctx.silentGitInitRunner }
      : {}),
    onFolderWorkspaceCreated: (workspace) => {
      if (!ctx.store.isOpen || workspace.kind !== 'folder' || workspace.repoPath === null) {
        return;
      }
      folderSnapshots.captureFolderSnapshot({
        workspaceId: workspace.id,
        targetDir: workspace.repoPath,
        isInitialBaseline: true,
        confirmedBaseline: true,
      });
    },
    onBeforeSilentGitInit: (workspace) => {
      if (runs.isRunActiveForWorkspace(workspace.id)) {
        throw new DaemonServiceError(
          409,
          'ACTIVE_RUN_IN_PROGRESS',
          `Workspace "${workspace.id}" has an active writable run in progress; wait for completion before initializing Git.`,
        );
      }
    },
    onAfterSilentGitInit: (workspace) => {
      if (!ctx.store.isOpen) {
        return;
      }
      const scopes = new Set<DiffScope>(['last_turn', 'all_plan', 'working_tree']);
      for (const agent of ctx.store.repos.rosterAgents.list()) {
        if (agent.monogram) {
          scopes.add(`role:${agent.monogram}` as DiffScope);
        }
      }
      const folderSnaps = ctx.store.repos.turnSnapshots
        .listByWorkspace(workspace.id)
        .filter((s) => s.kind === 'folder_snapshot');
      for (const snap of folderSnaps) {
        if (snap.roleCode !== null && snap.roleCode.trim().length > 0) {
          scopes.add(`role:${snap.roleCode.trim()}` as DiffScope);
        }
        ctx.store.repos.turnSnapshots.delete(snap.id);
        if (snap.backupDir !== null) {
          try {
            const resolved = path.resolve(snap.backupDir);
            assertPathContained(ctx.paths.folderSnapshotsDir, resolved);
            fs.rmSync(resolved, { recursive: true, force: true });
          } catch {
            // Best-effort backup directory removal.
          }
        }
      }
      for (const scope of scopes) {
        ctx.store.repos.diffMarks.clearScope(workspace.id, scope);
      }
    },
    onBeforeDeleteWorkspace: async (workspace) => {
      const channels = ctx.store.repos.channels.listByWorkspace(workspace.id);
      for (const ch of channels) {
        channelQueue.clear(ch.id, workspace.id);
        if (ch.type === 'group') {
          await groups.abortAndDisposeChannel(ch.id);
        } else {
          await orchestrator.abortPlannerChannel(ch.id, { includeSubtasks: true });
          await orchestrator.disposePlannerChannelSessions(ch.id);
          await worktreeManager
            .removeDirectChannelWorktree({ channelId: ch.id, workspace })
            .catch(() => {});
        }
      }
      for (const plan of ctx.store.repos.executionPlans.listByWorkspace(workspace.id)) {
        for (const st of ctx.store.repos.subtasks.listByPlan(plan.id)) {
          await orchestrator.disposeSubtaskSession(st);
        }
      }
    },
  });
}

export function createColdStartReviewerInvoker(runs: DriverRunService) {
  return async (
    inv: ColdStartReviewInvocation & {
      readonly planId?: string;
      readonly workspaceId?: string;
      readonly channelId?: string;
    },
  ): Promise<{ readonly rawText: string; readonly runId?: string | null }> => {
    const created = await runs.create(
      {
        ...(inv.workspaceId !== undefined ? { workspaceId: inv.workspaceId } : {}),
        ...(inv.channelId !== undefined ? { channelId: inv.channelId } : {}),
        rosterAgentId: inv.reviewer.id,
        adapterId: inv.reviewer.adapterId,
        sessionId: inv.sessionId,
        prompt: inv.prompt,
        ...(inv.reviewer.model !== null ? { model: inv.reviewer.model } : {}),
        cwd: inv.cwd,
        readOnly: true,
        workspaceBound: true,
      },
      {
        mcpSessionRole: 'executor',
        allowWholeWorkspace: false,
        isolationMode: 'worktree',
        ...(inv.planId !== undefined ? { planId: inv.planId } : {}),
        suppressBusEvents: true,
      },
    );
    try {
      const completion = await runs.waitForRun(created.runId);
      return { rawText: completion.text, runId: completion.runId };
    } finally {
      await runs.disposeSession(inv.sessionId).catch(() => {});
    }
  };
}
