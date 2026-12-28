import { HARNESS_DIR } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { type ChildProcessByStdio, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { initializeStateRoot, isPosixPlatform, resolveSpawnTarget } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { checkGitClean } from '../../git-overlay/baseline-scanner.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import {
  ProcessSupervisor,
  readRawLogPointerUtf8,
  type StdoutLineFrame,
} from '../../supervisor/index.js';
import { McpPermissionServer, PermissionBroker } from './index.js';

const FAKE_CLAUDE = path.join(HARNESS_DIR, 'fake-claude');
const FAKE_CODEX = path.join(HARNESS_DIR, 'fake-codex');
const FAKE_OPENCODE = path.join(HARNESS_DIR, 'fake-opencode');
const FAKE_PI = path.join(HARNESS_DIR, 'fake-pi');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_INDEX_FILE'];
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'M4 Harness Test'], {
    env,
    stdio: 'ignore',
  });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'm4@example.local'], {
    env,
    stdio: 'ignore',
  });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Clean Repo\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env, stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { env, stdio: 'ignore' });
}

function spawnFakeCli(
  binPath: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] },
): ChildProcessByStdio<Writable, Readable, Readable>;
function spawnFakeCli(
  binPath: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe'] },
): ChildProcessByStdio<null, Readable, Readable>;
function spawnFakeCli(
  binPath: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: ['ignore' | 'pipe', 'pipe', 'pipe'] },
) {
  const env = opts.env ?? process.env;
  const target = resolveSpawnTarget(binPath, args, env);
  return spawn(target.command, [...target.args], {
    cwd: opts.cwd,
    env,
    stdio: opts.stdio,
  });
}

function runDirectCli(
  binPath: string,
  args: readonly string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string },
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnFakeCli(binPath, args, {
      cwd: opts?.cwd,
      env: opts?.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (c) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.stderr.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      resolve({
        code,
        signal,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    if (opts?.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function killAndWaitOrphans(pids: readonly number[]): Promise<void> {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore ESRCH.
    }
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && pids.some((pid) => isPidAlive(pid))) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

function removeDirWithRetry(dirPath: string): void {
  fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 40, retryDelay: 100 });
}

describe('F15 Pure-Node Fake CLI Simulation Harness (4 CLIs × 11 Scenarios + Live MCP & ProcessSupervisor)', () => {
  it('enforces static hygiene (0755/0644 modes, LF endings, zero node:sqlite / external imports) and direct --version / --list-models', async () => {
    const executables = ['fake-claude', 'fake-codex', 'fake-opencode', 'fake-pi'];
    const helpers = ['scenario-controller.mjs', 'mcp-http-client.mjs'];

    for (const name of executables) {
      const fullPath = path.join(HARNESS_DIR, name);
      if (isPosixPlatform()) {
        const st = fs.statSync(fullPath);
        assert.equal(st.mode & 0o777, 0o755, `${name} must be chmod 0755`);
      }
      const src = fs.readFileSync(fullPath, 'utf8');
      assert.ok(src.startsWith('#!/usr/bin/env node\n'), `${name} must start with LF shebang`);
      assert.equal(src.includes('\r\n'), false, `${name} must have LF line endings`);
      assert.equal(src.includes('node:sqlite'), false, `${name} must NOT import node:sqlite`);
      assert.equal(src.includes('@modelcontextprotocol'), false);
      assert.equal(src.includes('../dist/'), false);
    }
    for (const name of helpers) {
      const fullPath = path.join(HARNESS_DIR, name);
      if (isPosixPlatform()) {
        const st = fs.statSync(fullPath);
        assert.equal(st.mode & 0o777, 0o644, `${name} must be chmod 0644`);
      }
      const src = fs.readFileSync(fullPath, 'utf8');
      assert.equal(src.includes('\r\n'), false);
      assert.equal(src.includes('node:sqlite'), false);
      assert.equal(src.includes('../dist/'), false);
    }

    // Direct invocation (no `node` prefix) of --version on all 4 CLIs with exact 0 stderr bytes
    for (const bin of [FAKE_CLAUDE, FAKE_CODEX, FAKE_OPENCODE, FAKE_PI]) {
      const res = await runDirectCli(bin, ['--version']);
      assert.equal(res.code, 0);
      assert.equal(res.stderr.length, 0);
      assert.ok(res.stdout.trim().length > 0);
    }

    // fake-pi --list-models reads custom $PI_CODING_AGENT_DIR/models.json and supports filtering
    const tmpBase = makeTempDir('ad-m4-pi-models-');
    try {
      const piDir = path.join(tmpBase, 'pi-agent');
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(
        path.join(piDir, 'models.json'),
        JSON.stringify({ providers: { customprov: { models: [{ id: 'my-fast-model' }] } } }),
      );
      const modelsRes = await runDirectCli(FAKE_PI, ['--list-models', 'customprov'], {
        env: { ...process.env, PI_CODING_AGENT_DIR: piDir },
      });
      assert.equal(modelsRes.code, 0);
      assert.equal(modelsRes.stderr.length, 0);
      assert.equal(modelsRes.stdout.trim(), 'customprov/my-fast-model');
    } finally {
      removeDirWithRetry(tmpBase);
    }
  });

  it('executes live fake-claude <-> McpPermissionServer <-> PermissionBroker <-> SqliteStore round-trip (allow_once, allow_session cache hit, deny) plus all stream-json scenarios', async () => {
    const tmpBase = makeTempDir('ad-m4-claude-mcp-');
    const store = new SqliteStore({ dbPath: ':memory:' });
    const pendingIds: string[] = [];
    const broker = new PermissionBroker({
      repository: store.repos.permissionRequests,
      onEvent: (ev) => {
        if (ev.type === 'permission_requested') {
          pendingIds.push(ev.requestId);
        }
      },
    });
    const repoDir = path.join(tmpBase, 'repo');
    initGitRepo(repoDir);
    const { paths, daemonToken } = initializeStateRoot(path.join(tmpBase, 'state'));
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken });

    const mcpServer = new McpPermissionServer({
      permissionBroker: broker,
      daemonToken,
    });
    const httpServer = http.createServer((req, res) => {
      void mcpServer.handleNodeRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;

    try {
      const mounted = await mounter.mountOverlay({
        sessionId: 'sess_claude_live',
        adapterId: 'claude-code',
        cwd: repoDir,
        mcpUrl,
      });

      mcpServer.registerSession({
        sessionId: 'sess_claude_live',
        runId: 'run_claude_1',
        adapterId: 'claude-code',
        token: mounted.sessionMcpToken,
      });

      const runClaudePermissionTurn = async (
        prompt: string,
        decision: 'allow_once' | 'allow_session' | 'deny' | null,
      ) => {
        const beforeCount = pendingIds.length;
        const childPromise = runDirectCli(
          FAKE_CLAUDE,
          [
            '-p',
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--verbose',
            '--mcp-config',
            mounted.mcpConfigPath,
            '--strict-mcp-config',
            '--permission-prompt-tool',
            'mcp__agent-delegate__approve_tool',
          ],
          {
            cwd: repoDir,
            env: mounted.env,
            stdin: `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`,
          },
        );

        if (decision !== null) {
          await waitForCondition(() => pendingIds.length > beforeCount);
          const reqId = pendingIds[beforeCount]!;
          const resolved = broker.resolve(reqId, decision, `Resolved as ${decision}`);
          assert.equal(resolved.status, 'resolved');
        }

        return childPromise;
      };

      const parseClaudeToolResult = (stdout: string) => {
        const frames = stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const userFrame = frames.find((f) => f['type'] === 'user');
        assert.ok(userFrame, 'Expected user tool_result frame');
        const msg = userFrame['message'] as {
          content: Array<{ type: string; content: string; is_error: boolean }>;
        };
        const block = msg.content.find((b) => b.type === 'tool_result');
        assert.ok(block, 'Expected tool_result content block');
        return block;
      };

      // 1. allow_once round-trip
      const allowOnceRes = await runClaudePermissionTurn(
        '[scenario:permission-hang] push branch',
        'allow_once',
      );
      assert.equal(allowOnceRes.code, 0);
      assert.equal(allowOnceRes.stderr.length, 0);
      const allowOnceBlock = parseClaudeToolResult(allowOnceRes.stdout);
      assert.equal(allowOnceBlock.is_error, false);
      const allowOncePayload = JSON.parse(allowOnceBlock.content) as {
        approved: boolean;
        decision: string;
        updatedInput: Record<string, unknown>;
      };
      assert.equal(allowOncePayload.approved, true);
      assert.equal(allowOncePayload.decision, 'allow_once');
      assert.equal(allowOncePayload.updatedInput['command'], 'git push origin main');

      // 2. allow_session -> followed by 2nd identical turn hitting session cache (0 new DB rows!)
      // AD-09: claude-code approve_tool omits the non-standard `decision` field from MCP responses,
      // so fake-claude's mcp-http-client normalizes decision to 'allow_once' while the daemon's
      // PermissionBroker still caches allow_session (verified by 0 new pending rows on Turn 3).
      const allowSessionRes = await runClaudePermissionTurn(
        '[scenario:permission-hang] push branch',
        'allow_session',
      );
      assert.equal(allowSessionRes.code, 0);
      const allowSessionPayload = JSON.parse(
        parseClaudeToolResult(allowSessionRes.stdout).content,
      ) as {
        approved: boolean;
        decision: string;
        updatedInput: Record<string, unknown>;
      };
      assert.equal(allowSessionPayload.approved, true);
      assert.equal(allowSessionPayload.decision, 'allow_once');
      assert.equal(allowSessionPayload.updatedInput['command'], 'git push origin main');

      const pendingCountBeforeCached = pendingIds.length;
      const cachedTurnRes = await runClaudePermissionTurn(
        '[scenario:permission-hang] push branch',
        null,
      );
      assert.equal(cachedTurnRes.code, 0);
      assert.equal(pendingIds.length, pendingCountBeforeCached);
      const cachedPayload = JSON.parse(parseClaudeToolResult(cachedTurnRes.stdout).content) as {
        approved: boolean;
        decision: string;
        updatedInput: Record<string, unknown>;
      };
      assert.equal(cachedPayload.approved, true);
      assert.equal(cachedPayload.decision, 'allow_once');
      assert.equal(cachedPayload.updatedInput['command'], 'git push origin main');

      // 3. Clear session cache, then deny round-trip
      broker.clearSession('sess_claude_live');
      const denyRes = await runClaudePermissionTurn(
        '[scenario:permission-hang] push branch',
        'deny',
      );
      assert.equal(denyRes.code, 0);
      assert.equal(denyRes.stderr.length, 0);
      const denyBlock = parseClaudeToolResult(denyRes.stdout);
      assert.equal(denyBlock.is_error, true);
      assert.ok(denyBlock.content.includes('Permission denied'));
      assert.ok(denyRes.stdout.includes('Tool execution denied'));

      // 4. resume-memory across 2 turns via --resume + FAKE_CLI_SCENARIO_FILE
      const turn1 = await runDirectCli(
        FAKE_CLAUDE,
        [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--mcp-config',
          mounted.mcpConfigPath,
        ],
        {
          cwd: repoDir,
          env: mounted.env,
          stdin: `${JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: '[scenario:resume-memory] Remember codeword is ALPHA-99',
            },
          })}\n`,
        },
      );
      assert.equal(turn1.code, 0);
      const initFrame = JSON.parse(turn1.stdout.trim().split('\n')[0]!) as { session_id: string };
      assert.ok(initFrame.session_id.startsWith('claude_sess_'));

      const scenarioFile = path.join(tmpBase, 'scenario.json');
      fs.writeFileSync(scenarioFile, JSON.stringify({ scenario: 'resume-memory' }), 'utf8');
      const turn2 = await runDirectCli(
        FAKE_CLAUDE,
        [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--resume',
          initFrame.session_id,
          '--mcp-config',
          mounted.mcpConfigPath,
        ],
        {
          cwd: repoDir,
          env: { ...mounted.env, FAKE_CLI_SCENARIO_FILE: scenarioFile },
          stdin: `${JSON.stringify({
            type: 'user',
            message: { role: 'user', content: 'What was my codeword?' },
          })}\n`,
        },
      );
      assert.equal(turn2.code, 0);
      assert.ok(turn2.stdout.includes('ALPHA-99'));

      // 5. exit0-error, rate-limit, crash, happy-tools, happy-chat
      const exit0 = await runDirectCli(
        FAKE_CLAUDE,
        ['-p', '--output-format', 'stream-json', '--verbose', '[scenario:exit0-error] fail'],
        { cwd: repoDir, env: mounted.env },
      );
      assert.equal(exit0.code, 0);
      assert.equal(exit0.stderr.length, 0);
      assert.ok(exit0.stdout.includes('"is_error":true'));

      const rateLimit = await runDirectCli(
        FAKE_CLAUDE,
        ['-p', '--output-format', 'stream-json', '--verbose', '[scenario:rate-limit]'],
        { cwd: repoDir, env: mounted.env },
      );
      assert.equal(rateLimit.code, 1);
      assert.ok(rateLimit.stderr.includes('429'));

      const crash = await runDirectCli(
        FAKE_CLAUDE,
        ['-p', '--output-format', 'stream-json', '--verbose', '[scenario:crash]'],
        { cwd: repoDir, env: mounted.env },
      );
      assert.notEqual(crash.code, 0);
      assert.ok(crash.stderr.includes('crash'));

      const tools = await runDirectCli(
        FAKE_CLAUDE,
        ['-p', '--output-format', 'stream-json', '--verbose', '[scenario:happy-tools]'],
        { cwd: repoDir, env: mounted.env },
      );
      assert.equal(tools.code, 0);
      assert.equal(tools.stderr.length, 0);
      assert.ok(tools.stdout.includes('"type":"tool_use"'));

      // Zero business repo pollution invariant!
      assert.equal(await checkGitClean(repoDir), true);
    } finally {
      mcpServer.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      store.close();
      removeDirWithRetry(tmpBase);
    }
  });

  it('executes live fake-codex app-server (JSON-RPC quota, approval, interrupt, resume-memory) and exec [resume] --json', async () => {
    const tmpBase = makeTempDir('ad-m4-codex-');
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);
      const codexHome = path.join(tmpBase, 'codex-home');
      fs.mkdirSync(codexHome, { recursive: true });

      // 1. Live app-server interactive session
      const child = spawnFakeCli(FAKE_CODEX, ['app-server'], {
        cwd: repoDir,
        env: { ...process.env, CODEX_HOME: codexHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const messages: Array<Record<string, unknown>> = [];
      let stderrBuf = '';
      let lineBuf = '';
      child.stdout.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        let idx: number;
        while ((idx = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, idx).trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (line.length > 0) {
            messages.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
      });
      child.stderr.on('data', (c) => {
        stderrBuf += c.toString('utf8');
      });

      const send = (obj: Record<string, unknown>) => {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      };

      send({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'test', version: '1.0' } },
      });
      await waitForCondition(() => messages.some((m) => m['id'] === 1));

      send({ method: 'initialized', params: {} });

      // account/rateLimits/read (healthy quota)
      send({ id: 2, method: 'account/rateLimits/read', params: {} });
      await waitForCondition(() => messages.some((m) => m['id'] === 2));
      const quotaResp = messages.find((m) => m['id'] === 2)!['result'] as {
        ordinaryUsageAllowed: boolean;
        rateLimits: { primary: { usedPercent: number } };
      };
      assert.equal(quotaResp.ordinaryUsageAllowed, true);
      assert.equal(quotaResp.rateLimits.primary.usedPercent, 24);

      // thread/start
      send({ id: 3, method: 'thread/start', params: { cwd: repoDir } });
      await waitForCondition(() => messages.some((m) => m['id'] === 3));
      const threadId = (messages.find((m) => m['id'] === 3)!['result'] as { threadId: string })
        .threadId;
      assert.ok(threadId.startsWith('codex_thr_'));

      // turn/start with permission-hang -> Server->Client requestApproval -> accept -> turn/completed
      send({
        id: 4,
        method: 'turn/start',
        params: { threadId, input: [{ type: 'text', text: '[scenario:permission-hang] push' }] },
      });
      await waitForCondition(() =>
        messages.some((m) => m['method'] === 'item/commandExecution/requestApproval'),
      );
      const approvalReq = messages.find(
        (m) => m['method'] === 'item/commandExecution/requestApproval',
      )!;
      send({ id: approvalReq['id'], result: { decision: 'accept' } });
      await waitForCondition(() =>
        messages.some(
          (m) =>
            m['method'] === 'turn/completed' &&
            ((m['params'] as Record<string, unknown>)?.['turn'] as Record<string, unknown>)?.[
              'status'
            ] === 'completed',
        ),
      );

      // turn/start with hang -> turn/interrupt -> turn/completed(interrupted)
      const countBeforeHang = messages.length;
      send({
        id: 5,
        method: 'turn/start',
        params: { threadId, input: [{ type: 'text', text: '[scenario:hang] wait forever' }] },
      });
      await waitForCondition(() =>
        messages.slice(countBeforeHang).some((m) => m['method'] === 'item/agentMessage/delta'),
      );
      send({ id: 6, method: 'turn/interrupt', params: { threadId } });
      await waitForCondition(() =>
        messages
          .slice(countBeforeHang)
          .some(
            (m) =>
              m['method'] === 'turn/completed' &&
              ((m['params'] as Record<string, unknown>)?.['turn'] as Record<string, unknown>)?.[
                'status'
              ] === 'interrupted',
          ),
      );

      // resume-memory Turn 1 in app-server, then Turn 2 via exec resume --json sharing CODEX_HOME!
      const countBeforeMem = messages.length;
      send({
        id: 7,
        method: 'turn/start',
        params: { threadId, input: '[scenario:resume-memory] Remember token is CODEX-777' },
      });
      await waitForCondition(() =>
        messages.slice(countBeforeMem).some((m) => m['method'] === 'turn/completed'),
      );

      child.stdin.end();
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
      assert.equal(stderrBuf.length, 0);

      // 2. exec resume --json recalls CODEX-777 from isolated CODEX_HOME
      const execResume = await runDirectCli(
        FAKE_CODEX,
        ['exec', 'resume', threadId, '--json', '[scenario:resume-memory] recall token'],
        { cwd: repoDir, env: { ...process.env, CODEX_HOME: codexHome } },
      );
      assert.equal(execResume.code, 0);
      assert.equal(execResume.stderr.length, 0);
      assert.ok(execResume.stdout.includes('CODEX-777'));

      // 3. Blocked quota on FAKE_CLI_SCENARIO=rate-limit
      const rlApp = await runDirectCli(FAKE_CODEX, ['app-server'], {
        cwd: repoDir,
        env: { ...process.env, CODEX_HOME: codexHome, FAKE_CLI_SCENARIO: 'rate-limit' },
        stdin: `${JSON.stringify({ id: 1, method: 'account/rateLimits/read', params: {} })}\n`,
      });
      assert.equal(rlApp.code, 0);
      const rlQuota = JSON.parse(rlApp.stdout.trim()) as {
        result: { ordinaryUsageAllowed: boolean; rateLimits: { primary: { usedPercent: number } } };
      };
      assert.equal(rlQuota.result.ordinaryUsageAllowed, false);
      assert.equal(rlQuota.result.rateLimits.primary.usedPercent, 100);

      // 4. exec --json exit0-error
      const execExit0 = await runDirectCli(
        FAKE_CODEX,
        ['exec', '--json', '[scenario:exit0-error]'],
        { cwd: repoDir, env: { ...process.env, CODEX_HOME: codexHome } },
      );
      assert.equal(execExit0.code, 0);
      assert.equal(execExit0.stderr.length, 0);
      assert.ok(execExit0.stdout.includes('"type":"turn.failed"'));

      assert.equal(await checkGitClean(repoDir), true);
    } finally {
      removeDirWithRetry(tmpBase);
    }
  });

  it('executes live fake-opencode serve (Basic Auth, SSE /event, permission-hang resolve, /abort, resume-memory) and run --format json (opencode-no-step-finish)', async () => {
    const tmpBase = makeTempDir('ad-m4-opencode-');
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);
      const configDir = path.join(tmpBase, 'opencode-config');
      fs.mkdirSync(configDir, { recursive: true });
      const serverPassword = 'secret-opencode-pass';
      const validAuth = `Basic ${Buffer.from(`opencode:${serverPassword}`).toString('base64')}`;

      const srv = spawnFakeCli(FAKE_OPENCODE, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
        cwd: repoDir,
        env: {
          ...process.env,
          OPENCODE_CONFIG_DIR: configDir,
          OPENCODE_SERVER_PASSWORD: serverPassword,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let srvStdout = '';
      let srvStderr = '';
      srv.stdout.on('data', (c) => {
        srvStdout += c.toString('utf8');
      });
      srv.stderr.on('data', (c) => {
        srvStderr += c.toString('utf8');
      });

      try {
        await waitForCondition(() => /http:\/\/127\.0\.0\.1:\d+/.test(srvStdout));
        const baseUrl = /http:\/\/127\.0\.0\.1:\d+/.exec(srvStdout)![0];

        // Basic Auth enforcement (401 without/wrong password, 200 with valid Basic Auth)
        assert.equal((await fetch(`${baseUrl}/global/health`)).status, 401);
        assert.equal(
          (
            await fetch(`${baseUrl}/global/health`, {
              headers: {
                Authorization: `Basic ${Buffer.from('opencode:wrong').toString('base64')}`,
              },
            })
          ).status,
          401,
        );
        const healthRes = await fetch(`${baseUrl}/global/health`, {
          headers: { Authorization: validAuth },
        });
        assert.equal(healthRes.status, 200);

        // Open SSE /event stream
        const sseAbort = new AbortController();
        const sseEvents: Array<Record<string, unknown>> = [];
        const sseRes = await fetch(`${baseUrl}/event`, {
          headers: { Authorization: validAuth },
          signal: sseAbort.signal,
        });
        assert.equal(sseRes.status, 200);
        const sseReader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let sseBuf = '';
        const pumpSse = (async () => {
          try {
            for (;;) {
              const { value, done } = await sseReader.read();
              if (done) break;
              sseBuf += decoder.decode(value, { stream: true });
              const blocks = sseBuf.split('\n\n');
              sseBuf = blocks.pop() ?? '';
              for (const block of blocks) {
                for (const line of block.split('\n')) {
                  if (line.startsWith('data:')) {
                    sseEvents.push(JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
                  }
                }
              }
            }
          } catch {
            // Expected on sseAbort.abort().
          }
        })();

        await waitForCondition(() => sseEvents.some((e) => e['type'] === 'server.connected'));

        // Create session
        const sessRes = await fetch(`${baseUrl}/session`, {
          method: 'POST',
          headers: { Authorization: validAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'M4 Test Session' }),
        });
        const sess = (await sessRes.json()) as { id: string };
        assert.ok(sess.id.startsWith('ses_'));

        // permission-hang over prompt_async -> SSE permission.asked -> POST /permission/:id/reply
        const permStart = await fetch(`${baseUrl}/session/${sess.id}/prompt_async`, {
          method: 'POST',
          headers: { Authorization: validAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parts: [{ type: 'text', text: '[scenario:permission-hang] push' }],
          }),
        });
        assert.equal(permStart.status, 204);

        await waitForCondition(() => sseEvents.some((e) => e['type'] === 'permission.asked'));
        const asked = sseEvents.find((e) => e['type'] === 'permission.asked')!['properties'] as {
          id: string;
        };
        const replyRes = await fetch(`${baseUrl}/permission/${asked.id}/reply`, {
          method: 'POST',
          headers: { Authorization: validAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reply: 'once' }),
        });
        assert.equal(replyRes.status, 200);
        // Repeat resolve returns 409
        const repeatReply = await fetch(`${baseUrl}/permission/${asked.id}/reply`, {
          method: 'POST',
          headers: { Authorization: validAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reply: 'reject' }),
        });
        assert.equal(repeatReply.status, 409);
        await waitForCondition(() => sseEvents.some((e) => e['type'] === 'session.idle'));

        // hang -> POST /session/:id/abort
        const evIdx = sseEvents.length;
        await fetch(`${baseUrl}/session/${sess.id}/prompt_async`, {
          method: 'POST',
          headers: { Authorization: validAuth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ parts: [{ type: 'text', text: '[scenario:hang] forever' }] }),
        });
        await waitForCondition(() =>
          sseEvents.slice(evIdx).some((e) => e['type'] === 'message.part.updated'),
        );
        const abortRes = await fetch(`${baseUrl}/session/${sess.id}/abort`, {
          method: 'POST',
          headers: { Authorization: validAuth },
        });
        assert.equal(abortRes.status, 200);
        await waitForCondition(() =>
          sseEvents.slice(evIdx).some((e) => e['type'] === 'session.error'),
        );

        // resume-memory across 2 turns via /message
        const mem1 = (await (
          await fetch(`${baseUrl}/session/${sess.id}/message`, {
            method: 'POST',
            headers: { Authorization: validAuth, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              parts: [
                { type: 'text', text: '[scenario:resume-memory] Remember secret is OPEN-42' },
              ],
            }),
          })
        ).json()) as { parts: Array<{ text?: string }> };
        assert.ok(mem1.parts.some((p) => p.text?.includes('OPEN-42')));

        const mem2 = (await (
          await fetch(`${baseUrl}/session/${sess.id}/message`, {
            method: 'POST',
            headers: { Authorization: validAuth, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              parts: [{ type: 'text', text: '[scenario:resume-memory] Recall secret' }],
            }),
          })
        ).json()) as { parts: Array<{ text?: string }> };
        assert.ok(mem2.parts.some((p) => p.text?.includes('OPEN-42')));

        sseAbort.abort();
        await pumpSse;
      } finally {
        srv.kill('SIGTERM');
        await new Promise<void>((resolve) => srv.once('close', () => resolve()));
      }
      assert.equal(srvStderr.length, 0);

      // opencode run --format json: opencode-no-step-finish exits 0 WITHOUT step_finish!
      const noStepFinish = await runDirectCli(
        FAKE_OPENCODE,
        ['run', '--format', 'json', '[scenario:opencode-no-step-finish] partial'],
        { cwd: repoDir, env: { ...process.env, OPENCODE_CONFIG_DIR: configDir } },
      );
      assert.equal(noStepFinish.code, 0);
      assert.equal(noStepFinish.stderr.length, 0);
      const runLines = noStepFinish.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type: string });
      assert.equal(
        runLines.some((e) => e.type === 'step_start'),
        true,
      );
      assert.equal(
        runLines.some((e) => e.type === 'text'),
        true,
      );
      assert.equal(
        runLines.some((e) => e.type === 'step_finish'),
        false,
      );

      assert.equal(await checkGitClean(repoDir), true);
    } finally {
      removeDirWithRetry(tmpBase);
    }
  });

  it('executes live fake-pi --mode json --session (resume-memory, --tools/--no-tools, exit0-error) and verifies orphan-grandchild & >64KiB malformed-jsonl with M2 ProcessSupervisor', async () => {
    const tmpBase = makeTempDir('ad-m4-pi-sup-');
    const stateDir = path.join(tmpBase, 'state');
    const { paths } = initializeStateRoot(stateDir);
    const store = new SqliteStore({ dbPath: paths.dbPath });
    const supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
    });

    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);
      const piSessionFile = path.join(tmpBase, 'pi-sandbox', 'session.jsonl');

      // 1. fake-pi resume-memory preserves session header id across Turn 1 and Turn 2
      const piT1 = await runDirectCli(
        FAKE_PI,
        [
          '--mode',
          'json',
          '--session',
          piSessionFile,
          '[scenario:resume-memory] Remember canary is PI-GOLD-8',
        ],
        { cwd: repoDir },
      );
      assert.equal(piT1.code, 0);
      assert.equal(piT1.stderr.length, 0);
      const t1Session = JSON.parse(piT1.stdout.trim().split('\n')[0]!) as { id: string };
      assert.ok(t1Session.id.startsWith('pi_sess_'));

      const piT2 = await runDirectCli(
        FAKE_PI,
        [
          '--mode',
          'json',
          '--session',
          piSessionFile,
          '[scenario:resume-memory] What was my canary?',
        ],
        { cwd: repoDir },
      );
      assert.equal(piT2.code, 0);
      const t2Session = JSON.parse(piT2.stdout.trim().split('\n')[0]!) as { id: string };
      assert.equal(t2Session.id, t1Session.id);
      assert.ok(piT2.stdout.includes('PI-GOLD-8'));

      // 2. fake-pi --no-tools suppresses all tool_execution_* events vs --tools read,grep,find,ls allows read
      const piNoTools = await runDirectCli(
        FAKE_PI,
        ['--mode', 'json', '--no-tools', '[scenario:happy-tools] inspect'],
        { cwd: repoDir },
      );
      assert.equal(piNoTools.code, 0);
      assert.equal(piNoTools.stdout.includes('tool_execution_start'), false);

      const piReadOnly = await runDirectCli(
        FAKE_PI,
        ['--mode', 'json', '--tools', 'read,grep,find,ls', '[scenario:happy-tools] inspect'],
        { cwd: repoDir },
      );
      assert.equal(piReadOnly.code, 0);
      assert.equal(piReadOnly.stdout.includes('tool_execution_start'), true);

      // 3. fake-pi exit0-error emits stopReason: "error" with exit code 0
      const piExit0 = await runDirectCli(
        FAKE_PI,
        ['--mode', 'json', '[scenario:exit0-error] fail'],
        { cwd: repoDir },
      );
      assert.equal(piExit0.code, 0);
      assert.equal(piExit0.stderr.length, 0);
      assert.ok(piExit0.stdout.includes('"stopReason":"error"'));

      // 4. Live orphan-grandchild under M2 ProcessSupervisor: grandchild is alive, ignores SIGTERM,
      //    and handle.stop() reaps 100% (both parent and grandchild -> ESRCH)!
      let observedOrphanPid: number | null = null;
      const orphanHandle = await supervisor.spawnManaged({
        runId: `run_orphan_${crypto.randomUUID()}`,
        command: FAKE_CLAUDE,
        args: [
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          '[scenario:orphan-grandchild] spawn worker',
        ],
        cwd: repoDir,
        env: {
          ...process.env,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'orphan-grandchild',
            delayMs: 15000,
            orphanTtlMs: 30000,
          }),
        },
        onStdoutLine: (frame) => {
          const match = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(frame.line);
          if (match?.[1]) {
            observedOrphanPid = Number(match[1]);
          }
        },
      });

      await waitForCondition(() => observedOrphanPid !== null);
      const orphanPid = observedOrphanPid!;
      assert.equal(isPidAlive(orphanPid), true, 'Orphan grandchild must be alive');
      if (isPosixPlatform()) {
        // Send direct SIGTERM to verify grandchild actually ignores SIGTERM!
        process.kill(orphanPid, 'SIGTERM');
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(isPidAlive(orphanPid), true, 'Orphan grandchild must ignore SIGTERM');
      }

      // ProcessSupervisor stop() escalates SIGTERM -> grace -> SIGKILL and reaps grandchild!
      await orphanHandle.stop(250);
      await orphanHandle.wait();
      await waitForCondition(() => !isPidAlive(orphanPid), 3000);
      assert.equal(
        isPidAlive(orphanPid),
        false,
        'ProcessSupervisor must reap orphan grandchild to ESRCH',
      );

      // 5. Live malformed-jsonl (> 64 KiB UTF-8 line) streamed through M2 ProcessSupervisor + ByteOffsetLineFramer
      const frames: StdoutLineFrame[] = [];
      const giantHandle = await supervisor.spawnManaged({
        runId: `run_giant_${crypto.randomUUID()}`,
        command: FAKE_CLAUDE,
        args: [
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          '[scenario:malformed-jsonl] giant',
        ],
        cwd: repoDir,
        env: process.env,
        onStdoutLine: (frame) => {
          frames.push(frame);
        },
      });
      const giantExit = await giantHandle.wait();
      assert.equal(giantExit.exitCode, 0);

      const giantFrame = frames.find((f) => f.byteLength > 65536);
      assert.ok(giantFrame !== undefined, 'Expected a valid JSONL frame strictly > 64 KiB');
      assert.ok(giantFrame.line.includes('中文🚀_GIANT_PAYLOAD_START_'));
      assert.ok(giantFrame.line.includes('_GIANT_PAYLOAD_END'));
      // Verify exact byte-offset RawLogPointer round-trip via M2 readRawLogPointerUtf8!
      const rawRoundTrip = readRawLogPointerUtf8({
        filePath: giantFrame.filePath,
        byteOffset: giantFrame.byteOffset,
        byteLength: giantFrame.byteLength,
      });
      assert.equal(rawRoundTrip, giantFrame.line);

      // Verify malformed lines were framed without crashing & final result line still arrived cleanly!
      assert.equal(
        frames.some((f) => f.line === 'not-valid-json stray diagnostic banner'),
        true,
      );
      assert.equal(
        frames.some(
          (f) => f.line.includes('"type":"result"') && f.line.includes('"is_error":false'),
        ),
        true,
      );

      assert.equal(await checkGitClean(repoDir), true);
    } finally {
      await supervisor.shutdownAll();
      store.close();
      removeDirWithRetry(tmpBase);
    }
  });

  it('executes the complete 4 CLIs × 11 scenarios live matrix with zero stderr on normal scenarios and zero repo pollution', async () => {
    const tmpBase = makeTempDir('ad-m4-matrix-');
    const spawnedOrphans: number[] = [];
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);
      const envBase: NodeJS.ProcessEnv = {
        ...process.env,
        CODEX_HOME: path.join(tmpBase, 'codex-home'),
        OPENCODE_CONFIG_DIR: path.join(tmpBase, 'opencode-config'),
        PI_CODING_AGENT_DIR: path.join(tmpBase, 'pi-agent'),
        FAKE_CLI_STATE_DIR: path.join(tmpBase, 'fake-state'),
      };

      const scenarios = [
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
      ] as const;

      const adapters: ReadonlyArray<{
        readonly name: string;
        readonly bin: string;
        readonly buildArgs: (prompt: string) => readonly string[];
      }> = [
        {
          name: 'claude-code',
          bin: FAKE_CLAUDE,
          buildArgs: (p) => ['-p', '--output-format', 'stream-json', '--verbose', p],
        },
        {
          name: 'codex',
          bin: FAKE_CODEX,
          buildArgs: (p) => ['exec', '--json', p],
        },
        {
          name: 'opencode',
          bin: FAKE_OPENCODE,
          buildArgs: (p) => ['run', '--format', 'json', p],
        },
        {
          name: 'pi',
          bin: FAKE_PI,
          buildArgs: (p) => [
            '--mode',
            'json',
            '--session',
            path.join(tmpBase, 'pi-matrix.jsonl'),
            p,
          ],
        },
      ];

      for (const adapter of adapters) {
        for (const scenario of scenarios) {
          const prompt = `[scenario:${scenario}] matrix check (${adapter.name})`;
          const args = adapter.buildArgs(prompt);
          const blocksUntilKilled =
            scenario === 'hang' || (scenario === 'permission-hang' && adapter.name !== 'pi');

          if (blocksUntilKilled) {
            const child = spawnFakeCli(adapter.bin, [...args], {
              cwd: repoDir,
              env: envBase,
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let out = '';
            let err = '';
            child.stdout.on('data', (c) => {
              out += c.toString('utf8');
            });
            child.stderr.on('data', (c) => {
              err += c.toString('utf8');
            });
            await waitForCondition(() => out.includes('\n'), 3000);
            child.kill('SIGTERM');
            const exitResult = await new Promise<{
              code: number | null;
              signal: NodeJS.Signals | null;
            }>((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
            assert.ok(
              exitResult.signal === 'SIGTERM' ||
                (exitResult.code !== null && exitResult.code !== 0),
              `${adapter.name}/${scenario} must not exit 0 on SIGTERM (got code=${exitResult.code}, signal=${exitResult.signal})`,
            );
            assert.equal(err.length, 0, `${adapter.name}/${scenario} must emit 0 stderr bytes`);
            continue;
          }

          const res = await runDirectCli(adapter.bin, args, { cwd: repoDir, env: envBase });

          if (scenario === 'orphan-grandchild') {
            const m = /ORPHAN_GRANDCHILD_PID=(\d+)/.exec(res.stdout);
            assert.ok(m?.[1], `${adapter.name}/orphan-grandchild must emit ORPHAN_GRANDCHILD_PID`);
            const orphanPid = Number(m[1]);
            spawnedOrphans.push(orphanPid);
            try {
              process.kill(orphanPid, 'SIGKILL');
            } catch {
              // Already exited.
            }
          }

          if (scenario === 'crash' || scenario === 'rate-limit') {
            assert.notEqual(res.code, 0, `${adapter.name}/${scenario} must exit non-zero`);
            assert.ok(res.stderr.length > 0, `${adapter.name}/${scenario} must write stderr`);
          } else {
            assert.equal(res.code, 0, `${adapter.name}/${scenario} must exit 0`);
            assert.equal(
              res.stderr.length,
              0,
              `${adapter.name}/${scenario} must emit 0 stderr bytes`,
            );
            assert.ok(res.stdout.length > 0, `${adapter.name}/${scenario} must write stdout`);
          }

          if (scenario === 'malformed-jsonl') {
            assert.ok(
              Buffer.byteLength(res.stdout, 'utf8') > 65536,
              `${adapter.name}/malformed-jsonl must emit >64 KiB payload`,
            );
            assert.ok(res.stdout.includes('中文🚀_GIANT_PAYLOAD_START_'));
          }
        }
      }

      assert.equal(await checkGitClean(repoDir), true);
    } finally {
      await killAndWaitOrphans(spawnedOrphans);
      removeDirWithRetry(tmpBase);
    }
  });

  it('Iteration 2 regressions: hardens fake-opencode serve, auto-recalls resume-memory without marker across all 4 CLIs, fixes orphan-grandchild delayMs order, exec resume parsing, --flag=value, SIGTERM exit, empty fake-pi session, split UTF-8 SSE, permission-hang interrupt result, codex stdin-EOF & per-thread interrupt, and scenario edge formats', async () => {
    const tmpBase = makeTempDir('ad-m4-r2-f15-');
    const spawnedOrphans: number[] = [];
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);

      // 1. [R1-F2 / C2-D1 / C2-D7 / R2-Adv1] fake-opencode serve hardening: malformed URI 400, >2MiB 413,
      //    plural /permissions routes, V1 cross-session 404, persisted GET /session/:id across restarts
      const opencodeCfgDir = path.join(tmpBase, 'oc-cfg');
      fs.mkdirSync(opencodeCfgDir, { recursive: true });

      const startFakeOpenCode = async () => {
        const proc = spawnFakeCli(FAKE_OPENCODE, ['serve', '--hostname=127.0.0.1', '--port=0'], {
          cwd: repoDir,
          env: { ...process.env, OPENCODE_CONFIG_DIR: opencodeCfgDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        proc.stdout.on('data', (c) => {
          out += c.toString('utf8');
        });
        proc.stderr.on('data', (c) => {
          err += c.toString('utf8');
        });
        await waitForCondition(() => /http:\/\/127\.0\.0\.1:\d+/.test(out), 3000);
        const baseUrl = /http:\/\/127\.0\.0\.1:\d+/.exec(out)![0];
        return { proc, baseUrl, getStderr: () => err };
      };

      const srv1 = await startFakeOpenCode();
      let persistedSessionId = '';
      try {
        // Malformed percent-encoding -> 400 JSON without crashing server!
        const badUriRes = await fetch(`${srv1.baseUrl}/session/%E0%A4%A`);
        assert.equal(badUriRes.status, 400);
        const badUriRes2 = await fetch(`${srv1.baseUrl}/session/%ZZ`);
        assert.equal(badUriRes2.status, 400);

        // > 2 MiB body -> 413 Payload Too Large without crashing server!
        const hugeBody = JSON.stringify({ title: 'x'.repeat(2 * 1024 * 1024 + 4096) });
        const bigRes = await fetch(`${srv1.baseUrl}/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: hugeBody,
        });
        assert.equal(bigRes.status, 413);

        // Server MUST still be alive & healthy after both hostile requests!
        assert.equal((await fetch(`${srv1.baseUrl}/global/health`)).status, 200);

        // Create session, run permission-hang -> test plural GET /permissions, V1 wrong-session 404, and plural POST /permissions/:id/reply!
        const sRes = await fetch(`${srv1.baseUrl}/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Persist Test' }),
        });
        const createdSess = (await sRes.json()) as { id: string };
        persistedSessionId = createdSess.id;

        await fetch(`${srv1.baseUrl}/session/${persistedSessionId}/prompt_async`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parts: [{ type: 'text', text: '[scenario:permission-hang] test plural and v1' }],
          }),
        });

        let pendingList: Array<{ id: string; sessionID: string }> = [];
        {
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const pRes = await fetch(`${srv1.baseUrl}/permissions`);
            assert.equal(pRes.status, 200);
            pendingList = (await pRes.json()) as Array<{ id: string; sessionID: string }>;
            if (pendingList.length > 0) break;
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        assert.ok(
          pendingList.length > 0,
          'Expected pending permission via plural GET /permissions',
        );
        const permId = pendingList[0]!.id;

        // V1 wrong sessionId -> MUST return 404 and leave permission pending!
        const wrongSessRes = await fetch(
          `${srv1.baseUrl}/session/completely_wrong_session/permissions/${permId}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ response: 'once' }),
          },
        );
        assert.equal(wrongSessRes.status, 404);

        // Resolve via plural POST /permissions/:id/reply -> 200!
        const pluralReply = await fetch(`${srv1.baseUrl}/permissions/${permId}/reply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reply: 'once' }),
        });
        assert.equal(pluralReply.status, 200);

        // [R2-B1] opencode serve resume-memory Turn 1 -> Turn 2 WITHOUT repeating marker!
        const ocMem1 = (await (
          await fetch(`${srv1.baseUrl}/session/${persistedSessionId}/message`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              parts: [
                { type: 'text', text: '[scenario:resume-memory] Remember secret is OC-AUTO-77' },
              ],
            }),
          })
        ).json()) as { parts: Array<{ text?: string }> };
        assert.ok(ocMem1.parts.some((p) => p.text?.includes('OC-AUTO-77')));

        const ocMem2 = (await (
          await fetch(`${srv1.baseUrl}/session/${persistedSessionId}/message`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ parts: [{ type: 'text', text: 'What was my secret?' }] }),
          })
        ).json()) as { parts: Array<{ text?: string }> };
        assert.ok(ocMem2.parts.some((p) => p.text?.includes('OC-AUTO-77')));
      } finally {
        srv1.proc.kill('SIGTERM');
        const sigExit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => srv1.proc.once('close', (code, signal) => resolve({ code, signal })),
        );
        assert.ok(sigExit.signal === 'SIGTERM' || (sigExit.code !== null && sigExit.code !== 0));
        assert.equal(srv1.getStderr().length, 0);
      }

      // [C2-D2] opencode serve orphan-grandchild emits ORPHAN_GRANDCHILD_PID on SSE BEFORE 15000ms delayMs!
      const srvOrphan = spawnFakeCli(FAKE_OPENCODE, ['serve', '--hostname=127.0.0.1', '--port=0'], {
        cwd: repoDir,
        env: {
          ...process.env,
          OPENCODE_CONFIG_DIR: opencodeCfgDir,
          FAKE_CLI_SCENARIO: JSON.stringify({
            scenario: 'orphan-grandchild',
            delayMs: 15000,
            orphanTtlMs: 30000,
          }),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let srvOrphanOut = '';
      let srvOrphanErr = '';
      srvOrphan.stdout.on('data', (c) => {
        srvOrphanOut += c.toString('utf8');
      });
      srvOrphan.stderr.on('data', (c) => {
        srvOrphanErr += c.toString('utf8');
      });
      try {
        await waitForCondition(() => /http:\/\/127\.0\.0\.1:\d+/.test(srvOrphanOut), 3000);
        const orphanBaseUrl = /http:\/\/127\.0\.0\.1:\d+/.exec(srvOrphanOut)![0];
        const sseAbort = new AbortController();
        let sseText = '';
        const sseResp = await fetch(`${orphanBaseUrl}/event`, { signal: sseAbort.signal });
        const reader = sseResp.body!.getReader();
        const dec = new TextDecoder();
        const pump = (async () => {
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              sseText += dec.decode(value, { stream: true });
            }
          } catch {
            // Expected on abort.
          }
        })();
        await waitForCondition(() => sseText.includes('server.connected'));
        const sOrph = (await (
          await fetch(`${orphanBaseUrl}/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          })
        ).json()) as { id: string };
        await fetch(`${orphanBaseUrl}/session/${sOrph.id}/prompt_async`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parts: [{ type: 'text', text: '[scenario:orphan-grandchild] spawn serve' }],
          }),
        });
        await waitForCondition(() => /ORPHAN_GRANDCHILD_PID=\d+/.test(sseText), 3500);
        const pid = Number(/ORPHAN_GRANDCHILD_PID=(\d+)/.exec(sseText)![1]);
        spawnedOrphans.push(pid);
        assert.equal(isPidAlive(pid), true);
        sseAbort.abort();
        await pump;
      } finally {
        srvOrphan.kill('SIGTERM');
        await new Promise<void>((resolve) => srvOrphan.once('close', () => resolve()));
        assert.equal(srvOrphanErr.length, 0);
      }

      // Restart fake-opencode serve sharing OPENCODE_CONFIG_DIR -> GET /session/:id loads persisted session!
      const srv2 = await startFakeOpenCode();
      try {
        const persistedGet = await fetch(`${srv2.baseUrl}/session/${persistedSessionId}`);
        assert.equal(persistedGet.status, 200);
        const persistedJson = (await persistedGet.json()) as { id: string };
        assert.equal(persistedJson.id, persistedSessionId);
      } finally {
        srv2.proc.kill('SIGTERM');
        await new Promise<void>((resolve) => srv2.proc.once('close', () => resolve()));
        assert.equal(srv2.getStderr().length, 0);
      }

      // 2. [R2-B1] Auto resume-memory recall WITHOUT repeating marker across fake-claude, fake-codex, fake-opencode run, and fake-pi!
      const claudeStateDir = path.join(tmpBase, 'claude-state');
      const claudeIgnoreCfg = path.join(tmpBase, 'claude-ignored-cfg');
      const claudeT1 = await runDirectCli(
        FAKE_CLAUDE,
        [
          '-p',
          '--output-format=stream-json',
          '--verbose',
          '[scenario:resume-memory] Remember secret is CLAUDE-AUTO-1',
        ],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            FAKE_CLI_STATE_DIR: claudeStateDir,
            CLAUDE_CONFIG_DIR: claudeIgnoreCfg,
          },
        },
      );
      assert.equal(claudeT1.code, 0);
      assert.equal(claudeT1.stderr.length, 0);
      // [R1-Adv4] FAKE_CLI_STATE_DIR took precedence over CLAUDE_CONFIG_DIR!
      assert.equal(fs.existsSync(path.join(claudeStateDir, 'fake-claude-sessions')), true);
      assert.equal(fs.existsSync(path.join(claudeIgnoreCfg, 'fake-claude-sessions')), false);
      const claudeSessId = (
        JSON.parse(claudeT1.stdout.trim().split('\n')[0]!) as { session_id: string }
      ).session_id;

      const claudeT2 = await runDirectCli(
        FAKE_CLAUDE,
        [
          '-p',
          '--output-format=stream-json',
          '--verbose',
          `--resume=${claudeSessId}`,
          'What was my secret?',
        ],
        { cwd: repoDir, env: { ...process.env, FAKE_CLI_STATE_DIR: claudeStateDir } },
      );
      assert.equal(claudeT2.code, 0);
      assert.ok(claudeT2.stdout.includes('CLAUDE-AUTO-1'));

      // [R2-B1 / R2-B2 / C2-D6a] fake-codex exec resume --json <id> <prompt> AND exec --json resume -- <id> <prompt>
      const codexHome = path.join(tmpBase, 'codex-r2');
      const codexT1 = await runDirectCli(
        FAKE_CODEX,
        ['exec', '--json', '[scenario:resume-memory] Remember secret is CODEX-AUTO-2'],
        { cwd: repoDir, env: { ...process.env, CODEX_HOME: codexHome } },
      );
      assert.equal(codexT1.code, 0);
      const codexThrId = (
        JSON.parse(codexT1.stdout.trim().split('\n')[0]!) as { thread_id: string }
      ).thread_id;

      // Interleaved --json between resume and <threadId>, WITHOUT repeating [scenario:resume-memory]!
      const codexT2 = await runDirectCli(
        FAKE_CODEX,
        ['exec', 'resume', '--json', codexThrId, 'What was my secret?'],
        { cwd: repoDir, env: { ...process.env, CODEX_HOME: codexHome } },
      );
      assert.equal(codexT2.code, 0);
      const codexT2Header = JSON.parse(codexT2.stdout.trim().split('\n')[0]!) as {
        thread_id: string;
      };
      assert.equal(codexT2Header.thread_id, codexThrId);
      assert.ok(codexT2.stdout.includes('CODEX-AUTO-2'));

      // app-server thread/resume recalls CODEX-AUTO-2 without repeating marker!
      const codexAppMem = await runDirectCli(FAKE_CODEX, ['app-server'], {
        cwd: repoDir,
        env: { ...process.env, CODEX_HOME: codexHome },
        stdin:
          [
            JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: codexThrId } }),
            JSON.stringify({
              id: 2,
              method: 'turn/start',
              params: { threadId: codexThrId, input: 'What was my secret?' },
            }),
          ].join('\n') + '\n',
      });
      assert.equal(codexAppMem.code, 0);
      assert.equal(codexAppMem.stderr.length, 0);
      assert.ok(codexAppMem.stdout.includes('CODEX-AUTO-2'));

      // Double-dash before threadId (`exec --json resume -- <id> <prompt>`)
      const codexDoubleDash = await runDirectCli(
        FAKE_CODEX,
        ['exec', '--json', 'resume', '--', 'codex_thr_explicit_9', 'hello world'],
        { cwd: repoDir, env: { ...process.env, CODEX_HOME: codexHome } },
      );
      assert.equal(codexDoubleDash.code, 0);
      const ddHeader = JSON.parse(codexDoubleDash.stdout.trim().split('\n')[0]!) as {
        thread_id: string;
      };
      assert.equal(ddHeader.thread_id, 'codex_thr_explicit_9');

      // fake-opencode run --session auto-recall without repeating marker + --format=json
      const ocRunT1 = await runDirectCli(
        FAKE_OPENCODE,
        ['run', '--format=json', '[scenario:resume-memory] Remember secret is OC-RUN-3'],
        { cwd: repoDir, env: { ...process.env, OPENCODE_CONFIG_DIR: opencodeCfgDir } },
      );
      assert.equal(ocRunT1.code, 0);
      const ocRunSessId = (
        JSON.parse(ocRunT1.stdout.trim().split('\n')[0]!) as { sessionID: string }
      ).sessionID;
      const ocRunT2 = await runDirectCli(
        FAKE_OPENCODE,
        ['run', '--format=json', `--session=${ocRunSessId}`, 'What was my secret?'],
        { cwd: repoDir, env: { ...process.env, OPENCODE_CONFIG_DIR: opencodeCfgDir } },
      );
      assert.equal(ocRunT2.code, 0);
      assert.ok(ocRunT2.stdout.includes('OC-RUN-3'));

      // [C2-D3 / R2-B1 / R1-F4] fake-pi pre-created empty 0-byte --session + --mode=json + --tools=... + auto resume-memory
      const emptyPiSession = path.join(tmpBase, 'empty-pi-session.jsonl');
      fs.writeFileSync(emptyPiSession, '', { mode: 0o600 });
      const piT1 = await runDirectCli(
        FAKE_PI,
        [
          `--mode=json`,
          `--session=${emptyPiSession}`,
          '--tools=read,grep',
          '[scenario:resume-memory] Remember secret is PI-AUTO-4',
        ],
        { cwd: repoDir },
      );
      assert.equal(piT1.code, 0);
      const piT1Id = (JSON.parse(piT1.stdout.trim().split('\n')[0]!) as { id: string }).id;
      const piT2 = await runDirectCli(
        FAKE_PI,
        [`--mode=json`, `--session=${emptyPiSession}`, 'What was my secret?'],
        { cwd: repoDir },
      );
      assert.equal(piT2.code, 0);
      const piT2Id = (JSON.parse(piT2.stdout.trim().split('\n')[0]!) as { id: string }).id;
      assert.equal(
        piT2Id,
        piT1Id,
        'Empty pre-created session.jsonl must persist header and preserve session id',
      );
      assert.ok(piT2.stdout.includes('PI-AUTO-4'));

      // Verify happy-chat -> natural follow-up does NOT spuriously switch to resume-memory
      const piHappySess = path.join(tmpBase, 'happy-pi-session.jsonl');
      const piH1 = await runDirectCli(
        FAKE_PI,
        ['--mode=json', `--session=${piHappySess}`, 'First chat'],
        { cwd: repoDir },
      );
      assert.equal(piH1.code, 0);
      const piH2 = await runDirectCli(
        FAKE_PI,
        ['--mode=json', `--session=${piHappySess}`, 'Second chat'],
        { cwd: repoDir },
      );
      assert.equal(piH2.code, 0);
      assert.ok(piH2.stdout.includes('Hello from fake-pi! Echo: Second chat'));

      // 3. [C2-D2] fake-opencode run & fake-pi emit ORPHAN_GRANDCHILD_PID BEFORE 15000ms delayMs!
      for (const target of [
        {
          name: 'fake-opencode-run',
          bin: FAKE_OPENCODE,
          args: ['run', '--format', 'json', '[scenario:orphan-grandchild] spawn'],
        },
        {
          name: 'fake-pi',
          bin: FAKE_PI,
          args: ['--mode', 'json', '[scenario:orphan-grandchild] spawn'],
        },
      ]) {
        const proc = spawnFakeCli(target.bin, target.args, {
          cwd: repoDir,
          env: {
            ...process.env,
            FAKE_CLI_SCENARIO: JSON.stringify({
              scenario: 'orphan-grandchild',
              delayMs: 15000,
              orphanTtlMs: 30000,
            }),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        proc.stdout.on('data', (c) => {
          out += c.toString('utf8');
        });
        proc.stderr.on('data', (c) => {
          err += c.toString('utf8');
        });
        try {
          await waitForCondition(() => /ORPHAN_GRANDCHILD_PID=\d+/.test(out), 3500);
          const pid = Number(/ORPHAN_GRANDCHILD_PID=(\d+)/.exec(out)![1]);
          spawnedOrphans.push(pid);
          assert.equal(
            isPidAlive(pid),
            true,
            `${target.name} grandchild must be alive before delayMs`,
          );
        } finally {
          proc.kill('SIGTERM');
          await new Promise<void>((resolve) => proc.once('close', () => resolve()));
          assert.equal(err.length, 0);
        }
      }

      // 4. [C2-D4] mcp-http-client.mjs decodes split multi-byte UTF-8 (4-byte emoji 🚀 split 2+2 across TCP writes) cleanly!
      const sseMockServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.once('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: number;
            method?: string;
          };
          if (parsed.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          if (parsed.method === 'initialize') {
            const initBody = JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'sse-mock', version: '1.0' },
              },
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(initBody);
            return;
          }
          // tools/call -> respond via text/event-stream splitting 4-byte 🚀 (F0 9F 9A 80) across two TCP chunks!
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          const approvePayload = {
            behavior: 'allow',
            decision: 'allow_once',
            updatedInput: { command: 'echo ok', sseTag: '中文🚀_SSE_OK' },
          };
          const rpcLine = `data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(approvePayload) }],
              structuredContent: approvePayload,
            },
          })}\n\n`;
          const fullBuf = Buffer.from(rpcLine, 'utf8');
          const rocketBytes = Buffer.from('🚀', 'utf8');
          const splitAt = fullBuf.indexOf(rocketBytes) + 2;
          assert.ok(splitAt > 2);
          res.write(fullBuf.subarray(0, splitAt));
          setTimeout(() => {
            res.write(fullBuf.subarray(splitAt));
            res.end();
          }, 25);
        });
      });
      await new Promise<void>((resolve) => sseMockServer.listen(0, '127.0.0.1', () => resolve()));
      try {
        const ssePort = (sseMockServer.address() as AddressInfo).port;
        const sseMcpCfg = path.join(tmpBase, 'sse-mcp.json');
        fs.writeFileSync(
          sseMcpCfg,
          JSON.stringify({
            mcpServers: {
              'agent-delegate': { type: 'http', url: `http://127.0.0.1:${ssePort}/mcp` },
            },
          }),
        );
        const sseClaudeRes = await runDirectCli(
          FAKE_CLAUDE,
          [
            '-p',
            '--output-format=stream-json',
            '--verbose',
            `--mcp-config=${sseMcpCfg}`,
            '--permission-prompt-tool=mcp__agent-delegate__approve_tool',
            '[scenario:permission-hang] split utf8 test',
          ],
          { cwd: repoDir },
        );
        assert.equal(sseClaudeRes.code, 0);
        assert.equal(sseClaudeRes.stderr.length, 0);
        assert.ok(sseClaudeRes.stdout.includes('中文🚀_SSE_OK'));
        assert.equal(sseClaudeRes.stdout.includes('\uFFFD'), false);
      } finally {
        await new Promise<void>((resolve) => sseMockServer.close(() => resolve()));
      }

      // 5. [C2-D5] fake-claude control_request: interrupt during permission-hang emits terminal result frame!
      const claudeInt = spawnFakeCli(
        FAKE_CLAUDE,
        ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        { cwd: repoDir, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const intFrames: Array<Record<string, unknown>> = [];
      let intBuf = '';
      let intStderr = '';
      claudeInt.stdout.on('data', (c) => {
        intBuf += c.toString('utf8');
        let idx: number;
        while ((idx = intBuf.indexOf('\n')) !== -1) {
          const line = intBuf.slice(0, idx).trim();
          intBuf = intBuf.slice(idx + 1);
          if (line.length > 0) intFrames.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      claudeInt.stderr.on('data', (c) => {
        intStderr += c.toString('utf8');
      });
      claudeInt.stdin.write(
        `${JSON.stringify({ type: 'user', message: { role: 'user', content: '[scenario:permission-hang] hang' } })}\n`,
      );
      await waitForCondition(() => intFrames.some((f) => f['type'] === 'assistant'));
      claudeInt.stdin.write(
        `${JSON.stringify({ type: 'control_request', request: { subtype: 'interrupt' } })}\n`,
      );
      await waitForCondition(() =>
        intFrames.some((f) => f['type'] === 'result' && f['is_error'] === true),
      );
      claudeInt.stdin.end();
      const intExit = await new Promise<number | null>((resolve) =>
        claudeInt.once('close', (code) => resolve(code)),
      );
      assert.equal(intExit, 0);
      assert.equal(intStderr.length, 0);

      // 6. [C2-D6b / R1-Adv3] fake-codex app-server stdin EOF during hang exits promptly AND per-thread turn/interrupt targets specific thread!
      const codexEof = spawnFakeCli(FAKE_CODEX, ['app-server'], {
        cwd: repoDir,
        env: { ...process.env, CODEX_HOME: codexHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let eofOut = '';
      let eofErr = '';
      codexEof.stdout.on('data', (c) => {
        eofOut += c.toString('utf8');
      });
      codexEof.stderr.on('data', (c) => {
        eofErr += c.toString('utf8');
      });
      codexEof.stdin.write(`${JSON.stringify({ id: 1, method: 'thread/start', params: {} })}\n`);
      await waitForCondition(() => eofOut.includes('"id":1'));
      const eofThr = (JSON.parse(eofOut.trim().split('\n')[0]!) as { result: { threadId: string } })
        .result.threadId;
      codexEof.stdin.write(
        `${JSON.stringify({ id: 2, method: 'turn/start', params: { threadId: eofThr, input: '[scenario:hang] hang' } })}\n`,
      );
      await waitForCondition(() => eofOut.includes('Waiting indefinitely'));
      // Close stdin WITHOUT turn/interrupt -> must exit promptly (not hang)!
      codexEof.stdin.end();
      let eofClosed = false;
      codexEof.once('close', () => {
        eofClosed = true;
      });
      await waitForCondition(() => eofClosed, 2000);
      assert.equal(eofErr.length, 0);

      // Per-thread turn/interrupt targeting
      const codexMulti = spawnFakeCli(FAKE_CODEX, ['app-server'], {
        cwd: repoDir,
        env: { ...process.env, CODEX_HOME: codexHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const multiMsgs: Array<Record<string, unknown>> = [];
      let multiBuf = '';
      codexMulti.stdout.on('data', (c) => {
        multiBuf += c.toString('utf8');
        let idx: number;
        while ((idx = multiBuf.indexOf('\n')) !== -1) {
          const line = multiBuf.slice(0, idx).trim();
          multiBuf = multiBuf.slice(idx + 1);
          if (line.length > 0) multiMsgs.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      const sendMulti = (obj: Record<string, unknown>) =>
        codexMulti.stdin.write(`${JSON.stringify(obj)}\n`);
      sendMulti({ id: 1, method: 'thread/start', params: {} });
      sendMulti({ id: 2, method: 'thread/start', params: {} });
      await waitForCondition(() => multiMsgs.some((m) => m['id'] === 2));
      const thrA = (multiMsgs.find((m) => m['id'] === 1)!['result'] as { threadId: string })
        .threadId;
      const thrB = (multiMsgs.find((m) => m['id'] === 2)!['result'] as { threadId: string })
        .threadId;
      sendMulti({
        id: 3,
        method: 'turn/start',
        params: { threadId: thrA, input: '[scenario:hang] A' },
      });
      sendMulti({
        id: 4,
        method: 'turn/start',
        params: { threadId: thrB, input: '[scenario:hang] B' },
      });
      await waitForCondition(
        () => multiMsgs.filter((m) => m['method'] === 'item/agentMessage/delta').length >= 2,
      );
      sendMulti({ id: 5, method: 'turn/interrupt', params: { threadId: thrA } });
      await waitForCondition(() =>
        multiMsgs.some(
          (m) =>
            m['method'] === 'turn/completed' &&
            (m['params'] as Record<string, unknown>)?.['threadId'] === thrA,
        ),
      );
      // thrB must NOT have been interrupted yet!
      assert.equal(
        multiMsgs.some(
          (m) =>
            m['method'] === 'turn/completed' &&
            (m['params'] as Record<string, unknown>)?.['threadId'] === thrB,
        ),
        false,
      );
      codexMulti.stdin.end();
      await new Promise<void>((resolve) => codexMulti.once('close', () => resolve()));

      // 7. [C2-Adv] scenario-controller edge formats: missing FAKE_CLI_SCENARIO_FILE falls through to FAKE_CLI_SCENARIO,
      //    top-level JSON array, string elements in turns, and JSON-quoted preset strings!
      const fallThroughRes = await runDirectCli(FAKE_PI, ['--mode=json', 'test fallthrough'], {
        cwd: repoDir,
        env: {
          ...process.env,
          FAKE_CLI_SCENARIO_FILE: path.join(tmpBase, 'does-not-exist.json'),
          FAKE_CLI_SCENARIO: '"happy-tools"',
        },
      });
      assert.equal(fallThroughRes.code, 0);
      assert.equal(fallThroughRes.stderr.length, 0);
      assert.ok(fallThroughRes.stdout.includes('tool_execution_start'));

      const arrayScenarioRes = await runDirectCli(FAKE_PI, ['--mode=json', 'test array'], {
        cwd: repoDir,
        env: {
          ...process.env,
          FAKE_CLI_SCENARIO: JSON.stringify([{ scenario: 'happy-tools' }]),
        },
      });
      assert.equal(arrayScenarioRes.code, 0);
      assert.ok(arrayScenarioRes.stdout.includes('tool_execution_start'));

      const stringTurnsRes = await runDirectCli(FAKE_PI, ['--mode=json', 'test string turns'], {
        cwd: repoDir,
        env: {
          ...process.env,
          FAKE_CLI_SCENARIO: JSON.stringify({ turns: ['happy-tools'] }),
        },
      });
      assert.equal(stringTurnsRes.code, 0);
      assert.ok(stringTurnsRes.stdout.includes('tool_execution_start'));

      assert.equal(await checkGitClean(repoDir), true);
    } finally {
      await killAndWaitOrphans(spawnedOrphans);
      removeDirWithRetry(tmpBase);
    }
  });

  it('Iteration 3 regressions: enforces per-CLI VALUE_FLAGS allowlist (--flag=val / -- / expectValueNext), zero-TOCTOU atomic fake-opencode permission reply/abort, V1 cross-session isolation, and non-plain-object JSON body normalization', async () => {
    const tmpBase = makeTempDir('ad-m4-r3-f15-');
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);

      // 1. Per-CLI VALUE_FLAGS allowlist + `--` + `expectValueNext` guarantees across all 4 CLIs
      const codexHome = path.join(tmpBase, 'codex-r3');
      const codexEqRes = await runDirectCli(
        FAKE_CODEX,
        [
          'exec',
          '--json',
          '--color=never',
          '--json=true',
          '--model=gpt-5',
          '--config=k=v',
          'resume',
          'codex_thr_99',
          'hello world',
        ],
        { cwd: repoDir, env: { ...process.env, CODEX_HOME: codexHome } },
      );
      assert.equal(codexEqRes.code, 0);
      assert.equal(codexEqRes.stderr.length, 0);
      const codexEqLines = codexEqRes.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(codexEqLines[0]?.['thread_id'], 'codex_thr_99');
      assert.ok(codexEqRes.stdout.includes('Hello from fake-codex! Echo: hello world'));

      const codexLitRes = await runDirectCli(
        FAKE_CODEX,
        ['exec', '--json', '-m', '--model=literal', 'resume', '--', '--model=afterdash', 'hi'],
        { cwd: repoDir, env: { ...process.env, CODEX_HOME: codexHome } },
      );
      assert.equal(codexLitRes.code, 0);
      assert.equal(codexLitRes.stderr.length, 0);
      const codexLitLines = codexLitRes.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(codexLitLines[0]?.['thread_id'], '--model=afterdash');
      assert.ok(codexLitRes.stdout.includes('Hello from fake-codex! Echo: hi'));

      const piEqRes = await runDirectCli(
        FAKE_PI,
        ['--mode=json', '--tools=read,grep', '--thinking=high', '--no-tools=true', 'hello pi'],
        { cwd: repoDir },
      );
      assert.equal(piEqRes.code, 0);
      assert.equal(piEqRes.stderr.length, 0);
      const piEqLines = piEqRes.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.ok(piEqLines.length >= 2, 'fake-pi must run in JSON mode with --mode=json');
      assert.ok(piEqRes.stdout.includes('Hello from fake-pi! Echo: hello pi'));

      const claudeEqRes = await runDirectCli(
        FAKE_CLAUDE,
        [
          '-p',
          '--output-format=stream-json',
          '--mcp-config=/a=b',
          '--effort=high',
          '--verbose=true',
          '--append-system-prompt',
          '--output-format=literal',
          'hello claude',
        ],
        {
          cwd: repoDir,
          env: { ...process.env, FAKE_CLI_STATE_DIR: path.join(tmpBase, 'claude-r3') },
        },
      );
      assert.equal(claudeEqRes.code, 0);
      assert.equal(claudeEqRes.stderr.length, 0);
      const claudeEqLines = claudeEqRes.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(claudeEqLines[0]?.['type'], 'system');
      assert.ok(claudeEqRes.stdout.includes('Hello from fake-claude! Echo: hello claude'));

      // Literal `--` consumed as value of `--append-system-prompt` must NOT suppress subsequent `--output-format=stream-json`
      const claudeDashLit = await runDirectCli(
        FAKE_CLAUDE,
        ['-p', '--append-system-prompt', '--', '--output-format=stream-json', 'after literal dash'],
        {
          cwd: repoDir,
          env: { ...process.env, FAKE_CLI_STATE_DIR: path.join(tmpBase, 'claude-r3') },
        },
      );
      assert.equal(claudeDashLit.code, 0);
      assert.equal(claudeDashLit.stderr.length, 0);
      const claudeDashLines = claudeDashLit.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(claudeDashLines[0]?.['type'], 'system');
      assert.ok(claudeDashLit.stdout.includes('Hello from fake-claude! Echo: after literal dash'));

      const ocCfgDir = path.join(tmpBase, 'oc-r3-cfg');
      fs.mkdirSync(ocCfgDir, { recursive: true });
      const ocEqRes = await runDirectCli(
        FAKE_OPENCODE,
        ['run', '--format=json', '--session=ses_eq_9', '--title=mytitle', 'hello oc'],
        { cwd: repoDir, env: { ...process.env, OPENCODE_CONFIG_DIR: ocCfgDir } },
      );
      assert.equal(ocEqRes.code, 0);
      assert.equal(ocEqRes.stderr.length, 0);
      const ocEqLines = ocEqRes.stdout
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(ocEqLines[0]?.['sessionID'], 'ses_eq_9');
      assert.ok(ocEqRes.stdout.includes('Hello from fake-opencode! Echo: hello oc'));

      // 2. fake-opencode serve: zero-TOCTOU atomic permission reply/abort, V1 cross-session isolation,
      //    and non-plain-object JSON body normalization
      const srv = spawnFakeCli(FAKE_OPENCODE, ['serve', '--hostname=127.0.0.1', '--port=0'], {
        cwd: repoDir,
        env: { ...process.env, OPENCODE_CONFIG_DIR: ocCfgDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let srvOut = '';
      let srvErr = '';
      srv.stdout.on('data', (c) => {
        srvOut += c.toString('utf8');
      });
      srv.stderr.on('data', (c) => {
        srvErr += c.toString('utf8');
      });

      const sseAbort = new AbortController();
      const sseEvents: Array<{ type: string; properties?: Record<string, unknown> }> = [];
      let ssePump: Promise<void> | null = null;

      const sendRawHttp = (
        urlStr: string,
        opts: {
          method: string;
          body: string;
          delayBeforeBody?: Promise<void> | number;
        },
      ): Promise<{ status: number; body: string }> => {
        return new Promise((resolve, reject) => {
          const parsed = new URL(urlStr);
          const payload = Buffer.from(opts.body, 'utf8');
          const req = http.request(
            {
              hostname: parsed.hostname,
              port: Number(parsed.port),
              path: `${parsed.pathname}${parsed.search}`,
              method: opts.method,
              headers: {
                'Content-Type': 'application/json',
                'Content-Length': payload.byteLength,
              },
              timeout: 4000,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
              res.once('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString('utf8'),
                });
              });
            },
          );
          req.once('timeout', () => {
            req.destroy(new Error(`Raw HTTP request timed out: ${opts.method} ${urlStr}`));
          });
          req.once('error', reject);
          req.flushHeaders();

          const finishBody = () => {
            if (!req.destroyed) {
              req.end(payload);
            }
          };

          if (typeof opts.delayBeforeBody === 'number') {
            setTimeout(finishBody, opts.delayBeforeBody);
          } else if (opts.delayBeforeBody !== undefined) {
            opts.delayBeforeBody.then(finishBody, reject);
          } else {
            finishBody();
          }
        });
      };

      const waitForPendingPerm = async (
        baseUrl: string,
        sessionId: string,
      ): Promise<{ id: string; sessionID: string }> => {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const res = await fetch(`${baseUrl}/permissions`);
          assert.equal(res.status, 200);
          const list = (await res.json()) as Array<{ id: string; sessionID: string }>;
          const found = list.find((p) => p.sessionID === sessionId);
          if (found !== undefined) {
            return found;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error(`Timed out waiting for pending permission on session ${sessionId}`);
      };

      try {
        await waitForCondition(() => /http:\/\/127\.0\.0\.1:\d+/.test(srvOut), 3000);
        const baseUrl = /http:\/\/127\.0\.0\.1:\d+/.exec(srvOut)![0];

        // Subscribe to /event SSE stream for the full verification session
        const sseResp = await fetch(`${baseUrl}/event`, { signal: sseAbort.signal });
        assert.equal(sseResp.status, 200);
        const reader = sseResp.body!.getReader();
        const decoder = new TextDecoder();
        let sseBuf = '';
        ssePump = (async () => {
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              sseBuf += decoder.decode(value, { stream: true });
              let nlIdx = sseBuf.indexOf('\n\n');
              while (nlIdx >= 0) {
                const frame = sseBuf.slice(0, nlIdx);
                sseBuf = sseBuf.slice(nlIdx + 2);
                for (const line of frame.split('\n')) {
                  if (line.startsWith('data: ')) {
                    try {
                      sseEvents.push(
                        JSON.parse(line.slice(6)) as {
                          type: string;
                          properties?: Record<string, unknown>;
                        },
                      );
                    } catch {
                      // Ignore non-JSON comments/keepalives.
                    }
                  }
                }
                nlIdx = sseBuf.indexOf('\n\n');
              }
            }
          } catch {
            // Expected on abort.
          }
        })();
        await waitForCondition(() => sseEvents.some((e) => e.type === 'server.connected'), 3000);

        // 2a. Concurrent double-resolve (slow vs fast body) -> strictly [200, 409] and 1 permission.replied SSE
        const raceSess = (await (
          await fetch(`${baseUrl}/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Race Test' }),
          })
        ).json()) as { id: string };

        await fetch(`${baseUrl}/session/${raceSess.id}/prompt_async`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parts: [{ type: 'text', text: '[scenario:permission-hang] double resolve race' }],
          }),
        });
        const racePerm = await waitForPendingPerm(baseUrl, raceSess.id);

        const slowReqPromise = sendRawHttp(`${baseUrl}/permissions/${racePerm.id}/reply`, {
          method: 'POST',
          body: JSON.stringify({ reply: 'once' }),
          delayBeforeBody: 120,
        });
        await new Promise((r) => setTimeout(r, 30));
        const fastReqPromise = sendRawHttp(`${baseUrl}/permissions/${racePerm.id}/reply`, {
          method: 'POST',
          body: JSON.stringify({ reply: 'reject' }),
        });

        const [slowRes, fastRes] = await Promise.all([slowReqPromise, fastReqPromise]);
        assert.deepEqual(
          [slowRes.status, fastRes.status].sort((a, b) => a - b),
          [200, 409],
        );
        assert.equal(fastRes.status, 200);
        assert.equal((JSON.parse(fastRes.body) as { reply: string }).reply, 'reject');
        assert.equal(slowRes.status, 409);

        await waitForCondition(
          () =>
            sseEvents.some(
              (e) => e.type === 'session.idle' && e.properties?.['sessionID'] === raceSess.id,
            ),
          3000,
        );
        const raceRepliedEvents = sseEvents.filter(
          (e) => e.type === 'permission.replied' && e.properties?.['requestID'] === racePerm.id,
        );
        assert.equal(
          raceRepliedEvents.length,
          1,
          'Expected exactly 1 permission.replied SSE event',
        );
        assert.equal(raceRepliedEvents[0]?.properties?.['reply'], 'reject');
        assert.deepEqual(await (await fetch(`${baseUrl}/permissions`)).json(), []);

        // 2b. Abort during in-flight reply -> 404 and 0 permission.replied SSE events
        const abortSess = (await (
          await fetch(`${baseUrl}/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Abort Race Test' }),
          })
        ).json()) as { id: string };

        await fetch(`${baseUrl}/session/${abortSess.id}/prompt_async`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parts: [{ type: 'text', text: '[scenario:permission-hang] abort during reply' }],
          }),
        });
        const abortPerm = await waitForPendingPerm(baseUrl, abortSess.id);

        let releaseBody!: () => void;
        const bodyGate = new Promise<void>((resolve) => {
          releaseBody = resolve;
        });
        const inFlightReplyPromise = sendRawHttp(`${baseUrl}/permissions/${abortPerm.id}/reply`, {
          method: 'POST',
          body: JSON.stringify({ reply: 'once' }),
          delayBeforeBody: bodyGate,
        });

        await new Promise((r) => setTimeout(r, 30));
        const abortRes = await fetch(`${baseUrl}/session/${abortSess.id}/abort`, {
          method: 'POST',
        });
        assert.equal(abortRes.status, 200);
        await waitForCondition(
          () =>
            sseEvents.some(
              (e) => e.type === 'session.idle' && e.properties?.['sessionID'] === abortSess.id,
            ),
          3000,
        );

        releaseBody();
        const lateReplyRes = await inFlightReplyPromise;
        assert.equal(lateReplyRes.status, 404);
        await new Promise((r) => setTimeout(r, 40));
        const abortRepliedEvents = sseEvents.filter(
          (e) => e.type === 'permission.replied' && e.properties?.['requestID'] === abortPerm.id,
        );
        assert.equal(
          abortRepliedEvents.length,
          0,
          'Aborted permission must emit 0 permission.replied SSE events',
        );
        assert.deepEqual(await (await fetch(`${baseUrl}/permissions`)).json(), []);

        // 2c. V1 cross-session isolation (404 while pending AND 404 after resolved by real session; 409 for real session)
        const v1Sess = (await (
          await fetch(`${baseUrl}/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'V1 Isolation' }),
          })
        ).json()) as { id: string };

        await fetch(`${baseUrl}/session/${v1Sess.id}/prompt_async`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            parts: [{ type: 'text', text: '[scenario:permission-hang] v1 cross session' }],
          }),
        });
        const v1Perm = await waitForPendingPerm(baseUrl, v1Sess.id);

        const wrongPending = await fetch(`${baseUrl}/session/wrong_sess/permissions/${v1Perm.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ response: 'once' }),
        });
        assert.equal(wrongPending.status, 404);
        assert.equal(
          ((await (await fetch(`${baseUrl}/permissions`)).json()) as unknown[]).length,
          1,
        );

        const rightResolve = await fetch(
          `${baseUrl}/session/${v1Sess.id}/permissions/${v1Perm.id}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ response: 'once' }),
          },
        );
        assert.equal(rightResolve.status, 200);

        const wrongAfterResolve = await fetch(
          `${baseUrl}/session/wrong_sess/permissions/${v1Perm.id}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ response: 'once' }),
          },
        );
        assert.equal(wrongAfterResolve.status, 404);

        const rightAfterResolve = await fetch(
          `${baseUrl}/session/${v1Sess.id}/permissions/${v1Perm.id}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ response: 'once' }),
          },
        );
        assert.equal(rightAfterResolve.status, 409);

        await waitForCondition(
          () =>
            sseEvents.some(
              (e) => e.type === 'session.idle' && e.properties?.['sessionID'] === v1Sess.id,
            ),
          3000,
        );

        // 2d. Non-plain-object JSON body normalization & poisoned toString defense (zero 500s)
        for (const rawBody of ['null', '123', '"str"', '[]', '{"title":123}']) {
          const r = await fetch(`${baseUrl}/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: rawBody,
          });
          assert.equal(r.status, 200, `POST /session with body ${rawBody} must return 200`);
          const j = (await r.json()) as { id: unknown; title: unknown };
          assert.equal(typeof j.id, 'string');
          assert.equal(typeof j.title, 'string');
        }

        const normSess = (await (
          await fetch(`${baseUrl}/session`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: 'null',
          })
        ).json()) as { id: string };

        const nullAsync = await fetch(`${baseUrl}/session/${normSess.id}/prompt_async`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: 'null',
        });
        assert.equal(nullAsync.status, 204);
        await waitForCondition(
          () =>
            sseEvents.some(
              (e) => e.type === 'session.idle' && e.properties?.['sessionID'] === normSess.id,
            ),
          3000,
        );

        for (const rawBody of ['null', '[]']) {
          const msgRes = await fetch(`${baseUrl}/session/${normSess.id}/message`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: rawBody,
          });
          assert.equal(msgRes.status, 200);
          const msgJson = (await msgRes.json()) as { info: unknown; parts: unknown[] };
          assert.ok(msgJson.info && Array.isArray(msgJson.parts));
        }

        for (const hostileReplyBody of ['null', '{"reply":{"toString":123}}']) {
          const pSess = (await (
            await fetch(`${baseUrl}/session`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            })
          ).json()) as { id: string };

          await fetch(`${baseUrl}/session/${pSess.id}/prompt_async`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              parts: [{ type: 'text', text: '[scenario:permission-hang] hostile reply body' }],
            }),
          });
          const pPerm = await waitForPendingPerm(baseUrl, pSess.id);

          const replyRes = await fetch(`${baseUrl}/permissions/${pPerm.id}/reply`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: hostileReplyBody,
          });
          assert.equal(
            replyRes.status,
            200,
            `Reply with ${hostileReplyBody} must fail-closed with 200 reject`,
          );
          const replyJson = (await replyRes.json()) as {
            resolved: boolean;
            id: string;
            reply: string;
          };
          assert.equal(replyJson.resolved, true);
          assert.equal(replyJson.id, pPerm.id);
          assert.equal(replyJson.reply, 'reject');
          assert.deepEqual(await (await fetch(`${baseUrl}/permissions`)).json(), []);

          await waitForCondition(
            () =>
              sseEvents.some(
                (e) => e.type === 'session.idle' && e.properties?.['sessionID'] === pSess.id,
              ),
            3000,
          );
        }

        assert.equal((await fetch(`${baseUrl}/global/health`)).status, 200);
      } finally {
        sseAbort.abort();
        if (ssePump !== null) {
          await ssePump;
        }
        srv.kill('SIGTERM');
        await new Promise<void>((resolve) => srv.once('close', () => resolve()));
        assert.equal(srvErr.length, 0, 'fake-opencode serve must emit 0 raw stderr bytes');
      }

      assert.equal(await checkGitClean(repoDir), true);
    } finally {
      removeDirWithRetry(tmpBase);
    }
  });

  it('Iteration 4 regression (Advisory A-1): fake-opencode serve returns 401 unauthenticated and clean 400 authenticated on malformed protocol-relative URLs (//%ZZ, //[/session) with 0 stderr', async () => {
    const tmpBase = makeTempDir('ad-m4-r4-f15-a1-');
    try {
      const password = 'iter4-secret-password';
      const authHeader = `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`;
      const srv = spawnFakeCli(FAKE_OPENCODE, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
        cwd: tmpBase,
        env: {
          ...process.env,
          FAKE_CLI_STATE_DIR: path.join(tmpBase, 'state'),
          OPENCODE_SERVER_PASSWORD: password,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let srvOut = '';
      let srvErr = '';
      srv.stdout.on('data', (c) => {
        srvOut += c.toString('utf8');
      });
      srv.stderr.on('data', (c) => {
        srvErr += c.toString('utf8');
      });

      const rawGet = (
        port: number,
        rawPath: string,
        headers?: Record<string, string>,
      ): Promise<{ status: number; body: string }> =>
        new Promise((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              method: 'GET',
              path: rawPath,
              headers,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
              res.on('end', () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString('utf8'),
                }),
              );
            },
          );
          req.once('error', reject);
          req.end();
        });

      try {
        await waitForCondition(() => /http:\/\/127\.0\.0\.1:(\d+)/.test(srvOut), 3000);
        const port = Number(/http:\/\/127\.0\.0\.1:(\d+)/.exec(srvOut)![1]);

        // Unauthenticated malformed protocol-relative URLs MUST still return 401 (auth runs before URL parse)
        for (const rawPath of ['//%ZZ', '//[/session', '//bad:port/global/health']) {
          const unauthRes = await rawGet(port, rawPath);
          assert.equal(unauthRes.status, 401, `Unauthenticated GET ${rawPath} must return 401`);
        }

        // Authenticated malformed protocol-relative URLs MUST return clean 400 (NOT 500)
        for (const rawPath of ['//%ZZ', '//[/session', '//bad:port/global/health']) {
          const authRes = await rawGet(port, rawPath, { Authorization: authHeader });
          assert.equal(
            authRes.status,
            400,
            `Authenticated GET ${rawPath} must return 400, got ${authRes.status}: ${authRes.body}`,
          );
          const parsed = JSON.parse(authRes.body) as { error?: unknown };
          assert.equal(typeof parsed.error, 'string');
        }

        // Server remains healthy
        const healthRes = await rawGet(port, '/global/health', { Authorization: authHeader });
        assert.equal(healthRes.status, 200);
      } finally {
        srv.kill('SIGTERM');
        await new Promise<void>((resolve) => srv.once('close', () => resolve()));
        assert.equal(srvErr.length, 0, 'fake-opencode serve must emit 0 raw stderr bytes');
      }
    } finally {
      removeDirWithRetry(tmpBase);
    }
  });

  it('Iteration 5 regressions (Advisory A-2): fake-codex, fake-claude/mcp-http-client, and scenario-controller stay crash-free with 0 stderr bytes on poisoned non-string/non-number objects', async () => {
    const tmpBase = makeTempDir('ad-m4-r5-a2-');
    try {
      const repoDir = path.join(tmpBase, 'repo');
      initGitRepo(repoDir);
      const codexHome = path.join(tmpBase, 'codex-r5');

      // 1. R5-A2-codex-poisoned-approval + R5-A2-codex-poisoned-rpc-params-and-method
      const codexProc = spawnFakeCli(FAKE_CODEX, ['app-server'], {
        cwd: repoDir,
        env: { ...process.env, CODEX_HOME: codexHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const codexMsgs: Array<Record<string, unknown>> = [];
      let codexBuf = '';
      let codexErr = '';
      codexProc.stdout.on('data', (c) => {
        codexBuf += c.toString('utf8');
        let idx: number;
        while ((idx = codexBuf.indexOf('\n')) !== -1) {
          const line = codexBuf.slice(0, idx).trim();
          codexBuf = codexBuf.slice(idx + 1);
          if (line.length > 0) {
            codexMsgs.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
      });
      codexProc.stderr.on('data', (c) => {
        codexErr += c.toString('utf8');
      });
      const sendCodex = (obj: Record<string, unknown>) =>
        codexProc.stdin.write(`${JSON.stringify(obj)}\n`);

      try {
        sendCodex({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
        sendCodex({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: {} });
        await waitForCondition(() => codexMsgs.some((m) => m['id'] === 2), 3000);
        const threadId = (codexMsgs.find((m) => m['id'] === 2)!['result'] as { threadId: string })
          .threadId;

        // Turn 1: permission-hang with poisoned `{ decision: { toString: 123 } }` -> must decline cleanly!
        sendCodex({
          jsonrpc: '2.0',
          id: 3,
          method: 'turn/start',
          params: { threadId, input: '[scenario:permission-hang] poisoned decision obj' },
        });
        await waitForCondition(() => codexMsgs.some((m) => m['id'] === 'req_approval_1'), 3000);
        sendCodex({
          jsonrpc: '2.0',
          id: 'req_approval_1',
          result: { decision: { toString: 123 } },
        });
        await waitForCondition(
          () => codexMsgs.filter((m) => m['method'] === 'turn/completed').length >= 1,
          3000,
        );
        assert.ok(
          codexMsgs.some(
            (m) =>
              m['method'] === 'item/completed' &&
              ((m['params'] as Record<string, unknown>)?.['item'] as Record<string, unknown>)?.[
                'status'
              ] === 'declined',
          ),
          'Poisoned object approval decision must decline cleanly',
        );

        // Turn 2: permission-hang with array `['accept']` -> must decline (NOT coerce to 'accept')!
        sendCodex({
          jsonrpc: '2.0',
          id: 4,
          method: 'turn/start',
          params: { threadId, input: '[scenario:permission-hang] array decision' },
        });
        await waitForCondition(() => codexMsgs.some((m) => m['id'] === 'req_approval_2'), 3000);
        sendCodex({
          jsonrpc: '2.0',
          id: 'req_approval_2',
          result: { decision: ['accept'] },
        });
        await waitForCondition(
          () => codexMsgs.filter((m) => m['method'] === 'turn/completed').length >= 2,
          3000,
        );
        const declinedItems = codexMsgs.filter(
          (m) =>
            m['method'] === 'item/completed' &&
            ((m['params'] as Record<string, unknown>)?.['item'] as Record<string, unknown>)?.[
              'status'
            ] === 'declined',
        );
        assert.equal(
          declinedItems.length,
          2,
          'Array decision ["accept"] must also fail closed to declined',
        );

        // R5-A2-codex-poisoned-rpc-params-and-method
        sendCodex({
          jsonrpc: '2.0',
          id: 50,
          method: 'thread/resume',
          params: { threadId: { toString: 123 } },
        });
        sendCodex({
          jsonrpc: '2.0',
          id: 51,
          method: 'turn/start',
          params: { threadId: { toString: 123 }, cwd: { toString: 123 }, input: 'ok' },
        });
        sendCodex({
          jsonrpc: '2.0',
          id: 52,
          method: 'turn/interrupt',
          params: { threadId: { toString: 123 }, turnId: { toString: 123 } },
        });
        sendCodex({
          jsonrpc: '2.0',
          id: 99,
          method: { toString: 123 },
        });
        await waitForCondition(() => codexMsgs.some((m) => m['id'] === 99), 3000);
        const unknownMethodResp = codexMsgs.find((m) => m['id'] === 99)!;
        assert.equal(
          (unknownMethodResp['error'] as Record<string, unknown>)?.['code'],
          -32601,
          'Poisoned method object must return -32601 JSON-RPC error without crashing',
        );

        // R5-A2-codex-interrupt-isolation: poisoned interrupt filter must NOT abort active hang turn
        sendCodex({ jsonrpc: '2.0', id: 60, method: 'thread/start', params: {} });
        await waitForCondition(() => codexMsgs.some((m) => m['id'] === 60), 3000);
        const hangThreadId = (
          codexMsgs.find((m) => m['id'] === 60)!['result'] as { threadId: string }
        ).threadId;
        sendCodex({
          jsonrpc: '2.0',
          id: 61,
          method: 'turn/start',
          params: { threadId: hangThreadId, input: '[scenario:hang] stay alive' },
        });
        await waitForCondition(
          () =>
            codexMsgs.some(
              (m) =>
                m['method'] === 'item/agentMessage/delta' &&
                (m['params'] as Record<string, unknown>)?.['threadId'] === hangThreadId,
            ),
          3000,
        );
        sendCodex({
          jsonrpc: '2.0',
          id: 62,
          method: 'turn/interrupt',
          params: { threadId: { toString: 123 } },
        });
        await waitForCondition(() => codexMsgs.some((m) => m['id'] === 62), 3000);
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(
          codexMsgs.some(
            (m) =>
              m['method'] === 'turn/completed' &&
              (m['params'] as Record<string, unknown>)?.['threadId'] === hangThreadId,
          ),
          false,
          'Malformed turn/interrupt filter must NOT abort unrelated active turn',
        );
        sendCodex({
          jsonrpc: '2.0',
          id: 63,
          method: 'turn/interrupt',
          params: { threadId: hangThreadId },
        });
        await waitForCondition(
          () =>
            codexMsgs.some(
              (m) =>
                m['method'] === 'turn/completed' &&
                (m['params'] as Record<string, unknown>)?.['threadId'] === hangThreadId,
            ),
          3000,
        );

        codexProc.stdin.end();
        const exitCode = await new Promise<number | null>((resolve) =>
          codexProc.once('close', (code) => resolve(code)),
        );
        assert.equal(exitCode, 0);
        assert.equal(codexErr.length, 0, `fake-codex must emit 0 stderr bytes, got: ${codexErr}`);
      } finally {
        if (codexProc.exitCode === null) {
          codexProc.kill('SIGKILL');
        }
      }

      // 2. R5-A2-claude-poisoned-mcp-response: mock MCP returning poisoned decision AND poisoned error.message
      let mcpMode: 'poison_allow' | 'poison_error' = 'poison_allow';
      const mockMcp = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        req.once('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            id?: number;
            method?: string;
          };
          if (parsed.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: {
                  protocolVersion: '2025-03-26',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'poison-mcp', version: '1.0' },
                },
              }),
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (mcpMode === 'poison_allow') {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: {
                  structuredContent: {
                    behavior: 'allow',
                    decision: { toString: 123 },
                    updatedInput: { command: 'echo ok' },
                  },
                },
              }),
            );
          } else {
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                error: { code: -32000, message: { toString: 123 } },
              }),
            );
          }
        });
      });
      await new Promise<void>((resolve) => mockMcp.listen(0, '127.0.0.1', () => resolve()));
      try {
        const port = (mockMcp.address() as AddressInfo).port;
        const cfgFile = path.join(tmpBase, 'poison-mcp.json');
        fs.writeFileSync(
          cfgFile,
          JSON.stringify({
            mcpServers: { 'agent-delegate': { type: 'http', url: `http://127.0.0.1:${port}/mcp` } },
          }),
        );

        mcpMode = 'poison_allow';
        const allowRes = await runDirectCli(
          FAKE_CLAUDE,
          [
            '-p',
            '--output-format=stream-json',
            '--verbose',
            `--mcp-config=${cfgFile}`,
            '--permission-prompt-tool=mcp__agent-delegate__approve_tool',
            '[scenario:permission-hang] poison allow',
          ],
          {
            cwd: repoDir,
            env: { ...process.env, FAKE_CLI_STATE_DIR: path.join(tmpBase, 'cl-r5') },
          },
        );
        assert.equal(allowRes.code, 0);
        assert.equal(allowRes.stderr.length, 0);
        assert.ok(allowRes.stdout.includes('"type":"result"'));

        mcpMode = 'poison_error';
        const errRes = await runDirectCli(
          FAKE_CLAUDE,
          [
            '-p',
            '--output-format=stream-json',
            '--verbose',
            `--mcp-config=${cfgFile}`,
            '--permission-prompt-tool=mcp__agent-delegate__approve_tool',
            '[scenario:permission-hang] poison error',
          ],
          {
            cwd: repoDir,
            env: { ...process.env, FAKE_CLI_STATE_DIR: path.join(tmpBase, 'cl-r5') },
          },
        );
        assert.equal(errRes.code, 0);
        assert.equal(errRes.stderr.length, 0);
        assert.ok(errRes.stdout.includes('"type":"result"'));
      } finally {
        await new Promise<void>((resolve) => mockMcp.close(() => resolve()));
      }

      // 3. R5-A2-scenario-controller-poisoned-numbers + sanitizeSessionStorageKey
      const poisonedScenarioRes = await runDirectCli(
        FAKE_PI,
        ['--mode=json', 'poisoned scenario config'],
        {
          cwd: repoDir,
          env: {
            ...process.env,
            FAKE_CLI_SCENARIO: JSON.stringify({
              scenario: 'malformed-jsonl',
              oversizedBytes: { toString: 123, valueOf: 123 },
              replyText: { toString: 123 },
              errorMessage: { toString: 123 },
            }),
          },
        },
      );
      assert.equal(poisonedScenarioRes.code, 0);
      assert.equal(poisonedScenarioRes.stderr.length, 0);
      assert.ok(poisonedScenarioRes.stdout.includes('GIANT_PAYLOAD_START_'));

      const controllerMod = (await import(
        pathToFileURL(path.join(HARNESS_DIR, 'scenario-controller.mjs')).href
      )) as {
        sanitizeSessionStorageKey: (rawId: unknown) => string;
        safeErrorMessage: (err: unknown) => string;
      };
      assert.match(
        controllerMod.sanitizeSessionStorageKey({ toString: 123 }),
        /^hashed_[0-9a-f]{24}$/,
      );
      assert.equal(controllerMod.safeErrorMessage({ toString: 123 }), '<unprintable error>');
    } finally {
      removeDirWithRetry(tmpBase);
    }
  });
});
