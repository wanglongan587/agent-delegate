import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type RawLogPointer } from '@agent-delegate/contracts';
import { toRawLogPointer } from '../../adapters/drivers/_shared/driver-utils.js';
import { ClaudeStreamParser } from '../../adapters/drivers/claude-code/claude-stream-parser.js';
import {
  createCodexExecState,
  parseCodexExecLine,
} from '../../adapters/drivers/codex/codex-exec-parser.js';
import { mapAppServerNotification } from '../../adapters/drivers/codex/codex-notification-mapper.js';
import { DriverFrameLog } from '../../adapters/drivers/opencode/driver-frame-log.js';
import { PiStreamParser } from '../../adapters/drivers/pi/pi-stream-parser.js';
import { McpHubService } from '../../transport/mcp/mcp-hub-service.js';
import type { McpPool } from '../../transport/mcp/mcp-pool.js';
import { cleanupDir, makeIsolatedEnv, type IsolatedEnv } from '@agent-delegate/test-kit';
import {
  ByteOffsetLineFramer,
  LogPointerMismatchError,
  PrivateLogFileWriter,
  readRawLogPointer,
  type StdoutLineFrame,
} from '../../adapters/supervisor/byte-offset-streamer.js';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      await cleanupDir(dir);
    }
  }
});

describe('M3 Challenger Regressions (AD-01 MCP Hub, AD-25, AD-26, AD-27)', () => {
  it('AD-01: suppresses MCP Hub onToolInvoked on isError in eager & on_demand modes', async () => {
    const fakePool = {
      listServerTools: async () => [
        { name: 'fail_tool', description: 'fails', inputSchema: { type: 'object' } },
      ],
      callServerTool: async () => ({
        content: [{ type: 'text', text: 'upstream failure' }],
        isError: true,
      }),
      reapSession: async () => {},
      reapWorktree: async () => {},
    } as unknown as McpPool;
    const hub = new McpHubService({ pool: fakePool, daemonToken: 'tok_hub' });
    const invokedEvents: unknown[] = [];
    const eagerToken = hub.issueRunToken({
      runId: 'run_eager',
      sessionId: 'sess_e',
      mcpMounts: [{ mcpServerId: 'mcp_1', name: 'hubsrv', enabledTools: [] }],
      toolMode: 'eager',
      onToolInvoked: (ev) => invokedEvents.push(ev),
    });
    const onDemandToken = hub.issueRunToken({
      runId: 'run_od',
      sessionId: 'sess_o',
      mcpMounts: [{ mcpServerId: 'mcp_1', name: 'hubsrv', enabledTools: [] }],
      toolMode: 'on_demand',
      onToolInvoked: (ev) => invokedEvents.push(ev),
    });

    const server = http.createServer((req, res) => {
      void hub.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address() as { port: number };
      const hubUrl = new URL(`http://127.0.0.1:${addr.port}/api/mcp/hub`);

      for (const [token, callParams] of [
        [eagerToken, { name: 'hubsrv__fail_tool', arguments: {} }],
        [
          onDemandToken,
          {
            name: 'invoke_mcp_tool',
            arguments: { serverName: 'hubsrv', toolName: 'fail_tool', arguments: {} },
          },
        ],
      ] as const) {
        const client = new Client({ name: 'probe', version: '1.0.0' }, { capabilities: {} });
        const transport = new StreamableHTTPClientTransport(hubUrl, {
          requestInit: { headers: { 'X-Delegate-Run-Token': token } },
        });
        await client.connect(transport);
        const res = await client.callTool(callParams);
        assert.equal(res.isError, true);
        await client.close();
      }
      assert.equal(invokedEvents.length, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('AD-25: reaps Windows .cmd doctor probe grandchild tree promptly on daemon shutdown', async () => {
    const iso = makeIsolatedEnv('ad-m3-ad25-cmd-');
    const pidLog = path.join(iso.tmp, 'cmd-probe-pids.log');
    const childJs = path.join(iso.tmp, 'hung-grandchild.mjs');
    fs.writeFileSync(
      childJs,
      [
        'import fs from "node:fs";',
        'if (process.argv[2] === "--version") { process.stdout.write("pi 1.8.0\\n"); process.exit(0); }',
        `fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");`,
        'process.stdin.resume();',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    const piBin =
      process.platform === 'win32'
        ? (() => {
            const p = path.join(iso.tmp, 'hung-pi.cmd');
            fs.writeFileSync(p, `@echo off\r\n"${process.execPath}" "${childJs}" %*\r\n`, 'utf8');
            return p;
          })()
        : (() => {
            const p = path.join(iso.tmp, 'hung-pi');
            fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${childJs}" "$@"\n`, {
              mode: 0o755,
            });
            fs.chmodSync(p, 0o755);
            return p;
          })();

    let pids: number[] = [];
    const handle = await startM5Daemon({
      ...iso,
      env: { ...iso.env, AGENT_DELEGATE_PI_BIN: piBin },
    });
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (fs.existsSync(pidLog)) {
          pids = fs
            .readFileSync(pidLog, 'utf8')
            .trim()
            .split(/\r?\n/)
            .filter((x) => /^\d+$/.test(x))
            .map(Number);
          if (pids.length >= 1) break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(pids.length >= 1, 'Expected grandchild probe PID to spawn');
    } finally {
      await handle.shutdown();
    }

    const reapDeadline = Date.now() + 2000;
    let anyAlive = true;
    while (Date.now() < reapDeadline) {
      anyAlive = pids.some((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      if (!anyAlive) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already reaped
      }
    }
    await cleanupDir(iso.tmp);
    assert.equal(
      anyAlive,
      false,
      `Grandchild probe PID(s) ${JSON.stringify(pids)} survived daemon shutdown`,
    );
  });

  it('AD-26: preserves fileIno/fileSize/headerSha256 across driver RawLogPointers and DriverFrameLog so log rotation is detected on real driver events', () => {
    const tmp = createTempDir('ad-m3-ad26-');
    const logPath = path.join(tmp, 'agent.jsonl');
    const rotatedPath = path.join(tmp, 'agent.jsonl.1');

    const claudeLine = Buffer.from(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/x' } }],
        },
      }) + '\n',
      'utf8',
    );
    const piLine = Buffer.from(
      JSON.stringify({
        type: 'tool_execution_start',
        toolCallId: 'pi_tc1',
        toolName: 'read',
        args: { path: '/x' },
      }) + '\n',
      'utf8',
    );
    const codexExecLine = Buffer.from(
      JSON.stringify({
        type: 'item.started',
        item: { id: 'cx_1', type: 'command_execution', command: 'echo hi' },
      }) + '\n',
      'utf8',
    );
    const codexRpcLine = Buffer.from(
      JSON.stringify({
        method: 'item/started',
        params: {
          threadId: 'th_1',
          turnId: 'turn_1',
          item: { id: 'rpc_1', type: 'commandExecution', command: 'echo rpc' },
        },
      }) + '\n',
      'utf8',
    );

    const writer = new PrivateLogFileWriter(logPath);
    const frames: StdoutLineFrame[] = [];
    const framer = new ByteOffsetLineFramer({ filePath: logPath, onLine: (f) => frames.push(f) });
    for (const line of [claudeLine, piLine, codexExecLine, codexRpcLine]) {
      writer.write(line);
      framer.push(line);
    }
    writer.syncAndClose();
    assert.equal(frames.length, 4);

    // toRawLogPointer must preserve disk generation metadata when present on StdoutLineFrame
    const utilPtr = toRawLogPointer(frames[0]!);
    assert.ok(typeof utilPtr.fileIno === 'string' && utilPtr.fileIno.length > 0);
    assert.ok(typeof utilPtr.fileSize === 'number');
    assert.ok(typeof utilPtr.headerByteLength === 'number');
    assert.ok(typeof utilPtr.headerSha256 === 'string');

    const claudeEvents = new ClaudeStreamParser().ingest(frames[0]!, {
      runId: 'r1',
      sessionId: 's1',
      timestamp: '2026-12-06T00:00:00.000Z',
    });
    const piEvents = new PiStreamParser().ingest(frames[1]!, {
      runId: 'r1',
      sessionId: 's1',
      timestamp: '2026-12-06T00:00:00.000Z',
    });
    const codexExecRes = parseCodexExecLine(frames[2]!.line, createCodexExecState(), frames[2]!, {
      runId: 'r1',
      sessionId: 's1',
    });
    const codexRpcRes = mapAppServerNotification(
      JSON.parse(frames[3]!.line) as { method: string; params: Record<string, unknown> },
      frames[3]!,
      { runId: 'r1', sessionId: 's1', isCurrentTurn: () => true },
    );

    const claudeEv = claudeEvents[0]!;
    const piEv = piEvents[0]!;
    const codexExecEv = codexExecRes.kind === 'events' ? codexExecRes.events[0]! : undefined;
    const codexRpcEv = codexRpcRes.kind === 'events' ? codexRpcRes.events[0]! : undefined;
    assert.equal(claudeEv.type, 'tool_call_started');
    assert.equal(piEv.type, 'tool_call_started');
    assert.equal(codexExecEv?.type, 'tool_call_started');
    assert.equal(codexRpcEv?.type, 'tool_call_started');

    const pointers: RawLogPointer[] = [
      claudeEv.rawPointer,
      piEv.rawPointer,
      codexExecEv.rawPointer,
      codexRpcEv.rawPointer,
    ];

    const serveLogPath = path.join(tmp, 'r_serve', 'agent.jsonl');
    fs.mkdirSync(path.dirname(serveLogPath), { recursive: true });
    const frameLog = DriverFrameLog.open(serveLogPath);
    const frameLogPtr = frameLog.append('sse', { type: 'test' });
    frameLog.close();

    // Rotate both logs and replace with larger files
    fs.renameSync(logPath, rotatedPath);
    fs.writeFileSync(logPath, Buffer.alloc(4096, 0x78));
    fs.renameSync(frameLog.filePath, `${frameLog.filePath}.1`);
    fs.writeFileSync(frameLog.filePath, Buffer.alloc(4096, 0x79));

    for (const ptr of [...pointers, frameLogPtr]) {
      assert.throws(
        () => readRawLogPointer(ptr),
        (err: unknown) => err instanceof LogPointerMismatchError,
        `Expected LogPointerMismatchError after rotation for pointer ${JSON.stringify(ptr)}`,
      );
    }
  });

  it('AD-27: redacts host paths in 400 workspace validation errors', async () => {
    const iso = makeIsolatedEnv('ad-m3-ad27-');
    const handle = await startM5Daemon({ ...iso });
    try {
      const baseUrl = handle.address.baseUrl;
      const headers = {
        Authorization: `Bearer ${handle.daemonToken}`,
        'Content-Type': 'application/json',
      };

      const origWrite = process.stderr.write;
      const capturedDiag: string[] = [];
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        capturedDiag.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write;
      let rWin: Response;
      let rUnc: Response;
      try {
        const secretDir = path.join(iso.tmp, 'secret-parent', 'missing-repo');
        rWin = await fetch(`${baseUrl}/api/workspaces`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'bad', kind: 'git', path: secretDir }),
        });

        rUnc = await fetch(`${baseUrl}/api/workspaces`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            name: 'bad-unc',
            kind: 'git',
            path: '\\\\secret-nas\\share\\leaf',
          }),
        });
      } finally {
        process.stderr.write = origWrite;
      }
      assert.equal(rWin.status, 400);
      const sWin = JSON.stringify(await rWin.json());
      assert.equal(sWin.includes('secret-parent'), false);
      assert.equal(/[A-Za-z]:\\/.test(sWin), false);

      assert.equal(rUnc.status, 400);
      const sUnc = JSON.stringify(await rUnc.json());
      assert.equal(sUnc.includes('secret-nas'), false);
      const diagText = capturedDiag.join('');
      assert.match(diagText, /code=INVALID_REPO.*target=missing-repo/);
      assert.match(diagText, /code=INVALID_REPO.*target=leaf/);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
