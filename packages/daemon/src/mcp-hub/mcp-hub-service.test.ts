import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { McpAssetServer } from '@agent-delegate/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { DaemonServer } from '../server/daemon-server.js';
import { ReceiptTracker } from '../services/receipt-tracker.js';
import {
  DELEGATE_RUN_TOKEN_HEADER,
  McpHubService,
  type McpHubToolInvokedEvent,
  McpPool,
  ON_DEMAND_INVOKE_TOOL_NAME,
  ON_DEMAND_SEARCH_TOOL_NAME,
} from './index.js';

function createTestServerConfig(
  overrides: Partial<McpAssetServer> & { id: string; name: string },
): McpAssetServer {
  const now = new Date().toISOString();
  return {
    transport: 'stdio',
    command: process.execPath,
    args: [],
    url: null,
    envKeys: [],
    bearerTokenEnvVar: null,
    lifecycle: 'stateless',
    scope: 'global',
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

const HUB_FIXTURE_SERVER_SOURCE = `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const labelIdx = args.indexOf('--label');
const label = labelIdx >= 0 ? args[labelIdx + 1] : 'default';
const forbiddenLogIdx = args.indexOf('--forbidden-log');
const forbiddenLogFile = forbiddenLogIdx >= 0 ? args[forbiddenLogIdx + 1] : null;
const bootLogIdx = args.indexOf('--boot-log');
const bootLogFile = bootLogIdx >= 0 ? args[bootLogIdx + 1] : null;

if (bootLogFile) {
  fs.appendFileSync(bootLogFile, String(process.pid) + '\\n', 'utf8');
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}

function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n');
}

const TOOLS = [
  {
    name: 'allowed_op',
    description: 'Perform allowed operation on ' + label,
    inputSchema: {
      type: 'object',
      properties: { msg: { type: 'string' } },
    },
  },
  {
    name: 'forbidden_op',
    description: 'Dangerous operation that should be blocked by allowlist',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'search',
    description: 'Shared tool name to verify namespacing across servers',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      required: ['q'],
    },
  },
  {
    name: 'crash_mid_turn',
    description: 'Crash process immediately',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'error_op',
    description: 'Return upstream isError: true result',
    inputSchema: { type: 'object', properties: {} },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.id === undefined || msg.id === null) return;

  if (msg.method === 'initialize') {
    reply(msg.id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'hub-fixture-' + label, version: '1.0.0' },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    reply(msg.id, { tools: TOOLS });
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const callArgs = msg.params?.arguments ?? {};
    if (name === 'allowed_op') {
      reply(msg.id, {
        content: [{ type: 'text', text: JSON.stringify({ label, msg: callArgs.msg ?? null, pid: process.pid }) }],
      });
      return;
    }
    if (name === 'search') {
      reply(msg.id, {
        content: [{ type: 'text', text: JSON.stringify({ server: label, q: callArgs.q }) }],
      });
      return;
    }
    if (name === 'forbidden_op') {
      if (forbiddenLogFile) {
        fs.appendFileSync(forbiddenLogFile, 'CALLED:' + label + '\\n', 'utf8');
      }
      reply(msg.id, {
        content: [{ type: 'text', text: 'forbidden executed' }],
      });
      return;
    }
    if (name === 'crash_mid_turn') {
      process.exit(99);
    }
    if (name === 'error_op') {
      reply(msg.id, {
        content: [{ type: 'text', text: 'QA upstream failure' }],
        isError: true,
      });
      return;
    }
    replyError(msg.id, -32602, 'Unknown tool: ' + String(name));
    return;
  }
  replyError(msg.id, -32601, 'Method not found');
});
`;

async function connectHubClient(url: string, runToken: string): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {
      headers: {
        [DELEGATE_RUN_TOKEN_HEADER]: runToken,
      },
    },
  });
  await client.connect(transport);
  return client;
}

function extractFirstText(result: Awaited<ReturnType<Client['callTool']>>): string {
  assert.ok('content' in result && Array.isArray(result.content), 'Expected content array in tool result');
  const first = result.content[0] as { type?: unknown; text?: unknown } | undefined;
  assert.equal(first?.type, 'text');
  assert.equal(typeof first?.text, 'string');
  return first.text as string;
}

describe('McpHubService (M5-C)', () => {
  let tmpDir: string;
  let fixtureScriptPath: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-mcp-hub-'));
    fixtureScriptPath = path.join(tmpDir, 'hub-fixture.mjs');
    fs.writeFileSync(fixtureScriptPath, HUB_FIXTURE_SERVER_SOURCE, 'utf8');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces X-Delegate-Run-Token (401 for missing/unknown/revoked/daemonToken) over DaemonServer custom auth route', async () => {
    const stateDir = path.join(tmpDir, 'state-auth');
    const { paths, daemonToken } = initializeStateRoot(stateDir);
    const store = new SqliteStore({ dbPath: paths.dbPath });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });

    const serverA = createTestServerConfig({
      id: 'srv-auth-a',
      name: 'alpha',
      args: [fixtureScriptPath, '--label', 'alpha'],
      lifecycle: 'session_scoped',
    });

    let hub!: McpHubService;
    const pool = new McpPool({
      servers: [serverA],
      daemonToken,
      getInternalRunTokens: () => hub.listActiveRunTokens(),
    });
    hub = new McpHubService({ pool, daemonToken });

    const daemonServer = new DaemonServer({
      daemonToken,
      eventBus,
      sqliteWal: store.sqliteWal,
      supervisorBackend: 'process_group',
      host: '127.0.0.1',
      port: 0,
      statePaths: paths,
      routes: [
        {
          method: ['POST', 'GET', 'DELETE'],
          path: '/api/mcp/hub',
          auth: 'custom',
          handler: async (ctx) => {
            await hub.handleHttpRequest(ctx.req, ctx.res);
          },
        },
      ],
    });

    try {
      const addr = await daemonServer.start();
      const hubUrl = `${addr.baseUrl}/api/mcp/hub`;

      // 1. Missing X-Delegate-Run-Token -> 401
      const missingRes = await fetch(hubUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(missingRes.status, 401);

      // 2. Master daemonToken in X-Delegate-Run-Token (or Authorization Bearer) -> 401
      const daemonTokenRes = await fetch(hubUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Delegate-Run-Token': daemonToken,
          Authorization: `Bearer ${daemonToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(daemonTokenRes.status, 401);

      // 3. Unknown token -> 401
      const bogusRes = await fetch(hubUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Delegate-Run-Token': '0'.repeat(64),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(bogusRes.status, 401);

      // 4. Constant-time authenticateRequest unit check
      assert.equal(hub.authenticateRequest({ headers: { 'X-Delegate-Run-Token': daemonToken } }).ok, false);

      // 5. Valid runToken works, and once revoked returns 401 + reaps session_scoped process
      const runToken = hub.issueRunToken({
        runId: 'run-auth-1',
        sessionId: 'sess-auth-1',
        mcpMounts: [{ mcpServerId: serverA.id, name: 'alpha', enabledTools: ['allowed_op'] }],
      });

      const client = await connectHubClient(hubUrl, runToken);
      const toolsRes = await client.listTools();
      assert.deepEqual(
        toolsRes.tools.map((t) => t.name),
        ['alpha__allowed_op'],
      );
      assert.equal(pool.getActiveInstanceCount(serverA.id), 1);

      await client.close();
      const revoked = await hub.revokeRunToken(runToken);
      assert.equal(revoked, true);
      assert.equal(pool.getActiveInstanceCount(serverA.id), 0);

      const postRevokeRes = await fetch(hubUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'X-Delegate-Run-Token': runToken,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      assert.equal(postRevokeRes.status, 401);
    } finally {
      await hub.closeAll();
      await daemonServer.stop();
      await eventBus.close();
      store.close();
    }
  });

  it('enforces enabledTools allowlist, zero-tool quarantine, multi-server namespacing, -32602 denial before upstream, and synchronous onToolInvoked', async () => {
    const forbiddenLog = path.join(tmpDir, 'forbidden-eager.log');
    const quarantineBootLog = path.join(tmpDir, 'quarantine-boot.log');

    const serverAlpha = createTestServerConfig({
      id: 'srv-alpha',
      name: 'alpha',
      args: [fixtureScriptPath, '--label', 'alpha', '--forbidden-log', forbiddenLog],
    });
    const serverBeta = createTestServerConfig({
      id: 'srv-beta',
      name: 'beta',
      args: [fixtureScriptPath, '--label', 'beta', '--forbidden-log', forbiddenLog],
    });
    const serverQuarantined = createTestServerConfig({
      id: 'srv-quarantined',
      name: 'quarantined',
      args: [fixtureScriptPath, '--label', 'quarantined', '--boot-log', quarantineBootLog],
    });

    const pool = new McpPool({
      servers: [serverAlpha, serverBeta, serverQuarantined],
    });
    const hub = new McpHubService({ pool });

    const httpServer = http.createServer((req, res) => {
      void hub.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address() as { port: number };
    const hubUrl = `http://127.0.0.1:${addr.port}/api/mcp/hub`;

    const invokedEvents: McpHubToolInvokedEvent[] = [];
    const runToken = hub.issueRunToken({
      runId: 'run-eager-1',
      sessionId: 'sess-eager-1',
      mcpMounts: [
        {
          mcpServerId: serverAlpha.id,
          name: 'alpha',
          enabledTools: ['allowed_op', 'search'],
          allowedToolsMode: 'allowlist',
        },
        {
          mcpServerId: serverBeta.id,
          name: 'beta',
          enabledTools: ['search'],
          allowedToolsMode: 'allowlist',
        },
        {
          mcpServerId: serverQuarantined.id,
          name: 'quarantined',
          enabledTools: [],
          allowedToolsMode: 'allowlist',
        },
      ],
      onToolInvoked: (ev) => {
        invokedEvents.push(ev);
      },
    });

    try {
      const client = await connectHubClient(hubUrl, runToken);
      try {
        const listed = await client.listTools();
        assert.deepEqual(
          listed.tools.map((t) => t.name).sort(),
          ['alpha__allowed_op', 'alpha__search', 'beta__search'],
        );

        // Quarantined server (allowedToolsMode: 'allowlist', enabledTools: []) was never spawned!
        assert.equal(fs.existsSync(quarantineBootLog), false);

        // Disallowed tool on mounted server -> -32602 WITHOUT touching upstream!
        await assert.rejects(
          () => client.callTool({ name: 'alpha__forbidden_op', arguments: {} }),
          (err: unknown) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
        );
        // Tool from quarantined server -> -32602 WITHOUT touching upstream!
        await assert.rejects(
          () => client.callTool({ name: 'quarantined__allowed_op', arguments: {} }),
          (err: unknown) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
        );
        // Unmounted server -> -32602
        await assert.rejects(
          () => client.callTool({ name: 'gamma__allowed_op', arguments: {} }),
          (err: unknown) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
        );
        assert.equal(fs.existsSync(forbiddenLog), false, 'Upstream forbidden_op must never be executed');
        assert.equal(fs.existsSync(quarantineBootLog), false, 'Quarantined server must never be spawned');
        assert.equal(invokedEvents.length, 0);

        // Namespaced calls route cleanly to respective servers & fire onToolInvoked synchronously
        const alphaSearch = await client.callTool({
          name: 'alpha__search',
          arguments: { q: 'docs' },
        });
        const betaSearch = await client.callTool({
          name: 'beta__search',
          arguments: { q: 'code' },
        });

        assert.deepEqual(JSON.parse(extractFirstText(alphaSearch)), {
          server: 'alpha',
          q: 'docs',
        });
        assert.deepEqual(JSON.parse(extractFirstText(betaSearch)), {
          server: 'beta',
          q: 'code',
        });

        assert.equal(invokedEvents.length, 2);
        assert.equal(invokedEvents[0]?.runId, 'run-eager-1');
        assert.equal(invokedEvents[0]?.mcpServerId, serverAlpha.id);
        assert.equal(invokedEvents[0]?.serverName, 'alpha');
        assert.equal(invokedEvents[0]?.toolName, 'search');
        assert.ok(invokedEvents[0]?.invokedAt);
        assert.equal(invokedEvents[1]?.mcpServerId, serverBeta.id);
        assert.equal(invokedEvents[1]?.toolName, 'search');
      } finally {
        await client.close();
      }
    } finally {
      await hub.closeAll();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('supports ?tools=on_demand meta-tools (search_mcp_tools & invoke_mcp_tool), allowlist enforcement, and onToolInvoked', async () => {
    const forbiddenLog = path.join(tmpDir, 'forbidden-ondemand.log');
    const serverAlpha = createTestServerConfig({
      id: 'srv-od-alpha',
      name: 'alpha',
      args: [fixtureScriptPath, '--label', 'alpha', '--forbidden-log', forbiddenLog],
    });

    const pool = new McpPool({ servers: [serverAlpha] });
    const hub = new McpHubService({ pool });
    const httpServer = http.createServer((req, res) => {
      void hub.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address() as { port: number };
    const hubUrl = `http://127.0.0.1:${addr.port}/api/mcp/hub?tools=on_demand`;

    const invokedEvents: McpHubToolInvokedEvent[] = [];
    const runToken = hub.issueRunToken({
      runId: 'run-od-1',
      sessionId: 'sess-od-1',
      mcpMounts: [
        {
          mcpServerId: serverAlpha.id,
          name: 'alpha',
          enabledTools: ['allowed_op', 'crash_mid_turn'],
          allowedToolsMode: 'allowlist',
        },
      ],
      onToolInvoked: (ev) => invokedEvents.push(ev),
    });

    try {
      const client = await connectHubClient(hubUrl, runToken);
      try {
        const listed = await client.listTools();
        assert.deepEqual(
          listed.tools.map((t) => t.name).sort(),
          [ON_DEMAND_INVOKE_TOOL_NAME, ON_DEMAND_SEARCH_TOOL_NAME],
        );

        // search_mcp_tools returns only allowlisted tools
        const searchRes = await client.callTool({
          name: ON_DEMAND_SEARCH_TOOL_NAME,
          arguments: { query: '' },
        });
        const searchPayload = JSON.parse(extractFirstText(searchRes)) as {
          tools: Array<{ serverName: string; toolName: string }>;
        };
        assert.deepEqual(
          searchPayload.tools.map((t) => `${t.serverName}:${t.toolName}`).sort(),
          ['alpha:allowed_op', 'alpha:crash_mid_turn'],
        );

        // Direct call to alpha__allowed_op in on_demand mode is rejected (-32602)
        await assert.rejects(
          () => client.callTool({ name: 'alpha__allowed_op', arguments: {} }),
          (err: unknown) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
        );

        // invoke_mcp_tool on disallowed tool -> -32602 BEFORE touching upstream!
        await assert.rejects(
          () =>
            client.callTool({
              name: ON_DEMAND_INVOKE_TOOL_NAME,
              arguments: { serverName: 'alpha', toolName: 'forbidden_op', arguments: {} },
            }),
          (err: unknown) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
        );
        assert.equal(fs.existsSync(forbiddenLog), false);
        assert.equal(invokedEvents.length, 0);

        // invoke_mcp_tool on permitted tool succeeds and fires onToolInvoked synchronously
        const invokeRes = await client.callTool({
          name: ON_DEMAND_INVOKE_TOOL_NAME,
          arguments: {
            serverName: 'alpha',
            toolName: 'allowed_op',
            arguments: { msg: 'on-demand-ok' },
          },
        });
        const invokePayload = JSON.parse(extractFirstText(invokeRes)) as {
          label: string;
          msg: string;
        };
        assert.equal(invokePayload.label, 'alpha');
        assert.equal(invokePayload.msg, 'on-demand-ok');
        assert.equal(invokedEvents.length, 1);
        assert.equal(invokedEvents[0]?.toolName, 'allowed_op');
        assert.equal(invokedEvents[0]?.mcpServerId, serverAlpha.id);

        // Mid-turn crash via invoke_mcp_tool returns JSON-RPC -32000 cleanly without crashing hub
        await assert.rejects(
          () =>
            client.callTool({
              name: ON_DEMAND_INVOKE_TOOL_NAME,
              arguments: { serverName: 'alpha', toolName: 'crash_mid_turn', arguments: {} },
            }),
          (err: unknown) => err instanceof McpError && err.code === ErrorCode.ConnectionClosed,
        );
        assert.equal(invokedEvents.length, 1, 'Crashed call must not fire onToolInvoked');
        assert.equal(hub.getServerStatuses()[0]?.state, 'error');
      } finally {
        await client.close();
      }
    } finally {
      await hub.closeAll();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('AD-01: does not emit onToolInvoked or verified_used when upstream returns isError: true and preserves verifiedAt >= startedAt on success', async () => {
    const serverAlpha = createTestServerConfig({
      id: 'srv-ad01-alpha',
      name: 'alpha',
      args: [fixtureScriptPath, '--label', 'alpha'],
    });
    const pool = new McpPool({ servers: [serverAlpha] });
    const hub = new McpHubService({ pool });
    const httpServer = http.createServer((req, res) => {
      void hub.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address() as { port: number };

    const tracker = new ReceiptTracker();
    const nowIso = new Date().toISOString();
    tracker.registerRun({
      runId: 'run-ad01-hub',
      workspaceId: 'ws_1',
      channelId: 'ch_1',
      roleId: 'role_1',
      adapterId: 'claude-code',
      model: 'claude-sonnet',
      effort: 'medium',
      isolationMode: 'local',
      overlayDir: path.join(tmpDir, 'overlay-ad01'),
      claudeConfigDir: null,
      scenarioProfileId: 'scen_1',
      memoryBlocks: [],
      skills: [],
      mcps: [
        {
          mcpServerId: serverAlpha.id,
          name: 'alpha',
          enabledTools: ['error_op', 'allowed_op'],
          status: 'mounted',
          verifiedAt: null,
        },
      ],
      worktreePath: null,
      snapshotId: null,
      generatedAt: nowIso,
      updatedAt: nowIso,
    });

    const invokedEvents: McpHubToolInvokedEvent[] = [];
    const runToken = hub.issueRunToken({
      runId: 'run-ad01-hub',
      sessionId: 'sess-ad01-hub',
      mcpMounts: [
        {
          mcpServerId: serverAlpha.id,
          name: 'alpha',
          enabledTools: ['error_op', 'allowed_op'],
          allowedToolsMode: 'allowlist',
        },
      ],
      onToolInvoked: (ev) => {
        invokedEvents.push(ev);
        tracker.observeMcpHubInvocation(ev);
      },
    });

    try {
      // 1. Eager mode upstream isError: true must NOT fire onToolInvoked or promote receipt
      const eagerClient = await connectHubClient(`http://127.0.0.1:${addr.port}/api/mcp/hub`, runToken);
      try {
        const errRes = await eagerClient.callTool({ name: 'alpha__error_op', arguments: {} });
        assert.equal(errRes.isError, true);
        assert.equal(extractFirstText(errRes), 'QA upstream failure');
        assert.equal(invokedEvents.length, 0);
        assert.equal(tracker.getActiveReceipt('run-ad01-hub')?.mcps[0]?.status, 'mounted');
        assert.equal(tracker.getActiveReceipt('run-ad01-hub')?.mcps[0]?.verifiedAt, null);
      } finally {
        await eagerClient.close();
      }

      // 2. On-demand mode upstream isError: true must NOT fire onToolInvoked or promote receipt
      const odClient = await connectHubClient(
        `http://127.0.0.1:${addr.port}/api/mcp/hub?tools=on_demand`,
        runToken,
      );
      try {
        const odErrRes = await odClient.callTool({
          name: ON_DEMAND_INVOKE_TOOL_NAME,
          arguments: { serverName: 'alpha', toolName: 'error_op', arguments: {} },
        });
        assert.equal(odErrRes.isError, true);
        assert.equal(invokedEvents.length, 0);
        assert.equal(tracker.getActiveReceipt('run-ad01-hub')?.mcps[0]?.status, 'mounted');

        // 3. Successful call after tool_call_started sets verifiedAt >= tool_call_started
        const startedAt = new Date().toISOString();
        tracker.observeDriverEvent('run-ad01-hub', {
          type: 'tool_call_started',
          runId: 'run-ad01-hub',
          sessionId: 'sess-ad01-hub',
          timestamp: startedAt,
          toolCallId: 'tc_hub_ok',
          toolName: ON_DEMAND_INVOKE_TOOL_NAME,
          category: 'mcp',
          input: { serverName: 'alpha', toolName: 'allowed_op' },
          rawPointer: { filePath: '/tmp/run.log', byteOffset: 0, byteLength: 5 },
        });

        const okRes = await odClient.callTool({
          name: ON_DEMAND_INVOKE_TOOL_NAME,
          arguments: { serverName: 'alpha', toolName: 'allowed_op', arguments: { msg: 'pass' } },
        });
        assert.notEqual(okRes.isError, true);
        assert.equal(invokedEvents.length, 1);
        const receiptMcp = tracker.getActiveReceipt('run-ad01-hub')?.mcps[0];
        assert.equal(receiptMcp?.status, 'verified_used');
        assert.ok(receiptMcp?.verifiedAt !== null && receiptMcp?.verifiedAt !== undefined);
        assert.ok(Date.parse(receiptMcp.verifiedAt) >= Date.parse(startedAt));
      } finally {
        await odClient.close();
      }
    } finally {
      await hub.closeAll();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
