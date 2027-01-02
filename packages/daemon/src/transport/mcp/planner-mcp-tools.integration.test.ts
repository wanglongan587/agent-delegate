import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { defaultCommandProbeRunner } from '../../adapters/host-probe/command-probe-runner.js';
import { defaultVerifyCommandRunner } from '../../adapters/git-overlay/verify-command-runner.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  InspectSubtaskOutputSchema,
  ListRosterAgentsOutputSchema,
  parsePlanDiffToScopedDiff,
  PLANNER_MCP_TOOLS,
  type PlannerChannel,
  ProposePlanOutputSchema,
  ReviewSubtaskOutputSchema,
  SubmitFinalDeliveryOutputSchema,
  UpdatePlanDagOutputSchema,
} from '@agent-delegate/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot, resolveRunLogPaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
import { DoctorService } from '../../application/doctor/doctor-service.js';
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
import { DriverRunService } from '../../application/runs/index.js';
import { DagOrchestrator } from '../../application/plans/dag-orchestrator.js';
import { createPlannerMcpToolHandlers } from './planner-mcp-tools.js';
import { PlanService } from '../../application/plans/plan-service.js';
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
  gitSync(repoPath, ['config', 'core.autocrlf', 'false']);
  gitSync(repoPath, ['config', 'user.name', 'Test User']);
  gitSync(repoPath, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Repo\n', 'utf8');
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
  readonly disposedSessions: string[];
} {
  const started: DriverTurnRequest[] = [];
  const disposedSessions: string[] = [];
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
    async disposeSession(sessionId) {
      disposedSessions.push(sessionId);
    },
  };

  return { driver, started, disposedSessions };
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

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('W2-M5 Planner MCP Tool Handlers', () => {
  it('supports all 6 Planner MCP tools end-to-end with strict Zod schemas and MCP role isolation', async () => {
    const root = createTempDir('m5-mcp-e2e-');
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

    const claude = makeFakeDriver('claude-code', async (req) => {
      if (req.sessionId.startsWith('sub_') && req.cwd) {
        if (req.sessionId.includes('st_2')) {
          fs.writeFileSync(
            path.join(req.cwd, 'src', 'feature.ts'),
            'export const feature = 2;\n',
            'utf8',
          );
        } else {
          fs.writeFileSync(path.join(req.cwd, 'src', 'index.ts'), 'export const v = 2;\n', 'utf8');
        }
      }
      return { text: `Done in ${req.cwd}` };
    });
    const codex = makeFakeDriver('codex');
    const registry = new DriverRegistry();
    registry.register(claude.driver);
    registry.register(codex.driver);

    const quotaClient: Pick<CodexQuotaClient, 'fetchQuota'> = {
      async fetchQuota() {
        return {
          adapterId: 'codex' as const,
          fetchedAt: new Date().toISOString(),
          primary: {
            usedPercent: 30,
            windowDurationMins: 300,
            resetsAt: new Date(Date.now() + 3600_000).toISOString(),
          },
          secondary: null,
          recommendedMaxParallel: 3,
          blocked: false,
          blockedReason: null,
          blockPercent: 95,
        };
      },
    };

    const doctorService = new DoctorService({
      probeRunner: defaultCommandProbeRunner,
      registry,
      quotaClient: new CodexQuotaClient(),
      stateDir: paths.stateDir,
      supervisorBackend: 'process_group',
      sqliteWal: true,
    });
    await doctorService.scan();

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
      doctorService,
      quotaClient,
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
      doctorService,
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

    const server = http.createServer((req, res) => {
      void mcpServer.handleNodeRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const ws = store.repos.workspaces.create({ id: 'ws_1', name: 'Main WS', repoPath });
      const skillDir = path.join(paths.skillsDir, 'tdd');
      fs.mkdirSync(skillDir, { recursive: true });
      const skillMd = path.join(skillDir, 'SKILL.md');
      fs.writeFileSync(skillMd, '# TDD Skill\n', 'utf8');
      const skill = store.repos.skillsIndex.create({
        id: 'sk_tdd',
        name: 'tdd',
        skillMdPath: skillMd,
        source: 'builtin',
      });

      const plannerAgent = store.repos.rosterAgents.create({
        id: 'ag_planner',
        displayName: 'Lead Planner',
        adapterId: 'claude-code',
      });
      const devAgent = store.repos.rosterAgents.create({
        id: 'ag_dev',
        displayName: 'Dev Codex',
        adapterId: 'codex',
        skillIds: [skill.id],
      });
      const disabledAgent = store.repos.rosterAgents.create({
        id: 'ag_disabled',
        displayName: 'Disabled Agent',
        adapterId: 'claude-code',
        enabled: false,
      });

      const plannerChannel = store.repos.channels.create({
        id: 'ch_plan',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Main Plan',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      // Register real Streamable HTTP MCP sessions for planner and executor
      const plannerToken = 'tok-planner-secret-1';
      const executorToken = 'tok-executor-secret-2';
      mcpServer.registerSession({
        sessionId: 'pln_manual_test_client',
        runId: 'run_pln_1',
        adapterId: 'claude-code',
        token: plannerToken,
        workspaceId: ws.id,
        channelId: plannerChannel.id,
        agentId: plannerAgent.id,
        mcpSessionRole: 'planner',
      });
      mcpServer.registerSession({
        sessionId: 'sub_exec_1',
        runId: 'run_exec_1',
        adapterId: 'claude-code',
        token: executorToken,
        workspaceId: ws.id,
        channelId: plannerChannel.id,
        mcpSessionRole: 'executor',
      });

      const plannerClient = new Client({ name: 'planner-test', version: '1.0.0' });
      await plannerClient.connect(
        new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: { Authorization: `Bearer ${plannerToken}` } },
        }),
      );

      // 1. list_roster_agents
      const rosterRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
        arguments: { includeUnavailable: false },
      });
      const rosterParsed = ListRosterAgentsOutputSchema.parse(rosterRes.structuredContent);
      assert.equal(rosterParsed.agents.length, 2);
      assert.equal(
        rosterParsed.agents.some((a) => a.id === disabledAgent.id),
        false,
      );
      const codexSummary = rosterParsed.agents.find((a) => a.id === devAgent.id)!;
      assert.equal(codexSummary.maxParallel, 3);
      assert.equal(codexSummary.quotaSummary?.windowMinutes, 300);
      assert.deepEqual(codexSummary.skillNames, ['tdd']);

      // Executor cannot call Planner tools (-32601)
      const execClient = new Client({ name: 'exec-test', version: '1.0.0' });
      await execClient.connect(
        new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: { Authorization: `Bearer ${executorToken}` } },
        }),
      );
      await assert.rejects(
        () =>
          execClient.callTool({
            name: PLANNER_MCP_TOOLS.LIST_ROSTER_AGENTS,
            arguments: {},
          }),
        (err: unknown) => err instanceof Error && /Method not found|-32601/i.test(err.message),
      );
      await execClient.close();

      // 2. propose_plan (cycle rejected first, then valid 2-node DAG)
      const cycleRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'Cyclic Plan',
          summary: 'Bad DAG',
          subtasks: [
            {
              id: 'st_a',
              title: 'A',
              prompt: 'Do A',
              dependsOn: ['st_b'],
              assigneeRosterId: plannerAgent.id,
            },
            {
              id: 'st_b',
              title: 'B',
              prompt: 'Do B',
              dependsOn: ['st_a'],
              assigneeRosterId: plannerAgent.id,
            },
          ],
        },
      });
      assert.equal(cycleRes.isError, true);

      const proposeRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'Build Feature',
          summary: 'Implement index and feature',
          subtasks: [
            {
              id: 'st_1',
              title: 'Core Index',
              prompt: 'Update src/index.ts',
              dependsOn: [],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
            },
            {
              id: 'st_2',
              title: 'Feature Module',
              prompt: 'Create src/feature.ts',
              dependsOn: ['st_1'],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/feature.ts'],
            },
          ],
        },
      });
      assert.notEqual(proposeRes.isError, true);
      const proposed = ProposePlanOutputSchema.parse(proposeRes.structuredContent);
      assert.equal(proposed.status, 'awaiting_approval');
      assert.equal(proposed.subtaskCount, 2);
      assert.deepEqual(proposed.topologicalOrder, ['st_1', 'st_2']);

      // Approve plan via PlanService -> st_1 runs & finishes
      const approved = await planService.approvePlan(proposed.planId, {
        baselineMode: 'clean_head',
      });
      assert.deepEqual(approved.dispatchedSubtaskIds, ['st_1']);
      await waitUntil(() => store.repos.subtasks.findById('st_1')?.status === 'awaiting_review');

      // Write synthetic run log for st_1 to test inspect_subtask logTail reading
      const st1Runs = store.repos.subtaskRuns.listBySubtask('st_1');
      assert.equal(st1Runs.length, 1);
      const syntheticProcRun = store.repos.processRuns.create({
        id: 'proc_st1_1',
        backend: 'process_group',
        status: 'completed',
        command: ['fake-claude'],
        cwd: repoPath,
        logPath: resolveRunLogPaths(paths, 'proc_st1_1').agentJsonlPath,
        stderrPath: resolveRunLogPaths(paths, 'proc_st1_1').stderrLogPath,
      });
      fs.mkdirSync(path.dirname(syntheticProcRun.logPath), { recursive: true });
      fs.writeFileSync(syntheticProcRun.logPath, 'stdout log line 1\nstdout log line 2\n', 'utf8');
      store.repos.subtaskRuns.update(st1Runs[0]!.id, {
        processRunId: syntheticProcRun.id,
        verifyExitCode: 0,
        verifyOutputTail: 'verify ok',
      });

      // 3. inspect_subtask
      const inspectRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.INSPECT_SUBTASK,
        arguments: { subtaskId: 'st_1', includeDiff: true, logTailLines: 50 },
      });
      const inspected = InspectSubtaskOutputSchema.parse(inspectRes.structuredContent);
      assert.equal(inspected.status, 'awaiting_review');
      assert.deepEqual(inspected.changedPaths, ['src/index.ts']);
      assert.match(inspected.gitDiff ?? '', /export const v = 2/);
      assert.ok(inspected.logTail.includes('stdout log line 1'));
      assert.ok(inspected.logTail.includes('verify ok'));

      // 4. update_plan_dag (add optional st_3)
      const dagUpdateRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        arguments: {
          add: [
            {
              id: 'st_3',
              title: 'Optional Docs',
              prompt: 'Update docs',
              dependsOn: ['st_1'],
              ephemeralSpec: {
                displayName: 'Doc Writer',
                adapterId: 'claude-code',
                personaPrompt: 'Write concise docs.',
                skillIds: [skill.id],
              },
              allowPaths: ['README.md'],
              optional: true,
            },
          ],
          reason: 'Add optional docs task',
        },
      });
      const dagUpdated = UpdatePlanDagOutputSchema.parse(dagUpdateRes.structuredContent);
      assert.deepEqual(dagUpdated.addedIds, ['st_3']);

      // 5. review_subtask('accept_and_merge') on st_1 -> unblocks & runs st_2 and st_3
      const review1Res = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
        arguments: { subtaskId: 'st_1', verdict: 'accept_and_merge', feedback: 'Looks good' },
      });
      const review1 = ReviewSubtaskOutputSchema.parse(review1Res.structuredContent);
      assert.equal(review1.outcome, 'merged');
      assert.equal(review1.worktreeCleaned, true);

      await waitUntil(
        () =>
          store.repos.subtasks.findById('st_2')?.status === 'awaiting_review' &&
          store.repos.subtasks.findById('st_3')?.status === 'awaiting_review',
      );

      // Cancel st_3 via update_plan_dag and merge st_2
      await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        arguments: { cancel: ['st_3'], reason: 'Docs not needed now' },
      });
      assert.equal(store.repos.subtasks.findById('st_3')?.status, 'cancelled');

      const review2Res = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
        arguments: { subtaskId: 'st_2', verdict: 'accept_and_merge' },
      });
      const review2 = ReviewSubtaskOutputSchema.parse(review2Res.structuredContent);
      assert.equal(review2.outcome, 'merged');

      // 6. submit_final_delivery
      const deliveryRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
        arguments: {
          summary: 'Delivered index & feature module',
          verificationNotes: 'All unit checks passed.',
        },
      });
      const delivered = SubmitFinalDeliveryOutputSchema.parse(deliveryRes.structuredContent);
      assert.equal(delivered.status, 'ready_to_merge');
      assert.deepEqual(delivered.mergedSubtaskIds, ['st_1', 'st_2']);
      assert.equal(delivered.totalChangedFiles, 2);

      await plannerClient.close();
    } finally {
      orchestrator.abortAll();
      await orchestrator.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await eventBus.close();
      store.close();
    }
  });

  it('handles review_subtask branches: allow_paths_violation, merge_conflict, request_changes, and reassign', async () => {
    const root = createTempDir('m5-mcp-review-branches-');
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

    let st1Runs = 0;
    const claude = makeFakeDriver('claude-code', async (req) => {
      if (req.sessionId.includes('st_1') && req.cwd) {
        st1Runs += 1;
        if (st1Runs === 1) {
          fs.writeFileSync(path.join(req.cwd, 'src', 'index.ts'), 'export const v = 10;\n', 'utf8');
        } else {
          // On request_changes retry, write clean non-conflicting content
          fs.writeFileSync(path.join(req.cwd, 'src', 'index.ts'), 'export const v = 11;\n', 'utf8');
        }
      }
      if (req.sessionId.includes('st_2') && req.cwd) {
        // Edit README.md which will conflict with integration branch edit
        fs.writeFileSync(path.join(req.cwd, 'README.md'), '# Subtask 2 Edit\n', 'utf8');
      }
      return { text: `Run ${st1Runs}` };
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
      const ws = store.repos.workspaces.create({ id: 'ws_2', name: 'WS 2', repoPath });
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
      const ch = store.repos.channels.create({
        id: 'ch_p2',
        workspaceId: ws.id,
        type: 'planner',
        title: '# Plan 2',
        plannerAgentId: ag1.id,
      }) as PlannerChannel;

      const session: ActiveMcpSession = {
        sessionId: 'pln_ch_p2_ag_1',
        runId: 'run_p',
        adapterId: 'claude-code',
        token: 'tok',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: ag1.id,
        mcpSessionRole: 'planner',
        abortController: new AbortController(),
      };

      const proposed = await handlers.proposePlan(
        {
          title: 'Branch Tests',
          summary: 'Verify all review outcomes',
          subtasks: [
            {
              id: 'st_1',
              title: 'Task 1',
              prompt: 'Edit src/index.ts',
              dependsOn: [],
              assigneeRosterId: ag1.id,
              allowPaths: ['src/index.ts'],
              optional: false,
            },
            {
              id: 'st_2',
              title: 'Task 2',
              prompt: 'Edit README.md',
              dependsOn: [],
              assigneeRosterId: ag1.id,
              allowPaths: ['README.md'],
              optional: false,
            },
          ],
        },
        session,
      );

      await planService.approvePlan(proposed.planId, { baselineMode: 'clean_head' });
      await waitUntil(
        () =>
          store.repos.subtasks.findById('st_1')?.status === 'awaiting_review' &&
          store.repos.subtasks.findById('st_2')?.status === 'awaiting_review',
      );

      // 1. request_changes on st_1 resets to fresh context (no native resume, injects feedback)
      const st1FirstCliSessionId = store.repos.subtaskRuns.listBySubtask('st_1')[0]?.cliSessionId;
      assert.ok(typeof st1FirstCliSessionId === 'string' && st1FirstCliSessionId.length > 0);
      const reqChangesOut = ReviewSubtaskOutputSchema.parse(
        await handlers.reviewSubtask(
          {
            subtaskId: 'st_1',
            verdict: 'request_changes',
            feedback: 'Bump v to 11',
          },
          session,
        ),
      );
      assert.equal(reqChangesOut.outcome, 'scheduled_changes');
      assert.equal(reqChangesOut.subtaskStatus, 'changes_requested');
      await waitUntil(
        () =>
          store.repos.subtasks.findById('st_1')?.status === 'awaiting_review' &&
          store.repos.subtaskRuns.listBySubtask('st_1').length === 2,
      );
      const st1SecondTurn = claude.started.filter((r) => r.sessionId.includes('st_1'))[1]!;
      assert.equal(st1SecondTurn.resumeNativeSessionId, undefined);
      assert.notEqual(
        store.repos.subtaskRuns.listBySubtask('st_1')[1]?.cliSessionId,
        st1FirstCliSessionId,
      );
      assert.match(st1SecondTurn.prompt, /Bump v to 11/);

      // 2. Inject an out-of-scope file into st_1 worktree -> allow_paths_violation keeps worktree & returns merge_conflict status
      const st1Row = store.repos.subtasks.findById('st_1')!;
      fs.writeFileSync(
        path.join(st1Row.subtaskWorktreePath!, 'rogue.txt'),
        'out of scope\n',
        'utf8',
      );
      const violationOut = ReviewSubtaskOutputSchema.parse(
        await handlers.reviewSubtask({ subtaskId: 'st_1', verdict: 'accept_and_merge' }, session),
      );
      assert.equal(violationOut.outcome, 'allow_paths_violation');
      assert.equal(violationOut.subtaskStatus, 'merge_conflict');
      assert.deepEqual(violationOut.outOfScopePaths, ['rogue.txt']);
      assert.equal(fs.existsSync(st1Row.subtaskWorktreePath!), true);

      // 3. Advance integration branch README.md directly to force merge_conflict on st_2
      const planRow = store.repos.executionPlans.findById(proposed.planId)!;
      fs.writeFileSync(
        path.join(planRow.integrationWorktreePath!, 'README.md'),
        '# Integration Conflict\n',
        'utf8',
      );
      gitSync(planRow.integrationWorktreePath!, ['add', 'README.md']);
      gitSync(planRow.integrationWorktreePath!, ['commit', '-m', 'integration conflict']);

      const conflictOut = ReviewSubtaskOutputSchema.parse(
        await handlers.reviewSubtask({ subtaskId: 'st_2', verdict: 'accept_and_merge' }, session),
      );
      assert.equal(conflictOut.outcome, 'merge_conflict');
      assert.equal(conflictOut.subtaskStatus, 'merge_conflict');
      assert.deepEqual(conflictOut.conflictFiles, ['README.md']);

      // 4. reassign st_2 with keepChanges: false -> resets worktree on latest integration HEAD & assigns ag_2
      const reassignOut = ReviewSubtaskOutputSchema.parse(
        await handlers.reviewSubtask(
          {
            subtaskId: 'st_2',
            verdict: 'reassign',
            feedback: 'Re-apply README edit cleanly on latest integration HEAD',
            reassignTo: { assigneeRosterId: ag2.id, keepChanges: false },
          },
          session,
        ),
      );
      assert.equal(reassignOut.outcome, 'scheduled_reassign');
      assert.equal(reassignOut.keepChanges, false);
      await waitUntil(() => store.repos.subtasks.findById('st_2')?.status === 'awaiting_review');
      assert.equal(store.repos.subtasks.findById('st_2')?.assigneeRosterId, ag2.id);

      const mergedSt2 = ReviewSubtaskOutputSchema.parse(
        await handlers.reviewSubtask({ subtaskId: 'st_2', verdict: 'accept_and_merge' }, session),
      );
      assert.equal(mergedSt2.outcome, 'merged');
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

  it('allows submit_final_delivery when a default required subtask is cancelled via update_plan_dag and rejects all-cancelled plans', async () => {
    const root = createTempDir('m5-mcp-cancel-req-');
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

    const claude = makeFakeDriver('claude-code', async (req) => {
      if (req.sessionId.startsWith('sub_') && req.cwd) {
        fs.writeFileSync(path.join(req.cwd, 'src', 'index.ts'), 'export const v = 3;\n', 'utf8');
      }
      return { text: `Done in ${req.cwd}` };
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

    const server = http.createServer((req, res) => {
      void mcpServer.handleNodeRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as AddressInfo;
    const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const ws = store.repos.workspaces.create({ id: 'ws_b1', name: 'WS B1', repoPath });
      const plannerAgent = store.repos.rosterAgents.create({
        id: 'ag_pln_b1',
        displayName: 'Lead Planner',
        adapterId: 'claude-code',
      });
      const plannerChannel = store.repos.channels.create({
        id: 'ch_plan_b1',
        workspaceId: ws.id,
        type: 'planner',
        title: '# B1 Plan',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      const plannerToken = 'tok-planner-b1';
      mcpServer.registerSession({
        sessionId: 'pln_b1_client',
        runId: 'run_pln_b1',
        adapterId: 'claude-code',
        token: plannerToken,
        workspaceId: ws.id,
        channelId: plannerChannel.id,
        agentId: plannerAgent.id,
        mcpSessionRole: 'planner',
      });

      const plannerClient = new Client({ name: 'planner-b1-test', version: '1.0.0' });
      await plannerClient.connect(
        new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: { Authorization: `Bearer ${plannerToken}` } },
        }),
      );

      // 1. Propose plan omitting optional -> both b1_keep and b1_drop default to optional: false
      const proposeRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'Cancel Required Subtask Plan',
          summary: 'Reproduce BUG-1 cancellation of default required subtask',
          subtasks: [
            {
              id: 'b1_keep',
              title: 'Keep Task',
              prompt: 'Update src/index.ts',
              dependsOn: [],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
            },
            {
              id: 'b1_drop',
              title: 'Drop Task',
              prompt: 'Create src/feature.ts',
              dependsOn: ['b1_keep'],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/feature.ts'],
            },
          ],
        },
      });
      assert.notEqual(proposeRes.isError, true);
      const proposed = ProposePlanOutputSchema.parse(proposeRes.structuredContent);
      assert.equal(store.repos.subtasks.findById('b1_drop')?.optional, false);

      await planService.approvePlan(proposed.planId, { baselineMode: 'clean_head' });
      await waitUntil(() => store.repos.subtasks.findById('b1_keep')?.status === 'awaiting_review');

      // 2. Cancel required b1_drop mid-flight via update_plan_dag
      const cancelRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        arguments: {
          cancel: ['b1_drop'],
          reason: 'Mid-flight steering dropped b1_drop',
        },
      });
      assert.notEqual(cancelRes.isError, true);
      const cancelledOut = UpdatePlanDagOutputSchema.parse(cancelRes.structuredContent);
      assert.deepEqual(cancelledOut.cancelledIds, ['b1_drop']);
      assert.equal(store.repos.subtasks.findById('b1_drop')?.status, 'cancelled');
      assert.equal(store.repos.subtasks.findById('b1_drop')?.optional, false);

      // 3. Merge b1_keep via review_subtask('accept_and_merge')
      const reviewRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.REVIEW_SUBTASK,
        arguments: { subtaskId: 'b1_keep', verdict: 'accept_and_merge' },
      });
      assert.notEqual(reviewRes.isError, true);
      const reviewOut = ReviewSubtaskOutputSchema.parse(reviewRes.structuredContent);
      assert.equal(reviewOut.outcome, 'merged');

      // 4. submit_final_delivery must succeed with b1_keep merged and required b1_drop cancelled
      const deliveryRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
        arguments: {
          summary: 'Delivered b1_keep after cancelling b1_drop',
          verificationNotes: 'Targeted unit checks passed.',
        },
      });
      assert.notEqual(deliveryRes.isError, true);
      const delivered = SubmitFinalDeliveryOutputSchema.parse(deliveryRes.structuredContent);
      assert.equal(delivered.status, 'ready_to_merge');
      assert.deepEqual(delivered.mergedSubtaskIds, ['b1_keep']);

      // 5. Merge plan to clear activePlanId, then verify all-cancelled plan cannot submit_final_delivery
      const diff5 = await planService.getPlanDiff(proposed.planId, { statOnly: false });
      for (const f of parsePlanDiffToScopedDiff('ws', 'git', 'all_plan', diff5).files) {
        for (const h of f.hunks)
          await planService.setHunkDecision(proposed.planId, h.hunkKey, { decision: 'accepted' });
      }
      const rev5 = await planService.getPlanReviewState(proposed.planId);
      await planService.mergePlan(proposed.planId, {
        cleanupWorktrees: true,
        expectedIntegrationHeadSha: rev5.mergeReadiness!.integrationHeadSha!,
        expectedTargetHeadSha: rev5.mergeReadiness!.targetHeadSha!,
      });

      const allCancelPropose = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'All Cancelled Plan',
          summary: 'Verify zero-merged plan is rejected by submit_final_delivery',
          subtasks: [
            {
              id: 'b1_only',
              title: 'Only Task',
              prompt: 'Update src/index.ts',
              dependsOn: [],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
            },
          ],
        },
      });
      const plan2 = ProposePlanOutputSchema.parse(allCancelPropose.structuredContent);
      await planService.approvePlan(plan2.planId, { baselineMode: 'clean_head' });
      await waitUntil(() => store.repos.subtasks.findById('b1_only')?.status === 'awaiting_review');

      const cancelOnlyRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        arguments: {
          cancel: ['b1_only'],
          reason: 'Cancel entire scope',
        },
      });
      assert.notEqual(cancelOnlyRes.isError, true);

      const emptyDeliveryRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.SUBMIT_FINAL_DELIVERY,
        arguments: {
          summary: 'Nothing merged',
          verificationNotes: 'N/A',
        },
      });
      assert.equal(emptyDeliveryRes.isError, true);
      assert.equal(store.repos.executionPlans.findById(plan2.planId)?.status, 'running');

      // AUD-P1-06: update_plan_dag auto-nulls opposite assignee field on roster <-> ephemeral toggle
      await planService.cancelPlan(plan2.planId, { cleanupWorktrees: true });
      const togglePropose = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.PROPOSE_PLAN,
        arguments: {
          title: 'Assignee Toggle Plan',
          summary: 'Verify assigneeRosterId <-> ephemeralSpec auto-null',
          subtasks: [
            {
              id: 't1_toggle',
              title: 'Toggle Task',
              prompt: 'Edit src/index.ts',
              dependsOn: [],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
            },
          ],
        },
      });
      assert.notEqual(togglePropose.isError, true);
      store.repos.subtasks.update('t1_toggle', {
        cliSessionId: 'stale_sess_1',
        sandboxPath: '/tmp/old',
      });

      const toEphRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        arguments: {
          update: [
            {
              id: 't1_toggle',
              ephemeralSpec: {
                displayName: 'Ephemeral Dev',
                adapterId: 'codex',
                personaPrompt: 'Temporary dev',
                skillIds: [],
              },
            },
          ],
          reason: 'Switch from roster to ephemeral without passing assigneeRosterId: null',
        },
      });
      assert.notEqual(toEphRes.isError, true, JSON.stringify(toEphRes));
      const afterEph = store.repos.subtasks.findById('t1_toggle')!;
      assert.equal(afterEph.assigneeRosterId, null);
      assert.equal(afterEph.ephemeralSpec?.adapterId, 'codex');
      assert.equal(afterEph.cliSessionId, null);
      assert.equal(afterEph.sandboxPath, null);

      const secondRosterAgent = store.repos.rosterAgents.create({
        id: 'ag_toggle_2',
        displayName: 'Second Roster Dev',
        adapterId: 'codex',
      });
      store.repos.subtasks.update('t1_toggle', {
        cliSessionId: 'stale_sess_2',
        sandboxPath: '/tmp/old2',
      });
      const toRosterRes = await plannerClient.callTool({
        name: PLANNER_MCP_TOOLS.UPDATE_PLAN_DAG,
        arguments: {
          update: [
            {
              id: 't1_toggle',
              assigneeRosterId: secondRosterAgent.id,
            },
          ],
          reason: 'Switch back from ephemeral to roster without passing ephemeralSpec: null',
        },
      });
      assert.notEqual(toRosterRes.isError, true, JSON.stringify(toRosterRes));
      const afterRoster = store.repos.subtasks.findById('t1_toggle')!;
      assert.equal(afterRoster.ephemeralSpec, null);
      assert.equal(afterRoster.assigneeRosterId, secondRosterAgent.id);
      assert.equal(afterRoster.cliSessionId, null);
      assert.equal(afterRoster.sandboxPath, null);

      await plannerClient.close();
    } finally {
      orchestrator.abortAll();
      await orchestrator.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await eventBus.close();
      store.close();
    }
  });

  it('AD-28 (P01 & P07): auto-supersedes awaiting_approval plan with previousPlanId/events, and unblocks Plan #2 after PR with cleanupWorktrees: false', async () => {
    const root = createTempDir('m5-mcp-ad28-');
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

    const claude = makeFakeDriver('claude-code', async (req) => {
      if (req.sessionId.startsWith('sub_') && req.cwd) {
        fs.writeFileSync(path.join(req.cwd, 'src', 'index.ts'), 'export const v = 42;\n', 'utf8');
      }
      return { text: `Done in ${req.cwd}` };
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
    const worktreeManager = new WorktreeManager({
      statePaths: paths,
      prCommandRunner: async (inv) => {
        if (inv.command === 'gh') {
          return { exitCode: 0, stdout: 'https://github.com/acme/repo/pull/101\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'pushed\n', stderr: '' };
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
        id: 'ws_ad28',
        name: 'WS AD28',
        repoPath,
        defaultBranch: 'main',
      });
      const plannerAgent = store.repos.rosterAgents.create({
        id: 'ag_pln_ad28',
        displayName: 'Lead Planner AD28',
        adapterId: 'claude-code',
      });
      const plannerChannel = store.repos.channels.create({
        id: 'ch_plan_ad28',
        workspaceId: ws.id,
        type: 'planner',
        title: '# AD28 Plan',
        plannerAgentId: plannerAgent.id,
      }) as PlannerChannel;

      const session: ActiveMcpSession = {
        sessionId: 'pln_ad28_client',
        runId: 'run_pln_ad28',
        adapterId: 'claude-code',
        token: 'tok-ad28',
        processRunId: null,
        workspaceId: ws.id,
        channelId: plannerChannel.id,
        subtaskId: null,
        agentId: plannerAgent.id,
        mcpSessionRole: 'planner',
        abortController: new AbortController(),
      };

      // P01 Step 1: Propose v1 (stays awaiting_approval with pending subtasks)
      const v1 = await handlers.proposePlan(
        {
          title: 'Plan v1',
          summary: 'Initial proposal',
          subtasks: [
            {
              id: 'st_p01_v1_a',
              title: 'V1 Task A',
              prompt: 'Edit src/index.ts',
              dependsOn: [],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
              optional: false,
            },
            {
              id: 'st_p01_v1_b',
              title: 'V1 Task B',
              prompt: 'Follow-up after A',
              dependsOn: ['st_p01_v1_a'],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
              optional: false,
            },
          ],
        },
        session,
      );
      assert.equal(v1.status, 'awaiting_approval');
      assert.equal(store.repos.executionPlans.findById(v1.planId)?.previousPlanId, null);

      const capturedEvents: Array<{ event_type: string; payload: unknown }> = [];
      const unsubscribe = eventBus.addListener((ev) => {
        capturedEvents.push({ event_type: ev.event_type, payload: ev.payload });
      });

      // P01 Step 2: Propose adjusted v2 WITHOUT manually cancelling v1
      const v2 = await handlers.proposePlan(
        {
          title: 'Plan v2 (Adjusted)',
          summary: 'Supersedes v1',
          subtasks: [
            {
              id: 'st_p01_v2_a',
              title: 'V2 Adjusted Task',
              prompt: 'Edit src/index.ts with adjusted scope',
              dependsOn: [],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
              optional: false,
            },
          ],
        },
        session,
      );
      unsubscribe();

      assert.equal(v2.status, 'awaiting_approval');
      assert.notEqual(v2.planId, v1.planId);

      // Prior v1 plan & pending subtasks must be cancelled with zero runs
      const persistedV1 = store.repos.executionPlans.findById(v1.planId)!;
      assert.equal(persistedV1.status, 'cancelled');
      assert.equal(store.repos.subtasks.findById('st_p01_v1_a')?.status, 'cancelled');
      assert.equal(store.repos.subtasks.findById('st_p01_v1_b')?.status, 'cancelled');
      assert.equal(store.repos.subtaskRuns.listBySubtask('st_p01_v1_a').length, 0);
      assert.equal(store.repos.subtaskRuns.listBySubtask('st_p01_v1_b').length, 0);

      // New v2 plan links previousPlanId -> v1.planId and becomes channel.activePlanId
      const persistedV2 = store.repos.executionPlans.findById(v2.planId)!;
      assert.equal(persistedV2.previousPlanId, v1.planId);
      assert.equal(
        (store.repos.channels.findById(plannerChannel.id) as PlannerChannel).activePlanId,
        v2.planId,
      );

      // Verify plan.updated, plan.status_changed, and subtask.status_changed events emitted for superseded v1
      const v1PlanUpdated = capturedEvents.find(
        (e) =>
          e.event_type === 'plan.updated' &&
          (e.payload as { plan: { id: string } }).plan.id === v1.planId,
      );
      assert.ok(v1PlanUpdated !== undefined, 'Expected plan.updated for superseded plan v1');
      assert.equal(
        (v1PlanUpdated.payload as { plan: { status: string } }).plan.status,
        'cancelled',
      );
      assert.deepEqual(
        [
          ...(v1PlanUpdated.payload as { cancelledSubtaskIds: string[] }).cancelledSubtaskIds,
        ].sort(),
        ['st_p01_v1_a', 'st_p01_v1_b'],
      );
      assert.ok(
        capturedEvents.some(
          (e) =>
            e.event_type === 'plan.status_changed' &&
            (e.payload as { planId: string; status: string }).planId === v1.planId &&
            (e.payload as { status: string }).status === 'cancelled',
        ),
      );
      assert.equal(
        capturedEvents.filter(
          (e) =>
            e.event_type === 'subtask.status_changed' &&
            (e.payload as { planId: string; subtask: { status: string } }).planId === v1.planId &&
            (e.payload as { subtask: { status: string } }).subtask.status === 'cancelled',
        ).length,
        2,
      );

      // Approve & execute v2 -> ready_to_merge
      await planService.approvePlan(v2.planId, { baselineMode: 'clean_head' });
      await waitUntil(
        () => store.repos.subtasks.findById('st_p01_v2_a')?.status === 'awaiting_review',
      );

      // While running, proposing another Tier-2 plan must still be rejected
      await assert.rejects(
        () =>
          handlers.proposePlan(
            {
              title: 'Blocked While Running',
              summary: 'Should fail',
              subtasks: [
                {
                  id: 'st_blk_run',
                  title: 'Blocked',
                  prompt: 'Noop',
                  dependsOn: [],
                  assigneeRosterId: plannerAgent.id,
                  allowPaths: ['src/index.ts'],
                  optional: false,
                },
              ],
            },
            session,
          ),
        /already has an active plan/,
      );

      await handlers.reviewSubtask(
        { subtaskId: 'st_p01_v2_a', verdict: 'accept_and_merge' },
        session,
      );
      await handlers.submitFinalDelivery(
        { summary: 'V2 delivered', verificationNotes: 'Verified' },
        session,
      );

      // Un-PRed ready_to_merge plan must still block new proposals
      await assert.rejects(
        () =>
          handlers.proposePlan(
            {
              title: 'Blocked Before PR',
              summary: 'Should fail',
              subtasks: [
                {
                  id: 'st_blk_pr',
                  title: 'Blocked',
                  prompt: 'Noop',
                  dependsOn: [],
                  assigneeRosterId: plannerAgent.id,
                  allowPaths: ['src/index.ts'],
                  optional: false,
                },
              ],
            },
            session,
          ),
        /already has an active plan/,
      );

      // P07: createPlanPr with cleanupWorktrees: false retains integrationWorktreePath
      // AND unblocks proposing Plan #2 (and delegateSubtask)!
      const diffP07 = await planService.getPlanDiff(v2.planId, { statOnly: false });
      for (const f of parsePlanDiffToScopedDiff('ws', 'git', 'all_plan', diffP07).files) {
        for (const h of f.hunks)
          await planService.setHunkDecision(v2.planId, h.hunkKey, { decision: 'accepted' });
      }
      const revP07 = await planService.getPlanReviewState(v2.planId);
      const prOut = await planService.createPlanPr(v2.planId, {
        cleanupWorktrees: false,
        expectedIntegrationHeadSha: revP07.mergeReadiness!.integrationHeadSha!,
        expectedTargetHeadSha: revP07.mergeReadiness!.targetHeadSha!,
      });
      assert.equal(prOut.prUrl, 'https://github.com/acme/repo/pull/101');
      assert.ok(prOut.plan.integrationWorktreePath !== null);
      assert.equal(
        (store.repos.channels.findById(plannerChannel.id) as PlannerChannel).activePlanId,
        null,
      );

      const plan3 = await handlers.proposePlan(
        {
          title: 'Plan #3 After PR Without Cleanup',
          summary: 'Must succeed even when Plan #2 retained its worktree',
          subtasks: [
            {
              id: 'st_p07_plan3',
              title: 'Follow-up Task',
              prompt: 'Edit src/index.ts',
              dependsOn: [],
              assigneeRosterId: plannerAgent.id,
              allowPaths: ['src/index.ts'],
              optional: false,
            },
          ],
        },
        session,
      );
      assert.equal(plan3.status, 'awaiting_approval');
      assert.equal(store.repos.executionPlans.findById(plan3.planId)?.previousPlanId, null);
      assert.equal(
        (store.repos.channels.findById(plannerChannel.id) as PlannerChannel).activePlanId,
        plan3.planId,
      );
      // Plan #2 remains intact
      const v2After = store.repos.executionPlans.findById(v2.planId)!;
      assert.equal(v2After.status, 'ready_to_merge');
      assert.equal(v2After.prUrl, 'https://github.com/acme/repo/pull/101');
      assert.ok(v2After.integrationWorktreePath !== null);

      // Recovery on failed subtasks: reject accept_and_merge, allow request_changes/reassign/cancel
      await planService.approvePlan(plan3.planId, { baselineMode: 'clean_head' });
      await waitUntil(
        () => store.repos.subtasks.findById('st_p07_plan3')?.status === 'awaiting_review',
      );
      store.repos.subtasks.update('st_p07_plan3', { status: 'failed' });
      await assert.rejects(
        () =>
          handlers.reviewSubtask(
            { subtaskId: 'st_p07_plan3', verdict: 'accept_and_merge' },
            session,
          ),
        /Cannot review subtask "st_p07_plan3" while in status "failed"/,
      );
      const retryFailedRes = await handlers.reviewSubtask(
        {
          subtaskId: 'st_p07_plan3',
          verdict: 'request_changes',
          feedback: 'Recover failed subtask via review_subtask request_changes',
        },
        session,
      );
      assert.equal(retryFailedRes.outcome, 'scheduled_changes');
      assert.equal(retryFailedRes.subtaskStatus, 'changes_requested');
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
