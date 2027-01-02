import {
  resolveIntegrationVerifyCommand,
  integrationTestsVerified,
} from './plan-delivery-gates.js';
import { reviewCandidates } from '../routing/delegation-policy.js';
import { planTask, taskMessagesFor } from './task-context.js';
import {
  type AdversarialReviewReceipt,
  type ExecutionPlan,
  RedCheckReceiptSchema,
  type SubmitFinalDeliveryInput,
  type SubmitFinalDeliveryOutput,
  validateFinalDeliveryReadiness,
  type VerificationEvidenceBundle,
} from '@agent-delegate/contracts';
import {
  buildDeliberateDecisionKey,
  evaluateClauseTraceMatrix,
} from '../../domain/plan/spec-trace-policy.js';
import { classifyVerificationTask } from '../../domain/verification/task-verification-policy.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import type {
  DeliberateDecisionsRepositoryPort,
  EventsLogRepositoryPort,
  ExecutionPlansRepositoryPort,
  MessagesRepositoryPort,
  PermissionRequestsRepositoryPort,
  RequirementCardsRepositoryPort,
  RosterAgentsRepositoryPort,
  SqliteTransactionStorePort,
  SubtaskRunsRepositoryPort,
  SubtasksRepositoryPort,
  WorkspacesRepositoryPort,
} from '../../ports/repositories.js';
import type { EventBusFullPort } from '../../ports/runtime.js';
import type { BrowserReceiptRunnerPort, VerificationRunnerPort } from '../../ports/verification.js';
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
  | 'ADVERSARIAL_REVIEW_ESCALATED'
  | 'BROWSER_RECEIPT_FAILED';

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
  readonly messagesRepo?: MessagesRepositoryPort;
  readonly store: SqliteTransactionStorePort;
  readonly workspacesRepo: WorkspacesRepositoryPort;
  readonly rosterAgentsRepo: RosterAgentsRepositoryPort;
  readonly executionPlansRepo: ExecutionPlansRepositoryPort;
  readonly subtasksRepo: SubtasksRepositoryPort;
  readonly subtaskRunsRepo: SubtaskRunsRepositoryPort;
  readonly requirementCardsRepo?: RequirementCardsRepositoryPort;
  readonly deliberateDecisionsRepo?: DeliberateDecisionsRepositoryPort;
  readonly eventsLogRepo?: EventsLogRepositoryPort;
  readonly permissionRequestsRepo?: PermissionRequestsRepositoryPort;
  readonly eventBus: EventBusFullPort;
  readonly worktreeManager: WorktreeManagerPort;
  readonly integrationVerifyGate?: IntegrationVerifyGatePort;
  readonly verificationRunner?: VerificationRunnerPort;
  readonly browserReceiptRunner?: BrowserReceiptRunnerPort;
  readonly reviewMounter?: Pick<
    import('../../ports/session-overlay.js').SessionOverlayFullPort,
    'captureWorkspaceBaseline' | 'verifyAllowPaths'
  >;
  readonly orchestrator: Pick<
    DagOrchestrator,
    'enqueueWakeup' | 'scheduleReadySubtasks' | 'getPermissionRequestsRepo'
  > &
    Partial<Pick<DagOrchestrator, 'getRateLimitedRoleIds' | 'priorWriters'>>;
  readonly doctorService?: Pick<DoctorService, 'getCachedReport'>;
  readonly currentGroup?: (
    workspaceId: string,
    taskMessageId?: number,
  ) => import('@agent-delegate/contracts').TaskRoutingGroup | null;
  readonly invokeColdStartReviewer?: (
    inv: ColdStartReviewInvocation & {
      readonly planId?: string;
      readonly workspaceId?: string;
      readonly channelId?: string;
    },
  ) => Promise<{ readonly rawText: string; readonly runId?: string | null }>;
}

function hasIntegrationVerifyGate(
  wm: WorktreeManagerPort,
): wm is WorktreeManagerPort & IntegrationVerifyGatePort {
  return (
    typeof (wm as unknown as Partial<IntegrationVerifyGatePort>).runIntegrationVerifyGate ===
    'function'
  );
}

async function runPlanVerificationGates(
  deps: FinalDeliveryCoordinatorDeps,
  plan: ExecutionPlan,
  repoPath: string,
  isWt: boolean,
  verifyCommand: string | null,
  worktreeInclude: readonly string[],
  now: () => string,
): Promise<VerificationEvidenceBundle | undefined> {
  const wm = deps.worktreeManager as unknown as Partial<VerificationRunnerPort>;
  const runner =
    deps.verificationRunner ??
    (typeof wm.runRedCheck === 'function' ? (wm as VerificationRunnerPort) : undefined);
  const brRunner = deps.browserReceiptRunner;
  if (!runner && !brRunner) return undefined;
  const failIf = <T extends { status: string; reason: string }>(
    r: T,
    c: FinalDeliveryBlockedCode,
    outcome: string,
    msg: string,
  ): T => {
    if (r.status === 'failed')
      throw new FinalDeliveryBlockedError(
        c,
        { outcome, planId: plan.id, receipt: r },
        `${msg}: ${r.reason}`,
      );
    return r;
  };
  const iw = plan.integrationWorktreePath;
  const baseRef = plan.dirtySnapshotCommit ?? plan.baseRef;
  const req = {
    planId: plan.id,
    workspaceId: plan.workspaceId,
    integrationWorktreePath: isWt && iw ? iw : repoPath,
  };
  let taskKind = classifyVerificationTask({
    title: plan.title,
    summary: plan.summary,
    changedPaths: [],
  });
  let redCheck = RedCheckReceiptSchema.parse({
    status: 'not_run',
    taskKind,
    baseRef: baseRef ?? null,
    reason: runner ? 'Non-worktree plan.' : 'Verification runner not configured.',
  });
  let holdoutSuite: VerificationEvidenceBundle['holdoutSuite'] = {
    status: 'not_run',
    suiteDir: null,
    exitCode: null,
    reason: 'Verification runner not configured.',
    outputTail: '',
  };
  let characterization: VerificationEvidenceBundle['characterization'] = {
    status: 'not_run',
    baselineDir: null,
    totalSnapshots: 0,
    mismatches: [],
    reason: 'Verification runner not configured.',
  };
  if (runner) {
    if (isWt && iw && baseRef && plan.integrationBranch) {
      const stat = await deps.worktreeManager.getPlanDiff({
        repoPath,
        integrationWorktreePath: iw,
        baseRef: plan.baseRef!,
        dirtySnapshotCommit: plan.dirtySnapshotCommit,
        integrationBranch: plan.integrationBranch,
        statOnly: true,
      });
      const redRes = await runner.runRedCheck({
        planId: plan.id,
        title: plan.title,
        summary: plan.summary,
        repoPath,
        integrationWorktreePath: iw,
        baseRef,
        headRef: plan.integrationBranch,
        changedPaths: stat.files.map((f) => f.path),
        verifyCommand,
        worktreeInclude,
        workspaceId: plan.workspaceId,
      });
      taskKind = redRes.taskKind;
      redCheck = failIf(
        redRes.receipt,
        'RED_CHECK_FAILED',
        'red_check_failed',
        'Red Check blocked',
      );
    }
    holdoutSuite = failIf(
      await runner.runHoldoutSuite(req),
      'HOLDOUT_SUITE_FAILED',
      'holdout_suite_failed',
      'Holdout failed',
    );
    characterization = failIf(
      await runner.runCharacterization(req),
      'CHARACTERIZATION_MISMATCH',
      'characterization_mismatch',
      'Characterization mismatch',
    );
  }
  const browserReceipt = brRunner
    ? failIf(
        await brRunner.runBrowserReceipt(req),
        'BROWSER_RECEIPT_FAILED',
        'browser_receipt_failed',
        'Browser receipt failed',
      )
    : undefined;
  return {
    taskKind,
    redCheck,
    holdoutSuite,
    characterization,
    ...(browserReceipt !== undefined ? { browserReceipt } : {}),
    recordedAt: now(),
  };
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

  const evidenceBundle = await runPlanVerificationGates(
    deps,
    plan,
    workspace.repoPath,
    isWorktreePlan,
    integrationVerifyCommand,
    workspace.worktreeInclude,
    now,
  );

  const cardRepo = deps.requirementCardsRepo ?? deps.store.repos?.requirementCards;
  const decisionsRepo = deps.deliberateDecisionsRepo ?? deps.store.repos?.deliberateDecisions;
  const linkedCard =
    (plan.requirementCardId ? cardRepo?.findById(plan.requirementCardId) : null) ??
    cardRepo?.listByTargetChannel(plan.plannerChannelId).at(-1) ??
    null;
  if (decisionsRepo !== undefined && linkedCard !== null) {
    const recTs = now();
    const recordList = (
      items: readonly string[],
      prefix: 'card_inv' | 'card_exc',
      excl: boolean,
    ) => {
      for (const item of items) {
        decisionsRepo.upsert({
          workspaceId: plan.workspaceId,
          planId: plan.id,
          requirementCardId: linkedCard.id,
          decisionKey: buildDeliberateDecisionKey(prefix, item),
          title: excl ? `Excluded: ${item}` : item,
          rationale: `${excl ? 'Explicitly excluded scope' : 'Agreed'} in RequirementCard "${linkedCard.title}"`,
          ...(excl ? { rejectedAlternatives: [item] } : {}),
          sourceMessageIds: linkedCard.sourceMessageIds,
          status: 'active',
          updatedAt: recTs,
        });
      }
    };
    recordList(linkedCard.agreedDecisions, 'card_inv', false);
    recordList(linkedCard.excludedScope, 'card_exc', true);
  }

  const taskId =
    deps.messagesRepo && deps.currentGroup
      ? planTask(deps.messagesRepo, plan)?.metadata.sourceTaskId
      : undefined;
  const currentGroup = () => deps.currentGroup?.(plan.workspaceId, taskId);
  const group = currentGroup();
  const managed = group?.classifierConfig.sources !== undefined;
  if (
    managed &&
    taskId &&
    deps.messagesRepo &&
    taskMessagesFor(deps.messagesRepo, plan.plannerChannelId, taskId).some(
      (m) => m.senderType === 'user' && m.metadata.routingReceipt?.requiresTests,
    ) &&
    !(
      isWorktreePlan &&
      integrationGate &&
      plan.integrationWorktreePath &&
      integrationVerifyCommand &&
      integrationTestsVerified(integrationVerifyCommand)
    )
  )
    throw new FinalDeliveryBlockedError(
      'INTEGRATION_VERIFY_FAILED',
      { planId: plan.id },
      '尚未取得本次任务要求的测试通过证据。',
    );
  const blocked = () =>
    new FinalDeliveryBlockedError(
      'ADVERSARIAL_REVIEW_ESCALATED',
      { planId: plan.id, outcome: 'waiting_for_review' },
      '等待独立复核。请检查已授权的复核模型、额度和当前改动版本。',
    );
  const authors = managed
    ? deps.orchestrator.priorWriters?.(plan.plannerChannelId, subtasks)
    : undefined;
  const eligible = () =>
    managed
      ? reviewCandidates(
          group,
          deps.rosterAgentsRepo.list(),
          deps.doctorService?.getCachedReport() ?? null,
          deps.orchestrator.getRateLimitedRoleIds?.(),
        ).filter((a) => !authors?.has(a.id) && !subtasks.some((st) => st.assigneeRosterId === a.id))
      : undefined;
  if (managed && (!deps.invokeColdStartReviewer || !eligible()?.length)) throw blocked();
  let reviewedHead: string | undefined;
  let stillCurrent: (() => Promise<boolean>) | undefined;
  let adversarialReviewReceipt: AdversarialReviewReceipt = {
    status: 'not_run',
    round: 0,
    earlyStopped: false,
    reviewerFamilies: [],
    summary: 'Cold-start adversarial reviewer not configured.',
  };
  if (deps.invokeColdStartReviewer !== undefined) {
    const eventsLogRepo = deps.eventsLogRepo ?? deps.store.repos?.eventsLog;
    if (eventsLogRepo === undefined) {
      throw new Error('eventsLogRepo is required when adversarial review gate is enabled.');
    }
    const reviewerInvoker = deps.invokeColdStartReviewer;
    const cwd = plan.integrationWorktreePath ?? workspace.repoPath;
    const baseline =
      managed && deps.reviewMounter ? await deps.reviewMounter.captureWorkspaceBaseline(cwd) : null;
    const version = () =>
      JSON.stringify(
        deps.subtasksRepo
          .listByPlan(plan.id)
          .map((st) => [
            st.id,
            st.updatedAt,
            st.status,
            st.assigneeRosterId,
            st.verifyCommand,
            deps.subtaskRunsRepo.listBySubtask(st.id).at(-1)?.id,
            deps.subtaskRunsRepo.listBySubtask(st.id).at(-1)?.verifyExitCode,
          ]),
      );
    const before = managed ? version() : '';
    const isReviewCurrent = async (head: string, reviewers: readonly string[]) => {
      if (baseline && deps.reviewMounter) {
        const check = await deps.reviewMounter.verifyAllowPaths(cwd, baseline, [], {
          readOnly: true,
          allowWholeWorkspace: false,
        });
        if (!check.ok || check.changedPaths.length) return false;
      }
      if (isWorktreePlan) {
        const live = await deps.worktreeManager.getPlanDiff({
          repoPath: workspace.repoPath!,
          integrationWorktreePath: plan.integrationWorktreePath,
          baseRef: plan.baseRef!,
          dirtySnapshotCommit: plan.dirtySnapshotCommit,
          integrationBranch: plan.integrationBranch!,
          statOnly: true,
        });
        if (head !== live.headRef) return false;
      }
      const current = currentGroup();
      const livePlan = deps.executionPlansRepo.findById(plan.id);
      return (
        !!current &&
        current.id === group?.id &&
        current.revision === group.revision &&
        livePlan?.status === plan.status &&
        livePlan.updatedAt === plan.updatedAt &&
        version() === before &&
        reviewers.every((id) => eligible()?.some((a) => a.id === id))
      );
    };
    const advRes = await runAdversarialReviewGate(
      {
        executionPlansRepo: deps.executionPlansRepo,
        subtasksRepo: deps.subtasksRepo,
        subtaskRunsRepo: deps.subtaskRunsRepo,
        ...(deps.requirementCardsRepo !== undefined
          ? { requirementCardsRepo: deps.requirementCardsRepo }
          : {}),
        ...(decisionsRepo !== undefined ? { deliberateDecisionsRepo: decisionsRepo } : {}),
        rosterAgentsRepo: deps.rosterAgentsRepo,
        eventsLogRepo,
        ...(permRepo !== undefined ? { permissionRequestsRepo: permRepo } : {}),
        worktreeManager: deps.worktreeManager,
        eventBus: deps.eventBus,
        ...(managed ? { eligibleReviewers: eligible() ?? [], isReviewCurrent } : {}),
        invokeColdStartReviewer: (inv) => {
          if (
            managed &&
            (!eligible()?.some((a) => a.id === inv.reviewer.id) ||
              currentGroup()?.id !== group.id ||
              currentGroup()?.revision !== group.revision)
          )
            throw blocked();
          return reviewerInvoker({
            ...inv,
            planId: plan.id,
            workspaceId: plan.workspaceId,
            channelId: plan.plannerChannelId,
          });
        },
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

    if (advRes.outcome === 'waiting_for_review') throw blocked();
    if (managed && advRes.outcome === 'approved') {
      if (!advRes.reviews.length || !('reviewedHead' in advRes) || !advRes.reviewedHead)
        throw blocked();
      const head = advRes.reviewedHead;
      reviewedHead = head;
      stillCurrent = () =>
        isReviewCurrent(
          head,
          advRes.reviews.map((r) => r.reviewerId),
        );
    }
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

    adversarialReviewReceipt =
      advRes.reviews.length > 0
        ? {
            status: 'passed',
            round: advRes.round,
            ...(reviewedHead ? { reviewedHead } : {}),
            earlyStopped: Boolean(advRes.earlyStopped),
            reviewerFamilies: [...new Set(advRes.reviews.map((r) => r.family))],
            summary: advRes.summary,
          }
        : {
            status: 'skipped',
            round: advRes.round,
            earlyStopped: Boolean(advRes.earlyStopped),
            reviewerFamilies: [],
            summary: advRes.summary,
          };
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

  if (
    managed &&
    (!(await stillCurrent?.()) ||
      currentGroup()?.id !== group.id ||
      currentGroup()?.revision !== group.revision ||
      (diff && reviewedHead !== diff.headRef))
  )
    throw blocked();
  const timestamp = now();
  const baseRef = plan.dirtySnapshotCommit ?? plan.baseRef ?? null;
  const fallbackTaskKind = classifyVerificationTask({
    title: plan.title,
    summary: plan.summary,
    changedPaths: diff?.files.map((f) => f.path) ?? [],
  });
  const finalEvidenceBundle: VerificationEvidenceBundle | undefined =
    evidenceBundle !== undefined
      ? { ...evidenceBundle, adversarialReview: adversarialReviewReceipt }
      : deps.invokeColdStartReviewer !== undefined
        ? {
            taskKind: fallbackTaskKind,
            redCheck: RedCheckReceiptSchema.parse({
              status: 'not_run',
              taskKind: fallbackTaskKind,
              baseRef,
              reason: 'Verification runner not configured.',
            }),
            holdoutSuite: {
              status: 'not_run',
              suiteDir: null,
              exitCode: null,
              reason: 'Verification runner not configured.',
              outputTail: '',
            },
            characterization: {
              status: 'not_run',
              baselineDir: null,
              totalSnapshots: 0,
              mismatches: [],
              reason: 'Verification runner not configured.',
            },
            adversarialReview: adversarialReviewReceipt,
            recordedAt: timestamp,
          }
        : undefined;
  const persistedNotes =
    finalEvidenceBundle !== undefined
      ? [
          input.verificationNotes.trim(),
          '[verification_evidence]',
          JSON.stringify(finalEvidenceBundle),
        ]
          .filter(Boolean)
          .join('\n')
      : input.verificationNotes;
  const clauseTraceMatrix =
    linkedCard !== null
      ? evaluateClauseTraceMatrix({
          card: linkedCard,
          subtasks,
          runs: subtasks.flatMap((st) => deps.subtaskRunsRepo.listBySubtask(st.id)),
          evaluatedAt: timestamp,
        })
      : (plan.clauseTraceMatrix ?? null);
  const updatedPlan =
    deps.executionPlansRepo.update(plan.id, {
      status: 'ready_to_merge',
      deliverySummary: input.summary,
      verificationNotes: persistedNotes,
      ...(finalEvidenceBundle !== undefined ? { verificationEvidence: finalEvidenceBundle } : {}),
      ...(clauseTraceMatrix !== null ? { clauseTraceMatrix } : {}),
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
      ...(finalEvidenceBundle !== undefined ? { verificationEvidence: finalEvidenceBundle } : {}),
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
