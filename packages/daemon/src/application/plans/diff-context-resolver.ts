import fs from 'node:fs';
import path from 'node:path';
import type {
  DiffFileEntry,
  GetWorkspaceDiffQuery,
  TurnFsSnapshot,
  Workspace,
} from '@agent-delegate/contracts';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import {
  getScopeLabel,
  selectLatestEffectiveTurnSnapshot,
} from './diff-patch-helpers.js';
import type { DiffComputationContext, DiffRevertDeps } from './diff-revert-types.js';
import {
  gitTreeOidExists,
  isWorktreeIsolatedGitSnapshot,
  resolveDiffTargetPlan,
  resolveDirectWorktreeSnapshot,
  resolveEffectiveSubtaskBaseCommit,
  resolveGitHeadOrEmptyTree,
  resolveGitTreeOidFromRef,
} from './diff-scope-helpers.js';
import {
  parseTurnChangedFilesJson,
  parseTurnSnapshotMeta,
} from './snapshot-diff-helpers.js';

export async function resolveDiffContext(
  deps: DiffRevertDeps,
  workspace: Workspace,
  query: GetWorkspaceDiffQuery,
): Promise<DiffComputationContext> {
  const scopeLabel = getScopeLabel(query.scope, workspace.kind);
  const activePlan = resolveDiffTargetPlan(deps, workspace.id, query);
  const directWorktree = resolveDirectWorktreeSnapshot(deps, workspace, query.channelId);

  if (workspace.kind === 'virtual' || workspace.repoPath === null) {
    return {
      kind: 'empty',
      targetPath: null,
      activePlan,
      directWorktree,
      snapshotId: null,
      scopeLabel,
    };
  }

  if (query.snapshotId !== undefined) {
    if (deps.worktreeSnapshotsRepo === undefined) {
      throw new DaemonServiceError(
        404,
        'SNAPSHOT_NOT_FOUND',
        'WorktreeSnapshotsRepository is not configured.',
      );
    }
    const snap = deps.worktreeSnapshotsRepo.findById(query.snapshotId);
    if (snap === null || snap.workspaceId !== workspace.id) {
      throw new DaemonServiceError(
        404,
        'SNAPSHOT_NOT_FOUND',
        `WorktreeSnapshot "${query.snapshotId}" not found in workspace "${workspace.id}".`,
      );
    }
    const snapshotPlan =
      query.planId !== undefined
        ? activePlan
        : snap.planId !== null && deps.executionPlansRepo !== undefined
          ? (() => {
              const p = deps.executionPlansRepo.findById(snap.planId);
              return p !== null && p.workspaceId === workspace.id ? p : null;
            })()
          : null;
    const restoredCandidate = path.join(
      deps.statePaths.worktreesDir,
      'restored',
      workspace.id,
      snap.id,
    );
    const liveDir = fs.existsSync(snap.worktreePath)
      ? snap.worktreePath
      : fs.existsSync(restoredCandidate)
        ? restoredCandidate
        : null;
    if (liveDir !== null) {
      return {
        kind: 'git_tree',
        targetPath: fs.realpathSync.native(liveDir),
        beforeTreeOid: snap.baseCommit,
        activePlan: snapshotPlan,
        directWorktree,
        snapshotId: snap.id,
        scopeLabel,
      };
    }

    const refToInspect = snap.snapshotRef ?? snap.headCommit;
    if (refToInspect !== null) {
      const afterTreeOid = await resolveGitTreeOidFromRef(deps, workspace.repoPath, refToInspect);
      if (afterTreeOid !== null) {
        return {
          kind: 'git_ref_pair',
          targetPath: null,
          repoPath: workspace.repoPath,
          beforeTreeOid: snap.baseCommit,
          afterTreeOid,
          activePlan: snapshotPlan,
          directWorktree,
          snapshotId: snap.id,
          scopeLabel,
        };
      }
    }

    return {
      kind: 'empty',
      targetPath: null,
      activePlan: snapshotPlan,
      directWorktree,
      snapshotId: snap.id,
      scopeLabel,
    };
  }

  const activeTargetDir =
    directWorktree !== null && fs.existsSync(directWorktree.worktreePath)
      ? directWorktree.worktreePath
      : activePlan?.integrationWorktreePath !== null &&
          activePlan?.integrationWorktreePath !== undefined &&
          fs.existsSync(activePlan.integrationWorktreePath)
        ? activePlan.integrationWorktreePath
        : workspace.repoPath;

  if (query.runId !== undefined) {
    const targetRunId = query.runId;
    const matchesRun = (s: TurnFsSnapshot): boolean => {
      if (s.runId === targetRunId) {
        return true;
      }
      const meta = parseTurnSnapshotMeta(s);
      return meta?.driverRunId === targetRunId;
    };
    let matched = deps.turnSnapshotsRepo
      .listByWorkspace(workspace.id, {
        ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
      })
      .filter((s) => s.rolledBackAt === null && matchesRun(s));
    if (matched.length === 0 && query.channelId !== undefined) {
      matched = deps.turnSnapshotsRepo
        .listByWorkspace(workspace.id)
        .filter((s) => s.rolledBackAt === null && matchesRun(s));
    }

    const runScopeLabel = workspace.kind === 'folder' ? '该回合修订' : 'Turn Snapshot';
    if (workspace.kind === 'folder') {
      const latestFolder = selectLatestEffectiveTurnSnapshot(
        matched.filter((s) => s.kind === 'folder_snapshot'),
      );
      if (latestFolder === undefined) {
        return {
          kind: 'empty',
          targetPath: workspace.repoPath,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel: runScopeLabel,
        };
      }
      const meta = parseTurnSnapshotMeta(latestFolder);
      const targetDir =
        meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath;
      if (meta?.phase === 'after') {
        const beforeSnap = meta.beforeSnapshotId
          ? deps.turnSnapshotsRepo.findById(meta.beforeSnapshotId)
          : null;
        return {
          kind: 'folder_snapshot',
          targetPath: targetDir,
          baselineSnapshot: beforeSnap ?? latestFolder,
          afterSnapshot: latestFolder,
          allowedPaths: parseTurnChangedFilesJson(latestFolder),
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel: runScopeLabel,
        };
      }
      return {
        kind: 'folder_snapshot',
        targetPath: targetDir,
        baselineSnapshot: latestFolder,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel: runScopeLabel,
      };
    }

    const latestGit = selectLatestEffectiveTurnSnapshot(
      matched.filter((s) => s.kind === 'git_tree' && s.treeOid !== null),
    );
    if (latestGit === undefined) {
      return {
        kind: 'empty',
        targetPath: activeTargetDir,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel: runScopeLabel,
      };
    }
    const meta = parseTurnSnapshotMeta(latestGit);
    const liveTargetDir =
      meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : null;
    const repoDir = liveTargetDir ?? workspace.repoPath;
    const beforeOid = meta?.beforeTreeOid ?? latestGit.treeOid!;
    if (meta?.phase === 'after' && meta.afterTreeOid) {
      const [beforeExists, afterExists] = await Promise.all([
        gitTreeOidExists(deps, repoDir, beforeOid),
        gitTreeOidExists(deps, repoDir, meta.afterTreeOid),
      ]);
      if (!beforeExists || !afterExists) {
        return {
          kind: 'empty',
          targetPath: liveTargetDir,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel: runScopeLabel,
        };
      }
      const recordedPaths = parseTurnChangedFilesJson(latestGit);
      const isIsolated = isWorktreeIsolatedGitSnapshot(deps, workspace, latestGit, meta);
      const allowedPaths =
        isIsolated && recordedPaths.length === 0 ? null : recordedPaths;
      return {
        kind: 'git_ref_pair',
        targetPath: liveTargetDir,
        repoPath: repoDir,
        beforeTreeOid: beforeOid,
        afterTreeOid: meta.afterTreeOid,
        allowedPaths,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel: runScopeLabel,
      };
    }
    if (liveTargetDir !== null && (await gitTreeOidExists(deps, liveTargetDir, beforeOid))) {
      return {
        kind: 'git_tree',
        targetPath: liveTargetDir,
        beforeTreeOid: beforeOid,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel: runScopeLabel,
      };
    }
    return {
      kind: 'empty',
      targetPath: liveTargetDir,
      activePlan,
      directWorktree,
      snapshotId: null,
      scopeLabel: runScopeLabel,
    };
  }

  if (query.scope === 'last_turn') {
    const snaps = deps.turnSnapshotsRepo
      .listByWorkspace(workspace.id, {
        ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
      })
      .filter((s) => s.rolledBackAt === null);

    if (workspace.kind === 'folder') {
      const latestFolder = selectLatestEffectiveTurnSnapshot(
        snaps.filter((s) => s.kind === 'folder_snapshot'),
      );
      if (latestFolder === undefined) {
        return {
          kind: 'empty',
          targetPath: workspace.repoPath,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      const meta = parseTurnSnapshotMeta(latestFolder);
      const targetDir =
        meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath;
      if (meta?.phase === 'after') {
        const beforeSnap = meta.beforeSnapshotId
          ? deps.turnSnapshotsRepo.findById(meta.beforeSnapshotId)
          : null;
        return {
          kind: 'folder_snapshot',
          targetPath: targetDir,
          baselineSnapshot: beforeSnap ?? latestFolder,
          afterSnapshot: latestFolder,
          allowedPaths: parseTurnChangedFilesJson(latestFolder),
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      return {
        kind: 'folder_snapshot',
        targetPath: targetDir,
        baselineSnapshot: latestFolder,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    const latestGit = selectLatestEffectiveTurnSnapshot(
      snaps.filter((s) => s.kind === 'git_tree' && s.treeOid !== null),
    );
    if (latestGit !== undefined) {
      const meta = parseTurnSnapshotMeta(latestGit);
      const targetDir =
        meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : activeTargetDir;
      const isIsolatedWorktree = isWorktreeIsolatedGitSnapshot(deps, workspace, latestGit, meta);
      if (!isIsolatedWorktree && meta?.phase === 'after' && meta.afterTreeOid) {
        return {
          kind: 'git_ref_pair',
          targetPath: targetDir,
          repoPath: targetDir,
          beforeTreeOid: meta.beforeTreeOid ?? latestGit.treeOid!,
          afterTreeOid: meta.afterTreeOid,
          allowedPaths: parseTurnChangedFilesJson(latestGit),
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      return {
        kind: 'git_tree',
        targetPath: targetDir,
        beforeTreeOid: meta?.beforeTreeOid ?? latestGit.treeOid!,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    const beforeTreeOid = await resolveGitHeadOrEmptyTree(deps, activeTargetDir);
    return {
      kind: 'git_tree',
      targetPath: activeTargetDir,
      beforeTreeOid,
      activePlan,
      directWorktree,
      snapshotId: null,
      scopeLabel,
    };
  }

  if (query.scope.startsWith('role:')) {
    const roleCode = query.scope.slice('role:'.length);

    if (
      workspace.kind === 'git' &&
      activePlan !== null &&
      deps.subtasksRepo !== undefined &&
      deps.rosterAgentsRepo !== undefined
    ) {
      const subtasks = deps.subtasksRepo.listByPlan(activePlan.id);
      const matchingSubtask = [...subtasks].reverse().find((st) => {
        if (st.assigneeRosterId === null) {
          return false;
        }
        const agent = deps.rosterAgentsRepo!.findById(st.assigneeRosterId);
        return agent?.monogram === roleCode;
      });

      if (
        matchingSubtask !== undefined &&
        matchingSubtask.baseCommit !== null &&
        matchingSubtask.subtaskWorktreePath !== null
      ) {
        if (fs.existsSync(matchingSubtask.subtaskWorktreePath)) {
          const effectiveBase = await resolveEffectiveSubtaskBaseCommit(
            deps,
            matchingSubtask.subtaskWorktreePath,
            matchingSubtask.baseCommit,
            activePlan,
          );
          return {
            kind: 'git_tree',
            targetPath: matchingSubtask.subtaskWorktreePath,
            beforeTreeOid: effectiveBase,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }

        const candidateRefs = [
          ...(matchingSubtask.mergedCommit !== null ? [matchingSubtask.mergedCommit] : []),
          `refs/delegate/plans/${activePlan.id}/subtasks/${matchingSubtask.id}`,
          ...(matchingSubtask.subtaskBranch !== null
            ? [`refs/heads/${matchingSubtask.subtaskBranch}`]
            : []),
        ];
        const toRef = await deps.worktreeManager.resolvePlanRefOrHead(
          workspace.repoPath,
          null,
          candidateRefs,
        );
        if (toRef !== null) {
          let fromRef = matchingSubtask.baseCommit;
          if (matchingSubtask.mergedCommit !== null) {
            const p1 = await deps.worktreeManager.runGit(workspace.repoPath, [
              'rev-parse',
              '--verify',
              '--quiet',
              `${matchingSubtask.mergedCommit}^1`,
            ]);
            if (p1.ok && p1.stdout.trim().length > 0) {
              fromRef = p1.stdout.trim();
            }
          }
          return {
            kind: 'git_ref_pair',
            targetPath: null,
            repoPath: workspace.repoPath,
            beforeTreeOid: fromRef,
            afterTreeOid: toRef,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
      }
    }

    const allSnaps = deps.turnSnapshotsRepo
      .listByWorkspace(workspace.id, {
        ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
      })
      .filter((s) => s.rolledBackAt === null && s.roleCode === roleCode);
    const fallbackSnaps =
      allSnaps.length > 0
        ? allSnaps
        : deps.turnSnapshotsRepo
            .listByWorkspace(workspace.id)
            .filter((s) => s.rolledBackAt === null && s.roleCode === roleCode);

    if (workspace.kind === 'folder') {
      const folderSnap = selectLatestEffectiveTurnSnapshot(
        fallbackSnaps.filter((s) => s.kind === 'folder_snapshot'),
      );
      if (folderSnap === undefined) {
        return {
          kind: 'empty',
          targetPath: workspace.repoPath,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      const meta = parseTurnSnapshotMeta(folderSnap);
      const targetDir =
        meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath;
      if (meta?.phase === 'after') {
        const beforeSnap = meta.beforeSnapshotId
          ? deps.turnSnapshotsRepo.findById(meta.beforeSnapshotId)
          : null;
        return {
          kind: 'folder_snapshot',
          targetPath: targetDir,
          baselineSnapshot: beforeSnap ?? folderSnap,
          afterSnapshot: folderSnap,
          allowedPaths: parseTurnChangedFilesJson(folderSnap),
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      return {
        kind: 'folder_snapshot',
        targetPath: targetDir,
        baselineSnapshot: folderSnap,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    const gitSnap = selectLatestEffectiveTurnSnapshot(
      fallbackSnaps.filter((s) => s.kind === 'git_tree' && s.treeOid !== null),
    );
    if (gitSnap === undefined) {
      return {
        kind: 'empty',
        targetPath: activeTargetDir,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }
    const meta = parseTurnSnapshotMeta(gitSnap);
    const targetDir =
      meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : activeTargetDir;
    const isIsolatedWorktree = isWorktreeIsolatedGitSnapshot(deps, workspace, gitSnap, meta);
    if (!isIsolatedWorktree && meta?.phase === 'after' && meta.afterTreeOid) {
      return {
        kind: 'git_ref_pair',
        targetPath: targetDir,
        repoPath: targetDir,
        beforeTreeOid: meta.beforeTreeOid ?? gitSnap.treeOid!,
        afterTreeOid: meta.afterTreeOid,
        allowedPaths: parseTurnChangedFilesJson(gitSnap),
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }
    return {
      kind: 'git_tree',
      targetPath: targetDir,
      beforeTreeOid: meta?.beforeTreeOid ?? gitSnap.treeOid!,
      activePlan,
      directWorktree,
      snapshotId: null,
      scopeLabel,
    };
  }

  if (query.scope === 'all_plan') {
    if (workspace.kind === 'folder') {
      const snapsDesc = deps.turnSnapshotsRepo
        .listByWorkspace(workspace.id)
        .filter((s) => s.kind === 'folder_snapshot' && s.rolledBackAt === null);
      const latestConfirmedIdx = snapsDesc.findIndex(
        (s) => parseTurnSnapshotMeta(s)?.confirmedBaseline === true,
      );
      const candidatesAfterConfirm =
        latestConfirmedIdx >= 0 ? snapsDesc.slice(0, latestConfirmedIdx) : snapsDesc;
      const unconfirmed = candidatesAfterConfirm.filter((s) => {
        const m = parseTurnSnapshotMeta(s);
        return !m?.confirmedBaseline && !m?.isInitialBaseline;
      });
      const earliestUnconfirmed =
        unconfirmed.length > 0 ? unconfirmed[unconfirmed.length - 1]! : undefined;
      if (earliestUnconfirmed === undefined) {
        return {
          kind: 'empty',
          targetPath: workspace.repoPath,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      const meta = parseTurnSnapshotMeta(earliestUnconfirmed);
      return {
        kind: 'folder_snapshot',
        targetPath:
          meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath,
        baselineSnapshot: earliestUnconfirmed,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    if (activePlan !== null && activePlan.baseRef !== null) {
      const beforeRef = activePlan.dirtySnapshotCommit ?? activePlan.baseRef;
      if (
        activePlan.integrationWorktreePath !== null &&
        fs.existsSync(activePlan.integrationWorktreePath)
      ) {
        return {
          kind: 'git_tree',
          targetPath: activePlan.integrationWorktreePath,
          beforeTreeOid: beforeRef,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      const intHead = await deps.worktreeManager.resolvePlanRefOrHead(workspace.repoPath, null, [
        `refs/delegate/plans/${activePlan.id}/integration`,
        ...(activePlan.integrationBranch ? [`refs/heads/${activePlan.integrationBranch}`] : []),
      ]);
      if (intHead !== null) {
        return {
          kind: 'git_ref_pair',
          targetPath: null,
          repoPath: workspace.repoPath,
          beforeTreeOid: beforeRef,
          afterTreeOid: intHead,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
    }

    if (directWorktree !== null && fs.existsSync(directWorktree.worktreePath)) {
      return {
        kind: 'git_tree',
        targetPath: directWorktree.worktreePath,
        beforeTreeOid: directWorktree.baseCommit,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    const gitSnapsDesc = deps.turnSnapshotsRepo
      .listByWorkspace(workspace.id)
      .filter((s) => s.kind === 'git_tree' && s.rolledBackAt === null && s.treeOid !== null);
    const latestConfirmedIdx = gitSnapsDesc.findIndex(
      (s) => parseTurnSnapshotMeta(s)?.confirmedBaseline === true,
    );
    const postConfirm =
      latestConfirmedIdx >= 0 ? gitSnapsDesc.slice(0, latestConfirmedIdx) : gitSnapsDesc;
    const earliest = postConfirm.length > 0 ? postConfirm[postConfirm.length - 1] : undefined;
    const beforeTreeOid =
      earliest?.treeOid ?? (await resolveGitHeadOrEmptyTree(deps, activeTargetDir));

    return {
      kind: 'git_tree',
      targetPath: activeTargetDir,
      beforeTreeOid,
      activePlan,
      directWorktree,
      snapshotId: null,
      scopeLabel,
    };
  }

  if (workspace.kind === 'folder') {
    const snapsDesc = deps.turnSnapshotsRepo
      .listByWorkspace(workspace.id)
      .filter((s) => s.kind === 'folder_snapshot' && s.rolledBackAt === null);
    const confirmedOrInitial = snapsDesc.find((s) => {
      const m = parseTurnSnapshotMeta(s);
      return m?.confirmedBaseline === true || m?.isInitialBaseline === true;
    });
    if (confirmedOrInitial === undefined) {
      return {
        kind: 'empty',
        targetPath: workspace.repoPath,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }
    const meta = parseTurnSnapshotMeta(confirmedOrInitial);
    return {
      kind: 'folder_snapshot',
      targetPath:
        meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath,
      baselineSnapshot: confirmedOrInitial,
      activePlan,
      directWorktree,
      snapshotId: null,
      scopeLabel,
    };
  }

  const headOid = await resolveGitHeadOrEmptyTree(deps, activeTargetDir);
  return {
    kind: 'git_tree',
    targetPath: activeTargetDir,
    beforeTreeOid: headOid,
    activePlan,
    directWorktree,
    snapshotId: null,
    scopeLabel,
  };
}

export async function computeRawScopedDiff(
  deps: DiffRevertDeps,
  workspace: Workspace,
  query: GetWorkspaceDiffQuery,
): Promise<{
  readonly context: DiffComputationContext;
  readonly files: DiffFileEntry[];
  readonly truncated: boolean;
}> {
  const context = await resolveDiffContext(deps, workspace, query);
  if (context.kind === 'empty') {
    return { context, files: [], truncated: false };
  }
  if (context.kind === 'git_tree') {
    const res = await deps.turnSnapshotService.computeGitDiff({
      targetDir: context.targetPath,
      beforeTreeOid: context.beforeTreeOid,
      statOnly: query.statOnly,
    });
    return { context, files: res.files, truncated: res.truncated };
  }
  if (context.kind === 'git_ref_pair') {
    const res = await deps.turnSnapshotService.computeGitDiff({
      targetDir: context.repoPath,
      beforeTreeOid: context.beforeTreeOid,
      afterTreeOid: context.afterTreeOid,
      ...(context.allowedPaths !== undefined ? { allowedPaths: context.allowedPaths } : {}),
      liveDiskDir: context.targetPath,
      statOnly: query.statOnly,
    });
    return { context, files: res.files, truncated: res.truncated };
  }
  const res = deps.folderSnapshotService.computeFolderDiff({
    baselineSnapshot: context.baselineSnapshot,
    ...(context.afterSnapshot !== undefined ? { afterSnapshot: context.afterSnapshot } : {}),
    ...(context.allowedPaths !== undefined ? { allowedPaths: context.allowedPaths } : {}),
    targetDir: context.targetPath,
    statOnly: query.statOnly,
  });
  return { context, files: res.files, truncated: res.truncated };
}
