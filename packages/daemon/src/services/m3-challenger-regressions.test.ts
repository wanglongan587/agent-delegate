import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ASSET_TARGET_CLI_IDS,
  type ContextDeliveryReceipt,
  type RawLogPointer,
} from '@agent-delegate/shared';
import {
  hasManagedMemoryBlock,
  MEMORY_MANAGED_END,
  MEMORY_MANAGED_START,
  mergeManagedMemoryBlockText,
  stripManagedMemoryBlock,
} from '../assets/agents-bridge.js';
import { AssetHubService } from '../assets/asset-hub-service.js';
import { BackupManager } from '../assets/backup-manager.js';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { toRawLogPointer } from '../drivers/_shared/driver-utils.js';
import { ClaudeStreamParser } from '../drivers/claude-code/claude-stream-parser.js';
import { createCodexExecState, parseCodexExecLine } from '../drivers/codex/codex-exec-parser.js';
import { mapAppServerNotification } from '../drivers/codex/codex-notification-mapper.js';
import { DriverFrameLog } from '../drivers/opencode/driver-frame-log.js';
import { PiStreamParser } from '../drivers/pi/pi-stream-parser.js';
import { McpHubService } from '../mcp-hub/mcp-hub-service.js';
import type { McpPool } from '../mcp-hub/mcp-pool.js';
import { PI_MCP_UNSUPPORTED_WARNING, ScenarioAssembler } from '../overlay/scenario-assembler.js';
import { cleanupDir, makeIsolatedEnv, startM5Daemon } from '../server/m5-test-fixture.js';
import { NativeSessionIndexer } from '../sessions/native-session-indexer.js';
import {
  ByteOffsetLineFramer,
  LogPointerMismatchError,
  PrivateLogFileWriter,
  readRawLogPointer,
  type StdoutLineFrame,
} from '../supervisor/byte-offset-streamer.js';
import { ReceiptTracker } from './receipt-tracker.js';
import { SkillService } from './skill-service.js';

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

describe('M3 Challenger Regressions (AD-01, AD-20, AD-21, AD-24, AD-25, AD-26, AD-27, AD-29)', () => {
  it('AD-01: suppresses skill promotion on isError/non-overlay paths, clamps verifiedAt >= startedAt out-of-order, and suppresses MCP Hub isError in eager & on_demand modes', async () => {
    const tmp = createTempDir('ad-m3-ad01-');
    const overlayDir = path.join(tmp, 'overlay');
    const overlaySkillsDir = path.join(overlayDir, 'skills');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(overlaySkillsDir, 'my-skill'), { recursive: true });
    fs.mkdirSync(path.join(outsideDir, 'archive', 'skills', 'my-skill'), { recursive: true });
    fs.writeFileSync(path.join(overlaySkillsDir, 'my-skill', 'SKILL.md'), '# Mounted', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'archive', 'skills', 'my-skill', 'SKILL.md'), '# Archive', 'utf8');

    const tracker = new ReceiptTracker();
    const initial: ContextDeliveryReceipt = {
      runId: 'run_ad01_probe',
      workspaceId: null,
      channelId: null,
      roleId: null,
      scenarioProfileId: null,
      adapterId: 'pi',
      model: 'gpt-5',
      effort: 'medium',
      isolationMode: 'worktree',
      overlayDir,
      claudeConfigDir: null,
      worktreePath: null,
      snapshotId: null,
      memoryBlocks: [],
      skills: [{ skillId: 'sk_1', name: 'my-skill', status: 'mounted', verifiedAt: null }],
      mcps: [{ mcpServerId: 'mcp_1', name: 'hubsrv', enabledTools: [], status: 'mounted', verifiedAt: null }],
      generatedAt: '2026-12-06T10:00:00.000Z',
      updatedAt: '2026-12-06T10:00:00.000Z',
    };
    tracker.registerRun(initial, { overlaySkillsDir });

    // Error tool_call_finished must leave skill as mounted
    tracker.observeDriverEvent('run_ad01_probe', {
      type: 'tool_call_started',
      runId: 'run_ad01_probe',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T10:00:01.000Z',
      toolCallId: 'tc_err',
      toolName: 'read',
      category: 'read',
      input: { path: path.join(overlaySkillsDir, 'my-skill', 'SKILL.md') },
      rawPointer: { filePath: 'a', byteOffset: 0, byteLength: 1 },
    });
    tracker.observeDriverEvent('run_ad01_probe', {
      type: 'tool_call_finished',
      runId: 'run_ad01_probe',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T10:00:02.000Z',
      toolCallId: 'tc_err',
      category: 'read',
      output: 'EACCES',
      isError: true,
      rawPointer: { filePath: 'a', byteOffset: 0, byteLength: 1 },
    });
    assert.equal(tracker.getActiveReceipt('run_ad01_probe')?.skills[0]?.status, 'mounted');

    // Archive, traversal, and relative paths must not promote
    for (const badPath of [
      path.join(outsideDir, 'archive', 'skills', 'my-skill', 'SKILL.md'),
      path.join(overlaySkillsDir, 'other', '..', '..', 'outside', 'my-skill', 'SKILL.md'),
      'skills/my-skill/SKILL.md',
    ]) {
      const toolCallId = `tc_${Math.random()}`;
      tracker.observeDriverEvent('run_ad01_probe', {
        type: 'tool_call_started',
        runId: 'run_ad01_probe',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T10:00:03.000Z',
        toolCallId,
        toolName: 'read',
        category: 'read',
        input: { path: badPath },
        rawPointer: { filePath: 'a', byteOffset: 0, byteLength: 1 },
      });
      tracker.observeDriverEvent('run_ad01_probe', {
        type: 'tool_call_finished',
        runId: 'run_ad01_probe',
        sessionId: 'sess_1',
        timestamp: '2026-12-06T10:00:04.000Z',
        toolCallId,
        category: 'read',
        output: 'ok',
        isError: false,
        rawPointer: { filePath: 'a', byteOffset: 0, byteLength: 1 },
      });
    }
    assert.equal(tracker.getActiveReceipt('run_ad01_probe')?.skills[0]?.status, 'mounted');

    // Out-of-order hub invocation (T1) before tool_call_started (T2 > T1) clamps verifiedAt to T2
    tracker.observeMcpHubInvocation({
      runId: 'run_ad01_probe',
      mcpServerId: 'mcp_1',
      serverName: 'hubsrv',
      toolName: 'do_thing',
      invokedAt: '2026-12-06T10:00:05.000Z',
    });
    tracker.observeDriverEvent('run_ad01_probe', {
      type: 'tool_call_started',
      runId: 'run_ad01_probe',
      sessionId: 'sess_1',
      timestamp: '2026-12-06T10:00:08.000Z',
      toolCallId: 'tc_late_start',
      toolName: 'mcp__delegate_mcp_hub__hubsrv__do_thing',
      category: 'mcp',
      input: {},
      rawPointer: { filePath: 'a', byteOffset: 0, byteLength: 1 },
    });
    const receipt = tracker.getActiveReceipt('run_ad01_probe');
    assert.equal(receipt?.mcps[0]?.status, 'verified_used');
    assert.equal(receipt?.mcps[0]?.verifiedAt, '2026-12-06T10:00:08.000Z');

    // MCP Hub HTTP isError: true in both eager and on_demand modes suppresses onToolInvoked
    const fakePool = {
      listServerTools: async () => [{ name: 'fail_tool', description: 'fails', inputSchema: { type: 'object' } }],
      callServerTool: async () => ({ content: [{ type: 'text', text: 'upstream failure' }], isError: true }),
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
        [onDemandToken, { name: 'invoke_mcp_tool', arguments: { serverName: 'hubsrv', toolName: 'fail_tool', arguments: {} } }],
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

  it('AD-20: handles CRLF user prose, empty blocks, duplicate fences, and stray END marker before a valid managed fence pair idempotently', () => {
    const crlfProse = '# User Notes\r\n\r\nKeep trailing spaces   \r\nLine 2\r\n';
    const r1 = mergeManagedMemoryBlockText(crlfProse, 'Managed line 1\nManaged line 2\n');
    assert.equal(r1.content.startsWith(crlfProse), true);
    const r2 = mergeManagedMemoryBlockText(r1.content, 'Managed line 1\nManaged line 2');
    assert.equal(r2.changed, false);
    assert.equal(r2.content, r1.content);

    const empty1 = mergeManagedMemoryBlockText(crlfProse, '');
    const empty2 = mergeManagedMemoryBlockText(empty1.content, '');
    assert.equal(empty2.changed, false);

    // Stray END marker in user prose BEFORE a valid START..END block must NOT cause duplicate blocks!
    const strayEndBeforeValid =
      `User prose mentioning ${MEMORY_MANAGED_END} before block\n` +
      `${MEMORY_MANAGED_START}\nold managed\n${MEMORY_MANAGED_END}\n`;
    assert.equal(hasManagedMemoryBlock(strayEndBeforeValid), true);
    const stripped = stripManagedMemoryBlock(strayEndBeforeValid);
    assert.equal(stripped.includes(MEMORY_MANAGED_START), false);

    const m1 = mergeManagedMemoryBlockText(strayEndBeforeValid, 'new managed');
    const m2 = mergeManagedMemoryBlockText(m1.content, 'new managed');
    const startCount = m2.content.split(MEMORY_MANAGED_START).length - 1;
    assert.equal(startCount, 1, `Expected exactly 1 managed start fence, got ${startCount}:\n${m2.content}`);
    assert.equal(m2.changed, false);
    assert.ok(m2.content.includes(`User prose mentioning ${MEMORY_MANAGED_END} before block\n`));
  });

  it('AD-21: withdraws 6 CLI junctions keeping central skill intact and syncs rapid create/import under autoSyncSkills: true', () => {
    const isoDir = createTempDir('ad-m3-ad21-');
    const homeDir = path.join(isoDir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const { paths } = initializeStateRoot(path.join(isoDir, 'state'));
    const store = new SqliteStore({ dbPath: paths.dbPath });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });

    try {
      const backupManager = new BackupManager({ backupsDir: paths.libraryBackupsDir });
      const skillService = new SkillService({
        statePaths: paths,
        skillsRepo: store.repos.skillsIndex,
        rosterRepo: store.repos.rosterAgents,
        withTransaction: store.withTransaction.bind(store),
        eventBus,
        userHomeDir: homeDir,
      });
      const assets = new AssetHubService({
        statePaths: paths,
        skillsRepo: store.repos.skillsIndex,
        mcpRepo: store.repos.assetsMcpServers,
        memoryRepo: store.repos.assetsMemoryBlocks,
        ledgerRepo: store.repos.assetSyncLedger,
        settingsRepo: store.repos.assetSyncSettings,
        skillService,
        backupManager,
        eventBus,
        targetPathOptions: {
          userHomeDir: homeDir,
          env: {
            HOME: homeDir,
            USERPROFILE: homeDir,
            APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
            LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
            CODEX_HOME: path.join(homeDir, '.codex'),
            CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude'),
            PI_CODING_AGENT_DIR: path.join(homeDir, '.pi', 'agent'),
            XDG_CONFIG_HOME: path.join(homeDir, '.config'),
          },
        },
        withTransaction: store.withTransaction.bind(store),
      });
      skillService.setLifecycleHooks({
        onSkillChanged: (sk) => assets.notifySkillChanged(sk.id),
        onBeforeDeleteSkill: (sk) => assets.withdrawSkillFromAllTargets(sk),
      });

      const created = skillService.createSkill({
        name: 'six-junction-skill',
        description: 'Withdraw test',
        contentMarkdown: '# Hello\n\nCentral body.',
      });
      const syncRes = assets.syncSkills({
        skillIds: [created.id],
        targetClis: [...ASSET_TARGET_CLI_IDS],
        mode: 'auto_symlink',
      });
      assert.equal(syncRes.results.length, 6);
      assert.ok(syncRes.results.every((r) => r.status === 'synced'));

      const withdrawRes = assets.withdrawSkills({
        skillIds: [created.id],
        targetClis: [...ASSET_TARGET_CLI_IDS],
      });
      assert.equal(withdrawRes.centralIntact, true);
      assert.ok(withdrawRes.results.every((r) => r.status === 'withdrawn'));
      for (const r of withdrawRes.results) {
        assert.equal(fs.existsSync(r.targetPath), false);
      }
      const centralMd = path.join(paths.skillsDir, 'six-junction-skill', 'SKILL.md');
      assert.equal(fs.existsSync(centralMd), true);
      assert.ok(fs.readFileSync(centralMd, 'utf8').includes('Central body.'));

      for (const cli of ASSET_TARGET_CLI_IDS) {
        assets.updateToolSyncSettings({ targetCli: cli, autoSyncSkills: true });
      }
      const importRoot = path.join(isoDir, 'import-src');
      for (let i = 0; i < 4; i++) {
        skillService.createSkill({
          name: `rapid-create-${i}`,
          description: `Rapid ${i}`,
          contentMarkdown: `# Create ${i}`,
        });
        const impDir = path.join(importRoot, `rapid-import-${i}`);
        fs.mkdirSync(impDir, { recursive: true });
        fs.writeFileSync(
          path.join(impDir, 'SKILL.md'),
          `---\nname: rapid-import-${i}\ndescription: imp ${i}\n---\n# Imp ${i}\n`,
          'utf8',
        );
      }
      skillService.importLocalSkills({
        items: Array.from({ length: 4 }, (_, i) => ({
          sourcePath: path.join(importRoot, `rapid-import-${i}`),
          overwrite: false,
        })),
      });

      const matrix = assets.getSkillsMatrix();
      const rapidRows = matrix.rows.filter((row) => row.name.startsWith('rapid-'));
      assert.equal(rapidRows.length, 8);
      for (const row of rapidRows) {
        for (const cell of row.cells) {
          assert.equal(cell.status, 'synced', `Expected ${row.name}@${cell.targetCli} to be synced`);
        }
      }
    } finally {
      store.close();
    }
  });

  it('AD-24: indexes 1 Claude JSONL in custom root once without codex/pi/cursor duplication and emits missing root diagnostics', async () => {
    const isoDir = createTempDir('ad-m3-ad24-');
    const homeDir = path.join(isoDir, 'home');
    const customRoot = path.join(isoDir, 'custom-root');
    const missingRoot = path.join(isoDir, 'missing-root');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(customRoot, { recursive: true });
    fs.writeFileSync(
      path.join(customRoot, 'claude-only.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: 'claude-only',
          timestamp: '2026-12-06T10:00:00.000Z',
          cwd: customRoot,
          message: { role: 'user', content: 'Hello Claude' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: 'claude-only',
          timestamp: '2026-12-06T10:00:01.000Z',
          message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Hi' }], stop_reason: 'end_turn' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const { paths } = initializeStateRoot(path.join(isoDir, 'state'));
    const store = new SqliteStore({ dbPath: paths.dbPath });
    try {
      const indexer = new NativeSessionIndexer({
        statePaths: paths,
        nativeSessionsRepo: store.repos.nativeSessions,
        userHomeDir: homeDir,
        env: {},
      });
      const cfg = indexer.updateScanRoots({
        includeDefaultWindowsRoots: false,
        extraRoots: [customRoot, missingRoot],
      });
      assert.ok(cfg.diagnostics?.some((d) => d.path === missingRoot));

      const foreignOnly = await indexer.reindex({
        fullRescan: true,
        sources: ['codex', 'pi', 'cursor'],
      });
      assert.equal(foreignOnly.totalIndexed, 0);

      const full = await indexer.reindex({ fullRescan: true });
      assert.equal(full.totalIndexed, 1);
      assert.equal(full.bySource['claude-code'].upserted, 1);
      assert.equal(full.bySource.codex.upserted, 0);
      assert.equal(full.bySource.pi.upserted, 0);
      assert.equal(full.bySource.cursor.upserted, 0);
      assert.ok(full.diagnostics.some((d) => d.path === missingRoot));
    } finally {
      store.close();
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
            fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${childJs}" "$@"\n`, { mode: 0o755 });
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
    assert.equal(anyAlive, false, `Grandchild probe PID(s) ${JSON.stringify(pids)} survived daemon shutdown`);
  });

  it('AD-26: preserves fileIno/fileSize/headerSha256 across driver RawLogPointers and DriverFrameLog so log rotation is detected on real driver events', () => {
    const tmp = createTempDir('ad-m3-ad26-');
    const logPath = path.join(tmp, 'agent.jsonl');
    const rotatedPath = path.join(tmp, 'agent.jsonl.1');

    const claudeLine = Buffer.from(
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/x' } }] },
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

  it('AD-27: returns 500 SCAN_ROOTS_CONFIG_ERROR with redacted stderr on corrupt/dir config and redacts host paths in both 400 endpoints', async () => {
    const iso = makeIsolatedEnv('ad-m3-ad27-');
    const handle = await startM5Daemon({ ...iso });
    try {
      const baseUrl = handle.address.baseUrl;
      const headers = {
        Authorization: `Bearer ${handle.daemonToken}`,
        'Content-Type': 'application/json',
      };

      const secretDir = path.join(iso.tmp, 'secret-parent', 'missing-repo');
      const rWin = await fetch(`${baseUrl}/api/workspaces`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'bad', kind: 'git', path: secretDir }),
      });
      assert.equal(rWin.status, 400);
      const sWin = JSON.stringify(await rWin.json());
      assert.equal(sWin.includes('secret-parent'), false);
      assert.equal(/[A-Za-z]:\\/.test(sWin), false);

      const rUnc = await fetch(`${baseUrl}/api/workspaces`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'bad-unc', kind: 'git', path: '\\\\secret-nas\\share\\leaf' }),
      });
      assert.equal(rUnc.status, 400);
      const sUnc = JSON.stringify(await rUnc.json());
      assert.equal(sUnc.includes('secret-nas'), false);

      const scanCfgPath = path.join(handle.paths.stateDir, 'native-session-scan-config.json');
      fs.mkdirSync(scanCfgPath, { recursive: true });
      const rPut = await fetch(`${baseUrl}/api/native-sessions/scan-roots`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ includeDefaultWindowsRoots: false, extraRoots: [] }),
      });
      assert.equal(rPut.status, 400);
      const sPut = JSON.stringify(await rPut.json());
      assert.equal(sPut.includes(handle.paths.stateDir), false);
      assert.equal(/[A-Za-z]:\\/.test(sPut), false);

      const stderrLines: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stderr.write;
      try {
        const rGet = await fetch(`${baseUrl}/api/native-sessions/scan-roots`, { headers });
        assert.equal(rGet.status, 500);
        const jGet = (await rGet.json()) as { code?: string; error?: { code?: string } };
        assert.equal(jGet.code ?? jGet.error?.code, 'SCAN_ROOTS_CONFIG_ERROR');

        fs.rmSync(scanCfgPath, { recursive: true, force: true });
        fs.writeFileSync(scanCfgPath, '{ corrupt', 'utf8');
        const rReindex = await fetch(`${baseUrl}/api/native-sessions/reindex`, {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        });
        assert.equal(rReindex.status, 500);
        const jReindex = (await rReindex.json()) as { code?: string; error?: { code?: string } };
        assert.equal(jReindex.code ?? jReindex.error?.code, 'SCAN_ROOTS_CONFIG_ERROR');
      } finally {
        process.stderr.write = origWrite;
      }

      const stderrText = stderrLines.join('');
      assert.ok(stderrText.includes('SCAN_ROOTS_CONFIG_ERROR'));
      assert.equal(stderrText.includes(handle.paths.stateDir), false);
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });

  it('AD-29: withdraws deleted central MCP from TOML & JSONC preserving comments/siblings, keeps previewMcpSync non-mutating, and emits Pi MCP warning', () => {
    const isoDir = createTempDir('ad-m3-ad29-');
    const homeDir = path.join(isoDir, 'home');
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.config', 'opencode'), { recursive: true });

    const codexTomlPath = path.join(homeDir, '.codex', 'config.toml');
    const initialToml = [
      '# Top TOML comment',
      'model = "gpt-5"',
      '',
      '# Sibling MCP comment',
      '[mcp_servers.sibling_unmanaged]',
      'command = "npx"',
      'args = ["-y", "sibling"]',
      '',
    ].join('\n');
    fs.writeFileSync(codexTomlPath, initialToml, 'utf8');

    const claudeJsonPath = path.join(homeDir, '.claude.json');
    const initialClaude =
      '{\n  // JSONC comment\n  "theme": "dark",\n  "mcpServers": {\n    "sibling_unmanaged": { "command": "npx", "args": ["-y", "sib"] }\n  }\n}\n';
    fs.writeFileSync(claudeJsonPath, initialClaude, 'utf8');

    const { paths } = initializeStateRoot(path.join(isoDir, 'state'));
    const store = new SqliteStore({ dbPath: paths.dbPath });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    try {
      const backupManager = new BackupManager({ backupsDir: paths.libraryBackupsDir });
      const skillService = new SkillService({
        statePaths: paths,
        skillsRepo: store.repos.skillsIndex,
        eventBus,
        userHomeDir: homeDir,
      });
      const assets = new AssetHubService({
        statePaths: paths,
        skillsRepo: store.repos.skillsIndex,
        mcpRepo: store.repos.assetsMcpServers,
        memoryRepo: store.repos.assetsMemoryBlocks,
        ledgerRepo: store.repos.assetSyncLedger,
        settingsRepo: store.repos.assetSyncSettings,
        skillService,
        backupManager,
        eventBus,
        targetPathOptions: {
          userHomeDir: homeDir,
          env: {
            HOME: homeDir,
            USERPROFILE: homeDir,
            CODEX_HOME: path.join(homeDir, '.codex'),
            CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude'),
            XDG_CONFIG_HOME: path.join(homeDir, '.config'),
          },
        },
        withTransaction: store.withTransaction.bind(store),
      });

      const srv1 = assets.createMcpAsset({
        name: 'central_one',
        transport: 'stdio',
        command: 'node',
        args: ['one.js'],
        envKeys: [],
      }).server;
      const srv2 = assets.createMcpAsset({
        name: 'central_two',
        transport: 'stdio',
        command: 'node',
        args: ['two.js'],
        envKeys: [],
      }).server;

      const opencodePath = path.join(homeDir, '.config', 'opencode', 'opencode.jsonc');
      const preview = assets.previewMcpSync({
        serverIds: [srv1.id, srv2.id],
        targetClis: ['codex', 'claude-code', 'opencode'],
      });
      assert.equal(preview.hasAnyChanges, true);
      assert.equal(fs.readFileSync(codexTomlPath, 'utf8'), initialToml);
      assert.equal(fs.readFileSync(claudeJsonPath, 'utf8'), initialClaude);
      assert.equal(fs.existsSync(opencodePath), false);

      assets.syncMcpTargets({ serverIds: [srv1.id, srv2.id], targetClis: ['codex', 'claude-code'] });
      assets.deleteMcpAsset(srv1.id);

      const afterToml = fs.readFileSync(codexTomlPath, 'utf8');
      const afterClaude = fs.readFileSync(claudeJsonPath, 'utf8');
      assert.ok(afterToml.includes('# Top TOML comment'));
      assert.ok(afterToml.includes('# Sibling MCP comment'));
      assert.ok(afterToml.includes('sibling_unmanaged'));
      assert.ok(afterToml.includes('central_two'));
      assert.equal(afterToml.includes('central_one'), false);

      assert.ok(afterClaude.includes('// JSONC comment'));
      assert.ok(afterClaude.includes('sibling_unmanaged'));
      assert.ok(afterClaude.includes('central_two'));
      assert.equal(afterClaude.includes('central_one'), false);

      const sc = store.repos.scenarioProfiles.create({
        id: 'sc_pi_mcp_warn',
        name: 'pi-mcp-warn',
        description: 'test',
        isolationMode: 'worktree',
        memoryBlockIds: [],
        roleSkillGrants: [],
        mcpMounts: [{ mcpServerId: srv2.id, name: 'central_two', enabledTools: [] }],
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      });
      const assembler = new ScenarioAssembler({
        statePaths: paths,
        scenariosRepo: store.repos.scenarioProfiles,
        memoryRepo: store.repos.assetsMemoryBlocks,
        mcpRepo: store.repos.assetsMcpServers,
        skillsRepo: store.repos.skillsIndex,
      });
      const piPreview = assembler.previewScenario({ adapterId: 'pi', scenarioProfileId: sc.id });
      assert.equal(piPreview.mcpSupported, false);
      assert.equal(piPreview.mcps.length, 0);
      assert.ok(piPreview.warnings.includes(PI_MCP_UNSUPPORTED_WARNING));
    } finally {
      store.close();
    }
  });
});
