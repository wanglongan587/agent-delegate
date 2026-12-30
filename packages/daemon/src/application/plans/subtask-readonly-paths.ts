import type { ExecutionPlan, Subtask } from '@agent-delegate/contracts';
import { normalizeAndValidateAllowPaths } from '../../domain/allow-paths/path-policy.js';
import { partitionChangedTestFiles } from '../../domain/verification/task-verification-policy.js';
import type { SubtasksRepositoryPort } from '../../ports/repositories.js';
import type { SessionOverlayPort } from '../../ports/workspace-vcs.js';
import type { WorktreeManagerPort } from '../../ports/worktree.js';

export async function resolveUpstreamReadonlyPaths(input: {
  readonly plan: ExecutionPlan;
  readonly subtask: Subtask;
  readonly subtasksRepo: SubtasksRepositoryPort;
  readonly worktreeManager: Pick<WorktreeManagerPort, 'getSubtaskDiff'>;
  readonly repoPath: string | null;
}): Promise<string[]> {
  const allSubtasks = input.subtasksRepo.listByPlan(input.plan.id);
  const byId = new Map(allSubtasks.map((st) => [st.id, st]));
  const visited = new Set<string>();
  const queue = [...input.subtask.dependsOn];
  const collected = new Set<string>(input.subtask.readonlyPaths ?? []);

  while (queue.length > 0) {
    const depId = queue.shift()!;
    if (visited.has(depId)) {
      continue;
    }
    visited.add(depId);
    const up = byId.get(depId);
    if (up === undefined) {
      continue;
    }
    for (const parentId of up.dependsOn) {
      if (!visited.has(parentId)) {
        queue.push(parentId);
      }
    }
    if (up.status !== 'merged') {
      continue;
    }

    let candidatePaths: readonly string[] = up.allowPaths;
    if (
      input.repoPath !== null &&
      up.baseCommit !== null &&
      up.subtaskBranch !== null &&
      up.subtaskWorktreePath !== null
    ) {
      try {
        const diff = await input.worktreeManager.getSubtaskDiff({
          repoPath: input.repoPath,
          subtaskId: up.id,
          integrationWorktreePath: input.plan.integrationWorktreePath,
          subtaskWorktreePath: up.subtaskWorktreePath,
          subtaskBranch: up.subtaskBranch,
          baseCommit: up.baseCommit,
          mergedCommit: up.mergedCommit,
          ...(input.plan.integrationBranch !== null
            ? { integrationBranch: input.plan.integrationBranch }
            : {}),
          statOnly: true,
        });
        candidatePaths = diff.files.map((f) => f.path);
      } catch {
        candidatePaths = up.allowPaths;
      }
    }
    for (const testPath of partitionChangedTestFiles(candidatePaths).testFiles) {
      collected.add(testPath);
    }
  }

  return normalizeAndValidateAllowPaths([...collected]);
}

export async function verifySubtaskScopePaths(input: {
  readonly isSubtaskWorktreeMode: boolean;
  readonly effectiveCwd: string;
  readonly baseCommit: string | null;
  readonly plan: ExecutionPlan;
  readonly subtask: Subtask;
  readonly readonlyPaths: readonly string[];
  readonly localBaseline: unknown;
  readonly worktreeManager: Pick<WorktreeManagerPort, 'verifySubtaskAllowPaths'>;
  readonly mounter: Pick<SessionOverlayPort, 'verifyAllowPaths'>;
}): Promise<{
  readonly ok: boolean;
  readonly outOfScopePaths: readonly string[];
  readonly effectiveBaseCommit: string | null;
}> {
  if (input.isSubtaskWorktreeMode && input.baseCommit !== null) {
    const res = await input.worktreeManager.verifySubtaskAllowPaths({
      subtaskWorktreePath: input.effectiveCwd,
      baseCommit: input.baseCommit,
      allowPaths: input.subtask.allowPaths,
      ...(input.readonlyPaths.length > 0 ? { readonlyPaths: input.readonlyPaths } : {}),
      ...(input.plan.integrationBranch !== null
        ? { integrationBranch: input.plan.integrationBranch }
        : {}),
      planId: input.plan.id,
      subtaskId: input.subtask.id,
    });
    return {
      ok: res.ok,
      outOfScopePaths: res.outOfScopePaths,
      effectiveBaseCommit: res.effectiveBaseCommit,
    };
  }
  if (
    input.localBaseline !== null &&
    (input.subtask.allowPaths.length > 0 || input.readonlyPaths.length > 0)
  ) {
    const res = await input.mounter.verifyAllowPaths(
      input.effectiveCwd,
      input.localBaseline,
      input.subtask.allowPaths,
      {
        readOnly: false,
        allowWholeWorkspace: input.subtask.allowPaths.length === 0,
        ...(input.readonlyPaths.length > 0 ? { readonlyPaths: input.readonlyPaths } : {}),
      },
    );
    return {
      ok: res.ok,
      outOfScopePaths: res.outOfScopePaths,
      effectiveBaseCommit: input.baseCommit,
    };
  }
  return { ok: true, outOfScopePaths: [], effectiveBaseCommit: input.baseCommit };
}
