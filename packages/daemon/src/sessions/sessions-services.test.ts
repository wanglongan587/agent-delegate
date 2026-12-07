import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  DEFAULT_DRIVER_CAPABILITIES,
  type NativeSessionSummary,
  type NormalizedSessionNode,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { buildClaudeTurnPlan } from '../drivers/claude-code/claude-code-driver.js';
import { CODEX_APP_SERVER_METHOD_THREAD_FORK } from '../drivers/codex/codex-app-server-client.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../drivers/core/event-stream.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import type { AgentDriver, DriverTurnHandle, DriverTurnRequest } from '../drivers/core/types.js';
import { OpenCodeDriver } from '../drivers/opencode/opencode-driver.js';
import { OpenCodeServeClient } from '../drivers/opencode/opencode-serve-client.js';
import { DeltaEnvelopeRunner } from '../group/delta-envelope.js';
import { GroupRouter } from '../group/group-router.js';
import { GroupService } from '../group/group-service.js';
import { SessionOverlay } from '../overlay/session-overlay.js';
import { buildDirectSpecialistSessionId, DagOrchestrator } from '../planner/dag-orchestrator.js';
import { WorktreeManager } from '../planner/worktree-manager.js';
import { WorktreeSnapshotService } from '../planner/worktree-snapshot-service.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { ProcessSupervisor } from '../supervisor/process-supervisor.js';
import {
  BRIEFING_MAX_BYTES,
  BRIEFING_MIN_BYTES,
  BriefingExtractor,
  encodeClaudeProjectDir,
  NativeSessionIndexer,
  SafeForkService,
} from './index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
});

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
  gitSync(repoPath, ['config', 'user.name', 'M4 Test']);
  gitSync(repoPath, ['config', 'user.email', 'm4@example.local']);
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# M4 Repo\n', 'utf8');
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

function snapshotTree(rootDir: string): Array<{ filePath: string; mtimeMs: number; sha256: string }> {
  const out: Array<{ filePath: string; mtimeMs: number; sha256: string }> = [];
  const visit = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile()) {
        const st = fs.lstatSync(full);
        out.push({
          filePath: full,
          mtimeMs: st.mtimeMs,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        });
      }
    }
  };
  visit(rootDir);
  return out.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

function assertTreeUnchanged(
  rootDir: string,
  before: ReadonlyArray<{ filePath: string; mtimeMs: number; sha256: string }>,
): void {
  const after = snapshotTree(rootDir);
  assert.equal(after.length, before.length);
  for (let i = 0; i < before.length; i += 1) {
    assert.equal(after[i]!.filePath, before[i]!.filePath);
    assert.equal(after[i]!.mtimeMs, before[i]!.mtimeMs);
    assert.equal(after[i]!.sha256, before[i]!.sha256);
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

describe('M4 Track M4-B: Repository, NativeSessionIndexer, Overlay Isolation, SafeForkService & BriefingExtractor', () => {
  it('NativeSessionsIndexRepository: supports multi-token FTS5 AND, short-CJK LIKE fallback, quote-only safety, endReason filter, and exact totals', () => {
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      store.repos.nativeSessions.upsert({
        id: 'ns_m1',
        source: 'claude-code',
        nativeSessionId: 'cc_m1',
        title: '修复鉴权中间件异常',
        cwd: 'D:\\repo\\auth-service',
        endReason: 'interrupted',
        transcriptExcerpt: '排查 token expiration bug 与 refresh flow',
        filePath: 'C:\\Users\\u\\.claude\\projects\\p\\cc_m1.jsonl',
        fileMtimeMs: 1700000003000,
      });
      store.repos.nativeSessions.upsert({
        id: 'ns_m2',
        source: 'codex',
        nativeSessionId: 'cx_m2',
        title: '前端布局与样式调优',
        cwd: 'D:\\repo\\web-app',
        endReason: 'completed',
        transcriptExcerpt: '解决 900x800 溢出与按钮对齐',
        filePath: 'C:\\Users\\u\\.codex\\sessions\\cx_m2.jsonl',
        fileMtimeMs: 1700000002000,
      });

      // Multi-token >=3 chars FTS5 AND match across title + excerpt
      const multiFts = store.repos.nativeSessions.searchFts('token refresh');
      assert.deepEqual(multiFts.map((s) => s.id), ['ns_m1']);
      assert.equal(store.repos.nativeSessions.countSearchFts('token refresh'), 1);

      // Mixed short-CJK (2 chars) + ASCII token => LIKE fallback across both tokens
      const mixedCjk = store.repos.nativeSessions.searchFts('鉴权 bug');
      assert.deepEqual(mixedCjk.map((s) => s.id), ['ns_m1']);
      assert.equal(store.repos.nativeSessions.countSearchFts('鉴权 bug'), 1);

      // Quote-only queries return [] / 0 cleanly
      assert.deepEqual(store.repos.nativeSessions.searchFts('""'), []);
      assert.equal(store.repos.nativeSessions.countSearchFts('  ""  '), 0);

      // endReason filter + exact count + countBySource
      assert.equal(store.repos.nativeSessions.count({ endReason: 'interrupted' }), 1);
      assert.deepEqual(
        store.repos.nativeSessions.list({ endReason: 'interrupted' }).map((s) => s.id),
        ['ns_m1'],
      );
      const bySrc = store.repos.nativeSessions.countBySource({ endReason: 'completed' });
      assert.equal(bySrc.codex, 1);
      assert.equal(bySrc['claude-code'], 0);
    } finally {
      store.close();
    }
  });

  it('NativeSessionIndexer: runs two-phase incremental scan, enriches summary metadata from scan-cache.json, prunes vanished files, and disposes safely', async () => {
    const tmp = makeTempDir('ad-m4-indexer-');
    const state = initializeStateRoot(path.join(tmp, 'state'));
    const home = path.join(tmp, 'home');
    const claudeDir = path.join(home, '.claude', 'projects', 'D--proj');
    fs.mkdirSync(claudeDir, { recursive: true });
    const sessionFile = path.join(claudeDir, 'cc_idx_1.jsonl');
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: 'cc_idx_1',
          cwd: tmp,
          timestamp: '2026-12-01T10:00:00.000Z',
          message: { role: 'user', content: 'Implement index pipeline' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: 'cc_idx_1',
          cwd: tmp,
          timestamp: '2026-12-01T10:00:05.000Z',
          message: { role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Done indexing.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const store = new SqliteStore({ dbPath: state.paths.dbPath });
    let storeOpen = true;
    const bus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => storeOpen });

    try {
      const indexer = new NativeSessionIndexer({
        statePaths: state.paths,
        nativeSessionsRepo: store.repos.nativeSessions,
        eventBus: bus,
        isStoreOpen: () => storeOpen,
        env: {},
        userHomeDir: home,
      });

      // scan-roots validation
      assert.throws(
        () => indexer.updateScanRoots({ includeDefaultWindowsRoots: true, extraRoots: ['relative/path'] }),
        (err: unknown) => err instanceof DaemonServiceError && err.statusCode === 400,
      );
      const updatedRoots = indexer.updateScanRoots({
        includeDefaultWindowsRoots: true,
        extraRoots: ['\\\\wsl$\\Ubuntu\\home\\dev\\.claude'],
      });
      assert.equal(updatedRoots.extraRoots.length, 1);

      // First scan
      const res1 = await indexer.reindex({ sources: ['claude-code'] });
      assert.equal(res1.upsertedCount, 1);
      assert.equal(res1.skippedCount, 0);
      assert.equal(
        store.repos.eventsLog.listAfterSeq(0).some((ev) => ev.event_type === 'native_session.indexed'),
        true,
      );

      const list1 = indexer.listSessions({ limit: 50, offset: 0 });
      assert.equal(list1.total, 1);
      assert.equal(list1.sessions[0]!.storageKind, 'jsonl');
      assert.equal(list1.sessions[0]!.resumeCommandHint, 'claude --resume cc_idx_1 --fork-session');
      assert.ok(list1.lastScannedAt !== null);

      // Incremental second scan skips unchanged file
      const res2 = await indexer.reindex({ sources: ['claude-code'] });
      assert.equal(res2.upsertedCount, 0);
      assert.equal(res2.skippedCount, 1);

      // Vanished file inside accessible root is pruned
      fs.unlinkSync(sessionFile);
      const res3 = await indexer.reindex({ sources: ['claude-code'] });
      assert.equal(res3.removedCount, 1);
      assert.equal(indexer.listSessions().total, 0);

      await indexer.dispose();
    } finally {
      storeOpen = false;
      store.close();
    }
  });

  it('Overlay XDG_DATA_HOME isolation + Drivers forkSession flags & RPC methods', async () => {
    const tmp = makeTempDir('ad-m4-overlay-drv-');
    const state = initializeStateRoot(path.join(tmp, 'state'));
    const overlay = new SessionOverlay({
      statePaths: state.paths,
      daemonToken: state.daemonToken,
    });

    const mounted = await overlay.mountOverlay({
      sessionId: 'sess_oc_iso',
      adapterId: 'opencode',
      extraEnv: { XDG_DATA_HOME: path.join(tmp, 'external-host-share') },
    });
    const expectedXdgData = path.join(mounted.overlayDir, 'opencode-data');
    assert.equal(mounted.env['XDG_DATA_HOME'], expectedXdgData);
    assert.equal(fs.existsSync(path.join(expectedXdgData, 'opencode')), true);

    // Claude --fork-session flag
    const claudePlan = buildClaudeTurnPlan(
      {
        runId: 'run_cfork',
        sessionId: 'sess_cfork',
        prompt: 'continue',
        resumeNativeSessionId: 'cc_123',
        forkSession: true,
      },
      { env: process.env, hasMcpServer: false },
    );
    assert.equal(claudePlan.args.includes('--resume'), true);
    assert.equal(claudePlan.args.includes('--fork-session'), true);

    // OpenCode run --fork flag & OpenCodeServeClient.forkSession HTTP call
    const tmpStore = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ocBroker = new PermissionBroker({ repository: tmpStore.repos.permissionRequests });
      const ocSupervisor = new ProcessSupervisor({
        statePaths: state.paths,
        processRunsRepo: tmpStore.repos.processRuns,
      });
      const ocDriver = new OpenCodeDriver({
        supervisor: ocSupervisor,
        mounter: new SandboxMounter({ statePaths: state.paths, daemonToken: state.daemonToken }),
        broker: ocBroker,
      });
      assert.deepEqual(ocDriver.buildRunArgs('ses_1', 'anthropic/sonnet', undefined, true), [
        'run',
        '--format',
        'json',
        '--session',
        'ses_1',
        '--fork',
        '-m',
        'anthropic/sonnet',
      ]);

      // OpenCodeServeClient.forkSession HTTP call
      let forkedRoute = '';
      const srv = http.createServer((req, res) => {
        forkedRoute = `${req.method} ${req.url}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'ses_forked_99', title: 'Forked', directory: tmp }));
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      try {
        const addr = srv.address() as { port: number };
        const client = new OpenCodeServeClient(
          {
            supervisor: ocSupervisor,
            runId: 'run_oc_http',
            binary: 'opencode',
            cwd: tmp,
            env: process.env,
            readyTimeoutMs: 1000,
            httpTimeoutMs: 1000,
          },
          'pw123',
        );
        // Inject baseUrl for unit verification of forkSession() HTTP route
        (client as unknown as { baseUrl: string }).baseUrl = `http://127.0.0.1:${addr.port}`;
        const forked = await client.forkSession('ses_orig');
        assert.equal(forkedRoute, 'POST /session/ses_orig/fork');
        assert.equal(forked.id, 'ses_forked_99');
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    } finally {
      tmpStore.close();
    }

    // Codex method constant verification
    assert.equal(CODEX_APP_SERVER_METHOD_THREAD_FORK, 'thread/fork');
  });

  it('SafeForkService + DagOrchestrator: forks Claude, Pi, Codex (.zst), and OpenCode into isolated overlays/worktrees without mutating external dirs', async () => {
    const tmp = makeTempDir('ad-m4-safefork-');
    const state = initializeStateRoot(path.join(tmp, 'state'));
    const home = path.join(tmp, 'home');
    const repoPath = createGitRepo(tmp, 'target-repo');

    // Seed external fixtures for claude-code, codex (.zst), opencode, pi, cursor
    const claudeProj = path.join(home, '.claude', 'projects', 'D--old-repo');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, 'cc_src_1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: 'cc_src_1',
          cwd: 'D:\\old-repo',
          timestamp: '2026-12-01T10:00:00.000Z',
          message: { role: 'user', content: 'Fix auth' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: 'cc_src_1',
          cwd: 'D:\\old-repo',
          timestamp: '2026-12-01T10:00:05.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Auth fixed.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const piSessDir = path.join(home, '.pi', 'agent', 'sessions', 'p');
    fs.mkdirSync(piSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(piSessDir, 'pi_src_1.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'pi_src_1',
          timestamp: '2026-12-01T11:00:00.000Z',
          cwd: 'D:\\old-repo',
        }),
        JSON.stringify({
          type: 'message',
          id: 'pm1',
          parentId: null,
          timestamp: '2026-12-01T11:00:01.000Z',
          message: { role: 'user', content: 'Pi prompt' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const codexSessDir = path.join(home, '.codex', 'sessions', '2026', '12', '01');
    fs.mkdirSync(codexSessDir, { recursive: true });
    const codexRaw =
      [
        JSON.stringify({
          timestamp: '2026-12-01T12:00:00.000Z',
          type: 'session_meta',
          payload: { id: 'codex_src_1', cwd: 'D:\\old-repo' },
        }),
        JSON.stringify({
          timestamp: '2026-12-01T12:00:01.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Codex prompt' },
        }),
      ].join('\n') + '\n';
    fs.writeFileSync(
      path.join(codexSessDir, 'rollout-2026-12-01-codex_src_1.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from(codexRaw, 'utf8')),
    );

    const ocDir = path.join(home, '.local', 'share', 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    const ocDb = new DatabaseSync(path.join(ocDir, 'opencode.db'));
    try {
      ocDb.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      `);
      ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)').run('oc_src_1', 'OC Task', 'D:\\old-repo', 1000, 2000);
      ocDb.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)').run('oc_other_2', 'Other', 'D:\\other', 1000, 2000);
      ocDb.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run('om1', 'oc_src_1', 'user', 1001, '{"role":"user"}');
      ocDb.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run('op1', 'om1', 'oc_src_1', 1001, '{"type":"text","text":"OC hello"}');
    } finally {
      ocDb.close();
    }

    const cursorWs = path.join(home, 'AppData', 'Roaming', 'Cursor', 'User', 'workspaceStorage', 'w1');
    fs.mkdirSync(cursorWs, { recursive: true });
    const curDb = new DatabaseSync(path.join(cursorWs, 'state.vscdb'));
    try {
      curDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);');
      curDb.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
        'composer.composerData',
        JSON.stringify({ allComposers: [{ composerId: 'cur_src_1', name: 'Cursor Locked' }] }),
      );
    } finally {
      curDb.close();
    }

    const externalSnapshotBefore = snapshotTree(home);

    const store = new SqliteStore({ dbPath: state.paths.dbPath });
    const bus = new EventBus({ eventsLog: store.repos.eventsLog });
    const startedRequests: DriverTurnRequest[] = [];
    const registry = new DriverRegistry();
    for (const adapterId of ['claude-code', 'codex', 'opencode', 'pi'] as const) {
      const driver: AgentDriver = {
        adapterId,
        capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
        async probe() {
          return {
            adapterId,
            installed: true,
            executablePath: `/bin/${adapterId}`,
            version: '1.0.0',
            authStatus: 'authenticated',
            availableModels: [],
            capabilities: DEFAULT_DRIVER_CAPABILITIES[adapterId],
          };
        },
        startTurn(req): DriverTurnHandle {
          startedRequests.push(req);
          const events = (async function* () {
            yield createCanonicalEvent({
              type: 'turn_started',
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId,
              timestamp: new Date().toISOString(),
            });
            yield createCanonicalEvent({
              type: 'turn_failed',
              runId: req.runId,
              sessionId: req.sessionId,
              reason: 'error',
              message: 'Explicit fork test failure',
              timestamp: new Date().toISOString(),
            });
          })();
          return {
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId,
            events,
            result: Promise.resolve({
              runId: req.runId,
              sessionId: req.sessionId,
              adapterId,
              status: 'failed',
              nativeSessionId: null,
              processRunId: null,
              logPath: null,
              stderrPath: null,
              text: '',
              durationMs: 5,
              exitCode: 1,
              failureReason: 'error',
              errorMessage: 'Explicit fork test failure',
            }),
            async abort() {},
          };
        },
        async resolvePermission() {},
        async disposeSession() {},
      };
      registry.register(driver);
    }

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
    const worktreeSnapshotService = new WorktreeSnapshotService({
      statePaths: state.paths,
      worktreeSnapshotsRepo: store.repos.worktreeSnapshots,
      worktreeManager,
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      rosterAgentsRepo: store.repos.rosterAgents,
      eventBus: bus,
    });

    const orchestrator = new DagOrchestrator({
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
      eventBus: bus,
      driverRunService,
      mounter,
      worktreeManager,
      worktreeSnapshotService,
      statePaths: state.paths,
    });

    const router = new GroupRouter({
      driverRunService,
      statePaths: state.paths,
    });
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
      onPlannerMessage: async (info) => {
        if (!info.triggerTurnLoop) return false;
        const roleId = info.roleId ?? info.channel.defaultRoleId;
        const role = roleId ? store.repos.rosterAgents.findById(roleId) : null;
        if (role && !role.canDelegate) {
          orchestrator.enqueueDirectSpecialistTurn({
            channel: info.channel,
            agent: role,
            message: info.message,
          });
          return true;
        }
        return false;
      },
    });

    const indexer = new NativeSessionIndexer({
      statePaths: state.paths,
      nativeSessionsRepo: store.repos.nativeSessions,
      eventBus: bus,
      env: { APPDATA: path.join(home, 'AppData', 'Roaming') },
      userHomeDir: home,
    });
    await indexer.reindex();

    const wsGit = store.repos.workspaces.create({
      id: 'ws_git_fork',
      name: 'Git Target',
      kind: 'git',
      repoPath,
      defaultBranch: 'main',
    });
    const wsVirtual = store.repos.workspaces.create({
      id: 'ws_virtual_fork',
      name: 'Virtual Target',
      kind: 'virtual',
      repoPath: null,
    });

    const agPlanner = store.repos.rosterAgents.create({
      id: 'preset_main_planner',
      displayName: 'Main Planner',
      adapterId: 'claude-code',
      canDelegate: true,
      isBuiltinPreset: true,
      enabled: true,
    });
    const agClaude = store.repos.rosterAgents.create({
      id: 'ag_spec_claude',
      displayName: 'Claude Spec',
      adapterId: 'claude-code',
      canDelegate: false,
      enabled: true,
    });
    const agPi = store.repos.rosterAgents.create({
      id: 'ag_spec_pi',
      displayName: 'Pi Spec',
      adapterId: 'pi',
      canDelegate: false,
      enabled: true,
    });
    const agCodex = store.repos.rosterAgents.create({
      id: 'ag_spec_codex',
      displayName: 'Codex Spec',
      adapterId: 'codex',
      canDelegate: false,
      enabled: true,
    });
    const agOpencode = store.repos.rosterAgents.create({
      id: 'ag_spec_opencode',
      displayName: 'OpenCode Spec',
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
      worktreeSnapshotService,
      driverRunService,
      env: {},
    });

    try {
      const all = indexer.listSessions().sessions;
      const claudeRow = all.find((s) => s.source === 'claude-code')!;
      const piRow = all.find((s) => s.source === 'pi')!;
      const codexRow = all.find((s) => s.source === 'codex')!;
      const ocRow = all.find((s) => s.source === 'opencode' && s.nativeSessionId === 'oc_src_1')!;
      const cursorRow = all.find((s) => s.source === 'cursor')!;

      // Reject Cursor IDE
      await assert.rejects(
        () => safeFork.forkSession(cursorRow.id, { targetWorkspaceId: wsGit.id }),
        (e: unknown) => e instanceof DaemonServiceError && e.code === 'NATIVE_RESUME_UNSUPPORTED',
      );
      // Reject canDelegate=true planner agent
      await assert.rejects(
        () => safeFork.forkSession(claudeRow.id, { targetWorkspaceId: wsGit.id, rosterAgentId: agPlanner.id }),
        (e: unknown) => e instanceof DaemonServiceError && e.code === 'INVALID_ROLE_FOR_SAFE_FORK',
      );
      // Reject virtual workspace
      await assert.rejects(
        () => safeFork.forkSession(claudeRow.id, { targetWorkspaceId: wsVirtual.id }),
        (e: unknown) => e instanceof DaemonServiceError && e.code === 'WORKSPACE_PATH_REQUIRED',
      );

      // 1. Claude Safe Fork in worktree
      const ccFork = await safeFork.forkSession(claudeRow.id, {
        targetWorkspaceId: wsGit.id,
        isolationMode: 'worktree',
      });
      assert.equal(ccFork.channel.type, 'planner');
      if (ccFork.channel.type === 'planner') {
        assert.equal(ccFork.channel.plannerAgentId, null);
        assert.equal(ccFork.channel.defaultRoleId, agClaude.id);
      }
      assert.equal(ccFork.isolationMode, 'worktree');
      assert.ok(fs.existsSync(ccFork.targetCwd));
      const ccOverlayId = buildDirectSpecialistSessionId(ccFork.channel.id, agClaude.id);
      const ccClonedFile = path.join(
        state.paths.sandboxesDir,
        ccOverlayId,
        'claude-config',
        'projects',
        encodeClaudeProjectDir(ccFork.targetCwd),
        `${ccFork.forkedNativeSessionId}.jsonl`,
      );
      assert.equal(fs.existsSync(ccClonedFile), true);
      const ccClonedFirst = JSON.parse(fs.readFileSync(ccClonedFile, 'utf8').split('\n')[0]!) as Record<string, unknown>;
      assert.equal(ccClonedFirst['cwd'], ccFork.targetCwd);
      assert.equal(ccClonedFirst['sessionId'], ccFork.forkedNativeSessionId);

      // 2. Pi Safe Fork
      const piFork = await safeFork.forkSession(piRow.id, { targetWorkspaceId: wsGit.id, isolationMode: 'local' });
      const piOverlayId = buildDirectSpecialistSessionId(piFork.channel.id, agPi.id);
      const piSessionFile = path.join(state.paths.sandboxesDir, piOverlayId, 'pi-agent', 'session.jsonl');
      const piHeader = JSON.parse(fs.readFileSync(piSessionFile, 'utf8').split('\n')[0]!) as Record<string, unknown>;
      assert.equal(piHeader['id'], piFork.forkedNativeSessionId);
      assert.equal(piHeader['cwd'], wsGit.repoPath);

      // 3. OpenCode Safe Fork (isolated opencode.db with ONLY target session + pending-fork.json)
      const ocFork = await safeFork.forkSession(ocRow.id, { targetWorkspaceId: wsGit.id, isolationMode: 'local' });
      const ocOverlayId = buildDirectSpecialistSessionId(ocFork.channel.id, agOpencode.id);
      const ocOverlayDir = path.join(state.paths.sandboxesDir, ocOverlayId);
      const ocClonedDb = path.join(ocOverlayDir, 'opencode-data', 'opencode', 'opencode.db');
      assert.equal(fs.existsSync(ocClonedDb), true);
      const verifyOc = new DatabaseSync(ocClonedDb, { readOnly: true });
      try {
        const sRows = verifyOc.prepare('SELECT id, directory FROM session').all() as Array<{ id: string; directory: string }>;
        assert.equal(sRows.length, 1);
        assert.equal(sRows[0]!.id, 'oc_src_1');
        assert.equal(sRows[0]!.directory, wsGit.repoPath);
      } finally {
        verifyOc.close();
      }
      assert.equal(fs.existsSync(path.join(ocOverlayDir, 'pending-fork.json')), true);

      // 4. Codex Safe Fork (.zst -> canonical rollout-YYYY-MM-DDTHH-MM-SS-<uuid>.jsonl + pending-fork.json) + DagOrchestrator consumption
      const cxFork = await safeFork.forkSession(codexRow.id, {
        targetWorkspaceId: wsGit.id,
        isolationMode: 'local',
        prompt: 'Continue codex work',
        autoStartRun: true,
      });
      assert.match(
        cxFork.forkedNativeSessionId,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      assert.equal(cxFork.resumeCommand, `codex exec resume ${cxFork.forkedNativeSessionId}`);
      const cxOverlayId = buildDirectSpecialistSessionId(cxFork.channel.id, agCodex.id);
      const cxOverlayDir = path.join(state.paths.sandboxesDir, cxOverlayId);
      const cxSessionsRoot = path.join(cxOverlayDir, 'codex-home', 'sessions');
      const cxRolloutFiles: string[] = [];
      const walkRollouts = (dir: string): void => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walkRollouts(full);
          else if (ent.isFile() && ent.name.endsWith('.jsonl')) cxRolloutFiles.push(full);
        }
      };
      walkRollouts(cxSessionsRoot);
      assert.equal(cxRolloutFiles.length, 1);
      assert.match(
        path.basename(cxRolloutFiles[0]!),
        new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${cxFork.forkedNativeSessionId}\\.jsonl$`),
      );
      const cxMetaLine = JSON.parse(fs.readFileSync(cxRolloutFiles[0]!, 'utf8').split('\n')[0]!) as {
        type: string;
        payload: { id: string; cwd: string };
      };
      assert.equal(cxMetaLine.type, 'session_meta');
      assert.equal(cxMetaLine.payload.id, cxFork.forkedNativeSessionId);
      assert.equal(cxMetaLine.payload.cwd, cxFork.targetCwd);

      await waitUntil(() => startedRequests.some((r) => r.sessionId === cxOverlayId));
      const cxReq = startedRequests.find((r) => r.sessionId === cxOverlayId)!;
      assert.equal(cxReq.forkSession, true);
      assert.equal(cxReq.resumeNativeSessionId, cxFork.forkedNativeSessionId);
      assert.equal(fs.existsSync(path.join(cxOverlayDir, 'pending-fork.json')), false);
      // Stale-session auto-wipe MUST be suppressed on that first forked turn -> only 1 startTurn attempt!
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(startedRequests.filter((r) => r.sessionId === cxOverlayId).length, 1);
      // cliSessionId remains preserved after explicit fork failure
      assert.equal(
        store.repos.roomAgentSessions.find(cxFork.channel.id, agCodex.id)?.cliSessionId,
        cxFork.forkedNativeSessionId,
      );

      // Verify ZERO mutations across ALL external fixtures
      assertTreeUnchanged(home, externalSnapshotBefore);
    } finally {
      orchestrator.abortAll();
      await driverRunService.disposeAll();
      await indexer.dispose();
      store.close();
    }
  });

  it('BriefingExtractor: guarantees 2048-4096 UTF-8 bytes on 0-node, 1-word, huge CJK+emoji transcripts, live git status, and virtual workspace handoff', async () => {
    const tmp = makeTempDir('ad-m4-briefing-');
    const state = initializeStateRoot(path.join(tmp, 'state'));
    const repoPath = createGitRepo(tmp, 'brief-repo');
    fs.writeFileSync(path.join(repoPath, 'dirty.txt'), 'uncommitted change\n', 'utf8');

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
      statePaths: state.paths,
    });
    const router = new GroupRouter({
      driverRunService,
      statePaths: state.paths,
    });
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
      eventBus: bus,
      driverRunService,
      envelopeRunner,
      router,
    });

    const home = path.join(tmp, 'home');
    const claudeProj = path.join(home, '.claude', 'projects', 'D--p');
    fs.mkdirSync(claudeProj, { recursive: true });
    const srcJsonl = path.join(claudeProj, 'cc_brief_1.jsonl');
    fs.writeFileSync(
      srcJsonl,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: 'cc_brief_1',
          cwd: repoPath,
          timestamp: '2026-12-01T10:00:00.000Z',
          message: { role: 'user', content: 'hi' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const indexer = new NativeSessionIndexer({
      statePaths: state.paths,
      nativeSessionsRepo: store.repos.nativeSessions,
      eventBus: bus,
      env: {},
      userHomeDir: home,
    });
    await indexer.reindex();
    const indexedSession = indexer.listSessions().sessions[0]!;

    const extractor = new BriefingExtractor({
      nativeSessionIndexer: indexer,
      workspacesRepo: store.repos.workspaces,
      channelsRepo: store.repos.channels,
      rosterAgentsRepo: store.repos.rosterAgents,
      scenarioProfilesRepo: store.repos.scenarioProfiles,
      groupService,
    });

    try {
      const baseSummary: NativeSessionSummary = {
        ...indexedSession,
        title: 'x',
        cwd: null,
        projectName: null,
        branch: null,
        model: null,
        turnCount: 0,
        endReason: 'completed',
      };

      // 1. 0-node session -> strictly 2048..4096 bytes
      const zeroBrief = await extractor.extractBriefing({
        session: baseSummary,
        nodes: [],
        targetCwd: null,
        targetWorkspaceName: 'Virtual Space',
      });
      assert.ok(zeroBrief.byteLength >= BRIEFING_MIN_BYTES && zeroBrief.byteLength <= BRIEFING_MAX_BYTES);
      assert.equal(zeroBrief.markdown.includes('\uFFFD'), false);
      assert.equal(zeroBrief.gitStatusHint, null);

      // 2. 1-word session on live git repo -> gitStatusHint populated + 2048..4096 bytes
      const oneWordBrief = await extractor.extractBriefing({
        session: indexedSession,
        nodes: [
          {
            nodeId: 'n1',
            parentNodeId: null,
            role: 'user',
            text: 'hi',
            toolName: null,
            toolCategory: null,
            timestamp: null,
            isBranchHead: true,
            redactedZdr: false,
            interrupted: false,
            rawToolCommand: null,
          },
        ],
        targetCwd: repoPath,
        targetWorkspaceName: 'Brief Repo',
      });
      assert.ok(oneWordBrief.byteLength >= BRIEFING_MIN_BYTES && oneWordBrief.byteLength <= BRIEFING_MAX_BYTES);
      assert.ok(oneWordBrief.gitStatusHint !== null && oneWordBrief.gitStatusHint.includes('dirty.txt'));

      // 3. Huge 20 KiB CJK + emoji transcript -> shrunk cleanly <= 4096 bytes with zero U+FFFD
      const hugeNodes: NormalizedSessionNode[] = Array.from({ length: 20 }, (_, i) => ({
        nodeId: `h_${i}`,
        parentNodeId: i > 0 ? `h_${i - 1}` : null,
        role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
        text: `第 ${i} 轮中文上下文🚀🔥：${'架构约束与鉴权边界检查。'.repeat(40)}`,
        toolName: null,
        toolCategory: null,
        timestamp: null,
        isBranchHead: i === 19,
        redactedZdr: false,
        interrupted: false,
        rawToolCommand: null,
      }));
      hugeNodes.push({
        nodeId: 't_edit',
        parentNodeId: 'h_19',
        role: 'tool',
        text: 'Edit: src/auth.ts',
        toolName: 'Edit',
        toolCategory: 'edit',
        timestamp: null,
        isBranchHead: true,
        redactedZdr: false,
        interrupted: false,
        rawToolCommand: 'src/auth.ts',
      });
      const hugeBrief = await extractor.extractBriefing({
        session: indexedSession,
        nodes: hugeNodes,
        targetCwd: repoPath,
        targetWorkspaceName: 'Brief Repo',
      });
      assert.ok(hugeBrief.byteLength >= BRIEFING_MIN_BYTES && hugeBrief.byteLength <= BRIEFING_MAX_BYTES);
      assert.equal(Buffer.byteLength(hugeBrief.markdown, 'utf8'), hugeBrief.byteLength);
      assert.equal(hugeBrief.markdown.includes('\uFFFD'), false);
      assert.equal(hugeBrief.modifiedFiles.includes('src/auth.ts'), true);

      // 4. Handoff to virtual workspace with user-edited briefingMarkdown & non-delegating specialist role
      const wsVirtual = store.repos.workspaces.create({
        id: 'ws_virt_brief',
        name: 'Virtual Notes',
        kind: 'virtual',
        repoPath: null,
      });
      const specialist = store.repos.rosterAgents.create({
        id: 'ag_virt_spec',
        displayName: 'Specialist',
        adapterId: 'codex',
        canDelegate: false,
        enabled: true,
      });
      const editedMd = '# 自定义交接简报\n\n请基于以上信息继续分析。';
      const handoffRes = await extractor.handoff(indexedSession.id, {
        targetWorkspaceId: wsVirtual.id,
        targetRoleId: specialist.id,
        briefingMarkdown: editedMd,
        extraNote: '优先检查边界条件',
        autoSend: false,
      });
      assert.equal(handoffRes.channel.type, 'planner');
      if (handoffRes.channel.type === 'planner') {
        assert.equal(handoffRes.channel.plannerAgentId, null);
        assert.equal(handoffRes.channel.defaultRoleId, specialist.id);
      }
      assert.equal(handoffRes.briefing.markdown, editedMd);
      assert.equal(handoffRes.briefing.byteLength, Buffer.byteLength(editedMd, 'utf8'));
      assert.equal(handoffRes.message.content.includes('优先检查边界条件'), true);
      assert.equal(handoffRes.runTriggered, false);
    } finally {
      await driverRunService.disposeAll();
      await indexer.dispose();
      store.close();
    }
  });

  it('AD-24 & AD-27: indexes custom-root Claude JSONL exactly once, reports missing extraRoots diagnostics, and fails loudly (500 + redacted stderr) on unreadable/corrupt scan config', async () => {
    const tmp = makeTempDir('ad-24-27-idx-');
    const state = initializeStateRoot(path.join(tmp, 'state'));
    const home = path.join(tmp, 'home');
    const customRoot = path.join(tmp, 'custom-extra');
    const missingRoot = path.join(tmp, 'missing-extra');
    fs.mkdirSync(customRoot, { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    const claudeFile = path.join(customRoot, 'qa-incremental.jsonl');
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          sessionId: 'qa_inc_1',
          cwd: tmp,
          timestamp: '2026-12-06T12:00:00.000Z',
          message: { role: 'user', content: 'Custom root single ownership test' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          parentUuid: 'u1',
          sessionId: 'qa_inc_1',
          cwd: tmp,
          timestamp: '2026-12-06T12:00:02.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const store = new SqliteStore({ dbPath: state.paths.dbPath });
    try {
      const indexer = new NativeSessionIndexer({
        statePaths: state.paths,
        nativeSessionsRepo: store.repos.nativeSessions,
        env: {},
        userHomeDir: home,
      });

      const updated = indexer.updateScanRoots({
        includeDefaultWindowsRoots: false,
        extraRoots: [customRoot, missingRoot],
      });
      assert.ok(
        updated.diagnostics?.some((d) => d.code === 'ENOENT' && d.path === missingRoot),
        'updateScanRoots must emit ENOENT diagnostic for missing extraRoot',
      );
      const fetched = indexer.getScanRoots();
      assert.ok(
        fetched.diagnostics?.some((d) => d.code === 'ENOENT' && d.path === missingRoot),
        'getScanRoots must emit ENOENT diagnostic for missing extraRoot',
      );

      const reindexRes = await indexer.reindex();
      assert.equal(reindexRes.upsertedCount, 1);
      assert.equal(reindexRes.totalIndexed, 1);
      assert.equal(reindexRes.bySource['claude-code'].upserted, 1);
      assert.equal(reindexRes.bySource.codex.upserted, 0);
      assert.equal(reindexRes.bySource.pi.upserted, 0);
      assert.equal(reindexRes.bySource.cursor.upserted, 0);
      assert.ok(
        reindexRes.diagnostics.some((d) => d.code === 'ENOENT' && d.path === missingRoot),
        'reindex must emit ENOENT diagnostic for missing extraRoot',
      );

      // AD-27: Replace scan config with a directory -> 500 SCAN_ROOTS_CONFIG_ERROR + correlated redacted stderr
      const configPath = path.join(state.paths.stateDir, 'native-session-scan-config.json');
      fs.unlinkSync(configPath);
      fs.mkdirSync(configPath);

      const capturedStderr: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array): boolean => {
        capturedStderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write;
      try {
        assert.throws(
          () => indexer.getScanRoots(),
          (err: unknown) => {
            if (!(err instanceof DaemonServiceError)) return false;
            assert.equal(err.statusCode, 500);
            assert.equal(err.code, 'SCAN_ROOTS_CONFIG_ERROR');
            assert.equal(err.message.includes(tmp), false, 'Error message must redact absolute host path');
            const details = err.details as { correlationId?: string; reason?: string } | undefined;
            assert.ok(typeof details?.correlationId === 'string' && details.correlationId.length > 0);
            assert.equal(details?.reason, 'NOT_A_REGULAR_FILE');
            assert.equal(JSON.stringify(details).includes(tmp), false, 'Details must redact absolute host path');
            return true;
          },
        );
      } finally {
        process.stderr.write = origWrite;
      }

      const stderrCombined = capturedStderr.join('');
      assert.ok(stderrCombined.includes('SCAN_ROOTS_CONFIG_ERROR'));
      assert.ok(stderrCombined.includes('NOT_A_REGULAR_FILE'));
      assert.ok(stderrCombined.includes('<stateDir>/native-session-scan-config.json'));
      assert.equal(stderrCombined.includes(tmp), false, 'stderr diagnostic must redact absolute host path');

      // AD-27: Corrupt JSON also throws 500 SCAN_ROOTS_CONFIG_ERROR (only ENOENT returns defaults)
      fs.rmdirSync(configPath);
      fs.writeFileSync(configPath, '{broken-json', 'utf8');
      assert.throws(
        () => indexer.getScanRoots(),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 500 &&
          err.code === 'SCAN_ROOTS_CONFIG_ERROR',
      );

      await indexer.dispose();
    } finally {
      store.close();
    }
  });
});
