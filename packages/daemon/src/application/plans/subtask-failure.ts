import type { ExecutionPlan, Subtask, SubtaskRun, SubtaskStatus } from '@agent-delegate/contracts';
import type { ActiveSubtaskExecution, DagOrchestratorContext } from './dag-orchestrator-types.js';

export function finalizeSubtaskFailureImpl(
  ctx: DagOrchestratorContext,
  input: {
    readonly plan: ExecutionPlan;
    readonly subtask: Subtask;
    readonly subtaskRun: SubtaskRun;
    readonly exec: ActiveSubtaskExecution;
    readonly subtaskStatus: SubtaskStatus;
    readonly runStatus: SubtaskRun['status'];
    readonly failureReason: SubtaskRun['failureReason'];
    readonly errorMessage: string | null;
    readonly cliSessionId: string | null;
    readonly sandboxPath?: string | null;
    readonly processRunId?: string | null;
    readonly outOfScopePaths?: string[];
    readonly verifyExitCode?: number | null;
    readonly verifyOutputTail?: string | null;
    readonly summary?: string | null;
    readonly suppressWakeup?: boolean;
  },
): void {
  if (ctx.isDisposed() || !ctx.isStoreOpen()) return;
  const finishedAt = ctx.now();
  const summary = input.summary ?? null;
  const updatedRun =
    ctx.subtaskRunsRepo.update(input.subtaskRun.id, {
      processRunId: input.processRunId ?? null,
      cliSessionId: input.cliSessionId,
      status: input.runStatus,
      summary,
      verifyExitCode: input.verifyExitCode ?? null,
      verifyOutputTail: input.verifyOutputTail ?? null,
      outOfScopePaths: input.outOfScopePaths ?? [],
      failureReason: input.failureReason,
      errorMessage: input.errorMessage,
      finishedAt,
    }) ?? input.subtaskRun;
  const latestSubtask = ctx.subtasksRepo.findById(input.subtask.id) ?? input.subtask;
  const prevStatus = latestSubtask.status;
  const updatedSubtask =
    ctx.subtasksRepo.update(input.subtask.id, {
      status: input.subtaskStatus,
      cliSessionId: input.cliSessionId,
      ...(input.sandboxPath !== undefined ? { sandboxPath: input.sandboxPath } : {}),
      ...(summary !== null ? { latestSummary: summary } : {}),
      updatedAt: finishedAt,
    }) ?? latestSubtask;
  ctx.safePublish({
    event_type: 'subtask.status_changed',
    workspace_id: input.plan.workspaceId,
    channel_id: input.plan.plannerChannelId,
    payload: { planId: input.plan.id, subtask: updatedSubtask, previousStatus: prevStatus },
  });
  ctx.safePublish({
    event_type: 'subtask_run.finished',
    workspace_id: input.plan.workspaceId,
    channel_id: input.plan.plannerChannelId,
    payload: { planId: input.plan.id, subtaskId: updatedSubtask.id, run: updatedRun },
  });
  if (!input.suppressWakeup) {
    ctx.enqueueWakeup({
      plannerChannelId: input.plan.plannerChannelId,
      planId: input.plan.id,
      subtaskId: updatedSubtask.id,
      trigger: 'merge_conflict_or_error',
      note: `Subtask "${updatedSubtask.title}" ended with status "${updatedSubtask.status}"${input.errorMessage ? `: ${input.errorMessage}` : '.'}`,
    });
  }
}
