import { acknowledgeRecovery } from './delegation-recovery.js';
import { stopped } from './delegation-handoff.js';
import type { PlannerChannel, UpdatePlannerChannelRequest } from '@agent-delegate/contracts';
import type {
  DagOrchestratorContext,
  StartingSubtaskExecution,
  WakeupChannelState,
} from './dag-orchestrator-types.js';
import { matchesSource } from '../routing/delegation-policy.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { latestTask, taskMessagesFor } from './task-context.js';

export function prepareLead(
  ctx: DagOrchestratorContext,
  channel: PlannerChannel,
  patch: UpdatePlannerChannelRequest,
  busy: boolean,
): PlannerChannel['pendingLead'] {
  if (patch.acknowledgeRecovery) acknowledgeRecovery(ctx, channel);
  if (patch.handoff === 'cancel' || patch.defaultRoleId === null)
    return channel.pendingLead ? null : undefined;
  if (!patch.defaultRoleId || patch.plannerAgentId !== patch.defaultRoleId) return;
  const group = ctx.currentGroup?.(channel.workspaceId);
  if (!group?.classifierConfig.sources) return;
  const agent = ctx.rosterAgentsRepo.findById(patch.defaultRoleId);
  if (
    !agent?.enabled ||
    !agent.canDelegate ||
    !ctx.isPlannerCompatibleAdapter(agent.adapterId) ||
    !matchesSource(group, agent) ||
    ![group.mainPlannerRoleId, ...group.fallbackPlannerRoleIds].includes(agent.id)
  )
    throw new DaemonServiceError(409, 'ROUTING_UNAVAILABLE', '请选择分工中已授权的主 Agent。');
  if (!busy && !channel.pendingLead) return;
  return {
    roleId: agent.id,
    timing: patch.handoff === 'now' ? 'now' : 'after_step',
    requestedAt: ctx.now(),
    groupId: group.id,
    revision: group.revision,
  };
}

export function hasWorkers(
  ctx: DagOrchestratorContext,
  starting: ReadonlyMap<string, StartingSubtaskExecution>,
  channelId: string,
) {
  return [...ctx.activeSubtasks.values(), ...starting.values()].some(
    (exec) => ctx.executionPlansRepo.findById(exec.planId)?.plannerChannelId === channelId,
  );
}
function publishChannel(
  ctx: DagOrchestratorContext,
  channel: PlannerChannel,
  patch: Parameters<typeof ctx.channelsRepo.update>[1],
) {
  const updated = ctx.channelsRepo.update(channel.id, { ...patch, updatedAt: ctx.now() });
  if (updated)
    ctx.safePublish({
      event_type: 'channel.updated',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      payload: { channel: updated },
    });
}
export function settleLead(
  ctx: DagOrchestratorContext,
  channel: PlannerChannel,
  state: WakeupChannelState,
) {
  const target = channel.pendingLead;
  if (!target) return true;
  const group = ctx.currentGroup?.(channel.workspaceId);
  const agent = ctx.rosterAgentsRepo.findById(target.roleId);
  const wait = (reason: string) => {
    if (reason !== target.waitingReason)
      publishChannel(ctx, channel, { pendingLead: { ...target, waitingReason: reason } });
    return false;
  };
  if (
    !group ||
    group.id !== target.groupId ||
    group.revision !== target.revision ||
    !agent?.enabled ||
    !agent.canDelegate ||
    !matchesSource(group, agent) ||
    ctx.getRateLimitedRoleIds?.().has(agent.id)
  )
    return wait('分工或额度已变化，请重新选择主 Agent。');
  if (ctx.driverRunService.getActiveRunsForChannel(channel.id, { includeSubtasks: true }).length)
    return wait('等待原进程退出');
  const steps = ctx.ledger?.list(channel.id) ?? [];
  for (const step of steps) {
    if (
      step.phase === 'writing' ||
      step.phase === 'verify_ready' ||
      step.phase === 'verifying' ||
      ((step.phase === 'interrupted' || step.phase === 'blocked') && !stopped(ctx, step))
    )
      return wait('等待确认原进程已停止写入');
  }
  const taskId = latestTask(ctx.messagesRepo, channel.id);
  const history = taskId ? taskMessagesFor(ctx.messagesRepo, channel.id, taskId) : [];
  const last = history.findLast((m) => m.senderType === 'agent');
  const info = [
    ...history.flatMap((m) => m.metadata.changedFiles?.map((f) => f.path) ?? []),
    ...steps
      .filter((s) => s.receipt.taskMessageId === taskId)
      .flatMap((s) => s.files?.map((f) => f.path) ?? []),
  ];
  publishChannel(ctx, channel, {
    pendingLead: null,
    plannerAgentId: agent.id,
    defaultRoleId: agent.id,
    sessionModelOverride: null,
    sessionAdapterOverride: null,
    sessionEffortOverride: null,
  });
  state.plannerAgentIdOverride = agent.id;
  state.lastRoutingGroup = state.routingGroup = group;
  state.orchestratorReadOnly = state.lastOrchestratorReadOnly = true;
  state.adapterOverride = state.modelOverride = state.effortOverride = undefined;
  state.pendingNotes.push(
    '接手已有工作，先核对真实差异、验证及未完成事项，禁止重做写入或重复派审。' +
      '文件 ' +
      [...new Set(info)].join('、') +
      '。复核 ' +
      (last?.metadata.routingReceipt?.reviewState ?? '未确认') +
      (steps.length ? '。有中断记录，先核对现场，禁止自动重放原写入。' : ''),
  );
  if (!state.pendingTriggers.size) {
    state.pendingTriggers.add('user_message');
    state.handoffOnly = true;
  }
  return true;
}

export async function interruptForHandoff(
  ctx: DagOrchestratorContext,
  channel: PlannerChannel,
  state: WakeupChannelState,
) {
  // Do not use the channel stop path. It also discards the user's queued messages.
  const waits: Promise<unknown>[] = [];
  if (state.inFlightPromise) {
    state.activeAbortController?.abort(new Error('主 Agent 接管'));
    waits.push(state.inFlightPromise);
  }
  for (const plan of ctx.executionPlansRepo.listByChannel(channel.id)) {
    if (plan.status === 'running') waits.push(ctx.abortPlanExecutions(plan.id, 'pause'));
  }
  await Promise.allSettled(waits);
}
