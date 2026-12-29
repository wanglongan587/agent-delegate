import {
  type ExecutionPlan,
  type SubmitFinalDeliveryInput,
  type SubmitFinalDeliveryOutput,
  type Subtask,
  validateFinalDeliveryReadiness,
} from '@agent-delegate/contracts';
import type { DoctorService } from '../doctor/doctor-service.js';
import type {
  EventsLogRepositoryPort,
  ExecutionPlansRepositoryPort,
  PermissionRequestsRepositoryPort,
  RequirementCardsRepositoryPort,
  RosterAgentsRepositoryPort,
  SqliteTransactionStorePort,
  SubtaskRunsRepositoryPort,
  SubtasksRepositoryPort,
  WorkspacesRepositoryPort,
} from '../../ports/repositories.js';
import type { EventBusFullPort } from '../../ports/runtime.js';
import type { WorktreeManagerPort } from '../../ports/worktree.js';
import type { IntegrationVerifyGatePort } from '../../ports/worktree-isolation.js';
import {
  type ColdStartReviewInvocation,
  runAdversarialReviewGate,
} from './adversarial-review-gate.js';
import type { DagOrchestrator } from './dag-orchestrator.js';
import { emitHighRiskFuseInterrupt } from './high-risk-fuse-interrupt.js';

type FinalDeliveryBlockedCode =
  | 'INTEGRATION_MERGE_CONFLICT'
  | 'INTEGRATION_HIGH_RISK_BLOCKED'
  | 'INTEGRATION_VERIFY_FAILED'
  | 'ADVERSARIAL_REVIEW_REJECTED'
  | 'ADVERSARIAL_REVIEW_ESCALATED';

class FinalDeliveryBlockedError extends Error {
  constructor(
    readonly code: FinalDeliveryBlockedCode,
    readonly details: Record<string, unknown>,
    message: string,
  ) {
    super(message);
    this.name = 'FinalDeliveryBlockedError';
  }
}

interface FinalDeliveryCoordinatorDeps {
  readonly store: SqliteTransactionStorePort;
  readonly workspacesRepo: WorkspacesRepositoryPort;
  readonly rosterAgentsRepo: RosterAgentsRepositoryPort;
  readonly executionPlansRepo: ExecutionPlansRepositoryPort;
  readonly subtasksRepo: SubtasksRepositoryPort;
  readonly subtaskRunsRepo: SubtaskRunsRepositoryPort;
  readonly requirementCardsRepo?: RequirementCardsRepositoryPort;
  readonly eventsLogRepo?: EventsLogRepositoryPort;
  readonly permissionRequestsRepo?: PermissionRequestsRepositoryPort;
  readonly eventBus: EventBusFullPort;
  readonly worktreeManager: WorktreeManagerPort;
  readonly integrationVerifyGate?: IntegrationVerifyGatePort;
  readonly orchestrator: Pick<
    DagOrchestrator,
    'enqueueWakeup' | 'scheduleReadySubtasks' | 'getPermissionRequestsRepo'
  >;
  readonly doctorService?: Pick<DoctorService, 'getCachedReport'>;
  readonly invokeColdStartReviewer?: (
    inv: ColdStartReviewInvocation & {
      readonly planId?: string;
      readonly workspaceId?: string;
      readonly channelId?: string;
    },
  ) => Promise<{ readonly rawText: string; readonly runId?: string | null }>;
}

function resolveIntegrationVerifyCommand(
  explicitCommand: string | undefined,
  subtasks: readonly Subtask[],
): string | null {
  const explicit = explicitCommand?.trim() ?? '';
  if (explicit.length > 0) {
    return explicit;
  }
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const st of subtasks) {
    if (st.status !== 'merged') {
      continue;
    }
    const cmd = st.verifyCommand?.trim() ?? '';
    if (cmd.length === 0 || seen.has(cmd)) {
      continue;
    }
    seen.add(cmd);
    parts.push(cmd);
  }
  return parts.length > 0 ? parts.join(' && ') : null;
}

function hasIntegrationVerifyGate(
  wm: WorktreeManagerPort,
): wm is WorktreeManagerPort & IntegrationVerifyGatePort {
  return (
    typeof (wm as unknown as Partial<IntegrationVerifyGatePort>).runIntegrationVerifyGate ===
    'function'
  );
}

const SHA_HEX_RE = /^[0-9a-f]{40}$/i;

export async function executeSubmitFinalDelivery(
  deps: FinalDeliveryCoordinatorDeps,
  initialPlan: ExecutionPlan,
  input: SubmitFinalDeliveryInput,
  now: () => string,
  idGenerator: () => string,
): Promise<SubmitFinalDeliveryOutput> {
  if (initialPlan.status !== 'running') {
    throw new Error(
      `Cannot submit final delivery for plan "${initialPlan.id}" while in status "${initialPlan.status}".`,
    );
  }
  const workspace = deps.workspacesRepo.findById(initialPlan.workspaceId);
  if (workspace === null || workspace.repoPath === null) {
    throw new Error(`Workspace "${initialPlan.workspaceId}" has no bound directory.`);
  }

  let plan = initialPlan;
  const isWorktreePlan =
    plan.integrationBranch !== null && plan.targetBranch !== null && plan.baseRef !== null;

  const subtasks = deps.subtasksRepo.listByPlan(plan.id);
  const readiness = validateFinalDeliveryReadiness(subtasks);
  if (!readiness.ok) {
    throw new Error(readiness.message);
  }

  const integrationVerifyCommand = resolveIntegrationVerifyCommand(
    input.integrationVerifyCommand,
    subtasks,
  );
  const integrationGate =
    deps.integrationVerifyGate ??
    (hasIntegrationVerifyGate(deps.worktreeManager) ? deps.worktreeManager : undefined);
  const permRepo =
    deps.permissionRequestsRepo ??
    (deps.orchestrator as Partial<DagOrchestrator> | undefined)?.getPermissionRequestsRepo?.() ??
    deps.store.repos?.permissionRequests;

  if (isWorktreePlan && plan.integrationWorktreePath !== null && integrationGate !== undefined) {
    const gateRes = await integrationGate.runIntegrationVerifyGate({
      planId: plan.id,
      workspaceId: plan.workspaceId,
      repoPath: workspace.repoPath,
      targetBranch: plan.targetBranch!,
      integrationBranch: plan.integrationBranch!,
      integrationWorktreePath: plan.integrationWorktreePath,
      integrationVerifyCommand,
    });

    if (gateRes.outcome === 'merge_conflict') {
      throw new FinalDeliveryBlockedError(
        'INTEGRATION_MERGE_CONFLICT',
        {
          outcome: 'merge_conflict',
          planId: plan.id,
          conflictFiles: [...gateRes.conflictFiles],
          conflictDetails: gateRes.conflictDetails,
        },
        `Integration gate merge_conflict with "${plan.targetBranch}": ${gateRes.conflictFiles.join(', ') || gateRes.conflictDetails}`,
      );
    }

    if (gateRes.outcome === 'high_risk_blocked') {
      if (SHA_HEX_RE.test(plan.baseRef ?? '') && gateRes.newBaseCommit !== plan.baseRef) {
        plan =
          deps.executionPlansRepo.update(plan.id, {
            baseRef: gateRes.newBaseCommit,
            ...(plan.baselineMode === 'dirty_snapshot'
              ? { baselineMode: 'clean_head' as const }
              : {}),
            dirtySnapshotCommit: null,
            updatedAt: now(),
          }) ?? plan;
      }
      const plannerAgent = plan.plannerAgentId
        ? deps.rosterAgentsRepo.findById(plan.plannerAgentId)
        : null;
      const permissionRequestId = emitHighRiskFuseInterrupt({
        report: gateRes.fuseReport,
        stage: 'pre_verify',
        planId: plan.id,
        workspaceId: plan.workspaceId,
        channelId: plan.plannerChannelId,
        subtaskId: null,
        runId: `fuse_${plan.id}`,
        sessionId: `fuse_${plan.id}`,
        agentId: plan.plannerAgentId ?? null,
        adapterId: plannerAgent?.adapterId ?? 'claude-code',
        command: integrationVerifyCommand,
        now: now(),
        ...(permRepo !== undefined ? { permissionRequestsRepo: permRepo } : {}),
        eventBus: deps.eventBus,
      });
      const hitSummary = gateRes.fuseReport.hits
        .map((h) => `${h.category}:${h.filePath}`)
        .join(', ');
      throw new FinalDeliveryBlockedError(
        'INTEGRATION_HIGH_RISK_BLOCKED',
        {
          outcome: 'high_risk_blocked',
          planId: plan.id,
          permissionRequestId,
          fuseReport: gateRes.fuseReport,
        },
        `Integration gate high_risk_blocked before integrationVerifyCommand (${hitSummary}). Escalated to Inbox.`,
      );
    }

    if (gateRes.outcome === 'verify_failed') {
      if (SHA_HEX_RE.test(plan.baseRef ?? '') && gateRes.newBaseCommit !== plan.baseRef) {
        plan =
          deps.executionPlansRepo.update(plan.id, {
            baseRef: gateRes.newBaseCommit,
            ...(plan.baselineMode === 'dirty_snapshot'
              ? { baselineMode: 'clean_head' as const }
              : {}),
            dirtySnapshotCommit: null,
            updatedAt: now(),
          }) ?? plan;
      }
      throw new FinalDeliveryBlockedError(
        'INTEGRATION_VERIFY_FAILED',
        {
          outcome: 'verify_failed',
          planId: plan.id,
          exitCode: gateRes.exitCode,
          outputTail: gateRes.outputTail,
        },
        `Integration gate verify_failed (exitCode=${String(gateRes.exitCode)}): ${gateRes.outputTail}`,
      );
    }

    if (gateRes.mainMerged) {
      plan =
        deps.executionPlansRepo.update(plan.id, {
          baseRef: gateRes.newBaseCommit,
          ...(plan.baselineMode === 'dirty_snapshot'
            ? { baselineMode: 'clean_head' as const }
            : {}),
          dirtySnapshotCommit: null,
          updatedAt: now(),
        }) ?? plan;
    }
  }

  if (deps.invokeColdStartReviewer !== undefined) {
    const eventsLogRepo = deps.eventsLogRepo ?? deps.store.repos?.eventsLog;
    if (eventsLogRepo === undefined) {
      throw new Error('eventsLogRepo is required when adversarial review gate is enabled.');
    }
    const reviewerInvoker = deps.invokeColdStartReviewer;
    const advRes = await runAdversarialReviewGate(
      {
        executionPlansRepo: deps.executionPlansRepo,
        subtasksRepo: deps.subtasksRepo,
        subtaskRunsRepo: deps.subtaskRunsRepo,
        ...(deps.requirementCardsRepo !== undefined
          ? { requirementCardsRepo: deps.requirementCardsRepo }
          : {}),
        rosterAgentsRepo: deps.rosterAgentsRepo,
        eventsLogRepo,
        ...(permRepo !== undefined ? { permissionRequestsRepo: permRepo } : {}),
        worktreeManager: deps.worktreeManager,
        eventBus: deps.eventBus,
        invokeColdStartReviewer: (inv) =>
          reviewerInvoker({
            ...inv,
            planId: plan.id,
            workspaceId: plan.workspaceId,
            channelId: plan.plannerChannelId,
          }),
        enqueueWakeup: (w) => deps.orchestrator.enqueueWakeup(w),
        scheduleReadySubtasks: (id) => deps.orchestrator.scheduleReadySubtasks(id),
        ...(deps.doctorService !== undefined
          ? { getDoctorReport: () => deps.doctorService!.getCachedReport() }
          : {}),
        now,
        idGenerator,
      },
      {
        plan,
        repoPath: workspace.repoPath,
        deliverySummary: input.summary,
        verificationNotes: input.verificationNotes,
      },
    );

    if (advRes.outcome === 'rejected_for_rework') {
      throw new FinalDeliveryBlockedError(
        'ADVERSARIAL_REVIEW_REJECTED',
        {
          outcome: 'rejected_for_rework',
          planId: plan.id,
          round: advRes.round,
          blockers: advRes.blockers,
          affectedSubtaskIds: advRes.affectedSubtaskIds,
        },
        `Adversarial review gate rejected_for_rework (round ${String(advRes.round)}): ${advRes.summary}`,
      );
    }

    if (advRes.outcome === 'escalated_to_inbox') {
      throw new FinalDeliveryBlockedError(
        'ADVERSARIAL_REVIEW_ESCALATED',
        {
          outcome: 'escalated_to_inbox',
          planId: plan.id,
          round: advRes.round,
          permissionRequestId: advRes.permissionRequestId,
          blockers: advRes.blockers,
        },
        `Adversarial review gate escalated_to_inbox (round ${String(advRes.round)}): ${advRes.summary}`,
      );
    }
  }

  const diff = isWorktreePlan
    ? await deps.worktreeManager.getPlanDiff({
        repoPath: workspace.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath,
        baseRef: plan.baseRef!,
        dirtySnapshotCommit: plan.dirtySnapshotCommit,
        integrationBranch: plan.integrationBranch!,
        statOnly: true,
      })
    : null;

  const timestamp = now();
  const updatedPlan =
    deps.executionPlansRepo.update(plan.id, {
      status: 'ready_to_merge',
      deliverySummary: input.summary,
      verificationNotes: input.verificationNotes,
      updatedAt: timestamp,
    }) ?? plan;

  let eventReadiness:
    { mainAhead: number; conflictFiles: string[]; conflictCheckSupported: boolean } | undefined;
  if (isWorktreePlan && plan.integrationWorktreePath !== null) {
    try {
      const computed = await deps.worktreeManager.getMergeReadiness({
        planId: plan.id,
        repoPath: workspace.repoPath,
        targetBranch: plan.targetBranch!,
        integrationBranch: plan.integrationBranch!,
        integrationWorktreePath: plan.integrationWorktreePath,
      });
      eventReadiness = {
        mainAhead: computed.mainAhead,
        conflictFiles: [...computed.conflictFiles],
        conflictCheckSupported: computed.conflictCheckSupported,
      };
    } catch {
      eventReadiness = undefined;
    }
  }

  deps.eventBus.publish({
    event_type: 'plan.status_changed',
    workspace_id: updatedPlan.workspaceId,
    channel_id: updatedPlan.plannerChannelId,
    created_at: timestamp,
    payload: {
      planId: updatedPlan.id,
      workspaceId: updatedPlan.workspaceId,
      plannerChannelId: updatedPlan.plannerChannelId,
      previousStatus: plan.status,
      status: 'ready_to_merge',
      ...(eventReadiness !== undefined ? { readiness: eventReadiness } : {}),
    },
  });

  const mergedSubtaskIds = subtasks.filter((s) => s.status === 'merged').map((s) => s.id);

  return {
    planId: updatedPlan.id,
    status: 'ready_to_merge',
    integrationBranch: plan.integrationBranch ?? 'local',
    targetBranch: plan.targetBranch ?? 'local',
    mergedSubtaskIds,
    totalChangedFiles: diff?.files.length ?? 0,
    turnDirective: 'delivery_submitted',
  };
}
