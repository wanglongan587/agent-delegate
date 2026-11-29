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
  type GroupRoom,
  PlanDetailResponseSchema,
  type PlannerChannel,
  SubtaskLogsResponseSchema,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot, resolveRunLogPaths } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { CodexQuotaClient } from '../doctor/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../drivers/core/event-stream.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../drivers/core/types.js';
import { DeltaEnvelopeRunner, GroupRouter, GroupService, RequirementExtractor } from '../group/index.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import { createPlannerMcpToolHandlers } from './planner-mcp-tools.js';
import { PlanService } from './plan-service.js';
import { type PrCommandInvocation, WorktreeManager } from './worktree-manager.js';

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
            fs.writeFileSync(path.join(req.cwd, 'src', 'app.ts'), `export const app = ${idx + 10};\n`, 'utf8');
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
          ...(status !== 'completed' ? { failureReason: status === 'aborted' ? 'aborted' : 'error', errorMessage: `Turn ${status}` } : {}),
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
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: root });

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

      const logsRes = SubtaskLogsResponseSchema.parse(planService.getSubtaskLogs('st_1', { tailLines: 10 }));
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
      await mcpTools.reviewSubtask({ subtaskId: 'st_1', verdict: 'accept_and_merge' }, plannerSession);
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
      const prOut = await planService.createPlanPr(plan.id, { draft: true, cleanupWorktrees: false });
      assert.equal(prOut.prNumber, 42);
      assert.equal(prInvocations.length, 2);

      // mergePlan fails with 409 DIRTY_WORKING_TREE while main repo has uncommitted README.md; clean it & merge!
      await assert.rejects(
        () => planService.mergePlan(plan.id),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'DIRTY_WORKING_TREE',
      );

      gitSync(repoPath, ['checkout', '--', 'README.md']);
      const merged = await planService.mergePlan(plan.id, { strategy: 'merge_commit', cleanupWorktrees: true });
      assert.equal(merged.plan.status, 'merged');
      assert.equal(fs.existsSync(approved.integrationWorktree.worktreePath), false);
      assert.equal((store.repos.channels.findById(ch.id) as PlannerChannel).activePlanId, null);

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
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: root });

    const claude = makeControllableDriver('claude-code');
    const registry = new DriverRegistry();
    registry.register(claude.driver);

    const runs = new DriverRunService({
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
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        messagesRepo: store.repos.messages,
        driverRunService: runs,
        statePaths: paths,
      }),
      router: new GroupRouter({ driverRunService: runs, doctorService: doctor, statePaths: paths }),
      onPlannerMessage: (input) => planService.handlePlannerMessage(input),
      onBeforeDeletePlannerChannel: (ch) => planService.handleBeforeDeletePlannerChannel(ch),
    });

    const extractor = new RequirementExtractor({
      store,
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      messagesRepo: store.repos.messages,
      requirementCardsRepo: store.repos.requirementCards,
      rosterAgentsRepo: store.repos.rosterAgents,
      eventBus,
      onPlannerHandoff: (input) => planService.handlePlannerHandoff(input),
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
      const room = groups.createChannel(ws.id, {
        type: 'group',
        title: 'Design Room',
      }) as GroupRoom;
      store.repos.messages.create({
        channelId: room.id,
        senderType: 'user',
        content: 'Decision: implement auth module.',
      });

      // 1. User message on planner channel triggers Planner wakeup
      const postRes = await groups.postMessage(plannerCh.id, { content: 'Start planning!' });
      assert.equal(postRes.triggeredTurnLoop, true);
      await waitUntil(() => claude.started.some((r) => r.sessionId.startsWith('pln_')));

      // 2. Synchronous RequirementExtractor.handoff with startPlannerTurn: true triggers wakeup
      const card = await extractor.extract(room.id);
      const countBeforeHandoff = claude.started.length;
      const handoffRes = extractor.handoff(card.id, {
        targetPlannerChannelId: plannerCh.id,
        startPlannerTurn: true,
      });
      assert.equal(handoffRes.card.status, 'handed_off');
      await waitUntil(() => claude.started.length > countBeforeHandoff);

      // 3. Deleting planner channel while active plan exists -> 409 CHANNEL_IN_USE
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
});
