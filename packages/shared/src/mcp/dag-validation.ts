import {
  CANCELLABLE_DAG_SUBTASK_STATUSES,
  MUTABLE_DAG_SUBTASK_STATUSES,
  type SubtaskStatus,
} from '../domain/enums.js';

export interface DagNodeInput {
  id: string;
  dependsOn: readonly string[];
}

export type DagValidationResult =
  | {
      ok: true;
      topologicalOrder: string[];
    }
  | {
      ok: false;
      reason: 'duplicate_id' | 'self_dependency' | 'unknown_dependency' | 'cycle_detected';
      message: string;
      offendingNodeId?: string;
      cyclePath?: string[];
    };

/**
 * Pure deterministic DAG validator and topological sorter using 3-color DFS.
 */
export function validateSubtaskDag(
  nodes: readonly DagNodeInput[],
  options?: { allowExternalDeps?: boolean },
): DagValidationResult {
  const allowExternalDeps = options?.allowExternalDeps ?? false;
  const nodeMap = new Map<string, readonly string[]>();

  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      return {
        ok: false,
        reason: 'duplicate_id',
        offendingNodeId: node.id,
        message: `Duplicate subtask ID "${node.id}".`,
      };
    }
    nodeMap.set(node.id, node.dependsOn);
  }

  for (const node of nodes) {
    for (const depId of node.dependsOn) {
      if (depId === node.id) {
        return {
          ok: false,
          reason: 'self_dependency',
          offendingNodeId: node.id,
          cyclePath: [node.id, node.id],
          message: `Subtask "${node.id}" cannot depend on itself.`,
        };
      }
      if (!allowExternalDeps && !nodeMap.has(depId)) {
        return {
          ok: false,
          reason: 'unknown_dependency',
          offendingNodeId: node.id,
          message: `Subtask "${node.id}" depends on unknown subtask ID "${depId}".`,
        };
      }
    }
  }

  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const topologicalOrder: string[] = [];

  const visit = (id: string): DagValidationResult | null => {
    color.set(id, 1);
    stack.push(id);

    const deps = nodeMap.get(id) ?? [];
    for (const depId of deps) {
      if (!nodeMap.has(depId)) {
        continue;
      }
      const depColor = color.get(depId) ?? 0;
      if (depColor === 1) {
        const cycleStartIdx = stack.indexOf(depId);
        const cyclePath = [...stack.slice(cycleStartIdx), depId];
        return {
          ok: false,
          reason: 'cycle_detected',
          offendingNodeId: id,
          cyclePath,
          message: `Cycle detected in subtask DAG: ${cyclePath.join(' -> ')}`,
        };
      }
      if (depColor === 0) {
        const err = visit(depId);
        if (err) {
          return err;
        }
      }
    }

    stack.pop();
    color.set(id, 2);
    topologicalOrder.push(id);
    return null;
  };

  for (const node of nodes) {
    if ((color.get(node.id) ?? 0) === 0) {
      const err = visit(node.id);
      if (err) {
        return err;
      }
    }
  }

  return { ok: true, topologicalOrder };
}

export interface ExistingSubtaskNode {
  id: string;
  status: SubtaskStatus;
  dependsOn: readonly string[];
}

export interface PlanDagMutationSummary {
  add: readonly DagNodeInput[];
  update: readonly { id: string; dependsOn?: readonly string[] }[];
  cancel: readonly string[];
}

/**
 * Stateful validator applying an `update_plan_dag` patch against existing ExecutionPlan subtasks.
 */
export function validatePlanDagUpdate(
  existing: readonly ExistingSubtaskNode[],
  patch: PlanDagMutationSummary,
): { ok: true; topologicalOrder: string[] } | { ok: false; message: string } {
  if (patch.add.length === 0 && patch.update.length === 0 && patch.cancel.length === 0) {
    return {
      ok: false,
      message: 'update_plan_dag requires at least one entry in add, update, or cancel.',
    };
  }

  const seenPatchTargets = new Set<string>();
  for (const added of patch.add) {
    if (seenPatchTargets.has(added.id)) {
      return {
        ok: false,
        message: `Duplicate target subtask ID "${added.id}" in patch.add.`,
      };
    }
    seenPatchTargets.add(added.id);
  }
  for (const upd of patch.update) {
    if (seenPatchTargets.has(upd.id)) {
      return {
        ok: false,
        message: `Subtask ID "${upd.id}" appears multiple times across add/update/cancel.`,
      };
    }
    seenPatchTargets.add(upd.id);
  }
  for (const cancelId of patch.cancel) {
    if (seenPatchTargets.has(cancelId)) {
      return {
        ok: false,
        message: `Subtask ID "${cancelId}" appears multiple times across add/update/cancel.`,
      };
    }
    seenPatchTargets.add(cancelId);
  }

  const existingMap = new Map<string, ExistingSubtaskNode>();
  for (const cur of existing) {
    if (existingMap.has(cur.id)) {
      return { ok: false, message: `Duplicate existing subtask ID "${cur.id}".` };
    }
    existingMap.set(cur.id, cur);
  }
  const mutableSet = new Set<string>(MUTABLE_DAG_SUBTASK_STATUSES);
  const cancellableSet = new Set<string>(CANCELLABLE_DAG_SUBTASK_STATUSES);

  for (const added of patch.add) {
    if (existingMap.has(added.id)) {
      return { ok: false, message: `Cannot add subtask "${added.id}": ID already exists in plan.` };
    }
  }

  for (const upd of patch.update) {
    const cur = existingMap.get(upd.id);
    if (!cur) {
      return { ok: false, message: `Cannot update unknown subtask "${upd.id}".` };
    }
    if (!mutableSet.has(cur.status)) {
      return {
        ok: false,
        message: `Cannot update subtask "${upd.id}" while in status "${cur.status}".`,
      };
    }
  }

  const cancelledIds = new Set<string>(
    existing.filter((n) => n.status === 'cancelled').map((n) => n.id),
  );
  for (const cancelId of patch.cancel) {
    const cur = existingMap.get(cancelId);
    if (!cur) {
      return { ok: false, message: `Cannot cancel unknown subtask "${cancelId}".` };
    }
    if (!cancellableSet.has(cur.status)) {
      return {
        ok: false,
        message: `Cannot cancel subtask "${cancelId}" while in status "${cur.status}".`,
      };
    }
    cancelledIds.add(cancelId);
  }

  const updateMap = new Map(patch.update.map((u) => [u.id, u]));
  const activeNodes: DagNodeInput[] = [];

  for (const cur of existing) {
    if (cancelledIds.has(cur.id)) {
      continue;
    }
    const upd = updateMap.get(cur.id);
    activeNodes.push({
      id: cur.id,
      dependsOn: upd?.dependsOn ?? cur.dependsOn,
    });
  }
  for (const added of patch.add) {
    activeNodes.push({ id: added.id, dependsOn: added.dependsOn });
  }

  for (const node of activeNodes) {
    for (const depId of node.dependsOn) {
      if (cancelledIds.has(depId)) {
        return {
          ok: false,
          message: `Active subtask "${node.id}" cannot depend on cancelled subtask "${depId}".`,
        };
      }
    }
  }

  const dagCheck = validateSubtaskDag(activeNodes, { allowExternalDeps: false });
  if (!dagCheck.ok) {
    return { ok: false, message: dagCheck.message };
  }
  return { ok: true, topologicalOrder: dagCheck.topologicalOrder };
}

/**
 * Verifies precondition for `submit_final_delivery`:
 * all non-cancelled required subtasks must be `'merged'`, zero subtasks may still be active,
 * and at least one subtask must be `'merged'`.
 */
export function validateFinalDeliveryReadiness(
  subtasks: readonly { id: string; optional: boolean; status: SubtaskStatus }[],
):
  | { ok: true }
  | {
      ok: false;
      unmergedRequiredSubtaskIds: string[];
      activeSubtaskIds: string[];
      message: string;
    } {
  if (subtasks.length === 0) {
    return {
      ok: false,
      unmergedRequiredSubtaskIds: [],
      activeSubtaskIds: [],
      message: 'Cannot submit final delivery for an ExecutionPlan with zero subtasks.',
    };
  }
  const unmergedRequired = subtasks
    .filter((s) => !s.optional && s.status !== 'merged' && s.status !== 'cancelled')
    .map((s) => s.id);
  const active = subtasks
    .filter((s) => s.status === 'running' || s.status === 'awaiting_review')
    .map((s) => s.id);

  if (unmergedRequired.length > 0 || active.length > 0) {
    return {
      ok: false,
      unmergedRequiredSubtaskIds: unmergedRequired,
      activeSubtaskIds: active,
      message: `Cannot submit final delivery: unmerged required subtasks [${unmergedRequired.join(', ')}], active subtasks [${active.join(', ')}].`,
    };
  }
  const hasMerged = subtasks.some((s) => s.status === 'merged');
  if (!hasMerged) {
    return {
      ok: false,
      unmergedRequiredSubtaskIds: [],
      activeSubtaskIds: [],
      message: 'Cannot submit final delivery: at least one subtask must be merged.',
    };
  }
  return { ok: true };
}
