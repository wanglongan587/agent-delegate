import fs from 'node:fs';
import path from 'node:path';
import {
  EntityIdSchema,
  type ExecutionPlan,
  type TurnFsSnapshot,
  type Workspace,
  type WorktreeSnapshot,
} from '@agent-delegate/contracts';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import type { DiffRevertDeps } from './diff-revert-types.js';
import type { parseTurnSnapshotMeta } from './snapshot-diff-helpers.js';
import { EMPTY_GIT_TREE_OID } from './worktree-types.js';

export function requireDiffWorkspace(deps: DiffRevertDeps, workspaceId: string): Workspace {
  const parsed = EntityIdSchema.safeParse(workspaceId);
  if (!parsed.success) {
    throw new DaemonServiceError(
      400,
      'INVALID_ID',
      `Invalid workspace id "${String(workspaceId)}".`,
    );
  }
  const ws = deps.workspacesRepo.findById(parsed.data);
  if (ws === null) {
    throw new DaemonServiceError(
      404,
      'WORKSPACE_NOT_FOUND',
      `Workspace "${parsed.data}" not found.`,
    );
  }
  return ws;
}

export function resolveDiffTargetPlan(
  deps: DiffRevertDeps,
  workspaceId: string,
  query: { readonly planId?: string; readonly channelId?: string },
): ExecutionPlan | null {
  if (deps.executionPlansRepo === undefined) {
    return null;
  }
  if (query.planId !== undefined) {
    const plan = deps.executionPlansRepo.findById(query.planId);
    if (plan !== null && plan.workspaceId === workspaceId) {
      return plan;
    }
    return null;
  }
  if (query.channelId !== undefined) {
    if (deps.channelsRepo !== undefined) {
      const ch = deps.channelsRepo.findById(query.channelId);
      if (ch !== null && ch.type === 'planner' && ch.activePlanId !== null) {
        const active = deps.executionPlansRepo.findById(ch.activePlanId);
        if (
          active !== null &&
          active.workspaceId === workspaceId &&
          active.plannerChannelId === query.channelId &&
          isPlanNonTerminalActiveStatus(active.status)
        ) {
          return active;
        }
      }
    }
    const channelPlans = deps.executionPlansRepo
      .listByChannel(query.channelId)
      .filter((p) => p.workspaceId === workspaceId);
    const activeChannelPlan = [...channelPlans]
      .reverse()
      .find((p) => isPlanNonTerminalActiveStatus(p.status));
    return activeChannelPlan ?? null;
  }
  const all = deps.executionPlansRepo.listByWorkspace(workspaceId);
  const active = [...all].reverse().find((p) => isPlanNonTerminalActiveStatus(p.status));
  return active ?? null;
}

export function resolveDirectWorktreeSnapshot(
  deps: DiffRevertDeps,
  workspace: Workspace,
  channelId?: string,
): WorktreeSnapshot | null {
  if (deps.worktreeSnapshotsRepo === undefined) {
    return null;
  }
  const active = deps.worktreeSnapshotsRepo.listByWorkspace(workspace.id, { state: 'active' });
  if (channelId !== undefined) {
    const match = active.find(
      (s) => s.channelId === channelId && s.planId === null && fs.existsSync(s.worktreePath),
    );
    return match ?? null;
  }
  const anyDirect = active.find(
    (s) => s.channelId !== null && s.planId === null && fs.existsSync(s.worktreePath),
  );
  return anyDirect ?? null;
}

export function isWorktreeIsolatedGitSnapshot(
  deps: DiffRevertDeps,
  workspace: Workspace,
  snap: TurnFsSnapshot,
  meta: ReturnType<typeof parseTurnSnapshotMeta>,
): boolean {
  if (meta?.worktreeSnapshotId !== null && meta?.worktreeSnapshotId !== undefined) {
    return true;
  }
  if (meta?.planId !== null && meta?.planId !== undefined) {
    return true;
  }
  if (
    snap.channelId !== null &&
    resolveDirectWorktreeSnapshot(deps, workspace, snap.channelId) !== null
  ) {
    return true;
  }
  if (meta !== null && workspace.repoPath !== null) {
    const canonical = (p: string): string => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return path.resolve(p);
      }
    };
    if (canonical(meta.targetDir) !== canonical(workspace.repoPath)) {
      return true;
    }
  }
  return false;
}

export async function resolveGitHeadOrEmptyTree(
  deps: DiffRevertDeps,
  targetDir: string,
): Promise<string> {
  const res = await deps.worktreeManager.runGit(targetDir, [
    'rev-parse',
    '--verify',
    '--quiet',
    'HEAD^{commit}',
  ]);
  if (res.ok && res.stdout.trim().length > 0) {
    return res.stdout.trim();
  }
  return EMPTY_GIT_TREE_OID;
}

export async function resolveGitTreeOidFromRef(
  deps: DiffRevertDeps,
  repoDir: string,
  refOrCommit: string,
): Promise<string | null> {
  const res = await deps.worktreeManager.runGit(repoDir, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    `${refOrCommit}^{tree}`,
  ]);
  if (res.ok && res.stdout.trim().length > 0) {
    return res.stdout.trim();
  }
  return null;
}

export async function gitTreeOidExists(
  deps: DiffRevertDeps,
  repoDir: string,
  oid: string,
): Promise<boolean> {
  if (oid === EMPTY_GIT_TREE_OID) {
    return true;
  }
  return (await resolveGitTreeOidFromRef(deps, repoDir, oid)) !== null;
}

export async function resolveEffectiveSubtaskBaseCommit(
  deps: DiffRevertDeps,
  worktreeDir: string,
  baseCommit: string,
  plan: ExecutionPlan,
): Promise<string> {
  const intTip = await deps.worktreeManager.resolvePlanRefOrHead(
    worktreeDir,
    plan.integrationWorktreePath,
    [
      `refs/delegate/plans/${plan.id}/integration`,
      ...(plan.integrationBranch ? [`refs/heads/${plan.integrationBranch}`] : []),
    ],
  );
  if (intTip === null) {
    return baseCommit;
  }
  const headRes = await deps.worktreeManager.runGit(worktreeDir, [
    'rev-parse',
    '--verify',
    '--quiet',
    'HEAD',
  ]);
  if (!headRes.ok || headRes.stdout.trim().length === 0) {
    return baseCommit;
  }
  const headSha = headRes.stdout.trim();
  const mergeBaseRes = await deps.worktreeManager.runGit(worktreeDir, [
    'merge-base',
    intTip,
    headSha,
  ]);
  if (!mergeBaseRes.ok || mergeBaseRes.stdout.trim().length === 0) {
    return baseCommit;
  }
  const mergeBase = mergeBaseRes.stdout.trim();
  if (mergeBase === baseCommit || mergeBase === headSha) {
    return baseCommit;
  }
  const ancestorRes = await deps.worktreeManager.runGit(worktreeDir, [
    'merge-base',
    '--is-ancestor',
    baseCommit,
    mergeBase,
  ]);
  return ancestorRes.ok ? mergeBase : baseCommit;
}

export function collectAvailableRoleCodes(
  deps: DiffRevertDeps,
  workspaceId: string,
  activePlan: ExecutionPlan | null,
): string[] {
  const codes = new Set<string>();
  if (
    activePlan !== null &&
    deps.subtasksRepo !== undefined &&
    deps.rosterAgentsRepo !== undefined
  ) {
    for (const st of deps.subtasksRepo.listByPlan(activePlan.id)) {
      if (st.assigneeRosterId !== null) {
        const agent = deps.rosterAgentsRepo.findById(st.assigneeRosterId);
        if (agent?.monogram) {
          codes.add(agent.monogram);
        }
      }
    }
  }
  for (const snap of deps.turnSnapshotsRepo.listByWorkspace(workspaceId)) {
    if (snap.rolledBackAt === null && snap.roleCode !== null && snap.roleCode.trim().length > 0) {
      codes.add(snap.roleCode.trim());
    }
  }
  return [...codes].sort();
}
