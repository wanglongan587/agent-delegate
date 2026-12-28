import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { defaultCommandProbeRunner } from '../../adapters/host-probe/command-probe-runner.js';
import { defaultVerifyCommandRunner } from '../../adapters/git-overlay/verify-command-runner.js';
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
  PlanDetailResponseSchema,
  type PlannerChannel,
  SubtaskLogsResponseSchema,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot, resolveRunLogPaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import { DeltaEnvelopeRunner, GroupRouter, GroupService } from '../rooms/index.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../runs/index.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { PlanService } from './plan-service.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';
import type { PrCommandInvocation } from '../../ports/worktree.js';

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

async function preparePlanGate(ps: PlanService, planId: string) {
  const diff = await ps.getPlanDiff(planId, { statOnly: false });
  for (const f of parsePlanDiffToScopedDiff('ws', 'git', 'all_plan', diff).files) {
    for (const h of f.hunks) await ps.setHunkDecision(planId, h.hunkKey, { decision: 'accepted' });
  }
  const rev = await ps.getPlanReviewState(planId);
  return {
    expectedIntegrationHeadSha: rev.mergeReadiness!.integrationHeadSha!,
    expectedTargetHeadSha: rev.mergeReadiness!.targetHeadSha!,
  };
}

function createGitRepo(parentDir: string, name = 'repo'): string {
  const repoPath = path.join(parentDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  gitSync(repoPath, ['init', '-b', 'main']);
  gitSync(repoPath, ['config', 'core.autocrlf', 'false']);
  gitSync(repoPath, ['config', 'user.name', 'Test User']);
  gitSync(repoPath, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Plan Service Repo\n', 'utf8');
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

function makeControllableDriver(adapterId: AdapterId = 'claude-code'): {
  readonly driver: AgentDriver;
  readonly started: DriverTurnRequest[];
  readonly setHoldSubtasks: (hold: boolean) => void;
  readonly finishHeld: (sessionPrefix: string, status?: DriverTurnResult['status']) => void;
} {
  const started: DriverTurnRequest[] = [];
  let holdSubtasks = false;
  const held = new Map<string, (status?: DriverTurnResult['status']) => void>();
  const caps = DEFAULT_DRIVER_CAPABILITIES[adapterId];
  let seq = 0;

  const driver: AgentDriver = {
    adapterId,
    capabilities: caps,
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: `/bin/fake-${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: caps,
      };
    },
    startTurn(req): DriverTurnHandle {
      started.push(req);
      seq += 1;
      const idx = seq;
      const queue: CanonicalAgentEvent[] = [];
      let closed = false;
      let wake: (() => void) | null = null;
      let settled = false;
      let resolveResult!: (r: DriverTurnResult) => void;
      const result = new Promise<DriverTurnResult>((resolve) => {
        resolveResult = resolve;
      });

      const push = (ev: CanonicalAgentEvent) => {
        if (closed) return;
        queue.push(ev);
        if (wake !== null) {
          const w = wake;
          wake = null;
          w();
        }
      };

      const finish = (status: DriverTurnResult['status'] = 'completed') => {
        if (settled) return;
        settled = true;
        held.delete(req.sessionId);
        const ts = new Date().toISOString();
        const nativeId = `nat_${adapterId}_${idx}`;
        if (status === 'completed') {
          if (req.sessionId.startsWith('sub_') && req.cwd) {
            fs.writeFileSync(
              path.join(req.cwd, 'src', 'app.ts'),
              `export const app = ${idx + 10};\n`,
              'utf8',
            );
          }
          push(
            createCanonicalEvent({
              type: 'text_delta',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              delta: `Done #${idx}`,
            }),
          );
          push(
            createCanonicalEvent({
              type: 'turn_completed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              nativeSessionId: nativeId,
            }),
          );
        } else {
          push(
            createCanonicalEvent({
              type: 'turn_failed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              reason: status === 'aborted' ? 'aborted' : 'error',
              message: `Turn ${status}`,
            }),
          );
        }
        closed = true;
        if (wake !== null) {
          const w = wake;
          wake = null;
          w();
        }
        resolveResult({
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId,
          status,
          nativeSessionId: nativeId,
          processRunId: null,
          logPath: null,
          stderrPath: null,
          text: status === 'completed' ? `Done #${idx}` : '',
          durationMs: 1,
          exitCode: status === 'completed' ? 0 : 1,
          ...(status !== 'completed'
            ? {
                failureReason: status === 'aborted' ? 'aborted' : 'error',
                errorMessage: `Turn ${status}`,
              }
            : {}),
        });
      };

      queueMicrotask(() => {
        push(
          createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: new Date().toISOString(),
            adapterId,
          }),
        );
        if (holdSubtasks && req.sessionId.startsWith('sub_')) {
          held.set(req.sessionId, finish);
        } else {
          finish('completed');
        }
      });

      async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
        let i = 0;
        while (!closed || i < queue.length) {
          if (i < queue.length) {
            yield queue[i++]!;
          } else {
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        }
      }

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: events(),
        result,
        async abort() {
          finish('aborted');
        },
      };
    },
    async resolvePermission() {},
    async disposeSession() {},
  };

  return {
    driver,
    started,
    setHoldSubtasks(val) {
      holdSubtasks = val;
    },
    finishHeld(sessionPrefix, status = 'completed') {
      for (const [sid, fn] of held.entries()) {
        if (sid.includes(sessionPrefix)) {
          fn(status);
        }
      }
    },
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('W2-M5 PlanService & M4 Planner Hooks', () => {
  it('supports approve (dirty 409 + dirty_snapshot), getPlan, pause/resume/cancel, subtask pause/continue/reassign, diff, logs, merge, and createPr', async () => {
    const root = createTempDir('m5-plan-svc-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

    const claude = makeControllableDriver('claude-code');
    const registry = new DriverRegistry();
    registry.register(claude.driver);

    const prInvocations: PrCommandInvocation[] = [];
    const worktreeManager = new WorktreeManager({
      statePaths: paths,
      prCommandRunner: async (inv) => {
        prInvocations.push(inv);
        if (inv.command === 'gh') {
          return { exitCode: 0, stdout: 'https://github.com/org/repo/pull/42\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'pushed\n', stderr: '' };
      },
    });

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
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      userHomeDir: root,
      keepCompletedSessions: true,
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
      statePaths: paths,
      wakeupDebounceMs: 10,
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
      worktreeManager,
      orchestrator,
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
      const wsNoRepo = store.repos.workspaces.create({ id: 'ws_norepo', name: 'Discussion Only' });
      const ws = store.repos.workspaces.create({ id: 'ws_main', name: 'Main WS', repoPath });
      const ag1 = store.repos.rosterAgents.create({
        id: 'ag_1',
        displayName: 'Agent 1',
        adapterId: 'claude-code',
      });
      const ag2 = store.repos.rosterAgents.create({
        id: 'ag_2',
        displayName: 'Agent 2',
        adapterId: 'claude-code',
      });
      const chNoRepo = store.repos.channels.create({
        id: 'ch_norepo',
        workspaceId: wsNoRepo.id,
        type: 'planner',
        title: '# No Repo',
        plannerAgentId: ag1.id,
      }) as PlannerChannel;
      const ch = store.repos.channels.create({
        id: 'ch_main',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Main',
        plannerAgentId: ag1.id,
      }) as PlannerChannel;

      // Repo-less workspace rejects approvePlan with 400 NOT_GIT_BOUND
      const noRepoPlan = store.repos.executionPlans.create({
        id: 'plan_norepo',
        workspaceId: wsNoRepo.id,
        plannerChannelId: chNoRepo.id,
        plannerAgentId: ag1.id,
        title: 'No Repo Plan',
        summary: 'Should fail approval',
        status: 'awaiting_approval',
      });
      await assert.rejects(
        () => planService.approvePlan(noRepoPlan.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'NOT_GIT_BOUND',
      );

      // Make repo dirty -> approvePlan without baselineMode returns 409 DIRTY_WORKING_TREE
      fs.writeFileSync(path.join(repoPath, 'README.md'), '# Uncommitted Dirty Change\n', 'utf8');

      const plan = store.repos.executionPlans.create({
        id: 'plan_1',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag1.id,
        title: 'Full Lifecycle Plan',
        summary: 'Test all 14 endpoints',
        status: 'awaiting_approval',
      });
      store.repos.channels.update(ch.id, { activePlanId: plan.id });
      store.repos.subtasks.create({
        id: 'st_1',
        planId: plan.id,
        title: 'Subtask 1',
        prompt: 'Update src/app.ts',
        assigneeRosterId: ag1.id,
        allowPaths: ['src/app.ts'],
      });

      assert.equal(planService.listPlans({ workspaceId: ws.id }).length, 1);

      await assert.rejects(
        () => planService.approvePlan(plan.id),
        (err: unknown) => {
          assert.ok(err instanceof DaemonServiceError);
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, 'DIRTY_WORKING_TREE');
          const details = err.details as { changedFiles?: string[] } | undefined;
          assert.deepEqual(details?.changedFiles, ['README.md']);
          return true;
        },
      );

      // Hold subtasks so we can test pauseSubtask / pausePlan / resumePlan
      claude.setHoldSubtasks(true);
      const approved = await planService.approvePlan(plan.id, { baselineMode: 'dirty_snapshot' });
      assert.equal(approved.plan.baselineMode, 'dirty_snapshot');
      assert.ok(approved.plan.dirtySnapshotCommit !== null);
      assert.equal(approved.integrationWorktree.status, 'active');
      assert.deepEqual(approved.dispatchedSubtaskIds, ['st_1']);

      // Pause subtask mid-flight -> preserves worktree & sets paused
      const pausedSt = await planService.pauseSubtask('st_1', { reason: 'Wait' });
      assert.equal(pausedSt.subtask.status, 'paused');

      // Pause plan -> Resume plan -> continue subtask -> finish
      const pausedPlan = await planService.pausePlan(plan.id, { reason: 'User check' });
      assert.equal(pausedPlan.plan.status, 'paused');

      claude.setHoldSubtasks(false);
      const resumedPlan = await planService.resumePlan(plan.id, { note: 'Proceed' });
      assert.equal(resumedPlan.plan.status, 'running');

      await waitUntil(() => store.repos.subtasks.findById('st_1')?.status === 'awaiting_review');

      // Reassign subtask before merge
      const reassigned = await planService.reassignSubtask('st_1', {
        assigneeRosterId: ag2.id,
        keepChanges: true,
        feedback: 'Double check app.ts',
      });
      assert.equal(reassigned.subtask.assigneeRosterId, ag2.id);
      await waitUntil(() => store.repos.subtasks.findById('st_1')?.status === 'awaiting_review');

      // Inspect detail, diff, and logs
      const detail = PlanDetailResponseSchema.parse(planService.getPlan(plan.id));
      assert.equal(detail.subtaskWorktrees.length, 1);
      assert.equal(detail.subtaskWorktrees[0]!.status, 'active');

      const stDiff = await planService.getSubtaskDiff('st_1', { statOnly: false });
      assert.equal(stDiff.subtaskId, 'st_1');
      assert.equal(stDiff.files[0]?.path, 'src/app.ts');

      // Populate log file for latest run to test getSubtaskLogs
      const latestRun = store.repos.subtaskRuns.listBySubtask('st_1').slice(-1)[0]!;
      const proc = store.repos.processRuns.create({
        id: 'proc_logs_1',
        backend: 'process_group',
        status: 'completed',
        command: ['fake'],
        cwd: repoPath,
        logPath: resolveRunLogPaths(paths, 'proc_logs_1').agentJsonlPath,
        stderrPath: resolveRunLogPaths(paths, 'proc_logs_1').stderrLogPath,
      });
      fs.mkdirSync(path.dirname(proc.logPath), { recursive: true });
      fs.writeFileSync(proc.logPath, 'agent stdout line\n', 'utf8');
      fs.writeFileSync(proc.stderrPath, 'agent stderr line\n', 'utf8');
      store.repos.subtaskRuns.update(latestRun.id, {
        processRunId: proc.id,
        verifyOutputTail: 'verify pass',
      });

      const logsRes = SubtaskLogsResponseSchema.parse(
        planService.getSubtaskLogs('st_1', { tailLines: 10 }),
      );
      assert.equal(logsRes.entries.length, 3);
      assert.deepEqual(
        logsRes.entries.map((e) => e.stream),
        ['stdout', 'stderr', 'verify'],
      );

      // Merge st_1 via MCP tool -> verify getPlan marks SubtaskWorktree status === 'cleaned' while DB columns remain!
      const plannerSession = {
        sessionId: 'pln_ch_main_ag_1',
        runId: 'r_m',
        adapterId: 'claude-code' as const,
        token: 't',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: ag1.id,
        mcpSessionRole: 'planner' as const,
        abortController: new AbortController(),
      };
      await mcpTools.reviewSubtask(
        { subtaskId: 'st_1', verdict: 'accept_and_merge' },
        plannerSession,
      );
      const afterSubMergeDetail = planService.getPlan(plan.id);
      assert.equal(afterSubMergeDetail.subtasks[0]!.status, 'merged');
      assert.ok(afterSubMergeDetail.subtasks[0]!.subtaskWorktreePath !== null);
      assert.equal(afterSubMergeDetail.subtaskWorktrees[0]!.status, 'cleaned');

      // Plan diff excludes dirtySnapshotCommit changes (README.md not shown, only src/app.ts!)
      const planDiff = await planService.getPlanDiff(plan.id);
      assert.deepEqual(
        planDiff.files.map((f) => f.path),
        ['src/app.ts'],
      );

      await mcpTools.submitFinalDelivery(
        { summary: 'App updated', verificationNotes: 'Verified' },
        plannerSession,
      );

      // createPlanPr
      const gate1 = await preparePlanGate(planService, plan.id);
      const prOut = await planService.createPlanPr(plan.id, {
        draft: true,
        cleanupWorktrees: false,
        ...gate1,
      });
      assert.equal(prOut.prNumber, 42);
      assert.equal(prInvocations.length, 2);

      // Phase 2: dirty_snapshot mergePlan applies ONLY net plan delta (src/app.ts) onto main
      // directly while preserving disjoint uncommitted README.md WIP untouched!
      const wipBeforeMerge = fs.readFileSync(path.join(repoPath, 'README.md'), 'utf8');
      const merged = await planService.mergePlan(plan.id, {
        strategy: 'merge_commit',
        cleanupWorktrees: true,
        ...gate1,
      });
      assert.equal(merged.plan.status, 'merged');
      assert.equal(fs.existsSync(approved.integrationWorktree.worktreePath), false);
      assert.equal((store.repos.channels.findById(ch.id) as PlannerChannel).activePlanId, null);
      assert.equal(fs.readFileSync(path.join(repoPath, 'README.md'), 'utf8'), wipBeforeMerge);
      assert.equal(fs.existsSync(path.join(repoPath, 'src', 'app.ts')), true);
      gitSync(repoPath, ['checkout', '--', 'README.md']);

      // Cancel a separate awaiting_approval plan cleanly
      const plan2 = store.repos.executionPlans.create({
        id: 'plan_2',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag1.id,
        title: 'Plan 2',
        summary: 'To cancel',
        status: 'awaiting_approval',
      });
      store.repos.channels.update(ch.id, { activePlanId: plan2.id });
      store.repos.subtasks.create({
        id: 'st_2_1',
        planId: plan2.id,
        title: 'Task',
        prompt: 'Work',
        assigneeRosterId: ag1.id,
      });
      const cancelled = await planService.cancelPlan(plan2.id, { reason: 'No longer needed' });
      assert.equal(cancelled.plan.status, 'cancelled');
      assert.equal(cancelled.subtasks[0]!.status, 'cancelled');
      assert.equal((store.repos.channels.findById(ch.id) as PlannerChannel).activePlanId, null);
    } finally {
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('wires M4 GroupService & RequirementExtractor hooks without breaking standalone defaults', async () => {
    const root = createTempDir('m5-m4-hooks-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

    const claude = makeControllableDriver('claude-code');
    const registry = new DriverRegistry();
    registry.register(claude.driver);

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
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      userHomeDir: root,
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
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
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

    const doctor = new DoctorService({
      probeRunner: defaultCommandProbeRunner,
      registry,
      quotaClient: new CodexQuotaClient(),
      stateDir: paths.stateDir,
      supervisorBackend: 'process_group',
      sqliteWal: true,
    });

    const groups = new GroupService({
      withTransaction: store.withTransaction.bind(store),
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      channelMembersRepo: store.repos.channelMembers,
      messagesRepo: store.repos.messages,
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      rosterAgentsRepo: store.repos.rosterAgents,
      eventBus,
      driverRunService: runs,
      envelopeRunner: new DeltaEnvelopeRunner({
        localFs: nodeLocalFs,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        messagesRepo: store.repos.messages,
        driverRunService: runs,
        statePaths: paths,
      }),
      router: new GroupRouter({
        localFs: nodeLocalFs,
        driverRunService: runs,
        doctorService: doctor,
        statePaths: paths,
      }),
      onPlannerMessage: (input) => planService.handlePlannerMessage(input),
      onBeforeDeletePlannerChannel: (ch) => planService.handleBeforeDeletePlannerChannel(ch),
    });

    try {
      const ws = store.repos.workspaces.create({ id: 'ws_h', name: 'Hook WS', repoPath });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_pln_h',
        displayName: 'Planner H',
        adapterId: 'claude-code',
      });
      const plannerCh = groups.createChannel(ws.id, {
        type: 'planner',
        title: '# Hook Planner',
        plannerAgentId: ag.id,
      }) as PlannerChannel;

      // 1. User message on planner channel triggers Planner wakeup
      const postRes = await groups.postMessage(plannerCh.id, { content: 'Start planning!' });
      assert.equal(postRes.triggeredTurnLoop, true);
      await waitUntil(() => claude.started.some((r) => r.sessionId.startsWith('pln_')));

      // 2. Deleting planner channel while active plan exists -> 409 CHANNEL_IN_USE
      store.repos.executionPlans.create({
        id: 'plan_active_blk',
        workspaceId: ws.id,
        plannerChannelId: plannerCh.id,
        plannerAgentId: ag.id,
        title: 'Blocking Plan',
        summary: 'Active',
        status: 'awaiting_approval',
      });
      await assert.rejects(
        () => groups.deleteChannel(plannerCh.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'CHANNEL_IN_USE',
      );
    } finally {
      groups.abortAll();
      planService.abortAll();
      await Promise.allSettled([groups.whenIdle(), planService.whenIdle()]);
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('AUD-P1-01: serializes concurrent approvePlan, approvePlan+cancelPlan, rollback on tx failure, and pauseSubtask+cancelPlan', async () => {
    const root = createTempDir('m5-p1-01-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

    const claude = makeControllableDriver('claude-code');
    claude.setHoldSubtasks(true);
    const registry = new DriverRegistry();
    registry.register(claude.driver);

    const worktreeManager = new WorktreeManager({ statePaths: paths });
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
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      userHomeDir: root,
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
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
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
        id: 'ws_lock',
        name: 'Lock WS',
        repoPath,
        defaultBranch: 'main',
      });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_lock',
        displayName: 'Lock Agent',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_lock',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Lock Planner',
        plannerAgentId: ag.id,
      }) as PlannerChannel;

      // (a) Concurrent approvePlan -> 1 succeeds, 1 rejects 409 INVALID_PLAN_STATUS
      const p1 = store.repos.executionPlans.create({
        id: 'plan_dup_app',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Dup Approve',
        summary: 'Concurrent approve',
        status: 'awaiting_approval',
      });
      store.repos.subtasks.create({
        id: 'st_dup_1',
        planId: p1.id,
        title: 'Task 1',
        prompt: 'Work',
        assigneeRosterId: ag.id,
      });

      const dupResults = await Promise.allSettled([
        planService.approvePlan(p1.id, { baselineMode: 'clean_head' }),
        planService.approvePlan(p1.id, { baselineMode: 'clean_head' }),
      ]);
      const fulfilled = dupResults.filter((r) => r.status === 'fulfilled');
      const rejected = dupResults.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(
        rejected[0]!.reason instanceof DaemonServiceError &&
          rejected[0]!.reason.statusCode === 409 &&
          rejected[0]!.reason.code === 'INVALID_PLAN_STATUS',
      );

      // (d) Concurrent pauseSubtask + cancelPlan -> deterministic cancelled state
      await waitUntil(() => claude.started.some((r) => r.sessionId.includes('st_dup_1')));
      const [pauseRes, cancelRes] = await Promise.allSettled([
        planService.pauseSubtask('st_dup_1'),
        planService.cancelPlan(p1.id, { cleanupWorktrees: true }),
      ]);
      assert.equal(cancelRes.status, 'fulfilled');
      if (pauseRes.status === 'rejected') {
        assert.ok(
          pauseRes.reason instanceof DaemonServiceError && pauseRes.reason.statusCode === 409,
        );
      }
      assert.equal(store.repos.executionPlans.findById(p1.id)?.status, 'cancelled');
      assert.equal(store.repos.subtasks.findById('st_dup_1')?.status, 'cancelled');

      // (b) Concurrent approvePlan + cancelPlan while createIntegrationWorktree is in flight
      const p2 = store.repos.executionPlans.create({
        id: 'plan_app_can',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Approve+Cancel',
        summary: 'Race check',
        status: 'awaiting_approval',
      });
      store.repos.subtasks.create({
        id: 'st_app_can_1',
        planId: p2.id,
        title: 'Task',
        prompt: 'Work',
        assigneeRosterId: ag.id,
      });

      let signalWtStarted!: () => void;
      const wtStarted = new Promise<void>((r) => {
        signalWtStarted = r;
      });
      let releaseWt!: () => void;
      const wtGate = new Promise<void>((r) => {
        releaseWt = r;
      });
      const origCreateWt = worktreeManager.createIntegrationWorktree.bind(worktreeManager);
      worktreeManager.createIntegrationWorktree = async (input) => {
        if (input.planId === p2.id) {
          signalWtStarted();
          await wtGate;
        }
        return origCreateWt(input);
      };

      const approvePromise = planService.approvePlan(p2.id, { baselineMode: 'clean_head' });
      await wtStarted;
      const cancelPromise = planService.cancelPlan(p2.id, { cleanupWorktrees: true });
      releaseWt();

      const [appR, canR] = await Promise.allSettled([approvePromise, cancelPromise]);
      assert.equal(appR.status, 'fulfilled');
      assert.equal(canR.status, 'fulfilled');
      assert.equal(store.repos.executionPlans.findById(p2.id)?.status, 'cancelled');
      const wtList = gitSync(repoPath, ['worktree', 'list', '--porcelain']);
      assert.equal(wtList.includes(p2.id), false);
      const branches = gitSync(repoPath, ['branch', '--list', `*${p2.id}*`]).trim();
      assert.equal(branches, '');

      // (c) Simulated DB failure inside approvePlan transaction rolls back integration worktree & branch
      worktreeManager.createIntegrationWorktree = origCreateWt;
      const p3 = store.repos.executionPlans.create({
        id: 'plan_tx_err',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Tx Rollback',
        summary: 'Rollback test',
        status: 'awaiting_approval',
      });
      const origTx = store.withTransaction.bind(store);
      store.withTransaction = ((fn: () => unknown) => {
        return origTx(() => {
          fn();
          throw new Error('SIMULATED_TX_FAILURE');
        });
      }) as typeof store.withTransaction;

      await assert.rejects(
        () => planService.approvePlan(p3.id, { baselineMode: 'clean_head' }),
        /SIMULATED_TX_FAILURE/,
      );
      store.withTransaction = origTx;
      assert.equal(store.repos.executionPlans.findById(p3.id)?.status, 'awaiting_approval');
      assert.equal(gitSync(repoPath, ['worktree', 'list', '--porcelain']).includes(p3.id), false);
      assert.equal(gitSync(repoPath, ['branch', '--list', `*${p3.id}*`]).trim(), '');
    } finally {
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('AUD-P2-03: pauseSubtask re-checks status after abort and rejects if subtask completed concurrently', async () => {
    const root = createTempDir('m5-p2-03-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

    const claude = makeControllableDriver('claude-code');
    claude.setHoldSubtasks(true);
    const registry = new DriverRegistry();
    registry.register(claude.driver);

    const worktreeManager = new WorktreeManager({ statePaths: paths });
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
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      userHomeDir: root,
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
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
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
        id: 'ws_p203',
        name: 'P2-03 WS',
        repoPath,
        defaultBranch: 'main',
      });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_p203',
        displayName: 'Exec',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_p203',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Planner',
        plannerAgentId: ag.id,
      }) as PlannerChannel;
      const plan = store.repos.executionPlans.create({
        id: 'plan_p203',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Pause Race Plan',
        summary: 'Race',
        status: 'awaiting_approval',
      });
      store.repos.subtasks.create({
        id: 'st_p203',
        planId: plan.id,
        title: 'Task',
        prompt: 'Work',
        assigneeRosterId: ag.id,
        allowPaths: ['src/app.ts'],
      });

      await planService.approvePlan(plan.id, { baselineMode: 'clean_head' });
      await waitUntil(() => claude.started.some((r) => r.sessionId.includes('st_p203')));

      // Intercept abortSubtaskExecution so the turn finishes with 'completed' just before abort takes effect.
      const origAbort = orchestrator.abortSubtaskExecution.bind(orchestrator);
      orchestrator.abortSubtaskExecution = async (subtaskId, mode) => {
        claude.finishHeld('st_p203', 'completed');
        await waitUntil(
          () => store.repos.subtasks.findById('st_p203')?.status === 'awaiting_review',
        );
        return origAbort(subtaskId, mode);
      };

      await assert.rejects(
        () => planService.pauseSubtask('st_p203'),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'INVALID_SUBTASK_STATUS',
      );
      assert.equal(store.repos.subtasks.findById('st_p203')?.status, 'awaiting_review');
    } finally {
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it(
    'AUD-P2-10 & AUD-P2-02: creates real PR against bare git remote + fake gh on PATH (no prCommandRunner mock) and enforces 409 WORKTREE_CLEANED',
    {
      skip:
        process.platform === 'win32'
          ? 'Requires POSIX executable script on PATH for execFile("gh")'
          : false,
    },
    async () => {
      const root = createTempDir('m5-p2-10-');
      const bareRemote = path.join(root, 'remote.git');
      gitSync(root, ['init', '--bare', bareRemote]);
      const repoPath = createGitRepo(root);
      gitSync(repoPath, ['remote', 'add', 'origin', bareRemote]);
      gitSync(repoPath, ['push', '-u', 'origin', 'main']);

      const fakeBinDir = path.join(root, 'fake-bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const ghLogPath = path.join(root, 'gh-invocations.json');
      const fakeGhPath = path.join(fakeBinDir, 'gh');
      fs.writeFileSync(
        fakeGhPath,
        `#!/usr/bin/env node
import fs from 'node:fs';
const logPath = process.env.FAKE_GH_LOG_FILE;
const entry = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  hasDaemonToken: Boolean(process.env.DAEMON_TOKEN || process.env.AGENT_DELEGATE_DAEMON_TOKEN),
  hasAgentDelegateEnv: Object.keys(process.env).some((k) => k.toUpperCase().startsWith('AGENT_DELEGATE_')),
};
fs.writeFileSync(logPath, JSON.stringify(entry), 'utf8');
process.stdout.write('https://github.com/acme/agent-delegate/pull/77\\n');
`,
        { encoding: 'utf8', mode: 0o755 },
      );
      fs.chmodSync(fakeGhPath, 0o755);

      const { paths, daemonToken } = initializeStateRoot(root);
      const store = new SqliteStore({ dbPath: ':memory:' });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });
      const claude = makeControllableDriver('claude-code');
      const registry = new DriverRegistry();
      registry.register(claude.driver);

      const worktreeManager = new WorktreeManager({ statePaths: paths });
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
        skillsIndexRepo: store.repos.skillsIndex,
        statePaths: paths,
        userHomeDir: root,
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
        eventBus,
        driverRunService: runs,
        mounter,
        worktreeManager,
        statePaths: paths,
        wakeupDebounceMs: 10,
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
        worktreeManager,
        orchestrator,
      });

      const origPath = process.env['PATH'] ?? '';
      const origGhLog = process.env['FAKE_GH_LOG_FILE'];
      const origAdToken = process.env['AGENT_DELEGATE_DAEMON_TOKEN'];
      try {
        process.env['PATH'] = `${fakeBinDir}${path.delimiter}${origPath}`;
        process.env['FAKE_GH_LOG_FILE'] = ghLogPath;
        process.env['AGENT_DELEGATE_DAEMON_TOKEN'] = daemonToken;

        const ws = store.repos.workspaces.create({
          id: 'ws_pr_real',
          name: 'Real PR WS',
          repoPath,
          defaultBranch: 'main',
        });
        const ag = store.repos.rosterAgents.create({
          id: 'ag_pr_real',
          displayName: 'Worker',
          adapterId: 'claude-code',
        });
        const ch = store.repos.channels.create({
          id: 'ch_pr_real',
          workspaceId: ws.id,
          type: 'planner',
          title: '# Real PR Planner',
          plannerAgentId: ag.id,
        }) as PlannerChannel;
        const plan = store.repos.executionPlans.create({
          id: 'plan_pr_real',
          workspaceId: ws.id,
          plannerChannelId: ch.id,
          plannerAgentId: ag.id,
          title: 'Real Bare Remote PR',
          summary: 'Verify real git push + gh CLI invocation',
          status: 'awaiting_approval',
        });
        store.repos.channels.update(ch.id, { activePlanId: plan.id });
        store.repos.subtasks.create({
          id: 'st_pr_real',
          planId: plan.id,
          title: 'Edit app',
          prompt: 'Edit src/app.ts',
          assigneeRosterId: ag.id,
          allowPaths: ['src/app.ts'],
        });

        await planService.approvePlan(plan.id, { baselineMode: 'clean_head' });
        await waitUntil(
          () => store.repos.subtasks.findById('st_pr_real')?.status === 'awaiting_review',
        );

        const plannerSession = {
          sessionId: 'pln_ch_pr_real_ag_pr_real',
          runId: 'r_pr',
          adapterId: 'claude-code' as const,
          token: 't',
          processRunId: null,
          workspaceId: ws.id,
          channelId: ch.id,
          subtaskId: null,
          agentId: ag.id,
          mcpSessionRole: 'planner' as const,
          abortController: new AbortController(),
        };
        await mcpTools.reviewSubtask(
          { subtaskId: 'st_pr_real', verdict: 'accept_and_merge' },
          plannerSession,
        );
        await mcpTools.submitFinalDelivery(
          { summary: 'Ready for PR', verificationNotes: 'Tests green' },
          plannerSession,
        );

        assert.equal(
          gitSync(repoPath, ['for-each-ref', 'refs/heads/integration/']).trim(),
          '',
          'detached HEAD workflow must not create refs/heads/integration/* branches during execution',
        );
        const intBranchSha = gitSync(repoPath, [
          'rev-parse',
          `refs/delegate/plans/${plan.id}/integration`,
        ]).trim();
        const prGate = await preparePlanGate(planService, plan.id);
        const prOut = await planService.createPlanPr(plan.id, {
          draft: true,
          cleanupWorktrees: true,
          ...prGate,
        });
        assert.equal(prOut.prUrl, 'https://github.com/acme/agent-delegate/pull/77');
        assert.equal(prOut.prNumber, 77);
        assert.equal(prOut.headBranch, `delegate/${plan.id}`);
        assert.equal(prOut.baseBranch, 'main');
        assert.equal(prOut.plan.integrationWorktreePath, null);
        assert.equal(prOut.plan.integrationBranch, null);

        // Verify bare remote received the on-demand delegate/<planId> PR branch at the exact commit SHA.
        const remoteRefs = gitSync(repoPath, [
          'ls-remote',
          '--heads',
          bareRemote,
          `delegate/${plan.id}`,
        ]).trim();
        assert.ok(
          remoteRefs.startsWith(intBranchSha),
          `Expected bare remote SHA ${intBranchSha}, got: ${remoteRefs}`,
        );

        // Verify fake gh invocation & scrubbed environment.
        const ghInv = JSON.parse(fs.readFileSync(ghLogPath, 'utf8')) as {
          argv: string[];
          cwd: string;
          hasDaemonToken: boolean;
          hasAgentDelegateEnv: boolean;
        };
        assert.equal(ghInv.cwd, fs.realpathSync(repoPath));
        assert.ok(ghInv.argv.includes('--draft'));
        assert.ok(ghInv.argv.includes('--head'));
        assert.ok(ghInv.argv.includes(`delegate/${plan.id}`));
        assert.equal(ghInv.hasDaemonToken, false);
        assert.equal(ghInv.hasAgentDelegateEnv, false);

        // Verify local worktree cleaned and getPlan reports integrationWorktree: null.
        const detailAfterClean = planService.getPlan(plan.id);
        assert.equal(detailAfterClean.integrationWorktree, null);

        // Subsequent getPlanDiff, mergePlan, and createPlanPr must fail with 409 WORKTREE_CLEANED.
        for (const op of [
          () => planService.getPlanDiff(plan.id),
          () => planService.mergePlan(plan.id),
          () => planService.createPlanPr(plan.id, {}),
        ]) {
          await assert.rejects(
            op,
            (err: unknown) =>
              err instanceof DaemonServiceError &&
              err.statusCode === 409 &&
              err.code === 'WORKTREE_CLEANED',
          );
        }
      } finally {
        process.env['PATH'] = origPath;
        if (origGhLog === undefined) {
          delete process.env['FAKE_GH_LOG_FILE'];
        } else {
          process.env['FAKE_GH_LOG_FILE'] = origGhLog;
        }
        if (origAdToken === undefined) {
          delete process.env['AGENT_DELEGATE_DAEMON_TOKEN'];
        } else {
          process.env['AGENT_DELEGATE_DAEMON_TOKEN'] = origAdToken;
        }
        planService.abortAll();
        await planService.whenIdle();
        await runs.disposeAll();
        mcpServer.close();
        broker.disposeAll();
        await eventBus.close();
        store.close();
      }
    },
  );

  it('AD-28 (P07): createPlanPr with cleanupWorktrees: false clears channel.activePlanId while retaining worktrees/diff/merge and allows channel deletion & Plan #2', async () => {
    const root = createTempDir('m5-p07-noclean-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

    const claude = makeControllableDriver('claude-code');
    const registry = new DriverRegistry();
    registry.register(claude.driver);

    const worktreeManager = new WorktreeManager({
      statePaths: paths,
      prCommandRunner: async (inv) => {
        if (inv.command === 'gh') {
          return { exitCode: 0, stdout: 'https://github.com/acme/repo/pull/55\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'pushed\n', stderr: '' };
      },
    });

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
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      userHomeDir: root,
      keepCompletedSessions: true,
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
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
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
      worktreeManager,
      orchestrator,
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
        id: 'ws_p07',
        name: 'P07 WS',
        repoPath,
        defaultBranch: 'main',
      });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_p07',
        displayName: 'Planner P07',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_p07',
        workspaceId: ws.id,
        type: 'planner',
        title: '# P07 Channel',
        plannerAgentId: ag.id,
      }) as PlannerChannel;

      const session = {
        sessionId: 'pln_ch_p07_ag_p07',
        runId: 'r_p07',
        adapterId: 'claude-code' as const,
        token: 't',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: ag.id,
        mcpSessionRole: 'planner' as const,
        abortController: new AbortController(),
      };

      const p1 = await mcpTools.proposePlan(
        {
          title: 'Plan #1',
          summary: 'First PR plan',
          subtasks: [
            {
              id: 'st_p07_1',
              title: 'Edit app',
              prompt: 'Edit src/app.ts',
              dependsOn: [],
              assigneeRosterId: ag.id,
              allowPaths: ['src/app.ts'],
              optional: false,
            },
          ],
        },
        session,
      );
      await planService.approvePlan(p1.planId, { baselineMode: 'clean_head' });
      await waitUntil(
        () => store.repos.subtasks.findById('st_p07_1')?.status === 'awaiting_review',
      );
      await mcpTools.reviewSubtask({ subtaskId: 'st_p07_1', verdict: 'accept_and_merge' }, session);
      await mcpTools.submitFinalDelivery({ summary: 'Done #1', verificationNotes: 'OK' }, session);

      const events: string[] = [];
      const unsub = eventBus.addListener((ev) => {
        if (ev.event_type === 'channel.updated') {
          events.push(ev.event_type);
        }
      });
      const p1Gate = await preparePlanGate(planService, p1.planId);
      const prRes = await planService.createPlanPr(p1.planId, {
        cleanupWorktrees: false,
        ...p1Gate,
      });
      unsub();

      assert.equal(prRes.prNumber, 55);
      assert.equal(prRes.prUrl, 'https://github.com/acme/repo/pull/55');
      assert.ok(prRes.plan.integrationWorktreePath !== null);
      assert.ok(prRes.plan.integrationBranch !== null);
      assert.equal((store.repos.channels.findById(ch.id) as PlannerChannel).activePlanId, null);
      assert.ok(events.includes('channel.updated'));

      // Plan #1's diff remains inspectable while worktrees are retained
      const diff1 = await planService.getPlanDiff(p1.planId);
      assert.deepEqual(
        diff1.files.map((f) => f.path),
        ['src/app.ts'],
      );

      // handleBeforeDeletePlannerChannel must not block on PR-delivered plan
      await planService.handleBeforeDeletePlannerChannel(
        store.repos.channels.findById(ch.id) as PlannerChannel,
      );

      // Plan #2 can be proposed & approved on the same channel without cleaning Plan #1's worktree
      const p2 = await mcpTools.proposePlan(
        {
          title: 'Plan #2',
          summary: 'Follow-up plan',
          subtasks: [
            {
              id: 'st_p07_2',
              title: 'Edit app again',
              prompt: 'Edit src/app.ts',
              dependsOn: [],
              assigneeRosterId: ag.id,
              allowPaths: ['src/app.ts'],
              optional: false,
            },
          ],
        },
        session,
      );
      assert.equal(
        (store.repos.channels.findById(ch.id) as PlannerChannel).activePlanId,
        p2.planId,
      );
      const approved2 = await planService.approvePlan(p2.planId, { baselineMode: 'clean_head' });
      assert.equal(approved2.plan.status, 'running');
      await waitUntil(
        () => store.repos.subtasks.findById('st_p07_2')?.status === 'awaiting_review',
      );

      // Plan #1 can still be merged independently using its retained integration worktree
      const merged1 = await planService.mergePlan(p1.planId, {
        strategy: 'squash',
        cleanupWorktrees: true,
        ...p1Gate,
      });
      assert.equal(merged1.plan.status, 'merged');
    } finally {
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('delivery review rerun/reassign: ready_to_merge reopens plan to running; terminal states stay rejected', async () => {
    const root = createTempDir('m5-delivery-rerun-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });
    const claude = makeControllableDriver('claude-code');
    claude.setHoldSubtasks(true);
    const registry = new DriverRegistry();
    registry.register(claude.driver);
    const worktreeManager = new WorktreeManager({ statePaths: paths });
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
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      userHomeDir: root,
      keepCompletedSessions: true,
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
      statePaths: paths,
      wakeupDebounceMs: 10,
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
        id: 'ws_delivery',
        name: 'Delivery WS',
        repoPath,
      });
      const ag1 = store.repos.rosterAgents.create({
        id: 'ag_delivery_1',
        displayName: 'Agent One',
        adapterId: 'claude-code',
      });
      const ag2 = store.repos.rosterAgents.create({
        id: 'ag_delivery_2',
        displayName: 'Agent Two',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_delivery',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Delivery',
        plannerAgentId: ag1.id,
      }) as PlannerChannel;
      store.repos.channels.update(ch.id, { activePlanId: null });

      const events: Array<{ event_type: string; payload: unknown }> = [];
      eventBus.addListener((ev) => {
        events.push({ event_type: ev.event_type, payload: ev.payload });
      });

      function createReadyPlan(
        id: string,
        subtaskId: string,
        status: 'ready_to_merge' | 'merged' | 'cancelled' | 'paused',
        subtaskStatus: 'failed' | 'merged',
      ) {
        const plan = store.repos.executionPlans.create({
          id,
          workspaceId: ws.id,
          plannerChannelId: ch.id,
          plannerAgentId: ag1.id,
          title: `Plan ${id}`,
          summary: 'Delivery review mutation test',
          status,
          approvedAt: '2026-01-01T00:00:00.000Z',
          deliverySummary: 'Old delivery summary',
          verificationNotes: 'Old verification notes',
        });
        store.repos.subtasks.create({
          id: subtaskId,
          planId: plan.id,
          title: `Subtask ${subtaskId}`,
          prompt: 'Run verification',
          assigneeRosterId: ag1.id,
          allowPaths: [],
          verifyCommand: 'pnpm test',
          status: subtaskStatus,
        });
        return plan;
      }

      // 1) continueSubtask from ready_to_merge reopens plan and reschedules the failed subtask.
      const p1 = createReadyPlan('plan_r1', 'st_fail_1', 'ready_to_merge', 'failed');
      const continued = await planService.continueSubtask('st_fail_1');
      assert.equal(continued.subtask.status, 'running');
      const freshP1 = store.repos.executionPlans.findById(p1.id);
      assert.equal(freshP1?.status, 'running');
      assert.equal(freshP1?.deliverySummary, null);
      assert.equal(freshP1?.verificationNotes, null);
      const p1Runs = store.repos.subtaskRuns.listBySubtask('st_fail_1');
      assert.equal(p1Runs.length, 1);
      assert.equal(p1Runs[0]?.attemptNumber, 1);
      assert.equal(p1Runs[0]?.status, 'running');
      assert.ok(
        events.some(
          (e) =>
            e.event_type === 'plan.status_changed' &&
            (e.payload as { planId?: string; previousStatus?: string; status?: string }).planId ===
              p1.id &&
            (e.payload as { previousStatus?: string }).previousStatus === 'ready_to_merge' &&
            (e.payload as { status?: string }).status === 'running',
        ),
      );
      assert.ok(
        events.some(
          (e) =>
            e.event_type === 'plan.updated' &&
            (e.payload as { plan?: { id?: string; status?: string } }).plan?.id === p1.id &&
            (e.payload as { plan?: { status?: string } }).plan?.status === 'running',
        ),
      );
      assert.ok(
        events.some(
          (e) =>
            e.event_type === 'subtask.status_changed' &&
            (e.payload as { planId?: string; previousStatus?: string }).planId === p1.id &&
            (e.payload as { previousStatus?: string }).previousStatus === 'failed',
        ),
      );

      // 2) reassignSubtask from ready_to_merge reopens plan, switches assignee, and auto-reruns.
      const p2 = createReadyPlan('plan_r2', 'st_reassign', 'ready_to_merge', 'failed');
      events.length = 0;
      const reassigned = await planService.reassignSubtask('st_reassign', {
        assigneeRosterId: ag2.id,
        keepChanges: true,
        feedback: 'Try the other executor',
      });
      assert.equal(reassigned.subtask.assigneeRosterId, ag2.id);
      assert.equal(reassigned.subtask.latestReviewFeedback, 'Try the other executor');
      assert.equal(reassigned.subtask.status, 'running');
      const freshP2 = store.repos.executionPlans.findById(p2.id);
      assert.equal(freshP2?.status, 'running');
      assert.equal(freshP2?.deliverySummary, null);
      assert.equal(freshP2?.verificationNotes, null);
      const p2Runs = store.repos.subtaskRuns.listBySubtask('st_reassign');
      assert.equal(p2Runs.length, 1);
      assert.equal(p2Runs[0]?.adapterId, 'claude-code');
      assert.ok(
        events.some(
          (e) =>
            e.event_type === 'plan.status_changed' &&
            (e.payload as { planId?: string; previousStatus?: string; status?: string }).planId ===
              p2.id &&
            (e.payload as { previousStatus?: string }).previousStatus === 'ready_to_merge' &&
            (e.payload as { status?: string }).status === 'running',
        ),
      );
      assert.ok(
        events.some(
          (e) =>
            e.event_type === 'plan.updated' &&
            (e.payload as { plan?: { id?: string; status?: string } }).plan?.id === p2.id &&
            (e.payload as { plan?: { status?: string } }).plan?.status === 'running',
        ),
      );

      // 3) Concurrent continue calls are serialized by withPlanLock: one succeeds, the other is rejected
      //    by subtask status (not double-scheduled).
      const p3 = createReadyPlan('plan_r3', 'st_conc', 'ready_to_merge', 'failed');
      const concurrent = await Promise.allSettled([
        planService.continueSubtask('st_conc'),
        planService.continueSubtask('st_conc'),
      ]);
      assert.equal(concurrent.filter((r) => r.status === 'fulfilled').length, 1);
      const rejected = concurrent.find((r) => r.status === 'rejected');
      assert.ok(rejected !== undefined && rejected.status === 'rejected');
      assert.ok(rejected.reason instanceof DaemonServiceError);
      assert.equal(rejected.reason.statusCode, 409);
      assert.equal(rejected.reason.code, 'INVALID_SUBTASK_STATUS');
      assert.equal(store.repos.subtaskRuns.listBySubtask('st_conc').length, 1);
      assert.equal(store.repos.executionPlans.findById(p3.id)?.status, 'running');

      // 4) Invalid subtask status must not reopen the plan.
      const p4 = createReadyPlan('plan_r4', 'st_merged', 'ready_to_merge', 'merged');
      await assert.rejects(
        () => planService.continueSubtask('st_merged'),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'INVALID_SUBTASK_STATUS',
      );
      await assert.rejects(
        () =>
          planService.reassignSubtask('st_merged', { assigneeRosterId: ag2.id, keepChanges: true }),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'INVALID_SUBTASK_STATUS',
      );
      assert.equal(store.repos.executionPlans.findById(p4.id)?.status, 'ready_to_merge');

      // 5) merged / cancelled plans keep rejecting mutable subtask operations with 409.
      for (const [planId, subtaskId, status] of [
        ['plan_merged_illegal', 'st_merged_illegal', 'merged'],
        ['plan_cancelled_illegal', 'st_cancelled_illegal', 'cancelled'],
      ] as const) {
        createReadyPlan(planId, subtaskId, status, 'failed');
        await assert.rejects(
          () => planService.continueSubtask(subtaskId),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 409 &&
            err.code === 'INVALID_PLAN_STATUS',
        );
        await assert.rejects(
          () =>
            planService.reassignSubtask(subtaskId, { assigneeRosterId: ag2.id, keepChanges: true }),
          (err: unknown) =>
            err instanceof DaemonServiceError &&
            err.statusCode === 409 &&
            err.code === 'INVALID_PLAN_STATUS',
        );
        assert.equal(store.repos.executionPlans.findById(planId)?.status, status);
      }

      // 6) Existing paused-plan semantics preserved: continue still 409, reassign stays paused status.
      const pPaused = createReadyPlan(
        'plan_paused_illegal',
        'st_paused_illegal',
        'paused',
        'failed',
      );
      await assert.rejects(
        () => planService.continueSubtask('st_paused_illegal'),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'INVALID_PLAN_STATUS',
      );
      const pausedReassign = await planService.reassignSubtask('st_paused_illegal', {
        assigneeRosterId: ag2.id,
        keepChanges: true,
      });
      assert.equal(pausedReassign.subtask.assigneeRosterId, ag2.id);
      assert.equal(pausedReassign.subtask.status, 'failed');
      assert.equal(store.repos.executionPlans.findById(pPaused.id)?.status, 'paused');
      assert.equal(store.repos.subtaskRuns.listBySubtask('st_paused_illegal').length, 0);
    } finally {
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });
});
