import {
  CanonicalAgentEventSchema,
  type Message,
  type PlannerChannel,
  type RosterAgent,
  type TaskRoutingReceipt,
  type Subtask,
  type TaskRoutingGroup,
} from '@agent-delegate/contracts';
import { confirmedOperation, operationEvidence } from '../../domain/plan/operation-evidence.js';
import { extractToolTargets } from '../../domain/tools/tool-categorizer.js';
import { checkPathsAgainstAllowPaths } from '../../domain/allow-paths/path-policy.js';
import type { DelegationStep } from '../../ports/delegation.js';
import type { DriverRunCompletion } from '../runs/index.js';
import { dutyCandidates } from '../routing/delegation-policy.js';
import type {
  DagOrchestratorContext as Context,
  DirectSpecialistTurnInput,
} from './dag-orchestrator-types.js';
import { beginStep, currentStep, inspectStep, workerDuty } from './delegation-checkpoint.js';
import { changeDigest } from './delegation-record.js';
import { taskBrief, taskMessagesFor } from './task-context.js';

export function stopped(ctx: Context, step: DelegationStep) {
  const proc = step.processId ? ctx.processRunsRepo?.findById(step.processId) : null;
  return (
    !!proc?.pid &&
    ctx.processAlive?.(proc.pid) === false &&
    (!step.verifyPid || ctx.processAlive?.(step.verifyPid) === false) &&
    !ctx.driverRunService
      .getActiveRunsForChannel(step.channelId, { includeSubtasks: true })
      .some((r) => !step.subtaskId || r.runId === step.driverRunId)
  );
}

export function watchOperations(ctx: Context, step: DelegationStep | undefined) {
  if (!step) return;
  const sessions = new Map<string, string>();
  return ctx.eventBus.addListener((ev) => {
    if (
      !ctx.isStoreOpen() ||
      !step.driverRunId ||
      ev.run_id !== step.driverRunId ||
      ev.workspace_id !== step.workspaceId ||
      ev.channel_id !== step.channelId ||
      !ev.event_type.startsWith('agent.')
    )
      return;
    const result = CanonicalAgentEventSchema.safeParse(ev.payload);
    if (!result.success || result.data.runId !== step.driverRunId) return;
    const e = result.data;
    if (e.type !== 'tool_call_started' && e.type !== 'tool_call_finished') return;
    if (!['mcp', 'other', 'bash'].includes(e.category)) return;
    const pending = new Set(step.unresolvedCalls);
    const confirmed = new Set(step.confirmedCalls);
    if (e.type === 'tool_call_started') {
      sessions.set(e.toolCallId, e.sessionId);
      pending.add(e.toolCallId);
    } else {
      if (sessions.get(e.toolCallId) !== e.sessionId) return;
      sessions.delete(e.toolCallId);
      if (!e.isError && confirmedOperation(e.output) && pending.delete(e.toolCallId))
        confirmed.add(e.toolCallId);
    }
    ctx.ledger?.advance(step, { unresolvedCalls: [...pending], confirmedCalls: [...confirmed] });
  });
}

function candidates(ctx: Context, group: TaskRoutingGroup, ruleId: string) {
  return dutyCandidates(
    group,
    ruleId,
    ctx.rosterAgentsRepo.list(),
    ctx.doctorSnapshot?.() ?? null,
    ctx.getRateLimitedRoleIds?.(),
  );
}
function selectRole(receipt: TaskRoutingReceipt, group: TaskRoutingGroup, agent: RosterAgent) {
  return {
    ...receipt,
    routingGroupId: group.id,
    routingRevision: group.revision,
    selectedRoleId: agent.id,
    selectedRoleName: agent.displayName,
    selectedAdapterId: agent.adapterId,
    selectedModel: agent.model ?? null,
    selectedRoleMonogram: agent.monogram ?? null,
    selectedEffort: agent.reasoningEffort ?? null,
    waitingReason: undefined,
  };
}

export function diagnose(ctx: Context, ch: PlannerChannel, step: DelegationStep) {
  const taskId = step.receipt.taskMessageId;
  const group = ctx.currentGroup?.(ch.workspaceId, taskId);
  if (
    !taskId ||
    !group?.classifierConfig.sources ||
    !ctx.enqueueDirectSpecialistTurn ||
    !step.driverRunId
  )
    return false;
  const agent = candidates(ctx, group, 'team_design')[0];
  if (!agent) return false;
  const messages = taskMessagesFor(ctx.messagesRepo, ch.id, taskId);
  const routingReceipt: TaskRoutingReceipt = {
    ...selectRole(step.receipt, group, agent),
    matchedRuleId: 'team_design',
    readOnly: true,
    executionMode: 'direct_specialist',
    isVerificationTurn: false,
    reviewState: 'pending',
    verification: 'unknown',
    diagnosisOf: step.driverRunId,
    reason: '操作回执缺失，强模型只读核对',
    waitingReason: '缺少与本次操作匹配的回执。已保留现场，未重试。',
  };
  ctx.enqueueDirectSpecialistTurn({
    channel: ch,
    agent,
    readOnlyOverride: true,
    freshCleanSession: true,
    routingReceipt,
    cwdOverride: step.cwd,
    overridePrompt: [
      '这是只读诊断，不得调用终端、写入或重试原操作。仅核对当前任务证据，报告已证实的事实和仍需用户确认的缺口。模型推测不能代替回执。',
      taskBrief(messages),
      '运行编号 ' + step.driverRunId,
      '缺少回执的工具调用编号 ' + (step.unresolvedCalls ?? []).join('、'),
      '已收到回执的工具调用编号 ' + (step.confirmedCalls ?? []).join('、'),
      '本次已保留文件 ' + (step.files ?? []).map((f) => f.path).join('、'),
    ].join('\n'),
  });
  return true;
}

export function nextCandidate(
  ctx: Context,
  ch: PlannerChannel,
  route: TaskRoutingReceipt,
  runId: string,
  duty: string,
  excluded: readonly string[] = [],
) {
  const group = ctx.currentGroup?.(ch.workspaceId, route.taskMessageId);
  if (!group?.classifierConfig.sources || route.manualOverride) return;
  const attempted = new Set([...(route.attemptedRoleIds ?? []), route.selectedRoleId, ...excluded]);
  const agent = candidates(ctx, group, duty).find((a) => !attempted.has(a.id));
  if (!agent) return;
  return {
    agent,
    routingReceipt: {
      ...selectRole(route, group, agent),
      attemptedRoleIds: [...attempted],
      handoffRunId: runId,
      usedFallbackFromRoleId: route.selectedRoleId,
      usedFallbackReason: '原执行者中断，已按同一职责顺延',
    },
  };
}

// A driver can finish normally while the remote service never returned a
// receipt. Block the same external actions even on that apparent success path.
export function checkedCompletion(
  step: DelegationStep | undefined,
  completion: DriverRunCompletion,
) {
  if (!step || completion.status !== 'completed') return completion;
  const pending = new Set(operationEvidence(completion.events).unresolvedCalls);
  const external = completion.events.some((e) => {
    if (
      (e.type !== 'tool_call_started' && e.type !== 'tool_call_updated') ||
      !pending.has(e.toolCallId)
    )
      return false;
    if (e.category !== 'bash') return e.category === 'mcp' || e.category === 'other';
    const command = extractToolTargets(e.toolName ?? 'shell', e.input).command ?? '';
    return (
      e.inputTruncated ||
      /\b(?:curl|wget|gh|glab|ssh|scp|rsync|invoke-restmethod|invoke-webrequest|publish|push|deploy)\b|https?:\/\//i.test(
        command,
      )
    );
  });
  if (!external) return completion;
  return {
    ...completion,
    status: 'failed' as const,
    failureReason: 'error' as const,
    error: '尚未收到外部操作的完整回执。',
  };
}

export async function preserveFailure(
  ctx: Context,
  step: DelegationStep,
  completion: DriverRunCompletion,
  cancelled: () => boolean,
) {
  const evidence = await inspectStep(ctx, step).catch(() => undefined);
  if (!ctx.isStoreOpen() || ctx.isDisposed()) return;
  const operations = operationEvidence(completion.events);
  const files = evidence?.files ?? [];
  const inScope =
    !step.allowPaths?.length ||
    checkPathsAgainstAllowPaths(
      files.map((f) => f.path),
      { allowPaths: step.allowPaths },
    ).ok;
  const reason =
    cancelled() || completion.status === 'aborted' || completion.status === 'stopped'
      ? '已停止，未自动重启。'
      : completion.policyFailureKind || !currentStep(ctx, step) || !inScope
        ? '权限、范围或执行记录已变化。'
        : !evidence || (files.length && !evidence.digest) || (operations.edited && !files.length)
          ? '文件差异或版本无法确认。'
          : undefined;
  if (
    !ctx.ledger?.advance(step, {
      ...evidence,
      processId: completion.processRunId ?? step.processId,
      confirmedCalls: operations.confirmedCalls,
      unresolvedCalls: operations.unresolvedCalls,
      phase: 'interrupted',
      reason,
    })
  )
    return;
  if (
    cancelled() ||
    completion.policyFailureKind ||
    !currentStep(ctx, step) ||
    !inScope ||
    !stopped(ctx, step)
  )
    return;
  const channel = ctx.channelsRepo.findById(step.channelId);
  if (channel?.type !== 'planner') return;
  if (operations.unresolvedCalls.length) {
    const waiting = '操作结果不明，已保留记录，禁止重复提交。';
    if (ctx.ledger.advance(step, { phase: 'blocked', awaitingReceipt: true, reason: waiting }))
      diagnose(ctx, channel, step);
    return;
  }
  if (reason) return;
  if (completion.failureReason !== 'rate_limited' && completion.failureReason !== 'error') return;
  if (!step.receipt.matchedRuleId) return;
  const next = nextCandidate(
    ctx,
    channel,
    step.receipt,
    completion.runId,
    step.receipt.matchedRuleId,
  );
  if (!next) {
    ctx.ledger.advance(step, { phase: 'blocked', reason: '当前职责没有剩余的授权备选。' });
    return;
  }
  const resume = [
    '仅继续未完成事项，不得重复已经完成的写入或已收到回执的操作。先核对保留的文件版本和原任务，无法确认时停止。',
    '已保留文件 ' + files.map((f) => f.path).join('、'),
    '已收到回执的操作编号 ' + operations.confirmedCalls.join('、'),
  ].join('\n');
  return { ...next, channel, resume, files };
}

export function continueSubtask(
  ctx: Context,
  step: DelegationStep,
  task: Subtask,
  next: NonNullable<Awaited<ReturnType<typeof preserveFailure>>>,
) {
  if (
    !currentStep(ctx, step) ||
    !stopped(ctx, step) ||
    (next.files.length && changeDigest(ctx.localFs, step.cwd, next.files) !== step.digest) ||
    !ctx.ledger ||
    step.receipt.matchedRuleId !== workerDuty(task)
  )
    return false;
  const updated = ctx.store.withTransaction(() => {
    if (!ctx.ledger?.finish(step)) return;
    const run = ctx.subtaskRunsRepo.update(step.attempt, {
      status: 'failed',
      failureReason: 'error',
      finishedAt: ctx.now(),
      cliSessionId: null,
      summary: next.resume,
    });
    const changed = ctx.subtasksRepo.update(task.id, {
      status: 'changes_requested',
      assigneeRosterId: next.agent.id,
      cliSessionId: null,
      latestReviewFeedback: next.resume,
      updatedAt: ctx.now(),
    });
    if (!run || !changed) throw new Error('接力前任务已变化。');
    return { run, changed };
  });
  if (!updated) return false;
  ctx.safePublish({
    event_type: 'subtask_run.finished',
    workspace_id: step.workspaceId,
    channel_id: step.channelId,
    payload: { planId: task.planId, subtaskId: task.id, run: updated.run },
  });
  ctx.safePublish({
    event_type: 'subtask.status_changed',
    workspace_id: step.workspaceId,
    channel_id: step.channelId,
    payload: { planId: task.planId, previousStatus: 'running', subtask: updated.changed },
  });
  ctx.scheduleAsyncReschedule();
  return true;
}

export function handoffRequest(
  ctx: Context,
  req: DirectSpecialistTurnInput,
  messages: readonly Message[],
  step: DelegationStep,
  next: NonNullable<Awaited<ReturnType<typeof preserveFailure>>>,
): DirectSpecialistTurnInput | undefined {
  if (
    !currentStep(ctx, step) ||
    !stopped(ctx, step) ||
    (next.files.length && changeDigest(ctx.localFs, step.cwd, next.files) !== step.digest)
  )
    return;
  return {
    channel: next.channel,
    predecessor: step,
    agent: next.agent,
    message: req.message,
    freshCleanSession: true,
    handoffFiles: next.files,
    routingReceipt: { ...next.routingReceipt, changeDigest: step.digest },
    overridePrompt: [req.overridePrompt ?? taskBrief(messages), next.resume].join('\n'),
  };
}

export function claimDirectStep(
  ctx: Context,
  req: DirectSpecialistTurnInput,
  cwd: string | undefined,
  receipt: TaskRoutingReceipt | undefined,
) {
  const prior = req.predecessor;
  const begin = () => beginStep(ctx, req.channel.id, req.channel.workspaceId, cwd, receipt);
  if (!prior) return begin();
  // Keep the interrupted slot until its replacement is actually ready to start.
  return ctx.store.withTransaction(() => {
    if (
      !cwd ||
      prior.channelId !== req.channel.id ||
      prior.workspaceId !== req.channel.workspaceId ||
      prior.receipt.taskMessageId !== receipt?.taskMessageId ||
      prior.driverRunId !== receipt?.handoffRunId ||
      ctx.localFs.realpath(prior.cwd) !== ctx.localFs.realpath(cwd) ||
      !stopped(ctx, prior) ||
      !currentStep(ctx, prior) ||
      !ctx.ledger?.finish(prior)
    )
      throw new Error('原步骤已被接手或工作目录已变化。');
    const next = begin();
    if (!next) throw new Error('接手授权已变化。');
    return next;
  });
}

export function testRequest(
  ctx: Context,
  channel: PlannerChannel,
  output: Message,
  messages: readonly Message[],
) {
  const receipt = output.metadata.routingReceipt;
  const group = ctx.currentGroup?.(channel.workspaceId, receipt?.taskMessageId);
  if (
    !group?.classifierConfig.sources ||
    !receipt?.requiresTests ||
    receipt.testOf ||
    !receipt.changeDigest ||
    !output.metadata.runId ||
    receipt.matchedRuleId === 'team_test'
  )
    return;
  const agent = candidates(ctx, group, 'team_test')[0];
  if (!agent || (agent.id === receipt.selectedRoleId && receipt.verification === 'passed')) return;
  return {
    channel,
    agent,
    freshCleanSession: true,
    handoffFiles: output.metadata.changedFiles,
    routingReceipt: {
      ...selectRole(receipt, group, agent),
      testOf: output.metadata.runId,
      repairOf: undefined,
      attemptedRoleIds: [...(receipt.attemptedRoleIds ?? []), receipt.selectedRoleId],
      matchedRuleId: 'team_test',
      reason: '验证本次修复',
      verification: 'pending' as const,
      manualOverride: false,
    },
    overridePrompt: [
      taskBrief([...messages, output]),
      '仅核对本任务已有修改，补齐用户要求的测试并单独运行测试命令。不重复实现或外部操作，报告测试结果。',
    ].join('\n'),
  } satisfies DirectSpecialistTurnInput;
}
