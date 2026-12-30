import { planTask, taskMessagesFor } from './task-context.js';
import path from 'node:path';
import {
  TaskRoutingReceiptSchema,
  type ExecutionPlan,
  type Message,
  type RosterAgent,
  type SubtaskRun,
  type Subtask,
  type TaskRoutingReceipt,
  type PlannerChannel,
} from '@agent-delegate/contracts';
import { isTier1ExecutionPlan } from '../../domain/plan/dag-reducer.js';
import { reviewCandidates, matchesSource } from '../routing/delegation-policy.js';
import type { DagOrchestratorContext } from './dag-orchestrator-types.js';
import { changeDigest } from './delegation-record.js';
import { independentReview } from './independent-review.js';
import { finalizeLocalTier1PlansAfterWakeup } from './planner-post-turn-finalizer.js';

export function scheduleLocalReview(
  ctx: DagOrchestratorContext,
  plan: ExecutionPlan,
  subtask: Subtask,
  run: SubtaskRun,
  agent: RosterAgent | null,
  cwd: string,
  paths: readonly string[],
) {
  const group = ctx.currentGroup?.(plan.workspaceId);
  if (
    !group?.classifierConfig.sources ||
    !agent ||
    !isTier1ExecutionPlan(plan) ||
    plan.integrationWorktreePath !== null ||
    subtask.status !== 'awaiting_review' ||
    (subtask.verifyCommand && run.verifyExitCode !== 0) ||
    (run.verifyExitCode != null && run.verifyExitCode !== 0)
  )
    return false;
  const channel = ctx.channelsRepo.findById(plan.plannerChannelId);
  if (channel?.type !== 'planner' || !matchesSource(group, agent)) return false;
  const taskId = planTask(ctx.messagesRepo, plan)?.metadata.sourceTaskId;
  if (!taskId) return false;
  const messages = taskMessagesFor(ctx.messagesRepo, channel.id, taskId);
  const request = messages.findLast((m) => m.senderType === 'user');
  if (
    !request ||
    request.metadata.routingReceipt?.routingGroupId !== group.id ||
    request.metadata.routingReceipt.routingRevision !== group.revision
  )
    return false;
  const reviewer = reviewCandidates(
    group,
    ctx.rosterAgentsRepo.list(),
    ctx.doctorSnapshot?.() ?? null,
    ctx.getRateLimitedRoleIds?.(),
  ).find((a) => a.id !== agent.id && a.id !== plan.plannerAgentId);
  const prior = messages.findLast(
    (m) =>
      m.metadata.planId === plan.id &&
      m.senderType === 'agent' &&
      m.metadata.routingReceipt?.selectedRoleId === agent.id,
  );
  const allPaths = new Set([...paths, ...(prior?.metadata.changedFiles ?? []).map((f) => f.path)]);
  const files = [...allPaths].map((p) => ({
    path: p,
    status: ctx.localFs.exists(path.resolve(cwd, p)) ? ('modified' as const) : ('deleted' as const),
    added: 0,
    removed: 0,
  }));
  const digest = changeDigest(ctx.localFs, cwd, files);
  const receipt = TaskRoutingReceiptSchema.parse({
    ...request.metadata.routingReceipt,
    taskMessageId: taskId,
    executionMode: 'direct_specialist',
    selectedRoleId: agent.id,
    selectedRoleName: agent.displayName,
    selectedRoleMonogram: agent.monogram,
    selectedAdapterId: agent.adapterId,
    selectedModel: agent.model,
    selectedEffort: agent.reasoningEffort,
    readOnly: false,
    verifyReviewerRoleId: reviewer?.id ?? null,
    verifyReviewerRoleName: reviewer?.displayName ?? null,
    reviewState: 'pending',
    ...(prior
      ? {
          repairAttempt: (prior.metadata.routingReceipt?.repairAttempt ?? 0) + 1,
          repairOf: prior.metadata.runId,
        }
      : {}),
    verification: run.verifyExitCode === 0 ? 'passed' : 'unknown',
    evidenceIds: messages.map((m) => m.id),
    changeDigest: digest,
    reason: '本地子任务完成，等待独立复核',
  });
  const output = ctx.messagesRepo.create({
    channelId: channel.id,
    senderType: 'agent',
    senderAgentId: agent.id,
    createdAt: ctx.now(),
    content: [
      run.summary || subtask.title,
      subtask.verifyCommand
        ? '验证命令 ' + subtask.verifyCommand + '，退出码 ' + String(run.verifyExitCode)
        : '未配置验证命令',
      ...(!digest ? ['缺少可核对的文件版本，已保留任务。'] : []),
    ].join('\n'),
    metadata: {
      runId: run.id,
      planId: plan.id,
      adapterId: agent.adapterId,
      routingReceipt: receipt,
      changedFiles: files,
    },
  });
  ctx.safePublish({
    event_type: 'message.created',
    workspace_id: plan.workspaceId,
    channel_id: channel.id,
    payload: { message: output },
  });
  if (reviewer && digest)
    ctx.enqueueDirectSpecialistTurn?.(
      independentReview(channel, reviewer, output, request, messages, true),
    );
  return true;
}

export function completeLocalReview(
  ctx: DagOrchestratorContext,
  channel: PlannerChannel,
  history: readonly Message[],
  receipt: TaskRoutingReceipt,
) {
  if (!receipt.isVerificationTurn || !receipt.reviewedRunId || receipt.reviewState !== 'approved')
    return;
  const source = history.find(
    (m) => m.metadata.runId === receipt.reviewedRunId && m.metadata.planId,
  );
  if (!source?.metadata.planId) return;
  const plan = ctx.executionPlansRepo.findById(source.metadata.planId);
  if (
    !plan ||
    plan.plannerChannelId !== channel.id ||
    plan.status !== 'running' ||
    !isTier1ExecutionPlan(plan)
  )
    return;
  const completed = finalizeLocalTier1PlansAfterWakeup(ctx, channel, source.content, {
    planId: plan.id,
    runId: receipt.reviewedRunId,
  });
  if (completed)
    ctx.enqueueWakeup({
      plannerChannelId: channel.id,
      trigger: 'subtask_finished',
      planId: plan.id,
      orchestratorReadOnly: true,
      routingGroup: ctx.currentGroup?.(channel.workspaceId) ?? null,
      note: '本地子任务已通过验证与独立复核，请向用户汇总交付结果。',
    });
}
