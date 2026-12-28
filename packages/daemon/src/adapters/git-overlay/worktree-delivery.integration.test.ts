import { nodeLocalFs } from '../local-fs/node-local-fs.js';
import { defaultCommandProbeRunner } from '../host-probe/command-probe-runner.js';
import { defaultVerifyCommandRunner } from './verify-command-runner.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parsePlanDiffToScopedDiff, type PlannerChannel } from '@agent-delegate/contracts';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../sqlite/sqlite-store.js';
import { CodexQuotaClient } from '../host-probe/codex-quota-client.js';
import { DoctorService } from '../../application/doctor/doctor-service.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import {
  McpPermissionServer,
  type ActiveMcpSession,
} from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import { SessionOverlay } from './session-overlay.js';
import { DriverRunService } from '../../application/runs/index.js';
import { ProcessSupervisor } from '../supervisor/process-supervisor.js';
import { DagOrchestrator } from '../../application/plans/dag-orchestrator.js';
import { PlanService } from '../../application/plans/plan-service.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { WorktreeManager } from './worktree-manager.js';

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function createTempRepo(parentDir: string, name: string): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\nbase line\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'src', 'shared.ts'),
    'export const value = "base";\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'src', 'other.ts'), 'export const other = "base";\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  return repoDir;
}

describe(
  'Phase 2: Two-Tier Git Worktree Delivery Loop (dirty_snapshot merge, post-GC diff, conflict auto-sync, PR persistence)',
  { timeout: 180_000 },
  () => {
    it('handles dirty_snapshot net-delta merge preserving disjoint WIP and isolates post-GC parallel subtask diffs', async () => {
      const tmp = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p2-dirty-merge-')),
      );
      const { paths } = initializeStateRoot(tmp);
      const wt = new WorktreeManager({ statePaths: paths });

      try {
        const repoDir = createTempRepo(tmp, 'repo-dirty');

        // Create BOTH an untracked dirty file and an uncommitted modification to tracked README.md
        fs.writeFileSync(path.join(repoDir, 'local-wip.txt'), 'my untracked scratchpad\n', 'utf8');
        fs.writeFileSync(
          path.join(repoDir, 'README.md'),
          '# Repo\nbase line\nWIP_LOCAL_EDIT\n',
          'utf8',
        );

        // Cut integration worktree using dirty_snapshot
        const integ = await wt.createIntegrationWorktree({
          planId: 'plan_dirty_1',
          repoPath: repoDir,
          targetBranch: 'main',
          baselineMode: 'dirty_snapshot',
        });
        assert.equal(integ.baselineMode, 'dirty_snapshot');
        assert.ok(integ.dirtySnapshotCommit !== null);
        assert.equal(
          git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/heads/integration/']).trim(),
          '',
        );
        assert.ok(
          git(repoDir, [
            'rev-parse',
            '--verify',
            'refs/delegate/plans/plan_dirty_1/integration',
          ]).trim().length >= 40,
        );

        // Cut 2 parallel subtasks from the SAME integration base commit
        const stA = await wt.createSubtaskWorktree({
          planId: 'plan_dirty_1',
          subtaskId: 'st_a',
          repoPath: repoDir,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
        });
        const stB = await wt.createSubtaskWorktree({
          planId: 'plan_dirty_1',
          subtaskId: 'st_b',
          repoPath: repoDir,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
        });
        assert.equal(stA.baseCommit, stB.baseCommit);

        fs.writeFileSync(
          path.join(stA.subtaskWorktreePath, 'src', 'a.ts'),
          'export const a = 1;\n',
          'utf8',
        );
        fs.writeFileSync(
          path.join(stB.subtaskWorktreePath, 'src', 'b.ts'),
          'export const b = 2;\n',
          'utf8',
        );

        // Merge st_a then st_b (both auto-GC their subtask worktrees)
        const mergeA = await wt.acceptAndMergeSubtask({
          planId: 'plan_dirty_1',
          subtaskId: 'st_a',
          repoPath: repoDir,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
          subtaskWorktreePath: stA.subtaskWorktreePath,
          subtaskBranch: stA.subtaskBranch,
          baseCommit: stA.baseCommit,
          allowPaths: ['src/a.ts'],
          cleanupSubtaskWorktree: true,
        });
        assert.equal(mergeA.outcome, 'merged');

        const mergeB = await wt.acceptAndMergeSubtask({
          planId: 'plan_dirty_1',
          subtaskId: 'st_b',
          repoPath: repoDir,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
          subtaskWorktreePath: stB.subtaskWorktreePath,
          subtaskBranch: stB.subtaskBranch,
          baseCommit: stB.baseCommit,
          allowPaths: ['src/b.ts'],
          cleanupSubtaskWorktree: true,
        });
        assert.equal(mergeB.outcome, 'merged');

        // Post-GC subtask diffs must contain ONLY each subtask's own file (zero sibling bleed!)
        assert.equal(fs.existsSync(stA.subtaskWorktreePath), false);
        assert.equal(fs.existsSync(stB.subtaskWorktreePath), false);

        const postDiffA = await wt.getSubtaskDiff({
          repoPath: repoDir,
          subtaskId: 'st_a',
          integrationWorktreePath: integ.integrationWorktreePath,
          subtaskWorktreePath: stA.subtaskWorktreePath,
          subtaskBranch: stA.subtaskBranch,
          baseCommit: stA.baseCommit,
          mergedCommit: mergeA.mergedCommit,
          integrationBranch: integ.integrationBranch,
        });
        assert.deepEqual(
          postDiffA.files.map((f) => f.path),
          ['src/a.ts'],
        );

        const postDiffB = await wt.getSubtaskDiff({
          repoPath: repoDir,
          subtaskId: 'st_b',
          integrationWorktreePath: integ.integrationWorktreePath,
          subtaskWorktreePath: stB.subtaskWorktreePath,
          subtaskBranch: stB.subtaskBranch,
          baseCommit: stB.baseCommit,
          mergedCommit: mergeB.mergedCommit,
          integrationBranch: integ.integrationBranch,
        });
        assert.deepEqual(
          postDiffB.files.map((f) => f.path),
          ['src/b.ts'],
          'Post-GC diff for parallel subtask B must NOT include sibling subtask A files',
        );

        const preMainHead = git(repoDir, ['rev-parse', 'HEAD']).trim();
        const integHead = git(integ.integrationWorktreePath, ['rev-parse', 'HEAD']).trim();

        // Final merge onto dirty main repo MUST succeed WITHOUT deleting local-wip.txt or reverting README.md!
        const finalMerge = await wt.mergeIntegrationToTarget({
          planId: 'plan_dirty_1',
          repoPath: repoDir,
          targetBranch: 'main',
          integrationBranch: integ.integrationBranch,
          integrationWorktreePath: integ.integrationWorktreePath,
          dirtySnapshotCommit: integ.dirtySnapshotCommit,
          strategy: 'merge_commit',
          cleanupWorktrees: true,
        });
        assert.ok(finalMerge.mergedCommit.length >= 7);

        // AD-19: Plan-level merge_commit on dirty_snapshot MUST create a 2-parent merge commit [preHead, integrationHead]
        const parentsLine = git(repoDir, ['rev-list', '--parents', '-n', '1', 'HEAD'])
          .trim()
          .split(/\s+/);
        assert.equal(
          parentsLine.length,
          3,
          `Expected 2-parent merge commit, got ${parentsLine.join(' ')}`,
        );
        assert.equal(parentsLine[0], finalMerge.mergedCommit);
        assert.equal(parentsLine[1], preMainHead);
        assert.equal(parentsLine[2], integHead);

        // Verify first-parent diff contains ONLY the plan's net delta (src/a.ts & src/b.ts)
        const headFiles = git(repoDir, ['diff', '--name-only', 'HEAD^1', 'HEAD'])
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .sort();
        assert.deepEqual(headFiles, ['src/a.ts', 'src/b.ts']);

        // Verify user's dirty WIP files remain completely intact and uncommitted in the working tree!
        assert.equal(
          fs.readFileSync(path.join(repoDir, 'local-wip.txt'), 'utf8'),
          'my untracked scratchpad\n',
        );
        assert.match(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), /WIP_LOCAL_EDIT/);
        const statusPorcelain = git(repoDir, ['status', '--porcelain']);
        assert.match(statusPorcelain, /local-wip\.txt/);
        assert.match(statusPorcelain, /README\.md/);

        // Overlapping conflicting dirty WIP must fail safely with 409 MERGE_CONFLICT leaving WIP intact
        fs.writeFileSync(
          path.join(repoDir, 'src', 'shared.ts'),
          'export const value = "user-wip-line";\n',
          'utf8',
        );
        const integOverlap = await wt.createIntegrationWorktree({
          planId: 'plan_overlap_1',
          repoPath: repoDir,
          targetBranch: 'main',
          baselineMode: 'dirty_snapshot',
        });
        const stOverlap = await wt.createSubtaskWorktree({
          planId: 'plan_overlap_1',
          subtaskId: 'st_ov',
          repoPath: repoDir,
          integrationWorktreePath: integOverlap.integrationWorktreePath,
          integrationBranch: integOverlap.integrationBranch,
        });
        fs.writeFileSync(
          path.join(stOverlap.subtaskWorktreePath, 'src', 'shared.ts'),
          'export const value = "plan-changed-line";\n',
          'utf8',
        );
        const mergeOv = await wt.acceptAndMergeSubtask({
          planId: 'plan_overlap_1',
          subtaskId: 'st_ov',
          repoPath: repoDir,
          integrationWorktreePath: integOverlap.integrationWorktreePath,
          integrationBranch: integOverlap.integrationBranch,
          subtaskWorktreePath: stOverlap.subtaskWorktreePath,
          subtaskBranch: stOverlap.subtaskBranch,
          baseCommit: stOverlap.baseCommit,
          allowPaths: ['src/shared.ts'],
          cleanupSubtaskWorktree: true,
        });
        assert.equal(mergeOv.outcome, 'merged');

        // User further edits src/shared.ts in working tree differently before final merge
        fs.writeFileSync(
          path.join(repoDir, 'src', 'shared.ts'),
          'export const value = "user-newer-conflicting-wip";\n',
          'utf8',
        );
        await assert.rejects(
          () =>
            wt.mergeIntegrationToTarget({
              planId: 'plan_overlap_1',
              repoPath: repoDir,
              targetBranch: 'main',
              integrationBranch: integOverlap.integrationBranch,
              integrationWorktreePath: integOverlap.integrationWorktreePath,
              dirtySnapshotCommit: integOverlap.dirtySnapshotCommit,
              cleanupWorktrees: true,
            }),
          (err: unknown) =>
            err instanceof WorktreeManagerError &&
            err.statusCode === 409 &&
            err.code === 'MERGE_CONFLICT',
        );
        // User's local file must remain 100% uncorrupted
        assert.equal(
          fs.readFileSync(path.join(repoDir, 'src', 'shared.ts'), 'utf8'),
          'export const value = "user-newer-conflicting-wip";\n',
        );
        await wt.cleanupPlanWorktrees({
          planId: 'plan_overlap_1',
          repoPath: repoDir,
          integrationWorktreePath: integOverlap.integrationWorktreePath,
          integrationBranch: integOverlap.integrationBranch,
        });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('auto-syncs merge_conflict worktree with integrationBranch on review_subtask(request_changes) without false allow_paths violation on sibling files', async () => {
      const tmp = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p2-conflict-sync-')),
      );
      const { paths, daemonToken } = initializeStateRoot(tmp);
      const store = new SqliteStore({ dbPath: ':memory:' });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
      });
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
      const registry = new DriverRegistry();
      const doctor = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
      });
      const runs = new DriverRunService({
        localFs: nodeLocalFs,
        registry,
        mounter,
        permissionBroker: broker,
        mcpServer,
        eventBus,
        getBaseUrl: () => 'http://127.0.0.1:45297',
        daemonToken,
        statePaths: paths,
        userHomeDir: tmp,
      });
      const worktreeManager = new WorktreeManager({ statePaths: paths });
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
        worktreeManager,
        doctorService: doctor,
        statePaths: paths,
        isStoreOpen: () => store.isOpen,
      });
      // Stub scheduleReadySubtasks so we control the rework edit directly without spawning a driver
      orchestrator.scheduleReadySubtasks = async () => [];

      const handlers = createPlannerMcpToolHandlers({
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
        worktreeManager,
        orchestrator,
        doctorService: doctor,
      });

      try {
        const repoDir = createTempRepo(tmp, 'repo-conflict');
        const ws = store.repos.workspaces.create({
          id: 'ws_conf',
          name: 'Conflict WS',
          repoPath: repoDir,
        });
        const planner = store.repos.rosterAgents.create({
          id: 'ag_planner',
          displayName: 'Planner',
          adapterId: 'claude-code',
        });
        const worker = store.repos.rosterAgents.create({
          id: 'ag_worker',
          displayName: 'Worker',
          adapterId: 'claude-code',
        });
        const ch = store.repos.channels.create({
          id: 'ch_plan_conf',
          workspaceId: ws.id,
          type: 'planner',
          title: '# Conflict Plan',
          plannerAgentId: planner.id,
        }) as PlannerChannel;

        const integ = await worktreeManager.createIntegrationWorktree({
          planId: 'plan_conf_1',
          repoPath: repoDir,
          targetBranch: 'main',
          baselineMode: 'clean_head',
        });

        const plan = store.repos.executionPlans.create({
          id: 'plan_conf_1',
          workspaceId: ws.id,
          plannerChannelId: ch.id,
          plannerAgentId: planner.id,
          title: 'Conflict Rework Plan',
          summary: 'Test automatic conflict worktree sync',
          status: 'running',
          targetBranch: 'main',
          baseRef: integ.baseCommit,
          baselineMode: 'clean_head',
          integrationBranch: integ.integrationBranch,
          integrationWorktreePath: integ.integrationWorktreePath,
        });

        const wt1 = await worktreeManager.createSubtaskWorktree({
          planId: plan.id,
          subtaskId: 'st_1',
          repoPath: repoDir,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
        });
        const wt2 = await worktreeManager.createSubtaskWorktree({
          planId: plan.id,
          subtaskId: 'st_2',
          repoPath: repoDir,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
        });

        store.repos.subtasks.create({
          id: 'st_1',
          planId: plan.id,
          title: 'Task 1',
          prompt: 'Edit shared and other',
          assigneeRosterId: worker.id,
          allowPaths: ['src/shared.ts', 'src/other.ts'],
          status: 'awaiting_review',
          baseCommit: wt1.baseCommit,
          subtaskBranch: wt1.subtaskBranch,
          subtaskWorktreePath: wt1.subtaskWorktreePath,
        });
        store.repos.subtasks.create({
          id: 'st_2',
          planId: plan.id,
          title: 'Task 2',
          prompt: 'Edit shared only',
          assigneeRosterId: worker.id,
          allowPaths: ['src/shared.ts'],
          status: 'awaiting_review',
          baseCommit: wt2.baseCommit,
          subtaskBranch: wt2.subtaskBranch,
          subtaskWorktreePath: wt2.subtaskWorktreePath,
        });

        // st_1 modifies BOTH src/shared.ts and unrelated sibling src/other.ts, and merges cleanly
        fs.writeFileSync(
          path.join(wt1.subtaskWorktreePath, 'src', 'shared.ts'),
          'export const value = "from-st1";\n',
          'utf8',
        );
        fs.writeFileSync(
          path.join(wt1.subtaskWorktreePath, 'src', 'other.ts'),
          'export const other = "from-st1-sibling";\n',
          'utf8',
        );

        // st_2 modifies src/shared.ts conflictingly
        fs.writeFileSync(
          path.join(wt2.subtaskWorktreePath, 'src', 'shared.ts'),
          'export const value = "from-st2";\n',
          'utf8',
        );

        const session: ActiveMcpSession = {
          token: 'tok',
          sessionId: 'sess_planner',
          mcpSessionRole: 'planner',
          workspaceId: ws.id,
          channelId: ch.id,
          subtaskId: null,
          agentId: planner.id,
          runId: 'run_1',
          processRunId: 'proc_1',
          adapterId: 'claude-code',
          abortController: new AbortController(),
        };

        const r1 = await handlers.reviewSubtask(
          { subtaskId: 'st_1', verdict: 'accept_and_merge' },
          session,
        );
        assert.equal(r1.outcome, 'merged');

        // st_2 hits merge_conflict on src/shared.ts
        const r2Conflict = await handlers.reviewSubtask(
          { subtaskId: 'st_2', verdict: 'accept_and_merge' },
          session,
        );
        assert.equal(r2Conflict.outcome, 'merge_conflict');
        assert.equal(store.repos.subtasks.findById('st_2')?.status, 'merge_conflict');

        // Planner requests changes on merge_conflict -> worktree MUST auto-sync with integrationBranch!
        const reworkRes = await handlers.reviewSubtask(
          {
            subtaskId: 'st_2',
            verdict: 'request_changes',
            feedback: 'Resolve conflict by combining st_1 and st_2 values.',
          },
          session,
        );
        assert.equal(reworkRes.outcome, 'scheduled_changes');
        const st2AfterSync = store.repos.subtasks.findById('st_2')!;
        assert.equal(st2AfterSync.status, 'changes_requested');
        assert.notEqual(
          st2AfterSync.baseCommit,
          wt2.baseCommit,
          'baseCommit must advance to latest integrationHead',
        );
        assert.match(st2AfterSync.latestReviewFeedback ?? '', /\[Worktree Sync\]/);
        assert.match(st2AfterSync.latestReviewFeedback ?? '', /src\/shared\.ts/);

        // Conflict markers are written directly inside src/shared.ts in st_2 worktree
        const conflictedContent = fs.readFileSync(
          path.join(wt2.subtaskWorktreePath, 'src', 'shared.ts'),
          'utf8',
        );
        assert.match(conflictedContent, /<<<<<<</);
        assert.match(conflictedContent, /from-st1/);
        assert.match(conflictedContent, /from-st2/);

        // CRITICAL: verifySubtaskAllowPaths MUST NOT flag sibling src/other.ts as out-of-scope!
        const allowCheck = await worktreeManager.verifySubtaskAllowPaths({
          subtaskWorktreePath: wt2.subtaskWorktreePath,
          baseCommit: st2AfterSync.baseCommit!,
          allowPaths: ['src/shared.ts'],
          integrationBranch: integ.integrationBranch,
          planId: plan.id,
          subtaskId: 'st_2',
        });
        assert.equal(
          allowCheck.ok,
          true,
          `Expected zero allow_paths violations, got: ${JSON.stringify(allowCheck)}`,
        );
        assert.deepEqual(allowCheck.outOfScopePaths, []);
        assert.deepEqual(allowCheck.changedPaths, ['src/shared.ts']);

        // Rework resolves src/shared.ts cleanly -> accept_and_merge succeeds!
        fs.writeFileSync(
          path.join(wt2.subtaskWorktreePath, 'src', 'shared.ts'),
          'export const value = "from-st1+st2";\n',
          'utf8',
        );
        store.repos.subtasks.update('st_2', { status: 'awaiting_review' });
        const r2Merged = await handlers.reviewSubtask(
          { subtaskId: 'st_2', verdict: 'accept_and_merge' },
          session,
        );
        assert.equal(r2Merged.outcome, 'merged');
        assert.equal(
          fs.readFileSync(path.join(integ.integrationWorktreePath, 'src', 'shared.ts'), 'utf8'),
          'export const value = "from-st1+st2";\n',
        );
        assert.equal(
          fs.readFileSync(path.join(integ.integrationWorktreePath, 'src', 'other.ts'), 'utf8'),
          'export const other = "from-st1-sibling";\n',
        );

        await worktreeManager.cleanupPlanWorktrees({
          planId: plan.id,
          repoPath: repoDir,
          integrationWorktreePath: integ.integrationWorktreePath,
          integrationBranch: integ.integrationBranch,
        });
      } finally {
        orchestrator.abortAll();
        await runs.disposeAll();
        await supervisor.shutdownAll();
        mcpServer.close();
        await eventBus.close();
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('persists prUrl/prNumber across SQLite restart, releases channel.activePlanId on cleanupWorktrees:true, and unblocks proposing a second plan', async () => {
      const tmp = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p2-pr-persist-')),
      );
      const { paths, daemonToken } = initializeStateRoot(tmp);
      const dbPath = path.join(paths.stateDir, 'state.sqlite');
      const repoDir = createTempRepo(tmp, 'repo-pr');

      let plan1Id: string;
      let plannerChannelId: string;
      let workspaceId: string;
      let plannerAgentId: string;

      // Boot #1: create PR with cleanupWorktrees: true
      {
        const store = new SqliteStore({ dbPath });
        const eventBus = new EventBus({
          eventsLog: store.repos.eventsLog,
          isStoreOpen: () => store.isOpen,
        });
        const supervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          eventsRepo: store.repos.eventsLog,
          env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
        });
        const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
        const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
        const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
        const registry = new DriverRegistry();
        const doctor = new DoctorService({
          probeRunner: defaultCommandProbeRunner,
          registry,
          quotaClient: new CodexQuotaClient({ env: {} }),
          stateDir: paths.stateDir,
          supervisorBackend: 'process_group',
          sqliteWal: true,
        });
        const runs = new DriverRunService({
          localFs: nodeLocalFs,
          registry,
          mounter,
          permissionBroker: broker,
          mcpServer,
          eventBus,
          getBaseUrl: () => 'http://127.0.0.1:45296',
          daemonToken,
          statePaths: paths,
          userHomeDir: tmp,
        });
        const worktreeManager = new WorktreeManager({
          statePaths: paths,
          prCommandRunner: async (inv) => {
            if (inv.command === 'git') {
              return { exitCode: 0, stdout: 'pushed\n', stderr: '' };
            }
            return { exitCode: 0, stdout: 'https://github.com/example/repo/pull/77\n', stderr: '' };
          },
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
          worktreeManager,
          doctorService: doctor,
          statePaths: paths,
          isStoreOpen: () => store.isOpen,
        });
        const planService = new PlanService({
          localFs: nodeLocalFs,
          store,
          workspacesRepo: store.repos.workspaces,
          rosterAgentsRepo: store.repos.rosterAgents,
          skillsIndexRepo: store.repos.skillsIndex,
          channelsRepo: store.repos.channels,
          executionPlansRepo: store.repos.executionPlans,
          subtasksRepo: store.repos.subtasks,
          subtaskRunsRepo: store.repos.subtaskRuns,
          eventBus,
          worktreeManager,
          orchestrator,
        });

        try {
          const ws = store.repos.workspaces.create({
            id: 'ws_pr',
            name: 'PR WS',
            repoPath: repoDir,
          });
          const planner = store.repos.rosterAgents.create({
            id: 'ag_pr_planner',
            displayName: 'PR Planner',
            adapterId: 'claude-code',
          });
          const ch = store.repos.channels.create({
            id: 'ch_pr_planner',
            workspaceId: ws.id,
            type: 'planner',
            title: '# PR Planner',
            plannerAgentId: planner.id,
          }) as PlannerChannel;

          const integ = await worktreeManager.createIntegrationWorktree({
            planId: 'plan_pr_1',
            repoPath: repoDir,
            targetBranch: 'main',
            baselineMode: 'clean_head',
          });
          fs.writeFileSync(
            path.join(integ.integrationWorktreePath, 'pr-change.ts'),
            'export const pr = 1;\n',
            'utf8',
          );
          git(integ.integrationWorktreePath, ['add', '-A']);
          git(integ.integrationWorktreePath, [
            '-c',
            'user.name=T',
            '-c',
            'user.email=t@t.local',
            'commit',
            '-m',
            'pr change',
          ]);
          const newSha = git(integ.integrationWorktreePath, ['rev-parse', 'HEAD']).trim();
          git(repoDir, ['update-ref', 'refs/delegate/plans/plan_pr_1/integration', newSha]);

          const plan = store.repos.executionPlans.create({
            id: 'plan_pr_1',
            workspaceId: ws.id,
            plannerChannelId: ch.id,
            plannerAgentId: planner.id,
            title: 'PR Delivery Plan',
            summary: 'Deliver via GitHub PR',
            status: 'ready_to_merge',
            targetBranch: 'main',
            baseRef: integ.baseCommit,
            baselineMode: 'clean_head',
            integrationBranch: integ.integrationBranch,
            integrationWorktreePath: integ.integrationWorktreePath,
          });
          store.repos.channels.update(ch.id, { activePlanId: plan.id });

          plan1Id = plan.id;
          plannerChannelId = ch.id;
          workspaceId = ws.id;
          plannerAgentId = planner.id;

          const diffPr = await planService.getPlanDiff(plan.id, { statOnly: false });
          for (const f of parsePlanDiffToScopedDiff(ws.id, 'git', 'all_plan', diffPr).files) {
            for (const h of f.hunks) {
              await planService.setHunkDecision(plan.id, h.hunkKey, { decision: 'accepted' });
            }
          }
          const revPr = await planService.getPlanReviewState(plan.id);
          const prRes = await planService.createPlanPr(plan.id, {
            title: 'PR Delivery Plan',
            cleanupWorktrees: true,
            expectedIntegrationHeadSha: revPr.mergeReadiness!.integrationHeadSha!,
            expectedTargetHeadSha: revPr.mergeReadiness!.targetHeadSha!,
          });
          assert.equal(prRes.prUrl, 'https://github.com/example/repo/pull/77');
          assert.equal(prRes.prNumber, 77);
          assert.equal(prRes.plan.prUrl, 'https://github.com/example/repo/pull/77');
          assert.equal(prRes.plan.prNumber, 77);
          assert.equal(prRes.plan.integrationWorktreePath, null);
        } finally {
          orchestrator.abortAll();
          await runs.disposeAll();
          await supervisor.shutdownAll();
          mcpServer.close();
          await eventBus.close();
          store.close();
        }
      }

      // Boot #2: reopen SQLite DB and verify prUrl/prNumber persist, activePlanId is null, and Plan #2 can be proposed!
      {
        const store = new SqliteStore({ dbPath });
        const eventBus = new EventBus({
          eventsLog: store.repos.eventsLog,
          isStoreOpen: () => store.isOpen,
        });
        const supervisor = new ProcessSupervisor({
          statePaths: paths,
          processRunsRepo: store.repos.processRuns,
          eventsRepo: store.repos.eventsLog,
          env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
        });
        const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
        const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
        const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
        const registry = new DriverRegistry();
        const doctor = new DoctorService({
          probeRunner: defaultCommandProbeRunner,
          registry,
          quotaClient: new CodexQuotaClient({ env: {} }),
          stateDir: paths.stateDir,
          supervisorBackend: 'process_group',
          sqliteWal: true,
        });
        const runs = new DriverRunService({
          localFs: nodeLocalFs,
          registry,
          mounter,
          permissionBroker: broker,
          mcpServer,
          eventBus,
          getBaseUrl: () => 'http://127.0.0.1:45295',
          daemonToken,
          statePaths: paths,
          userHomeDir: tmp,
        });
        const worktreeManager = new WorktreeManager({ statePaths: paths });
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
          worktreeManager,
          doctorService: doctor,
          statePaths: paths,
          isStoreOpen: () => store.isOpen,
        });
        const handlers = createPlannerMcpToolHandlers({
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
          worktreeManager,
          orchestrator,
          doctorService: doctor,
        });

        try {
          const persistedPlan = store.repos.executionPlans.findById(plan1Id);
          assert.ok(persistedPlan !== null);
          assert.equal(persistedPlan.prUrl, 'https://github.com/example/repo/pull/77');
          assert.equal(persistedPlan.prNumber, 77);
          assert.equal(persistedPlan.integrationWorktreePath, null);

          const persistedChannel = store.repos.channels.findById(
            plannerChannelId,
          ) as PlannerChannel | null;
          assert.ok(persistedChannel !== null);
          assert.equal(persistedChannel.activePlanId, null);

          // Proposing Plan #2 on the same planner channel must succeed immediately!
          const session: ActiveMcpSession = {
            token: 'tok2',
            sessionId: 'sess_planner_2',
            mcpSessionRole: 'planner',
            workspaceId,
            channelId: plannerChannelId,
            subtaskId: null,
            agentId: plannerAgentId,
            runId: 'run_2',
            processRunId: 'proc_2',
            adapterId: 'claude-code',
            abortController: new AbortController(),
          };
          const proposed2 = await handlers.proposePlan(
            {
              title: 'Follow-up Plan #2',
              summary: 'Second plan after PR #77 delivery',
              subtasks: [
                {
                  id: 'st_plan2_1',
                  title: 'Implement follow-up',
                  prompt: 'Edit README.md',
                  dependsOn: [],
                  assigneeRosterId: plannerAgentId,
                  allowPaths: ['README.md'],
                  optional: false,
                },
              ],
            },
            session,
          );
          assert.equal(proposed2.status, 'awaiting_approval');
          assert.notEqual(proposed2.planId, plan1Id);
          const updatedChannel = store.repos.channels.findById(plannerChannelId) as PlannerChannel;
          assert.equal(updatedChannel.activePlanId, proposed2.planId);
        } finally {
          orchestrator.abortAll();
          await runs.disposeAll();
          await supervisor.shutdownAll();
          mcpServer.close();
          await eventBus.close();
          store.close();
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }
    });
  },
);
