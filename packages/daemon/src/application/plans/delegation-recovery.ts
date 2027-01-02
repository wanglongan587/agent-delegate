import type { PlannerChannel, Message, ExecutionPlan } from '@agent-delegate/contracts';
import { checkPathsAgainstAllowPaths } from '../../domain/allow-paths/path-policy.js';
import { isTier1ExecutionPlan } from '../../domain/plan/dag-reducer.js';
import type { DelegationStep } from '../../ports/delegation.js';
import type { DagOrchestratorContext } from './dag-orchestrator-types.js';
import { currentStep, inspectStep, planGroup, verificationHooks } from './delegation-checkpoint.js';
import { changeDigest } from './delegation-record.js';
import { activity, taskMessagesFor } from './task-context.js';
import { repairReview } from './review-repair.js';
import { completeLocalReview, scheduleLocalReview } from './local-delegation-review.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { diagnose, stopped } from './delegation-handoff.js';
import { reviewCandidates } from '../routing/delegation-policy.js';
import { reviewAfterRecovery } from './independent-review.js';
import { matchingReceipts } from './operation-receipts.js';

type Ctx = DagOrchestratorContext;
export function acknowledgeRecovery(ctx: Ctx, channel: PlannerChannel) {
  const steps =
    ctx.ledger
      ?.list(channel.id)
      .filter((s) => s.phase === 'blocked' || s.phase === 'interrupted') ?? [];
  if (steps.some((s) => !stopped(ctx, s)))
    throw new DaemonServiceError(
      409,
      'ROUTING_UNAVAILABLE',
      '尚无法确认原进程已退出，请稍后重试。',
    );
  ctx.store.withTransaction(() => {
    for (const s of steps) if (!ctx.ledger?.finish(s)) throw new Error('运行记录已变化。');
  });
}
function hold(ctx: Ctx, step: DelegationStep, reason: string) {
  if (!ctx.isStoreOpen() || !ctx.ledger || (step.phase === 'blocked' && step.reason === reason))
    return;
  const notice = ctx.store.withTransaction(() => {
    if (!ctx.ledger?.advance(step, { phase: 'blocked', reason })) return;
    return ctx.messagesRepo.create({
      channelId: step.channelId,
      senderType: 'system',
      senderAgentId: null,
      content: '已暂停恢复。' + reason + ' 已保留文件和待办，请核对后在主 Agent 菜单中确认现场。',
      createdAt: ctx.now(),
      metadata: {
        routingReceipt: { ...step.receipt, waitingReason: reason, reviewState: 'pending' },
      },
    });
  });
  if (notice) publish(ctx, step, notice);
}
function publish(ctx: Ctx, step: DelegationStep, message: Message) {
  ctx.safePublish({
    event_type: 'message.created',
    workspace_id: step.workspaceId,
    channel_id: step.channelId,
    payload: { message },
  });
}
function canResume(plan: ExecutionPlan, paused: Set<string>) {
  return plan.status === 'running' || (plan.status === 'paused' && paused.has(plan.id));
}
async function recover(ctx: Ctx, step: DelegationStep, paused: Set<string>) {
  if (!ctx.ledger) return;
  const proven = step.unresolvedCalls?.length && matchingReceipts(ctx, step);
  if (step.phase === 'blocked' && !(step.awaitingReceipt && proven)) return;
  if (step.phase === 'interrupted') return hold(ctx, step, '操作被中止，请核对保留的写入。');
  const ch = ctx.channelsRepo.findById(step.channelId);
  if (ch?.type !== 'planner' || ch.workspaceId !== step.workspaceId) return;
  const taskId = step.receipt.taskMessageId;
  if (!taskId || !currentStep(ctx, step)) return hold(ctx, step, '任务、负责人或模型分工已变化。');
  const messages = taskMessagesFor(ctx.messagesRepo, ch.id, taskId);
  if (!messages.some((m) => m.id === taskId && m.senderType === 'user'))
    return hold(ctx, step, '原始任务未找到。');
  if (!stopped(ctx, step)) return hold(ctx, step, '无法确认原执行或验证进程已退出。');
  if (
    messages.some(
      (m) =>
        m.metadata.runId === (step.subtaskId ? step.attempt : step.driverRunId) &&
        !!m.metadata.runId,
    )
  ) {
    ctx.ledger.finish(step);
    return;
  }
  if (step.phase === 'verifying')
    return hold(ctx, step, '验证已启动但缺少退出回执，未自动重复执行。');
  const ws = ctx.workspacesRepo.findById(ch.workspaceId);
  const plan = step.planId ? ctx.executionPlansRepo.findById(step.planId) : null;
  const st = step.subtaskId ? ctx.subtasksRepo.findById(step.subtaskId) : null;
  const expected =
    st?.subtaskWorktreePath ??
    (ch.isolationMode === 'worktree' && !st ? await currentDirectory(ctx, ch) : ws?.repoPath);
  if (
    !ws?.repoPath ||
    !ctx.localFs.exists(step.cwd) ||
    (step.subtaskId &&
      (!plan ||
        !st ||
        plan.plannerChannelId !== ch.id ||
        !canResume(plan, paused) ||
        !['running', 'paused', 'awaiting_review'].includes(st.status))) ||
    !expected ||
    ctx.localFs.realpath(expected) !== ctx.localFs.realpath(step.cwd)
  )
    return hold(ctx, step, '计划状态或工作目录已变化。');
  const evidence = await inspectStep(ctx, step);
  if (!stopped(ctx, step)) return hold(ctx, step, '原进程仍在执行。');
  if (step.unresolvedCalls?.length && !proven) {
    if (
      ctx.ledger.advance(step, {
        phase: 'blocked',
        awaitingReceipt: true,
        reason: '外部操作回执不明，禁止重复提交。',
      })
    )
      diagnose(ctx, ch, step);
    return;
  }
  const files = evidence?.files ?? step.files ?? [];
  const digest = changeDigest(ctx.localFs, step.cwd, files);
  const onlyReceipt = proven && !files.length && !step.digest && !step.files?.length && !!evidence;
  if (
    (!onlyReceipt && (!digest || !files.length)) ||
    (step.digest && step.digest !== digest) ||
    !currentStep(ctx, step)
  )
    return hold(ctx, step, '当前文件版本或差异来源无法核实。');
  if (
    st &&
    st.allowPaths.length &&
    !checkPathsAgainstAllowPaths(
      files.map((f) => f.path),
      { allowPaths: st.allowPaths },
    ).ok
  )
    return hold(ctx, step, '存在超出本次任务范围的文件。');
  if (!st || !plan) {
    const output = ctx.store.withTransaction(() => {
      if (
        proven &&
        !ctx.ledger?.advance(step, {
          awaitingReceipt: false,
          confirmedCalls: [...(step.confirmedCalls ?? []), ...(step.unresolvedCalls ?? [])],
          unresolvedCalls: [],
        })
      )
        return;
      if (!ctx.ledger?.finish(step)) return;
      return ctx.messagesRepo.create({
        channelId: ch.id,
        senderType: 'agent',
        senderAgentId: step.receipt.selectedRoleId,
        content: proven
          ? '已核对同次运行的工具回执，未重复提交。仅恢复已证实的操作记录，整体完成度仍待核对。'
          : '已从中断的执行恢复文件差异，未重复执行修改。请独立核实完成度和验证结果。',
        createdAt: ctx.now(),
        metadata: {
          runId: step.driverRunId,
          adapterId: step.receipt.selectedAdapterId,
          changedFiles: files,
          routingReceipt: {
            ...step.receipt,
            reviewState: 'pending',
            verification: 'unknown',
            ...(onlyReceipt ? { waitingReason: '已核对回执，尚无可复核的本地文件差异。' } : {}),
            changeDigest: digest,
            reason: '中断恢复，保留原始写入',
          },
        },
      });
    });
    if (output) publish(ctx, step, output);
    return output;
  }
  if (step.phase !== 'verified' && step.phase !== 'verify_ready')
    return hold(ctx, step, '没有执行完成回执，已保留本次改动。');
  // Only start a check that demonstrably never launched. Never replay a writer.
  if (
    !ctx.ledger.advance(step, {
      files,
      digest,
      phase: step.phase,
    })
  )
    return;
  if (step.phase !== 'verified') {
    const result = step.verifyCommand
      ? await ctx.runVerifyCommand(step.verifyCommand, step.cwd, undefined, {
          ...verificationHooks(ctx, step),
          baseCommit: st.baseCommit ?? 'HEAD',
          planId: plan.id,
          subtaskId: st.id,
          workspaceId: ws.id,
          subtaskRunId: step.attempt,
        })
      : null;
    if (!ctx.isStoreOpen()) return;
    if (!currentStep(ctx, step)) return hold(ctx, step, '验证期间任务或授权已变化。');
    if (result?.fuseReport?.triggered) return hold(ctx, step, '项目检查要求人工确认。');
    if (!ctx.ledger.advance(step, { phase: 'verified', exitCode: result?.exitCode ?? null }))
      return;
  }
  const live = ctx.executionPlansRepo.findById(plan.id);
  if (
    !live ||
    live.status !== plan.status ||
    !currentStep(ctx, step) ||
    changeDigest(ctx.localFs, step.cwd, files) !== digest ||
    !stopped(ctx, step)
  )
    return hold(ctx, step, '验证过程中任务或文件已变化。');
  const passed = step.verifyCommand
    ? step.exitCode === 0
    : step.exitCode == null || step.exitCode === 0;
  const now = ctx.now();
  const records = ctx.store.withTransaction(() => {
    if (!ctx.ledger?.finish(step)) return;
    const summary =
      '已保留中断前的写入。' +
      (step.verifyCommand ? '验证退出码 ' + String(step.exitCode) : '未配置验证命令。');
    const run = ctx.subtaskRunsRepo.update(step.attempt, {
      status: 'completed',
      verifyExitCode: step.exitCode ?? null,
      summary,
      failureReason: null,
      errorMessage: null,
      finishedAt: now,
    });
    const task = ctx.subtasksRepo.update(st.id, {
      status: passed ? 'awaiting_review' : 'changes_requested',
      latestSummary: summary,
      updatedAt: now,
      ...(!passed ? { latestReviewFeedback: summary } : {}),
    });
    const restored = ctx.executionPlansRepo.update(plan.id, { status: 'running', updatedAt: now });
    if (!run || !task || !restored) throw new Error('恢复记录已变化。');
    return { run, task, restored };
  });
  if (!records) return;
  const { run, task, restored } = records;
  ctx.safePublish({
    event_type: 'subtask.status_changed',
    workspace_id: ws.id,
    channel_id: ch.id,
    payload: { planId: plan.id, previousStatus: st.status, subtask: task },
  });
  ctx.safePublish({
    event_type: 'subtask_run.finished',
    workspace_id: ws.id,
    channel_id: ch.id,
    payload: { planId: plan.id, subtaskId: task.id, run },
  });
  if (!passed) {
    ctx.scheduleAsyncReschedule();
    return;
  }
  if (
    isTier1ExecutionPlan(plan) &&
    scheduleLocalReview(
      ctx,
      restored,
      task,
      run,
      ctx.rosterAgentsRepo.findById(step.receipt.selectedRoleId),
      step.cwd,
      files.map((f) => f.path),
    )
  )
    return;
  ctx.enqueueWakeup({
    plannerChannelId: ch.id,
    planId: plan.id,
    subtaskId: task.id,
    trigger: 'subtask_finished',
    orchestratorReadOnly: true,
    routingGroup: ctx.currentGroup?.(ws.id, taskId),
    note: '中断前的文件已保留，验证已核对，仅继续待审核和交付事项。',
  });
}

export async function recoverAfterDiagnosis(ctx: Ctx, ch: PlannerChannel, runId: string) {
  const step = ctx.ledger?.list(ch.id).find((s) => s.driverRunId === runId && s.awaitingReceipt);
  if (!step || step.subtaskId || !step.receipt.taskMessageId) return;
  const output = await recover(ctx, step, new Set());
  if (!output || !ctx.isStoreOpen() || ctx.isDisposed()) return;
  const group = ctx.currentGroup?.(ch.workspaceId, step.receipt.taskMessageId);
  if (!group?.classifierConfig.sources) return;
  const request = reviewAfterRecovery(
    ch,
    taskMessagesFor(ctx.messagesRepo, ch.id, step.receipt.taskMessageId),
    output,
    group,
    reviewCandidates(
      group,
      ctx.rosterAgentsRepo.list(),
      ctx.doctorSnapshot?.() ?? null,
      ctx.getRateLimitedRoleIds?.(),
    ),
  );
  if (request) ctx.enqueueDirectSpecialistTurn?.(request);
}

async function currentDirectory(ctx: Ctx, ch: PlannerChannel) {
  const ws = ctx.workspacesRepo.findById(ch.workspaceId);
  if (ch.isolationMode !== 'worktree' || ws?.kind !== 'git') return ws?.repoPath ?? undefined;
  const items = await ctx.worktreeSnapshotService?.listWorkspaceWorktrees(ch.workspaceId);
  const candidates = items?.snapshots.filter(
    (s) => s.channelId === ch.id && !s.planId && ctx.localFs.exists(s.worktreePath),
  );
  return candidates?.length === 1 ? candidates[0]?.worktreePath : undefined;
}
async function recoverVerdict(ctx: Ctx, ch: PlannerChannel) {
  if (ch.recoveryHold || ctx.ledger?.list(ch.id).length) return;
  const history = activity(ctx.messagesRepo, ch.id);
  const last = history.findLast(
    (m) => (m.senderType === 'agent' && m.metadata.routingReceipt) || m.senderType === 'user',
  );
  const receipt = last?.metadata.routingReceipt;
  if (
    !last ||
    last.senderType !== 'agent' ||
    !receipt?.isVerificationTurn ||
    !receipt.reviewedRunId ||
    !receipt.taskMessageId ||
    !receipt.changeDigest ||
    receipt.waitingReason ||
    history.some(
      (m) =>
        m.id > last.id &&
        m.senderType === 'system' &&
        m.metadata.routingReceipt?.reviewedRunId === receipt.reviewedRunId &&
        m.metadata.routingReceipt?.waitingReason,
    )
  )
    return;
  const group = ctx.currentGroup?.(ch.workspaceId, receipt.taskMessageId);
  if (
    !group?.classifierConfig.sources ||
    receipt.routingGroupId !== group.id ||
    receipt.routingRevision !== group.revision
  )
    return;
  const task = taskMessagesFor(ctx.messagesRepo, ch.id, receipt.taskMessageId);
  const source = task.find(
    (m) => m.senderType === 'agent' && m.metadata.runId === receipt.reviewedRunId,
  );
  if (
    !source ||
    source.metadata.routingReceipt?.changeDigest !== receipt.changeDigest ||
    source.senderAgentId === last.senderAgentId ||
    (ch.activePlanId && ch.activePlanId !== source.metadata.planId)
  )
    return;
  if (
    receipt.reviewState !== 'changes_requested' &&
    !(receipt.reviewState === 'approved' && source.metadata.planId)
  )
    return;
  const cwd = await currentDirectory(ctx, ch).catch(() => undefined);
  if (
    !cwd ||
    !ctx.isStoreOpen() ||
    changeDigest(ctx.localFs, cwd, source.metadata.changedFiles ?? []) !== receipt.changeDigest
  )
    return;
  if (receipt.reviewState === 'approved' && source.metadata.planId)
    completeLocalReview(ctx, ch, task, receipt);
  if (receipt.reviewState === 'changes_requested' && !ch.pendingLead)
    repairReview(ctx, ch, task, last, cwd);
}

export async function recoverDelegations(ctx: Ctx, paused: Set<string>) {
  if (!ctx.ledger) return;
  for (const step of ctx.ledger.list()) {
    try {
      await recover(ctx, step, paused);
    } catch {
      hold(ctx, step, '无法安全恢复执行证据。');
    }
  }
  for (const id of paused) {
    const plan = ctx.executionPlansRepo.findById(id);
    if (
      !plan ||
      plan.status !== 'paused' ||
      !isTier1ExecutionPlan(plan) ||
      ctx.ledger.list(plan.plannerChannelId).some((s) => s.planId === id)
    )
      continue;
    const group = planGroup(ctx, plan);
    if (!group?.classifierConfig.sources) continue;
    const pending = activity(ctx.messagesRepo, plan.plannerChannelId).findLast(
      (m) => m.metadata.planId === id && m.metadata.routingReceipt?.reviewState === 'pending',
    );
    if (
      pending?.metadata.routingReceipt?.routingRevision === group.revision &&
      pending.metadata.routingReceipt.routingGroupId === group.id
    )
      ctx.executionPlansRepo.update(id, { status: 'running', updatedAt: ctx.now() });
  }

  for (const ws of ctx.workspacesRepo.list()) {
    for (const ch of ctx.channelsRepo.listByWorkspace(ws.id, 'planner')) {
      if (ch.type === 'planner') await recoverVerdict(ctx, ch);
    }
  }
}
