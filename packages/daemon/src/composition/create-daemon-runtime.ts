import { SqliteDelegationLedger } from '../adapters/sqlite/repositories/delegation.js';
import { isPidAlive } from '../config/proc-identity.js';
import { createIdleSessionDisposer } from './idle-worktree-sessions.js';
import { handoffToAntigravityCompanion } from '../adapters/host-probe/antigravity-companion.js';
import { defaultStopWin32ProcessTree } from '../adapters/host-probe/command-probe-runner.js';
import { defaultCommandProbeRunner } from '../adapters/host-probe/command-probe-runner.js';
import { createVerifyCommandRunner } from '../adapters/git-overlay/verify-command-runner.js';
import path from 'node:path';
import type { MessageChangedFileRef } from '@agent-delegate/contracts';
import { DriverRunService } from '../application/runs/index.js';
import type {
  DaemonServeConfigureContext,
  DaemonServeConfigureResult,
} from './daemon-serve-runtime.js';
import { CodexQuotaClient } from '../adapters/host-probe/codex-quota-client.js';
import { ModelProbeService } from '../adapters/host-probe/model-probe-service.js';
import { DoctorService } from '../application/doctor/index.js';
import { processLiveSecrets } from '../ports/live-secret-registry.js';
import { McpPermissionServer } from '../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../adapters/drivers/core/permission-broker.js';
import { DeltaEnvelopeRunner, GroupRouter, GroupService } from '../application/rooms/index.js';
import type { RunningMobileServer } from '../transport/mobile/mobile-server.js';
import { SessionOverlay } from '../adapters/git-overlay/session-overlay.js';
import { createPlannerMcpToolHandlers } from '../transport/mcp/planner-mcp-tools.js';
import { DiffRevertService } from '../adapters/git-overlay/diff-revert-service.js';
import { FolderSnapshotService } from '../adapters/git-overlay/folder-snapshot-service.js';
import { TurnSnapshotService } from '../adapters/git-overlay/turn-snapshot-service.js';
import { WorktreeManager } from '../adapters/git-overlay/worktree-manager.js';
import { WorktreeSnapshotService } from '../adapters/git-overlay/worktree-snapshot-service.js';
import {
  DagOrchestrator,
  DEFAULT_SUBTASK_RUN_TIMEOUT_MS,
  PlanService,
} from '../application/plans/index.js';
import { RoutingGroupService, TaskTriageRouter } from '../application/routing/index.js';
import { resolveConfiguredAgentAvailability } from '../application/workspaces/agent-availability.js';
import { DaemonServiceError } from '../ports/service-errors.js';
import { memoryFilesAdapter } from '../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../adapters/local-fs/node-local-fs.js';
import { SkillService } from '../adapters/local-fs/skill-service.js';
import { WorkspaceFileService } from '../adapters/local-fs/workspace-file-service.js';
import {
  ChannelAttachmentService,
  ChannelQueueService,
  PresetInitializer,
  RosterService,
} from '../application/workspaces/index.js';
import { registerRuntimeHttpRoutes, startMobileSurface } from './register-runtime-routes.js';
import {
  buildDriverEnvWithoutL2Secrets,
  collectL2Secrets,
  resolveL1ConfigFromEnv,
  resolveL2ConfigFromEnv,
} from './runtime-env-config.js';
import type {
  ConfigureM5ServerContext,
  M5ConfigureServerOptions,
  M5RuntimeBundle,
} from './runtime-types.js';
import { reconcileInterruptedChannelRunsOnStartup } from './startup-run-reconciler.js';
import {
  createColdStartReviewerInvoker,
  createRegisteredDriverRegistry,
  createWorkspaceServiceWithHooks,
} from './wire-drivers-and-workspaces.js';

export function configureM5Server(ctx: ConfigureM5ServerContext): M5RuntimeBundle {
  const env = ctx.env ?? process.env;
  const userHomeDir = ctx.userHomeDir;
  let disposed = false;
  const l2Config = ctx.l2Config ?? resolveL2ConfigFromEnv(env);
  const driverEnv = buildDriverEnvWithoutL2Secrets(env, l2Config);
  const l2Secrets = collectL2Secrets(env, l2Config);

  const permissionBroker = new PermissionBroker({ repository: ctx.store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken: ctx.daemonToken });
  const mounter = new SessionOverlay({
    statePaths: ctx.paths,
    daemonToken: ctx.daemonToken,
    ...(userHomeDir !== undefined ? { userHomeDir } : {}),
  });
  const getSecrets = (): readonly (string | undefined)[] => [
    ctx.daemonToken,
    ...mcpServer.listActiveSessionTokens(),
    ...processLiveSecrets.list(),
    ...l2Secrets,
  ];
  ctx.server.setSecretSource(getSecrets);

  const homeOpt = userHomeDir !== undefined ? { userHomeDir } : {};
  let runService: DriverRunService | null = null;
  const registry = createRegisteredDriverRegistry({
    ctx,
    mounter,
    mcpServer,
    permissionBroker,
    driverEnv,
    userHomeDir,
    onProcessSpawned: (info) => runService?.handleProcessSpawned(info),
  });

  const quotaClient = new CodexQuotaClient({
    env: driverEnv,
    supervisor: ctx.supervisor,
    ...homeOpt,
  });
  const doctor = new DoctorService({
    probeRunner: defaultCommandProbeRunner,
    registry,
    quotaClient,
    stateDir: ctx.paths.stateDir,
    supervisorBackend: ctx.supervisor.detectBackend(),
    sqliteWal: ctx.store.sqliteWal,
    env: driverEnv,
    ...homeOpt,
  });
  const modelProbe = new ModelProbeService({
    registry,
    doctorService: doctor,
    quotaClient,
    env: driverEnv,
    ...homeOpt,
  });
  const skills = new SkillService({
    statePaths: ctx.paths,
    skillsRepo: ctx.store.repos.skillsIndex,
    rosterRepo: ctx.store.repos.rosterAgents,
    withTransaction: ctx.store.withTransaction.bind(ctx.store),
    eventBus: ctx.eventBus,
    ...homeOpt,
  });
  const roster = new RosterService({
    statePaths: ctx.paths,
    localFs: nodeLocalFs,
    memoryFiles: memoryFilesAdapter,
    rosterRepo: ctx.store.repos.rosterAgents,
    skillsRepo: ctx.store.repos.skillsIndex,
    eventBus: ctx.eventBus,
    getDoctorReport: () => doctor.getCachedReport(),
  });
  const presets = new PresetInitializer({
    statePaths: ctx.paths,
    localFs: nodeLocalFs,
    skillsRepo: ctx.store.repos.skillsIndex,
    rosterRepo: ctx.store.repos.rosterAgents,
    skillService: skills,
    rosterService: roster,
    eventBus: ctx.eventBus,
    isStoreOpen: () => ctx.store.isOpen,
  });

  const worktreeManager = new WorktreeManager({
    statePaths: ctx.paths,
    ...(ctx.prCommandRunner !== undefined ? { prCommandRunner: ctx.prCommandRunner } : {}),
  });
  const turnSnapshots = new TurnSnapshotService({
    statePaths: ctx.paths,
    turnSnapshotsRepo: ctx.store.repos.turnSnapshots,
    worktreeManager,
  });
  const folderSnapshots = new FolderSnapshotService({
    statePaths: ctx.paths,
    turnSnapshotsRepo: ctx.store.repos.turnSnapshots,
  });

  const runs = new DriverRunService({
    registry,
    mounter,
    permissionBroker,
    mcpServer,
    eventBus: ctx.eventBus,
    getBaseUrl: ctx.baseUrlGetter,
    daemonToken: ctx.daemonToken,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    processRunsRepo: ctx.store.repos.processRuns,
    eventsLogRepo: ctx.store.repos.eventsLog,
    statePaths: ctx.paths,
    localFs: nodeLocalFs,
    worktreeSlotIsolation: worktreeManager,
    env: driverEnv,
    keepCompletedSessions: true,
    ...(ctx.globalMaxParallel !== undefined ? { globalMaxParallel: ctx.globalMaxParallel } : {}),
    onBeforeWritableTurn: async (turnCtx) => {
      if (!ctx.store.isOpen) {
        return;
      }
      try {
        if (turnCtx.workspaceKind === 'folder') {
          folderSnapshots.captureFolderSnapshot({
            workspaceId: turnCtx.workspaceId,
            channelId: turnCtx.channelId,
            runId: null,
            roleCode: turnCtx.roleCode,
            targetDir: turnCtx.targetDir,
            driverRunId: turnCtx.runId,
          });
        } else if (turnCtx.workspaceKind === 'git') {
          await turnSnapshots.captureGitSnapshot({
            workspaceId: turnCtx.workspaceId,
            channelId: turnCtx.channelId,
            runId: null,
            roleCode: turnCtx.roleCode,
            targetDir: turnCtx.targetDir,
            driverRunId: turnCtx.runId,
            worktreeSnapshotId: turnCtx.worktreeSnapshotId,
            planId: turnCtx.planId,
            subtaskId: turnCtx.subtaskId,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `agent-delegate-daemon: pre-turn snapshot skipped (${turnCtx.targetDir}): ${msg}\n`,
        );
      }
    },
    onAfterWritableTurn: async (turnCtx) => {
      if (!ctx.store.isOpen) {
        return;
      }
      if (turnCtx.workspaceKind === 'folder') {
        folderSnapshots.captureFolderPostTurnSnapshot({
          workspaceId: turnCtx.workspaceId,
          channelId: turnCtx.channelId,
          runId: null,
          roleCode: turnCtx.roleCode,
          targetDir: turnCtx.targetDir,
          driverRunId: turnCtx.runId,
          changedFiles: turnCtx.changedPaths,
        });
      } else if (turnCtx.workspaceKind === 'git') {
        await turnSnapshots.captureGitPostTurnSnapshot({
          workspaceId: turnCtx.workspaceId,
          channelId: turnCtx.channelId,
          runId: null,
          roleCode: turnCtx.roleCode,
          targetDir: turnCtx.targetDir,
          driverRunId: turnCtx.runId,
          changedFiles: turnCtx.changedPaths,
          worktreeSnapshotId: turnCtx.worktreeSnapshotId,
          planId: turnCtx.planId,
          subtaskId: turnCtx.subtaskId,
        });
      }
    },
    ...homeOpt,
  });
  runService = runs;

  const channelQueue = new ChannelQueueService({
    eventBus: ctx.eventBus,
    channelQueueRepo: ctx.store.repos.channelQueue,
    deferDrainUntilListen: true,
    getLatestMessageId: (channelId) => {
      if (!ctx.store.isOpen) {
        return null;
      }
      const recent = ctx.store.repos.messages.listRecent(channelId, 1);
      return recent.length > 0 ? recent[recent.length - 1]!.id : null;
    },
    isStoreOpen: () => ctx.store.isOpen,
  });
  let orchestratorRef: DagOrchestrator | null = null;
  const worktreeSnapshots = new WorktreeSnapshotService({
    statePaths: ctx.paths,
    worktreeSnapshotsRepo: ctx.store.repos.worktreeSnapshots,
    worktreeManager,
    workspacesRepo: ctx.store.repos.workspaces,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    channelsRepo: ctx.store.repos.channels,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    eventBus: ctx.eventBus,
    isRunActiveForChannel: (channelId) =>
      runs.getActiveRunsForChannel(channelId, { includeSubtasks: true }).length > 0 ||
      (orchestratorRef?.isChannelBusy(channelId) ?? false),
    isStoreOpen: () => ctx.store.isOpen,
  });
  const channelAttachments = new ChannelAttachmentService({
    statePaths: ctx.paths,
    localFs: nodeLocalFs,
    channelsRepo: ctx.store.repos.channels,
  });
  const orchestrator: DagOrchestrator = new DagOrchestrator({
    ledger: new SqliteDelegationLedger(ctx.store),
    reviewDiff: (workspaceId, query) => diffRevert.getScopedDiff(workspaceId, query),
    processAlive: isPidAlive,
    stopWin32ProcessTreeFn: defaultStopWin32ProcessTree,
    antigravityCompanionHandoff: handoffToAntigravityCompanion,
    verifyCommandRunner: createVerifyCommandRunner({ worktreeSlotIsolation: worktreeManager }),
    currentGroup: (id) => ctx.store.repos.routingGroups.findActive(id).group,
    doctorSnapshot: () => doctor.getCachedReport(),
    runTimeoutMs: DEFAULT_SUBTASK_RUN_TIMEOUT_MS,
    store: ctx.store,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    roomAgentSessionsRepo: ctx.store.repos.roomAgentSessions,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    subtaskRunsRepo: ctx.store.repos.subtaskRuns,
    requirementCardsRepo: ctx.store.repos.requirementCards,
    processRunsRepo: ctx.store.repos.processRuns,
    permissionRequestsRepo: ctx.store.repos.permissionRequests,
    eventBus: ctx.eventBus,
    driverRunService: runs,
    mounter,
    channelAttachments,
    worktreeManager,
    worktreeSnapshotService: worktreeSnapshots,
    doctorService: doctor,
    quotaClient,
    statePaths: ctx.paths,
    localFs: nodeLocalFs,
    ...(ctx.globalMaxParallel !== undefined ? { globalMaxParallel: ctx.globalMaxParallel } : {}),
    ...(ctx.wakeupDebounceMs !== undefined ? { wakeupDebounceMs: ctx.wakeupDebounceMs } : {}),
    isStoreOpen: () => ctx.store.isOpen,
    onChannelTurnIdle: (channelId) => channelQueue.drainNextIfIdle(channelId),
  });
  orchestratorRef = orchestrator;
  const disposeIdleWorktreeSessions = createIdleSessionDisposer(ctx, { runs, orchestrator });
  worktreeSnapshots.setOnBeforeArchiveWorktree(async (snapshot) => {
    if (!ctx.store.isOpen) {
      return;
    }
    if (
      snapshot.channelId !== null &&
      (runs.getActiveRunsForChannel(snapshot.channelId, { includeSubtasks: true }).length > 0 ||
        orchestrator.isChannelBusy(snapshot.channelId))
    ) {
      return;
    }
    await disposeIdleWorktreeSessions({
      channelId: snapshot.channelId,
      planId: snapshot.planId,
      targetPath: snapshot.worktreePath,
    });
  });

  const l2TriageOpt =
    l2Config !== undefined
      ? {
          l2Config: {
            endpointUrl: l2Config.endpointUrl,
            model: l2Config.model,
            ...(l2Config.apiKey !== undefined ? { apiKey: l2Config.apiKey } : {}),
            ...(l2Config.timeoutMs !== undefined ? { timeoutMs: l2Config.timeoutMs } : {}),
          },
        }
      : {};
  const taskTriageRouter = new TaskTriageRouter({ ...l2TriageOpt });
  const getDriversModels = (workspacePath?: string | null) =>
    modelProbe
      .getModels({
        refresh: false,
        preferCached: true,
        ...(workspacePath != null ? { workspacePath } : {}),
      })
      .catch(() => null);
  const routingGroups = new RoutingGroupService({
    routingGroupsRepo: ctx.store.repos.routingGroups,
    localFs: nodeLocalFs,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterService: roster,
    triageRouter: taskTriageRouter,
    eventBus: ctx.eventBus,
    getDoctorReport: () => doctor.getCachedReport(),
    getDriversModels,
    getRateLimitedRoleIds: () => orchestrator.getRateLimitedRoleIds(),
    ...l2TriageOpt,
    ...homeOpt,
    env: driverEnv,
  });
  const plans = new PlanService({
    store: ctx.store,
    localFs: nodeLocalFs,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    subtaskRunsRepo: ctx.store.repos.subtaskRuns,
    permissionRequestsRepo: ctx.store.repos.permissionRequests,
    eventBus: ctx.eventBus,
    worktreeManager,
    worktreeSnapshotService: worktreeSnapshots,
    orchestrator,
    routingGroups,
    triageRouter: taskTriageRouter,
    getDoctorReport: () => doctor.getCachedReport(),
    getDriversModels,
  });
  const diffRevert = new DiffRevertService({
    statePaths: ctx.paths,
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    turnSnapshotsRepo: ctx.store.repos.turnSnapshots,
    worktreeSnapshotsRepo: ctx.store.repos.worktreeSnapshots,
    diffMarksRepo: ctx.store.repos.diffMarks,
    worktreeManager,
    turnSnapshotService: turnSnapshots,
    folderSnapshotService: folderSnapshots,
    worktreeSnapshotService: worktreeSnapshots,
    planDelivery: plans,
    isRunActiveForWorkspace: (workspaceId) => runs.isRunActiveForWorkspace(workspaceId),
    eventBus: ctx.eventBus,
    isStoreOpen: () => ctx.store.isOpen,
  });
  const workspaceFiles = new WorkspaceFileService({
    statePaths: ctx.paths,
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    subtaskRunsRepo: ctx.store.repos.subtaskRuns,
    worktreeSnapshotsRepo: ctx.store.repos.worktreeSnapshots,
    worktreeManager,
    diffRevert,
    getActiveReferencedPaths: (input) => runs.getActiveReferencedPaths(input),
    ...homeOpt,
  });
  const getLastTurnChangedFiles = async ({
    workspaceId,
    channelId,
    runId,
    roleCode,
  }: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly runId: string;
    readonly roleCode: string | null;
  }): Promise<readonly MessageChangedFileRef[]> => {
    const diff = await diffRevert.getScopedDiff(workspaceId, {
      scope: 'last_turn',
      channelId,
      ...(runId ? { runId } : {}),
      statOnly: true,
    });
    if (diff.truncated) throw new Error('差异超出可审阅范围。');
    return diff.files.map((f): MessageChangedFileRef => ({
      path: f.filePath,
      status: f.status === 'renamed' ? 'modified' : f.status === 'untracked' ? 'added' : f.status,
      added: f.additions,
      removed: f.deletions,
      ...(roleCode ? { roleCode } : {}),
    }));
  };
  orchestrator.setGetLastTurnChangedFiles(getLastTurnChangedFiles);
  const unsubscribeWorktreeCleaned = ctx.eventBus.addListener((envelope) => {
    if (!ctx.store.isOpen || envelope.event_type !== 'worktree.cleaned') {
      return;
    }
    const payload = envelope.payload as {
      readonly subtaskId?: string | null;
      readonly worktreePath?: string | null;
    } | null;
    if (!payload || !payload.subtaskId || !payload.worktreePath || !envelope.workspace_id) {
      return;
    }
    try {
      const existing = ctx.store.repos.worktreeSnapshots.findByWorktreePath(
        path.resolve(payload.worktreePath),
      );
      if (existing !== null && existing.state === 'active') {
        const subtask = ctx.store.repos.subtasks.findById(payload.subtaskId);
        const nextState = subtask?.status === 'merged' ? 'merged' : 'abandoned';
        worktreeSnapshots.markWorktreeStateByPath(
          envelope.workspace_id,
          payload.worktreePath,
          nextState,
        );
      }
    } catch {
      // Best-effort snapshot reconciliation.
    }
  });
  mcpServer.setPlannerToolHandlers(
    createPlannerMcpToolHandlers({
      store: ctx.store,
      workspacesRepo: ctx.store.repos.workspaces,
      rosterAgentsRepo: ctx.store.repos.rosterAgents,
      skillsIndexRepo: ctx.store.repos.skillsIndex,
      channelsRepo: ctx.store.repos.channels,
      messagesRepo: ctx.store.repos.messages,
      executionPlansRepo: ctx.store.repos.executionPlans,
      subtasksRepo: ctx.store.repos.subtasks,
      subtaskRunsRepo: ctx.store.repos.subtaskRuns,
      requirementCardsRepo: ctx.store.repos.requirementCards,
      eventsLogRepo: ctx.store.repos.eventsLog,
      permissionRequestsRepo: ctx.store.repos.permissionRequests,
      eventBus: ctx.eventBus,
      worktreeManager,
      integrationVerifyGate: worktreeManager,
      reviewMounter: mounter,
      orchestrator,
      doctorService: doctor,
      currentGroup: (id) => ctx.store.repos.routingGroups.findActive(id).group,
      invokeColdStartReviewer: createColdStartReviewerInvoker(runs),
      onPlanProposed: (planId) => plans.handlePlanProposed(planId),
    }),
  );

  const envelopeRunner = new DeltaEnvelopeRunner({
    roomAgentSessionsRepo: ctx.store.repos.roomAgentSessions,
    localFs: nodeLocalFs,
    messagesRepo: ctx.store.repos.messages,
    driverRunService: runs,
    statePaths: ctx.paths,
    channelAttachments,
    isStoreOpen: () => ctx.store.isOpen,
    getLastTurnChangedFiles,
  });
  const l1EnvConfig = resolveL1ConfigFromEnv(env);
  const groupRouter = new GroupRouter({
    driverRunService: runs,
    localFs: nodeLocalFs,
    doctorService: doctor,
    statePaths: ctx.paths,
    ...(l2Config !== undefined ? { l2Config } : {}),
    ...(l1EnvConfig.l1Model !== undefined ? { l1Model: l1EnvConfig.l1Model } : {}),
    ...(l1EnvConfig.l1TimeoutMs !== undefined ? { l1TimeoutMs: l1EnvConfig.l1TimeoutMs } : {}),
  });
  const groups = new GroupService({
    withTransaction: ctx.store.withTransaction.bind(ctx.store),
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    channelMembersRepo: ctx.store.repos.channelMembers,
    messagesRepo: ctx.store.repos.messages,
    roomAgentSessionsRepo: ctx.store.repos.roomAgentSessions,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    eventBus: ctx.eventBus,
    driverRunService: runs,
    envelopeRunner,
    router: groupRouter,
    worktreeManager,
    worktreeSnapshotService: worktreeSnapshots,
    channelAttachments,
    onEnsureDirectChannelWorktree: (ch) => plans.ensureDirectChannelWorktreeForChannel(ch),
    isStoreOpen: () => ctx.store.isOpen,
    isPlannerCompatibleAdapter: (adapterId) => orchestrator.isPlannerCompatibleAdapter(adapterId),
    hasActiveRoutingGroup: (workspaceId) =>
      routingGroups.findPersistedActiveGroup(workspaceId) !== null,
    prepareLead: (channel, patch) => orchestrator.prepareLead(channel, patch),
    onLeadChanged: (channel) => {
      if (channel.pendingLead) orchestrator.requestHandoff(channel);
      else {
        orchestrator.scheduleAsyncReschedule();
        if (!routingGroups.findPersistedActiveGroup(channel.workspaceId)?.classifierConfig.sources)
          plans.handoffAfterStep(channel);
        void channelQueue.drainNextIfIdle(channel.id);
      }
    },
    preparePlannerRoute: (input) => plans.preparePlannerRoute(input),
    onPlannerMessage: (input) => plans.handlePlannerMessage(input),
    onBeforeDeletePlannerChannel: (channel) => plans.handleBeforeDeletePlannerChannel(channel),
    onBeforeDeleteChannel: (channel) => {
      channelQueue.clear(channel.id, channel.workspaceId);
    },
    onChannelTurnIdle: (channelId) => channelQueue.drainNextIfIdle(channelId),
    resolveAgentAvailability: (agent) =>
      resolveConfiguredAgentAvailability(doctor.getCachedReport(), agent),
  });
  channelQueue.configureHandlers({
    isChannelIdle: (channelId) => {
      const ch = ctx.store.repos.channels.findById(channelId);
      return (
        !(ch?.type === 'planner' && (ch.recoveryHold || ch.pendingLead)) &&
        !orchestrator.isChannelBusy(channelId) &&
        !groups.isChannelBusy(channelId) &&
        runs.getActiveRunsForChannel(channelId, { includeSubtasks: false }).length === 0
      );
    },
    onDispatch: async (item) => {
      const ch = ctx.store.repos.channels.findById(item.channelId);
      if (ch === null) {
        throw new DaemonServiceError(
          404,
          'CHANNEL_NOT_FOUND',
          `Channel "${item.channelId}" not found while dispatching queued turn "${item.queueItemId}".`,
        );
      }
      const posted = await groups.postMessage(
        item.channelId,
        {
          content: item.content,
          ...(item.mentionedAgentIds !== undefined
            ? { mentionedAgentIds: [...item.mentionedAgentIds] }
            : {}),
          ...(item.mentionedSkillIds !== undefined
            ? { mentionedSkillIds: [...item.mentionedSkillIds] }
            : {}),
          ...(item.attachmentIds !== undefined ? { attachmentIds: [...item.attachmentIds] } : {}),
        },
        {
          ...(item.roleId !== undefined ? { roleId: item.roleId } : {}),
          ...(item.adapterOverride !== undefined ? { adapterOverride: item.adapterOverride } : {}),
          ...(item.modelOverride !== undefined ? { modelOverride: item.modelOverride } : {}),
          ...(item.effortOverride !== undefined ? { effortOverride: item.effortOverride } : {}),
          immediate: true,
        },
      );
      channelQueue.recordDispatchedMessage(item.queueItemId, posted.message.id);
    },
  });

  reconcileInterruptedChannelRunsOnStartup({
    store: ctx.store,
    eventBus: ctx.eventBus,
  });
  channelQueue.reconcileStartup({
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    eventBus: ctx.eventBus,
  });

  const workspaces = createWorkspaceServiceWithHooks({
    ctx,
    runs,
    folderSnapshots,
    worktreeManager,
    channelQueue,
    groups,
    orchestrator,
  });

  const bundleServices: Omit<M5RuntimeBundle, 'dispose'> = {
    registry,
    permissionBroker,
    mcpServer,
    mounter,
    doctor,
    modelProbe,
    quotaClient,
    runs,
    channelQueue,
    workspaces,
    roster,
    skills,
    presets,
    groups,
    worktreeManager,
    worktreeSnapshots,
    turnSnapshots,
    folderSnapshots,
    diffRevert,
    workspaceFiles,
    orchestrator,
    plans,
    routingGroups,
    taskTriageRouter,
  };

  let startupRebindPromise: Promise<unknown> = Promise.resolve();
  registerRuntimeHttpRoutes({
    ctx,
    env,
    l1EnvConfig,
    bundle: bundleServices,
    channelAttachments,
    getSecrets,
    awaitStartupRebind: async () => {
      await startupRebindPromise;
    },
    disposeIdleWorktreeSessions,
  });

  const initialSeedPromise = (
    !disposed && ctx.store.isOpen ? presets.initializeOnStartup(null) : Promise.resolve(undefined)
  ).catch(() => undefined);
  presets.trackStartupPromise(initialSeedPromise);

  const startupScanPromise = doctor.startStartupScan();
  startupRebindPromise = Promise.all([initialSeedPromise, startupScanPromise])
    .then(([seedResult, report]) => {
      if (disposed || !ctx.store.isOpen) {
        return;
      }
      return presets.rebindDisabledPresets(report, {
        targetAgentIds: seedResult?.createdAgentIds ?? [],
        emitEvents: false,
      });
    })
    .catch(() => {});

  let disposePromise: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (disposePromise !== null) {
      return disposePromise;
    }
    disposed = true;
    unsubscribeWorktreeCleaned();
    disposePromise = (async () => {
      taskTriageRouter.dispose();
      await Promise.allSettled([doctor.dispose(), modelProbe.dispose()]);
      channelQueue.pauseForShutdown();
      channelQueue.dispose();
      groups.abortAll();
      orchestrator.abortAll();
      await runs.disposeAll();
      await Promise.allSettled([groups.whenIdle(), orchestrator.whenIdle(), presets.whenIdle()]);
      mcpServer.close();
      permissionBroker.disposeAll();
    })();
    return disposePromise;
  };

  return {
    ...bundleServices,
    dispose,
  };
}

export function m5ConfigureServer(
  options: M5ConfigureServerOptions = {},
): (
  ctx: DaemonServeConfigureContext,
) => DaemonServeConfigureResult & { readonly bundle: M5RuntimeBundle } {
  return (ctx) => {
    const bundle = configureM5Server({
      ...ctx,
      env: options.env ?? process.env,
      baseUrlGetter: () => ctx.server.address?.baseUrl ?? '',
      ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
      ...(options.prCommandRunner !== undefined
        ? { prCommandRunner: options.prCommandRunner }
        : {}),
      ...(options.silentGitInitRunner !== undefined
        ? { silentGitInitRunner: options.silentGitInitRunner }
        : {}),
      ...(options.wakeupDebounceMs !== undefined
        ? { wakeupDebounceMs: options.wakeupDebounceMs }
        : {}),
      ...(options.globalMaxParallel !== undefined
        ? { globalMaxParallel: options.globalMaxParallel }
        : {}),
      ...(options.l2Config !== undefined ? { l2Config: options.l2Config } : {}),
      ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
    });
    let mobile: RunningMobileServer | null = null;
    const env = options.env ?? process.env;
    return {
      onAfterStart: async () => {
        const managed = ctx.store.repos.workspaces
          .list()
          .filter(
            (ws) => bundle.routingGroups.findPersistedActiveGroup(ws.id)?.classifierConfig.sources,
          );
        if (managed.length || new SqliteDelegationLedger(ctx.store).list().length) {
          await bundle.doctor.startStartupScan().catch(() => null);
          await bundle.orchestrator.recoverDelegations(new Set(ctx.resumedPlanIds ?? []));
          if (ctx.store.isOpen) {
            bundle.plans.resumePendingReviews();
            for (const ws of managed)
              for (const ch of ctx.store.repos.channels.listByWorkspace(ws.id, 'planner'))
                if (ch.type === 'planner' && ch.pendingLead) bundle.orchestrator.requestHandoff(ch);
          }
        }
        await bundle.channelQueue.startDrainAfterListen();
        if (env['AGENT_DELEGATE_MOBILE'] === '1') {
          mobile = await startMobileSurface({ bundle, env, daemonToken: ctx.daemonToken });
        }
      },
      prepareShutdown: () => bundle.channelQueue.pauseForShutdown(),
      dispose: async () => {
        if (mobile !== null) {
          const running = mobile;
          mobile = null;
          await running.close();
        }
        await bundle.dispose();
      },
      bundle,
    };
  };
}
