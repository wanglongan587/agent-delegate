import type { ExecutionPlan, Subtask } from '@agent-delegate/contracts';
import { normalizeAndValidateAllowPaths } from '../../domain/allow-paths/path-policy.js';
import { partitionChangedTestFiles } from '../../domain/verification/task-verification-policy.js';
import type { SubtasksRepositoryPort } from '../../ports/repositories.js';
import type { SessionOverlayPort } from '../../ports/workspace-vcs.js';
import type { WorktreeManagerPort } from '../../ports/worktree.js';

export async function resolveUpstreamReadonlyPaths(input: {
  plan: ExecutionPlan;
  subtask: Subtask;
  subtasksRepo: SubtasksRepositoryPort;
  worktreeManager: Pick<WorktreeManagerPort, 'getSubtaskDiff'>;
  repoPath: string | null;
}): Promise<string[]> {
  const { plan, subtask, subtasksRepo, worktreeManager, repoPath } = input;
  const byId = new Map(subtasksRepo.listByPlan(plan.id).map((st) => [st.id, st]));
  const seen = new Set<string>();
  const q = [...subtask.dependsOn];
  const out = new Set<string>(subtask.readonlyPaths ?? []);
  const ib = plan.integrationBranch ? { integrationBranch: plan.integrationBranch } : {};
  while (q.length > 0) {
    const up = byId.get(q.shift()!);
    if (!up || seen.has(up.id)) continue;
    seen.add(up.id);
    for (const p of up.dependsOn) if (!seen.has(p)) q.push(p);
    if (up.status !== 'merged') continue;
    let paths: readonly string[] = up.allowPaths;
    if (repoPath && up.baseCommit && up.subtaskBranch && up.subtaskWorktreePath) {
      try {
        const diff = await worktreeManager.getSubtaskDiff({
          repoPath,
          subtaskId: up.id,
          integrationWorktreePath: plan.integrationWorktreePath,
          subtaskWorktreePath: up.subtaskWorktreePath,
          subtaskBranch: up.subtaskBranch,
          baseCommit: up.baseCommit,
          mergedCommit: up.mergedCommit,
          statOnly: true,
          ...ib,
        });
        paths = diff.files.map((f) => f.path);
      } catch {
        paths = up.allowPaths;
      }
    }
    for (const t of partitionChangedTestFiles(paths).testFiles) out.add(t);
  }
  return normalizeAndValidateAllowPaths([...out]);
}

export async function verifySubtaskScopePaths(input: {
  isSubtaskWorktreeMode: boolean;
  effectiveCwd: string;
  baseCommit: string | null;
  plan: ExecutionPlan;
  subtask: Subtask;
  readonlyPaths: readonly string[];
  localBaseline: unknown;
  worktreeManager: Pick<WorktreeManagerPort, 'verifySubtaskAllowPaths'>;
  mounter: Pick<SessionOverlayPort, 'verifyAllowPaths'>;
}) {
  const { plan, subtask, readonlyPaths: rp, baseCommit: bc, effectiveCwd: cwd } = input;
  const ro = rp.length > 0 ? { readonlyPaths: rp } : {};
  if (input.isSubtaskWorktreeMode && bc !== null) {
    const ib = plan.integrationBranch ? { integrationBranch: plan.integrationBranch } : {};
    return input.worktreeManager.verifySubtaskAllowPaths({
      subtaskWorktreePath: cwd,
      baseCommit: bc,
      allowPaths: subtask.allowPaths,
      ...ro,
      ...ib,
      planId: plan.id,
      subtaskId: subtask.id,
    });
  }
  if (input.localBaseline !== null && (subtask.allowPaths.length > 0 || rp.length > 0)) {
    const r = await input.mounter.verifyAllowPaths(cwd, input.localBaseline, subtask.allowPaths, {
      readOnly: false,
      allowWholeWorkspace: subtask.allowPaths.length === 0,
      ...ro,
    });
    return { ...r, effectiveBaseCommit: bc };
  }
  return { ok: true, outOfScopePaths: [] as readonly string[], effectiveBaseCommit: bc };
}
