import type {
  DriverRunStatus,
  ExecutionPlan,
  Subtask,
  SubtaskRun,
  SubtaskStatus,
  TurnFailureReason,
} from '@agent-delegate/contracts';
import { isSubtaskReadyByDeps } from './plan-readiness.js';

export type SubtaskDepStatusNode = Pick<Subtask, 'id' | 'dependsOn' | 'optional' | 'status'>;

export const TIER1_PLAN_SUMMARY_PREFIX = '[tier1] ';
export const MAX_AUTO_VERIFY_FAILURES = 5;

export function isTier1ExecutionPlan(plan: Pick<ExecutionPlan, 'summary'>): boolean {
  return plan.summary.startsWith(TIER1_PLAN_SUMMARY_PREFIX);
}

/**
 * Pure DAG advancement reducer: given a plan's current status and subtask list,
 * returns the ordered subtask IDs that should transition from `'pending'` to `'ready'`.
 */
export function computeReadySubtaskIds(
  planStatus: ExecutionPlan['status'],
  subtasks: readonly SubtaskDepStatusNode[],
): string[] {
  if (planStatus !== 'running') {
    return [];
  }
  const byId = new Map<string, SubtaskDepStatusNode>(subtasks.map((s) => [s.id, s]));
  const readyIds: string[] = [];

  for (const st of subtasks) {
    if (st.status !== 'pending') {
      continue;
    }
    if (isSubtaskReadyByDeps(st, byId)) {
      const updated: SubtaskDepStatusNode = { ...st, status: 'ready' };
      byId.set(st.id, updated);
      readyIds.push(st.id);
    }
  }
  return readyIds;
}

/**
 * Pure candidate selector for DAG scheduling: selects subtasks in `'ready'` or
 * `'changes_requested'` that are neither active nor starting and whose dependencies
 * are satisfied.
 */
export function selectSchedulableSubtasks<T extends SubtaskDepStatusNode>(
  subtasks: readonly T[],
  activeSubtaskIds: ReadonlySet<string>,
  startingSubtaskIds: ReadonlySet<string>,
): T[] {
  const byId = new Map<string, SubtaskDepStatusNode>(subtasks.map((s) => [s.id, s]));
  return subtasks.filter(
    (s) =>
      (s.status === 'ready' || s.status === 'changes_requested') &&
      !activeSubtaskIds.has(s.id) &&
      !startingSubtaskIds.has(s.id) &&
      isSubtaskReadyByDeps(s, byId),
  );
}

/**
 * Pure resume reducer: computes target status (`'ready'` if dependencies are satisfied,
 * else `'pending'`) for each `'paused'` subtask when resuming a plan.
 */
export function computePausedSubtaskResumeTargets(
  subtasks: readonly SubtaskDepStatusNode[],
): Array<{ readonly subtaskId: string; readonly targetStatus: 'ready' | 'pending' }> {
  const byId = new Map<string, SubtaskDepStatusNode>(subtasks.map((s) => [s.id, s]));
  const targets: Array<{ readonly subtaskId: string; readonly targetStatus: 'ready' | 'pending' }> =
    [];

  for (const st of subtasks) {
    if (st.status !== 'paused') {
      continue;
    }
    const targetStatus: 'ready' | 'pending' = isSubtaskReadyByDeps(st, byId) ? 'ready' : 'pending';
    byId.set(st.id, { ...st, status: targetStatus });
    targets.push({ subtaskId: st.id, targetStatus });
  }
  return targets;
}

/**
 * Pure target status calculator when continuing a paused/failed/rate-limited/conflict subtask.
 */
export function computeContinueSubtaskTargetStatus(
  subtask: SubtaskDepStatusNode,
  allSubtasks: readonly SubtaskDepStatusNode[],
  hasFeedback: boolean,
): 'pending' | 'changes_requested' | 'ready' {
  const byId = new Map<string, SubtaskDepStatusNode>(allSubtasks.map((s) => [s.id, s]));
  if (!isSubtaskReadyByDeps(subtask, byId)) {
    return 'pending';
  }
  return hasFeedback ? 'changes_requested' : 'ready';
}

interface VerifyRunHistoryNode {
  readonly id: string;
  readonly status: SubtaskRun['status'];
  readonly verifyExitCode: number | null;
}

/**
 * Counts consecutive non-zero `verifyExitCode` runs (including the current failing run = 1),
 * scanning backwards through prior runs and stopping at the first passing or non-completed run.
 */
export function countConsecutiveVerifyFailures(
  runs: readonly VerifyRunHistoryNode[],
  currentRunId: string,
): number {
  let consecutive = 1;
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]!;
    if (run.id === currentRunId) {
      continue;
    }
    if (run.status === 'completed' && run.verifyExitCode !== null && run.verifyExitCode !== 0) {
      consecutive += 1;
    } else {
      break;
    }
  }
  return consecutive;
}

type SubtaskLifecycleEvent =
  | {
      readonly kind: 'completion_non_success';
      readonly completionStatus: Exclude<DriverRunStatus, 'completed'>;
      readonly failureReason: TurnFailureReason | null;
      readonly errorMessage: string | null;
      readonly controlAction: 'pause' | 'cancel' | null;
      readonly timedOut?: boolean;
    }
  | {
      readonly kind: 'verify_aborted';
      readonly controlAction: 'pause' | 'cancel' | null;
    }
  | {
      readonly kind: 'post_turn_evaluated';
      readonly allowCheckOk: boolean;
      readonly allowErrorMessage: string | null;
      readonly verifyExitCode: number | null;
      readonly consecutiveVerifyFailures: number;
      readonly maxAutoVerifyFailures?: number;
    };

type SubtaskLifecycleReduction =
  | {
      readonly outcome: 'awaiting_review';
      readonly subtaskStatus: 'awaiting_review';
      readonly runStatus: 'completed';
      readonly wakeupNoteKind: 'clean' | 'verify_failed_soft';
    }
  | {
      readonly outcome: 'finalize_failure';
      readonly subtaskStatus: SubtaskStatus;
      readonly runStatus: SubtaskRun['status'];
      readonly failureReason: SubtaskRun['failureReason'];
      readonly errorMessage: string | null;
      readonly suppressWakeup: boolean;
    };

/**
 * Pure subtask lifecycle state reducer: maps driver completion, control action,
 * allowPaths check, and verifyCommand outcome to the next Subtask & SubtaskRun terminal state.
 */
export function reduceSubtaskLifecycleOutcome(
  event: SubtaskLifecycleEvent,
): SubtaskLifecycleReduction {
  if (event.kind === 'completion_non_success') {
    if (event.completionStatus === 'failed' && event.failureReason === 'rate_limited') {
      return {
        outcome: 'finalize_failure',
        subtaskStatus: 'rate_limited',
        runStatus: 'rate_limited',
        failureReason: 'rate_limited',
        errorMessage: event.errorMessage ?? 'Adapter hit rate limit.',
        suppressWakeup: false,
      };
    }

    const subtaskStatus: SubtaskStatus =
      event.controlAction === 'cancel'
        ? 'cancelled'
        : event.controlAction === 'pause'
          ? 'paused'
          : 'failed';
    const isTimedOut =
      event.controlAction === null &&
      (event.timedOut === true || event.completionStatus === 'timed_out');
    const runStatus: SubtaskRun['status'] =
      event.controlAction !== null
        ? 'aborted'
        : isTimedOut
          ? 'timed_out'
          : event.completionStatus === 'aborted' || event.completionStatus === 'stopped'
            ? 'aborted'
            : 'failed';

    return {
      outcome: 'finalize_failure',
      subtaskStatus,
      runStatus,
      failureReason: isTimedOut
        ? 'error'
        : (event.failureReason ?? (runStatus === 'aborted' ? 'aborted' : 'error')),
      errorMessage: event.errorMessage,
      suppressWakeup: event.controlAction !== null,
    };
  }

  if (event.kind === 'verify_aborted') {
    return {
      outcome: 'finalize_failure',
      subtaskStatus: event.controlAction === 'cancel' ? 'cancelled' : 'paused',
      runStatus: 'aborted',
      failureReason: 'aborted',
      errorMessage: 'Verification aborted by user.',
      suppressWakeup: true,
    };
  }

  if (!event.allowCheckOk) {
    return {
      outcome: 'finalize_failure',
      subtaskStatus: 'failed',
      runStatus: 'failed',
      failureReason: 'error',
      errorMessage: event.allowErrorMessage,
      suppressWakeup: false,
    };
  }

  const maxFailures = event.maxAutoVerifyFailures ?? MAX_AUTO_VERIFY_FAILURES;
  if (event.verifyExitCode !== null && event.verifyExitCode !== 0) {
    if (event.consecutiveVerifyFailures >= maxFailures) {
      return {
        outcome: 'finalize_failure',
        subtaskStatus: 'failed',
        runStatus: 'failed',
        failureReason: 'error',
        errorMessage: `Verification command failed ${event.consecutiveVerifyFailures} consecutive times (max auto-verify failures: ${maxFailures}); manual intervention required via continue or reassign.`,
        suppressWakeup: false,
      };
    }
    return {
      outcome: 'awaiting_review',
      subtaskStatus: 'awaiting_review',
      runStatus: 'completed',
      wakeupNoteKind: 'verify_failed_soft',
    };
  }

  return {
    outcome: 'awaiting_review',
    subtaskStatus: 'awaiting_review',
    runStatus: 'completed',
    wakeupNoteKind: 'clean',
  };
}

interface SubtaskReviewEligibilityResult {
  readonly allowed: boolean;
  readonly reason:
    | 'allowed'
    | 'status_not_reviewable'
    | 'accept_not_allowed'
    | 'verify_failure_cap_reached'
    | 'consecutive_failure_cap_reached';
}

/**
 * Pure policy determining whether Planner MCP `review_subtask` may act on a subtask.
 * Preserves the AD-28 (P07) `MAX_AUTO_VERIFY_FAILURES` circuit breaker while allowing
 * bounded Planner recovery on escalated or non-capped failed subtasks.
 */
export function evaluateSubtaskReviewEligibility(input: {
  readonly subtaskStatus: SubtaskStatus;
  readonly verdict: 'accept_and_merge' | 'request_changes' | 'reassign';
  readonly runs: readonly VerifyRunHistoryNode[];
  readonly maxAutoVerifyFailures?: number;
}): SubtaskReviewEligibilityResult {
  if (input.subtaskStatus === 'awaiting_review' || input.subtaskStatus === 'merge_conflict') {
    return { allowed: true, reason: 'allowed' };
  }
  if (input.subtaskStatus !== 'failed' && input.subtaskStatus !== 'blocked_escalated') {
    return { allowed: false, reason: 'status_not_reviewable' };
  }
  if (input.verdict === 'accept_and_merge') {
    return { allowed: false, reason: 'accept_not_allowed' };
  }
  if (input.subtaskStatus === 'blocked_escalated' || input.verdict === 'reassign') {
    return { allowed: true, reason: 'allowed' };
  }

  const maxFailures = input.maxAutoVerifyFailures ?? MAX_AUTO_VERIFY_FAILURES;
  const latestRun = input.runs.length > 0 ? input.runs[input.runs.length - 1]! : null;
  if (
    latestRun !== null &&
    latestRun.status === 'failed' &&
    latestRun.verifyExitCode !== null &&
    latestRun.verifyExitCode !== 0
  ) {
    return { allowed: false, reason: 'verify_failure_cap_reached' };
  }

  let consecutiveNonCompleted = 0;
  for (let i = input.runs.length - 1; i >= 0; i -= 1) {
    const run = input.runs[i]!;
    if (run.status === 'failed' || run.status === 'timed_out') {
      consecutiveNonCompleted += 1;
    } else {
      break;
    }
  }
  if (consecutiveNonCompleted >= maxFailures) {
    return { allowed: false, reason: 'consecutive_failure_cap_reached' };
  }

  return { allowed: true, reason: 'allowed' };
}
