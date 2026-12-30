import {
  type ExecutionPlan,
  type SubmitFinalDeliveryInput,
  type SubmitFinalDeliveryOutput,
  type Subtask,
  validateFinalDeliveryReadiness,
  type VerificationEvidenceBundle,
} from '@agent-delegate/contracts';
import { classifyVerificationTask } from '../../domain/verification/task-verification-policy.js';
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
import type { VerificationRunnerPort } from '../../ports/verification.js';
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
  | 'RED_CHECK_FAILED'
  | 'HOLDOUT_SUITE_FAILED'
  | 'CHARACTERIZATION_MISMATCH'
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
  readonly verificationRunner?: VerificationRunnerPort;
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

function hasVerificationRunner(
  wm: WorktreeManagerPort,
): wm is WorktreeManagerPort & VerificationRunnerPort {
  const candidate = wm as unknown as Partial<VerificationRunnerPort>;
  return (
    typeof candidate.runRedCheck === 'function' &&
    typeof candidate.runHoldoutSuite === 'function' &&
    typeof candidate.runCharacterization === 'function'
  );
}

function formatVerificationNotesWithEvidence(
  userNotes: string,
  evidence: VerificationEvidenceBundle,
): string {
  const summary = JSON.stringify({
    taskKind: evidence.taskKind,
    redCheck: {
      status: evidence.redCheck.status,
      exitCode: evidence.redCheck.exitCode,
      reason: evidence.redCheck.reason,
    },
    holdoutSuite: {
      status: evidence.holdoutSuite.status,
      exitCode: evidence.holdoutSuite.exitCode,
      reason: evidence.holdoutSuite.reason,
    },
    characterization: {
      status: evidence.characterization.status,
      totalSnapshots: evidence.characterization.totalSnapshots,
      mismatches: evidence.characterization.mismatches,
    },
    recordedAt: evidence.recordedAt,
  });
  const base = userNotes.trim();
  return base.length > 0
    ? `${base}\n\n[verification_evidence]\n${summary}`
    : `[verification_evidence]\n${summary}`;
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

  let evidenceBundle: VerificationEvidenceBundle | undefined;
  const verificationRunner =
    deps.verificationRunner ??
    (hasVerificationRunner(deps.worktreeManager) ? deps.worktreeManager : undefined);
  if (verificationRunner !== undefined) {
    const effectiveBase = plan.dirtySnapshotCommit ?? plan.baseRef;
    let redRes: Awaited<ReturnType<VerificationRunnerPort['runRedCheck']>>;
    if (
      isWorktreePlan &&
      plan.integrationWorktreePath !== null &&
      effectiveBase !== null &&
      plan.integrationBranch !== null
    ) {
      const planStat = await deps.worktreeManager.getPlanDiff({
        repoPath: workspace.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath,
        baseRef: plan.baseRef!,
        dirtySnapshotCommit: plan.dirtySnapshotCommit,
        integrationBranch: plan.integrationBranch,
        statOnly: true,
      });
      redRes = await verificationRunner.runRedCheck({
        planId: plan.id,
        title: plan.title,
        summary: plan.summary,
        repoPath: workspace.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath,
        baseRef: effectiveBase,
        headRef: plan.integrationBranch,
        changedPaths: planStat.files.map((f) => f.path),
        verifyCommand: integrationVerifyCommand,
        worktreeInclude: workspace.worktreeInclude,
        workspaceId: plan.workspaceId,
      });
      if (redRes.receipt.status === 'failed') {
        throw new FinalDeliveryBlockedError(
          'RED_CHECK_FAILED',
          { outcome: 'red_check_failed', planId: plan.id, receipt: redRes.receipt },
          `Red Check blocked delivery: ${redRes.receipt.reason}`,
        );
      }
    } else {
      const taskKind = classifyVerificationTask({
        title: plan.title,
        summary: plan.summary,
        changedPaths: [],
      });
      redRes = {
        taskKind,
        receipt: {
          status: 'not_run',
          taskKind,
          baseRef: null,
          testFiles: [],
          inlineSkippedFiles: [],
          exitCode: null,
          reason: 'Red Check skipped for non-worktree plan.',
          outputTail: '',
        },
      };
    }

    const targetDir =
      isWorktreePlan && plan.integrationWorktreePath !== null
        ? plan.integrationWorktreePath
        : workspace.repoPath;
    const holdoutReceipt = await verificationRunner.runHoldoutSuite({
      planId: plan.id,
      workspaceId: plan.workspaceId,
      integrationWorktreePath: targetDir,
    });
    if (holdoutReceipt.status === 'failed') {
      throw new FinalDeliveryBlockedError(
        'HOLDOUT_SUITE_FAILED',
        { outcome: 'holdout_suite_failed', planId: plan.id, receipt: holdoutReceipt },
        `Holdout suite blocked delivery: ${holdoutReceipt.reason}`,
      );
    }

    const charReceipt = await verificationRunner.runCharacterization({
      planId: plan.id,
      workspaceId: plan.workspaceId,
      integrationWorktreePath: targetDir,
    });
    if (charReceipt.status === 'failed') {
      throw new FinalDeliveryBlockedError(
        'CHARACTERIZATION_MISMATCH',
        { outcome: 'characterization_mismatch', planId: plan.id, receipt: charReceipt },
        `Characterization baseline mismatch: ${charReceipt.reason}`,
      );
    }

    evidenceBundle = {
      taskKind: redRes.taskKind,
      redCheck: redRes.receipt,
      holdoutSuite: holdoutReceipt,
      characterization: charReceipt,
      recordedAt: now(),
    };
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
  const persistedNotes =
    evidenceBundle !== undefined
      ? formatVerificationNotesWithEvidence(input.verificationNotes, evidenceBundle)
      : input.verificationNotes;
  const updatedPlan =
    deps.executionPlansRepo.update(plan.id, {
      status: 'ready_to_merge',
      deliverySummary: input.summary,
      verificationNotes: persistedNotes,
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
      ...(evidenceBundle !== undefined ? { verificationEvidence: evidenceBundle } : {}),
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
