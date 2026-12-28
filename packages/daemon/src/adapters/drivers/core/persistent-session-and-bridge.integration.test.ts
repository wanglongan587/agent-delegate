import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import {
  PLANNER_MCP_TOOL_NAMES,
  type CanonicalAgentEvent,
  type ListRosterAgentsOutput,
  type ProposePlanOutput,
} from '@agent-delegate/contracts';
import type { StdoutLineFrame } from '../../supervisor/byte-offset-streamer.js';
import { buildCodexConfigToml } from '../../git-overlay/codex-config-builder.js';
import { resolveMcpStdioBridgePath } from '../../../ports/mcp-bridge-paths.js';
import { buildClaudeMcpConfig, buildOpenCodeConfig } from '../../git-overlay/mcp-config.js';
import {
  collect,
  createDriverHarnessWith,
  createLiveHarnessWith,
  FAKE_CLAUDE,
  type HarnessOptions,
  type HarnessOptions as LiveHarnessOptions,
  isPidAlive,
  TEST_TIMEOUT_MS,
  waitForCondition,
} from '@agent-delegate/test-kit';
import { ClaudeCodeDriver } from '../claude-code/claude-code-driver.js';
import { ClaudeStreamParser } from '../claude-code/claude-stream-parser.js';
import { CODEX_KNOWN_MODELS } from '../codex/codex-config-injector.js';
import { CodexDriver } from '../codex/codex-driver.js';
import { createCodexExecState, parseCodexExecLine } from '../codex/codex-exec-parser.js';
import { mapAppServerNotification } from '../codex/codex-notification-mapper.js';
import { OpenCodeDriver } from '../opencode/opencode-driver.js';
import { parseOpenCodeModelRef } from '../opencode/opencode-serve-client.js';
import { createOpenCodeSseMapperState, mapServeEvent } from '../opencode/opencode-sse-mapper.js';
import { buildPiTurnPlan, parsePiHelpSupportedFlags } from '../pi/pi-config-injector.js';
import { PiDriver } from '../pi/pi-driver.js';
import type { PlannerMcpToolHandlers } from './mcp-permission-server.js';
import { initializeStateRoot } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { type SessionOverlayOptions } from '../../git-overlay/types.js';
import { ProcessSupervisor } from '../../supervisor/index.js';
import { PermissionBroker } from './permission-broker.js';
import { McpPermissionServer } from './mcp-permission-server.js';

function createHarness(prefix: string, opts?: HarnessOptions) {
  return createDriverHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createBroker: ({ repository, onPermissionRequested }) =>
        new PermissionBroker({
          repository,
          onEvent: (ev) => {
            if (ev.type === 'permission_requested') onPermissionRequested(ev.requestId);
          },
        }),
      createMounter: (args) => new SessionOverlay(args),
      createMcpServer: (args) => new McpPermissionServer(args),
    },
    prefix,
    opts,
  );
}

function createLiveHarness(prefix: string, opts?: LiveHarnessOptions) {
  return createLiveHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createMounter: (args) => {
        const mounterOptions: SessionOverlayOptions = args;
        return { mounter: new SessionOverlay(mounterOptions), mounterOptions };
      },
      createBroker: (repository) => new PermissionBroker({ repository }),
    },
    prefix,
    opts,
  );
}

const T = { timeout: TEST_TIMEOUT_MS };

function frameFor(obj: unknown, offset = 0): StdoutLineFrame {
  const line = JSON.stringify(obj);
  return {
    filePath: '/tmp/test-agent.jsonl',
    byteOffset: offset,
    byteLength: Buffer.byteLength(line, 'utf8'),
    line,
    terminatedBy: 'lf',
  };
}

describe('Phase 1 — Pure Node stdio MCP bridge, persistent session pools, and real-CLI protocol parity', () => {
  it(
    'mcp-stdio-bridge.mjs stays <100 lines and forwards initialize, tools/list, planner tools, and approve_tool over stdio',
    T,
    async () => {
      const bridgePath = resolveMcpStdioBridgePath();
      assert.equal(fs.existsSync(bridgePath), true, `Bridge file must exist at ${bridgePath}`);
      const lineCount = fs.readFileSync(bridgePath, 'utf8').trimEnd().split('\n').length;
      assert.ok(
        lineCount < 100,
        `mcp-stdio-bridge.mjs must be <100 lines per SPEC, got ${lineCount}`,
      );

      const h = await createHarness('ad-p1-bridge-');
      const mcp = await h.startMcpServer();
      try {
        const invokedTools: string[] = [];
        const stubHandlers: PlannerMcpToolHandlers = {
          async listRosterAgents(): Promise<ListRosterAgentsOutput> {
            invokedTools.push('list_roster_agents');
            return { agents: [], activeTotalRuns: 0, globalMaxParallel: 4 };
          },
          async proposePlan(): Promise<ProposePlanOutput> {
            invokedTools.push('propose_plan');
            return {
              planId: 'plan_bridge_1',
              status: 'awaiting_approval',
              subtaskCount: 1,
              topologicalOrder: ['sub_1'],
              turnDirective: 'end_turn_and_await_wakeup',
            };
          },
          async inspectSubtask() {
            invokedTools.push('inspect_subtask');
            throw new Error('not used');
          },
          async reviewSubtask() {
            invokedTools.push('review_subtask');
            throw new Error('not used');
          },
          async updatePlanDag() {
            invokedTools.push('update_plan_dag');
            throw new Error('not used');
          },
          async submitFinalDelivery() {
            invokedTools.push('submit_final_delivery');
            throw new Error('not used');
          },
          async delegateSubtask() {
            invokedTools.push('delegate_subtask');
            throw new Error('not used');
          },
        };
        mcp.server.setPlannerToolHandlers(stubHandlers);

        const sessionToken = 'tok_bridge_planner_1234567890';
        mcp.server.registerSession({
          sessionId: 'sess_bridge_1',
          runId: 'run_bridge_1',
          adapterId: 'claude-code',
          token: sessionToken,
          processRunId: null,
          workspaceId: null,
          channelId: null,
          subtaskId: null,
          agentId: null,
          mcpSessionRole: 'planner',
          trustContext: {
            cwd: h.repoDir,
            trustMode: 'strict',
            readOnly: false,
            workspaceBound: true,
            disableAllTools: false,
            interactiveApproval: true,
          },
          onEvent: () => {},
        });

        const child = spawn(process.execPath, [bridgePath], {
          env: {
            ...process.env,
            AGENT_DELEGATE_MCP_URL: mcp.url,
            AGENT_DELEGATE_MCP_TOKEN: sessionToken,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const rl = readline.createInterface({ input: child.stdout });
        try {
          const responses = new Map<number, Record<string, unknown>>();
          const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
          rl.on('line', (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            const id = typeof parsed['id'] === 'number' ? parsed['id'] : null;
            if (id !== null) {
              const waiter = waiters.get(id);
              if (waiter !== undefined) {
                waiters.delete(id);
                waiter(parsed);
              } else {
                responses.set(id, parsed);
              }
            }
          });

          const rpc = (
            id: number,
            method: string,
            params: Record<string, unknown> = {},
          ): Promise<Record<string, unknown>> => {
            const p = new Promise<Record<string, unknown>>((resolve, reject) => {
              const existing = responses.get(id);
              if (existing !== undefined) {
                responses.delete(id);
                resolve(existing);
                return;
              }
              const timer = setTimeout(() => {
                waiters.delete(id);
                reject(new Error(`RPC ${method} (#${id}) timed out`));
              }, 10_000);
              waiters.set(id, (msg) => {
                clearTimeout(timer);
                resolve(msg);
              });
            });
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
            return p;
          };

          const initRes = await rpc(1, 'initialize', {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'stdio-bridge-test', version: '1.0.0' },
          });
          assert.equal(
            initRes['error'],
            undefined,
            `initialize failed: ${JSON.stringify(initRes)}`,
          );

          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
          );

          const listRes = await rpc(2, 'tools/list');
          const tools = (
            (listRes['result'] as Record<string, unknown>)['tools'] as Array<{ name: string }>
          ).map((t) => t.name);
          assert.equal(
            tools.includes('approve_tool'),
            true,
            `Missing approve_tool in ${JSON.stringify(tools)}`,
          );
          for (const plannerTool of PLANNER_MCP_TOOL_NAMES) {
            assert.equal(
              tools.includes(plannerTool),
              true,
              `Missing ${plannerTool} in ${JSON.stringify(tools)}`,
            );
          }

          const rosterRes = await rpc(3, 'tools/call', {
            name: 'list_roster_agents',
            arguments: { includeUnavailable: true },
          });
          assert.equal(rosterRes['error'], undefined);
          assert.deepEqual(invokedTools, ['list_roster_agents']);

          // Suspend on approve_tool until PermissionBroker resolves it.
          const approvePromise = rpc(4, 'tools/call', {
            name: 'approve_tool',
            arguments: { tool_name: 'Bash', input: { command: 'echo bridge-ok' } },
          });
          await waitForCondition(() => h.pendingIds.length === 1);
          h.broker.resolve(h.pendingIds[0]!, 'allow_once');
          const approveRes = await approvePromise;
          const contentText =
            (
              (approveRes['result'] as Record<string, unknown>)['content'] as Array<{
                text: string;
              }>
            )[0]?.text ?? '';
          assert.equal(JSON.parse(contentText)['behavior'], 'allow');

          child.stdin.end();
          const exitCode = await new Promise<number | null>((resolve) => {
            child.once('exit', (code) => resolve(code));
          });
          assert.equal(exitCode, 0, 'mcp-stdio-bridge.mjs must exit 0 cleanly on stdin EOF');
        } finally {
          rl.close();
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        }
      } finally {
        await mcp.close();
        await h.cleanup();
      }
    },
  );

  it('sandbox MCP config generates stdio bridge entries when daemonMcpTransport=stdio and uses developer_instructions for Codex', () => {
    const bridgePath = resolveMcpStdioBridgePath();
    const claudeCfg = buildClaudeMcpConfig({
      mcpServerName: 'agent-delegate',
      mcpUrl: 'http://127.0.0.1:4321/mcp',
      sessionMcpToken: 'tok_stdio_1234',
      daemonMcpTransport: 'stdio',
      mcpRefs: [],
    });
    const claudeServers = claudeCfg['mcpServers'] as Record<string, Record<string, unknown>>;
    const claudeEntry = claudeServers['agent-delegate']!;
    assert.equal(claudeEntry['type'], 'stdio');
    assert.equal(claudeEntry['command'], process.execPath);
    assert.deepEqual(claudeEntry['args'], [bridgePath]);

    const opencodeCfg = buildOpenCodeConfig({
      mcpServerName: 'agent-delegate',
      mcpUrl: 'http://127.0.0.1:4321/mcp',
      sessionMcpToken: 'tok_stdio_1234',
      daemonMcpTransport: 'stdio',
      mcpRefs: [],
      systemPromptPath: '/tmp/sp.md',
      systemPromptContent: 'You are helpful.',
      readOnly: false,
      disableAllTools: false,
      workspaceBound: true,
      trustMode: 'sandbox_smart',
    });
    const ocEntry = (opencodeCfg['mcp'] as Record<string, Record<string, unknown>>)[
      'agent-delegate'
    ]!;
    assert.equal(ocEntry['type'], 'local');
    assert.deepEqual(ocEntry['command'], [process.execPath, bridgePath]);

    const codexToml = buildCodexConfigToml({
      mcpServerName: 'agent-delegate',
      mcpUrl: 'http://127.0.0.1:4321/mcp',
      sessionMcpToken: 'tok_stdio_1234',
      daemonMcpTransport: 'stdio',
      mcpRefs: [],
      systemPromptPath: '/tmp/sp.md',
      systemPromptContent: 'Line 1\nUse "developer_instructions" safely.',
      trustMode: 'sandbox_smart',
      readOnly: false,
      disableAllTools: false,
      workspaceBound: true,
    });
    assert.equal(
      codexToml.includes('model_instructions_file'),
      false,
      'Codex config must not overwrite base prompt via model_instructions_file',
    );
    assert.equal(
      codexToml.includes(
        `developer_instructions = ${JSON.stringify('Line 1\nUse "developer_instructions" safely.')}`,
      ),
      true,
      `Codex config must use developer_instructions; got:\n${codexToml}`,
    );
    assert.equal(
      codexToml.includes(JSON.stringify(bridgePath)),
      true,
      'Codex stdio MCP config must reference mcp-stdio-bridge.mjs',
    );
  });

  it(
    'ClaudeCodeDriver persistentSessionPool reuses PID across turns, rotates immutable logs, handles disposeSession + cold --resume, and respawns after SIGKILL',
    T,
    async () => {
      const h = await createHarness('ad-p1-claude-pool-');
      const driver = new ClaudeCodeDriver({
        supervisor: h.supervisor,
        mounter: h.mounter,
        broker: h.broker,
        env: h.env,
        persistentSessionPool: true,
        persistentIdleTtlMs: 60_000,
      });
      try {
        const sessionId = 'sess_claude_pool_1';
        const turn1Handle = driver.startTurn({
          runId: h.runId('claude_pool_t1'),
          sessionId,
          prompt: '[scenario:resume-memory] POOL_TOKEN_CLAUDE_99',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
        });
        const events1 = await collect(turn1Handle);
        const res1 = await turn1Handle.result;
        assert.equal(res1.status, 'completed');
        assert.ok(res1.nativeSessionId);
        assert.equal(h.supervisor.specs.length, 1);
        const pid1 = h.supervisor.handles[0]!.pid!;
        assert.equal(isPidAlive(pid1), true, 'Warm Claude process must remain alive after Turn 1');
        assert.equal(
          events1.some((e) => e.type === 'thinking_delta'),
          true,
        );
        const log1BytesBefore = fs.readFileSync(res1.logPath!);

        // Turn 2 reuses the exact warm process AND rotates agent.jsonl!
        const turn2Handle = driver.startTurn({
          runId: h.runId('claude_pool_t2'),
          sessionId,
          resumeNativeSessionId: res1.nativeSessionId!,
          prompt: '[scenario:resume-memory] recall token',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
        });
        await collect(turn2Handle);
        const res2 = await turn2Handle.result;
        assert.equal(res2.status, 'completed');
        assert.equal(
          h.supervisor.specs.length,
          1,
          'Turn 2 must reuse warm Claude process without respawning',
        );
        assert.equal(res2.processRunId, res1.processRunId);
        assert.notEqual(
          res2.logPath,
          res1.logPath,
          'Turn 2 must write to a rotated per-turn agent.jsonl',
        );
        assert.deepEqual(
          fs.readFileSync(res1.logPath!),
          log1BytesBefore,
          'Turn 1 agent.jsonl must remain immutable',
        );
        assert.equal(res2.text.includes('POOL_TOKEN_CLAUDE_99'), true);

        // Kill the warm child unexpectedly -> Turn 3 auto-respawns cleanly!
        process.kill(pid1, 'SIGKILL');
        await waitForCondition(() => !isPidAlive(pid1));
        const turn3Handle = driver.startTurn({
          runId: h.runId('claude_pool_t3'),
          sessionId,
          resumeNativeSessionId: res1.nativeSessionId!,
          prompt: '[scenario:resume-memory] after crash',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
        });
        await collect(turn3Handle);
        const res3 = await turn3Handle.result;
        assert.equal(res3.status, 'completed');
        assert.equal(
          h.supervisor.specs.length,
          2,
          'Turn 3 must respawn after warm process SIGKILL',
        );
        assert.equal(h.supervisor.specs[1]!.args?.includes('--resume'), true);
        assert.equal(res3.text.includes('POOL_TOKEN_CLAUDE_99'), true);
        const pid3 = h.supervisor.handles[1]!.pid!;
        assert.equal(isPidAlive(pid3), true);

        // disposeSession reaps the warm process; Turn 4 cold-resumes cleanly.
        await driver.disposeSession(sessionId);
        await waitForCondition(() => !isPidAlive(pid3));
        const turn4Handle = driver.startTurn({
          runId: h.runId('claude_pool_t4'),
          sessionId,
          resumeNativeSessionId: res1.nativeSessionId!,
          prompt: '[scenario:resume-memory] after dispose',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
        });
        await collect(turn4Handle);
        const res4 = await turn4Handle.result;
        assert.equal(res4.status, 'completed');
        assert.equal(h.supervisor.specs.length, 3);
        assert.equal(h.supervisor.specs[2]!.args?.includes('--resume'), true);
      } finally {
        await driver.disposeAll();
        await h.cleanup();
      }
    },
  );

  it(
    'CodexDriver persistentSessionPool reuses app-server PID across turns, rotates logs, respawns on crash, and probe() discovers models',
    T,
    async () => {
      const h = await createLiveHarness('ad-p1-codex-pool-');
      const driver = new CodexDriver({
        supervisor: h.supervisor,
        mounter: h.mounter,
        broker: h.broker,
        env: h.env,
        userHomeDir: h.home,
        persistentSessionPool: true,
        persistentIdleTtlMs: 60_000,
      });
      try {
        // probe() unauthenticated + unconfigured -> []
        const unauth = await driver.probe({ env: h.env, userHomeDir: h.home });
        assert.deepEqual(unauth.availableModels, []);
        // probe() authenticated + configured model in config.toml
        fs.writeFileSync(
          path.join(h.codexHome, 'config.toml'),
          'model = "gpt-5.3-codex-custom"\n',
          'utf8',
        );
        const authEnv = { ...h.env, OPENAI_API_KEY: 'sk-test-probe' };
        const authed = await driver.probe({ env: authEnv, userHomeDir: h.home });
        assert.equal(authed.authStatus, 'authenticated');
        assert.equal(authed.availableModels[0], 'gpt-5.3-codex-custom');
        for (const known of CODEX_KNOWN_MODELS) {
          assert.equal(authed.availableModels.includes(known), true);
        }

        const sessionId = 'sess_codex_pool_1';
        const t1 = driver.startTurn({
          runId: h.runId('codex_pool_t1'),
          sessionId,
          prompt: '[scenario:resume-memory] POOL_TOKEN_CODEX_77',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
          systemPrompt: 'Follow strict engineering discipline.',
        });
        await collect(t1);
        const res1 = await t1.result;
        assert.equal(res1.status, 'completed');
        assert.ok(res1.nativeSessionId);
        assert.equal(h.spawns.length, 1);
        const log1Before = fs.readFileSync(res1.logPath!);

        const t2 = driver.startTurn({
          runId: h.runId('codex_pool_t2'),
          sessionId,
          resumeNativeSessionId: res1.nativeSessionId!,
          prompt: '[scenario:resume-memory] verify codex memory',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
          systemPrompt: 'Follow strict engineering discipline.',
        });
        await collect(t2);
        const res2 = await t2.result;
        assert.equal(res2.status, 'completed');
        assert.equal(
          h.spawns.length,
          1,
          'Turn 2 must reuse warm codex app-server without respawning',
        );
        assert.equal(res2.processRunId, res1.processRunId);
        assert.notEqual(
          res2.logPath,
          res1.logPath,
          'Turn 2 must write to a rotated per-turn agent.jsonl',
        );
        assert.deepEqual(
          fs.readFileSync(res1.logPath!),
          log1Before,
          'Turn 1 agent.jsonl must remain immutable',
        );
        assert.equal(res2.text.includes('POOL_TOKEN_CODEX_77'), true);

        // disposeSession evicts and closes the warm app-server.
        await driver.disposeSession(sessionId);
        const t3 = driver.startTurn({
          runId: h.runId('codex_pool_t3'),
          sessionId,
          resumeNativeSessionId: res1.nativeSessionId!,
          prompt: '[scenario:resume-memory] after dispose',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
          systemPrompt: 'Follow strict engineering discipline.',
        });
        await collect(t3);
        const res3 = await t3.result;
        assert.equal(res3.status, 'completed');
        assert.equal(h.spawns.length, 2, 'Turn 3 must respawn after disposeSession');
        assert.equal(res3.text.includes('POOL_TOKEN_CODEX_77'), true);
      } finally {
        await driver.disposeAll();
        await h.cleanup();
      }
    },
  );

  it(
    'OpenCodeDriver persistentSessionPool reuses opencode serve PID across turns, omits trailing - in buildRunArgs, and forwards model',
    T,
    async () => {
      const h = await createLiveHarness('ad-p1-oc-pool-');
      const driver = new OpenCodeDriver({
        supervisor: h.supervisor,
        mounter: h.mounter,
        broker: h.broker,
        env: h.env,
        userHomeDir: h.home,
        persistentSessionPool: true,
        persistentIdleTtlMs: 60_000,
      });
      try {
        assert.deepEqual(driver.buildRunArgs(undefined, 'anthropic/claude-sonnet-4-5'), [
          'run',
          '--format',
          'json',
          '-m',
          'anthropic/claude-sonnet-4-5',
        ]);
        assert.deepEqual(parseOpenCodeModelRef('anthropic/claude-sonnet-4-5'), {
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4-5',
        });
        assert.equal(parseOpenCodeModelRef('no-slash-model'), undefined);

        const sessionId = 'sess_oc_pool_1';
        const t1 = driver.startTurn({
          runId: h.runId('oc_pool_t1'),
          sessionId,
          prompt: '[scenario:resume-memory] POOL_TOKEN_OC_55',
          model: 'anthropic/claude-sonnet-4-5',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
        });
        await collect(t1);
        const res1 = await t1.result;
        assert.equal(res1.status, 'completed');
        assert.ok(res1.nativeSessionId);
        assert.equal(h.spawns.length, 1);

        const t2 = driver.startTurn({
          runId: h.runId('oc_pool_t2'),
          sessionId,
          resumeNativeSessionId: res1.nativeSessionId!,
          prompt: '[scenario:resume-memory] verify oc memory',
          model: 'anthropic/claude-sonnet-4-5',
          cwd: h.repoDir,
          env: h.env,
          trustMode: 'full_trust',
        });
        await collect(t2);
        const res2 = await t2.result;
        assert.equal(res2.status, 'completed');
        assert.equal(
          h.spawns.length,
          1,
          'Turn 2 must reuse warm opencode serve without respawning',
        );
        assert.equal(res2.processRunId, res1.processRunId);
        assert.notEqual(res2.logPath, res1.logPath);
        assert.equal(res2.text.includes('POOL_TOKEN_OC_55'), true);

        await driver.disposeSession(sessionId);
      } finally {
        await driver.disposeAll();
        await h.cleanup();
      }
    },
  );

  it('protocol parsers handle real-CLI frames (Claude assistant.thinking, Codex textDelta/item.completed/exec tools, OpenCode session.status)', async () => {
    // 1. Claude assistant thinking fallback + no-duplicate guard
    const p1 = new ClaudeStreamParser();
    const fallbackEvents = p1.ingest(
      frameFor({
        type: 'assistant',
        session_id: 'ses_real_1',
        message: {
          content: [
            { type: 'thinking', thinking: 'Reasoning from assistant frame.' },
            { type: 'text', text: 'Answer from assistant frame.' },
          ],
        },
      }),
      { runId: 'r1', sessionId: 's1', timestamp: new Date().toISOString() },
    );
    assert.deepEqual(
      fallbackEvents.map((e) => e.type),
      ['thinking_delta', 'text_delta'],
    );

    const p2 = new ClaudeStreamParser();
    p2.ingest(
      frameFor({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: 'Streamed.' },
        },
      }),
      { runId: 'r2', sessionId: 's2', timestamp: new Date().toISOString() },
    );
    const deduped = p2.ingest(
      frameFor({
        type: 'assistant',
        message: { content: [{ type: 'thinking', thinking: 'Streamed.' }] },
      }),
      { runId: 'r2', sessionId: 's2', timestamp: new Date().toISOString() },
    );
    assert.equal(
      deduped.length,
      0,
      'assistant thinking block must not duplicate already-streamed thinking_delta',
    );

    // 2. Codex item/reasoning/textDelta + item/completed fallback + exec non-command tools
    const codexDelta = mapAppServerNotification(
      {
        method: 'item/reasoning/textDelta',
        params: { threadId: 't1', turnId: 'u1', delta: 'deep thought' },
      },
      frameFor({}),
      { runId: 'r1', sessionId: 's1', isCurrentTurn: () => true },
    );
    assert.equal(codexDelta.kind, 'events');
    assert.equal(codexDelta.events[0]?.type, 'thinking_delta');

    const codexFallback = mapAppServerNotification(
      {
        method: 'item/completed',
        params: {
          threadId: 't1',
          turnId: 'u1',
          item: { id: 'm1', type: 'agentMessage', text: 'final answer' },
        },
      },
      frameFor({}),
      { runId: 'r1', sessionId: 's1', isCurrentTurn: () => true, sawTextDelta: () => false },
    );
    assert.equal(codexFallback.kind, 'events');
    assert.equal(codexFallback.events[0]?.type, 'text_delta');

    let execState = createCodexExecState();
    const fcStart = parseCodexExecLine(
      JSON.stringify({
        type: 'item.started',
        item: { id: 'fc_1', type: 'file_change', changes: [{ path: 'a.ts' }] },
      }),
      execState,
      frameFor({}),
      { runId: 'r1', sessionId: 's1' },
    );
    execState = fcStart.state;
    assert.equal(fcStart.kind, 'events');
    assert.equal(fcStart.events[0]?.type, 'tool_call_started');
    assert.equal(
      (fcStart.events[0] as Extract<CanonicalAgentEvent, { type: 'tool_call_started' }>).toolName,
      'apply_patch',
    );

    const mcpDone = parseCodexExecLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'mcp_1',
          type: 'mcp_tool_call',
          tool: 'propose_plan',
          status: 'completed',
          result: { ok: true },
        },
      }),
      execState,
      frameFor({}),
      { runId: 'r1', sessionId: 's1' },
    );
    assert.equal(mcpDone.kind, 'events');
    assert.equal(mcpDone.events[0]?.type, 'tool_call_finished');

    // 3. OpenCode session.status busy -> idle completion without session.idle
    const ocState = createOpenCodeSseMapperState();
    const ocCtx = { runId: 'r1', sessionId: 's1', sessionIdFilter: 'ses_oc_1', state: ocState };
    const spuriousIdle = mapServeEvent(
      { type: 'session.status', properties: { sessionID: 'ses_oc_1', status: { type: 'idle' } } },
      frameFor({}),
      ocCtx,
    );
    assert.equal(spuriousIdle.kind, 'ignored', 'Initial idle before busy/content must be ignored');
    mapServeEvent(
      { type: 'session.status', properties: { sessionID: 'ses_oc_1', status: { type: 'busy' } } },
      frameFor({}),
      ocCtx,
    );
    const realIdle = mapServeEvent(
      { type: 'session.status', properties: { sessionID: 'ses_oc_1', status: { type: 'idle' } } },
      frameFor({}),
      ocCtx,
    );
    assert.equal(realIdle.kind, 'terminal');
    assert.equal(realIdle.terminal.kind, 'idle');

    // 4. fake-claude respects --include-partial-messages gating
    const withoutPartial = await new Promise<string>((resolve, reject) => {
      const args = ['-p', '--output-format', 'stream-json', '--verbose', 'hi'];
      const proc =
        process.platform === 'win32'
          ? spawn(process.execPath, [FAKE_CLAUDE, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
          : spawn(FAKE_CLAUDE, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      proc.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      proc.once('error', reject);
      proc.once('exit', () => resolve(out));
    });
    assert.equal(
      withoutPartial.includes('"type":"stream_event"'),
      false,
      'Without --include-partial-messages fake-claude must omit stream_event deltas',
    );
  });

  it(
    'PiDriver probes --help once per binary and omits unsupported flags (--no-mcp, -nc) on Pi 0.x CLIs',
    T,
    async () => {
      const parsed0x = parsePiHelpSupportedFlags(
        'Usage: pi [options]\n  --mode <mode>\n  --session <path>\n  -ne, --no-extensions\n  --tools <list>\n',
      );
      assert.deepEqual(parsed0x, { noContextFiles: null, noExtensions: '-ne', noMcp: false });
      const plan0x = buildPiTurnPlan(
        {
          runId: 'r_pi',
          sessionId: 's_pi',
          prompt: 'hello',
          sandboxDir: '/tmp/sb',
          trustMode: 'full_trust',
        },
        { env: {}, supportedFlags: parsed0x },
      );
      assert.equal(plan0x.args.includes('--no-mcp'), false);
      assert.equal(plan0x.args.includes('-nc'), false);
      assert.equal(plan0x.args.includes('-ne'), true);

      // Live test with a strict mock Pi 0.x binary that exits 2 if passed --no-mcp or -nc!
      const h = await createHarness('ad-p1-pi-0x-');
      const mockPiPath = path.join(h.tmp, 'mock-pi-0x.mjs');
      fs.writeFileSync(
        mockPiPath,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: pi [options]\\n  --mode <mode>\\n  --session <path>\\n  -ne, --no-extensions\\n  --tools <list>');
  process.exit(0);
}
if (args.includes('--no-mcp') || args.includes('-nc') || args.includes('--no-context-files')) {
  console.error('Unknown flag passed to Pi 0.x: ' + args.join(' '));
  process.exit(2);
}
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'session', version: 3, id: 'pi_0x_ses_1' }));
  console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Pi 0.x OK' } }));
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Pi 0.x OK' }] } }));
  console.log(JSON.stringify({ type: 'agent_end' }));
  process.exit(0);
});
`,
        { mode: 0o755 },
      );
      let piBinPath = mockPiPath;
      if (process.platform === 'win32') {
        const mockPiCmd = path.join(h.tmp, 'mock-pi-0x.cmd');
        fs.writeFileSync(
          mockPiCmd,
          '@ECHO off\r\n"%_prog%" "%dp0%\\mock-pi-0x.mjs" %*\r\n',
          'utf8',
        );
        piBinPath = mockPiCmd;
      }
      const driver = new PiDriver({
        supervisor: h.supervisor,
        mounter: h.mounter,
        broker: h.broker,
        env: { ...h.env, AGENT_DELEGATE_PI_BIN: piBinPath },
      });
      try {
        const turn1 = driver.startTurn({
          runId: h.runId('pi_0x_run1'),
          sessionId: 'sess_pi_0x',
          prompt: 'hello 0.x',
          cwd: h.repoDir,
          sandboxDir: h.sandboxDir,
          env: { ...h.env, AGENT_DELEGATE_PI_BIN: piBinPath },
          trustMode: 'full_trust',
        });
        await collect(turn1);
        const res1 = await turn1.result;
        assert.equal(res1.status, 'completed', `Pi 0.x turn 1 failed: ${res1.errorMessage ?? ''}`);
        assert.equal(res1.text, 'Pi 0.x OK');
        const retrySpec = h.supervisor.specs[h.supervisor.specs.length - 1]!;
        assert.equal(retrySpec.args?.includes('--no-mcp'), false);
        assert.equal(retrySpec.args?.includes('-nc'), false);

        // Turn 2 must hit cached flags on the VERY FIRST spawn (only 1 new spawn, zero retry).
        const spawnsBeforeTurn2 = h.supervisor.specs.length;
        const turn2 = driver.startTurn({
          runId: h.runId('pi_0x_run2'),
          sessionId: 'sess_pi_0x',
          prompt: 'second 0.x turn',
          cwd: h.repoDir,
          sandboxDir: h.sandboxDir,
          env: { ...h.env, AGENT_DELEGATE_PI_BIN: piBinPath },
          trustMode: 'full_trust',
        });
        await collect(turn2);
        const res2 = await turn2.result;
        assert.equal(res2.status, 'completed');
        assert.equal(
          h.supervisor.specs.length,
          spawnsBeforeTurn2 + 1,
          'Turn 2 must use cached Pi 0.x flags with zero retry',
        );
        assert.equal(h.supervisor.specs[spawnsBeforeTurn2]!.args?.includes('--no-mcp'), false);
        assert.equal(h.supervisor.specs[spawnsBeforeTurn2]!.args?.includes('-nc'), false);
      } finally {
        await driver.disposeAll();
        await h.cleanup();
      }
    },
  );
});
