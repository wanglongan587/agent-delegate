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
  type PlannerChannel,
  ReviewSubtaskOutputSchema,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import {
  type ActiveMcpSession,
  McpPermissionServer,
} from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { defaultVerifyCommandRunner } from '../../adapters/git-overlay/verify-command-runner.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { initializeStateRoot } from '../../config/index.js';
import { DriverRunService } from '../runs/index.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import { PlanService } from './plan-service.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { finalizeLocalTier1PlansAfterWakeup } from './planner-post-turn-finalizer.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';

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
  gitSync(repoPath, ['config', 'user.name', 'Test User']);
  gitSync(repoPath, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

function makeFakeDriver(
  adapterId: AdapterId,
  onTurn?: (req: DriverTurnRequest) => Promise<{
    readonly text: string;
    readonly status?: DriverTurnResult['status'];
  }>,
): {
  readonly driver: AgentDriver;
  readonly started: DriverTurnRequest[];
} {
  const started: DriverTurnRequest[] = [];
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
      const turnNum = seq;
      const queue: CanonicalAgentEvent[] = [];
      let closed = false;
      let wake: (() => void) | null = null;
      let settled = false;
      let resolveResult!: (r: DriverTurnResult) => void;
      const result = new Promise<DriverTurnResult>((resolve) => {
        resolveResult = resolve;
      });

      const push = (ev: CanonicalAgentEvent) => {
        queue.push(ev);
        if (wake !== null) {
          const w = wake;
          wake = null;
          w();
        }
      };

      const finish = (text: string, status: DriverTurnResult['status'] = 'completed') => {
        if (settled) return;
        settled = true;
        const ts = new Date().toISOString();
        const nativeId = `nat_${adapterId}_${turnNum}`;
        if (status === 'completed') {
          push(
            createCanonicalEvent({
              type: 'text_delta',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              delta: text,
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
              message: `${status} turn`,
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
          text,
          durationMs: 1,
          exitCode: status === 'completed' ? 0 : 1,
          ...(status !== 'completed'
            ? {
                failureReason: status === 'aborted' ? 'aborted' : 'error',
                errorMessage: `${status} turn`,
              }
            : {}),
        });
      };

      void (async () => {
        push(
          createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: new Date().toISOString(),
            adapterId,
          }),
        );
        if (onTurn !== undefined) {
          const outcome = await onTurn(req);
          finish(outcome.text, outcome.status ?? 'completed');
        } else {
          finish(`Completed ${req.sessionId} #${turnNum}`);
        }
      })();

      async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
        let idx = 0;
        while (!closed || idx < queue.length) {
          if (idx < queue.length) {
            yield queue[idx++]!;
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
          finish('aborted', 'aborted');
        },
      };
    },
    async resolvePermission() {},
    async disposeSession() {},
  };

  return { driver, started };
}

async function waitUntil(pred: () => boolean, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

function makePlannerSession(input: {
  readonly sessionId: string;
  readonly runId: string;
  readonly token: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly agentId: string;
}): ActiveMcpSession {
  return {
    sessionId: input.sessionId,
    runId: input.runId,
    adapterId: 'claude-code',
    token: input.token,
    processRunId: null,
    workspaceId: input.workspaceId,
    channelId: input.channelId,
    subtaskId: null,
    agentId: input.agentId,
    mcpSessionRole: 'planner',
    abortController: new AbortController(),
  };
}

function createHarness(
  root: string,
  onTurn?: (req: DriverTurnRequest) => Promise<{
    readonly text: string;
    readonly status?: DriverTurnResult['status'];
  }>,
) {
  const { paths, daemonToken } = initializeStateRoot(root);
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
  const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });
  const fake = makeFakeDriver('claude-code', onTurn);
  const registry = new DriverRegistry();
  registry.register(fake.driver);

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
    statePaths: paths,
    wakeupDebounceMs: 10,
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
  });
  mcpServer.setPlannerToolHandlers(handlers);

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

  return {
    paths,
    store,
    eventBus,
    broker,
    mcpServer,
    runs,
    worktreeManager,
    orchestrator,
    handlers,
    planService,
    fake,
    async dispose() {
      orchestrator.abortAll();
      await orchestrator.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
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

describe('Verify bypass closure (PR-0C-2)', () => {
  it('Tier-1: fails plan and preserves awaiting_review when local Tier-1 subtask verifyCommand exits non-zero', async () => {
    const root = createTempDir('tier1-fail-');
    const repoPath = createGitRepo(root);
    const harness = createHarness(root, async (req) => {
      if (req.sessionId.startsWith('sub_') && req.cwd) {
        fs.writeFileSync(path.join(req.cwd, 'src', 'index.ts'), 'export const v = 2;\n', 'utf8');
      }
      return { text: 'Tier-1 turn complete' };
    });

    try {
      const ws = harness.store.repos.workspaces.create({
        id: 'ws_t1_fail',
        name: 'Tier1 Fail WS',
        repoPath,
      });
      const plannerAgent = harness.store.repos.rosterAgents.create({
        id: 'ag_pln_t1',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const execAgent = harness.store.repos.rosterAgents.create({
        id: 'ag_exec_t1',
        displayName: 'Executor',
        adapterId: 'claude-code',
      });
      const ch = harness.store.repos.channels.create({
        id: 'ch_t1_fail',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Tier1 Fail',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      const session = makePlannerSession({
        sessionId: 'pln_t1_fail',
        runId: 'run_t1_fail',
        token: 'tok-t1-fail',
        workspaceId: ws.id,
        channelId: ch.id,
        agentId: plannerAgent.id,
      });

      const delegated = await harness.handlers.delegateSubtask!(
        {
          title: 'Failing Verify Tier1',
          prompt: 'Edit src/index.ts',
          assigneeRosterId: execAgent.id,
          allowPaths: ['src/index.ts'],
          isolationPreference: 'local',
          verifyCommand: 'node -e "process.exit(2)"',
        },
        session,
      );

      await waitUntil(
        () =>
          harness.store.repos.executionPlans.findById(delegated.delegationId)?.status !== 'running',
      );

      const finalPlan = harness.store.repos.executionPlans.findById(delegated.delegationId)!;
      const finalSubtask = harness.store.repos.subtasks.findById(delegated.subtaskId)!;
      const runs = harness.store.repos.subtaskRuns.listBySubtask(delegated.subtaskId);
      const finalChannel = harness.store.repos.channels.findById(ch.id) as PlannerChannel;

      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.verifyExitCode, 2);
      assert.equal(finalSubtask.status, 'awaiting_review');
      assert.equal(finalPlan.status, 'failed');
      assert.equal(finalPlan.mergedAt, null);
      assert.equal(finalChannel.activePlanId, null);

      const events = harness.store.repos.eventsLog.listAfterSeq(0, { workspaceId: ws.id });
      const planFailedEv = events.find(
        (ev) =>
          ev.event_type === 'plan.status_changed' &&
          (ev.payload as { status?: string }).status === 'failed',
      );
      assert.ok(planFailedEv !== undefined, 'Expected plan.status_changed to failed event');
    } finally {
      await harness.dispose();
    }
  });

  it('Tier-1: fails plan when subtask has verifyCommand configured but latestRun is null', async () => {
    const root = createTempDir('tier1-unrun-');
    const repoPath = createGitRepo(root);
    const harness = createHarness(root);

    try {
      const ws = harness.store.repos.workspaces.create({
        id: 'ws_t1_unrun',
        name: 'Tier1 Unrun WS',
        repoPath,
      });
      const plannerAgent = harness.store.repos.rosterAgents.create({
        id: 'ag_pln_unrun',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const ch = harness.store.repos.channels.create({
        id: 'ch_t1_unrun',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Tier1 Unrun',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      const plan = harness.store.repos.executionPlans.create({
        id: 'plan_t1_unrun',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: plannerAgent.id,
        title: 'Unrun Verify Plan',
        summary: '[tier1] Unrun verify check',
        status: 'running',
      });
      harness.store.repos.channels.update(ch.id, { activePlanId: plan.id });
      const subtask = harness.store.repos.subtasks.create({
        id: 'st_t1_unrun',
        planId: plan.id,
        title: 'Subtask without run',
        prompt: 'Do work',
        assigneeRosterId: plannerAgent.id,
        verifyCommand: 'node -e "process.exit(0)"',
        status: 'awaiting_review',
      });

      const published: Array<{ event_type: string; payload: unknown }> = [];
      const ctx = {
        store: harness.store,
        executionPlansRepo: harness.store.repos.executionPlans,
        subtasksRepo: harness.store.repos.subtasks,
        subtaskRunsRepo: harness.store.repos.subtaskRuns,
        channelsRepo: harness.store.repos.channels,
        isSubtaskActive: () => false,
        now: () => '2026-12-28T04:20:00.000Z',
        safePublish: (ev: { event_type: string; payload: unknown }) => {
          published.push(ev);
        },
      } as unknown as Parameters<typeof finalizeLocalTier1PlansAfterWakeup>[0];

      const completed = finalizeLocalTier1PlansAfterWakeup(ctx, ch, 'Summary');
      assert.equal(completed, true);

      const freshPlan = harness.store.repos.executionPlans.findById(plan.id)!;
      const freshSubtask = harness.store.repos.subtasks.findById(subtask.id)!;
      const freshChannel = harness.store.repos.channels.findById(ch.id) as PlannerChannel;

      assert.equal(freshSubtask.status, 'awaiting_review');
      assert.equal(freshPlan.status, 'failed');
      assert.equal(freshPlan.mergedAt, null);
      assert.equal(freshChannel.activePlanId, null);
      assert.equal(
        published.some(
          (ev) =>
            ev.event_type === 'plan.status_changed' &&
            (ev.payload as { status?: string; reason?: string }).status === 'failed',
        ),
        true,
      );
    } finally {
      await harness.dispose();
    }
  });

  it('Tier-1: merges local Tier-1 plan when verifyCommand exits 0', async () => {
    const root = createTempDir('tier1-pass-');
    const repoPath = createGitRepo(root);
    const harness = createHarness(root, async (req) => {
      if (req.sessionId.startsWith('sub_') && req.cwd) {
        fs.writeFileSync(path.join(req.cwd, 'src', 'index.ts'), 'export const v = 3;\n', 'utf8');
      }
      return { text: 'Tier-1 pass complete' };
    });

    try {
      const ws = harness.store.repos.workspaces.create({
        id: 'ws_t1_pass',
        name: 'Tier1 Pass WS',
        repoPath,
      });
      const plannerAgent = harness.store.repos.rosterAgents.create({
        id: 'ag_pln_t1p',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const execAgent = harness.store.repos.rosterAgents.create({
        id: 'ag_exec_t1p',
        displayName: 'Executor',
        adapterId: 'claude-code',
      });
      const ch = harness.store.repos.channels.create({
        id: 'ch_t1_pass',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Tier1 Pass',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      const session = makePlannerSession({
        sessionId: 'pln_t1_pass',
        runId: 'run_t1_pass',
        token: 'tok-t1-pass',
        workspaceId: ws.id,
        channelId: ch.id,
        agentId: plannerAgent.id,
      });

      const delegated = await harness.handlers.delegateSubtask!(
        {
          title: 'Passing Verify Tier1',
          prompt: 'Edit src/index.ts',
          assigneeRosterId: execAgent.id,
          allowPaths: ['src/index.ts'],
          isolationPreference: 'local',
          verifyCommand: 'node -e "process.exit(0)"',
        },
        session,
      );

      await waitUntil(
        () =>
          harness.store.repos.executionPlans.findById(delegated.delegationId)?.status !== 'running',
      );

      const finalPlan = harness.store.repos.executionPlans.findById(delegated.delegationId)!;
      const finalSubtask = harness.store.repos.subtasks.findById(delegated.subtaskId)!;
      const finalChannel = harness.store.repos.channels.findById(ch.id) as PlannerChannel;

      assert.equal(finalSubtask.status, 'merged');
      assert.equal(finalPlan.status, 'merged');
      assert.notEqual(finalPlan.mergedAt, null);
      assert.equal(finalChannel.activePlanId, null);
    } finally {
      await harness.dispose();
    }
  });

  it('Tier-1: handles verifyCommand=null cleanly (merges on completed run, fails on failed run)', async () => {
    const root = createTempDir('tier1-nocmd-');
    const repoPath = createGitRepo(root);
    const harness = createHarness(root);

    try {
      const ws = harness.store.repos.workspaces.create({
        id: 'ws_t1_nocmd',
        name: 'Tier1 NoCmd WS',
        repoPath,
      });
      const plannerAgent = harness.store.repos.rosterAgents.create({
        id: 'ag_pln_nocmd',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const ch = harness.store.repos.channels.create({
        id: 'ch_t1_nocmd',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Tier1 NoCmd',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      const planFail = harness.store.repos.executionPlans.create({
        id: 'plan_t1_nocmd_fail',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: plannerAgent.id,
        title: 'NoCmd Failed Run',
        summary: '[tier1] NoCmd failed run',
        status: 'running',
      });
      const stFail = harness.store.repos.subtasks.create({
        id: 'st_t1_nocmd_fail',
        planId: planFail.id,
        title: 'Subtask failed run',
        prompt: 'Work',
        assigneeRosterId: plannerAgent.id,
        verifyCommand: null,
        status: 'awaiting_review',
      });
      harness.store.repos.subtaskRuns.create({
        id: 'sr_t1_nocmd_fail',
        subtaskId: stFail.id,
        attemptNumber: 1,
        adapterId: 'claude-code',
        status: 'failed',
        failureReason: 'error',
        errorMessage: 'run failed',
      });

      const ctx = {
        store: harness.store,
        executionPlansRepo: harness.store.repos.executionPlans,
        subtasksRepo: harness.store.repos.subtasks,
        subtaskRunsRepo: harness.store.repos.subtaskRuns,
        channelsRepo: harness.store.repos.channels,
        isSubtaskActive: () => false,
        now: () => '2026-12-28T04:21:00.000Z',
        safePublish: () => {},
      } as unknown as Parameters<typeof finalizeLocalTier1PlansAfterWakeup>[0];

      assert.equal(finalizeLocalTier1PlansAfterWakeup(ctx, ch, 'Summary'), true);
      assert.equal(harness.store.repos.executionPlans.findById(planFail.id)?.status, 'failed');
      assert.equal(harness.store.repos.subtasks.findById(stFail.id)?.status, 'awaiting_review');

      const planPass = harness.store.repos.executionPlans.create({
        id: 'plan_t1_nocmd_pass',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: plannerAgent.id,
        title: 'NoCmd Pass Run',
        summary: '[tier1] NoCmd pass run',
        status: 'running',
      });
      const stPass = harness.store.repos.subtasks.create({
        id: 'st_t1_nocmd_pass',
        planId: planPass.id,
        title: 'Subtask pass run',
        prompt: 'Work',
        assigneeRosterId: plannerAgent.id,
        verifyCommand: null,
        status: 'awaiting_review',
      });
      harness.store.repos.subtaskRuns.create({
        id: 'sr_t1_nocmd_pass',
        subtaskId: stPass.id,
        attemptNumber: 1,
        adapterId: 'claude-code',
        status: 'completed',
        verifyExitCode: null,
      });

      assert.equal(finalizeLocalTier1PlansAfterWakeup(ctx, ch, 'Summary'), true);
      assert.equal(harness.store.repos.executionPlans.findById(planPass.id)?.status, 'merged');
      assert.equal(harness.store.repos.subtasks.findById(stPass.id)?.status, 'merged');
    } finally {
      await harness.dispose();
    }
  });

  it('Tier-2 worktree plan: rejects accept_and_merge when verifyExitCode !== 0 or unrun, and allows after rerun passes', async () => {
    const root = createTempDir('tier2-wt-');
    const repoPath = createGitRepo(root);
    let failVerify = true;

    const harness = createHarness(root, async (req) => {
      if (req.sessionId.startsWith('sub_') && req.cwd) {
        const targetFile = path.join(req.cwd, 'src', 'index.ts');
        if (failVerify) {
          fs.writeFileSync(targetFile, 'export const v = 99; // broken\n', 'utf8');
        } else {
          fs.writeFileSync(targetFile, 'export const v = 42; // fixed\n', 'utf8');
        }
      }
      return { text: 'Subtask edit complete' };
    });

    try {
      const ws = harness.store.repos.workspaces.create({
        id: 'ws_t2_wt',
        name: 'Tier2 WT WS',
        repoPath,
      });
      const plannerAgent = harness.store.repos.rosterAgents.create({
        id: 'ag_pln_t2w',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const ch = harness.store.repos.channels.create({
        id: 'ch_t2_wt',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Tier2 WT',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      const session = makePlannerSession({
        sessionId: 'pln_t2_wt',
        runId: 'run_t2_wt',
        token: 'tok-t2-wt',
        workspaceId: ws.id,
        channelId: ch.id,
        agentId: plannerAgent.id,
      });

      const proposed = await harness.handlers.proposePlan(
        {
          title: 'Worktree Verify Gate Plan',
          summary: 'Verify gate on worktree subtask',
          subtasks: [
            {
              id: 'st_wt_verify',
              title: 'Verify Checked Subtask',
              prompt: 'Update src/index.ts',
              dependsOn: [],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
              optional: false,
              verifyCommand:
                "node -e \"const fs=require('fs'); process.exit(fs.readFileSync('src/index.ts','utf8').includes('fixed') ? 0 : 1)\"",
            },
            {
              id: 'st_wt_unrun',
              title: 'Unrun Verify Subtask',
              prompt: 'Wait',
              dependsOn: ['st_wt_verify'],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
              optional: false,
              verifyCommand: 'node -e "process.exit(0)"',
            },
          ],
        },
        session,
      );

      await harness.planService.approvePlan(proposed.planId, { baselineMode: 'clean_head' });
      await waitUntil(
        () => harness.store.repos.subtasks.findById('st_wt_verify')?.status === 'awaiting_review',
      );

      const planBefore = harness.store.repos.executionPlans.findById(proposed.planId)!;
      const integrationHeadBefore = gitSync(planBefore.integrationWorktreePath!, [
        'rev-parse',
        'HEAD',
      ]).trim();

      const runsAfterAttempt1 = harness.store.repos.subtaskRuns.listBySubtask('st_wt_verify');
      assert.equal(runsAfterAttempt1.length, 1);
      assert.equal(runsAfterAttempt1[0]!.verifyExitCode, 1);

      // RED counterexample: accept_and_merge must reject when verifyExitCode !== 0
      await assert.rejects(
        () =>
          harness.handlers.reviewSubtask(
            { subtaskId: 'st_wt_verify', verdict: 'accept_and_merge' },
            session,
          ),
        (err: unknown) => err instanceof Error && /verifyExitCode=1/i.test(err.message),
      );
      assert.equal(
        harness.store.repos.subtasks.findById('st_wt_verify')?.status,
        'awaiting_review',
      );
      assert.equal(
        gitSync(planBefore.integrationWorktreePath!, ['rev-parse', 'HEAD']).trim(),
        integrationHeadBefore,
      );

      // RED counterexample: accept_and_merge must reject when verifyCommand is configured and latestRun === null
      harness.store.repos.subtasks.update('st_wt_unrun', { status: 'awaiting_review' });
      await assert.rejects(
        () =>
          harness.handlers.reviewSubtask(
            { subtaskId: 'st_wt_unrun', verdict: 'accept_and_merge' },
            session,
          ),
        (err: unknown) => err instanceof Error && /has not run yet/i.test(err.message),
      );
      assert.equal(harness.store.repos.subtasks.findById('st_wt_unrun')?.status, 'awaiting_review');
      harness.store.repos.subtasks.update('st_wt_unrun', { status: 'pending' });

      // GREEN: request_changes -> rerun passes (verifyExitCode === 0) -> accept_and_merge succeeds
      failVerify = false;
      await harness.handlers.reviewSubtask(
        {
          subtaskId: 'st_wt_verify',
          verdict: 'request_changes',
          feedback: 'Fix src/index.ts so verify passes',
        },
        session,
      );
      await waitUntil(
        () =>
          harness.store.repos.subtaskRuns.listBySubtask('st_wt_verify').length === 2 &&
          harness.store.repos.subtasks.findById('st_wt_verify')?.status === 'awaiting_review',
      );
      const runsAfterAttempt2 = harness.store.repos.subtaskRuns.listBySubtask('st_wt_verify');
      assert.equal(runsAfterAttempt2[1]!.verifyExitCode, 0);

      const merged = ReviewSubtaskOutputSchema.parse(
        await harness.handlers.reviewSubtask(
          { subtaskId: 'st_wt_verify', verdict: 'accept_and_merge' },
          session,
        ),
      );
      assert.equal(merged.outcome, 'merged');
      assert.equal(merged.subtaskStatus, 'merged');
      assert.notEqual(
        gitSync(planBefore.integrationWorktreePath!, ['rev-parse', 'HEAD']).trim(),
        integrationHeadBefore,
      );
    } finally {
      await harness.dispose();
    }
  });

  it('Tier-2 local folder plan: rejects accept_and_merge when verifyExitCode !== 0 or unrun, and allows after passing run', async () => {
    const root = createTempDir('tier2-local-');
    const folderPath = path.join(root, 'local-folder');
    fs.mkdirSync(folderPath, { recursive: true });
    fs.writeFileSync(path.join(folderPath, 'note.txt'), 'initial\n', 'utf8');

    const harness = createHarness(root);

    try {
      const ws = harness.store.repos.workspaces.create({
        id: 'ws_t2_local',
        name: 'Tier2 Local WS',
        kind: 'folder',
        repoPath: folderPath,
      });
      const plannerAgent = harness.store.repos.rosterAgents.create({
        id: 'ag_pln_t2l',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const ch = harness.store.repos.channels.create({
        id: 'ch_t2_local',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Tier2 Local',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      const plan = harness.store.repos.executionPlans.create({
        id: 'plan_t2_local',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: plannerAgent.id,
        title: 'Local Folder Plan',
        summary: 'Tier-2 local folder plan',
        status: 'running',
      });
      harness.store.repos.channels.update(ch.id, { activePlanId: plan.id });

      const subtask = harness.store.repos.subtasks.create({
        id: 'st_local_1',
        planId: plan.id,
        title: 'Local Subtask',
        prompt: 'Edit note.txt',
        assigneeRosterId: plannerAgent.id,
        allowPaths: ['note.txt'],
        verifyCommand: 'node -e "process.exit(0)"',
        status: 'awaiting_review',
      });

      const session = makePlannerSession({
        sessionId: 'pln_t2_local',
        runId: 'run_t2_local',
        token: 'tok-t2-local',
        workspaceId: ws.id,
        channelId: ch.id,
        agentId: plannerAgent.id,
      });

      // RED 1: verifyCommand configured, latestRun === null
      await assert.rejects(
        () =>
          harness.handlers.reviewSubtask(
            { subtaskId: subtask.id, verdict: 'accept_and_merge' },
            session,
          ),
        (err: unknown) => err instanceof Error && /has not run yet/i.test(err.message),
      );
      assert.equal(harness.store.repos.subtasks.findById(subtask.id)?.status, 'awaiting_review');

      // RED 2: latestRun verifyExitCode === 1
      harness.store.repos.subtaskRuns.create({
        id: 'sr_local_1',
        subtaskId: subtask.id,
        attemptNumber: 1,
        adapterId: 'claude-code',
        status: 'completed',
        verifyExitCode: 1,
        verifyOutputTail: 'failed',
      });
      await assert.rejects(
        () =>
          harness.handlers.reviewSubtask(
            { subtaskId: subtask.id, verdict: 'accept_and_merge' },
            session,
          ),
        (err: unknown) => err instanceof Error && /verifyExitCode=1/i.test(err.message),
      );
      assert.equal(harness.store.repos.subtasks.findById(subtask.id)?.status, 'awaiting_review');

      // RED 3 (defensive): verifyCommand === null but latestRun status === 'failed'
      const subtaskNoCmd = harness.store.repos.subtasks.create({
        id: 'st_local_nocmd',
        planId: plan.id,
        title: 'Local Subtask No Cmd',
        prompt: 'Edit note.txt',
        assigneeRosterId: plannerAgent.id,
        verifyCommand: null,
        status: 'awaiting_review',
      });
      harness.store.repos.subtaskRuns.create({
        id: 'sr_local_nocmd_1',
        subtaskId: subtaskNoCmd.id,
        attemptNumber: 1,
        adapterId: 'claude-code',
        status: 'failed',
        failureReason: 'error',
        errorMessage: 'boom',
      });
      await assert.rejects(
        () =>
          harness.handlers.reviewSubtask(
            { subtaskId: subtaskNoCmd.id, verdict: 'accept_and_merge' },
            session,
          ),
        (err: unknown) => err instanceof Error && /latest run failed/i.test(err.message),
      );
      assert.equal(
        harness.store.repos.subtasks.findById(subtaskNoCmd.id)?.status,
        'awaiting_review',
      );

      // GREEN: attempt 2 passes with verifyExitCode === 0 -> accept_and_merge succeeds
      harness.store.repos.subtaskRuns.create({
        id: 'sr_local_2',
        subtaskId: subtask.id,
        attemptNumber: 2,
        adapterId: 'claude-code',
        status: 'completed',
        verifyExitCode: 0,
        verifyOutputTail: 'ok',
      });
      const merged = ReviewSubtaskOutputSchema.parse(
        await harness.handlers.reviewSubtask(
          { subtaskId: subtask.id, verdict: 'accept_and_merge' },
          session,
        ),
      );
      assert.equal(merged.outcome, 'merged');
      assert.equal(merged.mergedCommit, 'local');
      assert.equal(merged.subtaskStatus, 'merged');
    } finally {
      await harness.dispose();
    }
  });
});
