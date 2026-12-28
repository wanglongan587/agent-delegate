import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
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
  type PlannerChannel,
  type QuotaSnapshot,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot, resolveSessionOverlayDir } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import type { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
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
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../runs/index.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { MAX_AUTO_VERIFY_FAILURES } from '../../domain/plan/dag-reducer.js';
import {
  buildPlannerSessionId,
  buildSubtaskSessionId,
  PLANNER_NO_REPO_NOTICE_CODE,
} from './dag-orchestrator-types.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import { reconcileInterruptedChannelRunsOnStartup } from '../../composition/startup-run-reconciler.js';
import { SkillService } from '../../adapters/local-fs/skill-service.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { PlanService } from './plan-service.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';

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

async function waitUntil(pred: () => boolean, timeoutMs = 20_000): Promise<void> {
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
  readonly finish: (
    res: Partial<DriverTurnResult> & { status: DriverTurnResult['status'] },
  ) => void;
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

      const finish = (
        partial: Partial<DriverTurnResult> & { status: DriverTurnResult['status'] },
      ) => {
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
              ...(partial.durationMs !== undefined ? { durationMs: partial.durationMs } : {}),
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
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  }
});

describe('W2-M5 DagOrchestrator', () => {
  it('enforces CodexQuotaClient & global concurrency, rate_limited preservation, verifyCommand, allowPaths, and PermissionBroker suspension', async () => {
    const root = createTempDir('m5-orch-gates-');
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
      quotaClient,
      statePaths: paths,
      globalMaxParallel: 2,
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

      // Temporarily mark st_cdx_2 paused BEFORE st_cdx_1 finishes so AUD-P1-02 auto-reschedule
      // does not immediately dispatch st_cdx_2 ahead of st_rate.
      store.repos.subtasks.update('st_cdx_2', { status: 'paused' });

      // Finish st_perm and st_cdx_1
      permCtrl.finish({ status: 'completed', text: 'Perm done' });
      codexHoldCtrl!.finish({ status: 'completed', text: 'Codex 1 done' });
      await waitUntil(
        () =>
          store.repos.subtasks.findById('st_perm')?.status === 'awaiting_review' &&
          store.repos.subtasks.findById('st_cdx_1')?.status === 'awaiting_review',
      );

      // Test rate_limited preserves worktree, branch, baseCommit, sandboxPath, cliSessionId & invalidates quota cache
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
      assert.ok(
        rateSubtask.subtaskWorktreePath !== null && fs.existsSync(rateSubtask.subtaskWorktreePath),
      );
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
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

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
      const ephSandboxDir = resolveSessionOverlayDir(paths, ephSessionId);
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
      assert.ok(
        msgs.some((m) => m.senderType === 'agent' && m.content.includes('Planner response #3')),
      );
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

  it('AUD-P1-02: automatically reschedules same-plan & cross-plan ready subtasks when globalMaxParallel: 1 slot frees, and wakes on future resetsAt', async () => {
    const root = createTempDir('m5-p1-02-');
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

    const startedOrder: string[] = [];
    const heldHandles = new Map<string, () => void>();
    const makeGateDriver = (adapterId: AdapterId): AgentDriver => ({
      adapterId,
      capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
      async probe() {
        return {
          adapterId,
          installed: true,
          executablePath: `/bin/fake-${adapterId}`,
          version: '1.0.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
        };
      },
      startTurn(req): DriverTurnHandle {
        startedOrder.push(req.sessionId);
        let wake: (() => void) | null = null;
        let closed = false;
        let resolveRes!: (r: DriverTurnResult) => void;
        const result = new Promise<DriverTurnResult>((r) => {
          resolveRes = r;
        });
        const queue: CanonicalAgentEvent[] = [];
        const finish = (status: DriverTurnResult['status'] = 'completed') => {
          if (closed) return;
          const ts = new Date().toISOString();
          if (status === 'completed') {
            queue.push(
              createCanonicalEvent({
                type: 'turn_completed',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: ts,
                nativeSessionId: `nat_${req.sessionId}`,
              }),
            );
          } else {
            queue.push(
              createCanonicalEvent({
                type: 'turn_failed',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: ts,
                reason: 'aborted',
                message: 'aborted',
              }),
            );
          }
          closed = true;
          wake?.();
          resolveRes({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId,
            status,
            nativeSessionId: `nat_${req.sessionId}`,
            processRunId: null,
            logPath: null,
            stderrPath: null,
            text: 'done',
            durationMs: 1,
            exitCode: status === 'completed' ? 0 : 1,
          });
        };
        queueMicrotask(() => {
          queue.push(
            createCanonicalEvent({
              type: 'turn_started',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: new Date().toISOString(),
              adapterId,
            }),
          );
          wake?.();
          heldHandles.set(req.sessionId, () => finish('completed'));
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
    });

    const registry = new DriverRegistry();
    registry.register(makeGateDriver('claude-code'));
    registry.register(makeGateDriver('codex'));

    let codexBlocked = false;
    let resetsAtIso = new Date(Date.now() + 80).toISOString();
    const quotaClient: Pick<CodexQuotaClient, 'fetchQuota'> = {
      async fetchQuota(): Promise<QuotaSnapshot> {
        return {
          adapterId: 'codex',
          fetchedAt: new Date().toISOString(),
          primary: {
            windowDurationMins: 300,
            usedPercent: codexBlocked ? 98 : 10,
            resetsAt: resetsAtIso,
          },
          secondary: null,
          recommendedMaxParallel: codexBlocked ? 0 : 2,
          blocked: codexBlocked,
          blockPercent: 95,
        };
      },
    };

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
      quotaClient,
      statePaths: paths,
      globalMaxParallel: 1,
      quotaCacheTtlMs: 0,
      wakeupDebounceMs: 5,
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_q1',
        name: 'Queue WS',
        repoPath,
        defaultBranch: 'main',
      });
      const agClaude = store.repos.rosterAgents.create({
        id: 'ag_q_claude',
        displayName: 'Claude',
        adapterId: 'claude-code',
      });
      const agCodex = store.repos.rosterAgents.create({
        id: 'ag_q_codex',
        displayName: 'Codex',
        adapterId: 'codex',
      });
      const ch1 = store.repos.channels.create({
        id: 'ch_q1',
        workspaceId: ws.id,
        type: 'planner',
        title: '# P1',
        plannerAgentId: agClaude.id,
      }) as PlannerChannel;
      const ch2 = store.repos.channels.create({
        id: 'ch_q2',
        workspaceId: ws.id,
        type: 'planner',
        title: '# P2',
        plannerAgentId: agClaude.id,
      }) as PlannerChannel;

      const int1 = await worktreeManager.createIntegrationWorktree({ planId: 'plan_q1', repoPath });
      const int2 = await worktreeManager.createIntegrationWorktree({ planId: 'plan_q2', repoPath });
      const plan1 = store.repos.executionPlans.create({
        id: 'plan_q1',
        workspaceId: ws.id,
        plannerChannelId: ch1.id,
        plannerAgentId: agClaude.id,
        title: 'Plan Q1',
        summary: 'Same plan queue',
        status: 'running',
        targetBranch: 'main',
        baseRef: int1.baseCommit,
        baselineMode: 'clean_head',
        integrationBranch: int1.integrationBranch,
        integrationWorktreePath: int1.integrationWorktreePath,
      });
      const plan2 = store.repos.executionPlans.create({
        id: 'plan_q2',
        workspaceId: ws.id,
        plannerChannelId: ch2.id,
        plannerAgentId: agClaude.id,
        title: 'Plan Q2',
        summary: 'Cross plan queue',
        status: 'running',
        targetBranch: 'main',
        baseRef: int2.baseCommit,
        baselineMode: 'clean_head',
        integrationBranch: int2.integrationBranch,
        integrationWorktreePath: int2.integrationWorktreePath,
      });

      store.repos.subtasks.create({
        id: 'st_q1_a',
        planId: plan1.id,
        title: 'Q1 A',
        prompt: 'Work A',
        assigneeRosterId: agClaude.id,
        status: 'ready',
      });
      store.repos.subtasks.create({
        id: 'st_q1_b',
        planId: plan1.id,
        title: 'Q1 B',
        prompt: 'Work B',
        assigneeRosterId: agClaude.id,
        status: 'ready',
      });
      store.repos.subtasks.create({
        id: 'st_q2_c',
        planId: plan2.id,
        title: 'Q2 C',
        prompt: 'Work C',
        assigneeRosterId: agClaude.id,
        status: 'ready',
      });

      // Only 1 subtask starts initially due to globalMaxParallel: 1.
      const firstBatch = await orchestrator.scheduleReadySubtasks(plan1.id);
      assert.deepEqual(firstBatch, ['st_q1_a']);
      await waitUntil(() => heldHandles.size === 1);

      // Finish st_q1_a -> .finally() automatically dispatches st_q1_b without manual scheduleReadySubtasks!
      const sidA = [...heldHandles.keys()].find((k) => k.includes('st_q1_a'))!;
      heldHandles.get(sidA)!();
      heldHandles.delete(sidA);
      await waitUntil(() => startedOrder.some((s) => s.includes('st_q1_b')));

      // Finish st_q1_b -> .finally() automatically dispatches cross-plan st_q2_c!
      await waitUntil(() => [...heldHandles.keys()].some((k) => k.includes('st_q1_b')));
      const sidB = [...heldHandles.keys()].find((k) => k.includes('st_q1_b'))!;
      heldHandles.get(sidB)!();
      heldHandles.delete(sidB);
      await waitUntil(() => startedOrder.some((s) => s.includes('st_q2_c')));
      await waitUntil(() => [...heldHandles.keys()].some((k) => k.includes('st_q2_c')));
      const sidC = [...heldHandles.keys()].find((k) => k.includes('st_q2_c'))!;
      heldHandles.get(sidC)!();
      heldHandles.delete(sidC);

      // Verify resetsAt timer auto-reschedules blocked Codex subtask after resetsAt passes.
      codexBlocked = true;
      resetsAtIso = new Date(Date.now() + 250).toISOString();
      store.repos.subtasks.create({
        id: 'st_q2_codex',
        planId: plan2.id,
        title: 'Codex Queued',
        prompt: 'Work Codex',
        assigneeRosterId: agCodex.id,
        status: 'ready',
      });
      const blockedDispatch = await orchestrator.scheduleReadySubtasks(plan2.id);
      assert.deepEqual(blockedDispatch, []);

      // Unblock quota cleanly before timer fires at +250ms (even under Windows load).
      await new Promise((r) => setTimeout(r, 40));
      codexBlocked = false;
      await waitUntil(() => startedOrder.some((s) => s.includes('st_q2_codex')), 6000);
      await waitUntil(() => [...heldHandles.keys()].some((k) => k.includes('st_q2_codex')));
      const sidCodex = [...heldHandles.keys()].find((k) => k.includes('st_q2_codex'))!;
      heldHandles.get(sidCodex)!();
      heldHandles.delete(sidCodex);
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

  it('AUD-P1-01d: prevents startingSubtasks/createSubtaskWorktree vs cancelPlan and pauseSubtask races without orphan worktrees or runs', async () => {
    const root = createTempDir('dag-p1-01d-');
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

    const startedSessionIds: string[] = [];
    const { driver } = makeScriptedDriver('claude-code', (ctrl) => {
      startedSessionIds.push(ctrl.req.sessionId);
      ctrl.finish({ status: 'completed', text: 'Done', nativeSessionId: 'nat_p1_01d' });
    });
    const registry = new DriverRegistry();
    registry.register(driver);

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

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_sr',
        name: 'Start Race WS',
        repoPath,
        defaultBranch: 'main',
        worktreeInitHook: 'node -e "setTimeout(()=>{}, 300)"',
      });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_sr',
        displayName: 'Exec',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_sr',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Start Race Planner',
        plannerAgentId: ag.id,
      }) as PlannerChannel;

      // Scenario 1 (AUD-P1-01d-cancel): scheduleAllRunningPlans() in createSubtaskWorktree raced with cancelPlan
      const intCancel = await worktreeManager.createIntegrationWorktree({
        planId: 'plan_sr_cancel',
        repoPath,
      });
      const planCancel = store.repos.executionPlans.create({
        id: 'plan_sr_cancel',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Cancel Start Race',
        summary: 'Race during startingSubtasks',
        status: 'running',
        targetBranch: 'main',
        baseRef: intCancel.baseCommit,
        baselineMode: 'clean_head',
        integrationBranch: intCancel.integrationBranch,
        integrationWorktreePath: intCancel.integrationWorktreePath,
      });
      store.repos.subtasks.create({
        id: 'st_sr_1',
        planId: planCancel.id,
        title: 'Merged Dep',
        prompt: 'Already merged',
        assigneeRosterId: ag.id,
        status: 'merged',
      });
      store.repos.subtasks.create({
        id: 'st_sr_2',
        planId: planCancel.id,
        title: 'Slow Worktree Subtask',
        prompt: 'Should cancel cleanly',
        dependsOn: ['st_sr_1'],
        assigneeRosterId: ag.id,
        status: 'ready',
      });

      const schedCancelPromise = orchestrator.scheduleAllRunningPlans();
      await waitUntil(() => orchestrator.isSubtaskActive('st_sr_2'));
      const cancelRes = await planService.cancelPlan(planCancel.id, { cleanupWorktrees: true });
      await schedCancelPromise;
      await orchestrator.whenIdle();

      assert.equal(cancelRes.plan.status, 'cancelled');
      assert.equal(store.repos.executionPlans.findById(planCancel.id)?.status, 'cancelled');
      assert.equal(store.repos.subtasks.findById('st_sr_2')?.status, 'cancelled');
      assert.equal(store.repos.subtaskRuns.listBySubtask('st_sr_2').length, 0);
      assert.equal(startedSessionIds.filter((s) => s.includes('st_sr_2')).length, 0);
      assert.equal(
        gitSync(repoPath, ['worktree', 'list', '--porcelain']).includes(planCancel.id),
        false,
      );
      assert.equal(gitSync(repoPath, ['branch', '--list', `*${planCancel.id}*`]).trim(), '');

      // Scenario 2 (AUD-P1-01d-pause): scheduleAllRunningPlans() in createSubtaskWorktree raced with pauseSubtask
      const intPause = await worktreeManager.createIntegrationWorktree({
        planId: 'plan_sr_pause',
        repoPath,
      });
      const planPause = store.repos.executionPlans.create({
        id: 'plan_sr_pause',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Pause Start Race',
        summary: 'Race during startingSubtasks',
        status: 'running',
        targetBranch: 'main',
        baseRef: intPause.baseCommit,
        baselineMode: 'clean_head',
        integrationBranch: intPause.integrationBranch,
        integrationWorktreePath: intPause.integrationWorktreePath,
      });
      store.repos.subtasks.create({
        id: 'st_sp_1',
        planId: planPause.id,
        title: 'Merged Dep',
        prompt: 'Already merged',
        assigneeRosterId: ag.id,
        status: 'merged',
      });
      store.repos.subtasks.create({
        id: 'st_sp_2',
        planId: planPause.id,
        title: 'Slow Worktree Subtask',
        prompt: 'Should pause cleanly',
        dependsOn: ['st_sp_1'],
        assigneeRosterId: ag.id,
        status: 'ready',
      });

      const schedPausePromise = orchestrator.scheduleAllRunningPlans();
      await waitUntil(() => orchestrator.isSubtaskActive('st_sp_2'));
      const pauseRes = await planService.pauseSubtask('st_sp_2', {});
      await schedPausePromise;
      await orchestrator.whenIdle();

      assert.equal(pauseRes.subtask.status, 'paused');
      assert.equal(store.repos.subtasks.findById('st_sp_2')?.status, 'paused');
      assert.equal(store.repos.subtaskRuns.listBySubtask('st_sp_2').length, 0);
      assert.equal(startedSessionIds.filter((s) => s.includes('st_sp_2')).length, 0);
      assert.equal(
        gitSync(repoPath, ['worktree', 'list', '--porcelain']).includes('st_sp_2'),
        false,
      );
      assert.equal(gitSync(repoPath, ['branch', '--list', '*st_sp_2*']).trim(), '');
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

  it('M2: persists cliSessionId on aborted direct/planner turn for abort_resume steering and serializes direct vs wakeup turns on same channel', async () => {
    const root = createTempDir('m2-orch-serial-');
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
    const registry = new DriverRegistry();

    let inFlightCount = 0;
    let maxConcurrent = 0;
    let firstCtrl: TurnControl | null = null;
    let turnIdx = 0;

    const pi = makeScriptedDriver('pi', (ctrl) => {
      turnIdx += 1;
      inFlightCount += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlightCount);
      if (turnIdx === 1) {
        firstCtrl = ctrl;
        return;
      }
      inFlightCount -= 1;
      ctrl.finish({
        status: 'completed',
        text: `Resumed with: ${ctrl.req.prompt}`,
        nativeSessionId: `nat_resumed_${turnIdx}`,
      });
    });

    // Override abort on turn 1 so it returns a nativeSessionId as fake-pi does when interrupted
    const origStartTurn = pi.driver.startTurn.bind(pi.driver);
    pi.driver.startTurn = (req) => {
      const handle = origStartTurn(req);
      const origAbort = handle.abort.bind(handle);
      handle.abort = async () => {
        if (firstCtrl && firstCtrl.req.runId === req.runId) {
          inFlightCount -= 1;
          firstCtrl.finish({
            status: 'aborted',
            failureReason: 'aborted',
            errorMessage: 'aborted for steer',
            nativeSessionId: 'pi_aborted_sess_1',
          });
          return;
        }
        await origAbort();
      };
      return handle;
    };

    const claude = makeScriptedDriver('claude-code', (ctrl) => {
      inFlightCount += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlightCount);
      setTimeout(() => {
        inFlightCount -= 1;
        ctrl.finish({ status: 'completed', text: 'Orchestrator turn' });
      }, 20);
    });

    registry.register(pi.driver);
    registry.register(claude.driver);

    const worktreeManager = new WorktreeManager({ statePaths: paths });
    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => '',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      processRunsRepo: store.repos.processRuns,
      statePaths: paths,
      env: process.env,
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
      processRunsRepo: store.repos.processRuns,
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
      isStoreOpen: () => store.isOpen,
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_ser',
        name: 'Serial WS',
        repoPath,
        defaultBranch: 'main',
      });
      const spec = store.repos.rosterAgents.create({
        id: 'ag_pi_ser',
        displayName: 'Pi Spec',
        adapterId: 'pi',
        canDelegate: false,
      });
      const orch = store.repos.rosterAgents.create({
        id: 'ag_orch_ser',
        displayName: 'Orch',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const ch = store.repos.channels.create({
        id: 'ch_ser',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Serial Thread',
        plannerAgentId: orch.id,
        defaultRoleId: spec.id,
        isolationMode: 'local',
      }) as PlannerChannel;

      const msg1 = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Initial prompt',
      });

      orchestrator.enqueueDirectSpecialistTurn({ channel: ch, agent: spec, message: msg1 });
      await waitUntil(() => firstCtrl !== null);

      // Abort turn 1 -> must persist nativeSessionId='pi_aborted_sess_1'
      await orchestrator.abortPlannerChannel(ch.id);
      const savedSession = store.repos.roomAgentSessions.find(ch.id, spec.id);
      assert.equal(savedSession?.cliSessionId, 'pi_aborted_sess_1');

      // Resume turn 2 AND concurrently enqueue an orchestrator wakeup on the same channel -> must serialize (maxConcurrent === 1)
      const msg2 = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Steered follow-up',
        metadata: { steered: true },
      });
      orchestrator.enqueueDirectSpecialistTurn({ channel: ch, agent: spec, message: msg2 });
      orchestrator.enqueueWakeup({
        plannerChannelId: ch.id,
        trigger: 'user_message',
        plannerAgentIdOverride: orch.id,
        note: 'Follow-up planner check',
        immediate: true,
      });

      await waitUntil(() => store.repos.messages.listByChannel(ch.id).length === 4);
      await orchestrator.whenIdle();

      assert.equal(maxConcurrent, 1);
      assert.equal(pi.started[1]?.resumeNativeSessionId, 'pi_aborted_sess_1');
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

  it('AD-28 (P07): enforces MAX_AUTO_VERIFY_FAILURES = 5 consecutive verify failures before transitioning subtask to actionable failed state', async () => {
    assert.equal(MAX_AUTO_VERIFY_FAILURES, 5);
    const root = createTempDir('dag-ad28-verify-cap-');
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

    let attemptCount = 0;
    let allowVerifyPass = false;
    const { driver } = makeScriptedDriver('claude-code', (ctrl) => {
      if (ctrl.req.sessionId.startsWith('sub_')) {
        attemptCount += 1;
        // Write src/a.ts inside worktree; create verify-ok.txt only once allowVerifyPass is true.
        if (ctrl.req.cwd) {
          fs.writeFileSync(
            path.join(ctrl.req.cwd, 'src', 'a.ts'),
            `export const a = ${attemptCount};\n`,
            'utf8',
          );
          if (allowVerifyPass) {
            fs.writeFileSync(path.join(ctrl.req.cwd, 'verify-ok.txt'), 'ok\n', 'utf8');
          }
        }
        ctrl.finish({
          status: 'completed',
          text: `Attempt #${attemptCount}`,
          nativeSessionId: `nat_cap_${attemptCount}`,
        });
        return;
      }
      ctrl.finish({ status: 'completed', text: 'Planner ack' });
    });

    const registry = new DriverRegistry();
    registry.register(driver);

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
        id: 'ws_cap',
        name: 'Cap WS',
        repoPath,
        defaultBranch: 'main',
      });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_cap',
        displayName: 'Cap Agent',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_cap',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Cap Channel',
        plannerAgentId: ag.id,
      }) as PlannerChannel;

      const integ = await worktreeManager.createIntegrationWorktree({
        planId: 'plan_cap',
        repoPath,
      });
      const plan = store.repos.executionPlans.create({
        id: 'plan_cap',
        workspaceId: ws.id,
        plannerChannelId: ch.id,
        plannerAgentId: ag.id,
        title: 'Verify Cap Plan',
        summary: 'Verify retry limit enforcement',
        status: 'running',
        targetBranch: 'main',
        baseRef: integ.baseCommit,
        baselineMode: 'clean_head',
        integrationBranch: integ.integrationBranch,
        integrationWorktreePath: integ.integrationWorktreePath,
      });
      store.repos.channels.update(ch.id, { activePlanId: plan.id });

      store.repos.subtasks.create({
        id: 'st_cap',
        planId: plan.id,
        title: 'Flaky Verify Task',
        prompt: 'Create verify-ok.txt',
        assigneeRosterId: ag.id,
        allowPaths: ['src/a.ts', 'verify-ok.txt'],
        verifyCommand:
          "node -e \"const fs = require('fs'); if (!fs.existsSync('verify-ok.txt')) { console.error('missing verify-ok'); process.exit(2); }\"",
        status: 'ready',
      });

      const plannerSession = {
        sessionId: buildPlannerSessionId(ch.id, ag.id),
        runId: 'run_cap_pln',
        adapterId: 'claude-code' as const,
        token: 'tok',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: ag.id,
        mcpSessionRole: 'planner' as const,
        abortController: new AbortController(),
      };

      await orchestrator.scheduleReadySubtasks(plan.id);

      // Attempts 1..4 fail verify -> transition to awaiting_review so planner can request_changes
      for (let attempt = 1; attempt < MAX_AUTO_VERIFY_FAILURES; attempt += 1) {
        await waitUntil(
          () =>
            store.repos.subtaskRuns.listBySubtask('st_cap').length === attempt &&
            store.repos.subtasks.findById('st_cap')?.status === 'awaiting_review',
        );
        const run = store.repos.subtaskRuns.listBySubtask('st_cap')[attempt - 1]!;
        assert.equal(run.status, 'completed');
        assert.equal(run.verifyExitCode, 2);

        const reviewRes = await mcpTools.reviewSubtask(
          {
            subtaskId: 'st_cap',
            verdict: 'request_changes',
            feedback: `Fix verify attempt ${attempt}`,
          },
          plannerSession,
        );
        assert.equal(reviewRes.outcome, 'scheduled_changes');
      }

      // Attempt 5 (MAX_AUTO_VERIFY_FAILURES) fails verify -> transitions cleanly to 'failed' instead of awaiting_review
      await waitUntil(
        () =>
          store.repos.subtaskRuns.listBySubtask('st_cap').length === MAX_AUTO_VERIFY_FAILURES &&
          store.repos.subtasks.findById('st_cap')?.status === 'failed',
      );
      const fifthSubtask = store.repos.subtasks.findById('st_cap')!;
      assert.equal(fifthSubtask.status, 'failed');
      const fifthRun =
        store.repos.subtaskRuns.listBySubtask('st_cap')[MAX_AUTO_VERIFY_FAILURES - 1]!;
      assert.equal(fifthRun.status, 'failed');
      assert.equal(fifthRun.verifyExitCode, 2);
      assert.match(fifthRun.verifyOutputTail ?? '', /missing verify-ok/);
      assert.match(fifthRun.errorMessage ?? '', /5 consecutive times/);

      // Planner review_subtask('request_changes') is now rejected on 'failed' subtask
      await assert.rejects(
        () =>
          mcpTools.reviewSubtask(
            {
              subtaskId: 'st_cap',
              verdict: 'request_changes',
              feedback: 'Should be blocked by cap',
            },
            plannerSession,
          ),
        /while in status "failed"/,
      );

      // Manual recovery via PlanService.continueSubtask resets the consecutive failure budget:
      // Attempt 6 failing verify enters 'awaiting_review' instead of immediately failing, and Attempt 7 passes.
      await planService.continueSubtask('st_cap', { feedback: 'Manual retry after 5 failures' });
      await waitUntil(
        () =>
          store.repos.subtaskRuns.listBySubtask('st_cap').length === 6 &&
          store.repos.subtasks.findById('st_cap')?.status === 'awaiting_review',
      );
      const sixthRun = store.repos.subtaskRuns.listBySubtask('st_cap')[5]!;
      assert.equal(sixthRun.status, 'completed');
      assert.equal(sixthRun.verifyExitCode, 2);

      allowVerifyPass = true;
      await mcpTools.reviewSubtask(
        {
          subtaskId: 'st_cap',
          verdict: 'request_changes',
          feedback: 'Now fix verify-ok.txt on attempt 7',
        },
        plannerSession,
      );
      await waitUntil(
        () =>
          store.repos.subtaskRuns.listBySubtask('st_cap').length === 7 &&
          store.repos.subtasks.findById('st_cap')?.status === 'awaiting_review',
      );
      const seventhRun = store.repos.subtaskRuns.listBySubtask('st_cap')[6]!;
      assert.equal(seventhRun.status, 'completed');
      assert.equal(seventhRun.verifyExitCode, 0);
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

  it('AD-23 (C03): persists workTraceSteps, inspectedFiles, and changedFiles on direct specialist and planner wakeup agent messages', async () => {
    const root = createTempDir('m4-ad23-trace-');
    const repoPath = createGitRepo(root);
    fs.writeFileSync(path.join(repoPath, 'a.txt'), 'QA-READ-741\n', 'utf8');
    fs.writeFileSync(path.join(repoPath, 'b.txt'), 'QA-BASE\n', 'utf8');
    gitSync(repoPath, ['add', '-A']);
    gitSync(repoPath, ['commit', '-m', 'seed a and b']);

    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

    let turnCounter = 0;
    const { driver } = makeScriptedDriver('pi', (ctrl) => {
      turnCounter += 1;
      const ts = new Date().toISOString();
      const pointer = { filePath: path.join(root, 'agent.jsonl'), byteOffset: 0, byteLength: 10 };
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'thinking_delta',
          runId: ctrl.req.runId,
          sessionId: ctrl.req.sessionId,
          timestamp: ts,
          delta: 'QA-THINK-STEP-1',
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_started',
          runId: ctrl.req.runId,
          sessionId: ctrl.req.sessionId,
          timestamp: ts,
          toolCallId: `tc_read_${turnCounter}`,
          toolName: 'read',
          category: 'read',
          input: { path: path.join(repoPath, 'a.txt') },
          rawPointer: pointer,
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_finished',
          runId: ctrl.req.runId,
          sessionId: ctrl.req.sessionId,
          timestamp: ts,
          toolCallId: `tc_read_${turnCounter}`,
          toolName: 'read',
          category: 'read',
          isError: false,
          rawPointer: pointer,
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_started',
          runId: ctrl.req.runId,
          sessionId: ctrl.req.sessionId,
          timestamp: ts,
          toolCallId: `tc_write_${turnCounter}`,
          toolName: 'write',
          category: 'edit',
          input: { path: path.join(repoPath, 'b.txt'), content: 'QA-B-WRITE-741' },
          rawPointer: pointer,
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_finished',
          runId: ctrl.req.runId,
          sessionId: ctrl.req.sessionId,
          timestamp: ts,
          toolCallId: `tc_write_${turnCounter}`,
          toolName: 'write',
          category: 'edit',
          isError: false,
          rawPointer: pointer,
        }),
      );
      ctrl.finish({
        status: 'completed',
        text: `Trace reply #${turnCounter}`,
        nativeSessionId: `nat_trace_${turnCounter}`,
      });
    });

    const { driver: claudeDriver } = makeScriptedDriver('claude-code', (ctrl) => {
      const ts = new Date().toISOString();
      const pointer = { filePath: path.join(root, 'planner.jsonl'), byteOffset: 0, byteLength: 10 };
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'thinking_delta',
          runId: ctrl.req.runId,
          sessionId: ctrl.req.sessionId,
          timestamp: ts,
          delta: 'Planner reasoning',
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_started',
          runId: ctrl.req.runId,
          sessionId: ctrl.req.sessionId,
          timestamp: ts,
          toolCallId: 'tc_pln_read',
          toolName: 'read',
          category: 'read',
          input: { path: path.join(repoPath, 'src', 'a.ts') },
          rawPointer: pointer,
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_finished',
          runId: ctrl.req.runId,
          sessionId: ctrl.req.sessionId,
          timestamp: ts,
          toolCallId: 'tc_pln_read',
          toolName: 'read',
          category: 'read',
          isError: false,
          rawPointer: pointer,
        }),
      );
      ctrl.finish({
        status: 'completed',
        text: 'Planner trace reply',
        nativeSessionId: 'nat_pln_trace',
      });
    });

    const registry = new DriverRegistry();
    registry.register(driver);
    registry.register(claudeDriver);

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
      wakeupDebounceMs: 5,
      getLastTurnChangedFiles: async ({ roleCode }) => [
        {
          path: 'b.txt',
          status: 'modified',
          added: 1,
          removed: 1,
          ...(roleCode ? { roleCode } : {}),
        },
      ],
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_ad23',
        name: 'AD23 WS',
        repoPath,
        defaultBranch: 'main',
        kind: 'git',
      });
      const piAgent = store.repos.rosterAgents.create({
        id: 'ag_ad23_pi',
        displayName: 'Pi Direct',
        adapterId: 'pi',
        monogram: 'PI',
        canDelegate: false,
      });
      const plannerAgent = store.repos.rosterAgents.create({
        id: 'ag_ad23_pln',
        displayName: 'Planner',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const directChannel = store.repos.channels.create({
        id: 'ch_ad23_dir',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Direct Thread',
        defaultRoleId: piAgent.id,
        isolationMode: 'local',
      }) as PlannerChannel;
      const plannerChannel = store.repos.channels.create({
        id: 'ch_ad23_pln',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Planner Thread',
        plannerAgentId: plannerAgent.id,
        isolationMode: 'local',
      }) as PlannerChannel;

      const uMsg = store.repos.messages.create({
        channelId: directChannel.id,
        senderType: 'user',
        content: 'Inspect a.txt and edit b.txt',
      });
      orchestrator.enqueueDirectSpecialistTurn({
        channel: directChannel,
        agent: piAgent,
        message: uMsg,
      });

      await waitUntil(() =>
        store.repos.messages.listByChannel(directChannel.id).some((m) => m.senderType === 'agent'),
      );
      const directAgentMsg = store.repos.messages
        .listByChannel(directChannel.id)
        .find((m) => m.senderType === 'agent')!;

      assert.equal(directAgentMsg.metadata.thinking, 'QA-THINK-STEP-1');
      assert.deepEqual(directAgentMsg.metadata.inspectedFiles, ['a.txt']);
      assert.deepEqual(directAgentMsg.metadata.workTraceSteps, [
        { kind: 'read', text: 'read a.txt' },
        { kind: 'edit', text: 'write b.txt' },
      ]);
      assert.deepEqual(directAgentMsg.metadata.changedFiles, [
        { path: 'b.txt', status: 'modified', added: 1, removed: 1, roleCode: 'PI' },
      ]);

      // Verify planner wakeup also persists workTraceSteps & inspectedFiles
      store.repos.messages.create({
        channelId: plannerChannel.id,
        senderType: 'user',
        content: 'Inspect src/a.ts',
      });
      orchestrator.enqueueWakeup({
        plannerChannelId: plannerChannel.id,
        trigger: 'user_message',
        immediate: true,
      });
      await waitUntil(() =>
        store.repos.messages.listByChannel(plannerChannel.id).some((m) => m.senderType === 'agent'),
      );
      const plnAgentMsg = store.repos.messages
        .listByChannel(plannerChannel.id)
        .find((m) => m.senderType === 'agent')!;
      assert.equal(plnAgentMsg.metadata.thinking, 'Planner reasoning');
      assert.deepEqual(plnAgentMsg.metadata.inspectedFiles, ['src/a.ts']);
      assert.deepEqual(plnAgentMsg.metadata.workTraceSteps, [
        { kind: 'read', text: 'read src/a.ts' },
      ]);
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

  it('AD-31 (A01): SkillService toggles enabled and DriverRunService skips disabled skills', async () => {
    const root = createTempDir('m4-ad31-a01-');
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

    const { driver, started } = makeScriptedDriver('claude-code', (ctrl) => {
      ctrl.finish({ status: 'completed', text: 'ok', nativeSessionId: 'nat_a01' });
    });
    const registry = new DriverRegistry();
    registry.register(driver);

    const autoSyncedSkillIds: string[] = [];
    const skillService = new SkillService({
      statePaths: paths,
      skillsRepo: store.repos.skillsIndex,
      rosterRepo: store.repos.rosterAgents,
      withTransaction: store.withTransaction.bind(store),
      eventBus,
      userHomeDir: root,
      onSkillChanged: (skill) => {
        autoSyncedSkillIds.push(skill.id);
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
    });

    try {
      const sEnabled = skillService.createSkill({
        name: 'enabled-skill',
        description: 'Enabled',
        contentMarkdown: '# Enabled',
      });
      const sDisabled = skillService.createSkill({
        name: 'disabled-skill',
        description: 'Disabled',
        contentMarkdown: '# Disabled',
      });
      assert.equal(sEnabled.enabled, true);
      assert.equal(sDisabled.enabled, true);

      const toggledOff = skillService.updateSkill(sDisabled.id, { enabled: false });
      assert.equal(toggledOff.enabled, false);
      assert.equal(store.repos.skillsIndex.findById(sDisabled.id)?.enabled, false);
      assert.deepEqual(autoSyncedSkillIds, [sEnabled.id, sDisabled.id]);
      skillService.updateSkill(sDisabled.id, { description: 'Disabled updated' });
      assert.deepEqual(autoSyncedSkillIds, [sEnabled.id, sDisabled.id]);

      const agent = store.repos.rosterAgents.create({
        id: 'ag_a01',
        displayName: 'Agent A01',
        adapterId: 'claude-code',
        skillIds: [sEnabled.id, sDisabled.id],
      });

      const created = await runs.create({
        rosterAgentId: agent.id,
        prompt: 'Test skills',
        skillIds: [sDisabled.id],
      });
      await runs.waitForRun(created.runId);
      assert.equal(started.length, 1);
      assert.equal(started[0]!.skillPaths?.length, 1);
      assert.match(started[0]!.skillPaths![0]!, /enabled-skill/);

      const toggledOn = skillService.updateSkill(sDisabled.id, { enabled: true });
      assert.equal(toggledOn.enabled, true);
      assert.deepEqual(autoSyncedSkillIds, [sEnabled.id, sDisabled.id, sDisabled.id]);
    } finally {
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('AD-04: reconcileInterruptedChannelRunsOnStartup terminates leftover non-plan process_runs and emits terminal events idempotently', async () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_ad04', name: 'AD04 WS' });
      const chDir = store.repos.channels.create({
        id: 'ch_ad04_dir',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Direct AD04',
      });
      const chGrp = store.repos.channels.create({
        id: 'ch_ad04_grp',
        workspaceId: ws.id,
        type: 'group',
        title: 'Group AD04',
      });

      store.repos.processRuns.create({
        id: 'run_ad04_dir',
        backend: 'process_group',
        status: 'running',
        command: ['node', '-e', 'setInterval(()=>{},1000)'],
        cwd: process.cwd(),
        logPath: '/tmp/dir.jsonl',
        stderrPath: '/tmp/dir.err',
      });
      store.repos.processRuns.create({
        id: 'run_ad04_grp',
        backend: 'process_group',
        status: 'stopping',
        stopRequested: true,
        command: ['node', '-e', 'setInterval(()=>{},1000)'],
        cwd: process.cwd(),
        logPath: '/tmp/grp.jsonl',
        stderrPath: '/tmp/grp.err',
      });

      eventBus.publish({
        event_type: 'run.starting',
        workspace_id: ws.id,
        channel_id: chDir.id,
        run_id: 'run_ad04_dir',
        payload: {
          runId: 'run_ad04_dir',
          sessionId: 'dir_sess_1',
          adapterId: 'pi',
          status: 'starting',
        },
      });
      eventBus.publishCanonicalAgentEvent(
        {
          type: 'turn_started',
          runId: 'run_ad04_dir',
          sessionId: 'dir_sess_1',
          timestamp: new Date().toISOString(),
          adapterId: 'pi',
        },
        { workspace_id: ws.id, channel_id: chDir.id },
      );

      eventBus.publish({
        event_type: 'run.running',
        workspace_id: ws.id,
        channel_id: chGrp.id,
        run_id: 'run_ad04_grp',
        payload: {
          runId: 'run_ad04_grp',
          sessionId: 'grp_sess_1',
          adapterId: 'claude-code',
          status: 'running',
        },
      });
      eventBus.publish({
        event_type: 'group.turn_state',
        workspace_id: ws.id,
        channel_id: chGrp.id,
        run_id: 'run_ad04_grp',
        payload: {
          channelId: chGrp.id,
          state: 'started',
          runId: 'run_ad04_grp',
          sessionId: 'grp_sess_1',
          adapterId: 'claude-code',
          autoTurnsRemaining: 5,
        },
      });

      const first = reconcileInterruptedChannelRunsOnStartup({ store, eventBus });
      assert.deepEqual(first.reconciledProcessRunIds, ['run_ad04_dir', 'run_ad04_grp']);
      assert.deepEqual(first.reconciledRunIds, ['run_ad04_dir', 'run_ad04_grp']);
      assert.deepEqual(first.reconciledAgentTurnRunIds, ['run_ad04_dir']);
      assert.deepEqual(first.reconciledGroupChannelIds, [chGrp.id]);

      assert.equal(store.repos.processRuns.listNonTerminal().length, 0);
      assert.equal(store.repos.processRuns.findById('run_ad04_dir')?.status, 'failed');
      assert.equal(store.repos.processRuns.findById('run_ad04_grp')?.status, 'stopped');

      const events = store.repos.eventsLog.listAfterSeq(0);
      assert.ok(events.some((e) => e.event_type === 'run.failed' && e.run_id === 'run_ad04_dir'));
      assert.ok(events.some((e) => e.event_type === 'run.aborted' && e.run_id === 'run_ad04_grp'));
      assert.ok(
        events.some((e) => e.event_type === 'agent.turn_failed' && e.run_id === 'run_ad04_dir'),
      );
      assert.ok(
        events.some(
          (e) =>
            e.event_type === 'group.turn_state' &&
            e.channel_id === chGrp.id &&
            (e.payload as { state?: string }).state === 'idle',
        ),
      );

      // Second invocation must be strictly idempotent (zero writes / events)
      const seqBeforeSecond = store.repos.eventsLog.getLatestSeqId();
      const second = reconcileInterruptedChannelRunsOnStartup({ store, eventBus });
      assert.deepEqual(second, {
        reconciledProcessRunIds: [],
        reconciledRunIds: [],
        reconciledAgentTurnRunIds: [],
        reconciledGroupChannelIds: [],
      });
      assert.equal(store.repos.eventsLog.getLatestSeqId(), seqBeforeSecond);
    } finally {
      await eventBus.close();
      store.close();
    }
  });

  it('persists tool-only turns with TOOL_ONLY_TURN_CONTENT, timeline, durationMs on both direct and planner paths and uses content_only history', async () => {
    const root = createTempDir('m4-tool-only-dag-');
    const repoPath = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoPath, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
    const { paths, daemonToken } = initializeStateRoot(path.join(root, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });

    const directPrompts: string[] = [];
    const { driver: piDriver } = makeScriptedDriver('pi', (ctrl) => {
      const req = ctrl.req;
      directPrompts.push(req.prompt);
      const ts = new Date().toISOString();
      const pointer = { filePath: '/tmp/pi.jsonl', byteOffset: 0, byteLength: 10 };
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_started',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          toolCallId: 'tc_dir_1',
          toolName: 'Bash',
          category: 'bash',
          input: {},
          rawPointer: pointer,
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_updated',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          toolCallId: 'tc_dir_1',
          toolName: 'Bash',
          category: 'bash',
          input: { command: 'npm test' },
          outputDelta: 'all tests green',
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_finished',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          toolCallId: 'tc_dir_1',
          toolName: 'Bash',
          category: 'bash',
          output: 'all tests green',
          isError: false,
          rawPointer: pointer,
        }),
      );
      ctrl.finish({
        status: 'completed',
        text: '',
        nativeSessionId: 'nat_dir_toolonly',
        durationMs: 412.7,
      });
    });

    const { driver: claudeDriver } = makeScriptedDriver('claude-code', (ctrl) => {
      const req = ctrl.req;
      const ts = new Date().toISOString();
      const pointer = { filePath: '/tmp/claude.jsonl', byteOffset: 0, byteLength: 10 };
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_started',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          toolCallId: 'tc_pln_1',
          toolName: 'Read',
          category: 'read',
          input: {},
          rawPointer: pointer,
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_updated',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          toolCallId: 'tc_pln_1',
          toolName: 'Read',
          category: 'read',
          input: { file_path: path.join(repoPath, 'src', 'index.ts') },
        }),
      );
      ctrl.pushEvent(
        createCanonicalEvent({
          type: 'tool_call_finished',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          toolCallId: 'tc_pln_1',
          toolName: 'Read',
          category: 'read',
          output: 'export const x = 1;',
          isError: false,
          rawPointer: pointer,
        }),
      );
      ctrl.finish({
        status: 'completed',
        text: '',
        nativeSessionId: 'nat_pln_toolonly',
        durationMs: 99.2,
      });
    });

    const registry = new DriverRegistry();
    registry.register(piDriver);
    registry.register(claudeDriver);

    const listAfterCalls: Array<{ fields?: string }> = [];
    const origListAfterId = store.repos.messages.listAfterId.bind(store.repos.messages);
    store.repos.messages.listAfterId = ((channelId, afterMsgId, limit, options) => {
      listAfterCalls.push({ ...(options?.fields ? { fields: options.fields } : {}) });
      return origListAfterId(channelId, afterMsgId, limit, options);
    }) as typeof store.repos.messages.listAfterId;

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
      wakeupDebounceMs: 5,
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_toolonly',
        name: 'ToolOnly WS',
        repoPath,
        defaultBranch: 'main',
        kind: 'git',
      });
      const piAgent = store.repos.rosterAgents.create({
        id: 'ag_to_pi',
        displayName: 'Specialist',
        adapterId: 'pi',
        canDelegate: false,
      });
      const plannerAgent = store.repos.rosterAgents.create({
        id: 'ag_to_pln',
        displayName: 'Planner',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const directChannel = store.repos.channels.create({
        id: 'ch_to_dir',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Direct ToolOnly',
        defaultRoleId: piAgent.id,
        isolationMode: 'local',
      }) as PlannerChannel;
      const plannerChannel = store.repos.channels.create({
        id: 'ch_to_pln',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Planner ToolOnly',
        plannerAgentId: plannerAgent.id,
        isolationMode: 'local',
      }) as PlannerChannel;

      const u1 = store.repos.messages.create({
        channelId: directChannel.id,
        senderType: 'user',
        content: 'Run tests',
      });
      orchestrator.enqueueDirectSpecialistTurn({
        channel: directChannel,
        agent: piAgent,
        message: u1,
      });
      await waitUntil(() =>
        store.repos.messages.listByChannel(directChannel.id).some((m) => m.senderType === 'agent'),
      );
      const dirMsg = store.repos.messages
        .listByChannel(directChannel.id)
        .find((m) => m.senderType === 'agent')!;
      assert.equal(dirMsg.content, '已完成 1 项工具操作。');
      assert.equal(dirMsg.metadata.toolOnlyTurn, true);
      assert.equal(dirMsg.metadata.timeline?.length, 1);
      assert.equal(dirMsg.metadata.durationMs, 413);

      // Force stale-session replay on Turn 2 so buildDeltaTranscript runs on the persisted toolOnlyTurn message
      store.repos.roomAgentSessions.upsert({
        channelId: directChannel.id,
        rosterAgentId: piAgent.id,
        cliSessionId: null,
        lastSeenMsgId: 0,
      });
      const u2 = store.repos.messages.create({
        channelId: directChannel.id,
        senderType: 'user',
        content: 'Follow up',
      });
      orchestrator.enqueueDirectSpecialistTurn({
        channel: directChannel,
        agent: piAgent,
        message: u2,
      });
      await waitUntil(() => directPrompts.length >= 2);
      assert.ok(directPrompts[1]!.includes('（本轮仅执行了工具操作，无自然语言输出）'));
      assert.equal(directPrompts[1]!.includes('已完成 1 项工具操作。'), false);

      // Planner path (L3404)
      store.repos.messages.create({
        channelId: plannerChannel.id,
        senderType: 'user',
        content: 'Read index',
      });
      orchestrator.enqueueWakeup({
        plannerChannelId: plannerChannel.id,
        trigger: 'user_message',
        immediate: true,
      });
      await waitUntil(() =>
        store.repos.messages.listByChannel(plannerChannel.id).some((m) => m.senderType === 'agent'),
      );
      const plnMsg = store.repos.messages
        .listByChannel(plannerChannel.id)
        .find((m) => m.senderType === 'agent')!;
      assert.equal(plnMsg.content, '已完成 1 项工具操作。');
      assert.equal(plnMsg.metadata.toolOnlyTurn, true);
      assert.equal(plnMsg.metadata.timeline?.length, 1);
      assert.equal(plnMsg.metadata.durationMs, 99);

      assert.ok(listAfterCalls.length > 0);
      assert.ok(listAfterCalls.every((c) => c.fields === 'content_only'));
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

  it('B-15: no-repo planner wakeup surfaces a product-level notice without running CLI or creating plans; repo-backed path unchanged', async () => {
    const root = createTempDir('m5-orch-norepo-');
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
    const claude = makeScriptedDriver('claude-code', (ctrl) => {
      ctrl.finish({ status: 'completed', text: 'Planner ack.' });
    });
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

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_b15_norepo',
        name: 'No Repo Space',
        repoPath: null,
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_b15_planner',
        displayName: 'B15 Planner',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_b15_norepo',
        workspaceId: ws.id,
        type: 'planner',
        title: '# NoRepo Planner',
        plannerAgentId: planner.id,
      }) as PlannerChannel;
      store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        content: 'please propose a plan',
      });

      orchestrator.enqueueWakeup({
        plannerChannelId: ch.id,
        trigger: 'user_message',
        note: 'User message posted in planner channel.',
        immediate: true,
      });
      const noticeMessages = (): ReturnType<typeof store.repos.messages.listByChannel> =>
        store.repos.messages
          .listByChannel(ch.id)
          .filter((m) => m.metadata.noticeCode === PLANNER_NO_REPO_NOTICE_CODE);
      await waitUntil(() => noticeMessages().length === 1);

      const notice = noticeMessages()[0]!;
      assert.equal(notice.senderType, 'system');
      assert.equal(notice.senderAgentId, null);
      assert.match(notice.content, /Git 仓库/);
      assert.match(notice.content, /DAG/);
      assert.match(notice.content, /未创建任何计划/);
      assert.equal(/no MCP server configuration/i.test(notice.content), false);
      assert.equal(notice.metadata.adapterId, 'claude-code');
      assert.equal(claude.started.length, 0);
      assert.equal(
        store.repos.messages.listByChannel(ch.id).some((m) => m.senderType === 'agent'),
        false,
      );
      assert.equal(store.repos.executionPlans.listByWorkspace(ws.id).length, 0);

      const noticeEvents = store.repos.eventsLog
        .listAfterSeq(0)
        .filter(
          (e) =>
            e.event_type === 'message.created' &&
            (e.payload as { message?: { id?: number } }).message?.id === notice.id,
        );
      assert.equal(noticeEvents.length, 1);
      assert.equal(
        (noticeEvents[0]!.payload as { message: { metadata: { noticeCode?: string } } }).message
          .metadata.noticeCode,
        PLANNER_NO_REPO_NOTICE_CODE,
      );

      // A repeated wakeup with no new user input must not duplicate the notice.
      orchestrator.enqueueWakeup({
        plannerChannelId: ch.id,
        trigger: 'user_message',
        immediate: true,
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(noticeMessages().length, 1);
      assert.equal(claude.started.length, 0);

      // A new user message yields exactly one fresh notice and still no CLI turn/plan.
      store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        content: 'still no repo',
      });
      orchestrator.enqueueWakeup({
        plannerChannelId: ch.id,
        trigger: 'user_message',
        immediate: true,
      });
      await waitUntil(() => noticeMessages().length === 2);
      assert.equal(claude.started.length, 0);
      assert.equal(store.repos.executionPlans.listByWorkspace(ws.id).length, 0);

      // A further re-wakeup with no new user input must not add a third notice after the fresh one.
      orchestrator.enqueueWakeup({
        plannerChannelId: ch.id,
        trigger: 'user_message',
        immediate: true,
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(noticeMessages().length, 2);
      assert.equal(claude.started.length, 0);
      assert.equal(store.repos.executionPlans.listByWorkspace(ws.id).length, 0);

      // Repo-backed workspace keeps the existing planner wakeup + CLI turn path unchanged.
      const wsGit = store.repos.workspaces.create({
        id: 'ws_b15_git',
        name: 'Git Space',
        repoPath,
      });
      const chGit = store.repos.channels.create({
        id: 'ch_b15_git',
        workspaceId: wsGit.id,
        type: 'planner',
        title: '# Repo Planner',
        plannerAgentId: planner.id,
      }) as PlannerChannel;
      store.repos.messages.create({
        channelId: chGit.id,
        senderType: 'user',
        content: 'please propose a plan',
      });
      orchestrator.enqueueWakeup({
        plannerChannelId: chGit.id,
        trigger: 'user_message',
        note: 'User message posted in planner channel.',
        immediate: true,
      });
      await waitUntil(() =>
        store.repos.messages.listByChannel(chGit.id).some((m) => m.senderType === 'agent'),
      );
      assert.equal(claude.started.length, 1);
      assert.equal(claude.started[0]!.cwd, repoPath);
      const gitMessages = store.repos.messages.listByChannel(chGit.id);
      assert.equal(
        gitMessages.some((m) => m.metadata.noticeCode === PLANNER_NO_REPO_NOTICE_CODE),
        false,
      );
      assert.equal(gitMessages.find((m) => m.senderType === 'agent')!.content, 'Planner ack.');
      assert.equal(store.repos.executionPlans.listByWorkspace(wsGit.id).length, 0);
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

  it('B-15 edge: folder workspace with non-null repoPath still runs the planner CLI turn with cwd=folder and no no-repo noticeCode', async () => {
    const root = createTempDir('m5-orch-folder-');
    const folderPath = path.join(root, 'folder-ws');
    fs.mkdirSync(folderPath, { recursive: true });
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });
    const claude = makeScriptedDriver('claude-code', (ctrl) => {
      ctrl.finish({ status: 'completed', text: 'Planner ack.' });
    });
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

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_b15_folder',
        name: 'Folder Space',
        kind: 'folder',
        repoPath: folderPath,
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_b15_folder_planner',
        displayName: 'B15 Folder Planner',
        adapterId: 'claude-code',
      });
      const ch = store.repos.channels.create({
        id: 'ch_b15_folder',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Folder Planner',
        plannerAgentId: planner.id,
      }) as PlannerChannel;
      store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        content: 'please propose a plan',
      });

      orchestrator.enqueueWakeup({
        plannerChannelId: ch.id,
        trigger: 'user_message',
        note: 'User message posted in planner channel.',
        immediate: true,
      });
      await waitUntil(() =>
        store.repos.messages.listByChannel(ch.id).some((m) => m.senderType === 'agent'),
      );

      assert.equal(claude.started.length, 1);
      assert.equal(claude.started[0]!.cwd, folderPath);
      const folderMessages = store.repos.messages.listByChannel(ch.id);
      assert.equal(
        folderMessages.some((m) => m.metadata.noticeCode === PLANNER_NO_REPO_NOTICE_CODE),
        false,
      );
      assert.equal(folderMessages.find((m) => m.senderType === 'agent')!.content, 'Planner ack.');
      assert.equal(store.repos.executionPlans.listByWorkspace(ws.id).length, 0);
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
