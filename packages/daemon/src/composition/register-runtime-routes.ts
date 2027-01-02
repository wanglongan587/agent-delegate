import fs from 'node:fs';
import path from 'node:path';
import type { MobileGatewayStatus, PermissionRequestRecord } from '@agent-delegate/contracts';
import { assertPathContained, type StatePaths } from '../config/index.js';
import {
  canMobileRejectPlan,
  computeMobileGlobalCounts,
  isHighRiskFusePermission,
  redactMobileSafeText,
} from '../domain/mobile/mobile-triage-policy.js';
import { RequirementCardService } from '../application/rooms/requirement-card-service.js';
import {
  MobileActionError,
  type MobileHighRiskAsset,
  type RunningMobileServer,
  startMobileServer,
} from '../transport/mobile/mobile-server.js';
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
  readonly getMobileGatewayStatus?: () => MobileGatewayStatus | null;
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
    ...(params.getMobileGatewayStatus !== undefined
      ? { getMobileGatewayStatus: params.getMobileGatewayStatus }
      : {}),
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
  readonly statePaths?: Pick<StatePaths, 'stateDir'>;
  readonly onMobileStatusChange?: (status: MobileGatewayStatus | null) => void;
}): Promise<RunningMobileServer> {
  const host = input.env['AGENT_DELEGATE_MOBILE_HOST']?.trim() || '0.0.0.0';
  const port = Number.parseInt(input.env['AGENT_DELEGATE_MOBILE_PORT'] ?? '', 10);

  const resolveLinkedPlanId = (perm: PermissionRequestRecord): string | null => {
    if (perm.runId.startsWith('fuse_') && perm.runId.length > 5) {
      return perm.runId.slice(5);
    }
    const plans = input.bundle.plans.listPlans();
    if (perm.subtaskId) {
      for (const p of plans) {
        if (p.status === 'merged' || p.status === 'cancelled') continue;
        try {
          if (input.bundle.plans.getPlan(p.id).subtasks.some((s) => s.id === perm.subtaskId)) {
            return p.id;
          }
        } catch {
          // ignore
        }
      }
    }
    if (perm.channelId) {
      const chPlan = plans.find(
        (p) =>
          p.plannerChannelId === perm.channelId &&
          p.status !== 'merged' &&
          p.status !== 'cancelled',
      );
      if (chPlan !== undefined) return chPlan.id;
    }
    return null;
  };

  const extractCategories = (description: string): string[] => {
    const body = description.includes('): ')
      ? description.slice(description.indexOf('): ') + 3)
      : description;
    const cats = [
      ...new Set(
        body
          .split(',')
          .map((p) => p.trim().split(':')[0]?.trim() ?? '')
          .filter((c) => c && !c.includes(' '))
          .map(redactMobileSafeText),
      ),
    ];
    return cats.length > 0 ? cats : ['high_risk_supply_chain'];
  };

  const isHighRiskPerm = (requestId: string): boolean =>
    input.bundle.runs
      .listPermissions({ status: 'pending' })
      .some((r) => r.requestId === requestId && isHighRiskFusePermission(r.toolName));

  const server = await startMobileServer({
    host,
    port: Number.isFinite(port) ? port : 0,
    daemonToken: input.daemonToken,
    services: {
      listPending: async () => {
        const allPending = input.bundle.runs.listPermissions({ status: 'pending' });
        const permissions = allPending
          .filter((r) => !isHighRiskFusePermission(r.toolName))
          .map((r) => ({
            requestId: r.requestId,
            toolName: redactMobileSafeText(r.toolName),
            category: r.category,
            description: redactMobileSafeText(r.description),
            targetPaths: (r.targetPaths ?? []).map(redactMobileSafeText),
            command: r.command != null ? redactMobileSafeText(r.command) : null,
            createdAt: r.createdAt,
          }));
        const highRiskAssets: MobileHighRiskAsset[] = [];
        const coveredPlanIds = new Set<string>();
        for (const r of allPending) {
          if (!isHighRiskFusePermission(r.toolName)) continue;
          const planId = resolveLinkedPlanId(r);
          if (planId !== null) coveredPlanIds.add(planId);
          highRiskAssets.push({
            targetId: r.requestId,
            kind: 'high_risk_permission',
            title: redactMobileSafeText(r.description),
            categories: extractCategories(r.description),
            targetPaths: (r.targetPaths ?? []).map(redactMobileSafeText),
            planId,
            createdAt: r.createdAt,
          });
        }
        const allPlans = input.bundle.plans.listPlans();
        const plans = allPlans
          .filter((p) => p.status === 'awaiting_approval')
          .map((p) => ({
            planId: p.id,
            title: redactMobileSafeText(p.title),
            summary: redactMobileSafeText(p.summary),
            subtaskCount: input.bundle.plans.getPlan(p.id).subtasks.length,
            createdAt: p.createdAt,
          }));
        for (const p of allPlans) {
          if (p.status !== 'ready_to_merge' || coveredPlanIds.has(p.id)) continue;
          try {
            const review = await input.bundle.plans.getPlanReviewState(p.id);
            if (review.highRiskFuse?.triggered) {
              highRiskAssets.push({
                targetId: p.id,
                kind: 'high_risk_plan',
                title: redactMobileSafeText(p.title),
                categories: [
                  ...new Set(review.highRiskFuse.hits.map((h) => redactMobileSafeText(h.category))),
                ],
                targetPaths: [
                  ...new Set(review.highRiskFuse.hits.map((h) => redactMobileSafeText(h.filePath))),
                ],
                planId: p.id,
                createdAt: p.updatedAt,
              });
            }
          } catch {
            // ignore transient review-state read errors
          }
        }
        const activeDriverRuns = input.bundle.runs.getRuntimeSummary().activeRuns;
        let runningWorkItems = 0;
        for (const p of allPlans) {
          if (p.status !== 'running') continue;
          try {
            const runningSubtasks = input.bundle.plans
              .getPlan(p.id)
              .subtasks.filter((s) => s.status === 'running').length;
            runningWorkItems += runningSubtasks > 0 ? runningSubtasks : 1;
          } catch {
            runningWorkItems += 1;
          }
        }
        const counts = computeMobileGlobalCounts({
          activeRunCount: Math.max(activeDriverRuns, runningWorkItems),
          pendingPermissionsCount: permissions.length,
          awaitingApprovalPlansCount: plans.length,
          highRiskAssetCount: highRiskAssets.length,
          mergedPlansCount: allPlans.filter((p) => p.status === 'merged').length,
        });
        return { permissions, plans, counts, highRiskAssets };
      },
      isHighRiskPermission: isHighRiskPerm,
      resolvePermission: (requestId, decision) => {
        if (decision === 'allow_once' && isHighRiskPerm(requestId)) {
          throw new MobileActionError(
            400,
            'DECISION_NOT_ALLOWED',
            'High-risk assets cannot be approved via mobile.',
          );
        }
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
      rejectPlan: async (planId, reason) => {
        let detail: ReturnType<M5RuntimeBundle['plans']['getPlan']>;
        try {
          detail = input.bundle.plans.getPlan(planId);
        } catch {
          throw new MobileActionError(404, 'PLAN_NOT_FOUND');
        }
        if (!canMobileRejectPlan(detail.plan.status)) {
          throw new MobileActionError(409, 'INVALID_PLAN_STATUS');
        }
        await input.bundle.plans.cancelPlan(planId, {
          reason: reason ?? '移动端显式拒绝计划',
          cleanupWorktrees: true,
        });
      },
      vetoHighRisk: async (targetId, reason) => {
        const vetoReason = reason ?? '移动端否决高危资产';
        const pendingPerm = input.bundle.runs
          .listPermissions({ status: 'pending' })
          .find((r) => r.requestId === targetId);
        if (pendingPerm !== undefined) {
          input.bundle.runs.resolvePermission(targetId, 'deny', vetoReason);
          const linkedPlanId = resolveLinkedPlanId(pendingPerm);
          if (linkedPlanId !== null) {
            try {
              const linked = input.bundle.plans.getPlan(linkedPlanId);
              if (linked.plan.status !== 'merged' && linked.plan.status !== 'cancelled') {
                await input.bundle.plans.cancelPlan(linkedPlanId, {
                  reason: vetoReason,
                  cleanupWorktrees: true,
                });
              }
            } catch {
              // plan may already be gone
            }
          }
          return;
        }
        let detail: ReturnType<M5RuntimeBundle['plans']['getPlan']>;
        try {
          detail = input.bundle.plans.getPlan(targetId);
        } catch {
          throw new MobileActionError(404, 'NOT_FOUND');
        }
        if (detail.plan.status === 'merged' || detail.plan.status === 'cancelled') {
          throw new MobileActionError(409, 'INVALID_PLAN_STATUS');
        }
        const subtaskIds = new Set(detail.subtasks.map((s) => s.id));
        for (const perm of input.bundle.runs.listPermissions({ status: 'pending' })) {
          if (!isHighRiskFusePermission(perm.toolName)) continue;
          const matchesPlan =
            perm.runId === `fuse_${targetId}` ||
            (perm.subtaskId !== null &&
              perm.subtaskId !== undefined &&
              subtaskIds.has(perm.subtaskId)) ||
            perm.channelId === detail.plan.plannerChannelId;
          if (matchesPlan) {
            input.bundle.runs.resolvePermission(perm.requestId, 'deny', vetoReason);
          }
        }
        await input.bundle.plans.cancelPlan(targetId, {
          reason: vetoReason,
          cleanupWorktrees: true,
        });
      },
    },
    onStarted: (info) => {
      const mobileUrl = `${info.origin}/m`;
      const status: MobileGatewayStatus = {
        enabled: true,
        origin: info.origin,
        url: mobileUrl,
        pairingCode: info.pairingCode,
        pairingExpiresAtMs: info.pairingExpiresAtMs,
        fingerprintSha256: info.fingerprintSha256,
        startedAt: new Date().toISOString(),
      };
      input.onMobileStatusChange?.(status);
      if (input.statePaths !== undefined) {
        const infoFile = path.join(input.statePaths.stateDir, 'mobile-gateway.json');
        try {
          assertPathContained(input.statePaths.stateDir, infoFile);
          if (fs.existsSync(infoFile) && fs.lstatSync(infoFile).isSymbolicLink()) {
            // Never overwrite a symlink.
          } else {
            const tmp = `${infoFile}.tmp-${process.pid}`;
            fs.writeFileSync(tmp, JSON.stringify(status, null, 2), {
              encoding: 'utf8',
              mode: 0o600,
            });
            fs.renameSync(tmp, infoFile);
          }
        } catch {
          // Best-effort secure metadata file write.
        }
      }
      process.stderr.write(
        `[mobile] ${info.origin}\n[mobile] 配对码：${info.pairingCode}（5 分钟内有效，一次性）\n[mobile] 证书指纹 SHA-256：${info.fingerprintSha256}\n`,
      );
    },
  });
  const origClose = server.close.bind(server);
  return {
    ...server,
    async close() {
      input.onMobileStatusChange?.(null);
      if (input.statePaths !== undefined) {
        const infoFile = path.join(input.statePaths.stateDir, 'mobile-gateway.json');
        try {
          if (fs.existsSync(infoFile) && !fs.lstatSync(infoFile).isSymbolicLink()) {
            fs.rmSync(infoFile, { force: true });
          }
        } catch {
          // Best-effort cleanup on close.
        }
      }
      await origClose();
    },
  };
}
