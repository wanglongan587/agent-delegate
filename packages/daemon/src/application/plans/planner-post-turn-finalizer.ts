import {
  type ExecutionPlan,
  type PlannerChannel,
  type RosterAgent,
  type Subtask,
  type SubtaskStatus,
  type TaskRoutingGroup,
  type TaskRoutingReceipt,
  TaskRoutingReceiptSchema,
} from '@agent-delegate/contracts';
import { isTier1ExecutionPlan } from '../../domain/plan/dag-reducer.js';
import { planGroup } from './delegation-checkpoint.js';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import type { DagOrchestratorContext, WakeupChannelState } from './dag-orchestrator-types.js';

function doesTier1SubtaskPassVerification(ctx: DagOrchestratorContext, st: Subtask): boolean {
  if (st.status !== 'awaiting_review' && st.status !== 'merged') {
    return false;
  }
  const runs = ctx.subtaskRunsRepo.listBySubtask(st.id);
  const latestRun = runs[runs.length - 1] ?? null;
  const hasVerifyCommand = st.verifyCommand !== null && st.verifyCommand.trim().length > 0;
  if (hasVerifyCommand) {
    return latestRun !== null && latestRun.verifyExitCode === 0 && latestRun.status !== 'failed';
  }
  return (
    latestRun === null ||
    (latestRun.status !== 'failed' &&
      (latestRun.verifyExitCode === null || latestRun.verifyExitCode === 0))
  );
}

export function finalizeLocalTier1PlansAfterWakeup(
  ctx: DagOrchestratorContext,
  rawChannel: PlannerChannel,
  trimmedText: string,
  approved?: { planId: string; runId: string },
): boolean {
  const channelPlansAfter = ctx.executionPlansRepo.listByChannel(rawChannel.id);
  const localRunningTier1Plans = channelPlansAfter.filter(
    (p) => isTier1ExecutionPlan(p) && p.status === 'running' && p.integrationWorktreePath === null,
  );
  let completedAnyTier1Plan = false;
  for (const freshPlan of localRunningTier1Plans) {
    if (approved && freshPlan.id !== approved.planId) continue;
    const freshSubtasks = ctx.subtasksRepo.listByPlan(freshPlan.id);
    const hasPendingOrRunning = freshSubtasks.some(
      (st) =>
        ctx.isSubtaskActive(st.id) ||
        st.status === 'pending' ||
        st.status === 'ready' ||
        st.status === 'running' ||
        st.status === 'changes_requested',
    );
    if (!hasPendingOrRunning && freshSubtasks.length > 0) {
      const allSucceeded = freshSubtasks.every((st) => doesTier1SubtaskPassVerification(ctx, st));
      if (
        allSucceeded &&
        planGroup(ctx, freshPlan)?.classifierConfig.sources &&
        (!approved ||
          freshSubtasks.length !== 1 ||
          ctx.subtaskRunsRepo.listBySubtask(freshSubtasks[0]!.id).at(-1)?.id !== approved.runId)
      )
        continue;
      completedAnyTier1Plan = true;
      const finishTs = ctx.now();
      const terminalStatus: ExecutionPlan['status'] = allSucceeded ? 'merged' : 'failed';
      const { updatedPlan, updatedSubtasks, updatedChannel } = ctx.store.withTransaction(() => {
        const changedSubs: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
        if (allSucceeded) {
          for (const st of freshSubtasks) {
            if (st.status === 'awaiting_review') {
              const mergedSt = ctx.subtasksRepo.update(st.id, {
                status: 'merged',
                updatedAt: finishTs,
              });
              if (mergedSt !== null) {
                changedSubs.push({ previousStatus: st.status, subtask: mergedSt });
              }
            }
          }
        }
        const nextPlan =
          ctx.executionPlansRepo.update(freshPlan.id, {
            status: terminalStatus,
            ...(allSucceeded ? { mergedAt: finishTs } : {}),
            ...(trimmedText.length > 0 ? { deliverySummary: trimmedText } : {}),
            updatedAt: finishTs,
          }) ?? freshPlan;
        const ch = ctx.channelsRepo.findById(freshPlan.plannerChannelId);
        const nextCh =
          ch !== null && ch.type === 'planner' && ch.activePlanId === freshPlan.id
            ? ctx.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: finishTs })
            : null;
        return { updatedPlan: nextPlan, updatedSubtasks: changedSubs, updatedChannel: nextCh };
      });

      for (const item of updatedSubtasks) {
        ctx.safePublish({
          event_type: 'subtask.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          payload: {
            planId: updatedPlan.id,
            subtask: item.subtask,
            previousStatus: item.previousStatus,
          },
        });
      }
      ctx.safePublish({
        event_type: 'plan.status_changed',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: finishTs,
        payload: {
          planId: updatedPlan.id,
          workspaceId: updatedPlan.workspaceId,
          plannerChannelId: updatedPlan.plannerChannelId,
          previousStatus: freshPlan.status,
          status: updatedPlan.status,
          ...(!allSucceeded ? { reason: 'Tier-1 verification failed or incomplete.' } : {}),
        },
      });
      if (updatedChannel !== null) {
        ctx.safePublish({
          event_type: 'channel.updated',
          workspace_id: updatedChannel.workspaceId,
          channel_id: updatedChannel.id,
          created_at: finishTs,
          payload: { channel: updatedChannel },
        });
      }
    }
  }
  return completedAnyTier1Plan;
}

export function schedulePostDeliveryVerificationIfReady(
  ctx: DagOrchestratorContext,
  input: {
    readonly rawChannel: PlannerChannel;
    readonly plannerAgent: RosterAgent;
    readonly plan: ExecutionPlan | null;
    readonly state: WakeupChannelState;
    readonly completedAnyTier1Plan: boolean;
    readonly trimmedText: string;
    readonly createdMessageId: number | null;
    readonly routingGroup?: TaskRoutingGroup | null;
    readonly routingReceipt?: TaskRoutingReceipt | null;
  },
): void {
  const pendingReviewer = input.state.pendingDeliveryVerifyReviewer;
  if (pendingReviewer === null || pendingReviewer.id === input.plannerAgent.id) {
    return;
  }

  const latestChannelAfterVerify = ctx.channelsRepo.findById(input.rawChannel.id);
  const activePlanIdNow =
    latestChannelAfterVerify?.type === 'planner' ? latestChannelAfterVerify.activePlanId : null;
  const latestChannelPlans = ctx.executionPlansRepo.listByChannel(input.rawChannel.id);
  const readyToMergePlan =
    latestChannelPlans.find(
      (p) =>
        p.status === 'ready_to_merge' &&
        ((activePlanIdNow !== null && p.id === activePlanIdNow) ||
          (input.plan !== null && p.id === input.plan.id)),
    ) ?? null;
  const deliveredForVerification = input.completedAnyTier1Plan || readyToMergePlan !== null;
  const stillActiveChannelPlans = latestChannelPlans.some(
    (p) =>
      p.status !== 'ready_to_merge' &&
      isPlanNonTerminalActiveStatus(p.status) &&
      ctx.subtasksRepo
        .listByPlan(p.id)
        .some(
          (st) =>
            ctx.isSubtaskActive(st.id) ||
            st.status === 'pending' ||
            st.status === 'ready' ||
            st.status === 'running',
        ),
  );
  if (input.routingGroup?.classifierConfig.sources) {
    // Final delivery already ran the independent gate on the integrated head.
    input.state.pendingDeliveryVerifyReviewer = null;
    return;
  }
  if (!deliveredForVerification || stillActiveChannelPlans) {
    return;
  }

  input.state.pendingDeliveryVerifyReviewer = null;
  const freshReviewer = ctx.rosterAgentsRepo.findById(pendingReviewer.id);
  if (freshReviewer === null || !freshReviewer.enabled) {
    return;
  }

  const deliveryScopeNote =
    readyToMergePlan !== null
      ? `计划「${readyToMergePlan.title}」（${readyToMergePlan.id}）已提交最终交付（status: ready_to_merge），请审查集成工作树中的全部改动。`
      : `主规划器「${input.plannerAgent.displayName}」与专职子任务已完成多模块协作，请以强制只读视角独立审查全部交付变更。`;
  const verifyPrompt = [
    '[Maker-Checker 独立只读代码审核（跨模块编排汇总复核）]',
    deliveryScopeNote,
    '',
    '### 原始需求',
    (input.state.pendingDeliveryUserRequest ?? '（见最新变更）').slice(0, 2000),
    '',
    '### 主规划器汇总说明',
    (input.trimmedText || readyToMergePlan?.deliverySummary || '（已完成全部委派子任务）').slice(
      0,
      3000,
    ),
    '',
    '### 审核要求',
    '你处于强制只读模式（严禁修改文件）。请按 Blocker / Major / Minor 指出真实问题与精确文件行号；若无阻塞缺陷请明确给出「审核通过」。',
  ].join('\n');
  const verifyReceipt = TaskRoutingReceiptSchema.parse({
    routingGroupId: input.routingGroup?.id ?? null,
    routingRevision: input.routingGroup?.revision,
    taskMessageId: input.routingReceipt?.taskMessageId,
    tier: 'L1',
    matchedRuleId: input.routingReceipt?.matchedRuleId ?? null,
    matchedRuleIndex: input.routingReceipt?.matchedRuleIndex ?? null,
    matchedRuleName: input.routingReceipt?.matchedRuleName ?? null,
    executionMode: 'direct_specialist',
    selectedRoleId: freshReviewer.id,
    selectedRoleName: freshReviewer.displayName,
    selectedRoleMonogram: freshReviewer.monogram ?? null,
    selectedAdapterId: freshReviewer.adapterId,
    selectedModel: freshReviewer.model ?? null,
    selectedEffort: freshReviewer.reasoningEffort ?? null,
    readOnly: true,
    usedFallbackFromRoleId: null,
    usedFallbackReason: null,
    verifyReviewerRoleId: null,
    verifyReviewerRoleName: null,
    isVerificationTurn: true,
    difficulty: 'hard',
    category: 'code_review',
    isCrossDomainMultiStep: false,
    reason: `独立只读代码审核（复核「${input.plannerAgent.displayName}」编排交付结果）`,
    latencyMs: 0,
  });
  ctx.safePublish({
    event_type: 'routing.decided',
    workspace_id: input.rawChannel.workspaceId,
    channel_id: input.rawChannel.id,
    payload: {
      workspaceId: input.rawChannel.workspaceId,
      channelId: input.rawChannel.id,
      messageId: input.createdMessageId,
      receipt: verifyReceipt,
    },
  });
  input.state.pendingDirectTurns.unshift({
    channel: input.rawChannel,
    agent: freshReviewer,
    readOnlyOverride: true,
    isVerificationTurn: true,
    freshCleanSession: true,
    overridePrompt: verifyPrompt,
    routingReceipt: verifyReceipt,
    verifyReviewerAgent: null,
    ...(readyToMergePlan?.integrationWorktreePath
      ? { cwdOverride: readyToMergePlan.integrationWorktreePath }
      : {}),
  });
}
