import {
  computeDecisionSetFingerprint,
  computeReviewTotals,
  countVerifyFailures,
  type ExecutionPlan,
  type Subtask,
  type HunkDecisionEntry,
  type MergePlanRequest,
  parsePlanDiffToScopedDiff,
  type PlanDiffResponse,
  resolveFullMergeGate,
} from '@agent-delegate/contracts';
import { testCommand } from '../../domain/plan/operation-evidence.js';
import { evaluateHighRiskDiffFuse } from '../../domain/plans/high-risk-diff-fuse.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { emitHighRiskFuseInterrupt } from './high-risk-fuse-interrupt.js';
import type { PlanServiceContext } from './plan-service-helpers.js';

type GateBody = Pick<
  MergePlanRequest,
  | 'expectedIntegrationHeadSha'
  | 'expectedTargetHeadSha'
  | 'bulkAck'
  | 'bulkAckFingerprint'
  | 'forceMergeReason'
  | 'highRiskFuseAck'
  | 'highRiskFuseFingerprint'
>;

export function resolveIntegrationVerifyCommand(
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

export function integrationTestsVerified(command: string) {
  // A compound shell expression could turn a failing test into exit code zero.
  // The coordinator joins multiple subtask commands with a strict AND.
  return command.split(' && ').every(testCommand);
}

export async function resolveHeadShas(
  ctx: PlanServiceContext,
  repoPath: string,
  plan: Pick<
    ExecutionPlan,
    'id' | 'integrationWorktreePath' | 'integrationBranch' | 'targetBranch'
  >,
) {
  const refs = [
    `refs/delegate/plans/${plan.id}/integration`,
    `refs/heads/${plan.integrationBranch}`,
  ];
  const integrationHeadSha = plan.integrationBranch
    ? await ctx.worktreeManager.resolvePlanRefOrHead(repoPath, plan.integrationWorktreePath, refs)
    : null;
  const tgt = plan.targetBranch
    ? await ctx.worktreeManager.runGit(repoPath, [
        'rev-parse',
        '--verify',
        `refs/heads/${plan.targetBranch}`,
      ])
    : { ok: false, stdout: '' };
  return { integrationHeadSha, targetHeadSha: tgt.ok ? tgt.stdout.trim() || null : null };
}

export async function computeFuse(
  ctx: PlanServiceContext,
  repo: string,
  from: string | null,
  to: string | null,
) {
  if (!from || !to) return null;
  const inp = await ctx.worktreeManager.getPlanRefHighRiskInput({
    gitCwd: repo,
    fromRef: from,
    toRef: to,
  });
  return evaluateHighRiskDiffFuse(inp);
}

export async function enforceDeliveryGates(
  ctx: PlanServiceContext,
  stage: 'pre_merge' | 'pre_pr',
  plan: ExecutionPlan,
  repoPath: string,
  diff: PlanDiffResponse,
  decisions: readonly HunkDecisionEntry[],
  body: GateBody,
): Promise<string> {
  const decMap: Record<string, 'accepted' | 'rejected'> = {};
  for (const d of decisions) decMap[d.hunkKey] = d.decision;
  const scoped = parsePlanDiffToScopedDiff(plan.workspaceId, 'git', 'all_plan', diff);
  const totals = computeReviewTotals(scoped.files, decMap);
  if (totals.all === 0)
    throw new DaemonServiceError(409, 'MERGE_GATE_BLOCKED', '计划没有文件改动。');
  if (diff.truncated)
    throw new DaemonServiceError(409, 'MERGE_GATE_BLOCKED', '变更内容被截断，无法完整审阅。');
  const { integrationHeadSha: intSha, targetHeadSha: tgtSha } = await resolveHeadShas(
    ctx,
    repoPath,
    plan,
  );
  if (!intSha || !tgtSha)
    throw new DaemonServiceError(409, 'WORKTREE_NOT_INITIALIZED', `Missing SHAs for "${plan.id}".`);
  const reviewedHead = plan.verificationEvidence?.adversarialReview?.reviewedHead;
  if (reviewedHead && (reviewedHead !== intSha || reviewedHead !== diff.headRef))
    throw new DaemonServiceError(
      409,
      'MERGE_GATE_BLOCKED',
      '独立复核后文件版本已变化，需重新验证和审核。',
    );
  if (body.expectedIntegrationHeadSha !== intSha || body.expectedTargetHeadSha !== tgtSha) {
    const details = {
      expectedIntegrationHeadSha: body.expectedIntegrationHeadSha ?? null,
      actualIntegrationHeadSha: intSha,
      expectedTargetHeadSha: body.expectedTargetHeadSha ?? null,
      actualTargetHeadSha: tgtSha,
    };
    throw new DaemonServiceError(409, 'HEAD_SHA_MISMATCH', 'Head SHA changed or omitted.', {
      details,
    });
  }
  const fuse = await computeFuse(ctx, repoPath, plan.dirtySnapshotCommit ?? plan.baseRef, intSha);
  if (
    fuse?.triggered &&
    (!body.highRiskFuseAck || body.highRiskFuseFingerprint !== fuse.fingerprint)
  ) {
    const adapterId =
      ctx.rosterAgentsRepo.findById(plan.plannerAgentId ?? '')?.adapterId ?? 'claude-code';
    const repoOpt = ctx.permissionRequestsRepo
      ? { permissionRequestsRepo: ctx.permissionRequestsRepo }
      : {};
    emitHighRiskFuseInterrupt({
      report: fuse,
      stage,
      planId: plan.id,
      workspaceId: plan.workspaceId,
      channelId: plan.plannerChannelId,
      runId: `fuse_${plan.id}`,
      sessionId: `fuse_${plan.id}`,
      agentId: plan.plannerAgentId ?? null,
      adapterId,
      now: ctx.now(),
      ...repoOpt,
      eventBus: ctx.eventBus,
    });
    throw new DaemonServiceError(409, 'HIGH_RISK_DIFF_FUSE', 'High-risk diff fuse triggered.', {
      details: { highRiskFuse: fuse },
    });
  }
  const bulkAccepted = ctx.planHunkDecisionsRepo.hasBulkAccepted(plan.id);
  const subs = ctx.subtasksRepo.listByPlan(plan.id);
  const verifyFailedCount = countVerifyFailures(
    subs,
    subs.flatMap((s) => ctx.subtaskRunsRepo.listBySubtask(s.id)),
  );
  const signedOff = Boolean(
    fuse?.triggered && body.highRiskFuseAck && body.highRiskFuseFingerprint === fuse.fingerprint,
  );
  const gate = resolveFullMergeGate({
    delivery: 'pending',
    planStatus: plan.status,
    readinessKnown: true,
    conflictCheckSupported: true,
    conflictFiles: [],
    totals,
    verifyFailedCount,
    forceMerge: Boolean(body.forceMergeReason?.trim()),
    forceMergeReason: body.forceMergeReason ?? null,
    requireForceMergeReason: true,
    bulkAccepted,
    bulkAck: body.bulkAck === true,
    decisionFingerprint: computeDecisionSetFingerprint({
      planId: plan.id,
      bulkAccepted,
      decisions,
    }),
    bulkAckFingerprint: body.bulkAckFingerprint ?? null,
    highRiskFuseTriggered: fuse?.triggered === true,
    highRiskFuseSignedOff: signedOff,
    truncated: diff.truncated,
    baselineMode: plan.baselineMode,
    dirtySnapshotCommit: plan.dirtySnapshotCommit,
    targetBranch: plan.targetBranch,
  });
  if (!gate.canMerge)
    throw new DaemonServiceError(409, 'MERGE_GATE_BLOCKED', gate.reason ?? 'Merge gate blocked.');
  return intSha;
}
