import { nodeLocalFs } from '../../local-fs/node-local-fs.js';
import { HARNESS_DIR } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  PLANNER_MCP_TOOL_NAMES,
} from '@agent-delegate/contracts';
import { EventBus } from '../../bus/event-bus.js';
import { initializeStateRoot } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/sqlite-store.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { DriverRunService } from '../../../application/runs/index.js';
import { DaemonServer } from '../../../transport/http/daemon-server.js';
import { ProcessSupervisor } from '../../supervisor/process-supervisor.js';
import { ClaudeCodeDriver } from '../claude-code/claude-code-driver.js';
import { CodexDriver } from '../codex/codex-driver.js';
import { OpenCodeDriver } from '../opencode/opencode-driver.js';
import { PiDriver } from '../pi/pi-driver.js';
import { DriverRegistry } from './driver-registry.js';
import { McpPermissionServer, type PlannerMcpToolHandlers } from './mcp-permission-server.js';
import { PermissionBroker } from './permission-broker.js';
import type { AgentDriver, DriverTurnResult } from './types.js';

const FAKE_BINS: Readonly<Record<AdapterId, string>> = {
  'claude-code': path.join(HARNESS_DIR, 'fake-claude'),
  codex: path.join(HARNESS_DIR, 'fake-codex'),
  opencode: path.join(HARNESS_DIR, 'fake-opencode'),
  pi: path.join(HARNESS_DIR, 'fake-pi'),
  antigravity: path.join(HARNESS_DIR, 'fake-agy'),
};

async function collectTurn(
  driver: AgentDriver,
  req: Parameters<AgentDriver['startTurn']>[0],
): Promise<{ result: DriverTurnResult; events: CanonicalAgentEvent[] }> {
  const handle = driver.startTurn(req);
  const events: CanonicalAgentEvent[] = [];
  for await (const ev of handle.events) {
    events.push(ev);
  }
  const result = await handle.result;
  return { result, events };
}

function makeStubPlannerHandlers(
  calls: Array<{ tool: string; input: unknown }>,
): PlannerMcpToolHandlers {
  return {
    async listRosterAgents(input) {
      calls.push({ tool: 'list_roster_agents', input });
      return {
        agents: [
          {
            id: 'ag_exec_1',
            displayName: 'Executor 1',
            specialtySummary: 'TypeScript',
            adapterId: 'codex',
            model: null,
            skillNames: [],
            capabilities: DEFAULT_DRIVER_CAPABILITIES.codex,
            availability: 'available',
            activeRuns: 0,
            maxParallel: 2,
            quotaSummary: null,
            unavailableReason: null,
          },
        ],
        activeTotalRuns: 0,
        globalMaxParallel: 4,
      };
    },
    async proposePlan(input) {
      calls.push({ tool: 'propose_plan', input });
      return {
        planId: 'plan_stub_1',
        status: 'awaiting_approval',
        subtaskCount: input.subtasks.length,
        topologicalOrder: input.subtasks.map((s) => s.id),
        turnDirective: 'end_turn_and_await_wakeup',
      };
    },
    async updatePlanDag(input) {
      calls.push({ tool: 'update_plan_dag', input });
      return {
        planId: 'plan_stub_1',
        status: 'running',
        addedIds: input.add.map((s) => s.id),
        updatedIds: input.update.map((u) => u.id),
        cancelledIds: [...input.cancel],
        topologicalOrder: ['st_1'],
        turnDirective: 'end_turn_and_await_wakeup',
      };
    },
    async inspectSubtask(input) {
      calls.push({ tool: 'inspect_subtask', input });
      return {
        subtaskId: input.subtaskId,
        planId: 'plan_stub_1',
        title: 'Subtask 1',
        status: 'awaiting_review',
        assignee: {
          kind: 'roster',
          rosterAgentId: 'ag_exec_1',
          displayName: 'Executor 1',
          adapterId: 'codex',
        },
        allowPaths: ['src/feature.ts'],
        attemptCount: 1,
        summary: 'Implemented feature',
        verifyCommand: null,
        verifyExitCode: 0,
        verifyOutputTail: null,
        changedPaths: ['src/feature.ts'],
        outOfScopePaths: [],
        gitDiff: '+export const ok = true;\n',
        diffTruncated: false,
        logTail: ['done'],
      };
    },
    async reviewSubtask(input) {
      calls.push({ tool: 'review_subtask', input });
      if (input.verdict === 'accept_and_merge') {
        return {
          outcome: 'merged',
          subtaskId: input.subtaskId,
          subtaskStatus: 'merged',
          mergedCommit: '0123456789abcdef0123456789abcdef01234567',
          worktreeCleaned: true,
        };
      }
      return {
        outcome: 'scheduled_changes',
        subtaskId: input.subtaskId,
        subtaskStatus: 'changes_requested',
        turnDirective: 'end_turn_and_await_wakeup',
      };
    },
    async submitFinalDelivery(input) {
      calls.push({ tool: 'submit_final_delivery', input });
      return {
        planId: 'plan_stub_1',
        status: 'ready_to_merge',
        integrationBranch: 'integration/plan_stub_1',
        targetBranch: 'main',
        mergedSubtaskIds: ['st_1'],
        totalChangedFiles: 1,
        turnDirective: 'delivery_submitted',
      };
    },
    async delegateSubtask(input) {
      calls.push({ tool: 'delegate_subtask', input });
      return {
        delegationId: 'del_stub_1',
        subtaskId: 'st_delegated_1',
        status: 'pending',
        assigneeRosterId: input.assigneeRosterId,
        isolationUsed: input.isolationPreference,
        summary: `Delegated ${input.title}`,
      };
    },
  };
}

describe('W2-M5 Fake CLI Additive Scenarios & /mcp Client Support', { timeout: 90_000 }, () => {
  it('preserves SCENARIO_NAMES (11) & M4_SCENARIO_NAMES (3), exports M5_SCENARIO_NAMES (3), and maintains harness file hygiene', async () => {
    const controller = (await import(
      pathToFileURL(path.join(HARNESS_DIR, 'scenario-controller.mjs')).href
    )) as {
      SCENARIO_NAMES: readonly string[];
      M4_SCENARIO_NAMES: readonly string[];
      M5_SCENARIO_NAMES: readonly string[];
    };

    assert.deepEqual(
      [...controller.SCENARIO_NAMES],
      [
        'happy-chat',
        'happy-tools',
        'permission-hang',
        'resume-memory',
        'rate-limit',
        'orphan-grandchild',
        'exit0-error',
        'opencode-no-step-finish',
        'hang',
        'malformed-jsonl',
        'crash',
      ],
    );
    assert.deepEqual(
      [...controller.M4_SCENARIO_NAMES],
      ['stale-session', 'group-route', 'extract-requirement-card'],
    );
    assert.deepEqual(
      [...controller.M5_SCENARIO_NAMES],
      ['planner-mcp', 'worktree-edit', 'allow-paths-violation'],
    );

    const executables = ['fake-claude', 'fake-codex', 'fake-opencode', 'fake-pi'];
    const helpers = ['scenario-controller.mjs', 'mcp-http-client.mjs'];

    for (const name of executables) {
      const fullPath = path.join(HARNESS_DIR, name);
      if (process.platform !== 'win32') {
        const st = fs.statSync(fullPath);
        assert.equal(st.mode & 0o777, 0o755, `${name} must remain 0755`);
      }
      const src = fs.readFileSync(fullPath, 'utf8');
      assert.ok(src.startsWith('#!/usr/bin/env node\n'), `${name} must start with LF shebang`);
      assert.equal(src.includes('\r\n'), false, `${name} must use LF line endings`);
      assert.equal(src.includes('node:sqlite'), false);
      assert.equal(src.includes('@modelcontextprotocol'), false);
    }
    for (const name of helpers) {
      const fullPath = path.join(HARNESS_DIR, name);
      const src = fs.readFileSync(fullPath, 'utf8');
      assert.equal(src.includes('\r\n'), false, `${name} must use LF line endings`);
      assert.equal(src.includes('node:sqlite'), false);
      assert.equal(src.includes('@modelcontextprotocol'), false);
    }
  });

  it('mcp-http-client resolves mcp-config.json, CODEX_HOME/config.toml, and OPENCODE_CONFIG and calls /mcp tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-mcpclient-'));
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const calls: Array<{ tool: string; input: unknown }> = [];
    const mcpServer = new McpPermissionServer({
      permissionBroker: broker,
      daemonToken,
      plannerToolHandlers: makeStubPlannerHandlers(calls),
    });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const server = new DaemonServer({
      daemonToken,
      eventBus,
      sqliteWal: store.sqliteWal,
      supervisorBackend: 'process_group',
      host: '127.0.0.1',
      port: 0,
      writeDaemonInfoOnStart: false,
    });
    server.registerCustomAuthRoute(['POST', 'GET', 'DELETE'], '/mcp', (ctx) =>
      mcpServer.handleNodeRequest(ctx.req, ctx.res),
    );

    const mcpClient = (await import(
      pathToFileURL(path.join(HARNESS_DIR, 'mcp-http-client.mjs')).href
    )) as {
      resolveMcpServerFromEnv: (
        env?: NodeJS.ProcessEnv,
        preferredServerKey?: string | null,
      ) => { name: string; url: string; headers: Record<string, string> } | null;
      callMcpTool: (opts: {
        url: string;
        headers?: Record<string, string>;
        toolName: string;
        arguments?: Record<string, unknown>;
      }) => Promise<{
        ok: boolean;
        structuredContent?: unknown;
        rpcError?: { code: number; message: string };
      }>;
    };

    try {
      const addr = await server.start();
      const sbPlanner = await mounter.mountOverlay({
        sessionId: 'sess_mcp_client_planner',
        adapterId: 'codex',
        mcpUrl: `${addr.baseUrl}/mcp`,
        daemonToken,
      });
      mcpServer.registerSession({
        sessionId: sbPlanner.sessionId,
        runId: 'run_mcp_1',
        adapterId: 'codex',
        token: sbPlanner.sessionMcpToken,
        mcpSessionRole: 'planner',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        agentId: 'ag_planner',
      });

      const resolvedCodex = mcpClient.resolveMcpServerFromEnv(sbPlanner.env, 'agent-delegate');
      assert.ok(resolvedCodex !== null);
      assert.equal(resolvedCodex.url, `${addr.baseUrl}/mcp`);

      const resolvedOpenCode = mcpClient.resolveMcpServerFromEnv(
        { OPENCODE_CONFIG: sbPlanner.opencodeConfigPath },
        'agent-delegate',
      );
      assert.ok(resolvedOpenCode !== null);
      assert.equal(resolvedOpenCode.url, `${addr.baseUrl}/mcp`);

      const resolvedClaude = mcpClient.resolveMcpServerFromEnv(
        { MCP_CONFIG_PATH: sbPlanner.mcpConfigPath },
        'agent-delegate',
      );
      assert.ok(resolvedClaude !== null);
      assert.equal(resolvedClaude.url, `${addr.baseUrl}/mcp`);

      const listRes = await mcpClient.callMcpTool({
        url: resolvedCodex.url,
        headers: resolvedCodex.headers,
        toolName: 'list_roster_agents',
        arguments: { includeUnavailable: false },
      });
      assert.equal(listRes.ok, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.tool, 'list_roster_agents');

      // Executor token must get -32601 on planner tools
      const sbExec = await mounter.mountOverlay({
        sessionId: 'sess_mcp_client_exec',
        adapterId: 'codex',
        mcpUrl: `${addr.baseUrl}/mcp`,
        daemonToken,
      });
      mcpServer.registerSession({
        sessionId: sbExec.sessionId,
        runId: 'run_mcp_2',
        adapterId: 'codex',
        token: sbExec.sessionMcpToken,
        mcpSessionRole: 'executor',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
      });
      const resolvedExec = mcpClient.resolveMcpServerFromEnv(sbExec.env, 'agent-delegate');
      assert.ok(resolvedExec !== null);
      const blockedRes = await mcpClient.callMcpTool({
        url: resolvedExec.url,
        headers: resolvedExec.headers,
        toolName: 'propose_plan',
        arguments: {
          title: 'X',
          summary: 'Y',
          subtasks: [{ id: 'st_1', title: 'T', prompt: 'P', assigneeRosterId: 'ag_exec_1' }],
        },
      });
      assert.equal(blockedRes.ok, false);
      assert.equal(blockedRes.rpcError?.code, -32601);
    } finally {
      await server.stop();
      mcpServer.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('[scenario:planner-mcp] executes real /mcp planner tools via fake-claude, fake-codex, and fake-opencode', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-planner-mcp-'));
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
    const calls: Array<{ tool: string; input: unknown }> = [];
    const mcpServer = new McpPermissionServer({
      permissionBroker: broker,
      daemonToken,
      plannerToolHandlers: makeStubPlannerHandlers(calls),
    });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const server = new DaemonServer({
      daemonToken,
      eventBus,
      sqliteWal: store.sqliteWal,
      supervisorBackend: 'process_group',
      host: '127.0.0.1',
      port: 0,
      writeDaemonInfoOnStart: false,
    });
    server.registerCustomAuthRoute(['POST', 'GET', 'DELETE'], '/mcp', (ctx) =>
      mcpServer.handleNodeRequest(ctx.req, ctx.res),
    );

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: tmp,
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'],
      AGENT_DELEGATE_CODEX_BIN: FAKE_BINS.codex,
      AGENT_DELEGATE_OPENCODE_BIN: FAKE_BINS.opencode,
      AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
      AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
    };

    const drivers: ReadonlyArray<{
      id: 'claude-code' | 'codex' | 'opencode';
      driver: AgentDriver;
    }> = [
      {
        id: 'claude-code',
        driver: new ClaudeCodeDriver({
          supervisor,
          mounter,
          mcpServer,
          broker,
          userHomeDir: tmp,
          env: baseEnv,
        }),
      },
      {
        id: 'codex',
        driver: new CodexDriver({ supervisor, mounter, broker, env: baseEnv }),
      },
      {
        id: 'opencode',
        driver: new OpenCodeDriver({ supervisor, mounter, broker, env: baseEnv }),
      },
    ];

    try {
      const addr = await server.start();
      for (const { id, driver } of drivers) {
        const beforeCount = calls.length;
        const workDir = path.join(tmp, `planner-ws-${id}`);
        fs.mkdirSync(workDir, { recursive: true });
        const sessionId = `sess_pln_${id}`;
        const sb = await mounter.mountOverlay({
          sessionId,
          adapterId: id,
          mcpUrl: `${addr.baseUrl}/mcp`,
          daemonToken,
        });
        mcpServer.registerSession({
          sessionId,
          runId: `run_pln_${id}`,
          adapterId: id,
          token: sb.sessionMcpToken,
          mcpSessionRole: 'planner',
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          agentId: 'ag_planner',
        });

        const scenarioJson = JSON.stringify({
          scenario: 'planner-mcp',
          mcpActions: [
            { tool: 'list_roster_agents', arguments: { includeUnavailable: false } },
            {
              tool: 'propose_plan',
              arguments: {
                title: `Plan from ${id}`,
                summary: 'Test all 6 tools',
                subtasks: [
                  {
                    id: 'st_1',
                    title: 'Subtask 1',
                    prompt: 'Do work',
                    assigneeRosterId: 'ag_exec_1',
                    allowPaths: ['src/feature.ts'],
                  },
                ],
              },
            },
            { tool: 'inspect_subtask', arguments: { subtaskId: 'st_1' } },
            {
              tool: 'review_subtask',
              arguments: { subtaskId: 'st_1', verdict: 'accept_and_merge', feedback: 'Approved' },
            },
            {
              tool: 'update_plan_dag',
              arguments: {
                add: [
                  {
                    id: 'st_2',
                    title: 'Follow-up',
                    prompt: 'Check',
                    assigneeRosterId: 'ag_exec_1',
                    allowPaths: ['src/feature.ts'],
                  },
                ],
                update: [],
                cancel: [],
                reason: 'Add follow-up',
              },
            },
            {
              tool: 'submit_final_delivery',
              arguments: { summary: 'Done', verificationNotes: 'All good' },
            },
            {
              tool: 'delegate_subtask',
              arguments: {
                title: 'Quick task',
                prompt: 'Do quick task',
                assigneeRosterId: 'ag_exec_1',
                allowPaths: ['src/feature.ts'],
                isolationPreference: 'worktree',
              },
            },
          ],
        });

        const turn = await collectTurn(driver, {
          runId: `run_pln_${id}`,
          sessionId,
          prompt: '[scenario:planner-mcp] Plan and deliver',
          cwd: workDir,
          readOnly: true,
          workspaceBound: true,
          sandboxDir: sb.sandboxDir,
          mcpConfigPath: sb.mcpConfigPath,
          sessionMcpToken: sb.sessionMcpToken,
          env: { ...sb.env, ...baseEnv, FAKE_CLI_SCENARIO: scenarioJson },
        });
        assert.equal(
          turn.result.status,
          'completed',
          `${id} failed: ${turn.result.errorMessage ?? ''}`,
        );
        const newCalls = calls.slice(beforeCount).map((c) => c.tool);
        assert.deepEqual(newCalls, [
          'list_roster_agents',
          'propose_plan',
          'inspect_subtask',
          'review_subtask',
          'update_plan_dag',
          'submit_final_delivery',
          'delegate_subtask',
        ]);
        for (const expectedTool of PLANNER_MCP_TOOL_NAMES) {
          assert.ok(newCalls.includes(expectedTool), `${id} missing ${expectedTool}`);
        }
      }
    } finally {
      await supervisor.shutdownAll();
      await server.stop();
      mcpServer.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('[scenario:worktree-edit] and [scenario:allow-paths-violation] work safely across all 4 drivers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-worktree-scenarios-'));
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

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      HOME: tmp,
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'],
      AGENT_DELEGATE_CODEX_BIN: FAKE_BINS.codex,
      AGENT_DELEGATE_OPENCODE_BIN: FAKE_BINS.opencode,
      AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
      AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
    };

    const registry = new DriverRegistry();
    registry.register(
      new ClaudeCodeDriver({
        supervisor,
        mounter,
        mcpServer,
        broker,
        userHomeDir: tmp,
        env: baseEnv,
      }),
    );
    registry.register(new CodexDriver({ supervisor, mounter, broker, env: baseEnv }));
    registry.register(new OpenCodeDriver({ supervisor, mounter, broker, env: baseEnv }));
    registry.register(
      new PiDriver({ supervisor, mounter, broker, userHomeDir: tmp, env: baseEnv }),
    );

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
      statePaths: paths,
      env: baseEnv,
      userHomeDir: tmp,
    });

    try {
      for (const adapterId of ['claude-code', 'codex', 'opencode', 'pi'] as const) {
        const workDir = path.join(tmp, `wt-${adapterId}`);
        fs.mkdirSync(workDir, { recursive: true });
        const ws = store.repos.workspaces.create({
          id: `ws_${adapterId}`,
          name: `WS ${adapterId}`,
          repoPath: workDir,
        });

        // 1. In-scope worktree-edit succeeds and writes file inside workDir
        const editRun = await runs.create({
          workspaceId: ws.id,
          adapterId,
          cwd: workDir,
          workspaceBound: true,
          allowPaths: ['src/feature.ts'],
          prompt: '[scenario:worktree-edit] [edit:src/feature.ts] Add feature',
        });
        const editDone = await runs.waitForRun(editRun.runId);
        assert.equal(
          editDone.status,
          'completed',
          `${adapterId} worktree-edit failed: ${editDone.error ?? ''}`,
        );
        assert.equal(fs.existsSync(path.join(workDir, 'src', 'feature.ts')), true);

        // 2. Path escape attempt in [edit:../escaped.txt] must NOT write outside workDir
        const driver = registry.get(adapterId)!;
        const escapeSb = await mounter.mountOverlay({
          sessionId: `sess_escape_${adapterId}`,
          adapterId,
          daemonToken,
        });
        await collectTurn(driver, {
          runId: `run_escape_${adapterId}`,
          sessionId: `sess_escape_${adapterId}`,
          prompt: '[scenario:worktree-edit] [edit:../escaped.txt] Escape attempt',
          cwd: workDir,
          workspaceBound: true,
          sandboxDir: escapeSb.sandboxDir,
          mcpConfigPath: escapeSb.mcpConfigPath,
          sessionMcpToken: escapeSb.sessionMcpToken,
          env: { ...escapeSb.env, ...baseEnv },
        });
        assert.equal(fs.existsSync(path.join(tmp, 'escaped.txt')), false);

        // 3. allow-paths-violation writes out-of-scope file inside workDir and triggers allow_paths_violation
        const violationRun = await runs.create({
          workspaceId: ws.id,
          adapterId,
          cwd: workDir,
          workspaceBound: true,
          allowPaths: ['src/feature.ts'],
          prompt: '[scenario:allow-paths-violation] Touch disallowed file',
        });
        const violationDone = await runs.waitForRun(violationRun.runId);
        assert.equal(
          violationDone.status,
          'failed',
          `${adapterId} allow-paths-violation must fail`,
        );
        assert.equal(violationDone.policyFailureKind, 'allow_paths_violation');
      }
    } finally {
      await runs.disposeAll();
      await supervisor.shutdownAll();
      mcpServer.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
