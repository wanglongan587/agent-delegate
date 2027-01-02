import path from 'node:path';
import type { MessageChangedFileRef } from '@agent-delegate/contracts';
import type { McpPermissionServer } from '../adapters/drivers/core/mcp-permission-server.js';
import type { DiffRevertService } from '../adapters/git-overlay/diff-revert-service.js';
import { PrototypeTournamentWorktreeAdapter } from '../adapters/git-overlay/prototype-tournament-worktree.js';
import type { SessionOverlay } from '../adapters/git-overlay/session-overlay.js';
import type { WorktreeManager } from '../adapters/git-overlay/worktree-manager.js';
import type { WorktreeSnapshotService } from '../adapters/git-overlay/worktree-snapshot-service.js';
import type { DoctorService } from '../application/doctor/index.js';
import type { DagOrchestrator, PlanService } from '../application/plans/index.js';
import { PrototypeTournamentService } from '../application/plans/prototype-tournament-service.js';
import { nodeLocalFs } from '../adapters/local-fs/node-local-fs.js';
import type { DriverRunService } from '../application/runs/index.js';
import { createPlannerMcpToolHandlers } from '../transport/mcp/planner-mcp-tools.js';
import type { ConfigureM5ServerContext } from './runtime-types.js';
import { createConfiguredBrowserReceiptRunner } from './wire-browser-receipt.js';
import { createColdStartReviewerInvoker } from './wire-drivers-and-workspaces.js';

export function wireSpecDecisions(p: {
  readonly memory: import('../application/workspaces/automatic-memory-service.js').AutomaticMemoryService;
  readonly ctx: ConfigureM5ServerContext;
  readonly runs: DriverRunService;
  readonly mounter: SessionOverlay;
  readonly mcpServer: McpPermissionServer;
  readonly doctor: DoctorService;
  readonly worktreeManager: WorktreeManager;
  readonly worktreeSnapshots: WorktreeSnapshotService;
  readonly diffRevert: DiffRevertService;
  readonly orchestrator: DagOrchestrator;
  readonly plans: PlanService;
  readonly env?: NodeJS.ProcessEnv;
}) {
  const { ctx, diffRevert, worktreeSnapshots } = p;
  const r = ctx.store.repos;
  const getLastTurnChangedFiles = async (a: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly runId: string;
    readonly roleCode: string | null;
  }): Promise<readonly MessageChangedFileRef[]> => {
    const diff = await diffRevert.getScopedDiff(a.workspaceId, {
      scope: 'last_turn',
      channelId: a.channelId,
      ...(a.runId ? { runId: a.runId } : {}),
      statOnly: true,
    });
    if (diff.truncated) throw new Error('差异超出可审阅范围。');
    return diff.files.map((f): MessageChangedFileRef => ({
      path: f.filePath,
      status: f.status === 'renamed' ? 'modified' : f.status === 'untracked' ? 'added' : f.status,
      added: f.additions,
      removed: f.deletions,
      ...(a.roleCode ? { roleCode: a.roleCode } : {}),
    }));
  };
  p.orchestrator.setGetLastTurnChangedFiles(getLastTurnChangedFiles);
  const unsubscribeWorktreeCleaned = ctx.eventBus.addListener((env) => {
    const pl = env.payload as { subtaskId?: string | null; worktreePath?: string | null } | null;
    if (
      !ctx.store.isOpen ||
      env.event_type !== 'worktree.cleaned' ||
      !env.workspace_id ||
      !pl?.subtaskId ||
      !pl.worktreePath
    )
      return;
    try {
      if (
        r.worktreeSnapshots.findByWorktreePath(path.resolve(pl.worktreePath))?.state === 'active'
      ) {
        const st = r.subtasks.findById(pl.subtaskId);
        worktreeSnapshots.markWorktreeStateByPath(
          env.workspace_id,
          pl.worktreePath,
          st?.status === 'merged' ? 'merged' : 'abandoned',
        );
      }
    } catch {
      /* Best-effort snapshot reconciliation. */
    }
  });
  p.mcpServer.setPlannerToolHandlers(
    createPlannerMcpToolHandlers({
      memory: p.memory,
      store: ctx.store,
      workspacesRepo: r.workspaces,
      rosterAgentsRepo: r.rosterAgents,
      skillsIndexRepo: r.skillsIndex,
      channelsRepo: r.channels,
      messagesRepo: r.messages,
      executionPlansRepo: r.executionPlans,
      subtasksRepo: r.subtasks,
      subtaskRunsRepo: r.subtaskRuns,
      requirementCardsRepo: r.requirementCards,
      deliberateDecisionsRepo: r.deliberateDecisions,
      eventsLogRepo: r.eventsLog,
      permissionRequestsRepo: r.permissionRequests,
      eventBus: ctx.eventBus,
      worktreeManager: p.worktreeManager,
      integrationVerifyGate: p.worktreeManager,
      browserReceiptRunner: createConfiguredBrowserReceiptRunner(ctx.paths, p.env),
      reviewMounter: p.mounter,
      orchestrator: p.orchestrator,
      doctorService: p.doctor,
      currentGroup: (id, taskId) => r.routingGroups.forTask(id, taskId),
      invokeColdStartReviewer: createColdStartReviewerInvoker(p.runs),
      onPlanProposed: (id) => p.plans.handlePlanProposed(id),
      localFs: nodeLocalFs,
      getExtraSecrets: () => [ctx.daemonToken],
      onReadonlyFileAudit: (entry) => {
        if (!ctx.store.isOpen) {
          return;
        }
        try {
          ctx.eventBus.publish({
            event_type: 'readonly_file.accessed',
            workspace_id: entry.workspaceId,
            channel_id: entry.channelId,
            run_id: entry.runId,
            payload: entry,
          });
        } catch {
          // Best-effort audit telemetry when bus is closing.
        }
      },
    }),
  );
  const tournaments = new PrototypeTournamentService({
    repos: r,
    worktreeSnapshotService: p.worktreeSnapshots,
    driverRunService: p.runs,
    eventBus: ctx.eventBus,
    tournamentWorktree: new PrototypeTournamentWorktreeAdapter({ statePaths: ctx.paths }),
    isStoreOpen: () => ctx.store.isOpen,
  });
  p.plans.setTournamentService(tournaments);
  return {
    getLastTurnChangedFiles,
    unsubscribeWorktreeCleaned,
    abortTournaments: () => tournaments.abortAll(),
    disposeTournaments: () => tournaments.dispose(),
  };
}
