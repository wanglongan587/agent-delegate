import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type CanonicalAgentEvent,
  PERMISSION_MCP_TOOL_NAME,
  PLANNER_MCP_TOOL_NAMES,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { buildClaudeTurnPlan, ClaudeCodeDriver } from '../../adapters/drivers/claude-code/index.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import {
  evaluatePermissionPolicy,
  getStartupToolPolicy,
} from '../../adapters/drivers/core/permission-policy.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import { PiDriver } from '../../adapters/drivers/pi/pi-driver.js';
import { ProcessSupervisor } from '../../adapters/supervisor/process-supervisor.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../../application/runs/index.js';
import { createTempGitRepo, FAKE_BINS } from '@agent-delegate/test-kit';

const CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function makeRecordingDriver(opts?: { readonly writeFileInCwd?: string }): {
  driver: AgentDriver;
  requests: DriverTurnRequest[];
} {
  const requests: DriverTurnRequest[] = [];
  const driver: AgentDriver = {
    adapterId: 'claude-code',
    capabilities: CAPS,
    async probe() {
      return {
        adapterId: 'claude-code',
        installed: true,
        executablePath: '/bin/fake-claude',
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: CAPS,
      };
    },
    startTurn(req: DriverTurnRequest): DriverTurnHandle {
      requests.push(req);
      const ts = new Date().toISOString();
      if (opts?.writeFileInCwd && req.cwd) {
        fs.writeFileSync(path.join(req.cwd, opts.writeFileInCwd), 'modified by executor\n', 'utf8');
      }
      async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
        yield createCanonicalEvent({
          type: 'turn_started',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          adapterId: 'claude-code',
        });
        yield createCanonicalEvent({
          type: 'text_delta',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          delta: 'done',
        });
        yield createCanonicalEvent({
          type: 'turn_completed',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: ts,
          nativeSessionId: 'nat_m5_1',
        });
      }
      const result: Promise<DriverTurnResult> = Promise.resolve({
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId: 'claude-code',
        status: 'completed',
        nativeSessionId: 'nat_m5_1',
        processRunId: req.runId,
        logPath: null,
        stderrPath: null,
        text: 'done',
        durationMs: 2,
        exitCode: 0,
      });
      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId: 'claude-code',
        events: events(),
        result,
        async abort() {},
      };
    },
    async resolvePermission() {},
    async disposeSession() {},
  };
  return { driver, requests };
}

describe('W2-M5 DriverRunService, TrustGuard & Driver Wiring', { timeout: 120_000 }, () => {
  it('populates allowedMcpTools ONLY for planner role, allows Planner MCP tools under readOnly: true, and updates Claude startup policy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-m5-role-'));
    const repoDir = createTempGitRepo(tmp, 'repo');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();
    const { driver, requests } = makeRecordingDriver();
    registry.register(driver);

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45125',
      daemonToken,
      userHomeDir: tmp,
      env: {},
      keepCompletedSessions: true,
    });

    try {
      // 1. Planner run under readOnly: true gets all Planner MCP + approve_tool names
      const plannerRun = await service.create(
        {
          adapterId: 'claude-code',
          prompt: 'Plan the DAG',
          cwd: repoDir,
          sessionId: 'pln_ch1_a1',
          readOnly: true,
          workspaceBound: true,
        },
        {
          mcpSessionRole: 'planner',
          personaPromptOverride: 'You are an ephemeral or overridden planner persona.',
        },
      );
      await service.waitForRun(plannerRun.runId);

      const plannerReq = requests[0]!;
      assert.equal(plannerReq.mcpSessionRole, 'planner');
      assert.match(plannerReq.systemPrompt ?? '', /overridden planner persona/);
      assert.ok(Array.isArray(plannerReq.allowedMcpTools));

      for (const toolName of PLANNER_MCP_TOOL_NAMES) {
        assert.ok(plannerReq.allowedMcpTools.includes(toolName));
        assert.ok(plannerReq.allowedMcpTools.includes(`mcp__agent-delegate__${toolName}`));
        assert.ok(plannerReq.allowedMcpTools.includes(`mcp__agent_delegate__${toolName}`));
      }
      assert.ok(plannerReq.allowedMcpTools.includes(PERMISSION_MCP_TOOL_NAME));
      assert.ok(plannerReq.allowedMcpTools.includes('mcp__agent-delegate__approve_tool'));
      assert.ok(plannerReq.allowedMcpTools.includes('mcp__agent_delegate__approve_tool'));

      // PermissionPolicy allows planner MCP tools even under readOnly: true, while denying Edit
      for (const allowedName of plannerReq.allowedMcpTools) {
        const decision = evaluatePermissionPolicy({
          toolName: allowedName,
          rawInput: {},
          context: {
            cwd: repoDir,
            readOnly: true,
            workspaceBound: true,
            allowedMcpTools: plannerReq.allowedMcpTools,
          },
        });
        assert.equal(decision.decision, 'allow', `Expected allow for ${allowedName}`);
      }
      assert.equal(
        evaluatePermissionPolicy({
          toolName: 'Edit',
          rawInput: { file_path: 'README.md' },
          context: {
            cwd: repoDir,
            readOnly: true,
            workspaceBound: true,
            allowedMcpTools: plannerReq.allowedMcpTools,
          },
        }).decision,
        'deny',
      );

      // getStartupToolPolicy & buildClaudeTurnPlan include planner MCP tools in --allowedTools under readOnly: true
      const startupPolicy = getStartupToolPolicy({
        readOnly: true,
        workspaceBound: true,
        allowedMcpTools: plannerReq.allowedMcpTools,
      });
      assert.equal(startupPolicy.mode, 'read_only');
      assert.ok(startupPolicy.claudeAllowedTools.includes('mcp__agent-delegate__propose_plan'));

      const claudePlan = buildClaudeTurnPlan(plannerReq, { env: {}, hasMcpServer: true });
      const allowedIdx = claudePlan.args.indexOf('--allowedTools');
      assert.ok(allowedIdx >= 0);
      assert.ok(claudePlan.args[allowedIdx + 1]?.includes('mcp__agent-delegate__propose_plan'));

      // 2. Executor & group_member runs NEVER receive Planner MCP tools in allowedMcpTools
      for (const role of ['executor', 'group_member'] as const) {
        const run = await service.create(
          {
            adapterId: 'claude-code',
            prompt: 'Execute task',
            cwd: repoDir,
            sessionId: `sess_${role}_1`,
            readOnly: role === 'group_member',
            workspaceBound: true,
          },
          { mcpSessionRole: role },
        );
        await service.waitForRun(run.runId);
        const req = requests.at(-1)!;
        const allowed = req.allowedMcpTools ?? [];
        for (const plannerTool of PLANNER_MCP_TOOL_NAMES) {
          assert.equal(allowed.includes(plannerTool), false);
          assert.equal(allowed.includes(`mcp__agent-delegate__${plannerTool}`), false);
          assert.equal(allowed.includes(`mcp__agent_delegate__${plannerTool}`), false);
        }
      }
    } finally {
      await service.disposeAll();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('defaults allowWholeWorkspace to false and honors explicit allowWholeWorkspace: true when readOnly !== true', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drs-m5-whole-'));
    const repoDir = createTempGitRepo(tmp, 'repo');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();
    const { driver, requests } = makeRecordingDriver({ writeFileInCwd: 'notes.txt' });
    registry.register(driver);

    const service = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:45125',
      daemonToken,
      userHomeDir: tmp,
      env: {},
    });

    try {
      // 1. Omitted allowWholeWorkspace -> fails on write with allow_paths_violation
      const rDefault = await service.create({
        adapterId: 'claude-code',
        prompt: 'Edit notes.txt',
        cwd: repoDir,
        allowPaths: [],
      });
      const cDefault = await service.waitForRun(rDefault.runId);
      assert.equal(cDefault.status, 'failed');
      assert.equal(cDefault.policyFailureKind, 'allow_paths_violation');
      assert.equal(requests[0]?.allowWholeWorkspace, undefined);

      // Remove notes.txt so baseline is clean again
      fs.rmSync(path.join(repoDir, 'notes.txt'), { force: true });

      // 2. Explicit allowWholeWorkspace: true & readOnly: false -> succeeds!
      const rWhole = await service.create(
        {
          adapterId: 'claude-code',
          prompt: 'Edit notes.txt',
          cwd: repoDir,
          allowPaths: [],
          readOnly: false,
        },
        { allowWholeWorkspace: true },
      );
      const cWhole = await service.waitForRun(rWhole.runId);
      assert.equal(cWhole.status, 'completed');
      assert.equal(requests[1]?.allowWholeWorkspace, true);

      fs.rmSync(path.join(repoDir, 'notes.txt'), { force: true });

      // 3. Explicit allowWholeWorkspace: true WITH readOnly: true -> STILL fails!
      const rRo = await service.create(
        {
          adapterId: 'claude-code',
          prompt: 'Edit notes.txt',
          cwd: repoDir,
          allowPaths: [],
          readOnly: true,
        },
        { allowWholeWorkspace: true },
      );
      const cRo = await service.waitForRun(rRo.runId);
      assert.equal(cRo.status, 'failed');
      assert.equal(cRo.policyFailureKind, 'allow_paths_violation');
    } finally {
      await service.disposeAll();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ClaudeCodeDriver and PiDriver forward allowWholeWorkspace accurately and ClaudeCodeDriver preserves allowedMcpTools in MCP trustContext', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-drv-m5-fwd-'));
    const repoDir = createTempGitRepo(tmp, 'repo');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const realMounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
      backend: 'process_group',
    });

    const verifyCalls: Array<{
      readonly readOnly?: boolean;
      readonly allowWholeWorkspace?: boolean;
    }> = [];
    const spyMounter = {
      captureWorkspaceBaseline: (
        cwd: Parameters<SessionOverlay['captureWorkspaceBaseline']>[0],
        opts?: Parameters<SessionOverlay['captureWorkspaceBaseline']>[1],
      ) => realMounter.captureWorkspaceBaseline(cwd, opts),
      verifyAllowPaths: (
        cwd: Parameters<SessionOverlay['verifyAllowPaths']>[0],
        baseline: Parameters<SessionOverlay['verifyAllowPaths']>[1],
        allowPaths: Parameters<SessionOverlay['verifyAllowPaths']>[2],
        opts?: Parameters<SessionOverlay['verifyAllowPaths']>[3],
      ) => {
        verifyCalls.push({
          ...(opts?.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
          ...(opts?.allowWholeWorkspace !== undefined
            ? { allowWholeWorkspace: opts.allowWholeWorkspace }
            : {}),
        });
        return realMounter.verifyAllowPaths(cwd, baseline, allowPaths, opts);
      },
    };

    const env = {
      ...process.env,
      AGENT_DELEGATE_CLAUDE_BIN: FAKE_BINS['claude-code'],
      AGENT_DELEGATE_PI_BIN: FAKE_BINS.pi,
      AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
    };

    try {
      const claude = new ClaudeCodeDriver({
        supervisor,
        mounter: spyMounter,
        mcpServer,
        broker,
        env,
        userHomeDir: tmp,
        keepMcpSessionAcrossTurns: true,
      });

      const mountedClaude = await realMounter.mountOverlay({
        sessionId: 'pln_claude_1',
        adapterId: 'claude-code',
        cwd: repoDir,
        mcpUrl: 'http://127.0.0.1:45125/mcp',
      });

      const h1 = claude.startTurn({
        runId: `run_claude_m5_${crypto.randomUUID()}`,
        sessionId: 'pln_claude_1',
        prompt: '[scenario:happy-chat] plan',
        cwd: repoDir,
        readOnly: true,
        mcpSessionRole: 'planner',
        allowedMcpTools: ['mcp__agent-delegate__propose_plan'],
        mcpConfigPath: mountedClaude.mcpConfigPath,
        sessionMcpToken: mountedClaude.sessionMcpToken,
        allowWholeWorkspace: true,
      });
      const r1 = await h1.result;
      assert.equal(r1.status, 'completed');
      assert.equal(mcpServer.getSession('pln_claude_1')?.mcpSessionRole, 'planner');
      // readOnly: true overrides allowWholeWorkspace: true
      assert.equal(verifyCalls[0]?.allowWholeWorkspace, false);

      // approve_tool with mcp__agent-delegate__propose_plan under readOnly: true is allowed via forwarded allowedMcpTools
      const webApprove = await mcpServer.handleWebRequest(
        new Request('http://127.0.0.1:45125/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${mountedClaude.sessionMcpToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'approve_tool',
              arguments: {
                tool_name: 'mcp__agent-delegate__propose_plan',
                input: {},
              },
            },
          }),
        }),
      );
      assert.equal(webApprove.status, 200);
      const approvePayload = (await webApprove.json()) as {
        result?: {
          content?: Array<{ type?: string; text?: string }>;
          structuredContent?: unknown;
        };
      };
      assert.equal(approvePayload.result?.structuredContent, undefined);
      const approveTextPayload = JSON.parse(approvePayload.result?.content?.[0]?.text ?? '{}') as {
        behavior?: string;
      };
      assert.equal(approveTextPayload.behavior, 'allow');

      // Writable Claude turn with explicit allowWholeWorkspace: true
      const h2 = claude.startTurn({
        runId: `run_claude_m5_${crypto.randomUUID()}`,
        sessionId: 'sub_claude_2',
        prompt: '[scenario:happy-chat] edit',
        cwd: repoDir,
        readOnly: false,
        allowPaths: [],
        allowWholeWorkspace: true,
      });
      const r2 = await h2.result;
      assert.equal(r2.status, 'completed');
      assert.equal(verifyCalls[1]?.allowWholeWorkspace, true);

      // PiDriver forwards allowWholeWorkspace: false by default, true when explicit
      const pi = new PiDriver({
        supervisor,
        mounter: spyMounter,
        broker,
        env,
        userHomeDir: tmp,
      });
      const mountedPi = await realMounter.mountOverlay({
        sessionId: 'sub_pi_1',
        adapterId: 'pi',
        cwd: repoDir,
      });
      const p1 = pi.startTurn({
        runId: `run_pi_m5_${crypto.randomUUID()}`,
        sessionId: 'sub_pi_1',
        prompt: '[scenario:happy-chat] pi',
        cwd: repoDir,
        sandboxDir: mountedPi.sandboxDir,
        allowPaths: [],
      });
      assert.equal((await p1.result).status, 'completed');
      assert.equal(verifyCalls[2]?.allowWholeWorkspace, false);

      const p2 = pi.startTurn({
        runId: `run_pi_m5_${crypto.randomUUID()}`,
        sessionId: 'sub_pi_1',
        prompt: '[scenario:happy-chat] pi whole',
        cwd: repoDir,
        sandboxDir: mountedPi.sandboxDir,
        allowPaths: [],
        allowWholeWorkspace: true,
      });
      assert.equal((await p2.result).status, 'completed');
      assert.equal(verifyCalls[3]?.allowWholeWorkspace, true);
    } finally {
      await supervisor.shutdownAll();
      mcpServer.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
