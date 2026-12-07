import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { McpAssetServer } from '@agent-delegate/shared';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { McpPool, McpPoolError } from './index.js';

function createTestServerConfig(overrides: Partial<McpAssetServer> & { id: string; name: string }): McpAssetServer {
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

async function waitForCondition(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(fn(), `Timed out after ${timeoutMs}ms waiting for condition.`);
}

const TEST_MCP_SERVER_SOURCE = `
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const args = process.argv.slice(2);
const bootFileArgIdx = args.indexOf('--boot-log');
const bootLogFile = bootFileArgIdx >= 0 ? args[bootFileArgIdx + 1] : null;
const grandchildFileIdx = args.indexOf('--grandchild-pid-file');
const grandchildPidFile = grandchildFileIdx >= 0 ? args[grandchildFileIdx + 1] : null;
const ignoreSigterm = args.includes('--ignore-sigterm');

const bootId = crypto.randomUUID();
if (bootLogFile) {
  fs.appendFileSync(bootLogFile, JSON.stringify({ pid: process.pid, bootId }) + '\\n', 'utf8');
}

let grandchild = null;
if (grandchildPidFile) {
  grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  fs.appendFileSync(
    grandchildPidFile,
    JSON.stringify({ parentPid: process.pid, grandchildPid: grandchild.pid }) + '\\n',
    'utf8',
  );
}

if (ignoreSigterm) {
  process.on('SIGTERM', () => {});
  // Keep event loop alive even after stdin EOF so force-kill tree escalation is exercised.
  setInterval(() => {}, 10_000);
}

const sessionState = new Map();

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}

function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\\n');
}

const TOOLS = [
  {
    name: 'inspect_env',
    description: 'Inspect child process env and pid',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'set_state',
    description: 'Set stateful in-memory key',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' } },
      required: ['key', 'value'],
    },
  },
  {
    name: 'get_state',
    description: 'Get stateful in-memory key',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
  },
  {
    name: 'crash_mid_turn',
    description: 'Simulate unexpected mid-turn crash',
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
  if (msg.id === undefined || msg.id === null) {
    return;
  }

  if (msg.method === 'initialize') {
    reply(msg.id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'fixture-stdio-mcp', version: '1.0.0' },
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
    if (name === 'inspect_env') {
      reply(msg.id, {
        content: [{
          type: 'text',
          text: JSON.stringify({ pid: process.pid, bootId, env: process.env }),
        }],
      });
      return;
    }
    if (name === 'set_state') {
      sessionState.set(String(callArgs.key), String(callArgs.value));
      reply(msg.id, {
        content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, ok: true }) }],
      });
      return;
    }
    if (name === 'get_state') {
      const value = sessionState.get(String(callArgs.key)) ?? null;
      reply(msg.id, {
        content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, value }) }],
      });
      return;
    }
    if (name === 'crash_mid_turn') {
      process.stderr.write('simulated fatal MCP crash\\n');
      process.exit(42);
    }
    replyError(msg.id, -32602, 'Unknown tool: ' + String(name));
    return;
  }

  replyError(msg.id, -32601, 'Method not found: ' + String(msg.method));
});
`;

describe('McpPool (M5-C)', () => {
  let tmpDir: string;
  let serverScriptPath: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-mcp-pool-'));
    serverScriptPath = path.join(tmpDir, 'fixture-mcp-server.mjs');
    fs.writeFileSync(serverScriptPath, TEST_MCP_SERVER_SOURCE, 'utf8');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sanitizes child env: strips daemonToken/runTokens/unlisted secrets/bearerTokenEnvVar and injects only server.envKeys', async () => {
    const daemonToken = 'daemon-master-secret-' + crypto.randomUUID();
    const internalRunToken = 'run-secret-' + crypto.randomUUID();
    const bearerSecret = 'bearer-secret-' + crypto.randomUUID();

    const server = createTestServerConfig({
      id: 'srv-env',
      name: 'env_server',
      args: [serverScriptPath],
      envKeys: [
        'ALLOWED_MCP_KEY',
        'AGENT_DELEGATE_DAEMON_TOKEN', // must still be stripped even if listed!
        'SECRET_CONTAINING_DAEMON_TOKEN', // value contains daemonToken -> must be stripped!
        'SECRET_CONTAINING_RUN_TOKEN', // value contains internalRunToken -> must be stripped!
        'HTTP_BEARER_SECRET', // matches bearerTokenEnvVar -> must NOT pass to stdio child!
      ],
      bearerTokenEnvVar: 'HTTP_BEARER_SECRET',
    });

    const pool = new McpPool({
      servers: [server],
      daemonToken,
      getInternalRunTokens: () => [internalRunToken],
      baseEnv: {
        PATH: process.env['PATH'],
        SYSTEMROOT: process.env['SYSTEMROOT'],
        COMSPEC: process.env['COMSPEC'],
        TEMP: process.env['TEMP'],
        TMP: process.env['TMP'],
        USERPROFILE: process.env['USERPROFILE'],
        HOME: process.env['HOME'],
        AGENT_DELEGATE_DAEMON_TOKEN: daemonToken,
        DAEMON_TOKEN: 'legacy-daemon-token',
        UNLISTED_API_KEY: 'must-never-leak-unlisted',
        ALLOWED_MCP_KEY: 'allowed-key-value-123',
        SECRET_CONTAINING_DAEMON_TOKEN: `prefix-${daemonToken}-suffix`,
        SECRET_CONTAINING_RUN_TOKEN: internalRunToken,
        HTTP_BEARER_SECRET: bearerSecret,
      },
    });

    try {
      const res = await pool.callServerTool(server.id, 'inspect_env', {});
      const firstBlock = res.content[0];
      assert.equal(firstBlock?.type, 'text');
      const parsed = JSON.parse(firstBlock.text) as { pid: number; env: Record<string, string> };

      assert.equal(parsed.env['ALLOWED_MCP_KEY'], 'allowed-key-value-123');
      assert.equal(parsed.env['AGENT_DELEGATE_DAEMON_TOKEN'], undefined);
      assert.equal(parsed.env['DAEMON_TOKEN'], undefined);
      assert.equal(parsed.env['UNLISTED_API_KEY'], undefined);
      assert.equal(parsed.env['SECRET_CONTAINING_DAEMON_TOKEN'], undefined);
      assert.equal(parsed.env['SECRET_CONTAINING_RUN_TOKEN'], undefined);
      assert.equal(parsed.env['HTTP_BEARER_SECRET'], undefined);
    } finally {
      await pool.closeAll();
    }
  });

  it('enforces single-flight stateless pooling (no stampede) and configurable idle GC timer', async () => {
    const bootLogFile = path.join(tmpDir, 'stateless-boot.log');
    const server = createTestServerConfig({
      id: 'srv-stateless',
      name: 'stateless_server',
      args: [serverScriptPath, '--boot-log', bootLogFile],
      lifecycle: 'stateless',
    });

    const pool = new McpPool({
      servers: [server],
      idleTimeoutMs: 120,
      gcIntervalMs: 30,
    });

    try {
      // Concurrent first-turn calls must coalesce into 1 spawned process.
      const [listA, listB, callC] = await Promise.all([
        pool.listServerTools(server.id),
        pool.listServerTools(server.id),
        pool.callServerTool(server.id, 'inspect_env', {}),
      ]);

      assert.ok(listA.some((t) => t.name === 'inspect_env'));
      assert.equal(listA.length, listB.length);

      const bootLines = fs
        .readFileSync(bootLogFile, 'utf8')
        .trim()
        .split('\n')
        .filter((l) => l.length > 0);
      assert.equal(bootLines.length, 1, 'Single-flight must spawn exactly 1 stateless process');

      const { pid } = JSON.parse((callC.content[0] as { type: 'text'; text: string }).text) as {
        pid: number;
      };
      assert.equal(pool.getActiveInstanceCount(server.id), 1);

      // Wait for idle GC timer to reap the idle stateless process.
      await waitForCondition(() => pool.getActiveInstanceCount(server.id) === 0, 3000);
      await waitForCondition(() => !isPidAlive(pid), 3000);

      const statuses = pool.getServerStatuses();
      assert.equal(statuses[0]?.state, 'idle');
      assert.equal(statuses[0]?.activeInstances, 0);
    } finally {
      await pool.closeAll();
    }
  });

  it('enforces maxStatelessProcesses LRU eviction', async () => {
    const servers = [1, 2, 3].map((idx) =>
      createTestServerConfig({
        id: `srv-lru-${idx}`,
        name: `lru_${idx}`,
        args: [serverScriptPath],
        lifecycle: 'stateless',
      }),
    );

    const pool = new McpPool({
      servers,
      maxStatelessProcesses: 2,
      idleTimeoutMs: 60_000,
    });

    try {
      const r1 = await pool.callServerTool('srv-lru-1', 'inspect_env', {});
      const r2 = await pool.callServerTool('srv-lru-2', 'inspect_env', {});
      const pid1 = (JSON.parse((r1.content[0] as { text: string }).text) as { pid: number }).pid;
      const pid2 = (JSON.parse((r2.content[0] as { text: string }).text) as { pid: number }).pid;

      // Touch srv-lru-1 so srv-lru-2 becomes least recently used.
      await pool.callServerTool('srv-lru-1', 'inspect_env', {});
      assert.equal(pool.getActiveInstanceCount(), 2);

      // Acquiring srv-lru-3 should evict srv-lru-2, keeping srv-lru-1 alive.
      await pool.callServerTool('srv-lru-3', 'inspect_env', {});
      assert.equal(pool.getActiveInstanceCount(), 2);
      assert.equal(pool.getActiveInstanceCount('srv-lru-1'), 1);
      assert.equal(pool.getActiveInstanceCount('srv-lru-2'), 0);
      assert.equal(pool.getActiveInstanceCount('srv-lru-3'), 1);

      assert.equal(isPidAlive(pid1), true);
      await waitForCondition(() => !isPidAlive(pid2), 3000);
    } finally {
      await pool.closeAll();
    }
  });

  it('isolates session_scoped instances per session/worktree and cleans up process trees on reapSession/reapWorktree (with Windows taskkill escalation)', async () => {
    const grandchildPidFile = path.join(tmpDir, 'grandchild.pid');
    const server = createTestServerConfig({
      id: 'srv-scoped',
      name: 'scoped_server',
      args: [
        serverScriptPath,
        '--ignore-sigterm',
        '--grandchild-pid-file',
        grandchildPidFile,
      ],
      lifecycle: 'session_scoped',
    });

    const taskkillCalls: Array<{ file: string; args: readonly string[] }> = [];
    const pool = new McpPool({
      servers: [server],
      stopGraceMs: 80,
      execFileFn: (file, args, opts, cb) => {
        taskkillCalls.push({ file, args });
        if (process.platform === 'win32') {
          execFile(file, [...args], opts, (err) => cb(err));
        } else {
          cb(new Error('non-win32 mock'));
        }
      },
    });

    try {
      // Session A writes state; Session B has an isolated process with independent state.
      await pool.callServerTool(
        server.id,
        'set_state',
        { key: 'token', value: 'alpha' },
        { sessionId: 'sess-A' },
      );
      await pool.callServerTool(
        server.id,
        'set_state',
        { key: 'token', value: 'beta' },
        { worktreeId: 'wt-B', sessionId: 'sess-B' },
      );

      const readA = await pool.callServerTool(
        server.id,
        'get_state',
        { key: 'token' },
        { sessionId: 'sess-A' },
      );
      const readB = await pool.callServerTool(
        server.id,
        'get_state',
        { key: 'token' },
        { worktreeId: 'wt-B', sessionId: 'sess-B' },
      );

      const parsedA = JSON.parse((readA.content[0] as { text: string }).text) as {
        pid: number;
        value: string;
      };
      const parsedB = JSON.parse((readB.content[0] as { text: string }).text) as {
        pid: number;
        value: string;
      };

      assert.equal(parsedA.value, 'alpha');
      assert.equal(parsedB.value, 'beta');
      assert.notEqual(parsedA.pid, parsedB.pid);
      assert.equal(pool.getActiveInstanceCount(server.id), 2);

      const readGrandchildren = (): Map<number, number> => {
        const map = new Map<number, number>();
        if (!fs.existsSync(grandchildPidFile)) {
          return map;
        }
        for (const line of fs.readFileSync(grandchildPidFile, 'utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const rec = JSON.parse(trimmed) as { parentPid: number; grandchildPid: number };
          map.set(rec.parentPid, rec.grandchildPid);
        }
        return map;
      };

      await waitForCondition(() => readGrandchildren().size >= 2, 2000);
      const grandchildren = readGrandchildren();
      const grandchildPidA = grandchildren.get(parsedA.pid)!;
      const grandchildPidB = grandchildren.get(parsedB.pid)!;
      assert.ok(Number.isSafeInteger(grandchildPidA) && grandchildPidA > 1);
      assert.ok(Number.isSafeInteger(grandchildPidB) && grandchildPidB > 1);

      // Concurrent reapSession calls coalesce cleanly.
      await Promise.all([pool.reapSession('sess-A'), pool.reapSession('sess-A')]);
      assert.equal(pool.getActiveInstanceCount(server.id), 1);
      await waitForCondition(() => !isPidAlive(parsedA.pid), 3000);
      await waitForCondition(() => !isPidAlive(grandchildPidA), 3000);

      if (process.platform === 'win32') {
        assert.ok(
          taskkillCalls.some(
            (c) =>
              c.file === 'taskkill' &&
              c.args.includes('/PID') &&
              c.args.includes(String(parsedA.pid)) &&
              c.args.includes('/T') &&
              c.args.includes('/F'),
          ),
          'Expected Windows taskkill /PID <pid> /T /F escalation after SIGTERM grace',
        );
      }

      // Reap worktree B as well; grandchild must also be gone.
      await pool.reapWorktree('wt-B');
      assert.equal(pool.getActiveInstanceCount(server.id), 0);
      await waitForCondition(() => !isPidAlive(parsedB.pid), 3000);
      await waitForCondition(() => !isPidAlive(grandchildPidB), 3000);
    } finally {
      await Promise.all([pool.closeAll(), pool.closeAll()]);
    }
  });

  it('isolates mid-turn child crash: evicts dead entry, sets status to error, and throws JSON-RPC -32000 without crashing daemon', async () => {
    const server = createTestServerConfig({
      id: 'srv-crash',
      name: 'crash_server',
      args: [serverScriptPath],
      lifecycle: 'stateless',
    });

    const pool = new McpPool({ servers: [server] });
    try {
      const okRes = await pool.callServerTool(server.id, 'inspect_env', {});
      const firstPid = (JSON.parse((okRes.content[0] as { text: string }).text) as { pid: number }).pid;
      assert.equal(pool.getActiveInstanceCount(server.id), 1);

      await assert.rejects(
        () => pool.callServerTool(server.id, 'crash_mid_turn', {}),
        (err: unknown) => err instanceof McpPoolError && err.code === -32000,
      );

      assert.equal(pool.getActiveInstanceCount(server.id), 0);
      const statuses = pool.getServerStatuses();
      assert.equal(statuses[0]?.state, 'error');
      assert.ok(typeof statuses[0]?.lastError === 'string' && statuses[0].lastError.length > 0);

      // Recovery on next turn spawns a fresh healthy instance.
      const recovered = await pool.callServerTool(server.id, 'inspect_env', {});
      const secondPid = (JSON.parse((recovered.content[0] as { text: string }).text) as { pid: number }).pid;
      assert.notEqual(secondPid, firstPid);
      assert.equal(pool.getServerStatuses()[0]?.state, 'running');
      assert.equal(pool.getServerStatuses()[0]?.lastError, null);
    } finally {
      await pool.closeAll();
    }
  });

  it('connects to streamable_http servers with in-memory bearerTokenEnvVar header', async () => {
    const expectedBearer = 'http-upstream-secret-token';
    let observedAuthHeader: string | undefined;

    const httpServer = http.createServer(async (req, res) => {
      observedAuthHeader = req.headers.authorization;
      if (observedAuthHeader !== `Bearer ${expectedBearer}`) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      const mcp = new Server(
        { name: 'remote-http-mcp', version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'ping_remote',
            description: 'Ping remote HTTP server',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async () => ({
        content: [{ type: 'text', text: 'pong-http' }],
      }));
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      try {
        await mcp.connect(transport);
        await transport.handleRequest(req, res);
      } finally {
        await transport.close().catch(() => {});
        await mcp.close().catch(() => {});
      }
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address() as { port: number };
    const server = createTestServerConfig({
      id: 'srv-http',
      name: 'remote_http',
      transport: 'streamable_http',
      command: null,
      url: `http://127.0.0.1:${addr.port}/mcp`,
      bearerTokenEnvVar: 'REMOTE_MCP_BEARER',
    });

    const pool = new McpPool({
      servers: [server],
      baseEnv: { REMOTE_MCP_BEARER: expectedBearer },
    });

    try {
      const tools = await pool.listServerTools(server.id);
      assert.deepEqual(
        tools.map((t) => t.name),
        ['ping_remote'],
      );
      const callRes = await pool.callServerTool(server.id, 'ping_remote', {});
      assert.equal((callRes.content[0] as { text: string }).text, 'pong-http');
      assert.equal(observedAuthHeader, `Bearer ${expectedBearer}`);
    } finally {
      await pool.closeAll();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
