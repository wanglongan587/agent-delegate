import { memoryFilesAdapter } from '../local-fs/memory-files.js';
import { nodeLocalFs } from '../local-fs/node-local-fs.js';
import { workspaceGitProbeAdapter } from './workspace-git-probe.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../sqlite/sqlite-store.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { WorkspaceService } from '../../application/workspaces/workspace-service.js';
import { DiffRevertService } from './diff-revert-service.js';
import { FolderSnapshotService } from './folder-snapshot-service.js';
import { TurnSnapshotService } from './turn-snapshot-service.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { runSilentGitInit } from './worktree-git-runner.js';
import { WorktreeManager } from './worktree-manager.js';
import { WorktreeSnapshotService } from './worktree-snapshot-service.js';

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createGitRepo(parentDir: string, name = 'repo'): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'core.autocrlf', 'false']);
  gitSync(repoDir, ['config', 'user.name', 'Tester']);
  gitSync(repoDir, ['config', 'user.email', 'tester@example.com']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const lines = Array.from({ length: 24 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
  fs.writeFileSync(path.join(repoDir, 'src', 'multi.ts'), lines.join('\r\n') + '\r\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'rename-me.ts'), 'export const r = 1;\n', 'utf8');
  gitSync(repoDir, ['add', '-A']);
  gitSync(repoDir, ['commit', '-m', 'init']);
  return repoDir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('DiffRevertService', () => {
  it('supports multi-hunk Revert/Undo preserving CRLF and sibling reverts, B1 reconstruction, __file__ precedence, binary & renamed revert/undo', async () => {
    const root = createTempDir('drs-git-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const repoDir = createGitRepo(root);
      const ws = store.repos.workspaces.create({
        id: 'ws_diff',
        name: 'Diff WS',
        repoPath: repoDir,
        defaultBranch: 'main',
      });
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });
      const folderSvc = new FolderSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
      });
      const diffSvc = new DiffRevertService({
        statePaths: paths,
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        rosterAgentsRepo: store.repos.rosterAgents,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        diffMarksRepo: store.repos.diffMarks,
        worktreeManager: wt,
        turnSnapshotService: turnSvc,
        folderSnapshotService: folderSvc,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });

      // Capture Turn 1 baseline
      await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        roleCode: 'BE',
        targetDir: repoDir,
      });

      // Edit two separated hunks in src/multi.ts (preserving CRLF) + rename file + binary file + untracked file
      const origText = fs.readFileSync(path.join(repoDir, 'src', 'multi.ts'), 'utf8');
      const lines = origText.replace(/\r\n/g, '\n').split('\n').slice(0, -1);
      const editedLines = [
        'export const addedTop = 0;',
        'export const line1 = 101;',
        ...lines.slice(1, 21),
        'export const line22 = 222;',
        ...lines.slice(22),
      ];
      fs.writeFileSync(
        path.join(repoDir, 'src', 'multi.ts'),
        editedLines.join('\r\n') + '\r\n',
        'utf8',
      );
      fs.renameSync(
        path.join(repoDir, 'src', 'rename-me.ts'),
        path.join(repoDir, 'src', 'renamed.ts'),
      );
      const rawBin = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
      fs.writeFileSync(path.join(repoDir, 'src', 'icon.bin'), rawBin);
      fs.writeFileSync(path.join(repoDir, 'src', 'brand-new.ts'), 'export const b = 1;\n', 'utf8');

      const scoped = await diffSvc.getScopedDiff(ws.id, { scope: 'last_turn' });
      assert.deepEqual(scoped.availableRoleCodes, ['BE']);
      assert.equal(scoped.canApply, true);
      assert.deepEqual(
        scoped.files.map((f) => f.filePath),
        ['src/brand-new.ts', 'src/icon.bin', 'src/multi.ts', 'src/renamed.ts'],
      );

      const multiEntry = scoped.files.find((f) => f.filePath === 'src/multi.ts')!;
      assert.equal(multiEntry.hunks.length, 2);
      const hunk1 = multiEntry.hunks[0]!;
      const hunk2 = multiEntry.hunks[1]!;

      // Binary hunk revert rejected with 400 BINARY_FILE_UNSUPPORTED
      await assert.rejects(
        () =>
          diffSvc.revertDiff(ws.id, {
            diffScope: 'last_turn',
            filePath: 'src/icon.bin',
            hunkKey: 'some_hunk',
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError && err.code === 'BINARY_FILE_UNSUPPORTED',
      );

      // Keep hunk2 (non-blocking), then revert hunk1
      const keptRes = await diffSvc.markDecision(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/multi.ts',
        hunkKey: hunk2.hunkKey,
        decision: 'kept',
      });
      assert.equal(keptRes.mark?.decision, 'kept');

      const rev1 = await diffSvc.revertDiff(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/multi.ts',
        hunkKey: hunk1.hunkKey,
      });
      // B1: hunk1 MUST still appear as reconstructed with decision === 'reverted', and hunk2 remains live & 'kept'!
      const multiAfterRev1 = rev1.diff.files.find((f) => f.filePath === 'src/multi.ts')!;
      assert.equal(multiAfterRev1.hunks.length, 2);
      assert.equal(
        multiAfterRev1.hunks.find((h) => h.hunkKey === hunk1.hunkKey)?.decision,
        'reverted',
      );
      assert.equal(multiAfterRev1.hunks.find((h) => h.hunkKey === hunk2.hunkKey)?.decision, 'kept');

      // Verify CRLF preserved on disk
      const diskAfterRev1 = fs.readFileSync(path.join(repoDir, 'src', 'multi.ts'), 'utf8');
      assert.ok(diskAfterRev1.includes('\r\n'));
      assert.ok(!diskAfterRev1.includes('addedTop'));
      assert.ok(diskAfterRev1.includes('line22 = 222'));

      // Revert hunk2 -> entire file now matches baseline on disk, yet B1 reconstruction keeps file & both reverted hunks visible!
      const rev2 = await diffSvc.revertDiff(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/multi.ts',
        hunkKey: hunk2.hunkKey,
      });
      assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'multi.ts'), 'utf8'), origText);
      const multiAfterRev2 = rev2.diff.files.find((f) => f.filePath === 'src/multi.ts')!;
      assert.equal(multiAfterRev2.hunks.length, 2);
      assert.ok(multiAfterRev2.hunks.every((h) => h.decision === 'reverted'));

      // B2: Undo hunk1 while leaving hunk2 reverted!
      const undo1 = await diffSvc.undoRevert(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/multi.ts',
        hunkKey: hunk1.hunkKey,
      });
      const diskAfterUndo1 = fs.readFileSync(path.join(repoDir, 'src', 'multi.ts'), 'utf8');
      assert.ok(diskAfterUndo1.includes('addedTop'));
      assert.ok(!diskAfterUndo1.includes('line22 = 222'), 'sibling hunk2 revert must stay intact');
      const multiAfterUndo1 = undo1.diff.files.find((f) => f.filePath === 'src/multi.ts')!;
      assert.equal(multiAfterUndo1.hunks.find((h) => h.hunkKey === hunk1.hunkKey)?.decision, null);
      assert.equal(
        multiAfterUndo1.hunks.find((h) => h.hunkKey === hunk2.hunkKey)?.decision,
        'reverted',
      );

      // File-level revert on src/multi.ts clears child hunk marks and enforces 409 FILE_ALREADY_REVERTED
      await diffSvc.revertDiff(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/multi.ts',
        hunkKey: '__file__',
      });
      assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'multi.ts'), 'utf8'), origText);
      await assert.rejects(
        () =>
          diffSvc.markDecision(ws.id, {
            diffScope: 'last_turn',
            filePath: 'src/multi.ts',
            hunkKey: hunk1.hunkKey,
            decision: 'kept',
          }),
        (err: unknown) => err instanceof DaemonServiceError && err.code === 'FILE_ALREADY_REVERTED',
      );

      // Renamed file revert & undo
      const revRename = await diffSvc.revertDiff(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/renamed.ts',
      });
      assert.deepEqual(revRename.revertedPaths, ['src/renamed.ts', 'src/rename-me.ts']);
      assert.equal(fs.existsSync(path.join(repoDir, 'src', 'renamed.ts')), false);
      assert.equal(fs.existsSync(path.join(repoDir, 'src', 'rename-me.ts')), true);
      const undoRename = await diffSvc.undoRevert(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/renamed.ts',
      });
      assert.deepEqual(undoRename.restoredPaths, ['src/renamed.ts', 'src/rename-me.ts']);
      assert.equal(fs.existsSync(path.join(repoDir, 'src', 'renamed.ts')), true);
      assert.equal(fs.existsSync(path.join(repoDir, 'src', 'rename-me.ts')), false);

      // Binary file-level revert & lossless base64 undo
      await diffSvc.revertDiff(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/icon.bin',
      });
      assert.equal(fs.existsSync(path.join(repoDir, 'src', 'icon.bin')), false);
      await diffSvc.undoRevert(ws.id, {
        diffScope: 'last_turn',
        filePath: 'src/icon.bin',
      });
      assert.equal(
        Buffer.compare(fs.readFileSync(path.join(repoDir, 'src', 'icon.bin')), rawBin),
        0,
      );

      // Path traversal / .git guard
      await assert.rejects(
        () =>
          diffSvc.revertDiff(ws.id, {
            diffScope: 'last_turn',
            filePath: '.git/HEAD',
          }),
        (err: unknown) => err instanceof DaemonServiceError && err.code === 'INVALID_PATH',
      );
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('separates folder working_tree vs all_plan, handles archive_folder, and supports WorkspaceService.silentGitInit guards & upgrade', async () => {
    const root = createTempDir('drs-folder-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const folderDir = path.join(root, 'docs-folder');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'draft.md'), '# V1\nline 2\nline 3\n', 'utf8');

      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });
      const folderSvc = new FolderSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
      });

      let activeRunFlag = false;
      const wsSvc = new WorkspaceService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        gitProbe: workspaceGitProbeAdapter,
        statePaths: paths,
        workspacesRepo: store.repos.workspaces,
        eventBus,
        silentGitInitRunner: runSilentGitInit,
        onFolderWorkspaceCreated: (workspace) => {
          folderSvc.captureFolderSnapshot({
            workspaceId: workspace.id,
            targetDir: workspace.repoPath!,
            isInitialBaseline: true,
            confirmedBaseline: true,
          });
        },
        onBeforeSilentGitInit: () => {
          if (activeRunFlag) {
            throw new DaemonServiceError(409, 'ACTIVE_RUN_IN_PROGRESS', 'Active run in progress.');
          }
        },
        onAfterSilentGitInit: (workspace) => {
          for (const snap of store.repos.turnSnapshots.listByWorkspace(workspace.id)) {
            if (snap.kind === 'folder_snapshot') {
              store.repos.turnSnapshots.delete(snap.id);
            }
          }
          for (const scope of ['last_turn', 'all_plan', 'working_tree'] as const) {
            store.repos.diffMarks.clearScope(workspace.id, scope);
          }
        },
      });

      const ws = wsSvc.createWorkspace({ path: folderDir });
      assert.equal(ws.kind, 'folder');

      const diffSvc = new DiffRevertService({
        statePaths: paths,
        workspacesRepo: store.repos.workspaces,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        diffMarksRepo: store.repos.diffMarks,
        worktreeManager: wt,
        turnSnapshotService: turnSvc,
        folderSnapshotService: folderSvc,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });

      // User manually creates a draft edit before any agent turn: shows in working_tree, NOT yet in all_plan!
      fs.writeFileSync(path.join(folderDir, 'user-note.md'), 'manual\n', 'utf8');
      const wtDiffBeforeTurn = await diffSvc.getScopedDiff(ws.id, { scope: 'working_tree' });
      assert.deepEqual(
        wtDiffBeforeTurn.files.map((f) => f.filePath),
        ['user-note.md'],
      );
      const allPlanBeforeTurn = await diffSvc.getScopedDiff(ws.id, { scope: 'all_plan' });
      assert.deepEqual(allPlanBeforeTurn.files, []);

      // Turn 1 runs and edits draft.md
      folderSvc.captureFolderSnapshot({
        workspaceId: ws.id,
        roleCode: 'ED',
        targetDir: folderDir,
      });
      fs.writeFileSync(path.join(folderDir, 'draft.md'), '# V1\nline 2 edited\nline 3\n', 'utf8');

      const allPlanAfterTurn = await diffSvc.getScopedDiff(ws.id, { scope: 'all_plan' });
      assert.deepEqual(
        allPlanAfterTurn.files.map((f) => f.filePath),
        ['draft.md'],
      );

      // Confirm all revisions via archive_folder
      const archived = await diffSvc.applyWorkspaceChanges(ws.id, { mode: 'archive_folder' });
      assert.equal(archived.applied, true);
      assert.equal(archived.diff.files.length, 0);
      assert.equal((await diffSvc.getScopedDiff(ws.id, { scope: 'all_plan' })).files.length, 0);

      // silentGitInit checks 409 ACTIVE_RUN_IN_PROGRESS
      activeRunFlag = true;
      await assert.rejects(
        () => wsSvc.silentGitInit(ws.id, {}),
        (err: unknown) =>
          err instanceof DaemonServiceError && err.code === 'ACTIVE_RUN_IN_PROGRESS',
      );
      activeRunFlag = false;

      // silentGitInit maps 503 GIT_NOT_INSTALLED when git binary unavailable
      const wsNoGit = new WorkspaceService({
        localFs: nodeLocalFs,
        memoryFiles: memoryFilesAdapter,
        gitProbe: workspaceGitProbeAdapter,
        statePaths: paths,
        workspacesRepo: store.repos.workspaces,
        eventBus,
        silentGitInitRunner: async () => {
          throw new WorktreeManagerError(503, 'GIT_NOT_INSTALLED', 'git missing');
        },
      });
      await assert.rejects(
        () => wsNoGit.silentGitInit(ws.id, {}),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 503 &&
          err.code === 'GIT_NOT_INSTALLED',
      );

      // Real silentGitInit upgrades folder -> git and clears stale folder snapshots
      const upgraded = await wsSvc.silentGitInit(ws.id, { defaultBranch: 'main' });
      assert.equal(upgraded.workspace.kind, 'git');
      assert.equal(upgraded.workspace.defaultBranch, 'main');
      assert.equal(
        store.repos.turnSnapshots.listByWorkspace(ws.id).filter((s) => s.kind === 'folder_snapshot')
          .length,
        0,
      );
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('inspects post-GC role:<CODE>, snapshotId restored worktrees, and applies direct channel & commit_local changes', async () => {
    const root = createTempDir('drs-plan-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const repoDir = createGitRepo(root);
      const ws = store.repos.workspaces.create({
        id: 'ws_plan_diff',
        name: 'Plan Diff WS',
        repoPath: repoDir,
        defaultBranch: 'main',
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_p',
        displayName: 'Planner',
        monogram: 'MP',
        adapterId: 'claude-code',
      });
      const feAgent = store.repos.rosterAgents.create({
        id: 'ag_fe',
        displayName: 'Frontend',
        monogram: 'FE',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_p',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Plan',
        plannerAgentId: planner.id,
      });

      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });
      const folderSvc = new FolderSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
      });
      const snapSvc = new WorktreeSnapshotService({
        statePaths: paths,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        worktreeManager: wt,
        workspacesRepo: store.repos.workspaces,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        channelsRepo: store.repos.channels,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });
      const diffSvc = new DiffRevertService({
        statePaths: paths,
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        rosterAgentsRepo: store.repos.rosterAgents,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        diffMarksRepo: store.repos.diffMarks,
        worktreeManager: wt,
        turnSnapshotService: turnSvc,
        folderSnapshotService: folderSvc,
        worktreeSnapshotService: snapSvc,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });

      const integ = await wt.createIntegrationWorktree({
        planId: 'plan_d1',
        repoPath: repoDir,
      });
      store.repos.executionPlans.create({
        id: 'plan_d1',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: planner.id,
        title: 'Diff Plan',
        summary: 'Test role post-GC',
        status: 'running',
        targetBranch: 'main',
        baseRef: integ.baseCommit,
        baselineMode: 'clean_head',
        integrationBranch: integ.integrationBranch,
        integrationWorktreePath: integ.integrationWorktreePath,
      });

      const subWt = await wt.createSubtaskWorktree({
        planId: 'plan_d1',
        subtaskId: 'st_fe',
        repoPath: repoDir,
        integrationWorktreePath: integ.integrationWorktreePath,
        integrationBranch: integ.integrationBranch,
      });
      fs.writeFileSync(
        path.join(subWt.subtaskWorktreePath, 'src', 'fe.ts'),
        'export const fe = 1;\n',
        'utf8',
      );
      const mergeRes = await wt.acceptAndMergeSubtask({
        planId: 'plan_d1',
        subtaskId: 'st_fe',
        repoPath: repoDir,
        integrationWorktreePath: integ.integrationWorktreePath,
        integrationBranch: integ.integrationBranch,
        subtaskWorktreePath: subWt.subtaskWorktreePath,
        subtaskBranch: subWt.subtaskBranch,
        baseCommit: subWt.baseCommit,
        allowPaths: ['src/fe.ts'],
        cleanupSubtaskWorktree: true,
      });
      assert.equal(mergeRes.outcome, 'merged');

      store.repos.subtasks.create({
        id: 'st_fe',
        planId: 'plan_d1',
        title: 'FE',
        prompt: 'FE',
        assigneeRosterId: feAgent.id,
        allowPaths: ['src/fe.ts'],
        status: 'merged',
        baseCommit: subWt.baseCommit,
        subtaskBranch: subWt.subtaskBranch,
        subtaskWorktreePath: subWt.subtaskWorktreePath,
        mergedCommit: mergeRes.mergedCommit,
      });

      // Post-GC role:FE diff must resolve cleanly from mergedCommit / refs/delegate/*
      const roleDiff = await diffSvc.getScopedDiff(ws.id, {
        scope: 'role:FE',
        planId: 'plan_d1',
      });
      assert.deepEqual(
        roleDiff.files.map((f) => f.filePath),
        ['src/fe.ts'],
      );

      // Snapshot archive + restore + snapshotId inspection
      const directCh = store.repos.channels.create({
        id: 'ch_dir_snap',
        workspaceId: ws.id,
        type: 'group',
        title: 'Direct',
      });
      const directWt = await wt.ensureDirectChannelWorktree({
        workspaceId: ws.id,
        channelId: directCh.id,
        repoPath: repoDir,
      });
      fs.writeFileSync(
        path.join(directWt.worktreePath, 'src', 'chat.ts'),
        'export const chat = 1;\n',
        'utf8',
      );
      const wts = snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: directCh.id,
        worktreePath: directWt.worktreePath,
        baseCommit: directWt.baseCommit,
      });
      const arch = await wt.archiveWorktreeToSnapshotRef({
        repoPath: repoDir,
        worktreePath: directWt.worktreePath,
        snapshotId: wts.id,
        baseCommit: wts.baseCommit,
      });
      store.repos.worktreeSnapshots.update(wts.id, {
        state: 'pruned',
        headCommit: arch.headCommit,
        snapshotRef: arch.snapshotRef,
      });

      const restored = await snapSvc.restoreWorktreeSnapshot(ws.id, wts.id);
      const snapDiff = await diffSvc.getScopedDiff(ws.id, {
        scope: 'working_tree',
        snapshotId: wts.id,
      });
      assert.equal(snapDiff.snapshotId, wts.id);
      assert.equal(snapDiff.targetPath, fs.realpathSync.native(restored.worktreePath));
      assert.deepEqual(
        snapDiff.files.map((f) => f.filePath),
        ['src/chat.ts'],
      );

      // Clean up active plan so direct/local apply can be tested cleanly
      store.repos.executionPlans.update('plan_d1', { status: 'cancelled' });
      await wt.cleanupPlanWorktrees({ planId: 'plan_d1', repoPath: repoDir });

      // Apply commit_local on main repo
      fs.writeFileSync(path.join(repoDir, 'src', 'local.ts'), 'export const l = 1;\n', 'utf8');
      const appliedLocal = await diffSvc.applyWorkspaceChanges(ws.id, {
        mode: 'commit_local',
        commitMessage: 'feat: local commit',
      });
      assert.equal(appliedLocal.applied, true);
      assert.ok(
        typeof appliedLocal.mergedCommit === 'string' && appliedLocal.mergedCommit.length >= 40,
      );
      assert.equal(appliedLocal.diff.files.length, 0);
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('BUG-M3-01 regression: historical merged Tier-2 plan never suppresses activePlanId/canApply on subsequent direct-channel worktrees or local edits', async () => {
    const root = createTempDir('drs-bug-m3-01-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const repoDir = createGitRepo(root);
      const headSha = gitSync(repoDir, ['rev-parse', 'HEAD']).trim();
      const ws = store.repos.workspaces.create({
        id: 'ws_bug_m3_01',
        name: 'BUG-M3-01 WS',
        repoPath: repoDir,
        defaultBranch: 'main',
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_old_p',
        displayName: 'Planner',
        monogram: 'MP',
        adapterId: 'claude-code',
      });
      const oldCh = store.repos.channels.create({
        id: 'ch_old',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Old Plan Room',
        plannerAgentId: planner.id,
      });

      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });
      const folderSvc = new FolderSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
      });
      const snapSvc = new WorktreeSnapshotService({
        statePaths: paths,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        worktreeManager: wt,
        workspacesRepo: store.repos.workspaces,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        channelsRepo: store.repos.channels,
        rosterAgentsRepo: store.repos.rosterAgents,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });
      const diffSvc = new DiffRevertService({
        statePaths: paths,
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        rosterAgentsRepo: store.repos.rosterAgents,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        diffMarksRepo: store.repos.diffMarks,
        worktreeManager: wt,
        turnSnapshotService: turnSvc,
        folderSnapshotService: folderSvc,
        worktreeSnapshotService: snapSvc,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });

      // Historical merged Tier-2 plan on ch_old
      const oldPlan = store.repos.executionPlans.create({
        id: 'plan_old',
        workspaceId: ws.id,
        plannerChannelId: oldCh.id,
        plannerAgentId: planner.id,
        title: 'Historical Merged Plan',
        summary: 'Merged',
        status: 'merged',
        targetBranch: 'main',
        baseRef: headSha,
        baselineMode: 'clean_head',
        integrationBranch: 'integration/plan_old',
      });
      store.repos.channels.update(oldCh.id, { activePlanId: oldPlan.id });

      // New Tier-1 direct channel with its own direct_<ch> worktree and uncommitted edit
      const directCh = store.repos.channels.create({
        id: 'ch_direct',
        workspaceId: ws.id,
        type: 'group',
        title: 'Direct Room',
      });
      const directWt = await wt.ensureDirectChannelWorktree({
        workspaceId: ws.id,
        channelId: directCh.id,
        repoPath: repoDir,
      });
      snapSvc.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: directCh.id,
        worktreePath: directWt.worktreePath,
        baseCommit: directWt.baseCommit,
      });
      await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        channelId: directCh.id,
        targetDir: directWt.worktreePath,
      });
      fs.writeFileSync(path.join(directWt.worktreePath, 'direct.txt'), 'hello direct\n', 'utf8');

      // Query scoped diff for ch_direct -> must NOT inherit plan_old ('merged')
      const directDiff = await diffSvc.getScopedDiff(ws.id, {
        scope: 'all_plan',
        channelId: directCh.id,
      });
      assert.equal(directDiff.files.length, 1);
      assert.equal(directDiff.files[0]!.filePath, 'direct.txt');
      assert.equal(directDiff.activePlanId, null);
      assert.equal(directDiff.planStatus, null);
      assert.equal(directDiff.canApply, true);

      // commit_local on direct worktree succeeds and embedded diff remains un-poisoned
      const committedDirect = await diffSvc.applyWorkspaceChanges(ws.id, {
        channelId: directCh.id,
        mode: 'commit_local',
        commitMessage: 'chore: commit direct changes',
      });
      assert.equal(committedDirect.applied, true);
      assert.equal(committedDirect.diff.activePlanId, null);
      assert.equal(committedDirect.diff.planStatus, null);
      assert.equal(committedDirect.diff.canApply, false);

      // Merge direct worktree to main with cleanupWorktrees: true so main repo is active target
      const mergedDirect = await diffSvc.applyWorkspaceChanges(ws.id, {
        channelId: directCh.id,
        mode: 'merge_commit',
        commitMessage: 'feat: merge direct changes',
        cleanupWorktrees: true,
      });
      assert.equal(mergedDirect.applied, true);
      assert.equal(mergedDirect.diff.activePlanId, null);
      assert.equal(mergedDirect.diff.planStatus, null);

      // Post-merge local edits without channelId (and on ch_old itself) also yield canApply: true
      fs.writeFileSync(path.join(repoDir, 'post-merge.txt'), 'local edit\n', 'utf8');
      const localWorkingDiff = await diffSvc.getScopedDiff(ws.id, { scope: 'working_tree' });
      assert.equal(
        localWorkingDiff.files.some((f) => f.filePath === 'post-merge.txt'),
        true,
      );
      assert.equal(localWorkingDiff.activePlanId, null);
      assert.equal(localWorkingDiff.planStatus, null);
      assert.equal(localWorkingDiff.canApply, true);

      const oldChannelLocalDiff = await diffSvc.getScopedDiff(ws.id, {
        scope: 'all_plan',
        channelId: oldCh.id,
      });
      assert.equal(oldChannelLocalDiff.activePlanId, null);
      assert.equal(oldChannelLocalDiff.planStatus, null);
      assert.equal(oldChannelLocalDiff.canApply, true);

      // Explicit planId inspection of plan_old still resolves plan_old and enforces canApply: false
      const explicitOldPlanDiff = await diffSvc.getScopedDiff(ws.id, {
        scope: 'all_plan',
        planId: oldPlan.id,
      });
      assert.equal(explicitOldPlanDiff.activePlanId, oldPlan.id);
      assert.equal(explicitOldPlanDiff.planStatus, 'merged');
      assert.equal(explicitOldPlanDiff.canApply, false);
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('AD-14: enforces expectedSha 409 REVERT_CONFLICT on whole-file and hunk revert without touching disk, and populates diskSha256', async () => {
    const root = createTempDir('drs-ad14-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const repoDir = createGitRepo(root);
      const ws = store.repos.workspaces.create({
        id: 'ws_ad14',
        name: 'AD14 WS',
        repoPath: repoDir,
        defaultBranch: 'main',
      });
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });
      const folderSvc = new FolderSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
      });
      const diffSvc = new DiffRevertService({
        statePaths: paths,
        workspacesRepo: store.repos.workspaces,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        diffMarksRepo: store.repos.diffMarks,
        worktreeManager: wt,
        turnSnapshotService: turnSvc,
        folderSnapshotService: folderSvc,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });

      const multiPath = path.join(repoDir, 'src', 'multi.ts');
      const origText = fs.readFileSync(multiPath, 'utf8');
      const lines = origText.replace(/\r\n/g, '\n').split('\n').slice(0, -1);
      lines[1] = 'export const line2 = 2222;';
      fs.writeFileSync(multiPath, lines.join('\r\n') + '\r\n', 'utf8');

      const scoped1 = await diffSvc.getScopedDiff(ws.id, { scope: 'working_tree' });
      const entry1 = scoped1.files.find((f) => f.filePath === 'src/multi.ts')!;
      assert.ok(typeof entry1.diskSha256 === 'string' && entry1.diskSha256.length === 64);
      const capturedSha = entry1.diskSha256!;
      const capturedHunkKey = entry1.hunks[0]!.hunkKey;

      // External edit modifies disk after UI captured diff (and changes hunk content so hunkKey drifts!)
      const externalLines = [...lines];
      externalLines[1] = 'export const line2 = EXTERNAL_EDIT;';
      const externalContent = externalLines.join('\r\n') + '\r\n';
      fs.writeFileSync(multiPath, externalContent, 'utf8');

      // 1. Stale expectedSha on hunk revert MUST return 409 REVERT_CONFLICT (NOT 404 HUNK_NOT_FOUND!)
      await assert.rejects(
        () =>
          diffSvc.revertDiff(ws.id, {
            diffScope: 'working_tree',
            filePath: 'src/multi.ts',
            hunkKey: capturedHunkKey,
            expectedSha: capturedSha,
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'REVERT_CONFLICT',
      );
      assert.equal(fs.readFileSync(multiPath, 'utf8'), externalContent);

      // 2. Stale expectedSha on whole-file revert MUST return 409 REVERT_CONFLICT and leave disk untouched
      await assert.rejects(
        () =>
          diffSvc.revertDiff(ws.id, {
            diffScope: 'working_tree',
            filePath: 'src/multi.ts',
            expectedSha: capturedSha,
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'REVERT_CONFLICT',
      );
      assert.equal(fs.readFileSync(multiPath, 'utf8'), externalContent);

      // 3. Matching expectedSha with missing hunkKey returns 404 HUNK_NOT_FOUND
      const refreshed = await diffSvc.getScopedDiff(ws.id, { scope: 'working_tree' });
      const freshSha = refreshed.files.find((f) => f.filePath === 'src/multi.ts')!.diskSha256!;
      await assert.rejects(
        () =>
          diffSvc.revertDiff(ws.id, {
            diffScope: 'working_tree',
            filePath: 'src/multi.ts',
            hunkKey: 'nonexistent_hunk',
            expectedSha: freshSha,
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 404 &&
          err.code === 'HUNK_NOT_FOUND',
      );

      // 4. Matching expectedSha on whole-file revert succeeds
      await diffSvc.revertDiff(ws.id, {
        diffScope: 'working_tree',
        filePath: 'src/multi.ts',
        expectedSha: freshSha,
      });
      assert.equal(fs.readFileSync(multiPath, 'utf8'), origText);
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('AD-03 & AD-05: supports folder EOL/EOF hunk+file revert/undo and isolates local git & folder last_turn/role:CODE from other channels and unrelated.txt', async () => {
    const root = createTempDir('drs-ad03-ad05-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const wt = new WorktreeManager({ statePaths: paths });
      const turnSvc = new TurnSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeManager: wt,
      });
      const folderSvc = new FolderSnapshotService({
        statePaths: paths,
        turnSnapshotsRepo: store.repos.turnSnapshots,
      });
      const diffSvc = new DiffRevertService({
        statePaths: paths,
        workspacesRepo: store.repos.workspaces,
        turnSnapshotsRepo: store.repos.turnSnapshots,
        worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
        diffMarksRepo: store.repos.diffMarks,
        worktreeManager: wt,
        turnSnapshotService: turnSvc,
        folderSnapshotService: folderSvc,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });

      // Part A: Folder workspace AD-03 (EOL & trailing-newline hunk revert/undo) + AD-05 (F07 isolation)
      const folderDir = path.join(root, 'office');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'eol.dat'), 'one\ntwo\n', 'utf8');
      fs.writeFileSync(path.join(folderDir, 'tail.dat'), 'one\ntwo\n', 'utf8');

      const wsFolder = store.repos.workspaces.create({
        id: 'ws_office',
        name: 'Office',
        kind: 'folder',
        repoPath: folderDir,
      });
      const chFA = store.repos.channels.create({
        id: 'ch_fa',
        workspaceId: wsFolder.id,
        type: 'group',
        title: 'FA',
      });
      const chFB = store.repos.channels.create({
        id: 'ch_fb',
        workspaceId: wsFolder.id,
        type: 'group',
        title: 'FB',
      });

      folderSvc.captureFolderSnapshot({
        workspaceId: wsFolder.id,
        isInitialBaseline: true,
        confirmedBaseline: true,
        targetDir: folderDir,
      });

      // Turn 1 in chFA (role AA) modifies eol.dat (EOL) and tail.dat (trailing newline)
      folderSvc.captureFolderSnapshot({
        workspaceId: wsFolder.id,
        channelId: chFA.id,
        roleCode: 'AA',
        driverRunId: 'r_f1',
        targetDir: folderDir,
      });
      fs.writeFileSync(path.join(folderDir, 'eol.dat'), 'one\r\ntwo\r\n', 'utf8');
      fs.writeFileSync(path.join(folderDir, 'tail.dat'), 'one\ntwo', 'utf8');
      folderSvc.captureFolderPostTurnSnapshot({
        workspaceId: wsFolder.id,
        channelId: chFA.id,
        roleCode: 'AA',
        driverRunId: 'r_f1',
        targetDir: folderDir,
        changedFiles: ['eol.dat', 'tail.dat'],
      });

      // Turn 2 in chFB (role BB) creates b.txt
      folderSvc.captureFolderSnapshot({
        workspaceId: wsFolder.id,
        channelId: chFB.id,
        roleCode: 'BB',
        driverRunId: 'r_f2',
        targetDir: folderDir,
      });
      fs.writeFileSync(path.join(folderDir, 'b.txt'), 'from B\n', 'utf8');
      folderSvc.captureFolderPostTurnSnapshot({
        workspaceId: wsFolder.id,
        channelId: chFB.id,
        roleCode: 'BB',
        driverRunId: 'r_f2',
        targetDir: folderDir,
        changedFiles: ['b.txt'],
      });

      // Manual edit creates unrelated.txt
      fs.writeFileSync(path.join(folderDir, 'unrelated.txt'), 'manual\n', 'utf8');

      const faLast = await diffSvc.getScopedDiff(wsFolder.id, {
        scope: 'last_turn',
        channelId: chFA.id,
      });
      assert.deepEqual(
        faLast.files.map((f) => f.filePath),
        ['eol.dat', 'tail.dat'],
      );
      const fbLast = await diffSvc.getScopedDiff(wsFolder.id, {
        scope: 'last_turn',
        channelId: chFB.id,
      });
      assert.deepEqual(
        fbLast.files.map((f) => f.filePath),
        ['b.txt'],
      );
      const aaRole = await diffSvc.getScopedDiff(wsFolder.id, {
        scope: 'role:AA',
        channelId: chFB.id,
      });
      assert.deepEqual(
        aaRole.files.map((f) => f.filePath),
        ['eol.dat', 'tail.dat'],
      );
      const wtAll = await diffSvc.getScopedDiff(wsFolder.id, { scope: 'working_tree' });
      assert.deepEqual(
        wtAll.files.map((f) => f.filePath),
        ['b.txt', 'eol.dat', 'tail.dat', 'unrelated.txt'],
      );

      // Hunk-level revert & undo on EOL-only file (eol.dat)
      const eolEntry = faLast.files.find((f) => f.filePath === 'eol.dat')!;
      await diffSvc.revertDiff(wsFolder.id, {
        diffScope: 'last_turn',
        channelId: chFA.id,
        filePath: 'eol.dat',
        hunkKey: eolEntry.hunks[0]!.hunkKey,
        expectedSha: eolEntry.diskSha256!,
      });
      assert.equal(fs.readFileSync(path.join(folderDir, 'eol.dat'), 'utf8'), 'one\ntwo\n');
      await diffSvc.undoRevert(wsFolder.id, {
        diffScope: 'last_turn',
        channelId: chFA.id,
        filePath: 'eol.dat',
        hunkKey: eolEntry.hunks[0]!.hunkKey,
      });
      assert.equal(fs.readFileSync(path.join(folderDir, 'eol.dat'), 'utf8'), 'one\r\ntwo\r\n');

      // Part B: Local Git AD-05 (F02 isolation)
      const repoDir = createGitRepo(root, 'local-git');
      const wsGit = store.repos.workspaces.create({
        id: 'ws_git_local',
        name: 'Local Git',
        repoPath: repoDir,
        defaultBranch: 'main',
      });
      const chGA = store.repos.channels.create({
        id: 'ch_ga',
        workspaceId: wsGit.id,
        type: 'group',
        title: 'GA',
      });
      const chGB = store.repos.channels.create({
        id: 'ch_gb',
        workspaceId: wsGit.id,
        type: 'group',
        title: 'GB',
      });

      await turnSvc.captureGitSnapshot({
        workspaceId: wsGit.id,
        channelId: chGA.id,
        roleCode: 'AA',
        driverRunId: 'rg_1',
        targetDir: repoDir,
      });
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'turn A\n', 'utf8');
      await turnSvc.captureGitPostTurnSnapshot({
        workspaceId: wsGit.id,
        channelId: chGA.id,
        roleCode: 'AA',
        driverRunId: 'rg_1',
        targetDir: repoDir,
        changedFiles: ['a.txt'],
      });

      await turnSvc.captureGitSnapshot({
        workspaceId: wsGit.id,
        channelId: chGB.id,
        roleCode: 'BB',
        driverRunId: 'rg_2',
        targetDir: repoDir,
      });
      fs.writeFileSync(path.join(repoDir, 'b.txt'), 'turn B\n', 'utf8');
      await turnSvc.captureGitPostTurnSnapshot({
        workspaceId: wsGit.id,
        channelId: chGB.id,
        roleCode: 'BB',
        driverRunId: 'rg_2',
        targetDir: repoDir,
        changedFiles: ['b.txt'],
      });

      fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'manual\n', 'utf8');

      const gaLast = await diffSvc.getScopedDiff(wsGit.id, {
        scope: 'last_turn',
        channelId: chGA.id,
      });
      assert.deepEqual(
        gaLast.files.map((f) => f.filePath),
        ['a.txt'],
      );
      const gaRoleAA = await diffSvc.getScopedDiff(wsGit.id, {
        scope: 'role:AA',
        channelId: chGA.id,
      });
      assert.deepEqual(
        gaRoleAA.files.map((f) => f.filePath),
        ['a.txt'],
      );
      const gbLast = await diffSvc.getScopedDiff(wsGit.id, {
        scope: 'last_turn',
        channelId: chGB.id,
      });
      assert.deepEqual(
        gbLast.files.map((f) => f.filePath),
        ['b.txt'],
      );
      const gbRoleAA = await diffSvc.getScopedDiff(wsGit.id, {
        scope: 'role:AA',
        channelId: chGB.id,
      });
      assert.deepEqual(
        gbRoleAA.files.map((f) => f.filePath),
        ['a.txt'],
      );
      const gitWtAll = await diffSvc.getScopedDiff(wsGit.id, { scope: 'working_tree' });
      assert.deepEqual(
        gitWtAll.files.map((f) => f.filePath),
        ['a.txt', 'b.txt', 'unrelated.txt'],
      );

      // Revert a.txt from local git last_turn works cleanly!
      await diffSvc.revertDiff(wsGit.id, {
        diffScope: 'last_turn',
        channelId: chGA.id,
        filePath: 'a.txt',
        expectedSha: gaLast.files[0]!.diskSha256!,
      });
      assert.equal(fs.existsSync(path.join(repoDir, 'a.txt')), false);
      assert.equal(fs.existsSync(path.join(repoDir, 'b.txt')), true);
      assert.equal(fs.existsSync(path.join(repoDir, 'unrelated.txt')), true);

      // Part C: Isolated worktree channel last_turn includes post-turn edits in its dedicated worktree (w2-09 parity)
      const wtRepoDir = createGitRepo(root, 'wt-git-w209');
      const wsWt = store.repos.workspaces.create({
        id: 'ws_git_wt_w209',
        name: 'WT Git',
        repoPath: wtRepoDir,
        defaultBranch: 'main',
      });
      const chWt = store.repos.channels.create({
        id: 'ch_wt_be',
        workspaceId: wsWt.id,
        type: 'group',
        title: 'BE WT',
      });
      const directWt = await wt.ensureDirectChannelWorktree({
        workspaceId: wsWt.id,
        channelId: chWt.id,
        repoPath: wtRepoDir,
      });
      store.repos.worktreeSnapshots.create({
        id: 'wts_be_w209',
        workspaceId: wsWt.id,
        channelId: chWt.id,
        worktreePath: directWt.worktreePath,
        baseCommit: directWt.baseCommit,
        state: 'active',
      });
      await turnSvc.captureGitSnapshot({
        workspaceId: wsWt.id,
        channelId: chWt.id,
        roleCode: 'BE',
        driverRunId: 'rg_wt_1',
        worktreeSnapshotId: 'wts_be_w209',
        targetDir: directWt.worktreePath,
      });
      fs.writeFileSync(
        path.join(directWt.worktreePath, 'src', 'be.ts'),
        'export const be = 1;\n',
        'utf8',
      );
      await turnSvc.captureGitPostTurnSnapshot({
        workspaceId: wsWt.id,
        channelId: chWt.id,
        roleCode: 'BE',
        driverRunId: 'rg_wt_1',
        worktreeSnapshotId: 'wts_be_w209',
        targetDir: directWt.worktreePath,
        changedFiles: ['src/be.ts'],
      });
      // Manual edit inside the dedicated worktree after turn completion
      fs.writeFileSync(
        path.join(directWt.worktreePath, 'src', 'multi-wt.txt'),
        'wt edit\n',
        'utf8',
      );

      const wtLast = await diffSvc.getScopedDiff(wsWt.id, {
        scope: 'last_turn',
        channelId: chWt.id,
      });
      assert.deepEqual(
        wtLast.files.map((f) => f.filePath),
        ['src/be.ts', 'src/multi-wt.txt'],
      );
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('supports read-only runId turn-snapshot diff after edits are committed and ignores unrelated marks', async () => {
    const root = createTempDir('ad-diff-runid-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const wt = new WorktreeManager({ statePaths: paths });
    const turnSvc = new TurnSnapshotService({
      statePaths: paths,
      turnSnapshotsRepo: store.repos.turnSnapshots,
      worktreeManager: wt,
    });
    const folderSvc = new FolderSnapshotService({
      statePaths: paths,
      turnSnapshotsRepo: store.repos.turnSnapshots,
    });
    const diffSvc = new DiffRevertService({
      statePaths: paths,
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      turnSnapshotsRepo: store.repos.turnSnapshots,
      diffMarksRepo: store.repos.diffMarks,
      worktreeManager: wt,
      turnSnapshotService: turnSvc,
      folderSnapshotService: folderSvc,
      eventBus,
      isStoreOpen: () => store.isOpen,
    });

    try {
      const repoDir = createGitRepo(root, 'committed-turn-repo');
      fs.mkdirSync(path.join(repoDir, 'scripts', 'bot'), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'scripts', 'bot', 'handle.ts'),
        'export const v = 1;\n',
        'utf8',
      );
      gitSync(repoDir, ['add', '-A']);
      gitSync(repoDir, ['commit', '-m', 'add handle']);

      const ws = store.repos.workspaces.create({
        id: 'ws_runid',
        name: 'Committed Turn WS',
        repoPath: repoDir,
        defaultBranch: 'main',
      });
      const ch = store.repos.channels.create({
        id: 'ch_runid_room',
        workspaceId: ws.id,
        type: 'group',
        title: 'Review Room',
      });

      // Uncommitted unrelated file remains in working tree throughout both turns
      fs.writeFileSync(path.join(repoDir, 'cleanup.ts'), 'export const leftover = true;\n', 'utf8');

      // Turn 1 modifies scripts/bot/handle.ts and commits it before finishing
      await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        channelId: ch.id,
        roleCode: 'BE',
        driverRunId: 'run_commit_1',
        targetDir: repoDir,
      });
      fs.writeFileSync(
        path.join(repoDir, 'scripts', 'bot', 'handle.ts'),
        'export const v = 2;\n',
        'utf8',
      );
      gitSync(repoDir, ['add', 'scripts/bot/handle.ts']);
      gitSync(repoDir, ['commit', '-m', 'bump handle to 2']);
      await turnSvc.captureGitPostTurnSnapshot({
        workspaceId: ws.id,
        channelId: ch.id,
        roleCode: 'BE',
        driverRunId: 'run_commit_1',
        targetDir: repoDir,
        changedFiles: ['scripts/bot/handle.ts'],
      });

      // Record an unrelated last_turn diff mark that must NOT leak into runId snapshots
      store.repos.diffMarks.upsert({
        id: 'mark_unrelated',
        workspaceId: ws.id,
        diffScope: 'last_turn',
        filePath: 'scripts/bot/handle.ts',
        hunkKey: '__file__',
        decision: 'reverted',
        undoPayloadJson: null,
        updatedAt: new Date().toISOString(),
      });

      // Turn 2 modifies a completely different file
      await turnSvc.captureGitSnapshot({
        workspaceId: ws.id,
        channelId: ch.id,
        roleCode: 'FE',
        driverRunId: 'run_commit_2',
        targetDir: repoDir,
      });
      fs.writeFileSync(path.join(repoDir, 'other.ts'), 'export const other = 1;\n', 'utf8');
      await turnSvc.captureGitPostTurnSnapshot({
        workspaceId: ws.id,
        channelId: ch.id,
        roleCode: 'FE',
        driverRunId: 'run_commit_2',
        targetDir: repoDir,
        changedFiles: ['other.ts'],
      });

      // working_tree no longer contains scripts/bot/handle.ts
      const wtDiff = await diffSvc.getScopedDiff(ws.id, {
        scope: 'working_tree',
        channelId: ch.id,
      });
      assert.deepEqual(
        wtDiff.files.map((f) => f.filePath),
        ['cleanup.ts', 'other.ts'],
      );

      // Historical run_commit_1 snapshot still returns scripts/bot/handle.ts (+1 -1), read-only, clean marks
      const run1Diff = await diffSvc.getScopedDiff(ws.id, {
        scope: 'last_turn',
        channelId: ch.id,
        runId: 'run_commit_1',
      });
      assert.equal(run1Diff.canApply, false);
      assert.deepEqual(
        run1Diff.files.map((f) => f.filePath),
        ['scripts/bot/handle.ts'],
      );
      const entry = run1Diff.files[0]!;
      assert.equal(entry.additions, 1);
      assert.equal(entry.deletions, 1);
      assert.equal(entry.fileDecision, null);
      assert.ok(entry.hunks.length >= 1);
      assert.ok(
        entry.hunks[0]!.lines.some((l) => l.kind === 'remove' && l.content.includes('v = 1')),
      );
      assert.ok(entry.hunks[0]!.lines.some((l) => l.kind === 'add' && l.content.includes('v = 2')));

      // Unknown runId returns empty files without throwing or leaking another turn's diff
      const unknownDiff = await diffSvc.getScopedDiff(ws.id, {
        scope: 'last_turn',
        channelId: ch.id,
        runId: 'run_missing_999',
      });
      assert.equal(unknownDiff.canApply, false);
      assert.deepEqual(unknownDiff.files, []);
    } finally {
      await eventBus.close();
      store.close();
    }
  });
});
