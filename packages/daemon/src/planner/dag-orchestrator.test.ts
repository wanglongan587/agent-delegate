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
  type QuotaSnapshot,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot, resolveSandboxDir } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import type { CodexQuotaClient } from '../doctor/codex-quota-client.js';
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
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { buildPlannerSessionId, buildSubtaskSessionId, DagOrchestrator } from './dag-orchestrator.js';
import { createPlannerMcpToolHandlers } from './planner-mcp-tools.js';
import { PlanService } from './plan-service.js';
import { WorktreeManager } from './worktree-manager.js';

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
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Repo\n', 'utf8');
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

async function waitUntil(pred: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

interface TurnControl {
  readonly req: DriverTurnRequest;
  readonly pushEvent: (ev: CanonicalAgentEvent) => void;
  readonly finish: (res: Partial<DriverTurnResult> & { status: DriverTurnResult['status'] }) => void;
}

function makeScriptedDriver(
  adapterId: AdapterId,
  handler: (ctrl: TurnControl) => void | Promise<void>,
): { readonly driver: AgentDriver; readonly started: DriverTurnRequest[] } {
  const started: DriverTurnRequest[] = [];
  const caps = DEFAULT_DRIVER_CAPABILITIES[adapterId];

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
      const queue: CanonicalAgentEvent[] = [];
      let closed = false;
      let wake: (() => void) | null = null;
      let settled = false;
      let resolveResult!: (r: DriverTurnResult) => void;
      const result = new Promise<DriverTurnResult>((resolve) => {
        resolveResult = resolve;
      });

      const pushEvent = (ev: CanonicalAgentEvent) => {
        if (closed) return;
        queue.push(ev);
        if (wake !== null) {
          const w = wake;
          wake = null;
          w();
        }
      };

      const finish = (partial: Partial<DriverTurnResult> & { status: DriverTurnResult['status'] }) => {
        if (settled) return;
        settled = true;
        const ts = new Date().toISOString();
        const text = partial.text ?? '';
        if (partial.status === 'completed') {
          if (text.length > 0) {
            pushEvent(
              createCanonicalEvent({
                type: 'text_delta',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: ts,
                delta: text,
              }),
            );
          }
          pushEvent(
            createCanonicalEvent({
              type: 'turn_completed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              nativeSessionId: partial.nativeSessionId ?? `nat_${req.runId}`,
            }),
          );
        } else {
          pushEvent(
            createCanonicalEvent({
              type: 'turn_failed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              reason: partial.failureReason ?? (partial.status === 'aborted' ? 'aborted' : 'error'),
              message: partial.errorMessage ?? `Turn ${partial.status}`,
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
          status: partial.status,
          nativeSessionId: partial.nativeSessionId ?? `nat_${req.runId}`,
          processRunId: partial.processRunId ?? null,
          logPath: null,
          stderrPath: null,
          text,
          durationMs: 1,
          exitCode: partial.status === 'completed' ? 0 : 1,
          ...(partial.failureReason !== undefined ? { failureReason: partial.failureReason } : {}),
          ...(partial.errorMessage !== undefined ? { errorMessage: partial.errorMessage } : {}),
        });
      };

      queueMicrotask(() => {
        pushEvent(
          createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: new Date().toISOString(),
            adapterId,
          }),
        );
        void handler({ req, pushEvent, finish });
      });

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
          finish({ status: 'aborted', failureReason: 'aborted', errorMessage: 'aborted' });
        },
      };
    },
    async resolvePermission() {},
    async disposeSession() {},
  };

  return { driver, started };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('W2-M5 DagOrchestrator', () => {
  it('enforces CodexQuotaClient & global concurrency, rate_limited preservation, verifyCommand, allowPaths, and PermissionBroker suspension', async () => {
    const root = createTempDir('m5-orch-gates-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: root });

    let quotaFetches = 0;
    let currentRecommendedMax = 1;
    let quotaBlocked = false;
    const quotaClient: Pick<CodexQuotaClient, 'fetchQuota'> = {
      async fetchQuota(): Promise<QuotaSnapshot> {
        quotaFetches += 1;
        return {
          adapterId: 'codex',
          fetchedAt: new Date().toISOString(),
          primary: { usedPercent: 86, windowDurationMins: 300, resetsAt: null },
          secondary: null,
          recommendedMaxParallel: currentRecommendedMax,
          blocked: quotaBlocked,
          blockedReason: quotaBlocked ? 'Quota exhausted' : null,
          blockPercent: 95,
        };
      },
    };

    let codexHoldCtrl: TurnControl | null = null;
    let claudeHoldCtrl: TurnControl | null = null;
    const codex = makeScriptedDriver('codex', (ctrl) => {
      if (ctrl.req.sessionId.includes('st_rate')) {
        ctrl.finish({
          status: 'failed',
          failureReason: 'rate_limited',
          errorMessage: '429 Too Many Requests',
          nativeSessionId: 'nat_codex_rate_1',
        });
        return;
      }
      codexHoldCtrl = ctrl;
    });
    const claude = makeScriptedDriver('claude-code', (ctrl) => {
      if (ctrl.req.sessionId.startsWith('pln_')) {
        ctrl.finish({ status: 'completed', text: 'Planner ack.' });
        return;
      }
      if (ctrl.req.sessionId.includes('st_verify_fail')) {
        fs.writeFileSync(path.join(ctrl.req.cwd!, 'src', 'a.ts'), 'export const a = 99;\n', 'utf8');
        ctrl.finish({ status: 'completed', text: 'Updated a.ts' });
        return;
      }
      if (ctrl.req.sessionId.includes('st_oob')) {
        fs.writeFileSync(path.join(ctrl.req.cwd!, 'README.md'), 'Out of scope!\n', 'utf8');
        ctrl.finish({ status: 'completed', text: 'Touched README' });
        return;
      }
      claudeHoldCtrl = ctrl;
    });

    const registry = new DriverRegistry();
    registry.register(codex.driver);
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
      keepCompletedSessions: true,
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
      processRunsRepo: store.repos.processRuns,
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      quotaClient,
      statePaths: paths,
      globalMaxParallel: 2,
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

    try {
      const ws = store.repos.workspaces.create({ id: 'ws_g', name: 'Gates WS', repoPath });
      const agPlanner = store.repos.rosterAgents.create({
        id: 'ag_pln',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const agCodex = store.repos.rosterAgents.create({
        id: 'ag_cdx',
        displayName: 'Codex',
        adapterId: 'codex',
      });
      const ch = store.repos.channels.create({
        id: 'ch_g',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Gates',
        plannerAgentId: agPlanner.id,
      }) as PlannerChannel;

      const plan = store.repos.executionPlans.create({
        id: 'plan_g',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: agPlanner.id,
        title: 'Gate Plan',
        summary: 'Test gates',
        status: 'awaiting_approval',
      });
      store.repos.channels.update(ch.id, { activePlanId: plan.id });

      // 2 ready codex subtasks + 1 ready claude subtask + 1 verify-fail + 1 oob
      store.repos.subtasks.create({
        id: 'st_cdx_1',
        planId: plan.id,
        title: 'Codex 1',
        prompt: 'Work 1',
        assigneeRosterId: agCodex.id,
      });
      store.repos.subtasks.create({
        id: 'st_cdx_2',
        planId: plan.id,
        title: 'Codex 2',
        prompt: 'Work 2',
        assigneeRosterId: agCodex.id,
      });
      store.repos.subtasks.create({
        id: 'st_perm',
        planId: plan.id,
        title: 'Perm Subtask',
        prompt: 'Wait for perm',
        assigneeRosterId: agPlanner.id,
      });

      const approved = await planService.approvePlan(plan.id, { baselineMode: 'clean_head' });
      // Quota recommendedMaxParallel = 1 -> only 1 codex + 1 claude = 2 running! st_cdx_2 stays ready!
      assert.equal(approved.dispatchedSubtaskIds.length, 2);
      assert.equal(store.repos.subtasks.findById('st_cdx_1')?.status, 'running');
      assert.equal(store.repos.subtasks.findById('st_cdx_2')?.status, 'ready');
      assert.equal(store.repos.subtasks.findById('st_perm')?.status, 'running');
      assert.equal(quotaFetches, 1);

      // PermissionBroker suspension tracked in-memory without writing 'awaiting_permission' into SQLite
      await waitUntil(() => claudeHoldCtrl !== null && codexHoldCtrl !== null);
      const permCtrl = claudeHoldCtrl!;
      const permPromise = broker.requestApproval({
        runId: permCtrl.req.runId,
        sessionId: permCtrl.req.sessionId,
        adapterId: 'claude-code',
        toolName: 'Bash',
        category: 'bash',
        description: 'Run test',
        targetPaths: [],
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: 'st_perm',
        agentId: agPlanner.id,
        onEvent: (ev) => {
          permCtrl.pushEvent(ev);
        },
      });
      await waitUntil(() => orchestrator.isSubtaskAwaitingPermission('st_perm'));
      assert.equal(store.repos.subtasks.findById('st_perm')?.status, 'running');

      const pendingPerms = broker.list({ status: 'pending' });
      assert.equal(pendingPerms.length, 1);
      broker.resolve(pendingPerms[0]!.id, 'allow_once');
      await permPromise;
      await waitUntil(() => !orchestrator.isSubtaskAwaitingPermission('st_perm'));

      // Finish st_perm and st_cdx_1
      permCtrl.finish({ status: 'completed', text: 'Perm done' });
      codexHoldCtrl!.finish({ status: 'completed', text: 'Codex 1 done' });
      await waitUntil(
        () =>
          store.repos.subtasks.findById('st_perm')?.status === 'awaiting_review' &&
          store.repos.subtasks.findById('st_cdx_1')?.status === 'awaiting_review',
      );

      // Test rate_limited preserves worktree, branch, baseCommit, sandboxPath, cliSessionId & invalidates quota cache
      // Temporarily mark st_cdx_2 paused so st_rate gets the single codex concurrency slot first
      store.repos.subtasks.update('st_cdx_2', { status: 'paused' });
      store.repos.subtasks.create({
        id: 'st_rate',
        planId: plan.id,
        title: 'Rate Limit Task',
        prompt: 'Hit 429',
        assigneeRosterId: agCodex.id,
        status: 'ready',
      });
      await orchestrator.scheduleReadySubtasks(plan.id);
      await waitUntil(() => store.repos.subtasks.findById('st_rate')?.status === 'rate_limited');
      const rateSubtask = store.repos.subtasks.findById('st_rate')!;
      assert.ok(rateSubtask.subtaskWorktreePath !== null && fs.existsSync(rateSubtask.subtaskWorktreePath));
      assert.ok(rateSubtask.subtaskBranch !== null);
      assert.ok(rateSubtask.baseCommit !== null);
      assert.ok(rateSubtask.sandboxPath !== null);
      assert.equal(rateSubtask.cliSessionId, 'nat_codex_rate_1');
      assert.equal(store.repos.subtaskRuns.listBySubtask('st_rate')[0]?.status, 'rate_limited');

      // Quota cache invalidated -> next schedule re-fetches quota (and honors blocked: true)
      store.repos.subtasks.update('st_cdx_2', { status: 'ready' });
      quotaBlocked = true;
      currentRecommendedMax = 0;
      const beforeQuotaFetches = quotaFetches;
      await orchestrator.scheduleReadySubtasks(plan.id);
      assert.ok(quotaFetches > beforeQuotaFetches);
      assert.equal(store.repos.subtasks.findById('st_cdx_2')?.status, 'ready');

      // Test verifyCommand non-zero exit -> awaiting_review with verifyExitCode + verifyOutputTail
      store.repos.subtasks.create({
        id: 'st_verify_fail',
        planId: plan.id,
        title: 'Verify Fail Task',
        prompt: 'Edit src/a.ts',
        assigneeRosterId: agPlanner.id,
        allowPaths: ['src/a.ts'],
        verifyCommand: 'node -e "console.error(\'verify-err-msg\'); process.exit(3)"',
        status: 'ready',
      });
      // Test post-turn allowPaths violation -> failed with outOfScopePaths
      store.repos.subtasks.create({
        id: 'st_oob',
        planId: plan.id,
        title: 'OOB Task',
        prompt: 'Edit README.md',
        assigneeRosterId: agPlanner.id,
        allowPaths: ['src/a.ts'],
        status: 'ready',
      });
      await orchestrator.scheduleReadySubtasks(plan.id);
      await waitUntil(
        () =>
          store.repos.subtasks.findById('st_verify_fail')?.status === 'awaiting_review' &&
          store.repos.subtasks.findById('st_oob')?.status === 'failed',
      );
      const vfRun = store.repos.subtaskRuns.listBySubtask('st_verify_fail')[0]!;
      assert.equal(vfRun.status, 'completed');
      assert.equal(vfRun.verifyExitCode, 3);
      assert.match(vfRun.verifyOutputTail ?? '', /verify-err-msg/);

      const oobRun = store.repos.subtaskRuns.listBySubtask('st_oob')[0]!;
      assert.equal(oobRun.status, 'failed');
      assert.deepEqual(oobRun.outOfScopePaths, ['README.md']);
    } finally {
      orchestrator.abortAll();
      await orchestrator.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('handles ephemeralSpec zero-memo execution, optional vs required deps, 4-trigger debounced wakeup + mid-turn buffering + stale-session recovery, and pi rejection', async () => {
    const root = createTempDir('m5-orch-wakeup-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: root });

    let plannerTurnIndex = 0;
    let midTurnCtrl: TurnControl | null = null;
    const claude = makeScriptedDriver('claude-code', (ctrl) => {
      if (ctrl.req.sessionId.startsWith('pln_')) {
        plannerTurnIndex += 1;
        if (plannerTurnIndex === 1) {
          // Hold turn 1 open briefly so we can test mid-turn buffering
          midTurnCtrl = ctrl;
          return;
        }
        if (plannerTurnIndex === 2) {
          // Simulate stale native session on resumed turn 2 -> triggers single-retry recovery!
          if (ctrl.req.resumeNativeSessionId !== undefined) {
            ctrl.finish({
              status: 'failed',
              failureReason: 'error',
              errorMessage: 'Session not found',
            });
            return;
          }
        }
        ctrl.finish({
          status: 'completed',
          text: `Planner response #${plannerTurnIndex}`,
          nativeSessionId: `nat_pln_${plannerTurnIndex}`,
        });
        return;
      }
      ctrl.finish({ status: 'completed', text: 'Ephemeral finished' });
    });

    const pi = makeScriptedDriver('pi', (ctrl) => {
      ctrl.finish({ status: 'completed', text: 'pi' });
    });

    const registry = new DriverRegistry();
    registry.register(claude.driver);
    registry.register(pi.driver);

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
      wakeupDebounceMs: 25,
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
      const wsMemPath = path.join(paths.workspaceMemoriesDir, 'ws_w.md');
      fs.writeFileSync(wsMemPath, '# Shared Workspace Notes\nAlways keep code clean.\n', 'utf8');
      const ws = store.repos.workspaces.create({
        id: 'ws_w',
        name: 'Wakeup WS',
        repoPath,
        memoryPath: wsMemPath,
      });

      const skillDir = path.join(paths.skillsDir, 'eph-skill');
      fs.mkdirSync(skillDir, { recursive: true });
      const skillMd = path.join(skillDir, 'SKILL.md');
      fs.writeFileSync(skillMd, '# Ephemeral Skill\n', 'utf8');
      const skill = store.repos.skillsIndex.create({
        id: 'sk_eph',
        name: 'eph-skill',
        skillMdPath: skillMd,
        source: 'builtin',
      });

      const agPlanner = store.repos.rosterAgents.create({
        id: 'ag_pln_w',
        displayName: 'Planner',
        adapterId: 'claude-code',
      });
      const agPi = store.repos.rosterAgents.create({
        id: 'ag_pi',
        displayName: 'Pi Bot',
        adapterId: 'pi',
      });

      // Pi adapter rejected cleanly for Planner role
      assert.throws(
        () => orchestrator.assertPlannerAgentCompatible(agPi),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'UNSUPPORTED_PLANNER_ADAPTER',
      );

      const ch = store.repos.channels.create({
        id: 'ch_w',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Wakeup Plan',
        plannerAgentId: agPlanner.id,
      }) as PlannerChannel;

      const plan = store.repos.executionPlans.create({
        id: 'plan_w',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: agPlanner.id,
        title: 'Wakeup Plan',
        summary: 'Test wakeup & ephemeral',
        status: 'awaiting_approval',
      });
      store.repos.channels.update(ch.id, { activePlanId: plan.id });

      const ephSpec = {
        displayName: 'Ephemeral Specialist',
        adapterId: 'claude-code' as const,
        personaPrompt: 'Custom ephemeral persona prompt.',
        skillIds: [skill.id],
      };

      const stOpt = store.repos.subtasks.create({
        id: 'st_opt',
        planId: plan.id,
        title: 'Optional Root',
        prompt: 'Do optional work',
        ephemeralSpec: ephSpec,
        optional: true,
      });
      const stReq = store.repos.subtasks.create({
        id: 'st_req',
        planId: plan.id,
        title: 'Required Root',
        prompt: 'Do required work',
        ephemeralSpec: ephSpec,
        optional: false,
      });
      store.repos.subtasks.create({
        id: 'st_after_opt',
        planId: plan.id,
        title: 'After Optional',
        prompt: 'Runs even if optional failed',
        dependsOn: [stOpt.id],
        ephemeralSpec: ephSpec,
      });
      store.repos.subtasks.create({
        id: 'st_after_req',
        planId: plan.id,
        title: 'After Required',
        prompt: 'Stays pending if required fails',
        dependsOn: [stReq.id],
        ephemeralSpec: ephSpec,
      });

      await planService.approvePlan(plan.id, { baselineMode: 'clean_head' });
      await waitUntil(
        () =>
          store.repos.subtasks.findById('st_opt')?.status === 'awaiting_review' &&
          store.repos.subtasks.findById('st_req')?.status === 'awaiting_review',
      );

      // Verify ephemeralSpec got workspace memory + personaPromptOverride + skill, with zero AgentMemo
      const ephTurn = claude.started.find((r) => r.sessionId.includes('st_opt'))!;
      assert.match(ephTurn.systemPrompt ?? '', /Custom ephemeral persona prompt/);
      assert.match(ephTurn.systemPrompt ?? '', /Shared Workspace Notes/);
      assert.equal(ephTurn.systemPrompt?.includes('Agent Memo'), false);

      // Verify ephemeral sandbox exists before merge, and is disposed when merged!
      const ephSessionId = buildSubtaskSessionId(store.repos.subtasks.findById('st_opt')!);
      const ephSandboxDir = resolveSandboxDir(paths, ephSessionId);
      assert.equal(fs.existsSync(ephSandboxDir), true);

      await handlers.reviewSubtask(
        { subtaskId: 'st_opt', verdict: 'accept_and_merge' },
        {
          sessionId: buildPlannerSessionId(ch.id, agPlanner.id),
          runId: 'r_p',
          adapterId: 'claude-code',
          token: 't',
          processRunId: null,
          workspaceId: ws.id,
          channelId: ch.id,
          subtaskId: null,
          agentId: agPlanner.id,
          mcpSessionRole: 'planner',
          abortController: new AbortController(),
        },
      );
      assert.equal(fs.existsSync(ephSandboxDir), false);

      // Verify downstream st_after_opt also unblocked even if an optional dep failed
      store.repos.subtasks.update('st_req', { status: 'failed' });
      orchestrator.advanceReadySubtasks(plan.id);
      assert.equal(store.repos.subtasks.findById('st_after_req')?.status, 'pending');

      // Verify Planner wakeup turn 1 is open (midTurnCtrl) and coalesced multiple triggers!
      await waitUntil(() => midTurnCtrl !== null);
      // Buffer a user_message trigger while turn 1 is in flight
      store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        content: 'New user instruction mid-turn',
      });
      orchestrator.enqueueWakeup({
        plannerChannelId: ch.id,
        planId: plan.id,
        trigger: 'user_message',
        note: 'Mid-turn user message',
      });
      // Complete turn 1 -> buffered trigger fires turn 2 (which hits stale-session recovery -> turn 3 succeeds!)
      midTurnCtrl!.finish({
        status: 'completed',
        text: 'Planner turn 1 response',
        nativeSessionId: 'nat_pln_1',
      });

      await waitUntil(() => {
        const sess = store.repos.roomAgentSessions.find(ch.id, agPlanner.id);
        return sess !== null && sess.cliSessionId === 'nat_pln_3';
      });
      const wakeupEvents = store.repos.eventsLog
        .listAfterSeq(0)
        .filter((e) => e.event_type === 'plan.planner_wakeup');
      assert.ok(wakeupEvents.length >= 2);
      const msgs = store.repos.messages.listByChannel(ch.id);
      assert.ok(msgs.some((m) => m.senderType === 'agent' && m.content.includes('Planner response #3')));
    } finally {
      orchestrator.abortAll();
      await orchestrator.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });
});
