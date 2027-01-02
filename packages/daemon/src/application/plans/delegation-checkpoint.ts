import type {
  ExecutionPlan,
  MessageChangedFileRef,
  RosterAgent,
  Subtask,
  TaskRoutingReceipt,
  TaskRoutingGroup,
} from '@agent-delegate/contracts';
import type { DelegationStep } from '../../ports/delegation.js';
import type { DagOrchestratorContext } from './dag-orchestrator-types.js';
import { planTask, taskMessagesFor } from './task-context.js';
import { changeDigest } from './delegation-record.js';
import { isExecutionSource, matchesSource } from '../routing/delegation-policy.js';

// A user may switch the task's next step while the current one is running.
// Only the original in-memory owner can finish under its starting snapshot.
const activeGroups = new WeakMap<DelegationStep, TaskRoutingGroup>();

export function workerDuty(task: Subtask) {
  return /^(?:补充?|添加|编写|运行|执行|回归|验证)?(?:单元|并发|集成|端到端|冒烟|回归|自动化)?(?:测试|验证|test\b|verify\b|run tests?\b)/i.test(
    task.title.trim(),
  )
    ? 'team_test'
    : 'team_execute';
}

export function priorWriters(
  ctx: DagOrchestratorContext,
  channelId: string,
  tasks: readonly Subtask[],
) {
  const writers = new Set<string>();
  for (const task of tasks) {
    if (task.assigneeRosterId) writers.add(task.assigneeRosterId);
    if (!ctx.ledger?.previous) continue;
    for (const run of ctx.subtaskRunsRepo.listBySubtask(task.id)) {
      const receipt = ctx.ledger.previous(channelId, 'sub:' + task.id, run.id)?.receipt;
      if (receipt) writers.add(receipt.selectedRoleId);
    }
  }
  return writers;
}

export function planGroup(ctx: DagOrchestratorContext, plan: ExecutionPlan) {
  return ctx.currentGroup?.(
    plan.workspaceId,
    ctx.messagesRepo && planTask(ctx.messagesRepo, plan)?.metadata.sourceTaskId,
  );
}

export function beginStep(
  ctx: DagOrchestratorContext,
  channelId: string,
  workspaceId: string,
  cwd: string | undefined,
  receipt: TaskRoutingReceipt | undefined,
  job?: { plan: ExecutionPlan; task: Subtask; attempt: string },
) {
  if (!ctx.ledger || !cwd || !receipt?.taskMessageId) return;
  const group = ctx.currentGroup?.(workspaceId, receipt.taskMessageId);
  if (!group?.classifierConfig.sources) return;
  if (receipt.routingGroupId !== group.id || receipt.routingRevision !== group.revision)
    throw new Error('派发前分工已变化。');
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
      ? {
          planId: job.plan.id,
          subtaskId: job.task.id,
          verifyCommand: job.task.verifyCommand,
          baseCommit: job.task.baseCommit,
          allowPaths: job.task.allowPaths,
        }
      : {}),
  };
  if (!ctx.ledger.start(step)) throw new Error('尚有未核对的写入，已暂停，避免重复执行。');
  activeGroups.set(step, group);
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
  const group = planGroup(ctx, plan);
  if (!ctx.ledger || !agent || !group?.classifierConfig.sources) return;
  const taskMessageId = planTask(ctx.messagesRepo, plan)?.metadata.sourceTaskId;
  if (!taskMessageId) throw new Error('缺少原始任务关联，停止派发。');
  const original = taskMessagesFor(ctx.messagesRepo, plan.plannerChannelId, taskMessageId).findLast(
    (m) => m.senderType === 'user',
  )?.metadata.routingReceipt;
  if (!original || !isExecutionSource(group, agent, workerDuty(task)))
    throw new Error('原任务的授权版本已变化，请确认分工。');
  const last = ctx.subtaskRunsRepo.listBySubtask(task.id).at(-2);
  const previous = last
    ? ctx.ledger.previous?.(plan.plannerChannelId, 'sub:' + task.id, last.id)
    : undefined;
  if (
    previous?.phase === 'interrupted' &&
    (ctx.localFs.realpath(previous.cwd) !== ctx.localFs.realpath(cwd) ||
      previous.baseCommit !== task.baseCommit ||
      JSON.stringify(previous.allowPaths) !== JSON.stringify(task.allowPaths) ||
      previous.verifyCommand !== task.verifyCommand ||
      previous.receipt.matchedRuleId !== workerDuty(task) ||
      (previous.files?.length &&
        (!previous.digest || changeDigest(ctx.localFs, cwd, previous.files) !== previous.digest)))
  )
    throw new Error('接力前工作目录、文件、范围或验证方式已变化。');
  return beginStep(
    ctx,
    plan.plannerChannelId,
    plan.workspaceId,
    cwd,
    {
      ...original,
      ...(previous?.phase === 'interrupted'
        ? {
            attemptedRoleIds: [
              ...(previous.receipt.attemptedRoleIds ?? []),
              previous.receipt.selectedRoleId,
            ],
            handoffRunId: previous.driverRunId,
          }
        : {}),
      routingGroupId: group.id,
      routingRevision: group.revision,
      matchedRuleId: workerDuty(task),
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
  const group =
    activeGroups.get(step) ?? ctx.currentGroup?.(step.workspaceId, step.receipt.taskMessageId);
  const role = ctx.rosterAgentsRepo.findById(step.receipt.selectedRoleId);
  if (
    !group ||
    !role?.enabled ||
    role.permissionMode === 'readonly_review' ||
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
      (step.baseCommit !== undefined && task.baseCommit !== step.baseCommit) ||
      (step.allowPaths && JSON.stringify(step.allowPaths) !== JSON.stringify(task.allowPaths)) ||
      !isExecutionSource(
        group,
        role,
        step.receipt.matchedRuleId === 'team_test' ? 'team_test' : 'team_execute',
      ) ||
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
    !ctx.ledger?.advance(step, { phase: 'verify_ready', ...evidence })
  )
    throw new Error('执行已移交，拒绝旧运行继续验证。');
}

export function verificationHooks(ctx: DagOrchestratorContext, step?: DelegationStep) {
  if (!step) return {};
  // Fence the launch before spawning. A crash before the PID is captured must not
  // cause another command to be started on the assumption that it never ran.
  if (!currentStep(ctx, step) || !ctx.ledger?.advance(step, { phase: 'verifying' }))
    throw new Error('验证前执行记录已变化。');
  return {
    onVerifySpawn: (verifyPid: number) =>
      ctx.isStoreOpen() &&
      !ctx.isDisposed() &&
      currentStep(ctx, step) &&
      ctx.ledger?.advance(step, { verifyPid }) === true,
  };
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
