import path from 'node:path';
import { assertPathContained } from '../config/index.js';
import { RequirementCardService } from '../application/rooms/requirement-card-service.js';
import { type RunningMobileServer, startMobileServer } from '../transport/mobile/mobile-server.js';
import { createV4DiffRoutes } from '../transport/http/diff-routes.js';
import { createV4FileRoutes } from '../transport/http/files-routes.js';
import { createLessonsRoutes } from '../transport/http/lessons-routes.js';
import { createM5PlanRoutes } from '../transport/http/plans-routes.js';
import { createM4Routes } from '../transport/http/rooms-routes.js';
import { createV4RoutingRoutes } from '../transport/http/routing-routes.js';
import { createRunsRoutes } from '../transport/http/runs-routes.js';
import { createV4RuntimeRoutes } from '../transport/http/runtime-routes.js';
import { registerStaticSpaRoutes } from '../transport/http/static-spa.js';
import { createM3Routes } from '../transport/http/workspaces-routes.js';
import type {
  ChannelAttachmentService,
  WorkspaceLessonsService,
} from '../application/workspaces/index.js';
import type { ConfigureM5ServerContext, M5RuntimeBundle } from './runtime-types.js';
import type { ResolvedL1EnvConfig } from './runtime-env-config.js';

export function registerRuntimeHttpRoutes(params: {
  readonly ctx: ConfigureM5ServerContext;
  readonly env: NodeJS.ProcessEnv;
  readonly l1EnvConfig: ResolvedL1EnvConfig;
  readonly bundle: Omit<M5RuntimeBundle, 'dispose'>;
  readonly workspaceLessons?: WorkspaceLessonsService;
  readonly channelAttachments: ChannelAttachmentService;
  readonly getSecrets: () => readonly (string | undefined)[];
  readonly awaitStartupRebind: () => Promise<void>;
  readonly disposeIdleWorktreeSessions: (opts: {
    readonly workspaceId?: string | null;
    readonly channelId?: string | null;
    readonly planId?: string | null;
    readonly targetPath?: string | null;
  }) => Promise<void>;
}): void {
  const {
    ctx,
    env,
    l1EnvConfig,
    bundle,
    channelAttachments,
    getSecrets,
    awaitStartupRebind,
    disposeIdleWorktreeSessions,
  } = params;

  for (const route of createRunsRoutes({
    doctor: bundle.doctor,
    runs: bundle.runs,
    mcpServer: bundle.mcpServer,
    quotaClient: bundle.quotaClient,
    getLatestSeqId: () => ctx.eventBus.getLatestSeqId(),
    getActivePlanRunsCount: () => bundle.orchestrator.getActiveRunSummary().activeTotalRuns,
    eventsLogRepo: ctx.store.repos.eventsLog,
    messagesRepo: ctx.store.repos.messages,
    processRunsRepo: ctx.store.repos.processRuns,
    secretSource: getSecrets,
    onDoctorReportReady: awaitStartupRebind,
  })) {
    ctx.server.registerRoute(route);
  }

  for (const route of createM3Routes({
    workspaces: bundle.workspaces,
    roster: bundle.roster,
    skills: bundle.skills,
    doctor: bundle.doctor,
    presets: bundle.presets,
  })) {
    ctx.server.registerRoute(route);
  }

  const requirementCards = new RequirementCardService({
    requirementCardsRepo: ctx.store.repos.requirementCards,
    channelsRepo: ctx.store.repos.channels,
    channelMembersRepo: ctx.store.repos.channelMembers,
    messagesRepo: ctx.store.repos.messages,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    groups: bundle.groups,
    driverRunService: bundle.runs,
    doctorService: bundle.doctor,
    ...(l1EnvConfig.extractionTimeoutMs !== undefined
      ? { extractionTimeoutMs: l1EnvConfig.extractionTimeoutMs }
      : {}),
    ...(l1EnvConfig.l1Model !== undefined ? { extractionModel: l1EnvConfig.l1Model } : {}),
    isStoreOpen: () => ctx.store.isOpen,
  });

  for (const route of createM4Routes({
    groups: bundle.groups,
    requirementCards,
    channelAttachments,
  })) {
    ctx.server.registerRoute(route);
  }

  for (const route of createM5PlanRoutes({ plans: bundle.plans })) {
    ctx.server.registerAuthenticatedRoute(route.method, route.path, route.handler);
  }

  for (const route of createV4RuntimeRoutes({
    modelProbe: bundle.modelProbe,
    driverRunService: bundle.runs,
    channelQueue: bundle.channelQueue,
    groups: bundle.groups,
    dagOrchestrator: bundle.orchestrator,
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    eventBus: ctx.eventBus,
    isStoreOpen: () => ctx.store.isOpen,
  })) {
    ctx.server.registerRoute(route);
  }

  for (const route of createV4DiffRoutes({
    diffRevert: bundle.diffRevert,
    workspaces: bundle.workspaces,
    worktreeSnapshots: bundle.worktreeSnapshots,
    onBeforeApplyCleanup: async (workspaceId, body) => {
      if (bundle.runs.isRunActiveForWorkspace(workspaceId)) {
        return;
      }
      const workspacePlans = ctx.store.repos.executionPlans.listByWorkspace(workspaceId);
      const channelPlans =
        body.channelId !== undefined
          ? workspacePlans.filter((p) => p.plannerChannelId === body.channelId)
          : [];
      const planId =
        body.planId ??
        channelPlans.find(
          (p) =>
            p.status === 'ready_to_merge' ||
            p.status === 'running' ||
            p.status === 'awaiting_approval',
        )?.id ??
        channelPlans[0]?.id ??
        workspacePlans.find((p) => p.status === 'ready_to_merge')?.id ??
        null;
      let targetPath: string | null = null;
      if (body.channelId !== undefined) {
        const directSnapshot = ctx.store.repos.worktreeSnapshots
          .listByWorkspace(workspaceId, { state: 'active' })
          .find((s) => s.channelId === body.channelId);
        if (directSnapshot !== undefined) {
          targetPath = directSnapshot.worktreePath;
        } else {
          const wsWorktreesDir = path.join(ctx.paths.worktreesDir, workspaceId);
          const candidatePath = path.join(wsWorktreesDir, `direct_${body.channelId}`);
          assertPathContained(wsWorktreesDir, candidatePath);
          targetPath = candidatePath;
        }
      }
      await disposeIdleWorktreeSessions({
        workspaceId,
        channelId: body.channelId ?? null,
        planId,
        targetPath,
      });
    },
  })) {
    ctx.server.registerRoute(route);
  }

  for (const route of createV4FileRoutes({ workspaceFiles: bundle.workspaceFiles })) {
    ctx.server.registerRoute(route);
  }

  for (const route of createV4RoutingRoutes({ routingGroups: bundle.routingGroups })) {
    ctx.server.registerRoute(route);
  }

  if (params.workspaceLessons !== undefined) {
    for (const route of createLessonsRoutes({ workspaceLessons: params.workspaceLessons })) {
      ctx.server.registerRoute(route);
    }
  }

  const effectiveWebDistDir = ctx.webDistDir ?? ctx.server.webDistDir;
  registerStaticSpaRoutes(ctx.server, {
    env,
    ...(effectiveWebDistDir !== undefined ? { webDistDir: effectiveWebDistDir } : {}),
  });
}

export async function startMobileSurface(input: {
  readonly bundle: M5RuntimeBundle;
  readonly env: NodeJS.ProcessEnv;
  readonly daemonToken: string;
}): Promise<RunningMobileServer> {
  const host = input.env['AGENT_DELEGATE_MOBILE_HOST']?.trim() || '0.0.0.0';
  const port = Number.parseInt(input.env['AGENT_DELEGATE_MOBILE_PORT'] ?? '', 10);
  const server = await startMobileServer({
    host,
    port: Number.isFinite(port) ? port : 0,
    daemonToken: input.daemonToken,
    services: {
      listPending: () => {
        const permissions = input.bundle.runs.listPermissions({ status: 'pending' }).map((r) => ({
          requestId: r.requestId,
          toolName: r.toolName,
          category: r.category,
          description: r.description,
          targetPaths: r.targetPaths ?? [],
          command: r.command ?? null,
          createdAt: r.createdAt,
        }));
        const plans = input.bundle.plans
          .listPlans()
          .filter((p) => p.status === 'awaiting_approval')
          .map((p) => ({
            planId: p.id,
            title: p.title,
            summary: p.summary,
            subtaskCount: input.bundle.plans.getPlan(p.id).subtasks.length,
            createdAt: p.createdAt,
          }));
        return { permissions, plans };
      },
      resolvePermission: (requestId, decision) => {
        const result = input.bundle.runs.resolvePermission(requestId, decision);
        if (result.status === 'not_found') {
          throw new Error('PERMISSION_NOT_FOUND');
        }
        if (result.status === 'already_resolved') {
          throw new Error('ALREADY_RESOLVED');
        }
      },
      approvePlan: async (planId) => {
        await input.bundle.plans.approvePlan(planId, {});
      },
    },
    onStarted: (info) => {
      process.stderr.write(
        `[mobile] ${info.origin}\n[mobile] 配对码：${info.pairingCode}（5 分钟内有效，一次性）\n[mobile] 证书指纹 SHA-256：${info.fingerprintSha256}\n`,
      );
    },
  });
  return server;
}
