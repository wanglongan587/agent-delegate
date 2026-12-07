import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  type CanonicalAgentEvent,
  PERMISSION_MCP_TOOL_NAME,
  SteerChannelResponseSchema,
} from '@agent-delegate/shared';
import { EventBus } from '../../bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../db/index.js';
import { DeltaEnvelopeRunner } from '../../group/delta-envelope.js';
import { GroupRouter } from '../../group/group-router.js';
import { GroupService } from '../../group/group-service.js';
import { WorktreeManager } from '../../planner/worktree-manager.js';
import { SandboxMounter } from '../../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../../server/driver-run-service.js';
import type { DaemonRequestContext } from '../../server/types.js';
import { createV4RuntimeRoutes } from '../../server/v4-runtime-routes.js';
import { ChannelQueueService } from '../../services/channel-queue-service.js';
import { NativeSessionIndexer, SafeForkService } from '../../sessions/index.js';
import { ProcessSupervisor } from '../../supervisor/process-supervisor.js';
import { ClaudeCodeDriver } from '../claude-code/claude-code-driver.js';
import { CodexDriver } from '../codex/codex-driver.js';
import { parseCodexServerApprovalRequest } from '../codex/codex-notification-mapper.js';
import {
  OpenCodeDriver,
  detectOpenCodeRunMutatingPermissionRejection,
} from '../opencode/opencode-driver.js';
import { createOpenCodeRunState, parseOpenCodeRunLine } from '../opencode/opencode-run-parser.js';
import { createOpenCodeSseMapperState, mapServeEvent } from '../opencode/opencode-sse-mapper.js';
import { DriverRegistry } from './driver-registry.js';
import { McpPermissionServer } from './mcp-permission-server.js';
import { PermissionBroker } from './permission-broker.js';
import { evaluatePermissionPolicy } from './permission-policy.js';
import { type AgentDriver, type DriverTurnHandle, type DriverTurnRequest, type DriverTurnResult, SteerFallbackError } from './types.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writeCrossPlatformCliShim(dir: string, baseName: string, mjsBody: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const mjsPath = path.join(dir, `${baseName}.mjs`);
  if (process.platform === 'win32') {
    fs.writeFileSync(mjsPath, mjsBody, 'utf8');
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${mjsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  fs.writeFileSync(mjsPath, `#!/usr/bin/env node\n${mjsBody}`, { mode: 0o755 });
  fs.chmodSync(mjsPath, 0o755);
  return mjsPath;
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

describe('M1 Adversarial Challenger Regressions', { timeout: 60_000 }, () => {
  it('AD-08: mcpServer/elicitation/request handles malformed params (-32602), strict unknown agent-delegate decline, url-mode accept, and external deny', async () => {
    const tmp = makeTempDir('m1-ad08-elicit-');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const bin = writeCrossPlatformCliShim(
      tmp,
      'fake-codex-elicit',
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let step = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex/0.174.0', serverInfo: { name: 'codex', version: '0.174.0' }, capabilities: { approvalRequests: true } } }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_e' } } }) + '\\n');
  } else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn_e' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ id: 101, method: 'mcpServer/elicitation/request', params: { threadId: 'thr_e', turnId: 'turn_e' } }) + '\\n');
    process.stdout.write(JSON.stringify({ id: 102, method: 'mcpServer/elicitation/request', params: { threadId: 'thr_e', turnId: 'turn_e', serverName: 'agent-delegate', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'unknown_tool', tool_params: {} } } }) + '\\n');
    process.stdout.write(JSON.stringify({ id: 103, method: 'mcpServer/elicitation/request', params: { threadId: 'thr_e', turnId: 'turn_e', serverName: 'ext-oauth', mode: 'url', url: 'https://example.com/auth', message: 'Auth?' } }) + '\\n');
    process.stdout.write(JSON.stringify({ id: 104, method: 'mcpServer/elicitation/request', params: { threadId: 'thr_e', turnId: 'turn_e', serverName: 'ext-db', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'drop_table', tool_params: { table: 'users' } }, message: 'Drop?' } }) + '\\n');
  } else if ('id' in msg && (msg.id === 101 || msg.id === 102 || msg.id === 103 || msg.id === 104)) {
    process.stderr.write('RESP:' + JSON.stringify(msg) + '\\n');
    step += 1;
    if (step === 4) {
      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thr_e', turnId: 'turn_e', turn: { status: 'completed' } } }) + '\\n');
    }
  }
});
`,
    );

    const driver = new CodexDriver({ supervisor, mounter, broker, env: process.env });
    const handle = driver.startTurn({
      runId: 'run_ad08_elicit',
      sessionId: 'sess_ad08_elicit',
      prompt: 'hi',
      cwd: wsDir,
      binaryPath: bin,
      trustMode: 'strict',
    });

    const seenReqs = new Set<string>();
    const timer = setInterval(() => {
      for (const req of broker.list({ status: 'pending' })) {
        if (seenReqs.has(req.id)) continue;
        seenReqs.add(req.id);
        broker.resolve(req.id, req.toolName.includes('ext-oauth') ? 'allow_once' : 'deny');
      }
    }, 15);

    try {
      const res = await handle.result;
      assert.equal(res.status, 'completed');
      const stderrContent = fs.readFileSync(res.stderrPath!, 'utf8');
      const respLines = stderrContent
        .split(/\r?\n/)
        .filter((l) => l.startsWith('RESP:'))
        .map((l) => JSON.parse(l.slice(5)) as { id: number; result?: Record<string, unknown>; error?: { code: number } });

      assert.equal(respLines.find((r) => r.id === 101)?.error?.code, -32602);
      assert.deepEqual(respLines.find((r) => r.id === 102)?.result, {
        action: 'decline',
        content: null,
        _meta: null,
      });
      assert.deepEqual(respLines.find((r) => r.id === 103)?.result, {
        action: 'accept',
        content: null,
        _meta: null,
      });
      assert.deepEqual(respLines.find((r) => r.id === 104)?.result, {
        action: 'decline',
        content: null,
        _meta: null,
      });
    } finally {
      clearInterval(timer);
      await supervisor.shutdownAll();
      store.close();
    }
  });

  it('AD-08: mcpServer/elicitation/request rejects whitespace-padded path operands in _meta.tool_params', () => {
    const tmp = makeTempDir('m1-ad08-padded-');
    const parsed = parseCodexServerApprovalRequest('mcpServer/elicitation/request', {
      threadId: 'thr_1',
      turnId: 'turn_1',
      serverName: 'external-fs',
      mode: 'form',
      _meta: {
        codex_approval_kind: 'mcp_tool_call',
        tool_name: 'write_file',
        tool_params: { file_path: ' secret.txt ' },
      },
      message: 'Allow write_file?',
    });
    assert.ok(parsed !== null);
    const policy = evaluatePermissionPolicy({
      toolName: parsed.toolName,
      category: parsed.category,
      rawInput: parsed.rawInput,
      targetPaths: parsed.targetPaths,
      context: {
        cwd: tmp,
        trustMode: 'sandbox_smart',
        workspaceBound: true,
        interactiveApproval: true,
      },
    });
    assert.equal(policy.decision, 'deny');
  });

  it('AD-09: Claude approve_tool omits outputSchema/structuredContent/decision across all 6 branches', async () => {
    const tmp = makeTempDir('m1-ad09-claude-');
    const store = new SqliteStore({ dbPath: ':memory:' });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({
      permissionBroker: broker,
      daemonToken: 'daemon_tok_test',
    });
    const server = http.createServer((req, res) => {
      void mcpServer.handleNodeRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/mcp`;

    const verifyClaudeShape = (res: Awaited<ReturnType<Client['callTool']>>, expectedBehavior: 'allow' | 'deny') => {
      assert.equal(res.structuredContent, undefined);
      assert.ok(Array.isArray(res.content) && res.content.length === 1);
      const first = res.content[0] as { type: string; text: string };
      assert.equal(first.type, 'text');
      const parsed = JSON.parse(first.text) as Record<string, unknown>;
      assert.equal(parsed['behavior'], expectedBehavior);
      assert.equal('decision' in parsed, false);
      if (expectedBehavior === 'allow') {
        assert.deepEqual(Object.keys(parsed).sort(), ['behavior', 'updatedInput']);
      } else {
        assert.deepEqual(Object.keys(parsed).sort(), ['behavior', 'message']);
      }
      return parsed;
    };

    try {
      const tokA = `tok_ca_${crypto.randomBytes(8).toString('hex')}`;
      mcpServer.registerSession({
        sessionId: 'sess_ca',
        runId: 'run_ca',
        adapterId: 'claude-code',
        token: tokA,
        trustContext: { cwd: tmp, trustMode: 'sandbox_smart', readOnly: false, workspaceBound: true },
      });
      const clientA = new Client({ name: 'cA', version: '1.0.0' });
      await clientA.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${tokA}` } },
        }),
      );
      const listed = await clientA.listTools();
      assert.equal(listed.tools.find((t) => t.name === PERMISSION_MCP_TOOL_NAME)?.outputSchema, undefined);

      // 1. Policy allow
      verifyClaudeShape(
        await clientA.callTool({
          name: PERMISSION_MCP_TOOL_NAME,
          arguments: { tool_name: 'Write', input: { file_path: path.join(tmp, 'ok.txt'), content: 'x' } },
        }),
        'allow',
      );
      // 2. Policy deny (.git)
      verifyClaudeShape(
        await clientA.callTool({
          name: PERMISSION_MCP_TOOL_NAME,
          arguments: { tool_name: 'Write', input: { file_path: path.join(tmp, '.git', 'config'), content: 'x' } },
        }),
        'deny',
      );
      await clientA.close();

      const tokB = `tok_cb_${crypto.randomBytes(8).toString('hex')}`;
      mcpServer.registerSession({
        sessionId: 'sess_cb',
        runId: 'run_cb',
        adapterId: 'claude-code',
        token: tokB,
      });
      const clientB = new Client({ name: 'cB', version: '1.0.0' });
      await clientB.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${tokB}` } },
        }),
      );

      // 3. Ambiguous raw path
      verifyClaudeShape(
        await clientB.callTool({
          name: PERMISSION_MCP_TOOL_NAME,
          arguments: { tool_name: 'Write', input: { file_path: ' padded.txt ', content: 'x' } },
        }),
        'deny',
      );

      // 4. Broker allow_once
      const pOnce = clientB.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Write', input: { file_path: path.join(tmp, 'b1.txt'), content: 'x' } },
      });
      await new Promise((r) => setTimeout(r, 30));
      broker.resolve(broker.list({ status: 'pending' })[0]!.id, 'allow_once');
      verifyClaudeShape(await pOnce, 'allow');

      // 5. Broker allow_session + cached follow-up
      const pSess = clientB.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Write', input: { file_path: path.join(tmp, 'b2.txt'), content: 'x' } },
      });
      await new Promise((r) => setTimeout(r, 30));
      broker.resolve(broker.list({ status: 'pending' })[0]!.id, 'allow_session');
      verifyClaudeShape(await pSess, 'allow');
      verifyClaudeShape(
        await clientB.callTool({
          name: PERMISSION_MCP_TOOL_NAME,
          arguments: { tool_name: 'Write', input: { file_path: path.join(tmp, 'b2.txt'), content: 'y' } },
        }),
        'allow',
      );

      // 6. Broker deny & timeout/expire
      const pDeny = clientB.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Write', input: { file_path: path.join(tmp, 'b3.txt'), content: 'x' } },
      });
      await new Promise((r) => setTimeout(r, 30));
      broker.resolve(broker.list({ status: 'pending' })[0]!.id, 'deny', 'Denied by test');
      const denied = verifyClaudeShape(await pDeny, 'deny');
      assert.equal(denied['message'], 'Denied by test');

      const pExp = clientB.callTool({
        name: PERMISSION_MCP_TOOL_NAME,
        arguments: { tool_name: 'Write', input: { file_path: path.join(tmp, 'b4.txt'), content: 'x' } },
      });
      await new Promise((r) => setTimeout(r, 30));
      broker.expire(broker.list({ status: 'pending' })[0]!.id, 'Timed out');
      verifyClaudeShape(await pExp, 'deny');

      await clientB.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it('AD-10: OpenCode SSE mapper suppresses user/system deltas via message.updated & partMessageIds even on role transitions', () => {
    const state = createOpenCodeSseMapperState();
    const ptr = { filePath: '/tmp/oc.jsonl', byteOffset: 0, byteLength: 10 };
    const ctx = { runId: 'run_ad10', sessionId: 'sess_ad10', sessionIdFilter: 'ses_1', state };

    mapServeEvent({ type: 'message.updated', properties: { info: { id: 'msg_u', role: 'user', sessionID: 'ses_1' } } }, ptr, ctx);
    mapServeEvent({ type: 'message.updated', properties: { info: { id: 'msg_s', role: 'system', sessionID: 'ses_1' } } }, ptr, ctx);

    const uPart = mapServeEvent(
      { type: 'message.part.updated', properties: { part: { id: 'p_u', messageID: 'msg_u', sessionID: 'ses_1', type: 'text', text: 'PROMPT' } } },
      ptr,
      ctx,
    );
    const uDelta = mapServeEvent(
      { type: 'message.part.delta', properties: { sessionID: 'ses_1', partID: 'p_u', field: 'text', delta: '_ECHO' } },
      ptr,
      ctx,
    );
    const sDelta = mapServeEvent(
      { type: 'message.part.delta', properties: { sessionID: 'ses_1', partID: 'p_s', messageID: 'msg_s', field: 'text', delta: 'SYS' } },
      ptr,
      ctx,
    );

    mapServeEvent({ type: 'message.updated', properties: { info: { id: 'msg_a', role: 'assistant', sessionID: 'ses_1' } } }, ptr, ctx);
    const aDelta = mapServeEvent(
      { type: 'message.part.delta', properties: { sessionID: 'ses_1', partID: 'p_a', messageID: 'msg_a', field: 'text', delta: 'ANSWER' } },
      ptr,
      ctx,
    );

    mapServeEvent({ type: 'message.updated', properties: { info: { id: 'msg_late', role: 'user', sessionID: 'ses_1' } } }, ptr, ctx);
    const lateDelta = mapServeEvent(
      { type: 'message.part.delta', properties: { sessionID: 'ses_1', partID: 'p_late', messageID: 'msg_late', field: 'text', delta: 'IGNORED' } },
      ptr,
      ctx,
    );

    assert.equal(uPart.kind, 'ignored');
    assert.equal(uDelta.kind, 'ignored');
    assert.equal(sDelta.kind, 'ignored');
    assert.equal(aDelta.kind, 'events');
    assert.equal((aDelta as Extract<typeof aDelta, { kind: 'events' }>).events[0]?.type, 'text_delta');
    assert.equal(lateDelta.kind, 'ignored');
  });

  it('AD-11: OpenCode warm-pool recovers from SSE drop between turns and handles concurrent permissions on reused serve PID', async () => {
    const tmp = makeTempDir('m1-ad11-warm-');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const bin = writeCrossPlatformCliShim(
      tmp,
      'fake-oc-warm-perm',
      `
import http from 'node:http';
let sseClients = [];
let turnCount = 0;
function sendSse(obj) {
  const payload = 'data: ' + JSON.stringify(obj) + '\\n\\n';
  for (const res of sseClients) {
    try { res.write(payload); } catch {}
  }
}
const replies = [];
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    if (req.url === '/global/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ healthy: true, version: '1.19.6' }));
    } else if (req.method === 'POST' && req.url === '/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ses_warm_1', title: 'warm', directory: process.cwd() }));
    } else if (req.method === 'GET' && req.url === '/session/ses_warm_1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'ses_warm_1', title: 'warm', directory: process.cwd() }));
    } else if (req.method === 'GET' && req.url === '/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ type: 'server.connected', properties: {} }) + '\\n\\n');
      sseClients.push(res);
    } else if (req.method === 'POST' && req.url === '/session/ses_warm_1/prompt_async') {
      turnCount += 1;
      res.writeHead(204); res.end();
      if (turnCount === 1) {
        setTimeout(() => {
          sendSse({ type: 'message.updated', properties: { info: { id: 'm1', role: 'assistant', sessionID: 'ses_warm_1' } } });
          sendSse({ type: 'message.part.updated', properties: { part: { id: 'p1', messageID: 'm1', sessionID: 'ses_warm_1', type: 'text', text: 'T1' } } });
          sendSse({ type: 'session.idle', properties: { sessionID: 'ses_warm_1' } });
          setTimeout(() => {
            for (const c of sseClients) { try { c.destroy(); } catch {} }
            sseClients = [];
          }, 30);
        }, 20);
      } else if (turnCount === 2) {
        setTimeout(() => {
          sendSse({ type: 'permission.asked', properties: { id: 'perm_c1', sessionID: 'ses_warm_1', permission: 'edit', patterns: ['a.txt'], metadata: { filepath: 'a.txt' } } });
          sendSse({ type: 'permission.asked', properties: { id: 'perm_c2', sessionID: 'ses_warm_1', permission: 'bash', patterns: ['ls'], metadata: { command: 'ls' } } });
        }, 20);
      }
    } else if (req.method === 'POST' && req.url.startsWith('/permission/') && req.url.endsWith('/reply')) {
      const pid = req.url.split('/')[2];
      const parsed = JSON.parse(body || '{}');
      replies.push({ pid, reply: parsed.reply });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ resolved: true, id: pid, reply: parsed.reply }));
      if (replies.length === 2) {
        sendSse({ type: 'message.updated', properties: { info: { id: 'm2', role: 'assistant', sessionID: 'ses_warm_1' } } });
        sendSse({ type: 'message.part.updated', properties: { part: { id: 'p2', messageID: 'm2', sessionID: 'ses_warm_1', type: 'text', text: 'T2_CONC' } } });
        sendSse({ type: 'session.idle', properties: { sessionID: 'ses_warm_1' } });
      }
    } else {
      res.writeHead(404); res.end();
    }
  });
});
srv.listen(0, '127.0.0.1', () => {
  process.stdout.write('opencode server listening on http://127.0.0.1:' + srv.address().port + '\\n');
});
setInterval(() => {}, 10000);
`,
    );

    const driver = new OpenCodeDriver({
      supervisor,
      mounter,
      broker,
      env: process.env,
      mode: 'serve',
      persistentSessionPool: true,
    });

    const resolvedIds = new Set<string>();
    const timer = setInterval(() => {
      for (const req of broker.list({ status: 'pending' })) {
        if (resolvedIds.has(req.id)) continue;
        resolvedIds.add(req.id);
        broker.resolve(req.id, req.category === 'edit' ? 'allow_once' : 'deny');
      }
    }, 15);

    try {
      const r1 = await driver.startTurn({
        runId: 'run_ad11_w1',
        sessionId: 'sess_ad11_w',
        prompt: 't1',
        cwd: wsDir,
        binaryPath: bin,
        trustMode: 'strict',
        timeoutMs: 4000,
      }).result;
      assert.equal(r1.status, 'completed');

      await new Promise((r) => setTimeout(r, 80));

      const r2 = await driver.startTurn({
        runId: 'run_ad11_w2',
        sessionId: 'sess_ad11_w',
        prompt: 't2',
        cwd: wsDir,
        binaryPath: bin,
        trustMode: 'strict',
        timeoutMs: 4000,
      }).result;
      assert.equal(r2.status, 'completed');
      assert.equal(r2.text, 'T2_CONC');
      assert.equal(r2.processRunId, r1.processRunId);
      assert.equal(resolvedIds.size, 2);
    } finally {
      clearInterval(timer);
      await driver.disposeAll();
      await supervisor.shutdownAll();
      store.close();
    }
  });

  it('AD-11: OpenCode first-turn (non-reused) serve detects mid-turn SSE stream drop without hanging until timeoutMs', async () => {
    const tmp = makeTempDir('m1-ad11-drop-');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const bin = writeCrossPlatformCliShim(
      tmp,
      'fake-oc-sse-drop',
      `
import http from 'node:http';
let sseRes = null;
const srv = http.createServer((req, res) => {
  if (req.url === '/global/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ healthy: true, version: '1.19.6' }));
  } else if (req.method === 'POST' && req.url === '/session') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'ses_drop_1', title: 'drop', directory: process.cwd() }));
  } else if (req.method === 'GET' && req.url === '/event') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ type: 'server.connected', properties: {} }) + '\\n\\n');
    sseRes = res;
  } else if (req.method === 'POST' && req.url.endsWith('/prompt_async')) {
    res.writeHead(204);
    res.end();
    setTimeout(() => { try { sseRes?.destroy(); } catch {} }, 50);
  } else {
    res.writeHead(404); res.end();
  }
});
srv.listen(0, '127.0.0.1', () => {
  process.stdout.write('opencode server listening on http://127.0.0.1:' + srv.address().port + '\\n');
});
setInterval(() => {}, 10000);
`,
    );

    const driver = new OpenCodeDriver({
      supervisor,
      mounter,
      broker,
      env: process.env,
      mode: 'serve',
      persistentSessionPool: false,
    });

    try {
      const res = await driver.startTurn({
        runId: 'run_ad11_drop',
        sessionId: 'sess_ad11_drop',
        prompt: 'hi',
        cwd: wsDir,
        binaryPath: bin,
        timeoutMs: 3000,
      }).result;
      assert.equal(res.status, 'failed');
      assert.match(res.errorMessage ?? '', /SSE event stream closed/i);
    } finally {
      await driver.disposeAll();
      await supervisor.shutdownAll();
      store.close();
    }
  });

  it('AD-12/AD-13: Safe Fork tolerates corrupt Codex rollout lines & OpenCode self-parent cycle while preserving source SHA-256', async () => {
    const tmp = makeTempDir('m1-ad12-ad13-edge-');
    const home = path.join(tmp, 'home');
    const state = initializeStateRoot(path.join(tmp, 'state'));
    const repoPath = path.join(tmp, 'repo');
    initGitRepo(repoPath);

    const codexDir = path.join(home, '.codex', 'sessions', '2026', '12', '06');
    fs.mkdirSync(codexDir, { recursive: true });
    const corruptRollout = path.join(
      codexDir,
      'rollout-2026-12-06T10-00-00-11111111-1111-4111-8111-111111111111.jsonl',
    );
    fs.writeFileSync(
      corruptRollout,
      '{broken json\n' +
        JSON.stringify({
          timestamp: '2026-12-06T10:00:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'valid line' },
        }) +
        '\n{truncated',
      'utf8',
    );
    const codexHashBefore = sha256File(corruptRollout);

    const ocDir = path.join(home, '.local', 'share', 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    const ocDbPath = path.join(ocDir, 'opencode.db');
    const srcDb = new DatabaseSync(ocDbPath);
    srcDb.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE migration (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL);
      CREATE TABLE workspace (id TEXT PRIMARY KEY, directory TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES project(id));
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id), workspace_id TEXT REFERENCES workspace(id), parent_id TEXT REFERENCES session(id), directory TEXT NOT NULL, title TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id), time_created INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES message(id), session_id TEXT NOT NULL REFERENCES session(id), time_created INTEGER NOT NULL, data TEXT NOT NULL);
      INSERT INTO migration VALUES (1, '0001');
      INSERT INTO project VALUES ('p1', 'D:\\src');
      INSERT INTO workspace VALUES ('w1', 'D:\\src', 'p1');
      INSERT INTO session VALUES ('ses_self', 'p1', 'w1', 'ses_self', 'D:\\src', 'SelfCycle', 100, 100);
      INSERT INTO message VALUES ('m_self', 'ses_self', 101, '{"role":"user"}');
      INSERT INTO part VALUES ('pt_self', 'm_self', 'ses_self', 101, '{"type":"text","text":"hi"}');
    `);
    srcDb.close();
    const ocHashBefore = sha256File(ocDbPath);

    const store = new SqliteStore({ dbPath: state.paths.dbPath });
    const bus = new EventBus({ eventsLog: store.repos.eventsLog });
    const registry = new DriverRegistry();
    const mounter = new SandboxMounter({ statePaths: state.paths, daemonToken: state.daemonToken });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer: new McpPermissionServer({ permissionBroker: broker, daemonToken: state.daemonToken }),
      eventBus: bus,
      getBaseUrl: () => 'http://127.0.0.1:0',
      daemonToken: state.daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      processRunsRepo: store.repos.processRuns,
      statePaths: state.paths,
    });
    const worktreeManager = new WorktreeManager({ statePaths: state.paths });
    const router = new GroupRouter({ driverRunService, statePaths: state.paths });
    const envelopeRunner = new DeltaEnvelopeRunner({
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService,
      statePaths: state.paths,
    });
    const groupService = new GroupService({
      withTransaction: (fn) => store.withTransaction(fn),
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      channelMembersRepo: store.repos.channelMembers,
      messagesRepo: store.repos.messages,
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      eventBus: bus,
      driverRunService,
      envelopeRunner,
      router,
    });
    const indexer = new NativeSessionIndexer({
      statePaths: state.paths,
      nativeSessionsRepo: store.repos.nativeSessions,
      eventBus: bus,
      env: {
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        XDG_DATA_HOME: path.join(home, '.local', 'share'),
      },
      userHomeDir: home,
    });
    const ws = store.repos.workspaces.create({
      id: 'ws_edge',
      name: 'ws',
      kind: 'git',
      repoPath,
      defaultBranch: 'main',
    });
    const agCodex = store.repos.rosterAgents.create({
      id: 'ag_c_edge',
      displayName: 'C',
      adapterId: 'codex',
      canDelegate: false,
      enabled: true,
    });
    const agOc = store.repos.rosterAgents.create({
      id: 'ag_o_edge',
      displayName: 'O',
      adapterId: 'opencode',
      canDelegate: false,
      enabled: true,
    });
    const safeFork = new SafeForkService({
      statePaths: state.paths,
      nativeSessionIndexer: indexer,
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      rosterAgentsRepo: store.repos.rosterAgents,
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      groupService,
      worktreeManager,
      driverRunService,
      env: {},
    });

    try {
      await indexer.reindex();
      const sessions = indexer.listSessions().sessions;
      const codexSess = sessions.find((s) => s.source === 'codex')!;
      const ocSess = sessions.find((s) => s.source === 'opencode' && s.nativeSessionId === 'ses_self')!;

      const forkCodex = await safeFork.forkSession(codexSess.id, {
        targetWorkspaceId: ws.id,
        rosterAgentId: agCodex.id,
        isolationMode: 'local',
      });
      assert.match(forkCodex.forkedNativeSessionId, /^[0-9a-f-]{36}$/);

      const forkOc = await safeFork.forkSession(ocSess.id, {
        targetWorkspaceId: ws.id,
        rosterAgentId: agOc.id,
        isolationMode: 'local',
      });
      assert.equal(forkOc.forkedNativeSessionId, 'ses_self');

      assert.equal(sha256File(corruptRollout), codexHashBefore);
      assert.equal(sha256File(ocDbPath), ocHashBefore);
    } finally {
      await driverRunService.disposeAll();
      await indexer.dispose();
      store.close();
    }
  });

  it('AD-16: Claude double-steer where 2nd steer writeStdin fails across Turn 1 result does not leak pendingSteerCount', async () => {
    const tmp = makeTempDir('m1-ad16-claude-dbl-');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const bin = writeCrossPlatformCliShim(
      tmp,
      'fake-claude-dbl',
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let n = 0;
rl.on('line', () => {
  n += 1;
  if (n === 1) {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'csess_dbl' }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'T1', session_id: 'csess_dbl' }) + '\\n');
    }, 100);
  } else if (n === 2) {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'S1_DONE' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'S1_DONE', session_id: 'csess_dbl' }) + '\\n');
    }, 250);
  }
});
rl.on('close', () => { process.exit(0); });
`,
    );

    const origSpawn = supervisor.spawnManaged.bind(supervisor);
    supervisor.spawnManaged = async (spec) => {
      const h = await origSpawn(spec);
      let writes = 0;
      const origWrite = h.writeStdin.bind(h);
      h.writeStdin = async (data) => {
        writes += 1;
        if (writes === 3) {
          await new Promise((r) => setTimeout(r, 140));
          throw new Error('Simulated EPIPE on steer 2');
        }
        return origWrite(data);
      };
      return h;
    };

    const driver = new ClaudeCodeDriver({ supervisor, mounter, broker, env: process.env });
    const handle = driver.startTurn({
      runId: 'run_ad16_dbl',
      sessionId: 'sess_ad16_dbl',
      prompt: 'T1',
      cwd: wsDir,
      binaryPath: bin,
      timeoutMs: 1200,
    });

    const events: CanonicalAgentEvent[] = [];
    const evDone = (async () => {
      for await (const ev of handle.events) events.push(ev);
    })();
    while (!events.some((e) => e.type === 'turn_started')) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 20));

    try {
      await handle.steer!('Steer 1');
      await assert.rejects(() => handle.steer!('Steer 2'), SteerFallbackError);
      const res = await handle.result;
      await evDone;
      assert.equal(res.status, 'completed');
      assert.match(res.text, /S1_DONE/);
    } finally {
      await supervisor.shutdownAll();
      store.close();
    }
  });

  it('AD-16: rapid concurrent POST /api/channels/:id/steer on abort_resume channel serializes steers without spawning parallel runs', async () => {
    const tmp = makeTempDir('m1-ad16-conc-steer-');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();

    const activeTurnResolvers = new Map<string, { finish(t: string): void; abort(): void }>();
    const fakePi: AgentDriver = {
      adapterId: 'pi',
      capabilities: {
        interactiveApproval: true,
        mcpStreamableHttp: false,
        mcpStdio: false,
        persistentProcess: false,
      },
      async probe() {
        return {
          adapterId: 'pi',
          installed: true,
          executablePath: '/bin/pi',
          version: '1.8.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: fakePi.capabilities,
        };
      },
      startTurn(req: DriverTurnRequest): DriverTurnHandle {
        let resolveResult!: (r: DriverTurnResult) => void;
        const result = new Promise<DriverTurnResult>((r) => {
          resolveResult = r;
        });
        const queue: CanonicalAgentEvent[] = [];
        let closed = false;
        const waiters: Array<() => void> = [];
        const notify = () => {
          while (waiters.length > 0) waiters.shift()!();
        };
        queue.push({
          type: 'turn_started',
          runId: req.runId,
          sessionId: req.sessionId,
          timestamp: new Date().toISOString(),
          adapterId: 'pi',
        });
        async function* iterate() {
          while (true) {
            if (queue.length > 0) yield queue.shift()!;
            else if (closed) return;
            else await new Promise<void>((r) => waiters.push(r));
          }
        }
        activeTurnResolvers.set(req.runId, {
          finish(text: string) {
            queue.push({
              type: 'text_delta',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: new Date().toISOString(),
              delta: text,
            });
            queue.push({
              type: 'turn_completed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: new Date().toISOString(),
              nativeSessionId: 'pi_1',
              stopReason: 'stop',
              durationMs: 1,
            });
            closed = true;
            notify();
            resolveResult({
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId: 'pi',
              status: 'completed',
              nativeSessionId: 'pi_1',
              processRunId: req.runId,
              logPath: null,
              stderrPath: null,
              text,
              durationMs: 1,
              exitCode: 0,
            });
          },
          abort() {
            closed = true;
            notify();
            resolveResult({
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId: 'pi',
              status: 'aborted',
              nativeSessionId: 'pi_1',
              processRunId: req.runId,
              logPath: null,
              stderrPath: null,
              text: '',
              durationMs: 1,
              exitCode: null,
              failureReason: 'aborted',
              errorMessage: 'aborted',
            });
          },
        });
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'pi',
          events: iterate(),
          result,
          async steer() {
            throw new SteerFallbackError('unsupported');
          },
          async abort() {
            await new Promise((r) => setTimeout(r, 80));
            activeTurnResolvers.get(req.runId)?.abort();
          },
        };
      },
      async resolvePermission() {},
      async disposeSession() {},
    };
    registry.register(fakePi);

    const driverRunService = new DriverRunService({
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      rosterAgentsRepo: store.repos.rosterAgents,
      getBaseUrl: () => 'http://127.0.0.1:0',
      daemonToken,
      userHomeDir: tmp,
      env: {},
    });
    const repoPath = path.join(tmp, 'repo');
    initGitRepo(repoPath);
    const ws = store.repos.workspaces.create({
      id: 'ws_conc',
      name: 'ws',
      kind: 'git',
      repoPath,
      defaultBranch: 'main',
    });
    const ag = store.repos.rosterAgents.create({
      id: 'ag_pi_conc',
      displayName: 'Pi',
      adapterId: 'pi',
      canDelegate: false,
      enabled: true,
    });
    const channelQueue = new ChannelQueueService({ eventBus });
    const router = new GroupRouter({ driverRunService, statePaths: paths });
    const envelopeRunner = new DeltaEnvelopeRunner({
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService,
      statePaths: paths,
    });
    const groupService = new GroupService({
      withTransaction: (fn) => store.withTransaction(fn),
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      channelMembersRepo: store.repos.channelMembers,
      messagesRepo: store.repos.messages,
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      eventBus,
      driverRunService,
      envelopeRunner,
      router,
      onPlannerMessage: async (args) => {
        if (!args.triggerTurnLoop) return false;
        const started = await driverRunService.create({
          adapterId: 'pi',
          sessionId: `pln_${args.channel.id}_${ag.id}`,
          prompt: args.message.content,
          cwd: repoPath,
          workspaceId: ws.id,
          channelId: args.channel.id,
          agentId: ag.id,
        });
        return Boolean(started.runId);
      },
    });
    const ch = groupService.createChannel(ws.id, {
      type: 'planner',
      title: 'Pi Direct',
      plannerAgentId: null,
      defaultRoleId: ag.id,
    });
    await groupService.postMessage(ch.id, { content: 'Initial', triggerTurnLoop: true });
    while (driverRunService.getActiveRunsForChannel(ch.id).length === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const routes = createV4RuntimeRoutes({
      modelProbe: { getModels: async () => ({ probedAt: new Date().toISOString(), cached: false, engines: [], readonlyIntegrations: [] }) },
      driverRunService,
      channelQueue,
      groups: groupService,
      requirementExtractor: {
        get: () => {
          throw new Error('unused');
        },
        handoff: () => {
          throw new Error('unused');
        },
        synthesizeRfcConsensus: async () => {
          throw new Error('unused');
        },
      },
      dagOrchestrator: { abortPlannerChannel: async () => [], isPlannerCompatibleAdapter: () => true },
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      messagesRepo: store.repos.messages,
      rosterAgentsRepo: store.repos.rosterAgents,
      eventBus,
    });
    const steerRoute = routes.find((r) => r.path === '/api/channels/:id/steer')!;
    const callSteer = async (prompt: string) => {
      let respStatus = 0;
      let respBody: unknown = null;
      const ctx = {
        params: { id: ch.id },
        searchParams: new URLSearchParams(),
        readJsonBody: async <T>() => ({ prompt }) as T,
        sendJson: (s: number, b: unknown) => {
          respStatus = s;
          respBody = b;
        },
      } as unknown as DaemonRequestContext;
      await steerRoute.handler(ctx);
      return { status: respStatus, body: SteerChannelResponseSchema.parse(respBody) };
    };

    try {
      const p1 = callSteer('Steer-First');
      await new Promise((r) => setTimeout(r, 20));
      const p2 = callSteer('Steer-Second');
      const [r1, r2] = await Promise.all([p1, p2]);
      await new Promise((r) => setTimeout(r, 30));

      const stillActive = driverRunService.getActiveRunsForChannel(ch.id);
      for (const a of stillActive) {
        activeTurnResolvers.get(a.runId)?.finish(`DONE_${a.runId}`);
      }
      assert.equal(stillActive.length, 1);
      assert.notEqual(r1.body.newRunId, r2.body.newRunId);
    } finally {
      await driverRunService.disposeAll();
      store.close();
    }
  });

  it('AD-17: opencode run preserves part.state.error when part.state.output is empty string under sandbox_smart', () => {
    const frame = { filePath: '/tmp/a.jsonl', byteOffset: 0, byteLength: 10 };
    const ctx = { runId: 'run_ad17_empty', sessionId: 'sess_ad17_empty' };
    const state = createOpenCodeRunState();
    const line = JSON.stringify({
      type: 'tool_use',
      sessionID: 'ses_ad17',
      part: {
        callID: 'call_ad17',
        tool: 'write',
        state: {
          status: 'error',
          input: { filePath: '/outside/x.txt', content: 'hi' },
          output: '',
          error: 'PermissionRejectedError: The user rejected permission to use this specific tool call.',
        },
      },
    });
    const parsed = parseOpenCodeRunLine(line, state, frame, ctx);
    assert.equal(parsed.kind, 'events');
    const finished = parsed.events.find((e) => e.type === 'tool_call_finished');
    assert.ok(finished !== undefined && finished.type === 'tool_call_finished');
    const rejection = detectOpenCodeRunMutatingPermissionRejection(finished, { trustMode: 'sandbox_smart' });
    assert.ok(rejection !== null, 'Expected PermissionRejectedError to be detected even when state.output is ""');
  });

  it('AD-17: codex exec & opencode run settle completed on benign read ENOENT and failed on mutating permission denial', async () => {
    const tmp = makeTempDir('m1-ad17-e2e-');
    const { paths, daemonToken } = initializeStateRoot(tmp);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mounter = new SandboxMounter({ statePaths: paths, daemonToken, userHomeDir: tmp });
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const codexBin = writeCrossPlatformCliShim(
      tmp,
      'fake-codex-exec',
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let prompt = '';
rl.on('line', (l) => prompt += l);
rl.on('close', () => {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr_exec_1' }) + '\\n');
  if (prompt.includes('benign-enoent')) {
    process.stdout.write(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'cat missing.txt' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'cat missing.txt', exit_code: 1, status: 'failed', aggregated_output: 'cat: missing.txt: No such file or directory (ENOENT)' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'File missing' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'item.started', item: { id: 'c2', type: 'file_change', changes: [{ path: 'out.txt', kind: 'add' }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'c2', type: 'file_change', status: 'declined', error: { message: 'Sandbox blocked file write' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
  }
});
`,
    );

    const ocBin = writeCrossPlatformCliShim(
      tmp,
      'fake-oc-run',
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let prompt = '';
rl.on('line', (l) => prompt += l);
rl.on('close', () => {
  if (prompt.includes('benign-enoent')) {
    process.stdout.write(JSON.stringify({ type: 'tool_use', sessionID: 'ses_run_1', part: { callID: 'r1', tool: 'read', state: { status: 'error', input: { filePath: 'missing.txt' }, error: 'ENOENT: no such file or directory' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'ses_run_1', part: { text: 'Missing handled' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'step_finish', sessionID: 'ses_run_1', part: { reason: 'stop', tokens: { input: 1, output: 1 } } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ type: 'tool_use', sessionID: 'ses_run_1', part: { callID: 'w1', tool: 'write', state: { status: 'error', input: { filePath: 'out.txt' }, error: 'PermissionRejectedError: The user rejected permission to use this specific tool call.' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'step_finish', sessionID: 'ses_run_1', part: { reason: 'stop', tokens: { input: 1, output: 1 } } }) + '\\n');
  }
});
`,
    );

    const codexDriver = new CodexDriver({ supervisor, mounter, broker, env: process.env, mode: 'exec' });
    const ocDriver = new OpenCodeDriver({ supervisor, mounter, broker, env: process.env, mode: 'run' });

    try {
      const cEnoent = await codexDriver.startTurn({
        runId: 'r_c_e',
        sessionId: 's_c_e',
        prompt: 'benign-enoent',
        cwd: wsDir,
        binaryPath: codexBin,
        trustMode: 'sandbox_smart',
      }).result;
      const cDenied = await codexDriver.startTurn({
        runId: 'r_c_d',
        sessionId: 's_c_d',
        prompt: 'mutating-denied',
        cwd: wsDir,
        binaryPath: codexBin,
        trustMode: 'strict',
      }).result;
      const oEnoent = await ocDriver.startTurn({
        runId: 'r_o_e',
        sessionId: 's_o_e',
        prompt: 'benign-enoent',
        cwd: wsDir,
        binaryPath: ocBin,
        trustMode: 'sandbox_smart',
      }).result;
      const oDenied = await ocDriver.startTurn({
        runId: 'r_o_d',
        sessionId: 's_o_d',
        prompt: 'mutating-denied',
        cwd: wsDir,
        binaryPath: ocBin,
        trustMode: 'strict',
      }).result;

      assert.equal(cEnoent.status, 'completed');
      assert.equal(cDenied.status, 'failed');
      assert.equal(oEnoent.status, 'completed');
      assert.equal(oDenied.status, 'failed');
    } finally {
      await supervisor.shutdownAll();
      store.close();
    }
  });
});
