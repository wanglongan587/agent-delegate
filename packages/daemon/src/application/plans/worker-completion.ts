import {
  CanonicalAgentEventSchema,
  isTerminalDriverRunStatus,
  type ExecutionPlan,
  type Subtask,
  type SubtaskRun,
} from '@agent-delegate/contracts';
import {
  DEFAULT_SUBTASK_RUN_TIMEOUT_MS,
  type ActiveSubtaskExecution,
  type DagOrchestratorContext,
} from './dag-orchestrator-types.js';
import type { DriverRunCompletion } from '../runs/index.js';

export async function waitForWorker(
  ctx: DagOrchestratorContext,
  exec: ActiveSubtaskExecution,
  createdRunId: string,
  plan: ExecutionPlan,
  subtask: Subtask,
  subtaskRun: SubtaskRun,
) {
  const budgetMs = ctx.runTimeoutMs ?? DEFAULT_SUBTASK_RUN_TIMEOUT_MS;
  let remMs = budgetMs;
  let startedAtMs: number | null = null;
  let runTimer: NodeJS.Timeout | null = null;
  let settled = false;
  const canTick = () =>
    !settled &&
    !exec.awaitingPermission &&
    !exec.escalatedImpediment &&
    exec.controlAction === null;
  const pauseOrClearRunTimer = (): void => {
    if (runTimer !== null) {
      clearTimeout(runTimer);
      runTimer = null;
    }
    if (startedAtMs !== null) {
      remMs = Math.max(0, remMs - (Date.now() - startedAtMs));
      startedAtMs = null;
    }
  };
  const onRunTimeout = (): void => {
    if (!canTick()) return;
    settled = true;
    pauseOrClearRunTimer();
    exec.timedOut = true;
    void ctx.driverRunService.abort(createdRunId).catch(() => {});
  };
  const armRunTimer = (): void => {
    if (!canTick()) return;
    pauseOrClearRunTimer();
    if (remMs <= 0) return onRunTimeout();
    startedAtMs = Date.now();
    runTimer = setTimeout(onRunTimeout, remMs);
    runTimer.unref?.();
  };
  const onExecAbort = () => {
    settled = true;
    pauseOrClearRunTimer();
  };
  exec.abortController.signal.addEventListener('abort', onExecAbort, { once: true });
  armRunTimer();

  const unsubscribe = ctx.eventBus.addListener((envelope) => {
    if (envelope.run_id !== createdRunId) return;
    if (envelope.event_type === 'run.awaiting_permission') {
      exec.awaitingPermission = true;
      pauseOrClearRunTimer();
      return;
    }
    if (envelope.event_type === 'run.running') {
      exec.awaitingPermission = false;
      armRunTimer();
    } else if (
      isTerminalDriverRunStatus(envelope.event_type.replace(/^run\./, '') as 'completed')
    ) {
      exec.awaitingPermission = false;
      settled = true;
      pauseOrClearRunTimer();
    }
    if (envelope.event_type.startsWith('agent.')) {
      const parsedEv = CanonicalAgentEventSchema.safeParse(envelope.payload);
      if (parsedEv.success) {
        ctx.safePublish({
          event_type: 'subtask_run.output',
          workspace_id: plan.workspaceId,
          channel_id: plan.plannerChannelId,
          run_id: createdRunId,
          payload: {
            planId: plan.id,
            subtaskId: subtask.id,
            runId: subtaskRun.id,
            event: parsedEv.data,
          },
        });
      }
    }
  });

  let completion: DriverRunCompletion;
  try {
    completion = await ctx.driverRunService.waitForRun(createdRunId);
  } finally {
    settled = true;
    pauseOrClearRunTimer();
    exec.abortController.signal.removeEventListener('abort', onExecAbort);
    exec.awaitingPermission = false;
    unsubscribe();
  }

  return { completion, budgetMs };
}
