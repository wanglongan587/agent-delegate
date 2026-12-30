import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DomainEventSchema } from '@agent-delegate/contracts';
import {
  FAKE_CLAUDE as FAKE_CLAUDE_BIN,
  FAKE_CODEX as FAKE_CODEX_BIN,
  FAKE_OPENCODE as FAKE_OPENCODE_BIN,
  FAKE_PI as FAKE_PI_BIN,
} from '@agent-delegate/test-kit';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../../composition/runtime-types.js';
import { startDaemonRuntime } from '../../composition/daemon-serve-runtime.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import { reconcilePlansOnStartup } from './startup-reconciler.js';

function createTempGitRepo(prefix = 'ad-reconcile-repo-'): {
  readonly dir: string;
  readonly headSha: string;
  cleanup(): void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (...args: string[]): string =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test User',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test User',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  git('init', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Reconcile Test Repo\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src/app.ts'), 'export const value = 1;\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'Initial commit');
  const headSha = git('rev-parse', 'HEAD');
  return {
    dir,
    headSha,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function seedWorkspaceAndChannel(
  store: SqliteStore,
  repoPath: string,
  suffix = '1',
): { workspaceId: string; agentId: string; channelId: string } {
  const ws = store.repos.workspaces.create({
    id: `ws_${suffix}`,
    name: `Workspace ${suffix}`,
    repoPath,
    defaultBranch: 'main',
  });
  const agent = store.repos.rosterAgents.create({
    id: `ag_${suffix}`,
    displayName: `Agent ${suffix}`,
    adapterId: 'claude-code',
    personaPrompt: 'Test agent.',
  });
  const channel = store.repos.channels.create({
    id: `ch_${suffix}`,
    workspaceId: ws.id,
    type: 'planner',
    title: `Planner ${suffix}`,
    plannerAgentId: agent.id,
  });
  return { workspaceId: ws.id, agentId: agent.id, channelId: channel.id };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 30_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe('P1-3: Application-level DAG / Subtask Startup Crash Reconciliation', () => {
  it('reconciles orphaned running plans, subtasks, and subtask_runs while preserving worktree/branch/baseCommit/cliSessionId and emitting canonical events', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-plan-reconcile-unit-'));
    const worktreeDir = path.join(tmpDir, 'fake-worktree');
    fs.mkdirSync(worktreeDir, { recursive: true });
    const markerFile = path.join(worktreeDir, 'wip.ts');
    fs.writeFileSync(markerFile, 'export const wip = true;\n', 'utf8');

    try {
      const store = new SqliteStore({ dbPath: path.join(tmpDir, 'state.sqlite') });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });

      try {
        const { workspaceId, agentId, channelId } = seedWorkspaceAndChannel(store, tmpDir);

        // Terminal process runs (as reconciled by supervisor.reconcileStartup())
        const procFailed = store.repos.processRuns.create({
          id: 'proc_failed_1',
          backend: 'subreaper',
          status: 'failed',
          pid: 99991,
          command: ['fake-claude'],
          cwd: worktreeDir,
          logPath: path.join(tmpDir, 'a.jsonl'),
          stderrPath: path.join(tmpDir, 'a.stderr'),
          finishedAt: '2026-12-01T00:00:00.000Z',
        });
        const procStopped = store.repos.processRuns.create({
          id: 'proc_stopped_1',
          backend: 'subreaper',
          status: 'stopped',
          pid: 99992,
          command: ['fake-claude'],
          cwd: worktreeDir,
          logPath: path.join(tmpDir, 'b.jsonl'),
          stderrPath: path.join(tmpDir, 'b.stderr'),
          stopRequested: true,
          finishedAt: '2026-12-01T00:00:00.000Z',
        });

        const plan = store.repos.executionPlans.create({
          id: 'plan_active_1',
          workspaceId,
          plannerChannelId: channelId,
          plannerAgentId: agentId,
          title: 'Active Crash Plan',
          summary: 'Plan interrupted by crash',
          status: 'running',
          targetBranch: 'main',
          baseRef: 'deadbeef01',
          baselineMode: 'clean_head',
          integrationBranch: 'integration/plan_active_1',
          integrationWorktreePath: path.join(tmpDir, 'integration-wt'),
          approvedAt: '2026-12-01T00:00:00.000Z',
        });

        // Subtask 1: running with linked failed process_run and full worktree/session metadata
        store.repos.subtasks.create({
          id: 'st_running_1',
          planId: plan.id,
          title: 'Running Subtask 1',
          prompt: 'Do work 1',
          assigneeRosterId: agentId,
          status: 'running',
          baseCommit: '1111111111111111111111111111111111111111',
          subtaskBranch: 'subtask/plan_active_1/st_running_1',
          subtaskWorktreePath: worktreeDir,
          cliSessionId: 'cli_sess_preserved_1',
          sandboxPath: path.join(tmpDir, 'sandbox_1'),
          latestSummary: 'Previous attempt summary',
        });
        store.repos.subtaskRuns.create({
          id: 'sr_running_1',
          subtaskId: 'st_running_1',
          processRunId: procFailed.id,
          attemptNumber: 1,
          adapterId: 'claude-code',
          cliSessionId: 'cli_sess_preserved_1',
          status: 'running',
        });

        // Subtask 2: running with processRunId === null (crash before process_run linkage)
        store.repos.subtasks.create({
          id: 'st_running_2',
          planId: plan.id,
          title: 'Running Subtask 2',
          prompt: 'Do work 2',
          assigneeRosterId: agentId,
          status: 'running',
          baseCommit: '2222222222222222222222222222222222222222',
          subtaskBranch: 'subtask/plan_active_1/st_running_2',
          subtaskWorktreePath: worktreeDir,
          cliSessionId: 'cli_sess_preserved_2',
        });
        store.repos.subtaskRuns.create({
          id: 'sr_running_2',
          subtaskId: 'st_running_2',
          processRunId: null,
          attemptNumber: 1,
          adapterId: 'claude-code',
          cliSessionId: 'cli_sess_preserved_2',
          status: 'running',
        });

        // Subtask 3: running with linked stopped process_run -> run converges to aborted
        store.repos.subtasks.create({
          id: 'st_running_3',
          planId: plan.id,
          title: 'Running Subtask 3',
          prompt: 'Do work 3',
          assigneeRosterId: agentId,
          status: 'running',
          baseCommit: '3333333333333333333333333333333333333333',
          subtaskBranch: 'subtask/plan_active_1/st_running_3',
          subtaskWorktreePath: worktreeDir,
          cliSessionId: 'cli_sess_preserved_3',
        });
        store.repos.subtaskRuns.create({
          id: 'sr_running_3',
          subtaskId: 'st_running_3',
          processRunId: procStopped.id,
          attemptNumber: 1,
          adapterId: 'claude-code',
          cliSessionId: 'cli_sess_preserved_3',
          status: 'running',
        });

        // Subtask 4: awaiting_review (must remain untouched)
        store.repos.subtasks.create({
          id: 'st_review_4',
          planId: plan.id,
          title: 'Review Subtask 4',
          prompt: 'Done work',
          assigneeRosterId: agentId,
          status: 'awaiting_review',
        });

        const fixedNow = '2026-12-01T01:00:00.000Z';
        const result = reconcilePlansOnStartup({
          store,
          executionPlansRepo: store.repos.executionPlans,
          subtasksRepo: store.repos.subtasks,
          subtaskRunsRepo: store.repos.subtaskRuns,
          processRunsRepo: store.repos.processRuns,
          eventBus,
          now: () => fixedNow,
        });

        assert.equal(result.reconciledPlans.length, 1);
        assert.equal(result.reconciledPlans[0]?.planId, plan.id);
        assert.equal(result.reconciledPlans[0]?.previousStatus, 'running');
        assert.equal(result.reconciledPlans[0]?.newStatus, 'paused');
        assert.equal(result.reconciledSubtasks.length, 3);
        assert.equal(result.reconciledSubtaskRuns.length, 3);

        // Verify persisted plan state
        const planAfter = store.repos.executionPlans.findById(plan.id)!;
        assert.equal(planAfter.status, 'paused');
        assert.equal(planAfter.integrationBranch, 'integration/plan_active_1');

        // Verify persisted subtasks preserved all worktree & session metadata
        const st1 = store.repos.subtasks.findById('st_running_1')!;
        assert.equal(st1.status, 'paused');
        assert.equal(st1.baseCommit, '1111111111111111111111111111111111111111');
        assert.equal(st1.subtaskBranch, 'subtask/plan_active_1/st_running_1');
        assert.equal(st1.subtaskWorktreePath, worktreeDir);
        assert.equal(st1.cliSessionId, 'cli_sess_preserved_1');
        assert.equal(st1.sandboxPath, path.join(tmpDir, 'sandbox_1'));
        assert.equal(st1.latestSummary, 'Previous attempt summary');

        const st2 = store.repos.subtasks.findById('st_running_2')!;
        assert.equal(st2.status, 'paused');
        assert.equal(st2.cliSessionId, 'cli_sess_preserved_2');

        const st3 = store.repos.subtasks.findById('st_running_3')!;
        assert.equal(st3.status, 'paused');

        // Non-running subtask untouched
        assert.equal(store.repos.subtasks.findById('st_review_4')?.status, 'awaiting_review');

        // On-disk worktree & files strictly preserved
        assert.equal(fs.existsSync(markerFile), true);
        assert.equal(fs.readFileSync(markerFile, 'utf8'), 'export const wip = true;\n');

        // Verify subtask_runs states
        const sr1 = store.repos.subtaskRuns.findById('sr_running_1')!;
        assert.equal(sr1.status, 'failed');
        assert.equal(sr1.failureReason, 'error');
        assert.equal(sr1.finishedAt, fixedNow);
        assert.equal(sr1.cliSessionId, 'cli_sess_preserved_1');
        assert.match(sr1.errorMessage ?? '', /restarted|reconciled/i);

        const sr2 = store.repos.subtaskRuns.findById('sr_running_2')!;
        assert.equal(sr2.status, 'failed');
        assert.equal(sr2.finishedAt, fixedNow);

        const sr3 = store.repos.subtaskRuns.findById('sr_running_3')!;
        assert.equal(sr3.status, 'aborted');
        assert.equal(sr3.failureReason, 'aborted');
        assert.equal(sr3.finishedAt, fixedNow);

        // Verify canonical events persisted in events_log
        const events = store.repos.eventsLog.listAfterSeq(0, { limit: 100 });
        const eventTypes = events.map((e) => e.event_type);
        assert.equal(eventTypes.filter((t) => t === 'subtask_run.finished').length, 3);
        assert.equal(eventTypes.filter((t) => t === 'subtask.status_changed').length, 3);
        assert.equal(eventTypes.filter((t) => t === 'plan.status_changed').length, 1);
        for (const ev of events) {
          assert.doesNotThrow(() =>
            DomainEventSchema.parse({ event_type: ev.event_type, payload: ev.payload }),
          );
        }

        // Strict idempotency: running reconciliation a second time is a pure no-op
        const secondResult = reconcilePlansOnStartup({
          store,
          executionPlansRepo: store.repos.executionPlans,
          subtasksRepo: store.repos.subtasks,
          subtaskRunsRepo: store.repos.subtaskRuns,
          processRunsRepo: store.repos.processRuns,
          eventBus,
          now: () => '2026-12-01T02:00:00.000Z',
        });
        assert.deepEqual(secondResult, {
          reconciledPlans: [],
          reconciledSubtasks: [],
          reconciledSubtaskRuns: [],
        });
        assert.equal(store.repos.eventsLog.listAfterSeq(0, { limit: 100 }).length, events.length);
      } finally {
        await eventBus.close();
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never touches terminal/cancelled plans, skips non-terminal linked process_runs, and handles paused plans with orphaned running subtasks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-plan-reconcile-guards-'));
    try {
      const store = new SqliteStore({ dbPath: path.join(tmpDir, 'state.sqlite') });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });

      try {
        const { workspaceId, agentId, channelId } = seedWorkspaceAndChannel(store, tmpDir);

        // 1. Terminal plans (merged, failed, cancelled) — must NOT be touched even with stale rows
        for (const status of ['merged', 'failed', 'cancelled'] as const) {
          const termPlan = store.repos.executionPlans.create({
            id: `plan_${status}`,
            workspaceId,
            plannerChannelId: channelId,
            plannerAgentId: agentId,
            title: `Plan ${status}`,
            summary: `Terminal ${status}`,
            status,
            updatedAt: '2026-11-01T00:00:00.000Z',
          });
          store.repos.subtasks.create({
            id: `st_${status}`,
            planId: termPlan.id,
            title: `Subtask ${status}`,
            prompt: 'stale',
            assigneeRosterId: agentId,
            status: 'running',
            updatedAt: '2026-11-01T00:00:00.000Z',
          });
          store.repos.subtaskRuns.create({
            id: `sr_${status}`,
            subtaskId: `st_${status}`,
            attemptNumber: 1,
            adapterId: 'claude-code',
            status: 'running',
          });
        }

        // 2. Non-executing plans (draft, awaiting_approval, ready_to_merge) with no running subtasks
        for (const status of ['draft', 'awaiting_approval', 'ready_to_merge'] as const) {
          store.repos.executionPlans.create({
            id: `plan_${status}`,
            workspaceId,
            plannerChannelId: channelId,
            plannerAgentId: agentId,
            title: `Plan ${status}`,
            summary: `Non-executing ${status}`,
            status,
          });
        }

        // 3. Plan with a STILL non-terminal process_run (must be skipped until supervisor reaps it)
        const liveProc = store.repos.processRuns.create({
          id: 'proc_still_running',
          backend: 'subreaper',
          status: 'running',
          pid: process.pid,
          command: ['fake-claude'],
          cwd: tmpDir,
          logPath: path.join(tmpDir, 'live.jsonl'),
          stderrPath: path.join(tmpDir, 'live.stderr'),
        });
        const livePlan = store.repos.executionPlans.create({
          id: 'plan_live',
          workspaceId,
          plannerChannelId: channelId,
          plannerAgentId: agentId,
          title: 'Live Plan',
          summary: 'Process still non-terminal',
          status: 'running',
        });
        store.repos.subtasks.create({
          id: 'st_live',
          planId: livePlan.id,
          title: 'Live Subtask',
          prompt: 'running',
          assigneeRosterId: agentId,
          status: 'running',
        });
        store.repos.subtaskRuns.create({
          id: 'sr_live',
          subtaskId: 'st_live',
          processRunId: liveProc.id,
          attemptNumber: 1,
          adapterId: 'claude-code',
          status: 'running',
        });

        // 4. Paused plan that still had a running subtask (pausePlan({ abortRunningSubtasks: false }))
        const pausedPlan = store.repos.executionPlans.create({
          id: 'plan_already_paused',
          workspaceId,
          plannerChannelId: channelId,
          plannerAgentId: agentId,
          title: 'Already Paused Plan',
          summary: 'Paused without aborting running subtasks',
          status: 'paused',
        });
        store.repos.subtasks.create({
          id: 'st_in_paused_plan',
          planId: pausedPlan.id,
          title: 'Orphaned Subtask in Paused Plan',
          prompt: 'running',
          assigneeRosterId: agentId,
          status: 'running',
        });
        store.repos.subtaskRuns.create({
          id: 'sr_in_paused_plan',
          subtaskId: 'st_in_paused_plan',
          attemptNumber: 1,
          adapterId: 'claude-code',
          status: 'running',
        });

        const result = reconcilePlansOnStartup({
          store,
          executionPlansRepo: store.repos.executionPlans,
          subtasksRepo: store.repos.subtasks,
          subtaskRunsRepo: store.repos.subtaskRuns,
          processRunsRepo: store.repos.processRuns,
          eventBus,
        });

        // Terminal plans completely untouched
        for (const status of ['merged', 'failed', 'cancelled'] as const) {
          assert.equal(store.repos.executionPlans.findById(`plan_${status}`)?.status, status);
          assert.equal(store.repos.subtasks.findById(`st_${status}`)?.status, 'running');
          assert.equal(store.repos.subtaskRuns.findById(`sr_${status}`)?.status, 'running');
        }

        // Non-executing plans untouched
        for (const status of ['draft', 'awaiting_approval', 'ready_to_merge'] as const) {
          assert.equal(store.repos.executionPlans.findById(`plan_${status}`)?.status, status);
        }

        // Plan with non-terminal process_run untouched
        assert.equal(store.repos.executionPlans.findById('plan_live')?.status, 'running');
        assert.equal(store.repos.subtasks.findById('st_live')?.status, 'running');
        assert.equal(store.repos.subtaskRuns.findById('sr_live')?.status, 'running');

        // Paused plan had its orphaned subtask & run reconciled without duplicate plan.status_changed
        assert.equal(result.reconciledPlans.length, 1);
        assert.equal(result.reconciledPlans[0]?.planId, pausedPlan.id);
        assert.equal(result.reconciledPlans[0]?.previousStatus, 'paused');
        assert.equal(result.reconciledPlans[0]?.newStatus, 'paused');
        assert.equal(store.repos.subtasks.findById('st_in_paused_plan')?.status, 'paused');
        assert.equal(store.repos.subtaskRuns.findById('sr_in_paused_plan')?.status, 'failed');

        const events = store.repos.eventsLog.listAfterSeq(0, { limit: 100 });
        assert.deepEqual(
          events.map((e) => e.event_type),
          ['subtask_run.finished', 'subtask.status_changed'],
        );
      } finally {
        await eventBus.close();
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('integration: simulates Daemon crash + restart via startDaemonRuntime, reconciles process_runs + DAG, preserves worktree, and resumes plan to completion', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-daemon-crash-reconcile-'));
    const stateDir = path.join(tmpRoot, 'state');
    const fakeHome = path.join(tmpRoot, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const repo = createTempGitRepo('ad-daemon-crash-repo-');

    const daemonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
      AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX_BIN,
      AGENT_DELEGATE_OPENCODE_BIN: FAKE_OPENCODE_BIN,
      AGENT_DELEGATE_PI_BIN: FAKE_PI_BIN,
    };

    try {
      // Phase 1: Simulate pre-crash persisted state with real Git worktrees & an unfinished running subtask
      const { paths } = initializeStateRoot(stateDir, daemonEnv);
      const worktreeManager = new WorktreeManager({ statePaths: paths });
      const integrationWt = await worktreeManager.createIntegrationWorktree({
        planId: 'plan_crash_1',
        repoPath: repo.dir,
        targetBranch: 'main',
        baselineMode: 'clean_head',
      });
      const subtaskWt = await worktreeManager.createSubtaskWorktree({
        planId: 'plan_crash_1',
        subtaskId: 'st_crash_1',
        repoPath: repo.dir,
        integrationWorktreePath: integrationWt.integrationWorktreePath,
        integrationBranch: integrationWt.integrationBranch,
      });

      // Write partial progress into the subtask worktree prior to crash
      const partialWorkPath = path.join(subtaskWt.subtaskWorktreePath, 'src/recovered.ts');
      fs.writeFileSync(partialWorkPath, 'export const beforeCrash = true;\n', 'utf8');

      const preCrashStore = new SqliteStore({ dbPath: paths.dbPath });
      try {
        const { workspaceId, agentId, channelId } = seedWorkspaceAndChannel(
          preCrashStore,
          repo.dir,
          'crash',
        );

        // Seed a dead process_run (missing PID) left in running state when daemon crashed
        const deadProc = preCrashStore.repos.processRuns.create({
          id: 'proc_crash_1',
          backend: 'subreaper',
          status: 'running',
          pid: null,
          command: [FAKE_CLAUDE_BIN],
          cwd: subtaskWt.subtaskWorktreePath,
          logPath: path.join(paths.logsDir, 'proc_crash_1', 'agent.jsonl'),
          stderrPath: path.join(paths.logsDir, 'proc_crash_1', 'stderr.log'),
        });

        preCrashStore.repos.executionPlans.create({
          id: 'plan_crash_1',
          workspaceId,
          plannerChannelId: channelId,
          plannerAgentId: agentId,
          title: 'Crash Recovery Plan',
          summary: 'Verify full startup reconciliation + resume',
          status: 'running',
          targetBranch: integrationWt.targetBranch,
          baseRef: integrationWt.baseCommit,
          baselineMode: integrationWt.baselineMode,
          integrationBranch: integrationWt.integrationBranch,
          integrationWorktreePath: integrationWt.integrationWorktreePath,
          approvedAt: '2026-12-01T00:00:00.000Z',
        });
        preCrashStore.repos.channels.update(channelId, { activePlanId: 'plan_crash_1' });

        preCrashStore.repos.subtasks.create({
          id: 'st_crash_1',
          planId: 'plan_crash_1',
          title: 'Interrupted Worker Subtask',
          prompt: '[scenario:happy-chat] Continue work after daemon crash recovery',
          assigneeRosterId: agentId,
          allowPaths: ['src/'],
          status: 'running',
          baseCommit: subtaskWt.baseCommit,
          subtaskBranch: subtaskWt.subtaskBranch,
          subtaskWorktreePath: subtaskWt.subtaskWorktreePath,
          cliSessionId: 'native_claude_crash_session_1',
        });

        preCrashStore.repos.subtaskRuns.create({
          id: 'sr_crash_1',
          subtaskId: 'st_crash_1',
          processRunId: deadProc.id,
          attemptNumber: 1,
          adapterId: 'claude-code',
          cliSessionId: 'native_claude_crash_session_1',
          status: 'running',
        });
      } finally {
        // Close store directly without graceful daemon shutdown (simulates SIGKILL crash)
        preCrashStore.close();
      }

      // Phase 2: Restart Daemon via startDaemonRuntime + m5ConfigureServer
      const bundleRef: { current: M5RuntimeBundle | null } = { current: null };
      const restarted = await startDaemonRuntime({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        env: daemonEnv,
        configureServer: (ctx) => {
          const hook = m5ConfigureServer({
            env: daemonEnv,
            userHomeDir: fakeHome,
            wakeupDebounceMs: 25,
          });
          const res = hook(ctx);
          bundleRef.current = res.bundle;
          return res;
        },
      });

      try {
        // 1. Verify process_runs reconciliation ran first
        assert.equal(restarted.reconciledRuns.length, 1);
        assert.equal(restarted.reconciledRuns[0]?.runId, 'proc_crash_1');
        assert.equal(restarted.reconciledRuns[0]?.newStatus, 'failed');

        // 2. Verify application-level DAG/Subtask reconciliation ran before HTTP serving
        assert.equal(restarted.planReconciliation.reconciledPlans.length, 1);
        assert.equal(restarted.planReconciliation.reconciledSubtasks.length, 1);
        assert.equal(restarted.planReconciliation.reconciledSubtaskRuns.length, 1);

        const planAfterRestart = restarted.store.repos.executionPlans.findById('plan_crash_1')!;
        assert.equal(planAfterRestart.status, 'paused');

        const subtaskAfterRestart = restarted.store.repos.subtasks.findById('st_crash_1')!;
        assert.equal(subtaskAfterRestart.status, 'paused');
        assert.equal(subtaskAfterRestart.baseCommit, subtaskWt.baseCommit);
        assert.equal(subtaskAfterRestart.subtaskBranch, subtaskWt.subtaskBranch);
        assert.equal(subtaskAfterRestart.subtaskWorktreePath, subtaskWt.subtaskWorktreePath);
        assert.equal(subtaskAfterRestart.cliSessionId, 'native_claude_crash_session_1');

        const run1AfterRestart = restarted.store.repos.subtaskRuns.findById('sr_crash_1')!;
        assert.equal(run1AfterRestart.status, 'failed');
        assert.equal(run1AfterRestart.failureReason, 'error');
        assert.ok(run1AfterRestart.finishedAt !== null);

        // 3. Verify on-disk worktree and pre-crash file were NOT destroyed
        assert.equal(fs.existsSync(partialWorkPath), true);
        assert.equal(
          fs.readFileSync(partialWorkPath, 'utf8'),
          'export const beforeCrash = true;\n',
        );

        // 4. Verify ordered reconciliation events in events_log
        const events = restarted.store.repos.eventsLog.listAfterSeq(0, { limit: 100 });
        const orderedTypes = events.map((e) => e.event_type);
        const procIdx = orderedTypes.indexOf('process.reconciled');
        const runFinIdx = orderedTypes.indexOf('subtask_run.finished');
        const stIdx = orderedTypes.indexOf('subtask.status_changed');
        const planIdx = orderedTypes.indexOf('plan.status_changed');
        assert.ok(procIdx >= 0 && runFinIdx > procIdx && stIdx > runFinIdx && planIdx > stIdx);

        // 5. Verify HTTP API exposes recovered paused plan & resumes cleanly to completion
        const restartedBundle = bundleRef.current;
        assert.ok(restartedBundle !== null);
        const resumed = await restartedBundle.plans.resumePlan('plan_crash_1', {
          note: 'Resume after crash recovery',
        });
        assert.equal(resumed.plan.status, 'running');

        // Wait for attempt #2 to finish using the preserved worktree
        await waitUntil(
          () => restarted.store.repos.subtasks.findById('st_crash_1')?.status === 'awaiting_review',
          30_000,
        );
        const runsAfterResume = restarted.store.repos.subtaskRuns.listBySubtask('st_crash_1');
        assert.equal(runsAfterResume.length, 2);
        assert.equal(runsAfterResume[0]?.attemptNumber, 1);
        assert.equal(runsAfterResume[0]?.status, 'failed');
        assert.equal(runsAfterResume[1]?.attemptNumber, 2);
        assert.equal(runsAfterResume[1]?.status, 'completed');
        // Pre-crash file in reused worktree still intact
        assert.equal(fs.existsSync(partialWorkPath), true);

        // Wait for Planner wakeup triggered by subtask completion to settle before shutdown
        await restartedBundle.plans.whenIdle();
      } finally {
        await restarted.shutdown();
      }

      // Phase 3: Simulate a second crash while plan is running & subtask is awaiting_review,
      // then verify restart transitions plan -> paused, and resume wakes the Planner.
      const preSecondCrashStore = new SqliteStore({ dbPath: paths.dbPath });
      try {
        assert.equal(
          preSecondCrashStore.repos.executionPlans.findById('plan_crash_1')?.status,
          'running',
        );
        assert.equal(
          preSecondCrashStore.repos.subtasks.findById('st_crash_1')?.status,
          'awaiting_review',
        );
      } finally {
        preSecondCrashStore.close();
      }

      const thirdBundleRef: { current: M5RuntimeBundle | null } = { current: null };
      const thirdStart = await startDaemonRuntime({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        env: daemonEnv,
        configureServer: (ctx) => {
          const hook = m5ConfigureServer({
            env: daemonEnv,
            userHomeDir: fakeHome,
            wakeupDebounceMs: 25,
          });
          const res = hook(ctx);
          thirdBundleRef.current = res.bundle;
          return res;
        },
      });

      try {
        assert.equal(thirdStart.planReconciliation.reconciledPlans.length, 1);
        assert.equal(thirdStart.planReconciliation.reconciledSubtasks.length, 0);
        assert.equal(
          thirdStart.store.repos.executionPlans.findById('plan_crash_1')?.status,
          'paused',
        );
        assert.equal(
          thirdStart.store.repos.subtasks.findById('st_crash_1')?.status,
          'awaiting_review',
        );

        const seqBeforeResume = thirdStart.eventBus.getLatestSeqId();
        const thirdBundle = thirdBundleRef.current;
        assert.ok(thirdBundle !== null);
        await thirdBundle.plans.resumePlan('plan_crash_1', { note: 'Wake planner for review' });

        await waitUntil(() =>
          thirdStart.store.repos.eventsLog
            .listAfterSeq(seqBeforeResume, { limit: 100 })
            .some((ev) => ev.event_type === 'plan.planner_wakeup'),
        );
        await thirdBundle.plans.whenIdle();

        // Pause cleanly and verify subsequent restart is strictly idempotent
        await thirdBundle.plans.pausePlan('plan_crash_1', { reason: 'Done testing' });
      } finally {
        await thirdStart.shutdown();
      }

      const fourthStart = await startDaemonRuntime({
        stateDir,
        host: '127.0.0.1',
        port: 0,
        env: daemonEnv,
      });
      try {
        assert.deepEqual(fourthStart.planReconciliation, {
          reconciledPlans: [],
          reconciledSubtasks: [],
          reconciledSubtaskRuns: [],
        });
      } finally {
        await fourthStart.shutdown();
      }
    } finally {
      repo.cleanup();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
