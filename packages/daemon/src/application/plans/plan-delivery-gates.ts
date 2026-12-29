import {
  computeDecisionSetFingerprint,
  computeReviewTotals,
  countVerifyFailures,
  type ExecutionPlan,
  type HunkDecisionEntry,
  type MergePlanRequest,
  parsePlanDiffToScopedDiff,
  type PlanDiffResponse,
  resolveFullMergeGate,
} from '@agent-delegate/contracts';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { PlanServiceContext } from './plan-service-helpers.js';

type GateBody = Pick<
  MergePlanRequest,
  | 'expectedIntegrationHeadSha'
  | 'expectedTargetHeadSha'
  | 'bulkAck'
  | 'bulkAckFingerprint'
  | 'forceMergeReason'
>;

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

export async function enforceDeliveryGates(
  ctx: PlanServiceContext,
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
  const bulkAccepted = ctx.planHunkDecisionsRepo.hasBulkAccepted(plan.id);
  const subs = ctx.subtasksRepo.listByPlan(plan.id);
  const verifyFailedCount = countVerifyFailures(
    subs,
    subs.flatMap((s) => ctx.subtaskRunsRepo.listBySubtask(s.id)),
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
    truncated: diff.truncated,
    baselineMode: plan.baselineMode,
    dirtySnapshotCommit: plan.dirtySnapshotCommit,
    targetBranch: plan.targetBranch,
  });
  if (!gate.canMerge)
    throw new DaemonServiceError(409, 'MERGE_GATE_BLOCKED', gate.reason ?? 'Merge gate blocked.');
  return intSha;
}
