import type {
  ExecutionPlan,
  MessageChangedFileRef,
  RosterAgent,
  Subtask,
  TaskRoutingReceipt,
} from '@agent-delegate/contracts';
import type { DelegationStep } from '../../ports/delegation.js';
import type { DagOrchestratorContext } from './dag-orchestrator-types.js';
import { planTask, taskMessagesFor } from './task-context.js';
import { changeDigest } from './delegation-record.js';
import { matchesSource } from '../routing/delegation-policy.js';

export function beginStep(
  ctx: DagOrchestratorContext,
  channelId: string,
  workspaceId: string,
  cwd: string | undefined,
  receipt: TaskRoutingReceipt | undefined,
  job?: { plan: ExecutionPlan; task: Subtask; attempt: string },
) {
  if (
    !ctx.ledger ||
    !cwd ||
    !receipt?.taskMessageId ||
    !ctx.currentGroup?.(workspaceId)?.classifierConfig.sources
  )
    return;
  const step: DelegationStep = {
    slot: job ? 'sub:' + job.task.id : 'channel:' + channelId,
    channelId,
    workspaceId,
    cwd,
    receipt,
    phase: 'writing',
    revision: 1,
    attempt: job?.attempt ?? ctx.idGenerator(),
    ...(job
      ? { planId: job.plan.id, subtaskId: job.task.id, verifyCommand: job.task.verifyCommand }
      : {}),
  };
  if (!ctx.ledger.start(step)) throw new Error('尚有未核对的写入，已暂停，避免重复执行。');
  return step;
}
export function beginWorker(
  ctx: DagOrchestratorContext,
  plan: ExecutionPlan,
  task: Subtask,
  attempt: string,
  agent: RosterAgent | null,
  cwd: string,
) {
  const group = ctx.currentGroup?.(plan.workspaceId);
  if (!ctx.ledger || !agent || !group?.classifierConfig.sources) return;
  const taskMessageId = planTask(ctx.messagesRepo, plan)?.metadata.sourceTaskId;
  if (!taskMessageId) throw new Error('缺少原始任务关联，停止派发。');
  const original = taskMessagesFor(ctx.messagesRepo, plan.plannerChannelId, taskMessageId).findLast(
    (m) => m.senderType === 'user',
  )?.metadata.routingReceipt;
  if (
    !original ||
    original.routingGroupId !== group.id ||
    original.routingRevision !== group.revision
  )
    throw new Error('原任务的授权版本已变化，请确认分工。');
  return beginStep(
    ctx,
    plan.plannerChannelId,
    plan.workspaceId,
    cwd,
    {
      ...original,
      taskMessageId,
      selectedRoleId: agent.id,
      selectedRoleName: agent.displayName,
      selectedAdapterId: agent.adapterId,
      selectedModel: agent.model,
      readOnly: false,
    },
    { plan, task, attempt },
  );
}

export function retainCurrentStep(ctx: DagOrchestratorContext, step: DelegationStep) {
  if (currentStep(ctx, step)) return true;
  if (
    !ctx.isStoreOpen() ||
    !ctx.ledger ||
    !ctx.ledger.advance(step, { phase: 'blocked', reason: '执行期间负责人或分工已变化。' })
  )
    return false;
  if (
    step.subtaskId &&
    ctx.subtaskRunsRepo.listBySubtask(step.subtaskId).at(-1)?.id === step.attempt &&
    ctx.subtasksRepo.findById(step.subtaskId)?.status === 'running'
  ) {
    ctx.subtasksRepo.update(step.subtaskId, { status: 'paused', updatedAt: ctx.now() });
    ctx.subtaskRunsRepo.update(step.attempt, {
      status: 'aborted',
      failureReason: 'aborted',
      finishedAt: ctx.now(),
    });
  }
  const channel = ctx.channelsRepo.findById(step.channelId);
  if (channel)
    ctx.safePublish({
      event_type: 'channel.updated',
      channel_id: step.channelId,
      workspace_id: step.workspaceId,
      payload: { channel },
    });
  return false;
}
export function currentStep(ctx: DagOrchestratorContext, step: DelegationStep) {
  const group = ctx.currentGroup?.(step.workspaceId);
  const role = ctx.rosterAgentsRepo.findById(step.receipt.selectedRoleId);
  if (
    !group ||
    !role?.enabled ||
    !matchesSource(group, role) ||
    group.id !== step.receipt.routingGroupId ||
    group.revision !== step.receipt.routingRevision ||
    role.adapterId !== step.receipt.selectedAdapterId ||
    (role.model ?? null) !== step.receipt.selectedModel
  )
    return false;
  if (step.subtaskId) {
    const task = ctx.subtasksRepo.findById(step.subtaskId);
    if (
      !task ||
      task.planId !== step.planId ||
      task.assigneeRosterId !== role.id ||
      task.verifyCommand !== step.verifyCommand ||
      ctx.subtaskRunsRepo.listBySubtask(task.id).at(-1)?.id !== step.attempt
    )
      return false;
  }
  return (
    ctx.ledger
      ?.list(step.channelId)
      .some(
        (s) => s.slot === step.slot && s.attempt === step.attempt && s.revision === step.revision,
      ) === true
  );
}

export async function inspectStep(ctx: DagOrchestratorContext, step: DelegationStep) {
  const getter = ctx.getLastTurnChangedFiles();
  if (!step.driverRunId || !getter) return;
  const files = [
    ...(await getter({
      workspaceId: step.workspaceId,
      channelId: step.channelId,
      runId: step.driverRunId,
      roleCode: step.receipt.selectedRoleMonogram ?? null,
    })),
  ];
  return { files, digest: changeDigest(ctx.localFs, step.cwd, files) };
}

export async function beforeVerify(ctx: DagOrchestratorContext, step: DelegationStep | undefined) {
  if (!step) return;
  const evidence = await inspectStep(ctx, step).catch(() => undefined);
  if (
    !retainCurrentStep(ctx, step) ||
    !ctx.ledger?.advance(step, { phase: 'verifying', ...evidence })
  )
    throw new Error('执行已移交，拒绝旧运行继续验证。');
}

export function closeStep(
  ctx: DagOrchestratorContext,
  step: DelegationStep | undefined,
  interrupted = false,
) {
  if (!step || !ctx.ledger || !ctx.isStoreOpen() || ctx.isDisposed()) return;
  if (interrupted) {
    if (!ctx.ledger.advance(step, { phase: 'interrupted' })) return;
    const channel = ctx.channelsRepo.findById(step.channelId);
    if (channel)
      ctx.safePublish({
        event_type: 'channel.updated',
        workspace_id: step.workspaceId,
        channel_id: step.channelId,
        payload: { channel },
      });
  } else ctx.ledger.finish(step);
}

export function combinedFiles(
  files: readonly MessageChangedFileRef[],
  prior?: readonly MessageChangedFileRef[],
) {
  return [...new Map([...(prior ?? []), ...files].map((f) => [f.path, f])).values()];
}
