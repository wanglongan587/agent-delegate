import { nodeLocalFs } from '../local-fs/node-local-fs.js';
import { defaultVerifyCommandRunner } from './verify-command-runner.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  parsePlanDiffToScopedDiff,
} from '@agent-delegate/contracts';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../sqlite/sqlite-store.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../drivers/core/types.js';
import { createCanonicalEvent } from '../drivers/core/event-stream.js';
import { SessionOverlay } from './session-overlay.js';
import { DriverRunService } from '../../application/runs/index.js';
import { ChannelQueueService } from '../../application/workspaces/channel-queue-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { MAX_AUTO_VERIFY_FAILURES } from '../../domain/plan/dag-reducer.js';
import { DagOrchestrator } from '../../application/plans/dag-orchestrator.js';
import { DiffRevertService } from './diff-revert-service.js';
import { FolderSnapshotService } from './folder-snapshot-service.js';
import { PlanService } from '../../application/plans/plan-service.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { TurnSnapshotService } from './turn-snapshot-service.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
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
  const repoPath = path.join(parentDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  gitSync(repoPath, ['init', '-b', 'main']);
  gitSync(repoPath, ['config', 'core.autocrlf', 'false']);
  gitSync(repoPath, ['config', 'user.name', 'Challenger']);
  gitSync(repoPath, ['config', 'user.email', 'challenger@example.com']);
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  const lines = Array.from({ length: 20 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
  fs.writeFileSync(path.join(repoPath, 'src', 'app.ts'), `${lines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(repoPath, 'src', 'del-me.ts'), 'export const d = 1;\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

describe('M2 Challenger Regressions (AD-14, AD-02, AD-19, AD-03, AD-05, AD-28)', () => {
  it('AD-14: enforces expectedSha 409 REVERT_CONFLICT on MISSING deleted files, externally deleted new files, drifted hunkKey, and supports undo after conflict', async () => {
    const root = createTempDir('m2-ad14-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const repoDir = createGitRepo(root);
      const ws = store.repos.workspaces.create({
        id: 'ws_m2_ad14',
        name: 'AD14 Edge',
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
        diffMarksRepo: store.repos.diffMarks,
        worktreeManager: wt,
        turnSnapshotService: turnSvc,
        folderSnapshotService: folderSvc,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });

      fs.writeFileSync(path.join(repoDir, 'src', 'added.ts'), 'export const added = 1;\n', 'utf8');
      fs.rmSync(path.join(repoDir, 'src', 'del-me.ts'));
      const appLines = fs
        .readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8')
        .split('\n')
        .slice(0, -1);
      appLines[0] = 'export const v1 = 100;';
      fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), `${appLines.join('\n')}\n`, 'utf8');

      const diff1 = await diffSvc.getScopedDiff(ws.id, { scope: 'working_tree' });
      const addedEntry = diff1.files.find((f) => f.filePath === 'src/added.ts')!;
      const delEntry = diff1.files.find((f) => f.filePath === 'src/del-me.ts')!;
      const appEntry = diff1.files.find((f) => f.filePath === 'src/app.ts')!;

      assert.equal(delEntry.diskSha256, 'MISSING');
      assert.ok(typeof addedEntry.diskSha256 === 'string' && addedEntry.diskSha256.length === 64);

      // 1. Deleted file recreated externally -> expectedSha: 'MISSING' triggers 409 REVERT_CONFLICT
      fs.writeFileSync(path.join(repoDir, 'src', 'del-me.ts'), 'external recreation\n', 'utf8');
      await assert.rejects(
        () =>
          diffSvc.revertDiff(ws.id, {
            diffScope: 'working_tree',
            filePath: 'src/del-me.ts',
            expectedSha: 'MISSING',
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'REVERT_CONFLICT',
      );
      assert.equal(
        fs.readFileSync(path.join(repoDir, 'src', 'del-me.ts'), 'utf8'),
        'external recreation\n',
      );
      fs.rmSync(path.join(repoDir, 'src', 'del-me.ts'));
      await diffSvc.revertDiff(ws.id, {
        diffScope: 'working_tree',
        filePath: 'src/del-me.ts',
        expectedSha: 'MISSING',
      });
      assert.equal(
        fs.readFileSync(path.join(repoDir, 'src', 'del-me.ts'), 'utf8'),
        'export const d = 1;\n',
      );

      // 2. Newly added file deleted externally -> stale expectedSha triggers 409 REVERT_CONFLICT
      fs.rmSync(path.join(repoDir, 'src', 'added.ts'));
      await assert.rejects(
        () =>
          diffSvc.revertDiff(ws.id, {
            diffScope: 'working_tree',
            filePath: 'src/added.ts',
            expectedSha: addedEntry.diskSha256!,
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'REVERT_CONFLICT',
      );

      // 3. Stale expectedSha + drifted/missing hunkKey triggers 409 REVERT_CONFLICT (not 404 HUNK_NOT_FOUND)
      appLines[0] = 'export const v1 = 999;';
      fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), `${appLines.join('\n')}\n`, 'utf8');
      await assert.rejects(
        () =>
          diffSvc.revertDiff(ws.id, {
            diffScope: 'working_tree',
            filePath: 'src/app.ts',
            hunkKey: 'drifted_or_missing_hunk',
            expectedSha: appEntry.diskSha256!,
          }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'REVERT_CONFLICT',
      );

      // 4. Refresh -> revert with current SHA -> undo restores post-conflict content
      const refreshed = await diffSvc.getScopedDiff(ws.id, { scope: 'working_tree' });
      const freshApp = refreshed.files.find((f) => f.filePath === 'src/app.ts')!;
      await diffSvc.revertDiff(ws.id, {
        diffScope: 'working_tree',
        filePath: 'src/app.ts',
        hunkKey: freshApp.hunks[0]!.hunkKey,
        expectedSha: freshApp.diskSha256!,
      });
      assert.ok(
        fs
          .readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8')
          .includes('export const v1 = 1;'),
      );
      await diffSvc.undoRevert(ws.id, {
        diffScope: 'working_tree',
        filePath: 'src/app.ts',
        hunkKey: freshApp.hunks[0]!.hunkKey,
      });
      assert.ok(
        fs
          .readFileSync(path.join(repoDir, 'src', 'app.ts'), 'utf8')
          .includes('export const v1 = 999;'),
      );
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('AD-02: reconciles dispatching rows (with/without agent reply & pre-persistence FIFO) and preserves rows when pauseForShutdown races with dispatch abort', async () => {
    const root = createTempDir('m2-ad02-');
    const store = new SqliteStore({ dbPath: path.join(root, 'state.sqlite') });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_q', name: 'Q' });
      const ag = store.repos.rosterAgents.create({ id: 'ag_q', displayName: 'Q', adapterId: 'pi' });
      const ch = store.repos.channels.create({
        id: 'ch_q',
        workspaceId: ws.id,
        type: 'group',
        title: 'Q',
      });

      // 1. Persisted user message WITH agent reply -> consumed without interrupted notice
      const u1 = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'M1',
        metadata: {},
        createdAt: '2026-12-06T00:00:01.000Z',
      });
      store.repos.messages.create({
        channelId: ch.id,
        senderType: 'agent',
        senderAgentId: ag.id,
        content: 'R1',
        metadata: {},
        createdAt: '2026-12-06T00:00:02.000Z',
      });
      store.repos.channelQueue.enqueue({
        queueItemId: 'q_with_reply',
        workspaceId: ws.id,
        channelId: ch.id,
        content: 'M1',
        createdAt: '2026-12-06T00:00:00.000Z',
      });
      store.repos.channelQueue.markDispatching('q_with_reply', {
        afterMessageId: u1.id - 1,
        dispatchStartedAt: '2026-12-06T00:00:00.500Z',
      });

      store.repos.channelQueue.recordDispatchedMessage('q_with_reply', u1.id);

      // 2. Persisted user message WITHOUT agent reply -> consumed + emits system interrupted notice
      const u2 = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'M2',
        metadata: {},
        createdAt: '2026-12-06T00:00:03.000Z',
      });
      store.repos.channelQueue.enqueue({
        queueItemId: 'q_no_reply',
        workspaceId: ws.id,
        channelId: ch.id,
        content: 'M2',
        createdAt: '2026-12-06T00:00:02.100Z',
      });
      store.repos.channelQueue.markDispatching('q_no_reply', {
        afterMessageId: u2.id - 1,
        dispatchStartedAt: '2026-12-06T00:00:02.500Z',
      });

      store.repos.channelQueue.recordDispatchedMessage('q_no_reply', u2.id);

      // 3. Interrupted pre-persistence + queued item behind it -> requeued preserving original seq ahead of M4
      store.repos.channelQueue.enqueue({
        queueItemId: 'q_pre_persist',
        workspaceId: ws.id,
        channelId: ch.id,
        content: 'M3',
        createdAt: '2026-12-06T00:00:04.000Z',
      });
      store.repos.channelQueue.markDispatching('q_pre_persist', {
        afterMessageId: u2.id,
        dispatchStartedAt: '2026-12-06T00:00:04.500Z',
      });
      // Same text arriving out of band is not a delivery receipt for q_pre_persist.
      store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        content: 'M3',
        createdAt: '2026-12-06T00:00:04.700Z',
      });
      store.repos.channelQueue.enqueue({
        queueItemId: 'q_queued_after',
        workspaceId: ws.id,
        channelId: ch.id,
        content: 'M4',
        createdAt: '2026-12-06T00:00:05.000Z',
      });

      const qSvc = new ChannelQueueService({
        eventBus,
        channelQueueRepo: store.repos.channelQueue,
        deferDrainUntilListen: true,
        isStoreOpen: () => store.isOpen,
      });
      const rec = qSvc.reconcileStartup({
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        eventBus,
      });
      assert.ok(rec.consumedDispatchingIds.includes('q_with_reply'));
      assert.ok(rec.consumedDispatchingIds.includes('q_no_reply'));
      assert.equal(rec.noticedInterruptedIds.includes('q_with_reply'), false);
      assert.equal(rec.noticedInterruptedIds.includes('q_no_reply'), true);
      assert.deepEqual(rec.requeuedDispatchingIds, ['q_pre_persist']);
      assert.deepEqual(
        qSvc.list(ch.id).map((i) => i.content),
        ['M3', 'M4'],
      );

      // 4. pauseForShutdown() while onDispatch rejects due to shutdown abort preserves dispatching & queued rows
      let releaseDispatch!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        releaseDispatch = resolve;
      });
      const qSvc2 = new ChannelQueueService({
        eventBus,
        channelQueueRepo: store.repos.channelQueue,
        deferDrainUntilListen: false,
        isStoreOpen: () => store.isOpen,
        onDispatch: async () => {
          await inFlight;
          throw new Error('aborted during shutdown');
        },
      });
      qSvc2.reconcileStartup({
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        eventBus,
      });
      const drainPromise = qSvc2.drainNextIfIdle(ch.id);
      await new Promise((r) => setTimeout(r, 20));
      qSvc2.pauseForShutdown();
      releaseDispatch();
      await drainPromise;

      const remainingRows = store.repos.channelQueue.listByChannel(ch.id);
      assert.deepEqual(
        remainingRows.map((r) => ({ id: r.queueItemId, status: r.status })),
        [
          { id: 'q_pre_persist', status: 'dispatching' },
          { id: 'q_queued_after', status: 'queued' },
        ],
      );
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('AD-19: dirty_snapshot merge_commit creates 2-parent merge on dirty main with staged+tracked+untracked WIP and rolls back to preHead on conflict', async () => {
    const root = createTempDir('m2-ad19-');
    const { paths } = initializeStateRoot(path.join(root, 'state'));
    const wt = new WorktreeManager({ statePaths: paths });

    // 1. Disjoint dirty main (tracked + staged + untracked) + merge_commit -> 2-parent merge + WIP intact
    const repoA = createGitRepo(root, 'repo-disjoint');
    fs.writeFileSync(path.join(repoA, 'wip-tracked.txt'), 'init\n', 'utf8');
    fs.writeFileSync(path.join(repoA, 'wip-staged.txt'), 'init\n', 'utf8');
    gitSync(repoA, ['add', '-A']);
    gitSync(repoA, ['commit', '-m', 'add wip base']);

    fs.writeFileSync(path.join(repoA, 'wip-tracked.txt'), 'dirty tracked\n', 'utf8');
    fs.writeFileSync(path.join(repoA, 'wip-staged.txt'), 'dirty staged\n', 'utf8');
    gitSync(repoA, ['add', 'wip-staged.txt']);
    fs.writeFileSync(path.join(repoA, 'wip-untracked.txt'), 'dirty untracked\n', 'utf8');

    const integA = await wt.createIntegrationWorktree({
      planId: 'plan_ad19_disjoint',
      repoPath: repoA,
      baselineMode: 'dirty_snapshot',
    });
    fs.writeFileSync(
      path.join(integA.integrationWorktreePath, 'src', 'plan-file.ts'),
      'export const p = 1;\n',
      'utf8',
    );
    gitSync(integA.integrationWorktreePath, ['add', 'src/plan-file.ts']);
    gitSync(integA.integrationWorktreePath, ['commit', '-m', 'plan commit']);
    const preHeadA = gitSync(repoA, ['rev-parse', 'HEAD']).trim();
    const integHeadA = gitSync(integA.integrationWorktreePath, ['rev-parse', 'HEAD']).trim();

    const mergeA = await wt.mergeIntegrationToTarget({
      planId: 'plan_ad19_disjoint',
      repoPath: repoA,
      targetBranch: 'main',
      integrationBranch: integA.integrationBranch,
      integrationWorktreePath: integA.integrationWorktreePath,
      dirtySnapshotCommit: integA.dirtySnapshotCommit,
      strategy: 'merge_commit',
      cleanupWorktrees: true,
    });
    const parentsA = gitSync(repoA, ['rev-list', '--parents', '-n', '1', 'HEAD'])
      .trim()
      .split(/\s+/);
    assert.deepEqual(parentsA, [mergeA.mergedCommit, preHeadA, integHeadA]);
    assert.equal(fs.readFileSync(path.join(repoA, 'wip-tracked.txt'), 'utf8'), 'dirty tracked\n');
    assert.equal(fs.readFileSync(path.join(repoA, 'wip-staged.txt'), 'utf8'), 'dirty staged\n');
    assert.equal(
      fs.readFileSync(path.join(repoA, 'wip-untracked.txt'), 'utf8'),
      'dirty untracked\n',
    );
    assert.equal(
      fs.readFileSync(path.join(repoA, 'src', 'plan-file.ts'), 'utf8'),
      'export const p = 1;\n',
    );

    // 2. Dirty main conflicting with plan delta -> rolls back HEAD to preHead and preserves WIP
    const repoB = createGitRepo(root, 'repo-conflict');
    fs.writeFileSync(path.join(repoB, 'wip.txt'), 'dirty\n', 'utf8');
    const integB = await wt.createIntegrationWorktree({
      planId: 'plan_ad19_conflict',
      repoPath: repoB,
      baselineMode: 'dirty_snapshot',
    });
    fs.writeFileSync(
      path.join(integB.integrationWorktreePath, 'src', 'app.ts'),
      'export const v1 = 999;\n',
      'utf8',
    );
    gitSync(integB.integrationWorktreePath, ['add', 'src/app.ts']);
    gitSync(integB.integrationWorktreePath, ['commit', '-m', 'plan edits app.ts']);

    fs.writeFileSync(path.join(repoB, 'src', 'app.ts'), 'export const v1 = 777;\n', 'utf8');
    gitSync(repoB, ['add', 'src/app.ts']);
    gitSync(repoB, ['commit', '-m', 'conflicting main commit']);
    const preHeadB = gitSync(repoB, ['rev-parse', 'HEAD']).trim();

    await assert.rejects(
      () =>
        wt.mergeIntegrationToTarget({
          planId: 'plan_ad19_conflict',
          repoPath: repoB,
          targetBranch: 'main',
          integrationBranch: integB.integrationBranch,
          integrationWorktreePath: integB.integrationWorktreePath,
          dirtySnapshotCommit: integB.dirtySnapshotCommit,
          strategy: 'merge_commit',
          cleanupWorktrees: false,
        }),
      (err: unknown) =>
        err instanceof WorktreeManagerError &&
        err.statusCode === 409 &&
        err.code === 'MERGE_CONFLICT',
    );
    assert.equal(gitSync(repoB, ['rev-parse', 'HEAD']).trim(), preHeadB);
    assert.equal(fs.readFileSync(path.join(repoB, 'wip.txt'), 'utf8'), 'dirty\n');
    assert.equal(
      fs.readFileSync(path.join(repoB, 'src', 'app.ts'), 'utf8'),
      'export const v1 = 777;\n',
    );
  });

  it('AD-03 & AD-05: handles simultaneous folder EOL+EOF diffs/revert/undo and isolates multi-channel turns + manual edits between turns via DriverRunService', async () => {
    const root = createTempDir('m2-ad03-ad05-');
    const { paths, daemonToken } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const folderDir = path.join(root, 'office');
      fs.mkdirSync(folderDir, { recursive: true });
      fs.writeFileSync(path.join(folderDir, 'both.txt'), 'alpha\nbeta\n', 'utf8');

      const gitDir = createGitRepo(root, 'git-local');

      const wsFolder = store.repos.workspaces.create({
        id: 'ws_office',
        name: 'Office',
        kind: 'folder',
        repoPath: folderDir,
      });
      const wsGit = store.repos.workspaces.create({
        id: 'ws_git',
        name: 'Git',
        kind: 'git',
        repoPath: gitDir,
        defaultBranch: 'main',
      });
      const agA = store.repos.rosterAgents.create({
        id: 'ag_a',
        displayName: 'Agent A',
        monogram: 'AA',
        adapterId: 'pi',
      });
      const agB = store.repos.rosterAgents.create({
        id: 'ag_b',
        displayName: 'Agent B',
        monogram: 'BB',
        adapterId: 'pi',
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
        diffMarksRepo: store.repos.diffMarks,
        worktreeManager: wt,
        turnSnapshotService: turnSvc,
        folderSnapshotService: folderSvc,
        eventBus,
        isStoreOpen: () => store.isOpen,
      });

      folderSvc.captureFolderSnapshot({
        workspaceId: wsFolder.id,
        isInitialBaseline: true,
        confirmedBaseline: true,
        targetDir: folderDir,
      });

      const mockPi: AgentDriver = {
        adapterId: 'pi',
        capabilities: { ...DEFAULT_DRIVER_CAPABILITIES.pi },
        probe: async () => ({
          adapterId: 'pi',
          installed: true,
          executablePath: '/bin/pi',
          version: '1.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: { ...DEFAULT_DRIVER_CAPABILITIES.pi },
        }),
        resolvePermission: async () => {},
        startTurn(req: DriverTurnRequest): DriverTurnHandle {
          const eventList: CanonicalAgentEvent[] = [
            createCanonicalEvent({
              runId: req.runId,
              sessionId: req.sessionId,
              type: 'text_delta',
              delta: 'ok',
              timestamp: new Date().toISOString(),
            }),
          ];
          const result: Promise<DriverTurnResult> = (async () => {
            if (req.prompt === 'F_TURN_A') {
              fs.writeFileSync(path.join(req.cwd!, 'both.txt'), 'alpha\r\nbeta', 'utf8');
            } else if (req.prompt === 'F_TURN_B') {
              fs.writeFileSync(path.join(req.cwd!, 'b_doc.txt'), 'doc B\n', 'utf8');
            } else if (req.prompt === 'G_TURN_A') {
              fs.writeFileSync(path.join(req.cwd!, 'a.txt'), 'from A\n', 'utf8');
            } else if (req.prompt === 'G_TURN_B') {
              fs.writeFileSync(path.join(req.cwd!, 'b.txt'), 'from B\n', 'utf8');
            }
            return {
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId: 'pi',
              status: 'completed',
              text: 'ok',
              nativeSessionId: null,
              processRunId: null,
              logPath: null,
              stderrPath: null,
              durationMs: 1,
              exitCode: 0,
            };
          })();
          return {
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'pi',
            events: {
              async *[Symbol.asyncIterator]() {
                await result;
                for (const ev of eventList) {
                  yield ev;
                }
              },
            },
            abort: async () => {},
            result,
          };
        },
        disposeSession: async () => {},
      };

      const registry = new DriverRegistry();
      registry.register(mockPi);
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });
      const runs = new DriverRunService({
        localFs: nodeLocalFs,
        registry,
        mounter,
        permissionBroker: broker,
        mcpServer,
        eventBus,
        getBaseUrl: () => 'http://127.0.0.1:0',
        daemonToken,
        workspacesRepo: store.repos.workspaces,
        rosterAgentsRepo: store.repos.rosterAgents,
        processRunsRepo: store.repos.processRuns,
        statePaths: paths,
        onBeforeWritableTurn: async (ctx) => {
          if (ctx.workspaceKind === 'folder') {
            folderSvc.captureFolderSnapshot({
              workspaceId: ctx.workspaceId,
              channelId: ctx.channelId,
              roleCode: ctx.roleCode,
              targetDir: ctx.targetDir,
              driverRunId: ctx.runId,
            });
          } else {
            await turnSvc.captureGitSnapshot({
              workspaceId: ctx.workspaceId,
              channelId: ctx.channelId,
              roleCode: ctx.roleCode,
              targetDir: ctx.targetDir,
              driverRunId: ctx.runId,
            });
          }
        },
        onAfterWritableTurn: async (ctx) => {
          if (ctx.workspaceKind === 'folder') {
            folderSvc.captureFolderPostTurnSnapshot({
              workspaceId: ctx.workspaceId,
              channelId: ctx.channelId,
              roleCode: ctx.roleCode,
              targetDir: ctx.targetDir,
              driverRunId: ctx.runId,
              changedFiles: ctx.changedPaths,
            });
          } else {
            await turnSvc.captureGitPostTurnSnapshot({
              workspaceId: ctx.workspaceId,
              channelId: ctx.channelId,
              roleCode: ctx.roleCode,
              targetDir: ctx.targetDir,
              driverRunId: ctx.runId,
              changedFiles: ctx.changedPaths,
            });
          }
        },
      });

      const runTurn = async (
        wsId: string,
        chId: string,
        agId: string,
        cwd: string,
        prompt: string,
      ) => {
        const res = await runs.create({
          sessionId: `sess_${chId}_${agId}`,
          adapterId: 'pi',
          workspaceId: wsId,
          channelId: chId,
          rosterAgentId: agId,
          cwd,
          prompt,
          trustMode: 'full_trust',
          allowWholeWorkspace: true,
        });
        await runs.waitForRun(res.runId);
      };

      // Folder: Turn A -> manual_between.txt -> Turn B -> unrelated.txt
      await runTurn(wsFolder.id, chFA.id, agA.id, folderDir, 'F_TURN_A');
      fs.writeFileSync(path.join(folderDir, 'manual_between.txt'), 'manual between\n', 'utf8');
      await runTurn(wsFolder.id, chFB.id, agB.id, folderDir, 'F_TURN_B');
      fs.writeFileSync(path.join(folderDir, 'unrelated.txt'), 'unrelated\n', 'utf8');

      const faDiff = await diffSvc.getScopedDiff(wsFolder.id, {
        scope: 'last_turn',
        channelId: chFA.id,
      });
      const fbDiff = await diffSvc.getScopedDiff(wsFolder.id, {
        scope: 'last_turn',
        channelId: chFB.id,
      });
      const faRole = await diffSvc.getScopedDiff(wsFolder.id, {
        scope: 'role:AA',
        channelId: chFB.id,
      });
      assert.deepEqual(
        faDiff.files.map((f) => f.filePath),
        ['both.txt'],
      );
      assert.deepEqual(
        fbDiff.files.map((f) => f.filePath),
        ['b_doc.txt'],
      );
      assert.deepEqual(
        faRole.files.map((f) => f.filePath),
        ['both.txt'],
      );

      const bothEntry = faDiff.files[0]!;
      assert.equal(bothEntry.eolChanged, true);
      assert.equal(bothEntry.trailingNewlineChanged, true);
      await diffSvc.revertDiff(wsFolder.id, {
        diffScope: 'last_turn',
        channelId: chFA.id,
        filePath: 'both.txt',
        hunkKey: bothEntry.hunks[0]!.hunkKey,
        expectedSha: bothEntry.diskSha256!,
      });
      assert.equal(fs.readFileSync(path.join(folderDir, 'both.txt'), 'utf8'), 'alpha\nbeta\n');
      await diffSvc.undoRevert(wsFolder.id, {
        diffScope: 'last_turn',
        channelId: chFA.id,
        filePath: 'both.txt',
        hunkKey: bothEntry.hunks[0]!.hunkKey,
      });
      assert.equal(fs.readFileSync(path.join(folderDir, 'both.txt'), 'utf8'), 'alpha\r\nbeta');

      // Local Git: Turn A -> manual_between.txt + manual app.ts edit -> Turn B -> unrelated.txt
      await runTurn(wsGit.id, chGA.id, agA.id, gitDir, 'G_TURN_A');
      fs.writeFileSync(path.join(gitDir, 'manual_between.txt'), 'manual between\n', 'utf8');
      fs.writeFileSync(path.join(gitDir, 'src', 'del-me.ts'), 'export const d = 2;\n', 'utf8');
      await runTurn(wsGit.id, chGB.id, agB.id, gitDir, 'G_TURN_B');
      fs.writeFileSync(path.join(gitDir, 'unrelated.txt'), 'unrelated\n', 'utf8');

      const gaDiff = await diffSvc.getScopedDiff(wsGit.id, {
        scope: 'last_turn',
        channelId: chGA.id,
      });
      const gbDiff = await diffSvc.getScopedDiff(wsGit.id, {
        scope: 'last_turn',
        channelId: chGB.id,
      });
      const gaRole = await diffSvc.getScopedDiff(wsGit.id, {
        scope: 'role:AA',
        channelId: chGB.id,
      });
      assert.deepEqual(
        gaDiff.files.map((f) => f.filePath),
        ['a.txt'],
      );
      assert.deepEqual(
        gbDiff.files.map((f) => f.filePath),
        ['b.txt'],
      );
      assert.deepEqual(
        gaRole.files.map((f) => f.filePath),
        ['a.txt'],
      );

      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('AD-28 (P01/P07): propose_plan supersede/block, createPlanPr(cleanupWorktrees=false) -> Plan #2 -> Plan #1 diff/merge intact, and MAX_AUTO_VERIFY_FAILURES reset on continueSubtask', async () => {
    const root = createTempDir('m2-ad28-');
    const { paths, daemonToken } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const repoDir = createGitRepo(root);
      const ws = store.repos.workspaces.create({
        id: 'ws_28',
        name: 'P28',
        repoPath: repoDir,
        defaultBranch: 'main',
      });
      const agPlanner = store.repos.rosterAgents.create({
        id: 'ag_pl',
        displayName: 'Planner',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const agWorker = store.repos.rosterAgents.create({
        id: 'ag_wk',
        displayName: 'Worker',
        adapterId: 'codex',
        canDelegate: false,
      });
      const ch = store.repos.channels.create({
        id: 'ch_28',
        workspaceId: ws.id,
        type: 'planner',
        title: 'P28',
        plannerAgentId: agPlanner.id,
      });

      let attemptCount = 0;
      const makeMockDriver = (adapterId: AdapterId): AgentDriver => ({
        adapterId,
        capabilities: { ...DEFAULT_DRIVER_CAPABILITIES[adapterId] },
        probe: async () => ({
          adapterId,
          installed: true,
          executablePath: '/bin/mock',
          version: '1.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: { ...DEFAULT_DRIVER_CAPABILITIES[adapterId] },
        }),
        resolvePermission: async () => {},
        startTurn(req: DriverTurnRequest): DriverTurnHandle {
          const eventList: CanonicalAgentEvent[] = [
            createCanonicalEvent({
              runId: req.runId,
              sessionId: req.sessionId,
              type: 'text_delta',
              delta: 'done',
              timestamp: new Date().toISOString(),
            }),
          ];
          const result: Promise<DriverTurnResult> = (async () => {
            if (req.sessionId.startsWith('sub_')) {
              attemptCount += 1;
              fs.writeFileSync(
                path.join(req.cwd!, 'src', 'work.ts'),
                `export const attempt = ${attemptCount};\n`,
                'utf8',
              );
            }
            return {
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId,
              status: 'completed',
              text: 'done',
              nativeSessionId: null,
              processRunId: null,
              logPath: null,
              stderrPath: null,
              durationMs: 1,
              exitCode: 0,
            };
          })();
          return {
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId,
            events: {
              async *[Symbol.asyncIterator]() {
                await result;
                for (const ev of eventList) {
                  yield ev;
                }
              },
            },
            abort: async () => {},
            result,
          };
        },
        disposeSession: async () => {},
      });

      const registry = new DriverRegistry();
      registry.register(makeMockDriver('claude-code'));
      registry.register(makeMockDriver('codex'));

      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });
      const runs = new DriverRunService({
        localFs: nodeLocalFs,
        registry,
        mounter,
        permissionBroker: broker,
        mcpServer,
        eventBus,
        getBaseUrl: () => 'http://127.0.0.1:0',
        daemonToken,
        workspacesRepo: store.repos.workspaces,
        rosterAgentsRepo: store.repos.rosterAgents,
        processRunsRepo: store.repos.processRuns,
        statePaths: paths,
      });
      const wt = new WorktreeManager({
        statePaths: paths,
        prCommandRunner: async () => ({
          exitCode: 0,
          stdout: 'https://github.com/acme/repo/pull/77\n',
          stderr: '',
        }),
      });
      const worktreeSnapshots = new WorktreeSnapshotService({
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
      const orchestrator = new DagOrchestrator({
        localFs: nodeLocalFs,
        verifyCommandRunner: defaultVerifyCommandRunner,
        store,
        workspacesRepo: store.repos.workspaces,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        subtaskRunsRepo: store.repos.subtaskRuns,
        processRunsRepo: store.repos.processRuns,
        eventBus,
        driverRunService: runs,
        mounter,
        worktreeManager: wt,
        worktreeSnapshotService: worktreeSnapshots,
        statePaths: paths,
        wakeupDebounceMs: 10,
        isStoreOpen: () => store.isOpen,
      });
      const planService = new PlanService({
        localFs: nodeLocalFs,
        store,
        workspacesRepo: store.repos.workspaces,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        subtaskRunsRepo: store.repos.subtaskRuns,
        eventBus,
        worktreeManager: wt,
        worktreeSnapshotService: worktreeSnapshots,
        orchestrator,
      });
      const mcpTools = createPlannerMcpToolHandlers({
        store,
        workspacesRepo: store.repos.workspaces,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        channelsRepo: store.repos.channels,
        messagesRepo: store.repos.messages,
        executionPlansRepo: store.repos.executionPlans,
        subtasksRepo: store.repos.subtasks,
        subtaskRunsRepo: store.repos.subtaskRuns,
        eventBus,
        worktreeManager: wt,
        orchestrator,
      });
      const plannerSession = {
        sessionId: 'sess_pl',
        runId: 'run_pl',
        processRunId: 'pr_pl',
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: agPlanner.id,
        adapterId: 'claude-code' as const,
        mcpSessionRole: 'planner' as const,
        token: 'tok_pl',
        abortController: new AbortController(),
        createdAt: new Date().toISOString(),
      };

      // P01: Plan 1 awaiting_approval superseded by Plan 2, while running Plan 2 blocks Plan 3
      const p1 = await mcpTools.proposePlan(
        {
          title: 'P1',
          summary: 'S1',
          subtasks: [
            {
              id: 'st_p1',
              title: 'S1',
              prompt: 'Work',
              dependsOn: [],
              optional: false,
              assigneeRosterId: agWorker.id,
              allowPaths: ['src/'],
            },
          ],
        },
        plannerSession,
      );
      const p2 = await mcpTools.proposePlan(
        {
          title: 'P2',
          summary: 'S2',
          subtasks: [
            {
              id: 'st_p2',
              title: 'S2',
              prompt: 'Work',
              dependsOn: [],
              optional: false,
              assigneeRosterId: agWorker.id,
              allowPaths: ['src/'],
            },
          ],
        },
        plannerSession,
      );
      assert.equal(store.repos.executionPlans.findById(p1.planId)?.status, 'cancelled');
      assert.equal(store.repos.executionPlans.findById(p2.planId)?.previousPlanId, p1.planId);

      await planService.approvePlan(p2.planId);
      await assert.rejects(
        () =>
          mcpTools.proposePlan(
            {
              title: 'P3',
              summary: 'S3',
              subtasks: [
                {
                  id: 'st_p3',
                  title: 'S3',
                  prompt: 'Work',
                  dependsOn: [],
                  optional: false,
                  assigneeRosterId: agWorker.id,
                  allowPaths: ['src/'],
                },
              ],
            },
            plannerSession,
          ),
        /already has an active plan/,
      );

      await waitUntil(() => store.repos.subtasks.findById('st_p2')?.status === 'awaiting_review');
      await mcpTools.reviewSubtask(
        { subtaskId: 'st_p2', verdict: 'accept_and_merge' },
        plannerSession,
      );
      await mcpTools.submitFinalDelivery(
        { summary: 'Done', verificationNotes: 'OK' },
        plannerSession,
      );

      // P07: createPlanPr(cleanupWorktrees=false) -> propose Plan 3 -> Plan 2 diff & merge still intact
      const p2Diff = await planService.getPlanDiff(p2.planId, { statOnly: false });
      for (const f of parsePlanDiffToScopedDiff('ws', 'git', 'all_plan', p2Diff).files) {
        for (const h of f.hunks)
          await planService.setHunkDecision(p2.planId, h.hunkKey, { decision: 'accepted' });
      }
      const p2Rev = await planService.getPlanReviewState(p2.planId);
      const p2Gate = {
        expectedIntegrationHeadSha: p2Rev.mergeReadiness!.integrationHeadSha!,
        expectedTargetHeadSha: p2Rev.mergeReadiness!.targetHeadSha!,
      };
      await planService.createPlanPr(p2.planId, { cleanupWorktrees: false, ...p2Gate });
      const p3 = await mcpTools.proposePlan(
        {
          title: 'P3 after PR',
          summary: 'S3',
          subtasks: [
            {
              id: 'st_p3_after',
              title: 'S3',
              prompt: 'Work',
              dependsOn: [],
              optional: false,
              assigneeRosterId: agWorker.id,
              allowPaths: ['src/'],
              verifyCommand: `${JSON.stringify(process.execPath)} -e "process.exit(2)"`,
            },
          ],
        },
        plannerSession,
      );
      assert.equal(
        p2Diff.files.some((f) => f.path === 'src/work.ts'),
        true,
      );
      const p2Merge = await planService.mergePlan(p2.planId, {
        strategy: 'merge_commit',
        cleanupWorktrees: true,
        ...p2Gate,
      });
      assert.equal(p2Merge.plan.status, 'merged');
      const freshCh = store.repos.channels.findById(ch.id);
      assert.ok(freshCh !== null && freshCh.type === 'planner');
      assert.equal(freshCh.activePlanId, p3.planId);

      // MAX_AUTO_VERIFY_FAILURES=5 reset behavior on manual continueSubtask:
      // After 5 consecutive verify failures -> 'failed', calling continueSubtask grants a fresh
      // retry budget so Attempt 6 failing verify once enters 'awaiting_review' instead of immediately failing.
      await planService.approvePlan(p3.planId);
      for (let attempt = 1; attempt <= MAX_AUTO_VERIFY_FAILURES - 1; attempt += 1) {
        await waitUntil(
          () =>
            store.repos.subtaskRuns.listBySubtask('st_p3_after').length === attempt &&
            store.repos.subtasks.findById('st_p3_after')?.status === 'awaiting_review',
        );
        await mcpTools.reviewSubtask(
          { subtaskId: 'st_p3_after', verdict: 'request_changes', feedback: `Retry ${attempt}` },
          plannerSession,
        );
      }
      await waitUntil(
        () =>
          store.repos.subtaskRuns.listBySubtask('st_p3_after').length ===
            MAX_AUTO_VERIFY_FAILURES &&
          store.repos.subtasks.findById('st_p3_after')?.status === 'failed',
      );

      await planService.continueSubtask('st_p3_after', {
        feedback: 'Manual continue after 5 failures',
      });
      await waitUntil(
        () =>
          store.repos.subtaskRuns.listBySubtask('st_p3_after').length === 6 &&
          store.repos.subtasks.findById('st_p3_after')?.status !== 'running',
      );
      const st6 = store.repos.subtasks.findById('st_p3_after')!;
      const run6 = store.repos.subtaskRuns.listBySubtask('st_p3_after')[5]!;
      assert.equal(
        st6.status,
        'awaiting_review',
        'continueSubtask must reset the consecutive auto-verify failure budget so Attempt 6 goes to awaiting_review',
      );
      assert.equal(run6.status, 'completed');

      orchestrator.abortAll();
      await orchestrator.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
    } finally {
      await eventBus.close();
      store.close();
    }
  });
});
