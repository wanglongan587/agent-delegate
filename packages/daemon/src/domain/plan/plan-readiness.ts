import {
  validateFinalDeliveryReadiness,
  type ExecutionPlan,
  type Subtask,
} from '@agent-delegate/contracts';

export type SubtaskDeliveryNode = Pick<Subtask, 'id' | 'optional' | 'status'>;

/**
 * Pure DAG dependency readiness predicate:
 * - Returns `false` if any dependency ID is missing/dangling in `subtaskById`.
 * - Required (`optional === false`) dependencies unblock only when `'merged'`.
 * - Optional (`optional === true`) dependencies unblock when `'merged'`, `'failed'`, or `'cancelled'`.
 */
export function isSubtaskReadyByDeps(
  subtask: Pick<Subtask, 'dependsOn'>,
  subtaskById: ReadonlyMap<string, Pick<Subtask, 'optional' | 'status'>>,
): boolean {
  for (const depId of subtask.dependsOn) {
    const dep = subtaskById.get(depId);
    if (dep === undefined) {
      return false;
    }
    if (dep.optional) {
      if (dep.status !== 'merged' && dep.status !== 'failed' && dep.status !== 'cancelled') {
        return false;
      }
    } else if (dep.status !== 'merged') {
      return false;
    }
  }
  return true;
}

/**
 * Unified terminal delivery readiness check used by `PlanService` wakeup scheduling
 * and guaranteed to agree with MCP `submit_final_delivery` (`validateFinalDeliveryReadiness`):
 * - `validateFinalDeliveryReadiness(subtasks).ok` must hold (>=1 `'merged'`, zero active,
 *   all required subtasks either `'merged'` or explicitly `'cancelled'`);
 * - Every remaining subtask (including `optional: true`) must have settled into
 *   `'merged'`, `'cancelled'`, or (`optional && 'failed'`), so queued `'pending'`/`'ready'`
 *   optional subtasks are never prematurely skipped.
 */
export function isPlanResolvedForDelivery(subtasks: readonly SubtaskDeliveryNode[]): boolean {
  if (!validateFinalDeliveryReadiness(subtasks).ok) {
    return false;
  }
  return subtasks.every(
    (st) =>
      st.status === 'merged' ||
      st.status === 'cancelled' ||
      (st.optional && st.status === 'failed'),
  );
}

export function isPlanTerminalStatus(status: ExecutionPlan['status']): boolean {
  return status === 'merged' || status === 'failed' || status === 'cancelled';
}

export function isPlanNonTerminalActiveStatus(status: ExecutionPlan['status']): boolean {
  return (
    status === 'awaiting_approval' ||
    status === 'running' ||
    status === 'paused' ||
    status === 'ready_to_merge'
  );
}
