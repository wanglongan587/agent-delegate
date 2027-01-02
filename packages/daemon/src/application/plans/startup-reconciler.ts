import {
  NON_TERMINAL_PROCESS_RUN_STATUSES,
  type ExecutionPlan,
  type ExecutionPlanStatus,
  type Subtask,
  type SubtaskRun,
  type SubtaskRunStatus,
  type SubtaskStatus,
  type TurnFailureReason,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type {
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  SubtaskRunsRepositoryPort as SubtaskRunsRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { PermissionRequestsRepositoryPort as PermissionRequestsRepository } from '../../ports/repositories.js';
import type { ProcessRunsRepositoryPort as ProcessRunsRepository } from '../../ports/repositories.js';
import type { SqliteTransactionStorePort as SqliteStoreLike } from '../../ports/repositories.js';
import { isPlanTerminalStatus } from '../../domain/plan/plan-readiness.js';

export interface ReconciledSubtaskRunSummary {
  readonly planId: string;
  readonly subtaskId: string;
  readonly subtaskRunId: string;
  readonly processRunId: string | null;
  readonly previousStatus: SubtaskRunStatus;
  readonly newStatus: Exclude<SubtaskRunStatus, 'running'>;
  readonly finishedAt: string;
}

export interface ReconciledSubtaskSummary {
  readonly planId: string;
  readonly subtaskId: string;
  readonly previousStatus: SubtaskStatus;
  readonly newStatus: SubtaskStatus;
  readonly worktreePreserved: boolean;
  readonly subtaskBranch: string | null;
  readonly baseCommit: string | null;
  readonly cliSessionId: string | null;
  readonly updatedAt: string;
}

export interface ReconciledPlanSummary {
  readonly planId: string;
  readonly workspaceId: string;
  readonly plannerChannelId: string;
  readonly previousStatus: ExecutionPlanStatus;
  readonly newStatus: ExecutionPlanStatus;
  readonly reconciledSubtaskIds: readonly string[];
  readonly reconciledSubtaskRunIds: readonly string[];
  readonly updatedAt: string;
}

export interface PlanStartupReconciliationResult {
  readonly reconciledPlans: readonly ReconciledPlanSummary[];
  readonly reconciledSubtasks: readonly ReconciledSubtaskSummary[];
  readonly reconciledSubtaskRuns: readonly ReconciledSubtaskRunSummary[];
}

export interface ReconcilePlansOnStartupOptions {
  readonly store: SqliteStoreLike;
  readonly executionPlansRepo: ExecutionPlansRepository;
  readonly subtasksRepo: SubtasksRepository;
  readonly subtaskRunsRepo: SubtaskRunsRepository;
  readonly processRunsRepo?: ProcessRunsRepository;
  readonly eventBus?: Pick<EventBus, 'publish'>;
  readonly now?: () => string;
}

export interface ReconcilePendingPermissionsOnStartupOptions {
  readonly permissionRequestsRepo: PermissionRequestsRepository;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly processRunsRepo?: ProcessRunsRepository;
  readonly eventBus?: Pick<EventBus, 'publish'>;
  readonly now?: () => string;
  /**
   * When true, EVERY persisted pending request is expired regardless of a linked process row. Used at
   * daemon startup AFTER orphan reconciliation: no in-memory waiter can exist in a fresh daemon, so a
   * leftover card must never look answerable (Pi RPC dialogs die with their process).
   * Persistent plan-level `high_risk_diff_fuse` permissions are preserved while their linked plan is
   * still non-terminal so Inbox sign-off cards survive restarts.
   */
  readonly expireAll?: boolean;
}

export interface PendingPermissionStartupReconciliationResult {
  readonly expiredPermissionIds: readonly string[];
}

const DEFAULT_RECONCILE_RUN_ERROR_MESSAGE =
  'Daemon restarted while subtask run was in progress; execution interrupted and reconciled on startup.';
const DEFAULT_RECONCILE_PERMISSION_EXPIRE_REASON =
  'Daemon restarted before permission request was resolved.';

function isProcessRunNonTerminal(status: string): boolean {
  return (NON_TERMINAL_PROCESS_RUN_STATUSES as readonly string[]).includes(status);
}

/**
 * Application-level DAG / Subtask crash reconciliation executed at daemon startup right after
 * `supervisor.reconcileStartup()` has converged `process_runs` and BEFORE accepting HTTP/WS traffic.
 *
 * Guarantees:
 * - Never touches terminal or cancelled plans (`merged`, `failed`, `cancelled`).
 * - Leaves any `subtask_run` whose linked `process_run` is still non-terminal untouched.
 * - Safely converges orphaned `running` `subtask_runs` and `running` `subtasks` (to `paused`) while
 *   strictly preserving `subtaskWorktreePath`, `subtaskBranch`, `baseCommit`, `cliSessionId`, and
 *   `sandboxPath` without destroying on-disk worktrees.
 * - Transitions interrupted `running` `execution_plans` to `paused` so they can be cleanly resumed
 *   via `POST /api/plans/:id/resume` or woken via the Planner channel.
 * - Publishes canonical `subtask_run.finished`, `subtask.status_changed`, and `plan.status_changed`
 *   events to `events_log` / `EventBus` after each plan transaction commits.
 * - Strictly idempotent: repeated invocations with no orphaned `running` rows perform zero writes
 *   and emit zero events.
 */
export function reconcilePlansOnStartup(
  options: ReconcilePlansOnStartupOptions,
): PlanStartupReconciliationResult {
  const nowFn = options.now ?? (() => new Date().toISOString());
  const plans = options.executionPlansRepo.listAll();

  const reconciledPlans: ReconciledPlanSummary[] = [];
  const reconciledSubtasks: ReconciledSubtaskSummary[] = [];
  const reconciledSubtaskRuns: ReconciledSubtaskRunSummary[] = [];

  for (const plan of plans) {
    if (isPlanTerminalStatus(plan.status)) {
      continue;
    }

    const timestamp = nowFn();
    const txOutcome = options.store.withTransaction(() => {
      const freshPlan = options.executionPlansRepo.findById(plan.id);
      if (freshPlan === null || isPlanTerminalStatus(freshPlan.status)) {
        return null;
      }

      const subtasks = options.subtasksRepo.listByPlan(freshPlan.id);
      const updatedRuns: Array<{
        subtaskId: string;
        previousStatus: SubtaskRunStatus;
        run: SubtaskRun;
        newStatus: Exclude<SubtaskRunStatus, 'running'>;
      }> = [];
      const updatedSubtasks: Array<{
        previousStatus: SubtaskStatus;
        subtask: Subtask;
      }> = [];
      let planHasLiveProcess = false;

      for (const subtask of subtasks) {
        const runs = options.subtaskRunsRepo.listBySubtask(subtask.id);
        let subtaskHasLiveProcess = false;

        for (const run of runs) {
          if (run.status !== 'running') {
            continue;
          }

          const linkedProcess =
            run.processRunId !== null && options.processRunsRepo !== undefined
              ? options.processRunsRepo.findById(run.processRunId)
              : null;

          if (linkedProcess !== null && isProcessRunNonTerminal(linkedProcess.status)) {
            subtaskHasLiveProcess = true;
            continue;
          }

          let newRunStatus: Exclude<SubtaskRunStatus, 'running'> = 'failed';
          let failureReason: TurnFailureReason = 'error';
          if (linkedProcess?.status === 'stopped') {
            newRunStatus = 'aborted';
            failureReason = 'aborted';
          } else if (linkedProcess?.status === 'timed_out') {
            newRunStatus = 'timed_out';
            failureReason = 'error';
          }

          const errorMessage =
            run.errorMessage !== null && run.errorMessage.trim().length > 0
              ? run.errorMessage
              : DEFAULT_RECONCILE_RUN_ERROR_MESSAGE;

          const updatedRun = options.subtaskRunsRepo.update(run.id, {
            status: newRunStatus,
            failureReason,
            errorMessage,
            finishedAt: timestamp,
          });
          if (updatedRun !== null) {
            updatedRuns.push({
              subtaskId: subtask.id,
              previousStatus: run.status,
              run: updatedRun,
              newStatus: newRunStatus,
            });
          }
        }

        if (subtaskHasLiveProcess) {
          planHasLiveProcess = true;
          continue;
        }

        if (subtask.status === 'running') {
          // Preserve subtaskWorktreePath, subtaskBranch, baseCommit, cliSessionId, sandboxPath untouched.
          const updatedSubtask = options.subtasksRepo.update(subtask.id, {
            status: 'paused',
            updatedAt: timestamp,
          });
          if (updatedSubtask !== null) {
            updatedSubtasks.push({
              previousStatus: subtask.status,
              subtask: updatedSubtask,
            });
          }
        }
      }

      let updatedPlan: ExecutionPlan = freshPlan;
      let planStatusChanged = false;
      if (freshPlan.status === 'running' && !planHasLiveProcess) {
        const nextPlan = options.executionPlansRepo.update(freshPlan.id, {
          status: 'paused',
          updatedAt: timestamp,
        });
        if (nextPlan !== null) {
          updatedPlan = nextPlan;
          planStatusChanged = true;
        }
      }

      if (!planStatusChanged && updatedSubtasks.length === 0 && updatedRuns.length === 0) {
        return null;
      }

      return {
        previousPlanStatus: freshPlan.status,
        plan: updatedPlan,
        planStatusChanged,
        updatedRuns,
        updatedSubtasks,
      };
    });

    if (txOutcome === null) {
      continue;
    }

    for (const item of txOutcome.updatedRuns) {
      options.eventBus?.publish({
        event_type: 'subtask_run.finished',
        workspace_id: txOutcome.plan.workspaceId,
        channel_id: txOutcome.plan.plannerChannelId,
        ...(item.run.processRunId !== null ? { run_id: item.run.processRunId } : {}),
        created_at: timestamp,
        payload: {
          planId: txOutcome.plan.id,
          subtaskId: item.subtaskId,
          run: item.run,
        },
      });
      reconciledSubtaskRuns.push({
        planId: txOutcome.plan.id,
        subtaskId: item.subtaskId,
        subtaskRunId: item.run.id,
        processRunId: item.run.processRunId,
        previousStatus: item.previousStatus,
        newStatus: item.newStatus,
        finishedAt: timestamp,
      });
    }

    for (const item of txOutcome.updatedSubtasks) {
      options.eventBus?.publish({
        event_type: 'subtask.status_changed',
        workspace_id: txOutcome.plan.workspaceId,
        channel_id: txOutcome.plan.plannerChannelId,
        created_at: timestamp,
        payload: {
          planId: txOutcome.plan.id,
          subtask: item.subtask,
          previousStatus: item.previousStatus,
        },
      });
      reconciledSubtasks.push({
        planId: txOutcome.plan.id,
        subtaskId: item.subtask.id,
        previousStatus: item.previousStatus,
        newStatus: item.subtask.status,
        worktreePreserved: item.subtask.subtaskWorktreePath !== null,
        subtaskBranch: item.subtask.subtaskBranch,
        baseCommit: item.subtask.baseCommit,
        cliSessionId: item.subtask.cliSessionId,
        updatedAt: timestamp,
      });
    }

    if (txOutcome.planStatusChanged) {
      const reason =
        txOutcome.updatedSubtasks.length > 0 || txOutcome.updatedRuns.length > 0
          ? `Daemon restarted while ${txOutcome.updatedSubtasks.length} subtask(s) were running; reconciled and paused plan for recovery.`
          : 'Daemon restarted while plan was running; paused plan on startup for recovery.';

      options.eventBus?.publish({
        event_type: 'plan.status_changed',
        workspace_id: txOutcome.plan.workspaceId,
        channel_id: txOutcome.plan.plannerChannelId,
        created_at: timestamp,
        payload: {
          planId: txOutcome.plan.id,
          workspaceId: txOutcome.plan.workspaceId,
          plannerChannelId: txOutcome.plan.plannerChannelId,
          previousStatus: txOutcome.previousPlanStatus,
          status: txOutcome.plan.status,
          reason,
        },
      });
    }

    reconciledPlans.push({
      planId: txOutcome.plan.id,
      workspaceId: txOutcome.plan.workspaceId,
      plannerChannelId: txOutcome.plan.plannerChannelId,
      previousStatus: txOutcome.previousPlanStatus,
      newStatus: txOutcome.plan.status,
      reconciledSubtaskIds: txOutcome.updatedSubtasks.map((s) => s.subtask.id),
      reconciledSubtaskRunIds: txOutcome.updatedRuns.map((r) => r.run.id),
      updatedAt: timestamp,
    });
  }

  return {
    reconciledPlans,
    reconciledSubtasks,
    reconciledSubtaskRuns,
  };
}

/**
 * Expires orphaned `pending` `permission_requests` left behind by a prior daemon crash whose
 * owning `process_run` is no longer active, and emits `agent.permission_resolved` events so
 * REST/WS clients never display ghost approval cards after restart. Strictly idempotent.
 */
export function reconcilePendingPermissionsOnStartup(
  options: ReconcilePendingPermissionsOnStartupOptions,
): PendingPermissionStartupReconciliationResult {
  const nowFn = options.now ?? (() => new Date().toISOString());
  const expiredPermissionIds: string[] = [];
  const pendingPermissions = options.permissionRequestsRepo.list({ status: 'pending' });
  const expireTs = nowFn();

  for (const perm of pendingPermissions) {
    if (perm.toolName === 'high_risk_diff_fuse') {
      const fusePlanId =
        perm.runId.startsWith('fuse_') && perm.runId.length > 5 ? perm.runId.slice(5) : null;
      const linkedPlan =
        fusePlanId !== null && options.executionPlansRepo !== undefined
          ? options.executionPlansRepo.findById(fusePlanId)
          : null;
      const planStillOpen =
        options.executionPlansRepo === undefined ||
        (linkedPlan !== null && !isPlanTerminalStatus(linkedPlan.status));
      if (planStillOpen) {
        continue;
      }
    }
    const linkedProcess =
      perm.processRunId !== null && options.processRunsRepo !== undefined
        ? options.processRunsRepo.findById(perm.processRunId)
        : null;
    if (
      options.expireAll !== true &&
      linkedProcess !== null &&
      isProcessRunNonTerminal(linkedProcess.status)
    ) {
      continue;
    }
    const outcome = options.permissionRequestsRepo.expire(perm.id, {
      resolutionReason: DEFAULT_RECONCILE_PERMISSION_EXPIRE_REASON,
      resolvedAt: expireTs,
    });
    if (outcome.outcome === 'expired') {
      expiredPermissionIds.push(perm.id);
      options.eventBus?.publish({
        event_type: 'agent.permission_resolved',
        ...(perm.workspaceId !== null ? { workspace_id: perm.workspaceId } : {}),
        ...(perm.channelId !== null ? { channel_id: perm.channelId } : {}),
        run_id: perm.runId,
        created_at: expireTs,
        payload: {
          type: 'permission_resolved',
          runId: perm.runId,
          sessionId: perm.sessionId,
          timestamp: expireTs,
          requestId: perm.id,
          decision: 'deny',
          reason: DEFAULT_RECONCILE_PERMISSION_EXPIRE_REASON,
        },
      });
    }
  }

  return { expiredPermissionIds };
}
